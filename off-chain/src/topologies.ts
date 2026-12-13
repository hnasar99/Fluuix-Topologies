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

export type CapitalCheck = { label: string; ok: boolean; detail: string };

/** The same checks agent_mandate runs on a Capital spend, done before building it. */
export function checkCapital(
  limits: MandateLimits | undefined,
  total: number,
  split: SplitLeg[],
  nameOf: (id: string) => string = (id) => id,
): CapitalCheck[] {
  const pct = sum(split.map((leg) => leg.pct));
  if (!limits) {
    return [{ label: "Mandato", ok: false, detail: "La empresa no tiene mandato de agente en preprod." }];
  }
  const outside = split.filter((leg) => !limits.allowed.includes(leg.to));
  return [
    { label: "Mandato vigente", ok: limits.active, detail: limits.active ? "No vencido ni revocado." : "Vencido o revocado." },
    {
      label: "Importe",
      ok: total > 0 && Number.isInteger(total),
      detail: total > 0 ? `${total} unidades del token mock.` : "El importe tiene que ser mayor que cero.",
    },
    { label: "Reparto", ok: pct === 100 && split.length > 0, detail: `Los porcentajes suman ${pct}%.` },
    {
      label: "Destinos en allowed_scripts",
      ok: outside.length === 0 && !split.some((leg) => leg.to === limits.id),
      detail:
        outside.length === 0
          ? `Todos en la lista: ${limits.allowed.map(nameOf).join(", ")}.`
          : `Fuera de la lista: ${outside.map((leg) => nameOf(leg.to)).join(", ")}.`,
    },
    {
      label: "Tope por transacción",
      ok: total <= limits.maxPerTx,
      detail: `${total} de ${limits.maxPerTx} permitidos por tx.`,
    },
    {
      label: "Tope por período",
      ok: total <= limits.periodLeft,
      detail: `Quedan ${limits.periodLeft} en el período.`,
    },
    {
      label: "Saldo del mandato",
      ok: total <= limits.hold,
      detail: `El UTxO del mandato tiene ${limits.hold}.`,
    },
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

const number = (raw: string) => Number(raw.replace(/\./g, "").replace(",", "."));

/**
 * A small, deterministic reading of a Spanish instruction. No model.
 * "Distribuí 40 de Andes: 50% a Sur y el resto a Pampeana".
 */
export function parseInstruction(text: string, companies: CompanyName[]): Instruction {
  const t = fold(text);
  if (!t || /\b(auto|automatic|lo que convenga|la que convenga|topologia que|elegi|decidi|optimiz)/.test(t)) {
    return { kind: "auto" };
  }
  const money = /(\d[\d.]*(?:,\d+)?)/;
  const verb = /\b(distribu|repart|move|movel|mov[eé]|pasa|pas[aá]|transfer|manda|mand[aá]|envia|envi[aá]|da\b|dale)/;
  const amountMatch = new RegExp(`${money.source}\\s*(?:unidades|tokens?|mock)?\\s+(?:del?|desde)\\s+([a-z]+)`).exec(t);
  if (amountMatch && (verb.test(t) || /%|resto|mitad|iguales|todo a/.test(t))) {
    const total = number(amountMatch[1]!);
    const source = companyIn(amountMatch[2]!, companies);
    if (!source) return { kind: "unknown", error: `No reconozco la empresa "${amountMatch[2]}".` };
    if (!Number.isInteger(total) || total <= 0) return { kind: "unknown", error: "El importe tiene que ser entero y mayor que cero." };
    const rest = t.slice(amountMatch.index + amountMatch[0].length);
    const split: SplitLeg[] = [];
    const equal = /(?:partes iguales|en iguales|por igual)\s*(?:entre|a)?\s*(.+)$/.exec(rest);
    if (equal) {
      const ids = companies.filter((company) => companyIn(equal[1]!, [company])).map((c) => c.id).filter((id) => id !== source);
      if (ids.length === 0) return { kind: "unknown", error: "No encuentro a quiénes repartir." };
      const base = Math.floor(100 / ids.length);
      ids.forEach((id, index) => split.push({ to: id, pct: index === ids.length - 1 ? 100 - base * (ids.length - 1) : base }));
      return { kind: "split", source, total, split };
    }
    const legRe = /(\d+(?:,\d+)?)\s*%\s*(?:a|para|hacia)\s+([a-z]+)|(?:el resto|lo que queda|lo demas|la otra mitad)\s*(?:a|para|hacia)\s+([a-z]+)|la mitad\s*(?:a|para|hacia)\s+([a-z]+)|todo\s*(?:a|para|hacia)\s+([a-z]+)/g;
    let match: RegExpExecArray | null;
    let restTo: string | undefined;
    while ((match = legRe.exec(rest))) {
      if (match[1] && match[2]) {
        const to = companyIn(match[2], companies);
        if (!to) return { kind: "unknown", error: `No reconozco la empresa "${match[2]}".` };
        split.push({ to, pct: number(match[1]) });
      } else if (match[3]) {
        restTo = companyIn(match[3], companies);
        if (!restTo) return { kind: "unknown", error: `No reconozco la empresa "${match[3]}".` };
      } else if (match[4]) {
        const to = companyIn(match[4], companies);
        if (!to) return { kind: "unknown", error: `No reconozco la empresa "${match[4]}".` };
        split.push({ to, pct: 50 });
      } else if (match[5]) {
        const to = companyIn(match[5], companies);
        if (!to) return { kind: "unknown", error: `No reconozco la empresa "${match[5]}".` };
        split.push({ to, pct: 100 });
      }
    }
    if (split.length === 0 && !restTo) {
      const single = /^\s*(?:a|para|hacia)\s+([a-z]+)/.exec(rest);
      const to = single ? companyIn(single[1]!, companies) : undefined;
      if (to) return { kind: "split", source, total, split: [{ to, pct: 100 }] };
      return { kind: "unknown", error: "Falta a quién: por ejemplo \"50% a Sur y el resto a Pampeana\"." };
    }
    if (restTo) {
      const used = split.reduce((total, leg) => total + leg.pct, 0);
      if (used >= 100) return { kind: "unknown", error: "Los porcentajes ya suman 100 y sobra \"el resto\"." };
      split.push({ to: restTo, pct: 100 - used });
    }
    if (split.some((leg) => !Number.isInteger(leg.pct))) {
      return { kind: "unknown", error: "Usá porcentajes enteros." };
    }
    return { kind: "split", source, total, split };
  }
  if (/\b(netea|neteo|netting|compens|cancela)/.test(t)) return { kind: "netting" };
  if (/\b(balance|rebalance|equilibr|nivel|emparej)/.test(t)) return { kind: "balancer" };
  if (/\b(pool|tanda|rotativ|vaquita)/.test(t)) return { kind: "pool" };
  return {
    kind: "unknown",
    error: "No entendí. Probá: \"Distribuí 40 de Andes: 50% a Sur y el resto a Pampeana\", \"neteá\", \"balanceá\" o \"elegí vos\".",
  };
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
};

export type Selection = {
  instruction: Instruction;
  steps: TopologyStep[];
  /** One line per decision, in plain Spanish. */
  narrative: string[];
};

/**
 * Deterministic topology choice. A closed debt cycle is netted first. If,
 * after that, mandate balances are uneven, the surplus goes to the deficit
 * through Capital. An explicit split is executed as asked. The rotating pool
 * only runs when asked, and only as a simulation.
 */
export function selectTopology(input: SelectorInput): Selection {
  const name = (id: string) => input.companies.find((item) => item.id === id)?.name.split(" ")[0] ?? id;
  const instruction = input.instruction?.trim()
    ? parseInstruction(input.instruction, input.companies)
    : ({ kind: "auto" } as Instruction);
  const steps: TopologyStep[] = [];
  const narrative: string[] = [];
  let balances = clone(input.balances);
  let treasury = clone(input.mandateBalances ?? input.balances);
  let book = input.book.slice();

  if (instruction.kind === "unknown") {
    narrative.push(instruction.error);
    return { instruction, steps, narrative };
  }

  if (instruction.kind === "split") {
    const limits = input.mandates.find((item) => item.id === instruction.source);
    const checks = checkCapital(limits, instruction.total, instruction.split, name);
    const failed = checks.filter((check) => !check.ok);
    const transfers = splitAmounts(instruction.total, instruction.split).map((leg) => ({ ...leg, from: instruction.source }));
    const after = failed.length === 0 ? applyTransfers(treasury, transfers) : clone(treasury);
    const legs = transfers.map((leg) => `${leg.amount} a ${name(leg.to)}`).join(" y ");
    const reason =
      failed.length === 0
        ? `Pediste repartir ${instruction.total} de ${name(instruction.source)}: ${legs}. Lo hago con Capital del mandato, en una tx.`
        : `Pediste repartir ${instruction.total} de ${name(instruction.source)}, pero el mandato no lo permite: ${failed.map((c) => c.detail).join(" ")}`;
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
        narrative.push(`Detecté el anillo ${ring}, pero queda con ${debtors.length} deudores netos y el builder de la demo liquida lotes con uno solo. No lo neteo.`);
        continue;
      }
      const result = applyNetting(balances, batch, { feeCapBps: input.feeCapBps });
      const reason = `Detecté el anillo ${ring}: aplico netting. De ${result.moved + result.avoided} brutos se mueven ${result.moved}; ${name(debtors[0]!)} es el único deudor neto.`;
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
    if (!netted && !narrative.length) narrative.push("No hay un ciclo cerrado de deudas abiertas: no hay nada para netear.");
  }

  if (wantBalancer) {
    const plans = planBalancer(treasury, input.mandates);
    if (plans.length === 0) {
      narrative.push("Los saldos de los mandatos están parejos (o los topes no dejan mover): no rebalanceo.");
    }
    for (const plan of plans) {
      const before = clone(treasury);
      treasury = applyTransfers(treasury, plan.transfers);
      const legs = plan.transfers.map((leg) => `${leg.amount} a ${name(leg.to)}`).join(" y ");
      const reason = `${name(plan.source)} quedó con superávit y ${plan.transfers.map((leg) => name(leg.to)).join(" y ")} con déficit: rebalanceo con Capital, ${legs}, dentro de los topes del mandato.`;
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
    const reason = `Pool rotativo, solo simulación: cada una aporta ${contribution} y el bote de ${result.pot} va a ${name(result.receiver)} en esta ronda. No hay contrato.`;
    narrative.push(reason);
    steps.push({
      kind: "pool",
      onChain: false,
      ledger: "mandates",
      reason,
      transfers: result.transfers,
      before: clone(treasury),
      after: result.after,
      moved: result.pot - contribution,
    });
  }

  return { instruction, steps, narrative };
}
