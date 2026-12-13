// Small DOM and formatting helpers shared by the views.

import { locale, t } from "./i18n.js";

export const EXPLORER = "https://preprod.cardanoscan.io";

export const money = { format: (value: number | bigint) => new Intl.NumberFormat(locale()).format(value) };
export const ada = (lovelace: bigint | number) =>
  new Intl.NumberFormat(locale(), { maximumFractionDigits: 2 }).format(Number(lovelace) / 1_000_000);

export const short = (value: string, head = 8, tail = 6) =>
  value.length > head + tail + 1 ? `${value.slice(0, head)}…${value.slice(-tail)}` : value;

export function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export const txUrl = (hash: string) => `${EXPLORER}/transaction/${hash}`;
export const addrUrl = (address: string) => `${EXPLORER}/address/${address}`;
export const policyUrl = (policy: string) => `${EXPLORER}/tokenPolicy/${policy}`;

export const ext = (href: string, label: string, title = t("link.explorer")) =>
  `<a class="x" href="${href}" target="_blank" rel="noopener" title="${esc(title)}">${label}</a>`;

export const txLink = (hash: string, label?: string) => ext(txUrl(hash), `<code>${label ?? short(hash)}</code>`);
export const addrLink = (address: string, label?: string) => ext(addrUrl(address), label ?? `<code>${short(address, 12, 6)}</code>`);
export const policyLink = (policy: string, label?: string) => ext(policyUrl(policy), label ?? `<code>${short(policy)}</code>`);

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, html?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (html !== undefined) node.innerHTML = html;
  return node;
}

export const badge = (text: string, kind: "chain" | "sim" | "warn" | "ok" | "muted" = "muted") =>
  `<span class="badge ${kind}">${esc(text)}</span>`;

export const ON_CHAIN = () => badge(t("badge.onchain"), "chain");
export const SIMULATED = () => badge(t("badge.sim"), "sim");

export const time = (ms: number) =>
  new Date(ms).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "America/Argentina/Buenos_Aires" });

export const dateTime = (ms: number) =>
  new Date(ms).toLocaleString(locale(), {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "America/Argentina/Buenos_Aires",
  });

/**
 * Before/after comparison: one row per company, two bars, and the delta.
 * The numbers are the engine's, unchanged.
 */
export function compareTable(
  before: Record<string, number>,
  after: Record<string, number>,
  nameOf: (id: string) => string,
  unit = "mock",
): string {
  const ids = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  const max = Math.max(1, ...ids.flatMap((id) => [Math.abs(before[id] ?? 0), Math.abs(after[id] ?? 0)]));
  const rows = ids
    .map((id) => {
      const b = before[id] ?? 0;
      const a = after[id] ?? 0;
      const d = a - b;
      const cls = d > 0 ? "pos" : d < 0 ? "neg" : "";
      return `<tr>
        <th>${esc(nameOf(id))}</th>
        <td class="num">${money.format(b)}</td>
        <td class="bars"><i class="b" style="width:${(Math.abs(b) / max) * 100}%"></i><i class="a" style="width:${(Math.abs(a) / max) * 100}%"></i></td>
        <td class="num">${money.format(a)}</td>
        <td class="num ${cls}">${d > 0 ? "+" : ""}${money.format(d)}</td>
      </tr>`;
    })
    .join("");
  return `<table class="compare"><thead><tr><th>${t("cmp.company")}</th><th class="num">${t("cmp.before")}</th><th></th><th class="num">${t("cmp.after")}</th><th class="num">${t("cmp.delta", { unit: esc(unit) })}</th></tr></thead><tbody>${rows}</tbody></table>`;
}

export function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.length > 400 ? raw.slice(0, 400) + "…" : raw;
}
