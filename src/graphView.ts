import { debounce, ItemView, setIcon, TFile, WorkspaceLeaf } from "obsidian";
import type YouTubeGraphPlugin from "./main";

export const VIEW_TYPE_VIDEO_GRAPH = "youtube-video-graph";

const SVG_NS = "http://www.w3.org/2000/svg";

type NodeKind = "video" | "keyword";

interface GraphNode {
  id: string;
  file: TFile;
  kind: NodeKind;
  label: string;
  channel?: string;
  videoId?: string;
  thumbnail?: string;
  analyzed: boolean;
  degree: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  fixed: boolean;
  el?: SVGGElement;
}

interface GraphEdge {
  source: GraphNode;
  target: GraphNode;
  el?: SVGLineElement;
}

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}, parent?: Element): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  parent?.appendChild(el);
  return el;
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

export class VideoGraphView extends ItemView {
  private nodes: GraphNode[] = [];
  private edges: GraphEdge[] = [];
  private positions = new Map<string, { x: number; y: number }>();
  private svgEl!: SVGSVGElement;
  private viewport!: SVGGElement;
  private edgeLayer!: SVGGElement;
  private nodeLayer!: SVGGElement;
  private statsEl!: HTMLElement;
  private emptyEl!: HTMLElement;
  private detailEl!: HTMLElement;
  private filterInput!: HTMLInputElement;
  private showKeywords = true;
  private scale = 1;
  private tx = 0;
  private ty = 0;
  private alpha = 1;
  private frame: number | null = null;
  private selected: GraphNode | null = null;
  private hovered: GraphNode | null = null;
  private dragging: GraphNode | null = null;
  private filter = "";
  private didFit = false;

  constructor(leaf: WorkspaceLeaf, private plugin: YouTubeGraphPlugin) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_VIDEO_GRAPH;
  }
  getDisplayText(): string {
    return "Video graph";
  }
  getIcon(): string {
    return "youtube";
  }

  async onOpen(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    root.addClass("ytg-view");

    const toolbar = root.createDiv({ cls: "ytg-toolbar" });
    const analyzeBtn = toolbar.createEl("button", { cls: "mod-cta ytg-btn" });
    setIcon(analyzeBtn.createSpan({ cls: "ytg-btn-icon" }), "plus");
    analyzeBtn.createSpan({ text: "Analyze video" });
    analyzeBtn.onclick = () => this.plugin.openAnalyzeModal();

    this.filterInput = toolbar.createEl("input", { type: "search", cls: "ytg-filter", attr: { placeholder: "Filter videos…" } });
    this.filterInput.oninput = () => {
      this.filter = this.filterInput.value.trim().toLowerCase();
      this.applyHighlight();
    };

    const kwToggle = toolbar.createEl("label", { cls: "ytg-toggle" });
    const kwBox = kwToggle.createEl("input", { type: "checkbox" });
    kwBox.checked = this.showKeywords;
    kwToggle.appendText("Keywords");
    kwBox.onchange = () => {
      this.showKeywords = kwBox.checked;
      this.rebuild();
    };

    const fitBtn = toolbar.createEl("button", { cls: "clickable-icon ytg-icon-btn", attr: { "aria-label": "Fit to view" } });
    setIcon(fitBtn, "maximize");
    fitBtn.onclick = () => this.fit();
    const refreshBtn = toolbar.createEl("button", { cls: "clickable-icon ytg-icon-btn", attr: { "aria-label": "Re-layout" } });
    setIcon(refreshBtn, "refresh-cw");
    refreshBtn.onclick = () => {
      this.positions.clear();
      this.didFit = false;
      this.rebuild();
    };
    this.statsEl = toolbar.createDiv({ cls: "ytg-stats" });

    const stage = root.createDiv({ cls: "ytg-stage" });
    this.svgEl = svg("svg", { class: "ytg-svg" }, stage);
    this.viewport = svg("g", {}, this.svgEl);
    this.edgeLayer = svg("g", { class: "ytg-edges" }, this.viewport);
    this.nodeLayer = svg("g", { class: "ytg-nodes" }, this.viewport);

    this.emptyEl = stage.createDiv({ cls: "ytg-empty" });
    this.emptyEl.createEl("h3", { text: "Your video graph is empty" });
    this.emptyEl.createEl("p", {
      text: "Analyze a YouTube video to get an AI summary, its keywords and related videos. Every video becomes a node; keywords connect them.",
    });
    const emptyBtn = this.emptyEl.createEl("button", { cls: "mod-cta", text: "Analyze your first video" });
    emptyBtn.onclick = () => this.plugin.openAnalyzeModal();

    this.detailEl = stage.createDiv({ cls: "ytg-detail is-hidden" });

    const legend = stage.createDiv({ cls: "ytg-legend" });
    for (const [cls, text] of [["is-analyzed", "Analyzed"], ["is-stub", "Discovered"], ["is-keyword", "Keyword"]]) {
      const item = legend.createDiv({ cls: "ytg-legend-item" });
      item.createSpan({ cls: `ytg-dot ${cls}` });
      item.appendText(text);
    }

    this.attachInteractions();
    this.rebuild();

    const refresh = debounce(() => this.rebuild(), 600, true);
    this.registerEvent(this.app.metadataCache.on("resolved", refresh));
    this.registerEvent(this.app.vault.on("delete", refresh));
    this.registerEvent(this.app.vault.on("rename", refresh));
  }

  async onClose(): Promise<void> {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
  }

  private collect(): { nodes: GraphNode[]; edges: GraphEdge[] } {
    const byPath = new Map<string, GraphNode>();
    for (const file of this.app.vault.getMarkdownFiles()) {
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (!fm) continue;
      let kind: NodeKind | null = null;
      if (fm.type === "youtube-video" && fm.video_id) kind = "video";
      else if (fm.type === "youtube-keyword" && this.showKeywords) kind = "keyword";
      if (!kind) continue;
      const prev = this.positions.get(file.path);
      byPath.set(file.path, {
        id: file.path,
        file,
        kind,
        label: kind === "video" ? String(fm.title ?? file.basename) : String(fm.keyword ?? file.basename),
        channel: fm.channel,
        videoId: fm.video_id,
        thumbnail: fm.video_id ? `https://i.ytimg.com/vi/${fm.video_id}/mqdefault.jpg` : undefined,
        analyzed: fm.status === "analyzed",
        degree: 0,
        x: prev?.x ?? (Math.random() - 0.5) * 600,
        y: prev?.y ?? (Math.random() - 0.5) * 600,
        vx: 0,
        vy: 0,
        fixed: false,
      });
    }
    const edges: GraphEdge[] = [];
    const seen = new Set<string>();
    const links = this.app.metadataCache.resolvedLinks;
    for (const [from, targets] of Object.entries(links)) {
      const a = byPath.get(from);
      if (!a) continue;
      for (const to of Object.keys(targets)) {
        const b = byPath.get(to);
        if (!b || a === b) continue;
        if (a.kind === "keyword" && b.kind === "keyword") continue;
        const key = a.id < b.id ? `${a.id}\u0000${b.id}` : `${b.id}\u0000${a.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({ source: a, target: b });
        a.degree++;
        b.degree++;
      }
    }
    return { nodes: [...byPath.values()], edges };
  }

  rebuild(): void {
    if (!this.svgEl) return;
    const { nodes, edges } = this.collect();
    this.nodes = nodes;
    this.edges = edges;
    const selectedId = this.selected?.id;
    this.selected = nodes.find((n) => n.id === selectedId) ?? null;

    this.edgeLayer.replaceChildren();
    this.nodeLayer.replaceChildren();
    for (const e of edges) {
      e.el = svg("line", { class: `ytg-edge ${e.source.kind === "keyword" || e.target.kind === "keyword" ? "is-keyword" : "is-video"}` }, this.edgeLayer);
    }
    for (const n of nodes) n.el = this.renderNode(n);

    const videos = nodes.filter((n) => n.kind === "video");
    const analyzed = videos.filter((n) => n.analyzed).length;
    const keywords = nodes.length - videos.length;
    this.statsEl.setText(`${videos.length} videos · ${analyzed} analyzed${this.showKeywords ? ` · ${keywords} keywords` : ""}`);
    this.emptyEl.toggleClass("is-hidden", videos.length > 0);

    this.renderDetail();
    this.applyHighlight();
    this.alpha = Math.max(this.alpha, nodes.some((n) => !this.positions.has(n.id)) ? 1 : 0.3);
    this.startSimulation();
  }

  private nodeRadius(n: GraphNode): number {
    if (n.kind === "keyword") return 10;
    return (n.analyzed ? 34 : 22) + Math.min(n.degree, 12);
  }

  private renderNode(n: GraphNode): SVGGElement {
    const g = svg("g", { class: `ytg-node is-${n.kind} ${n.analyzed ? "is-analyzed" : "is-stub"}` }, this.nodeLayer);
    const r = this.nodeRadius(n);
    if (n.kind === "video") {
      svg("circle", { class: "ytg-halo", r: r + 6 }, g);
      svg("circle", { class: "ytg-bg", r }, g);
      const img = svg("image", {
        href: n.thumbnail ?? "",
        x: -r,
        y: -r,
        width: r * 2,
        height: r * 2,
        preserveAspectRatio: "xMidYMid slice",
      }, g);
      img.setAttribute("clip-path", "circle(50%)");
      svg("circle", { class: "ytg-ring", r }, g);
      if (n.analyzed) {
        const badge = svg("g", { class: "ytg-badge", transform: `translate(${r * 0.72}, ${-r * 0.72})` }, g);
        svg("circle", { r: 8 }, badge);
        svg("path", { d: "M-3,-4 L4,0 L-3,4 Z" }, badge);
      }
      const label = svg("text", { class: "ytg-label", y: r + 16, "text-anchor": "middle" }, g);
      label.textContent = truncate(n.label, 34);
    } else {
      const text = truncate(n.label, 28);
      const w = Math.max(48, text.length * 7 + 22);
      svg("rect", { class: "ytg-pill", x: -w / 2, y: -13, width: w, height: 26, rx: 13 }, g);
      const label = svg("text", { class: "ytg-pill-label", y: 4.5, "text-anchor": "middle" }, g);
      label.textContent = text;
    }
    const title = svg("title", {}, g);
    title.textContent = n.kind === "video" ? `${n.label}${n.channel ? ` — ${n.channel}` : ""}` : `Keyword: ${n.label}`;

    g.addEventListener("pointerenter", () => {
      this.hovered = n;
      this.applyHighlight();
    });
    g.addEventListener("pointerleave", () => {
      if (this.hovered === n) this.hovered = null;
      this.applyHighlight();
    });
    g.addEventListener("pointerdown", (ev) => this.startNodeDrag(ev, n));
    g.addEventListener("dblclick", (ev) => {
      ev.stopPropagation();
      void this.openNote(n, ev.metaKey || ev.ctrlKey);
    });
    return g;
  }

  private neighbors(n: GraphNode): Set<GraphNode> {
    const set = new Set<GraphNode>([n]);
    for (const e of this.edges) {
      if (e.source === n) set.add(e.target);
      if (e.target === n) set.add(e.source);
    }
    return set;
  }

  private applyHighlight(): void {
    const focus = this.hovered ?? this.selected;
    const near = focus ? this.neighbors(focus) : null;
    for (const n of this.nodes) {
      const matches = !this.filter || n.label.toLowerCase().includes(this.filter) || (n.channel ?? "").toLowerCase().includes(this.filter);
      n.el?.toggleClass("is-dimmed", (near !== null && !near.has(n)) || !matches);
      n.el?.toggleClass("is-focus", n === focus);
      n.el?.toggleClass("is-selected", n === this.selected);
      n.el?.toggleClass("is-match", !!this.filter && matches);
    }
    for (const e of this.edges) {
      const active = focus !== null && (e.source === focus || e.target === focus);
      e.el?.toggleClass("is-active", active);
      e.el?.toggleClass("is-dimmed", focus !== null && !active);
    }
  }

  private renderDetail(): void {
    const n = this.selected;
    const el = this.detailEl;
    el.empty();
    el.toggleClass("is-hidden", !n);
    if (!n) return;
    const close = el.createEl("button", { cls: "clickable-icon ytg-detail-close", attr: { "aria-label": "Close" } });
    setIcon(close, "x");
    close.onclick = () => {
      this.selected = null;
      this.renderDetail();
      this.applyHighlight();
    };
    if (n.kind === "video") {
      const thumb = el.createDiv({ cls: "ytg-detail-thumb" });
      thumb.createEl("img", { attr: { src: `https://i.ytimg.com/vi/${n.videoId}/hqdefault.jpg`, alt: "" } });
      el.createDiv({ cls: `ytg-status ${n.analyzed ? "is-analyzed" : "is-stub"}`, text: n.analyzed ? "Analyzed" : "Discovered, not analyzed" });
      el.createEl("h4", { text: n.label });
      if (n.channel) el.createDiv({ cls: "ytg-detail-meta", text: n.channel });
      const kws = this.neighbors(n);
      const kwNames = [...kws].filter((k) => k.kind === "keyword").map((k) => k.label);
      if (kwNames.length) {
        const chips = el.createDiv({ cls: "ytg-chips" });
        for (const k of kwNames.slice(0, 8)) chips.createSpan({ cls: "ytg-chip", text: k });
      }
      const actions = el.createDiv({ cls: "ytg-detail-actions" });
      const open = actions.createEl("button", { text: "Open note" });
      open.onclick = () => void this.openNote(n, false);
      const expand = actions.createEl("button", { cls: "mod-cta", text: n.analyzed ? "Re-analyze" : "Expand graph" });
      expand.onclick = () => {
        if (n.videoId) void this.plugin.analyzeVideo(n.videoId);
      };
      const watch = actions.createEl("a", { cls: "ytg-watch", text: "Watch ↗", href: `https://www.youtube.com/watch?v=${n.videoId}` });
      watch.setAttr("target", "_blank");
    } else {
      el.createDiv({ cls: "ytg-status is-keyword", text: "Keyword" });
      el.createEl("h4", { text: n.label });
      const vids = [...this.neighbors(n)].filter((v) => v.kind === "video");
      el.createDiv({ cls: "ytg-detail-meta", text: `${vids.length} connected video${vids.length === 1 ? "" : "s"}` });
      const list = el.createEl("ul", { cls: "ytg-detail-list" });
      for (const v of vids.slice(0, 10)) {
        const li = list.createEl("li");
        const a = li.createEl("a", { text: truncate(v.label, 60), href: "#" });
        a.onclick = (ev) => {
          ev.preventDefault();
          this.select(v);
        };
      }
      const actions = el.createDiv({ cls: "ytg-detail-actions" });
      const open = actions.createEl("button", { text: "Open note" });
      open.onclick = () => void this.openNote(n, false);
    }
  }

  private select(n: GraphNode | null): void {
    this.selected = n;
    this.renderDetail();
    this.applyHighlight();
  }

  private async openNote(n: GraphNode, newTab: boolean): Promise<void> {
    await this.app.workspace.getLeaf(newTab ? "tab" : false).openFile(n.file);
  }

  private toGraph(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.svgEl.getBoundingClientRect();
    return { x: (clientX - rect.left - this.tx) / this.scale, y: (clientY - rect.top - this.ty) / this.scale };
  }

  private startNodeDrag(ev: PointerEvent, n: GraphNode): void {
    ev.stopPropagation();
    const startX = ev.clientX;
    const startY = ev.clientY;
    let moved = false;
    this.dragging = n;
    n.fixed = true;
    const move = (e: PointerEvent) => {
      if (Math.hypot(e.clientX - startX, e.clientY - startY) > 3) moved = true;
      const p = this.toGraph(e.clientX, e.clientY);
      n.x = p.x;
      n.y = p.y;
      this.alpha = Math.max(this.alpha, 0.3);
      this.startSimulation();
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      n.fixed = false;
      this.dragging = null;
      if (!moved) this.select(this.selected === n ? null : n);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  private attachInteractions(): void {
    this.svgEl.addEventListener("wheel", (ev) => {
      ev.preventDefault();
      const rect = this.svgEl.getBoundingClientRect();
      const mx = ev.clientX - rect.left;
      const my = ev.clientY - rect.top;
      const factor = Math.exp(-ev.deltaY * 0.0015);
      const next = Math.min(4, Math.max(0.15, this.scale * factor));
      this.tx = mx - ((mx - this.tx) * next) / this.scale;
      this.ty = my - ((my - this.ty) * next) / this.scale;
      this.scale = next;
      this.applyTransform();
    }, { passive: false });

    this.svgEl.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      const sx = ev.clientX;
      const sy = ev.clientY;
      const tx0 = this.tx;
      const ty0 = this.ty;
      let moved = false;
      this.svgEl.addClass("is-panning");
      const move = (e: PointerEvent) => {
        if (Math.hypot(e.clientX - sx, e.clientY - sy) > 3) moved = true;
        this.tx = tx0 + e.clientX - sx;
        this.ty = ty0 + e.clientY - sy;
        this.applyTransform();
      };
      const up = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        this.svgEl.removeClass("is-panning");
        if (!moved) this.select(null);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
    });
  }

  private applyTransform(): void {
    this.viewport.setAttribute("transform", `translate(${this.tx},${this.ty}) scale(${this.scale})`);
    this.svgEl.toggleClass("is-zoomed-out", this.scale < 0.55);
  }

  fit(): void {
    const rect = this.svgEl.getBoundingClientRect();
    if (!this.nodes.length || rect.width === 0) {
      this.scale = 1;
      this.tx = rect.width / 2;
      this.ty = rect.height / 2;
      this.applyTransform();
      return;
    }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of this.nodes) {
      const r = this.nodeRadius(n) + 30;
      minX = Math.min(minX, n.x - r);
      minY = Math.min(minY, n.y - r);
      maxX = Math.max(maxX, n.x + r);
      maxY = Math.max(maxY, n.y + r + 20);
    }
    const w = maxX - minX;
    const h = maxY - minY;
    this.scale = Math.min(2, Math.max(0.15, Math.min(rect.width / w, rect.height / h) * 0.92));
    this.tx = rect.width / 2 - ((minX + maxX) / 2) * this.scale;
    this.ty = rect.height / 2 - ((minY + maxY) / 2) * this.scale;
    this.applyTransform();
  }

  private startSimulation(): void {
    if (this.frame !== null) return;
    const loop = () => {
      this.tick();
      this.draw();
      if (!this.didFit && this.alpha < 0.25 && this.nodes.length) {
        this.didFit = true;
        this.fit();
      }
      if (this.alpha > 0.01 || this.dragging) {
        this.frame = requestAnimationFrame(loop);
      } else {
        this.frame = null;
      }
    };
    this.frame = requestAnimationFrame(loop);
  }

  private tick(): void {
    const nodes = this.nodes;
    const alpha = this.alpha;
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) {
          dx = Math.random() - 0.5;
          dy = Math.random() - 0.5;
          d2 = 1;
        }
        const minD = this.nodeRadius(a) + this.nodeRadius(b) + 40;
        const strength = (a.kind === "keyword" || b.kind === "keyword" ? 2600 : 5200) * alpha;
        let f = strength / d2;
        if (d2 < minD * minD) f += (minD - Math.sqrt(d2)) * 0.08 * alpha;
        const d = Math.sqrt(d2);
        const fx = (dx / d) * f;
        const fy = (dy / d) * f;
        a.vx -= fx;
        a.vy -= fy;
        b.vx += fx;
        b.vy += fy;
      }
    }
    for (const e of this.edges) {
      const a = e.source;
      const b = e.target;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const rest = (a.kind === "keyword" || b.kind === "keyword" ? 110 : 170) + this.nodeRadius(a) + this.nodeRadius(b);
      const k = 0.04 * alpha;
      const f = (d - rest) * k;
      const fx = (dx / d) * f;
      const fy = (dy / d) * f;
      a.vx += fx;
      a.vy += fy;
      b.vx -= fx;
      b.vy -= fy;
    }
    for (const n of nodes) {
      n.vx -= n.x * 0.006 * alpha;
      n.vy -= n.y * 0.006 * alpha;
      if (n.fixed) {
        n.vx = 0;
        n.vy = 0;
        continue;
      }
      n.vx *= 0.6;
      n.vy *= 0.6;
      n.x += Math.max(-40, Math.min(40, n.vx));
      n.y += Math.max(-40, Math.min(40, n.vy));
      this.positions.set(n.id, { x: n.x, y: n.y });
    }
    this.alpha *= 0.985;
  }

  private draw(): void {
    for (const e of this.edges) {
      e.el?.setAttribute("x1", e.source.x.toFixed(1));
      e.el?.setAttribute("y1", e.source.y.toFixed(1));
      e.el?.setAttribute("x2", e.target.x.toFixed(1));
      e.el?.setAttribute("y2", e.target.y.toFixed(1));
    }
    for (const n of this.nodes) n.el?.setAttribute("transform", `translate(${n.x.toFixed(1)},${n.y.toFixed(1)})`);
  }
}
