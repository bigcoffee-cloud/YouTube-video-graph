import type { HttpClient } from "./youtube";
import { effectiveBaseUrl, effectiveModel, PluginSettings, PROVIDERS } from "./settings";

export interface VideoAnalysis {
  summary: string;
  keyPoints: string[];
  keywords: string[];
  topics: string[];
}

export interface AnalysisInput {
  title: string;
  channel: string;
  description: string;
  tags: string[];
  transcript: string | null;
}

export function buildPrompt(input: AnalysisInput, keywordCount: number, language: string): { system: string; user: string } {
  const system =
    "You analyze YouTube videos for a personal knowledge base. " +
    "Reply with a single JSON object only, no markdown fences, matching this shape: " +
    '{"summary": string, "key_points": string[], "keywords": string[], "topics": string[]}. ' +
    `"summary" is 2-4 paragraphs in ${language}. "key_points" has 4-8 concise bullets in ${language}, ` +
    "keeping [mm:ss] timestamps from the transcript when they help. " +
    `"keywords" has exactly ${keywordCount} distinct 1-4 word phrases that would make good YouTube search queries ` +
    "for finding closely related videos (specific concepts, techniques, people, tools; no generic words like 'video' or 'tutorial' alone). " +
    '"topics" has 1-3 broad subject areas.';
  const parts = [
    `Title: ${input.title}`,
    `Channel: ${input.channel}`,
    input.tags.length ? `Uploader tags: ${input.tags.slice(0, 25).join(", ")}` : "",
    `Description:\n${input.description.slice(0, 3000) || "(none)"}`,
    input.transcript
      ? `Transcript:\n${input.transcript}`
      : "Transcript: (not available; base the analysis on the title, tags and description and say so briefly in the summary)",
  ];
  return { system, user: parts.filter(Boolean).join("\n\n") };
}

/** Tolerates code fences, leading prose and snake_case/camelCase keys from different models. */
export function parseAnalysis(raw: string, keywordCount: number): VideoAnalysis {
  let text = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first !== -1 && last > first) text = text.slice(first, last + 1);
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(text);
  } catch {
    throw new Error("The AI provider did not return valid JSON. Try again or pick a stronger model.");
  }
  const strList = (v: unknown): string[] =>
    Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : typeof v === "string" ? v.split(/,|\n/).map((x) => x.trim()).filter(Boolean) : [];
  const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
  const keywords: string[] = [];
  for (const k of strList(obj.keywords)) {
    const cleaned = k.replace(/^#/, "").replace(/\s+/g, " ").trim();
    if (cleaned && !keywords.some((x) => x.toLowerCase() === cleaned.toLowerCase())) keywords.push(cleaned);
  }
  if (!summary) throw new Error("The AI response did not include a summary.");
  return {
    summary,
    keyPoints: strList(obj.key_points ?? obj.keyPoints),
    keywords: keywords.slice(0, keywordCount),
    topics: strList(obj.topics),
  };
}

export class AiClient {
  constructor(private http: HttpClient, private settings: PluginSettings) {}

  async analyze(input: AnalysisInput): Promise<VideoAnalysis> {
    const { system, user } = buildPrompt(input, this.settings.keywordCount, this.settings.outputLanguage);
    const raw = await this.complete(system, user);
    return parseAnalysis(raw, this.settings.keywordCount);
  }

  private async complete(system: string, user: string): Promise<string> {
    const s = this.settings;
    const preset = PROVIDERS[s.provider];
    if (preset.needsKey && !s.apiKey.trim()) {
      throw new Error(`Add your ${preset.label} API key in Settings → YouTube Video Graph.`);
    }
    const model = effectiveModel(s);
    const base = effectiveBaseUrl(s);
    switch (s.provider) {
      case "openai":
      case "openai-compatible":
        return this.openAiChat(base, model, system, user, s.provider === "openai");
      case "anthropic":
        return this.anthropic(base, model, system, user);
      case "gemini":
        return this.gemini(base, model, system, user);
      case "ollama":
        return this.ollama(base, model, system, user);
    }
  }

  private async post(url: string, headers: Record<string, string>, body: unknown): Promise<Record<string, unknown>> {
    const res = await this.http({
      url,
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(res.text);
    } catch {
      /* non-JSON error bodies are reported below */
    }
    if (res.status < 200 || res.status >= 300) {
      const err = json.error as { message?: string } | string | undefined;
      const msg = typeof err === "string" ? err : err?.message ?? res.text.slice(0, 300);
      throw new Error(`AI provider error (HTTP ${res.status}): ${msg}`);
    }
    return json;
  }

  private async openAiChat(base: string, model: string, system: string, user: string, jsonMode: boolean): Promise<string> {
    const headers: Record<string, string> = {};
    if (this.settings.apiKey.trim()) headers.Authorization = `Bearer ${this.settings.apiKey.trim()}`;
    const body: Record<string, unknown> = {
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      temperature: 0.3,
    };
    if (jsonMode) body.response_format = { type: "json_object" };
    const json = await this.post(`${base}/chat/completions`, headers, body);
    const choices = json.choices as { message?: { content?: string } }[] | undefined;
    return choices?.[0]?.message?.content ?? "";
  }

  private async anthropic(base: string, model: string, system: string, user: string): Promise<string> {
    const json = await this.post(
      `${base}/messages`,
      { "x-api-key": this.settings.apiKey.trim(), "anthropic-version": "2023-06-01" },
      { model, max_tokens: 2048, system, messages: [{ role: "user", content: user }] }
    );
    const content = json.content as { type: string; text?: string }[] | undefined;
    return content?.filter((c) => c.type === "text").map((c) => c.text).join("") ?? "";
  }

  private async gemini(base: string, model: string, system: string, user: string): Promise<string> {
    const json = await this.post(
      `${base}/models/${encodeURIComponent(model)}:generateContent`,
      { "x-goog-api-key": this.settings.apiKey.trim() },
      {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [{ text: user }] }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.3 },
      }
    );
    const candidates = json.candidates as { content?: { parts?: { text?: string }[] } }[] | undefined;
    return candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
  }

  private async ollama(base: string, model: string, system: string, user: string): Promise<string> {
    const json = await this.post(`${base}/api/chat`, {}, {
      model,
      stream: false,
      format: "json",
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    });
    const message = json.message as { content?: string } | undefined;
    return message?.content ?? "";
  }
}
