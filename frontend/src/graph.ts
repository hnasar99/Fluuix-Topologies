import { locale, t } from "./i18n.js";
// Debt graph: companies on a circle, one curved arrow per obligation, the
// amount on the arrow. Edges of a highlighted cycle are drawn in amber.

export type GraphNode = { id: string; label: string; sub?: string; href?: string };
export type GraphEdge = { from: string; to: string; amount: number; label?: string; href?: string; hot?: boolean };

const NS = "http://www.w3.org/2000/svg";

function node<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const item = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attrs)) item.setAttribute(key, String(value));
  return item;
}

export function drawGraph(nodes: GraphNode[], edges: GraphEdge[], options: { width?: number; height?: number } = {}): SVGSVGElement {
  const width = options.width ?? 640;
  const height = options.height ?? 420;
  const svg = node("svg", { viewBox: `0 0 ${width} ${height}`, role: "img", class: "graph" });
  const defs = node("defs", {});
  for (const [id, color] of [
    ["arrow", "#6f7d5f"],
    ["arrow-hot", "#e2c27a"],
  ]) {
    const marker = node("marker", { id: id!, viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto-start-reverse" });
    marker.append(node("path", { d: "M 0 0 L 10 5 L 0 10 z", fill: color! }));
    defs.append(marker);
  }
  svg.append(defs);
  const cx = width / 2;
  const cy = height / 2;
  const rx = width / 2 - 90;
  const ry = height / 2 - 60;
  const points = new Map(
    nodes.map((item, index) => {
      const angle = (Math.PI * 2 * index) / Math.max(nodes.length, 1) - Math.PI / 2;
      return [item.id, { x: cx + rx * Math.cos(angle), y: cy + ry * Math.sin(angle), item }];
    }),
  );
  const R = 26;
  const pairCount = new Map<string, number>();
  for (const edge of edges) {
    const from = points.get(edge.from);
    const to = points.get(edge.to);
    if (!from || !to) continue;
    const key = [edge.from, edge.to].sort().join("|");
    const seen = pairCount.get(key) ?? 0;
    pairCount.set(key, seen + 1);
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    const sx = from.x + ux * R;
    const sy = from.y + uy * R;
    const ex = to.x - ux * (R + 4);
    const ey = to.y - uy * (R + 4);
    const bend = 28 + seen * 22;
    const mx = (sx + ex) / 2 - uy * bend;
    const my = (sy + ey) / 2 + ux * bend;
    const group = node("g", { class: edge.hot ? "edge hot" : "edge" });
    const path = node("path", {
      d: `M ${sx} ${sy} Q ${mx} ${my} ${ex} ${ey}`,
      fill: "none",
      stroke: edge.hot ? "#e2c27a" : "#6f7d5f",
      "stroke-width": edge.hot ? 2.6 : 1.6,
      "marker-end": `url(#${edge.hot ? "arrow-hot" : "arrow"})`,
    });
    group.append(path);
    const lx = 0.25 * sx + 0.5 * mx + 0.25 * ex;
    const ly = 0.25 * sy + 0.5 * my + 0.25 * ey;
    const text = edge.label ?? new Intl.NumberFormat(locale()).format(edge.amount);
    const pill = node("rect", { x: lx - (text.length * 3.6 + 8), y: ly - 10, width: text.length * 7.2 + 16, height: 20, rx: 10, class: "pill" });
    const label = node("text", { x: lx, y: ly + 4, "text-anchor": "middle", class: "edge-label" });
    label.textContent = text;
    group.append(pill, label);
    if (edge.href) {
      const link = node("a", { href: edge.href, target: "_blank", rel: "noopener" });
      const title = node("title", {});
      title.textContent = t("graph.view");
      link.append(title, group);
      svg.append(link);
    } else {
      svg.append(group);
    }
  }
  for (const point of points.values()) {
    const group = node("g", { class: "node" });
    group.append(node("circle", { cx: point.x, cy: point.y, r: R, class: "dot" }));
    const initial = node("text", { x: point.x, y: point.y + 5, "text-anchor": "middle", class: "initial" });
    initial.textContent = point.item.label.slice(0, 2).toUpperCase();
    const name = node("text", { x: point.x, y: point.y + R + 18, "text-anchor": "middle", class: "node-label" });
    name.textContent = point.item.label;
    group.append(initial, name);
    if (point.item.sub) {
      const sub = node("text", { x: point.x, y: point.y + R + 33, "text-anchor": "middle", class: "node-sub" });
      sub.textContent = point.item.sub;
      group.append(sub);
    }
    if (point.item.href) {
      const link = node("a", { href: point.item.href, target: "_blank", rel: "noopener" });
      link.append(group);
      svg.append(link);
    } else svg.append(group);
  }
  return svg;
}
