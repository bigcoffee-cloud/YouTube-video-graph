import {
  App,
  Editor,
  MarkdownView,
  Menu,
  Modal,
  normalizePath,
  Notice,
  Plugin,
  PluginSettingTab,
  requestUrl,
  setIcon,
  Setting,
  TFile,
} from "obsidian";
import { AiClient } from "./ai";
import { buildVideoCanvas } from "./canvas";
import { VideoGraphView, VIEW_TYPE_VIDEO_GRAPH } from "./graphView";
import { DEFAULT_SETTINGS, effectiveModel, PluginSettings, ProviderId, PROVIDERS } from "./settings";
import { RelatedGroup, sanitizeFileName, VaultWriter } from "./vault";
import { HttpClient, parseVideoId, SearchResult, transcriptToText, YouTubeClient } from "./youtube";

export type Step = "fetch" | "summarize" | "related" | "write";

export const STEP_LABELS: Record<Step, string> = {
  fetch: "Fetching video details and transcript",
  summarize: "Summarizing and extracting keywords",
  related: "Searching YouTube for related videos",
  write: "Writing notes and video graph",
};

const obsidianHttp: HttpClient = async (req) => {
  const res = await requestUrl({
    url: req.url,
    method: req.method ?? "GET",
    headers: req.headers,
    body: req.body,
    throw: false,
  });
  return { status: res.status, text: res.text };
};

const YOUTUBE_URL_RE = /(?:https?:\/\/)?(?:www\.|m\.|music\.)?(?:youtube\.com\/(?:watch\?[^\s)\]]*v=|shorts\/|embed\/|live\/)|youtu\.be\/)[A-Za-z0-9_-]{11}[^\s)\]]*/;

export function findYouTubeUrl(text: string): string | null {
  return text.match(YOUTUBE_URL_RE)?.[0] ?? null;
}

export default class YouTubeGraphPlugin extends Plugin {
  settings: PluginSettings = DEFAULT_SETTINGS;
  private inFlight = new Set<string>();

  async onload(): Promise<void> {
    await this.loadSettings();
    this.registerView(VIEW_TYPE_VIDEO_GRAPH, (leaf) => new VideoGraphView(leaf, this));
    this.addRibbonIcon("youtube", "Open video graph", () => void this.openGraphView());

    this.addCommand({
      id: "analyze-youtube-video",
      name: "Analyze YouTube video…",
      callback: () => this.openAnalyzeModal(),
    });
    this.addCommand({
      id: "analyze-current-note",
      name: "Analyze current video note (expand graph)",
      checkCallback: (checking) => {
        const id = this.videoIdFromContext();
        if (!id) return false;
        if (!checking) void this.analyzeVideo(id);
        return true;
      },
    });
    this.addCommand({
      id: "open-video-graph",
      name: "Open video graph",
      callback: () => void this.openGraphView(),
    });

    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu: Menu, editor: Editor) => {
        const text = editor.getSelection() || editor.getLine(editor.getCursor().line);
        const url = findYouTubeUrl(text);
        const id = url ? parseVideoId(url) : null;
        if (!id) return;
        menu.addItem((item) =>
          item
            .setTitle("Summarize & map related videos")
            .setIcon("youtube")
            .onClick(() => void this.analyzeVideo(id))
        );
      })
    );

    this.addSettingTab(new YouTubeGraphSettingTab(this.app, this));
  }

  onunload(): void {
    this.app.workspace.detachLeavesOfType(VIEW_TYPE_VIDEO_GRAPH);
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  private videoIdFromContext(): string | null {
    const file = this.app.workspace.getActiveFile();
    if (file) {
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (typeof fm?.video_id === "string") return fm.video_id;
    }
    const editor = this.app.workspace.getActiveViewOfType(MarkdownView)?.editor;
    if (editor) {
      const url = findYouTubeUrl(editor.getSelection() || editor.getLine(editor.getCursor().line));
      if (url) return parseVideoId(url);
    }
    return null;
  }

  openAnalyzeModal(initial?: string): void {
    new AnalyzeModal(this.app, this, initial).open();
  }

  async openGraphView(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_VIDEO_GRAPH)[0];
    const leaf = existing ?? this.app.workspace.getLeaf("tab");
    if (!existing) await leaf.setViewState({ type: VIEW_TYPE_VIDEO_GRAPH, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  /** Runs the analysis with a progress notice; used by commands, the context menu and the graph view. */
  async analyzeVideo(id: string): Promise<TFile | null> {
    const notice = new Notice("YouTube Video Graph: starting…", 0);
    try {
      const file = await this.runPipeline(id, (step) => notice.setMessage(`YouTube Video Graph: ${STEP_LABELS[step]}…`));
      notice.hide();
      if (file) {
        new Notice(`Analyzed “${file.basename}”`);
        await this.app.workspace.getLeaf(false).openFile(file);
      }
      return file;
    } catch (err) {
      notice.hide();
      new Notice(`YouTube Video Graph: ${(err as Error).message}`, 10000);
      console.error(err);
      return null;
    }
  }

  async runPipeline(id: string, onStep: (step: Step) => void): Promise<TFile | null> {
    if (this.inFlight.has(id)) throw new Error("This video is already being analyzed.");
    this.inFlight.add(id);
    try {
      const s = this.settings;
      const yt = new YouTubeClient(obsidianHttp, s.transcriptLanguage || "en");
      const ai = new AiClient(obsidianHttp, s);

      onStep("fetch");
      const { info, transcript } = await yt.getVideo(id);

      onStep("summarize");
      const analysis = await ai.analyze({
        title: info.title,
        channel: info.channel,
        description: info.description,
        tags: info.tags,
        transcript: transcript ? transcriptToText(transcript, s.maxTranscriptChars) : null,
      });

      onStep("related");
      const groups: RelatedGroup[] = [];
      const results = await mapLimit(analysis.keywords, 2, async (kw) => {
        try {
          return await yt.search(kw, s.resultsPerKeyword + 6);
        } catch (err) {
          console.warn(`YouTube Video Graph: search failed for "${kw}"`, err);
          return [] as SearchResult[];
        }
      });
      analysis.keywords.forEach((keyword, i) => {
        const videos: SearchResult[] = [];
        const seen = new Set<string>();
        for (const r of results[i] ?? []) {
          if (videos.length >= s.resultsPerKeyword) break;
          if (r.id === id || seen.has(r.id)) continue;
          seen.add(r.id);
          videos.push(r);
        }
        groups.push({ keyword, videos });
      });

      onStep("write");
      const writer = new VaultWriter(this.app, s);
      const canvasPath = s.createCanvas
        ? normalizePath(`${writer.graphsFolder}/${sanitizeFileName(info.title)} (${info.id}).canvas`)
        : undefined;
      const { file, related, keywordLinks } = await writer.writeAnalyzedVideo(info, transcript, analysis, groups, canvasPath);

      if (canvasPath) {
        await writer.ensureFolder(writer.graphsFolder);
        const data = buildVideoCanvas(file, groups, related, keywordLinks);
        const existing = this.app.vault.getAbstractFileByPath(canvasPath);
        const canvas =
          existing instanceof TFile
            ? (await this.app.vault.modify(existing, data), existing)
            : await this.app.vault.create(canvasPath, data);
        if (s.openCanvasAfterAnalysis) await this.app.workspace.getLeaf("tab").openFile(canvas);
      }
      return file;
    } finally {
      this.inFlight.delete(id);
    }
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

class AnalyzeModal extends Modal {
  private running = false;

  constructor(app: App, private plugin: YouTubeGraphPlugin, private initial?: string) {
    super(app);
  }

  async onOpen(): Promise<void> {
    const { contentEl } = this;
    this.modalEl.addClass("ytg-modal");
    contentEl.empty();
    this.setTitle("Analyze a YouTube video");
    contentEl.createEl("p", {
      cls: "ytg-modal-lead",
      text: `Paste a video link. It will be summarized with ${PROVIDERS[this.plugin.settings.provider].label} (${effectiveModel(this.plugin.settings)}), and its keywords will be used to find related videos.`,
    });

    const form = contentEl.createEl("form", { cls: "ytg-modal-form" });
    const input = form.createEl("input", {
      type: "text",
      cls: "ytg-url-input",
      attr: { placeholder: "https://www.youtube.com/watch?v=…", spellcheck: "false" },
    });
    input.value = this.initial ?? "";
    const submit = form.createEl("button", { cls: "mod-cta", text: "Analyze", attr: { type: "submit" } });
    const error = contentEl.createDiv({ cls: "ytg-modal-error is-hidden" });
    const steps = contentEl.createDiv({ cls: "ytg-steps is-hidden" });
    const stepEls = new Map<Step, HTMLElement>();
    for (const step of Object.keys(STEP_LABELS) as Step[]) {
      const row = steps.createDiv({ cls: "ytg-step" });
      setIcon(row.createSpan({ cls: "ytg-step-icon" }), "circle");
      row.createSpan({ text: STEP_LABELS[step] });
      stepEls.set(step, row);
    }

    if (!input.value) {
      try {
        const clip = await navigator.clipboard.readText();
        const url = findYouTubeUrl(clip);
        if (url) input.value = url;
      } catch {
        /* clipboard access is optional */
      }
    }
    window.setTimeout(() => input.focus(), 0);

    form.onsubmit = async (ev) => {
      ev.preventDefault();
      if (this.running) return;
      const id = parseVideoId(input.value);
      error.addClass("is-hidden");
      if (!id) {
        error.setText("That doesn't look like a YouTube video link. Try a youtube.com/watch, youtu.be or /shorts/ URL.");
        error.removeClass("is-hidden");
        return;
      }
      this.running = true;
      input.disabled = true;
      submit.disabled = true;
      submit.setText("Working…");
      steps.removeClass("is-hidden");
      const order = Object.keys(STEP_LABELS) as Step[];
      const mark = (current: Step | null, failed = false) => {
        const ci = current ? order.indexOf(current) : order.length;
        order.forEach((step, i) => {
          const row = stepEls.get(step)!;
          const icon = row.querySelector(".ytg-step-icon") as HTMLElement;
          row.toggleClass("is-done", i < ci);
          row.toggleClass("is-active", i === ci && !failed);
          row.toggleClass("is-failed", i === ci && failed);
          setIcon(icon, i < ci ? "check-circle-2" : i === ci ? (failed ? "x-circle" : "loader-2") : "circle");
        });
      };
      let currentStep: Step = "fetch";
      try {
        const file = await this.plugin.runPipeline(id, (step) => {
          currentStep = step;
          mark(step);
        });
        mark(null);
        if (file) {
          await this.app.workspace.getLeaf(false).openFile(file);
          new Notice(`Analyzed “${file.basename}”`);
        }
        this.close();
      } catch (err) {
        mark(currentStep, true);
        error.setText((err as Error).message);
        error.removeClass("is-hidden");
        input.disabled = false;
        submit.disabled = false;
        submit.setText("Try again");
        this.running = false;
      }
    };
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class YouTubeGraphSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: YouTubeGraphPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();

    new Setting(containerEl).setName("AI provider").setHeading();
    new Setting(containerEl)
      .setName("Provider")
      .setDesc("Used to summarize videos and extract keywords. YouTube itself needs no API key.")
      .addDropdown((dd) => {
        for (const [id, p] of Object.entries(PROVIDERS)) dd.addOption(id, p.label);
        dd.setValue(s.provider).onChange(async (v) => {
          s.provider = v as ProviderId;
          s.model = "";
          s.baseUrl = "";
          await this.plugin.saveSettings();
          this.display();
        });
      });
    const preset = PROVIDERS[s.provider];
    new Setting(containerEl)
      .setName("API key")
      .setDesc(preset.needsKey ? `Your ${preset.label} API key. Stored in this vault's plugin data.` : "Optional for this provider.")
      .addText((t) => {
        t.inputEl.type = "password";
        t.setPlaceholder(preset.needsKey ? "Required" : "Optional")
          .setValue(s.apiKey)
          .onChange(async (v) => {
            s.apiKey = v.trim();
            await this.plugin.saveSettings();
          });
      });
    new Setting(containerEl)
      .setName("Model")
      .setDesc("Leave empty to use the default shown.")
      .addText((t) =>
        t
          .setPlaceholder(preset.defaultModel)
          .setValue(s.model)
          .onChange(async (v) => {
            s.model = v.trim();
            await this.plugin.saveSettings();
          })
      );
    new Setting(containerEl)
      .setName("Base URL")
      .setDesc("Change for proxies, OpenRouter, Groq, LM Studio or a remote Ollama.")
      .addText((t) =>
        t
          .setPlaceholder(preset.defaultBaseUrl)
          .setValue(s.baseUrl)
          .onChange(async (v) => {
            s.baseUrl = v.trim();
            await this.plugin.saveSettings();
          })
      );
    new Setting(containerEl)
      .setName("Test connection")
      .setDesc("Sends a tiny request to check the provider, key and model.")
      .addButton((b) =>
        b.setButtonText("Test").onClick(async () => {
          b.setDisabled(true).setButtonText("Testing…");
          try {
            const result = await new AiClient(obsidianHttp, s).analyze({
              title: "How bees make honey",
              channel: "Test",
              description: "Bees collect nectar, store it in honeycomb and evaporate the water to make honey.",
              tags: ["bees", "honey"],
              transcript: null,
            });
            new Notice(`Connected. Sample keywords: ${result.keywords.join(", ")}`);
          } catch (err) {
            new Notice((err as Error).message, 10000);
          } finally {
            b.setDisabled(false).setButtonText("Test");
          }
        })
      );

    new Setting(containerEl).setName("Analysis").setHeading();
    new Setting(containerEl)
      .setName("Summary language")
      .setDesc("Language the summary and key points are written in.")
      .addText((t) =>
        t.setValue(s.outputLanguage).onChange(async (v) => {
          s.outputLanguage = v.trim() || "English";
          await this.plugin.saveSettings();
        })
      );
    new Setting(containerEl)
      .setName("Preferred transcript language")
      .setDesc("Language code such as en, es or ja. Falls back to any available captions.")
      .addText((t) =>
        t.setValue(s.transcriptLanguage).onChange(async (v) => {
          s.transcriptLanguage = v.trim() || "en";
          await this.plugin.saveSettings();
        })
      );
    new Setting(containerEl)
      .setName("Transcript length sent to AI")
      .setDesc("Maximum characters of transcript included in the prompt. Lower this for small local models.")
      .addText((t) =>
        t.setValue(String(s.maxTranscriptChars)).onChange(async (v) => {
          const n = Number(v);
          if (Number.isFinite(n) && n >= 1000) {
            s.maxTranscriptChars = Math.round(n);
            await this.plugin.saveSettings();
          }
        })
      );
    new Setting(containerEl)
      .setName("Keywords per video")
      .addSlider((sl) =>
        sl.setLimits(2, 12, 1).setValue(s.keywordCount).setDynamicTooltip().onChange(async (v) => {
          s.keywordCount = v;
          await this.plugin.saveSettings();
        })
      );
    new Setting(containerEl)
      .setName("Related videos per keyword")
      .addSlider((sl) =>
        sl.setLimits(1, 8, 1).setValue(s.resultsPerKeyword).setDynamicTooltip().onChange(async (v) => {
          s.resultsPerKeyword = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl).setName("Notes and graph").setHeading();
    new Setting(containerEl)
      .setName("Folder")
      .setDesc("Videos, keywords and canvases are created in sub-folders here.")
      .addText((t) =>
        t.setValue(s.rootFolder).onChange(async (v) => {
          s.rootFolder = v.trim() || "YouTube Graph";
          await this.plugin.saveSettings();
        })
      );
    new Setting(containerEl)
      .setName("Create keyword notes")
      .setDesc("Keyword hub notes connect videos that share a keyword in Obsidian's graph view.")
      .addToggle((tg) =>
        tg.setValue(s.createKeywordNotes).onChange(async (v) => {
          s.createKeywordNotes = v;
          await this.plugin.saveSettings();
        })
      );
    new Setting(containerEl)
      .setName("Create canvas for each video")
      .setDesc("Writes a .canvas with the video, its keywords and related videos laid out as a map.")
      .addToggle((tg) =>
        tg.setValue(s.createCanvas).onChange(async (v) => {
          s.createCanvas = v;
          await this.plugin.saveSettings();
        })
      );
    new Setting(containerEl)
      .setName("Open canvas after analysis")
      .addToggle((tg) =>
        tg.setValue(s.openCanvasAfterAnalysis).onChange(async (v) => {
          s.openCanvasAfterAnalysis = v;
          await this.plugin.saveSettings();
        })
      );
    new Setting(containerEl)
      .setName("Include transcript in note")
      .setDesc("Adds the full transcript in a collapsed callout.")
      .addToggle((tg) =>
        tg.setValue(s.includeTranscript).onChange(async (v) => {
          s.includeTranscript = v;
          await this.plugin.saveSettings();
        })
      );
  }
}
