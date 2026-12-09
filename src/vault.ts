import { App, normalizePath, TFile, TFolder } from "obsidian";
import type { VideoAnalysis } from "./ai";
import type { PluginSettings } from "./settings";
import {
  formatDuration,
  SearchResult,
  thumbnailUrl,
  Transcript,
  transcriptToText,
  VideoInfo,
  watchUrl,
} from "./youtube";

export const START_MARK = "<!-- yt-graph:start -->";
export const END_MARK = "<!-- yt-graph:end -->";

export interface RelatedGroup {
  keyword: string;
  videos: SearchResult[];
}

export interface VideoFrontmatter {
  type?: string;
  video_id?: string;
  title?: string;
  channel?: string;
  status?: "analyzed" | "stub";
  keywords?: string[];
  discovered_from?: string[];
  found_via?: string[];
}

export function sanitizeFileName(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|#^[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 90)
    .replace(/[.\s]+$/, "");
  return cleaned || "Untitled video";
}

function aliasText(text: string): string {
  return text.replace(/[|[\]]/g, " ").replace(/\s+/g, " ").trim();
}

export function wikiLink(file: TFile | string, alias?: string): string {
  const path = (typeof file === "string" ? file : file.path).replace(/\.md$/, "");
  return alias ? `[[${path}|${aliasText(alias)}]]` : `[[${path}]]`;
}

function compactNumber(n?: number): string | undefined {
  if (n === undefined || !Number.isFinite(n)) return undefined;
  return new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(n) + " views";
}

export function replaceGenerated(existing: string, generated: string): string {
  const block = `${START_MARK}\n${generated.trim()}\n${END_MARK}`;
  const s = existing.indexOf(START_MARK);
  const e = existing.indexOf(END_MARK);
  if (s !== -1 && e > s) return existing.slice(0, s) + block + existing.slice(e + END_MARK.length);
  const fmEnd = existing.startsWith("---") ? existing.indexOf("\n---", 3) : -1;
  if (fmEnd !== -1) {
    const cut = fmEnd + 4;
    return existing.slice(0, cut) + "\n" + block + "\n" + existing.slice(cut).replace(/^\n+/, "");
  }
  return block + "\n\n" + existing;
}

export class VaultWriter {
  private runCache = new Map<string, TFile>();

  constructor(private app: App, private settings: PluginSettings) {}

  get root(): string {
    return normalizePath(this.settings.rootFolder.trim() || "YouTube Graph");
  }
  get videosFolder(): string {
    return normalizePath(`${this.root}/Videos`);
  }
  get keywordsFolder(): string {
    return normalizePath(`${this.root}/Keywords`);
  }
  get graphsFolder(): string {
    return normalizePath(`${this.root}/Graphs`);
  }

  async ensureFolder(path: string): Promise<void> {
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFolder) return;
    if (existing) throw new Error(`"${path}" exists and is not a folder.`);
    await this.app.vault.createFolder(path).catch((err: Error) => {
      if (!/already exists/i.test(err.message)) throw err;
    });
  }

  findVideoFile(id: string): TFile | null {
    const cached = this.runCache.get(id);
    if (cached && this.app.vault.getAbstractFileByPath(cached.path)) return cached;
    for (const file of this.app.vault.getMarkdownFiles()) {
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (fm?.video_id === id) {
        this.runCache.set(id, file);
        return file;
      }
    }
    return null;
  }

  private uniquePath(folder: string, baseName: string, suffix: string, ext = "md"): string {
    let path = normalizePath(`${folder}/${baseName}.${ext}`);
    if (!this.app.vault.getAbstractFileByPath(path)) return path;
    path = normalizePath(`${folder}/${baseName} (${suffix}).${ext}`);
    let i = 2;
    while (this.app.vault.getAbstractFileByPath(path)) {
      path = normalizePath(`${folder}/${baseName} (${suffix} ${i++}).${ext}`);
    }
    return path;
  }

  private async upsert(id: string, title: string, generated: string): Promise<TFile> {
    const existing = this.findVideoFile(id);
    if (existing) {
      await this.app.vault.process(existing, (data) => replaceGenerated(data, generated));
      return existing;
    }
    await this.ensureFolder(this.videosFolder);
    const path = this.uniquePath(this.videosFolder, sanitizeFileName(title), id);
    const file = await this.app.vault.create(path, `${START_MARK}\n${generated.trim()}\n${END_MARK}\n`);
    this.runCache.set(id, file);
    return file;
  }

  async keywordFile(keyword: string): Promise<TFile | string> {
    const path = normalizePath(`${this.keywordsFolder}/${sanitizeFileName(keyword)}.md`);
    if (!this.settings.createKeywordNotes) return path;
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) return existing;
    await this.ensureFolder(this.keywordsFolder);
    const file = await this.app.vault.create(
      path,
      `# ${keyword}\n\nKeyword hub for the YouTube video graph. Videos about **${keyword}** link here — see backlinks or open the Video Graph view.\n`
    );
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      fm.type = "youtube-keyword";
      fm.keyword = keyword;
      fm.tags = ["youtube-keyword"];
    });
    return file;
  }

  async writeAnalyzedVideo(
    info: VideoInfo,
    transcript: Transcript | null,
    analysis: VideoAnalysis,
    groups: RelatedGroup[],
    canvasPath?: string
  ): Promise<{ file: TFile; related: Map<string, TFile>; keywordLinks: Map<string, TFile | string> }> {
    const keywordLinks = new Map<string, TFile | string>();
    for (const k of analysis.keywords) keywordLinks.set(k, await this.keywordFile(k));

    const existing = this.findVideoFile(info.id);
    const file = existing ?? (await this.upsert(info.id, info.title, "Analyzing…"));
    const related = new Map<string, TFile>();
    for (const group of groups) {
      for (const video of group.videos) {
        const stub = await this.writeStub(video, file, group.keyword, keywordLinks.get(group.keyword));
        related.set(video.id, stub);
      }
    }

    const meta = [
      `**${info.channel}**`,
      formatDuration(info.durationSeconds),
      compactNumber(info.viewCount),
      `[Watch on YouTube](${info.url})`,
    ].filter(Boolean);

    const lines: string[] = [];
    lines.push(`[![${aliasText(info.title)}](${info.thumbnail})](${info.url})`, "", meta.join(" · "), "");
    if (canvasPath) lines.push(`Map: ${wikiLink(canvasPath, "Open this video's graph")}`, "");
    lines.push("## Summary", "", analysis.summary, "");
    if (analysis.keyPoints.length) {
      lines.push("## Key points", "", ...analysis.keyPoints.map((p) => `- ${p}`), "");
    }
    lines.push("## Keywords", "");
    lines.push(
      analysis.keywords.map((k) => wikiLink(keywordLinks.get(k) ?? k, k)).join(" · ") || "_No keywords extracted._",
      ""
    );
    if (analysis.topics.length) lines.push(`Topics: ${analysis.topics.map((t) => `#${t.replace(/[^\p{L}\p{N}_/-]+/gu, "-")}`).join(" ")}`, "");
    lines.push("## Related videos", "");
    if (!groups.some((g) => g.videos.length)) lines.push("_No related videos found._", "");
    for (const group of groups) {
      if (!group.videos.length) continue;
      lines.push(`### ${wikiLink(keywordLinks.get(group.keyword) ?? group.keyword, group.keyword)}`, "");
      for (const v of group.videos) {
        const stub = related.get(v.id);
        const details = [v.channel, v.duration, v.views].filter(Boolean).join(" · ");
        lines.push(`- ![|120](${v.thumbnail}) ${stub ? wikiLink(stub, v.title) : v.title} — ${details}`);
      }
      lines.push("");
    }

    const prevFm = this.app.metadataCache.getFileCache(file)?.frontmatter as VideoFrontmatter | undefined;
    if (prevFm?.discovered_from?.length) {
      lines.push("## Discovered from", "", ...prevFm.discovered_from.map((l) => `- ${l}`), "");
    }

    if (this.settings.includeTranscript) {
      if (transcript) {
        const label = `${transcript.language}${transcript.autoGenerated ? ", auto-generated" : ""}`;
        const text = transcriptToText(transcript, 200000);
        lines.push(`> [!quote]- Transcript (${label})`, ...text.split("\n").map((l) => `> ${l}`), "");
      } else {
        lines.push("> [!warning] No transcript was available, so the summary is based on the title and description.", "");
      }
    }

    await this.app.vault.process(file, (data) => replaceGenerated(data, lines.join("\n")));
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      fm.type = "youtube-video";
      fm.status = "analyzed";
      fm.video_id = info.id;
      fm.title = info.title;
      fm.channel = info.channel;
      fm.url = info.url;
      fm.thumbnail = info.thumbnail;
      if (info.durationSeconds) fm.duration = formatDuration(info.durationSeconds);
      fm.keywords = analysis.keywords;
      fm.related = [...related.values()].map((f) => wikiLink(f));
      fm.analyzed = new Date().toISOString().slice(0, 10);
      fm.tags = Array.from(new Set([...(Array.isArray(fm.tags) ? fm.tags : []), "youtube-video"]));
    });
    return { file, related, keywordLinks };
  }

  async writeStub(video: SearchResult, parent: TFile, keyword: string, keywordLink?: TFile | string): Promise<TFile> {
    const existing = this.findVideoFile(video.id);
    const prevFm = existing
      ? (this.app.metadataCache.getFileCache(existing)?.frontmatter as VideoFrontmatter | undefined)
      : undefined;
    const parentLink = wikiLink(parent);
    const discovered = Array.from(new Set([...(prevFm?.discovered_from ?? []), parentLink]));
    const via = Array.from(new Set([...(prevFm?.found_via ?? []), keyword]));

    if (prevFm?.status === "analyzed" && existing) {
      await this.app.fileManager.processFrontMatter(existing, (fm) => {
        fm.discovered_from = discovered;
        fm.found_via = via;
      });
      return existing;
    }

    const kwLink = (k: string) => (k === keyword && keywordLink ? wikiLink(keywordLink, k) : wikiLink(`${this.keywordsFolder}/${sanitizeFileName(k)}`, k));
    const details = [`**${video.channel || "Unknown channel"}**`, video.duration, video.views, video.published].filter(Boolean);
    const generated = [
      `[![${aliasText(video.title)}](${video.thumbnail || thumbnailUrl(video.id)})](${video.url || watchUrl(video.id)})`,
      "",
      details.join(" · "),
      "",
      `Found via ${via.map(kwLink).join(", ")} while exploring:`,
      ...discovered.map((l) => `- ${l}`),
      "",
      "> [!tip] Not analyzed yet",
      "> Run **YouTube Video Graph: Analyze current video note** (or use the Expand button in the Video Graph view) to summarize this video and grow the graph from it.",
    ].join("\n");
    const file = await this.upsert(video.id, video.title, generated);
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      fm.type = "youtube-video";
      fm.status = "stub";
      fm.video_id = video.id;
      fm.title = video.title;
      fm.channel = video.channel;
      fm.url = video.url || watchUrl(video.id);
      fm.thumbnail = video.thumbnail || thumbnailUrl(video.id);
      if (video.duration) fm.duration = video.duration;
      fm.discovered_from = discovered;
      fm.found_via = via;
      fm.tags = Array.from(new Set([...(Array.isArray(fm.tags) ? fm.tags : []), "youtube-video"]));
    });
    return file;
  }
}
