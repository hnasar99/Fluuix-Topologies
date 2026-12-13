// Topologies an agent can apply to a debt book, and a deterministic selector
// that picks them. Pure: no chain, no wallets. Netting and the capital split
// map to real transactions (netting withdraw-0, agent_mandate Capital). The
// rotating pool is a simulation of the design in spec/anillo.md.

import { findCycles, positions } from "./radar.js";

export type BookItem = {
  debtor: string;
  creditor: string;
  amount: number;
  /** On-chain reference of the obligation NFT output, when it is live. */
  ref?: string;
};

export type Balances = Record<string, number>;

export type MandateLimits = {
  id: string;
  /** Company ids this mandate may pay under Capital (allowed_scripts). */
  allowed: string[];
  maxPerTx: number;
  /** What is left of max_amount_per_period after spent_in_period. */
  periodLeft: number;
  /** Metered asset on the NFT output, the only one Capital can spend. */
  hold: number;
  active: boolean;
};

export type SplitLeg = { to: string; pct: number };

export type Transfer = { from: string; to: string; amount: number };

export type StepKind = "netting" | "balancer" | "split" | "pool";

export type TopologyStep = {
  kind: StepKind;
  onChain: boolean;
  /** Which balances the step moves: demo key wallets or agent mandates. */
  ledger: "wallets" | "mandates";
  /** Plain Spanish: what the agent saw and what it does. */
  reason: string;
  /** Netting: the obligations of the batch, and the cycle found. */
  cycle?: string[];
  batch?: BookItem[];
  /** Balancer and split: one Capital transaction per source. */
  capital?: { source: string; total: number; split: SplitLeg[] }[];
  transfers: Transfer[];
  before: Balances;
  after: Balances;
  /** Liquidity that changes hands in this step. */
  moved: number;
  /** For netting: the gross that does not move thanks to the cancellation. */
  avoided?: number;
  blocked?: string;
};

export type FeeCap = { feeCapBps: number };

const clone = (balances: Balances): Balances => ({ ...balances });
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

/** Floor of the creditor receipt under the on-chain fee cap (protocol.ts minReceipt). */
export function receiptFloor(net: number, feeCapBps: number): number {
  return net - Math.floor((net * feeCapBps) / 10_000);
}

/** Obligations whose edge lies on the cycle. */
export function batchOfCycle(book: BookItem[], cycle: string[]): BookItem[] {
  const edges = new Set(cycle.map((id, index) => `${id}>${cycle[(index + 1) % cycle.length]}`));
  return book.filter((item) => edges.has(`${item.debtor}>${item.creditor}`));
}

/** Net debtors of a batch. The demo settlement builder takes exactly one. */
export function netDebtors(batch: BookItem[]): string[] {
  return positions(batch.map((item) => ({ ...item, due: "" })))
    .filter((row) => row.net < 0)
    .map((row) => row.id);
}

/**
 * Settle one batch by netting: only net positions move. The net debtor pays
 * its position in full; creditors receive the floor; the rest is the fee.
 */
export function applyNetting(
  balances: Balances,
  batch: BookItem[],
  options: FeeCap,
): { after: Balances; transfers: Transfer[]; moved: number; avoided: number; fee: number } {
  const after = clone(balances);
  const rows = positions(batch.map((item) => ({ ...item, due: "" })));
  const debtors = rows.filter((row) => row.net < 0).map((row) => ({ id: row.id, left: -row.net }));
  const creditors = rows
    .filter((row) => row.net > 0)
    .map((row) => ({ id: row.id, left: receiptFloor(row.net, options.feeCapBps) }));
  const transfers: Transfer[] = [];
  for (const debtor of debtors) after[debtor.id] = (after[debtor.id] ?? 0) - debtor.left;
  let i = 0;
  for (const creditor of creditors) {
    after[creditor.id] = (after[creditor.id] ?? 0) + creditor.left;
    let need = creditor.left;
    while (need > 0 && i < debtors.length) {
      const amount = Math.min(need, debtors[i]!.left);
      if (amount > 0) transfers.push({ from: debtors[i]!.id, to: creditor.id, amount });
      need -= amount;
      debtors[i]!.left -= amount;
      if (debtors[i]!.left === 0) i += 1;
    }
  }
  const paid = sum(rows.filter((row) => row.net < 0).map((row) => -row.net));
  const received = sum(transfers.map((item) => item.amount));
  const gross = sum(batch.map((item) => item.amount));
  return { after, transfers, moved: paid, avoided: gross - paid, fee: paid - received };
}

/** Split a whole-unit total by percentages. The last leg takes the remainder. */
export function splitAmounts(total: number, split: SplitLeg[]): Transfer[] {
  const legs: Transfer[] = [];
  let given = 0;
  split.forEach((leg, index) => {
    const amount = index === split.length - 1 ? total - given : Math.floor((total * leg.pct) / 100);
    given += amount;
    legs.push({ from: "", to: leg.to, amount });
  });
  return legs;
}

export type Lang = "es" | "en";

export type CapitalCheckId = "mandate" | "active" | "amount" | "split" | "allowlist" | "perTx" | "perPeriod" | "hold" | "known";

export type CapitalCheck = { id: CapitalCheckId; label: string; ok: boolean; detail: string };

const CHECK_TEXT = {
  es: {
    mandate: ["Mandato", "La empresa no tiene mandato de agente en preprod."],
    active: ["Mandato vigente", "No vencido ni revocado.", "Vencido o revocado."],
    amount: ["Importe", "{n} unidades del token mock.", "El importe tiene que ser un entero mayor que cero."],
    split: ["Reparto", "Los porcentajes suman {n}%."],
    allowlist: ["Destinos en allowed_scripts", "Todos en la lista: {list}.", "Fuera de la lista: {list}."],
    perTx: ["Tope por transacción", "{n} de {cap} permitidos por tx."],
    perPeriod: ["Tope por período", "Quedan {n} en el período."],
    hold: ["Saldo del mandato", "El UTxO del mandato tiene {n}."],
    known: ["Destino conocido", "Un destino no tiene mandato."],
  },
  en: {
    mandate: ["Mandate", "This company has no agent mandate on preprod."],
    active: ["Mandate active", "Not expired, not revoked.", "Expired or revoked."],
    amount: ["Amount", "{n} units of the mock token.", "The amount must be a whole number above zero."],
    split: ["Split", "Percentages add up to {n}%."],
    allowlist: ["Destinations in allowed_scripts", "All on the list: {list}.", "Not on the list: {list}."],
    perTx: ["Per-transaction cap", "{n} of {cap} allowed per tx."],
    perPeriod: ["Per-period cap", "{n} left in the period."],
    hold: ["Mandate balance", "The mandate UTxO holds {n}."],
    known: ["Known destination", "A destination has no mandate."],
  },
} as const;

const fill = (text: string, params: Record<string, string | number>) =>
  text.replace(/\{(\w+)\}/g, (_, key: string) => String(params[key] ?? ""));

export function checkText(lang: Lang, id: CapitalCheckId, variant: 1 | 2, params: Record<string, string | number> = {}) {
  const row = CHECK_TEXT[lang][id] as readonly string[];
  return { label: row[0]!, detail: fill(row[variant] ?? row[1]!, params) };
}

/** The same checks agent_mandate runs on a Capital spend, done before building it. */
export function checkCapital(
  limits: MandateLimits | undefined,
  total: number,
  split: SplitLeg[],
  nameOf: (id: string) => string = (id) => id,
  lang: Lang = "es",
): CapitalCheck[] {
  const pct = sum(split.map((leg) => leg.pct));
  const make = (id: CapitalCheckId, ok: boolean, params: Record<string, string | number> = {}, failVariant = false): CapitalCheck => ({
    id,
    ok,
    ...checkText(lang, id, !ok && failVariant ? 2 : 1, params),
  });
  if (!limits) return [make("mandate", false)];
  const outside = split.filter((leg) => !limits.allowed.includes(leg.to));
  return [
    make("active", limits.active, {}, true),
    make("amount", total > 0 && Number.isInteger(total), { n: total }, true),
    make("split", pct === 100 && split.length > 0, { n: pct }),
    make(
      "allowlist",
      outside.length === 0 && !split.some((leg) => leg.to === limits.id),
      { list: (outside.length ? outside.map((leg) => leg.to) : limits.allowed).map(nameOf).join(", ") },
      outside.length > 0,
    ),
    make("perTx", total <= limits.maxPerTx, { n: total, cap: limits.maxPerTx }),
    make("perPeriod", total <= limits.periodLeft, { n: limits.periodLeft }),
    make("hold", total <= limits.hold, { n: limits.hold }),
  ];
}

export function applyTransfers(balances: Balances, transfers: Transfer[]): Balances {
  const after = clone(balances);
  for (const item of transfers) {
    after[item.from] = (after[item.from] ?? 0) - item.amount;
    after[item.to] = (after[item.to] ?? 0) + item.amount;
  }
  return after;
}

/**
 * Balancer: bring mandate balances toward their mean. Each company above the
 * mean by more than the tolerance sends its excess, within its caps and its
 * allowlist, to the companies below, in proportion to their gap.
 */
export function planBalancer(
  balances: Balances,
  mandates: MandateLimits[],
  tolerancePct = 2,
): { source: string; total: number; split: SplitLeg[]; transfers: Transfer[] }[] {
  const ids = mandates.filter((item) => item.id in balances).map((item) => item.id);
  if (ids.length < 2) return [];
  const mean = sum(ids.map((id) => balances[id]!)) / ids.length;
  const tolerance = Math.max(1, (mean * tolerancePct) / 100);
  const gaps = new Map(ids.map((id) => [id, Math.floor(mean - balances[id]!)]));
  const plans: { source: string; total: number; split: SplitLeg[]; transfers: Transfer[] }[] = [];
  const sources = ids
    .filter((id) => balances[id]! - mean > tolerance)
    .sort((a, b) => balances[b]! - balances[a]!);
  for (const source of sources) {
    const limits = mandates.find((item) => item.id === source)!;
    if (!limits.active) continue;
    const takers = ids.filter((id) => (gaps.get(id) ?? 0) > tolerance && limits.allowed.includes(id));
    if (takers.length === 0) continue;
    const need = sum(takers.map((id) => gaps.get(id)!));
    const excess = Math.floor(balances[source]! - mean);
    const total = Math.min(excess, need, limits.maxPerTx, limits.periodLeft, limits.hold);
    if (total <= 0) continue;
    const raw = takers.map((id) => ({ to: id, pct: Math.floor((gaps.get(id)! / need) * 100) }));
    const pctSum = sum(raw.map((leg) => leg.pct));
    raw[raw.length - 1]!.pct += 100 - pctSum;
    const legs = splitAmounts(total, raw).map((leg) => ({ ...leg, from: source }));
    for (const leg of legs) gaps.set(leg.to, (gaps.get(leg.to) ?? 0) - leg.amount);
    plans.push({ source, total, split: raw, transfers: legs.filter((leg) => leg.amount > 0) });
  }
  return plans;
}

/**
 * Rotating pool (tanda), simulated. Every member pays the same contribution
 * and the pot goes to the member whose turn it is. No validator exists.
 */
export function simulatePool(
  balances: Balances,
  members: string[],
  contribution: number,
  round: number,
): { after: Balances; transfers: Transfer[]; receiver: string; pot: number } {
  const receiver = members[round % members.length]!;
  const transfers = members
    .filter((id) => id !== receiver)
    .map((id) => ({ from: id, to: receiver, amount: contribution }));
  return {
    after: applyTransfers(balances, transfers),
    transfers,
    receiver,
    pot: contribution * members.length,
  };
}

// ------------------------------------------------------------ instructions

export type Instruction =
  | { kind: "split"; source: string; total: number; split: SplitLeg[] }
  | { kind: "netting" }
  | { kind: "balancer" }
  | { kind: "pool" }
  | { kind: "auto" }
  | { kind: "unknown"; error: string };

export type CompanyName = { id: string; name: string };

const fold = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();

function companyIn(text: string, companies: CompanyName[]): string | undefined {
  const words = fold(text);
  for (const company of companies) {
    const keys = [company.id, ...fold(company.name).split(" ").slice(0, 1), fold(company.name)];
    if (keys.some((key) => new RegExp(`(^|[^a-z])${key}([^a-z]|$)`).test(words))) return company.id;
  }
  return undefined;
}

const number = (raw: string) => Number(raw.replace(/[.,](?=\d{3}(\D|$))/g, "").replace(",", "."));

const PARSE_TEXT = {
  es: {
    company: 'No reconozco la empresa "{x}".',
    amount: "El importe tiene que ser entero y mayor que cero.",
    whom: "No encuentro a quiénes repartir.",
    missing: 'Falta a quién: por ejemplo "50% a Sur y el resto a Pampeana".',
    over: 'Los porcentajes ya suman 100 y sobra "el resto".',
    whole: "Usá porcentajes enteros.",
    unknown: 'No entendí. Probá: "Distribuí 40 de Andes: 50% a Sur y el resto a Pampeana", "neteá", "balanceá" o "elegí vos".',
  },
  en: {
    company: 'I do not know the company "{x}".',
    amount: "The amount must be a whole number above zero.",
    whom: "I cannot find whom to split it among.",
    missing: 'Missing the destinations: for example "50% to Sur, rest to Pampeana".',
    over: 'The percentages already add up to 100 and "the rest" is left over.',
    whole: "Use whole percentages.",
    unknown: 'I did not get that. Try: "Distribute 40 from Andes: 50% to Sur, rest to Pampeana", "net", "rebalance" or "you choose".',
  },
} as const;

/**
 * A small, deterministic reading of an instruction, in Spanish or English. No model.
 * "Distribuí 40 de Andes: 50% a Sur y el resto a Pampeana".
 * "Distribute 40 from Andes: 50% to Sur, rest to Pampeana".
 */
export function parseInstruction(text: string, companies: CompanyName[], lang: Lang = "es"): Instruction {
  const say = (key: keyof (typeof PARSE_TEXT)["es"], x = "") => fill(PARSE_TEXT[lang][key], { x });
  const t = fold(text);
  if (
    !t ||
    /\b(auto|lo que convenga|la que convenga|topologia que|elegi|decidi|optimiz|you choose|choose|pick|decide|best topology|whatever)/.test(t)
  ) {
    return { kind: "auto" };
  }
  const to = "(?:a|al|para|hacia|to|into)";
  const verb = /\b(distribu|repart|move|mov[ea]|pasa|transfer|manda|envia|da\b|dale|send|split|give|allocate|spread)/;
  const amountMatch = /(\d[\d.,]*)\s*(?:unidades|units|tokens?|mock)?\s+(?:del?|desde|from|of)\s+([a-z]+)/.exec(t);
  if (amountMatch && (verb.test(t) || /%|resto|rest|mitad|half|iguales|equal|todo a|all to/.test(t))) {
    const total = number(amountMatch[1]!);
    const source = companyIn(amountMatch[2]!, companies);
    if (!source) return { kind: "unknown", error: say("company", amountMatch[2]) };
    if (!Number.isInteger(total) || total <= 0) return { kind: "unknown", error: say("amount") };
    const rest = t.slice(amountMatch.index + amountMatch[0].length);
    const split: SplitLeg[] = [];
    const equal = /(?:partes iguales|en iguales|por igual|equally|in equal parts|evenly)\s*(?:entre|a|among|between|to)?\s*(.+)$/.exec(rest);
    if (equal) {
      const ids = companies.filter((company) => companyIn(equal[1]!, [company])).map((c) => c.id).filter((id) => id !== source);
      if (ids.length === 0) return { kind: "unknown", error: say("whom") };
      const base = Math.floor(100 / ids.length);
      ids.forEach((id, index) => split.push({ to: id, pct: index === ids.length - 1 ? 100 - base * (ids.length - 1) : base }));
      return { kind: "split", source, total, split };
    }
    const legRe = new RegExp(
      [
        `(\\d+(?:[.,]\\d+)?)\\s*%\\s*${to}\\s+([a-z]+)`,
        `(?:el resto|lo que queda|lo demas|la otra mitad|the rest|rest|the remainder|remainder|what is left|the other half)\\s*(?:goes\\s+)?${to}\\s+([a-z]+)`,
        `(?:la mitad|half)\\s*${to}\\s+([a-z]+)`,
        `(?:todo|all|everything)\\s*${to}\\s+([a-z]+)`,
      ].join("|"),
      "g",
    );
    let match: RegExpExecArray | null;
    let restTo: string | undefined;
    while ((match = legRe.exec(rest))) {
      const [, pct, pctTo, restName, halfTo, allTo] = match;
      const target = pctTo ?? restName ?? halfTo ?? allTo ?? "";
      const id = companyIn(target, companies);
      if (!id) return { kind: "unknown", error: say("company", target) };
      if (pct) split.push({ to: id, pct: number(pct) });
      else if (restName) restTo = id;
      else if (halfTo) split.push({ to: id, pct: 50 });
      else split.push({ to: id, pct: 100 });
    }
    if (split.length === 0 && !restTo) {
      const single = new RegExp(`^\\s*${to}\\s+([a-z]+)`).exec(rest);
      const id = single ? companyIn(single[1]!, companies) : undefined;
      if (id) return { kind: "split", source, total, split: [{ to: id, pct: 100 }] };
      return { kind: "unknown", error: say("missing") };
    }
    if (restTo) {
      const used = split.reduce((acc, leg) => acc + leg.pct, 0);
      if (used >= 100) return { kind: "unknown", error: say("over") };
      split.push({ to: restTo, pct: 100 - used });
    }
    if (split.some((leg) => !Number.isInteger(leg.pct))) return { kind: "unknown", error: say("whole") };
    return { kind: "split", source, total, split };
  }
  if (/\b(netea|neteo|netting|compens|cancela|net\b|offset|clear)/.test(t)) return { kind: "netting" };
  if (/\b(balance|rebalance|equilibr|nivel|emparej|even out|level)/.test(t)) return { kind: "balancer" };
  if (/\b(pool|tanda|rotativ|vaquita|rotating|rosca)/.test(t)) return { kind: "pool" };
  return { kind: "unknown", error: say("unknown") };
}

// ---------------------------------------------------------------- selector

export type SelectorInput = {
  book: BookItem[];
  balances: Balances;
  /** Balances of the agent mandates. The balancer and the split act on these. Defaults to balances. */
  mandateBalances?: Balances;
  mandates: MandateLimits[];
  feeCapBps: number;
  instruction?: string;
  companies: CompanyName[];
  /** Pool simulation: contribution per member. */
  poolContribution?: number;
  lang?: Lang;
};

export type Selection = {
  instruction: Instruction;
  steps: TopologyStep[];
  /** One line per decision, in plain language. */
  narrative: string[];
};

const SAY = {
  es: {
    splitOk: "Pediste repartir {total} de {source}: {legs}. Lo hago con Capital del mandato, en una tx.",
    splitNo: "Pediste repartir {total} de {source}, pero el mandato no lo permite: {why}",
    and: " y ",
    to: "{n} a {who}",
    ringTwo: "Detecté el anillo {ring}, pero queda con {n} deudores netos y el builder de la demo liquida lotes con uno solo. No lo neteo.",
    ring: "Detecté el anillo {ring}: aplico netting. De {gross} brutos se mueven {moved}; {debtor} es el único deudor neto.",
    noCycle: "No hay un ciclo cerrado de deudas abiertas: no hay nada para netear.",
    even: "Los saldos de los mandatos están parejos (o los topes no dejan mover): no rebalanceo.",
    balance: "{source} tiene superávit ({have} contra un promedio de {mean}) y {takers} déficit: rebalanceo con Capital, {legs}, dentro de los topes del mandato.",
    pool: "Pool rotativo, solo simulación: cada una aporta {c} y el bote de {pot} va a {who} en esta ronda. No hay contrato.",
  },
  en: {
    splitOk: "You asked to distribute {total} from {source}: {legs}. I do it with the mandate's Capital redeemer, in one tx.",
    splitNo: "You asked to distribute {total} from {source}, but the mandate does not allow it: {why}",
    and: " and ",
    to: "{n} to {who}",
    ringTwo: "Found the ring {ring}, but it leaves {n} net debtors and the demo builder settles batches with only one. Not netting it.",
    ring: "Found the ring {ring}: applying netting. Of {gross} gross, only {moved} moves; {debtor} is the only net debtor.",
    noCycle: "No closed cycle among the open debts: nothing to net.",
    even: "Mandate balances are even (or the caps leave no room): no rebalancing.",
    balance: "{source} has a surplus ({have} against a mean of {mean}) and {takers} a deficit: rebalancing with Capital, {legs}, within the mandate caps.",
    pool: "Rotating pool, simulation only: each member pays {c} and the pot of {pot} goes to {who} this round. There is no contract.",
  },
} as const;

/**
 * Deterministic topology choice. A closed debt cycle is netted first. If,
 * after that, mandate balances are uneven, the surplus goes to the deficit
 * through Capital. An explicit split is executed as asked. The rotating pool
 * only runs when asked, and only as a simulation.
 */
export function selectTopology(input: SelectorInput): Selection {
  const lang = input.lang ?? "es";
  const say = (key: keyof (typeof SAY)["es"], params: Record<string, string | number> = {}) => fill(SAY[lang][key], params);
  const name = (id: string) => input.companies.find((item) => item.id === id)?.name.split(" ")[0] ?? id;
  const instruction = input.instruction?.trim()
    ? parseInstruction(input.instruction, input.companies, lang)
    : ({ kind: "auto" } as Instruction);
  const steps: TopologyStep[] = [];
  const narrative: string[] = [];
  let balances = clone(input.balances);
  let treasury = clone(input.mandateBalances ?? input.balances);
  let book = input.book.slice();
  const legsText = (transfers: Transfer[]) =>
    transfers.map((leg) => say("to", { n: leg.amount, who: name(leg.to) })).join(say("and"));

  if (instruction.kind === "unknown") {
    narrative.push(instruction.error);
    return { instruction, steps, narrative };
  }

  if (instruction.kind === "split") {
    const limits = input.mandates.find((item) => item.id === instruction.source);
    const checks = checkCapital(limits, instruction.total, instruction.split, name, lang);
    const failed = checks.filter((check) => !check.ok);
    const transfers = splitAmounts(instruction.total, instruction.split).map((leg) => ({ ...leg, from: instruction.source }));
    const after = failed.length === 0 ? applyTransfers(treasury, transfers) : clone(treasury);
    const reason =
      failed.length === 0
        ? say("splitOk", { total: instruction.total, source: name(instruction.source), legs: legsText(transfers) })
        : say("splitNo", { total: instruction.total, source: name(instruction.source), why: failed.map((c) => c.detail).join(" ") });
    narrative.push(reason);
    steps.push({
      kind: "split",
      onChain: true,
      ledger: "mandates",
      reason,
      capital: [{ source: instruction.source, total: instruction.total, split: instruction.split }],
      transfers,
      before: clone(treasury),
      after,
      moved: failed.length === 0 ? instruction.total : 0,
      blocked: failed.length ? failed.map((c) => c.label).join(", ") : undefined,
    });
    return { instruction, steps, narrative };
  }

  const wantNetting = instruction.kind === "auto" || instruction.kind === "netting";
  const wantBalancer = instruction.kind === "auto" || instruction.kind === "balancer";

  if (wantNetting) {
    const cycles = findCycles(book.map((item) => ({ ...item, due: "" })));
    let netted = false;
    for (const cycle of cycles) {
      const batch = batchOfCycle(book, cycle);
      const debtors = netDebtors(batch);
      const ring = [...cycle, cycle[0]!].map(name).join("→");
      if (debtors.length !== 1) {
        narrative.push(say("ringTwo", { ring, n: debtors.length }));
        continue;
      }
      const result = applyNetting(balances, batch, { feeCapBps: input.feeCapBps });
      const reason = say("ring", { ring, gross: result.moved + result.avoided, moved: result.moved, debtor: name(debtors[0]!) });
      narrative.push(reason);
      steps.push({
        kind: "netting",
        onChain: true,
        ledger: "wallets",
        reason,
        cycle,
        batch,
        transfers: result.transfers,
        before: clone(balances),
        after: result.after,
        moved: result.moved,
        avoided: result.avoided,
      });
      balances = result.after;
      book = book.filter((item) => !batch.includes(item));
      netted = true;
      break;
    }
    if (!netted && !narrative.length) narrative.push(say("noCycle"));
  }

  if (wantBalancer) {
    const plans = planBalancer(treasury, input.mandates);
    if (plans.length === 0) narrative.push(say("even"));
    const ids = input.mandates.map((item) => item.id).filter((id) => id in treasury);
    const mean = ids.length ? Math.round(sum(ids.map((id) => treasury[id]!)) / ids.length) : 0;
    for (const plan of plans) {
      const before = clone(treasury);
      treasury = applyTransfers(treasury, plan.transfers);
      const reason = say("balance", {
        source: name(plan.source),
        have: before[plan.source] ?? 0,
        mean,
        takers: plan.transfers.map((leg) => name(leg.to)).join(say("and")),
        legs: legsText(plan.transfers),
      });
      narrative.push(reason);
      steps.push({
        kind: "balancer",
        onChain: true,
        ledger: "mandates",
        reason,
        capital: [{ source: plan.source, total: plan.total, split: plan.split }],
        transfers: plan.transfers,
        before,
        after: clone(treasury),
        moved: plan.total,
      });
    }
  }

  if (instruction.kind === "pool") {
    const members = input.mandates.map((item) => item.id).filter((id) => id in treasury);
    const contribution = input.poolContribution ?? 10;
    const result = simulatePool(treasury, members, contribution, 0);
    const reason = say("pool", { c: contribution, pot: result.pot, who: name(result.receiver) });
    narrative.push(reason);
    steps.push({
      kind: "pool",
      onChain: false,
      ledger: "mandates",
      reason,
      transfers: result.transfers,
      before: clone(treasury),
      after: result.after,
      moved: result.transfers.reduce((acc, item) => acc + item.amount, 0),
    });
  }

  return { instruction, steps, narrative };
}
