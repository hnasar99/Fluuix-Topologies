// Mandate creation agent (phase 2). Deterministic, no LLM: it reads a
// company's payment flows (synthetic data, mock token) and proposes mandate
// terms with the reasons in plain English and Spanish. The owner approves,
// and the proposal goes through the same Owner-redeemer amendment and the same
// public policy checks as any other change (attention.ts validateAmendment).

import { DAY, type AmendChange } from "./attention.js";

export type Flow = { from: string; to: string; amount: number; /** Days ago. */ day: number };

/** Synthetic payment history of the three demo companies, last 28 days, mock token units. */
export const SYNTHETIC_FLOWS: Flow[] = [
  { from: "andes", to: "sur", amount: 100, day: 27 },
  { from: "andes", to: "sur", amount: 90, day: 20 },
  { from: "andes", to: "sur", amount: 110, day: 13 },
  { from: "andes", to: "sur", amount: 100, day: 6 },
  { from: "andes", to: "pampeana", amount: 40, day: 18 },
  { from: "andes", to: "pampeana", amount: 60, day: 4 },
  { from: "sur", to: "pampeana", amount: 80, day: 26 },
  { from: "sur", to: "pampeana", amount: 75, day: 19 },
  { from: "sur", to: "pampeana", amount: 85, day: 12 },
  { from: "sur", to: "pampeana", amount: 80, day: 5 },
  { from: "pampeana", to: "andes", amount: 70, day: 25 },
  { from: "pampeana", to: "andes", amount: 65, day: 18 },
  { from: "pampeana", to: "andes", amount: 75, day: 11 },
  { from: "pampeana", to: "andes", amount: 70, day: 4 },
  { from: "pampeana", to: "sur", amount: 20, day: 9 },
  { from: "pampeana", to: "sur", amount: 30, day: 2 },
];

export const TX_HEADROOM = 0.25;
export const PERIOD_HEADROOM = 0.5;
export const PROPOSED_DAYS = 90;
const WINDOW_DAYS = 28;

export function niceUp(value: number): number {
  const step = value <= 100 ? 10 : value <= 1000 ? 50 : 500;
  return Math.max(step, Math.ceil(value / step) * step);
}

export type Proposal = {
  company: string;
  perTx: number;
  perPeriod: number;
  periodLength: number;
  destinations: string[];
  expiryDays: number;
  stats: { payments: number; largest: number; busiestWeek: number; perCounterparty: { to: string; count: number; total: number; avg: number; max: number }[] };
  rationale: { en: string[]; es: string[] };
};

/** Proposes terms for one company from its outgoing flows. known: ids that have a mandate (the only allowlistable destinations). */
export function proposeMandate(company: string, flows: Flow[], known: string[], nameOf: (id: string) => string = (id) => id): Proposal {
  const out = flows.filter((f) => f.from === company && f.day >= 0 && f.day < WINDOW_DAYS);
  const byTo = new Map<string, number[]>();
  for (const f of out) byTo.set(f.to, [...(byTo.get(f.to) ?? []), f.amount]);
  const perCounterparty = [...byTo.entries()]
    .map(([to, list]) => ({ to, count: list.length, total: list.reduce((a, b) => a + b, 0), avg: Math.round(list.reduce((a, b) => a + b, 0) / list.length), max: Math.max(...list) }))
    .sort((a, b) => b.total - a.total);
  const largest = out.length ? Math.max(...out.map((f) => f.amount)) : 0;
  const weeks = [0, 1, 2, 3].map((w) => out.filter((f) => Math.floor(f.day / 7) === w).reduce((a, f) => a + f.amount, 0));
  const busiestWeek = Math.max(0, ...weeks);
  const perTx = niceUp(largest * (1 + TX_HEADROOM));
  const perPeriod = Math.max(perTx, niceUp(busiestWeek * (1 + PERIOD_HEADROOM)));
  const destinations = perCounterparty.map((c) => c.to).filter((id) => known.includes(id) && id !== company);
  const skipped = perCounterparty.map((c) => c.to).filter((id) => !known.includes(id));
  const en: string[] = [];
  const es: string[] = [];
  for (const c of perCounterparty) {
    en.push("Pays " + nameOf(c.to) + " " + c.count + " times in " + WINDOW_DAYS + " days, about " + c.avg + " each (max " + c.max + ").");
    es.push("Le paga a " + nameOf(c.to) + " " + c.count + " veces en " + WINDOW_DAYS + " días, unos " + c.avg + " cada vez (máx. " + c.max + ").");
  }
  en.push("Largest payment " + largest + " → per-tx cap " + perTx + " (+" + TX_HEADROOM * 100 + "% headroom, rounded).");
  es.push("Pago más grande " + largest + " → tope por tx " + perTx + " (+" + TX_HEADROOM * 100 + "% de margen, redondeado).");
  en.push("Busiest week " + busiestWeek + " → weekly cap " + perPeriod + " (+" + PERIOD_HEADROOM * 100 + "% headroom).");
  es.push("Semana más cargada " + busiestWeek + " → tope semanal " + perPeriod + " (+" + PERIOD_HEADROOM * 100 + "% de margen).");
  en.push("Allowlist: only who it actually pays (" + (destinations.map(nameOf).join(", ") || "nobody") + ") plus the netting script.");
  es.push("Allowlist: solo a quien efectivamente le paga (" + (destinations.map(nameOf).join(", ") || "nadie") + ") más el script de netting.");
  if (skipped.length) {
    en.push("Not allowlisted (no mandate script): " + skipped.map(nameOf).join(", ") + ".");
    es.push("Sin allowlist (no tienen script de mandato): " + skipped.map(nameOf).join(", ") + ".");
  }
  en.push("Expiry in " + PROPOSED_DAYS + " days, renewable by the owner.");
  es.push("Vence en " + PROPOSED_DAYS + " días; la dueña lo puede renovar.");
  return {
    company,
    perTx,
    perPeriod,
    periodLength: 7 * DAY,
    destinations,
    expiryDays: PROPOSED_DAYS,
    stats: { payments: out.length, largest, busiestWeek, perCounterparty },
    rationale: { en, es },
  };
}

/** The proposal as a change for the amend endpoint (the netting script is always kept). */
export function proposalChange(p: Proposal, ctx: { mandates: { id: string; hash: string }[]; nettingHash: string; now: number }): AmendChange {
  return {
    maxPerTx: p.perTx,
    maxPerPeriod: p.perPeriod,
    periodLength: p.periodLength,
    allowedScripts: [ctx.nettingHash, ...p.destinations.map((id) => ctx.mandates.find((m) => m.id === id)!.hash)],
    expiry: ctx.now + p.expiryDays * DAY,
    resetPeriod: true,
  };
}
