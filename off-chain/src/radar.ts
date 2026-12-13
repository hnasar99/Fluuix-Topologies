// Network analysis. Pure: no chain, no wallets. The books stay off-chain.

import type { Obligation } from "./demoData.js";

export type NetPosition = {
  id: string;
  receivable: number;
  payable: number;
  /** Receivable minus payable. Positive means the network owes this party. */
  net: number;
};

export type Payment = { from: string; to: string; amount: number };

export type Topology = "ring" | "star" | "mesh";

export type Batch = { obligations: Obligation[]; parties: string[] };

export function grossVolume(obligations: Obligation[]): number {
  return obligations.reduce((sum, item) => sum + item.amount, 0);
}

export function positions(obligations: Obligation[]): NetPosition[] {
  const byId = new Map<string, NetPosition>();
  const touch = (id: string) => {
    let row = byId.get(id);
    if (!row) {
      row = { id, receivable: 0, payable: 0, net: 0 };
      byId.set(id, row);
    }
    return row;
  };
  for (const item of obligations) {
    const creditor = touch(item.creditor);
    creditor.receivable += item.amount;
    creditor.net += item.amount;
    const debtor = touch(item.debtor);
    debtor.payable += item.amount;
    debtor.net -= item.amount;
  }
  return [...byId.values()];
}

export function netLiquidity(obligations: Obligation[]): number {
  return positions(obligations)
    .filter((row) => row.net > 0)
    .reduce((sum, row) => sum + row.net, 0);
}

/** Share of gross volume that does not have to move. */
export function nettingEfficiency(obligations: Obligation[]): number {
  const gross = grossVolume(obligations);
  if (gross === 0) return 0;
  return (gross - netLiquidity(obligations)) / gross;
}

/** Gross volume carried by each unit of liquidity that still has to move. */
export function capitalEfficiency(obligations: Obligation[]): number {
  const net = netLiquidity(obligations);
  if (net === 0) return 0;
  return grossVolume(obligations) / net;
}

export function haircut(net: number, feeCapBps: number): number {
  return Math.floor((net * feeCapBps) / 10_000);
}

/**
 * Who must still pay whom after netting, and the fee left when creditors are
 * paid at the on-chain floor and debtors pay their position in full.
 */
export function paymentPlan(
  obligations: Obligation[],
  feeCapBps = 0,
): { payments: Payment[]; fee: number } {
  const debtors = positions(obligations)
    .filter((row) => row.net < 0)
    .map((row) => ({ id: row.id, left: -row.net }));
  const creditors = positions(obligations)
    .filter((row) => row.net > 0)
    .map((row) => ({ id: row.id, left: row.net - haircut(row.net, feeCapBps) }));
  const payments: Payment[] = [];
  let i = 0;
  let j = 0;
  while (i < debtors.length && j < creditors.length) {
    const amount = Math.min(debtors[i]!.left, creditors[j]!.left);
    if (amount > 0) {
      payments.push({ from: debtors[i]!.id, to: creditors[j]!.id, amount });
    }
    debtors[i]!.left -= amount;
    creditors[j]!.left -= amount;
    if (debtors[i]!.left === 0) i += 1;
    if (creditors[j]!.left === 0) j += 1;
  }
  const paid = payments.reduce((sum, item) => sum + item.amount, 0);
  // Debtors pay |net| in full. What creditors do not receive, at the floor, is the fee.
  const owed = positions(obligations)
    .filter((row) => row.net < 0)
    .reduce((sum, row) => sum + -row.net, 0);
  return { payments, fee: owed - paid };
}

export function findCycles(obligations: Obligation[]): string[][] {
  const next = new Map<string, string[]>();
  const nodes = new Set<string>();
  for (const item of obligations) {
    nodes.add(item.debtor);
    nodes.add(item.creditor);
    const list = next.get(item.debtor) ?? [];
    list.push(item.creditor);
    next.set(item.debtor, list);
  }
  const cycles: string[][] = [];
  const seen = new Set<string>();
  for (const start of nodes) {
    const stack = [start];
    const walk = (node: string) => {
      for (const hop of next.get(node) ?? []) {
        if (hop === start && stack.length >= 3) {
          const key = canonical(stack);
          if (!seen.has(key)) {
            seen.add(key);
            cycles.push([...stack]);
          }
        } else if (!stack.includes(hop) && stack.length < 8) {
          stack.push(hop);
          walk(hop);
          stack.pop();
        }
      }
    };
    walk(start);
  }
  return cycles;
}

export function classifyTopology(obligations: Obligation[]): Topology {
  const undirected = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    if (a === b) return;
    const set = undirected.get(a) ?? new Set<string>();
    set.add(b);
    undirected.set(a, set);
  };
  for (const item of obligations) {
    link(item.debtor, item.creditor);
    link(item.creditor, item.debtor);
  }
  const ids = [...undirected.keys()];
  if (ids.length < 3) return "mesh";
  const degrees = ids.map((id) => undirected.get(id)!.size);
  const edges = degrees.reduce((sum, degree) => sum + degree, 0) / 2;
  if (degrees.every((degree) => degree === 2) && edges === ids.length && connected(undirected, ids)) {
    return "ring";
  }
  const hub = degrees.filter((degree) => degree === ids.length - 1).length;
  const leaves = degrees.filter((degree) => degree === 1).length;
  if (hub === 1 && leaves === ids.length - 1 && edges === ids.length - 1) return "star";
  return "mesh";
}

export function packBatches(
  obligations: Obligation[],
  maxParties: number,
  maxObligations: number,
): Batch[] {
  const batches: Batch[] = [];
  let current: Obligation[] = [];
  let parties = new Set<string>();
  const flush = () => {
    if (current.length === 0) return;
    batches.push({ obligations: current, parties: [...parties] });
    current = [];
    parties = new Set();
  };
  for (const item of obligations) {
    const next = new Set(parties);
    next.add(item.debtor);
    next.add(item.creditor);
    if (
      current.length > 0 &&
      (current.length + 1 > maxObligations || next.size > maxParties)
    ) {
      flush();
      parties.add(item.debtor);
      parties.add(item.creditor);
    } else {
      parties = next;
    }
    current.push(item);
  }
  flush();
  return batches;
}

function canonical(cycle: string[]): string {
  const turns = cycle.map((_, index) => cycle.slice(index).concat(cycle.slice(0, index)).join(">"));
  return turns.sort()[0]!;
}

function connected(graph: Map<string, Set<string>>, ids: string[]): boolean {
  const seen = new Set<string>([ids[0]!]);
  const stack = [ids[0]!];
  while (stack.length > 0) {
    const node = stack.pop()!;
    for (const hop of graph.get(node) ?? []) {
      if (!seen.has(hop)) {
        seen.add(hop);
        stack.push(hop);
      }
    }
  }
  return seen.size === ids.length;
}
