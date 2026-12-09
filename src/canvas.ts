/** Structural shapes so this file stays free of the Obsidian runtime. */
interface CanvasFile {
  path: string;
}
interface CanvasGroup {
  keyword: string;
  videos: { id: string }[];
}

interface CanvasNode {
  id: string;
  type: "file" | "text";
  x: number;
  y: number;
  width: number;
  height: number;
  file?: string;
  text?: string;
  color?: string;
}

interface CanvasEdge {
  id: string;
  fromNode: string;
  toNode: string;
  fromSide?: string;
  toSide?: string;
  color?: string;
  label?: string;
}

const COLORS = ["1", "2", "3", "4", "5", "6"];

function sideToward(dx: number, dy: number): string {
  if (Math.abs(dx) > Math.abs(dy)) return dx > 0 ? "right" : "left";
  return dy > 0 ? "bottom" : "top";
}

/** Radial layout: analyzed video in the middle, keywords on an inner ring, related videos fanned out behind their keyword. */
export function buildVideoCanvas(
  center: CanvasFile,
  groups: CanvasGroup[],
  related: ReadonlyMap<string, CanvasFile>,
  keywordFiles: ReadonlyMap<string, CanvasFile | string>
): string {
  const nodes: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];
  const placed = new Map<string, string>();
  const CW = 520;
  const CH = 420;
  nodes.push({ id: "center", type: "file", file: center.path, x: -CW / 2, y: -CH / 2, width: CW, height: CH });

  const active = groups.filter((g) => g.videos.length);
  const n = Math.max(active.length, 1);
  const R1 = 620;
  const VW = 360;
  const VH = 300;
  const maxPerGroup = Math.max(1, ...active.map((g) => g.videos.length));
  const R2 = Math.max(1250, (n * maxPerGroup * (VW + 60)) / (2 * Math.PI));

  active.forEach((group, gi) => {
    const color = COLORS[gi % COLORS.length];
    const angle = (gi / n) * Math.PI * 2 - Math.PI / 2;
    const kx = Math.cos(angle) * R1;
    const ky = Math.sin(angle) * R1;
    const KW = 240;
    const KH = 70;
    const kwId = `kw-${gi}`;
    const kwFile = keywordFiles.get(group.keyword);
    if (kwFile && typeof kwFile !== "string") {
      nodes.push({ id: kwId, type: "file", file: kwFile.path, x: kx - KW / 2, y: ky - KH / 2, width: KW, height: KH + 40, color });
    } else {
      nodes.push({ id: kwId, type: "text", text: `## ${group.keyword}`, x: kx - KW / 2, y: ky - KH / 2, width: KW, height: KH, color });
    }
    edges.push({ id: `e-c-${gi}`, fromNode: "center", toNode: kwId, fromSide: sideToward(kx, ky), toSide: sideToward(-kx, -ky), color });

    const spread = ((Math.PI * 2) / n) * 0.8;
    group.videos.forEach((video, vi) => {
      const file = related.get(video.id);
      if (!file) return;
      const count = group.videos.length;
      const offset = count === 1 ? 0 : (vi / (count - 1) - 0.5) * spread;
      const a = angle + offset;
      const vx = Math.cos(a) * R2;
      const vy = Math.sin(a) * R2;
      let vid = placed.get(file.path);
      if (!vid) {
        vid = `v-${gi}-${vi}`;
        placed.set(file.path, vid);
        nodes.push({ id: vid, type: "file", file: file.path, x: vx - VW / 2, y: vy - VH / 2, width: VW, height: VH, color });
      }
      edges.push({
        id: `e-${gi}-${vi}`,
        fromNode: kwId,
        toNode: vid,
        fromSide: sideToward(vx - kx, vy - ky),
        toSide: sideToward(kx - vx, ky - vy),
        color,
      });
    });
  });

  return JSON.stringify({ nodes, edges }, null, "\t");
}
