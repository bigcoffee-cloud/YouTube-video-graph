export type ProviderId = "openai" | "anthropic" | "gemini" | "ollama" | "openai-compatible";

export interface ProviderPreset {
  label: string;
  defaultModel: string;
  defaultBaseUrl: string;
  needsKey: boolean;
}

export const PROVIDERS: Record<ProviderId, ProviderPreset> = {
  openai: {
    label: "OpenAI",
    defaultModel: "gpt-4o-mini",
    defaultBaseUrl: "https://api.openai.com/v1",
    needsKey: true,
  },
  anthropic: {
    label: "Anthropic (Claude)",
    defaultModel: "claude-3-5-haiku-latest",
    defaultBaseUrl: "https://api.anthropic.com/v1",
    needsKey: true,
  },
  gemini: {
    label: "Google Gemini",
    defaultModel: "gemini-2.0-flash",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    needsKey: true,
  },
  ollama: {
    label: "Ollama (local)",
    defaultModel: "llama3.1",
    defaultBaseUrl: "http://localhost:11434",
    needsKey: false,
  },
  "openai-compatible": {
    label: "OpenAI-compatible (OpenRouter, Groq, LM Studio, …)",
    defaultModel: "openai/gpt-4o-mini",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    needsKey: false,
  },
};

export interface PluginSettings {
  provider: ProviderId;
  apiKey: string;
  model: string;
  baseUrl: string;
  outputLanguage: string;
  transcriptLanguage: string;
  maxTranscriptChars: number;
  keywordCount: number;
  resultsPerKeyword: number;
  rootFolder: string;
  createKeywordNotes: boolean;
  createCanvas: boolean;
  openCanvasAfterAnalysis: boolean;
  includeTranscript: boolean;
}

export const DEFAULT_SETTINGS: PluginSettings = {
  provider: "openai",
  apiKey: "",
  model: "",
  baseUrl: "",
  outputLanguage: "English",
  transcriptLanguage: "en",
  maxTranscriptChars: 40000,
  keywordCount: 6,
  resultsPerKeyword: 3,
  rootFolder: "YouTube Graph",
  createKeywordNotes: true,
  createCanvas: true,
  openCanvasAfterAnalysis: false,
  includeTranscript: true,
};

export function effectiveModel(s: PluginSettings): string {
  return s.model.trim() || PROVIDERS[s.provider].defaultModel;
}

export function effectiveBaseUrl(s: PluginSettings): string {
  return (s.baseUrl.trim() || PROVIDERS[s.provider].defaultBaseUrl).replace(/\/+$/, "");
}
