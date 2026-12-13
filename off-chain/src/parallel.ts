// Parallel execution plan. A topology's transactions are split into batches
// by a conflict graph: two transactions conflict when they want the same
// resource (the UTxOs of one wallet, one mandate) or when one needs the output
// of the other. A greedy coloring in dependency order gives the batches. Within
// a batch the transactions touch disjoint inputs and are submitted in parallel.
// A transaction that conflicts with an earlier one is CHAINED: it is built on
// the earlier transaction's unconfirmed outputs (computed locally from the
// built body, not re-queried) and submitted without waiting for a block.
// Server-side only. Browser-safe parts are the types.

import type { IFetcher, UTxO } from "@meshsdk/core";

import type { ChainCtx } from "./chain.js";
import { confirmed, type Built } from "./protocol.js";

export type PlanNode = {
  id: string;
  label: string;
  kind: string;
  /** What the tx spends from: "wallet:andes", "mandate:sur". Txs that share one conflict. */
  resources: string[];
  /** Ids of txs whose outputs this one spends. */
  needs: string[];
  /** false: this tx cannot be built on an unconfirmed output (it reads the confirmed state of its mandate or wallet), so it waits for a block after any tx it conflicts with. */
  chainable: boolean;
};

export type PlanEdge = { from: string; to: string; why: "resource" | "data"; shared: string[]; chained: boolean };

export type BatchPlan = {
  batches: string[][];
  batchOf: Record<string, number>;
  edges: PlanEdge[];
};

export function planBatches(nodes: PlanNode[]): BatchPlan {
  const batchOf: Record<string, number> = {};
  const edges: PlanEdge[] = [];
  nodes.forEach((node, index) => {
    let batch = 0;
    for (const earlier of nodes.slice(0, index)) {
      const shared = node.resources.filter((item) => earlier.resources.includes(item));
      const data = node.needs.includes(earlier.id);
      if (!shared.length && !data) continue;
      edges.push({ from: earlier.id, to: node.id, why: data ? "data" : "resource", shared, chained: earlier.chainable && node.chainable });
      batch = Math.max(batch, batchOf[earlier.id]! + 1);
    }
    batchOf[node.id] = batch;
  });
  const batches: string[][] = [];
  for (const node of nodes) (batches[batchOf[node.id]!] ??= []).push(node.id);
  return { batches, batchOf, edges };
}

// ------------------------------------------------------------- tx views

export type Labeler = (address: string) => { kind: string; label: string };

export type ViewInput = {
  ref: string;
  owner: string;
  kind: string;
  mock: string;
  lovelace: string;
  datum: boolean;
  /** Redeemer of the script that spends it, read from the built tx. */
  redeemer?: string;
  /** Hash of an earlier tx of the same plan whose unconfirmed output this input spends. */
  spendsUnconfirmedOf?: string;
};

export type ViewOutput = { index: number; owner: string; kind: string; mock: string; lovelace: string; datum: boolean; nft?: string };

export type TxView = {
  id: string;
  hash: string;
  fee: string;
  batch: number;
  batchSize: number;
  inputs: ViewInput[];
  referenceInputs: { ref: string; owner: string; kind: string; datum: boolean }[];
  outputs: ViewOutput[];
  /** Scripts run by the tx, from its redeemers. */
  scripts: string[];
  chainedFrom: string[];
};

const CONSTR: Record<string, string> = { d87980: "Owner", d87a80: "Settle", d87b80: "Capital", d87c80: "Register" };
const refOf = (item: { txHash: string; outputIndex: number }) => item.txHash + "#" + item.outputIndex;

export function viewOf(input: {
  id: string;
  built: Built;
  batch: number;
  batchSize: number;
  mockUnit: string;
  label: Labeler;
  /** Hashes of the txs of this plan built before this one. */
  planned: Set<string>;
}): TxView {
  const { built, mockUnit } = input;
  const redeemerFor = new Map<number, string>();
  const scripts: string[] = [];
  for (const redeemer of built.redeemers) {
    const hex = redeemer.data.toLowerCase();
    const owner = redeemer.tag === "SPEND" ? built.inputs[redeemer.index] : undefined;
    const name = owner && input.label(owner.address).kind === "mandate" ? CONSTR[hex] : undefined;
    const text = name ?? (redeemer.label ? String(redeemer.label) : String(redeemer.tag));
    if (redeemer.tag === "SPEND") redeemerFor.set(redeemer.index, text);
    scripts.push(redeemer.tag.toLowerCase() + (redeemer.label ? " " + redeemer.label : "") + (name ? " (" + name + ")" : ""));
  }
  const chainedFrom = new Set<string>();
  const inputs: ViewInput[] = built.inputs.map((item, index) => {
    const who = input.label(item.address);
    const from = input.planned.has(item.txHash) ? item.txHash : undefined;
    if (from) chainedFrom.add(from);
    return {
      ref: refOf(item),
      owner: who.label,
      kind: who.kind,
      mock: String(item.value[mockUnit] ?? 0n),
      lovelace: String(item.value.lovelace ?? 0n),
      datum: Boolean(item.datum),
      redeemer: redeemerFor.get(index),
      spendsUnconfirmedOf: from,
    };
  });
  return {
    id: input.id,
    hash: built.txHash,
    fee: String(built.fee),
    batch: input.batch,
    batchSize: input.batchSize,
    inputs,
    referenceInputs: built.referenceInputs.map((item) => ({ ref: refOf(item), owner: input.label(item.address).label, kind: input.label(item.address).kind, datum: Boolean(item.datum) })),
    outputs: built.outputs.map((item) => {
      const who = input.label(item.address);
      const nft = Object.keys(item.value).find((unit) => unit !== "lovelace" && unit !== mockUnit && item.value[unit] === 1n);
      return {
        index: item.outputIndex,
        owner: who.label,
        kind: who.kind,
        mock: String(item.value[mockUnit] ?? 0n),
        lovelace: String(item.value.lovelace ?? 0n),
        datum: Boolean(item.datum),
        nft: nft ? nft.slice(0, 8) + "…" : undefined,
      };
    }),
    scripts,
    chainedFrom: [...chainedFrom],
  };
}

/** True when no two txs share an input. Read from the built bodies. */
export function disjoint(builts: Built[]): boolean {
  const seen = new Set<string>();
  for (const built of builts) {
    for (const item of built.inputs) {
      const key = refOf(item);
      if (seen.has(key)) return false;
      seen.add(key);
    }
  }
  return true;
}

// ----------------------------------------------------------- the runner

export type TxEvent =
  | { type: "batches"; nodes: { id: string; label: string; kind: string; batch: number }[]; edges: PlanEdge[]; batches: string[][] }
  | { type: "tx"; id: string; status: "building" | "waiting" | "submitted" | "confirmed" | "failed" | "skipped"; hash?: string; view?: TxView; error?: string; note?: string }
  | { type: "batch"; index: number; ids: string[]; disjoint: boolean };

export type RunNode = PlanNode & {
  /** Builds, signs and submits (without waiting for a block). Calls chain.onBuilt / chain.onSubmitted. */
  run: (chain: ChainCtx) => Promise<Built>;
};

export type RunResult = { id: string; hash?: string; error?: string; skipped?: boolean };

export async function runPlan(input: {
  provider: IFetcher;
  nodes: RunNode[];
  mockUnit: string;
  label: Labeler;
  emit: (event: TxEvent) => void;
}): Promise<RunResult[]> {
  const plan = planBatches(input.nodes);
  const byId = new Map(input.nodes.map((node) => [node.id, node]));
  input.emit({
    type: "batches",
    nodes: input.nodes.map((node) => ({ id: node.id, label: node.label, kind: node.kind, batch: plan.batchOf[node.id]! })),
    edges: plan.edges,
    batches: plan.batches,
  });
  const built = new Map<string, Built>();
  const results = new Map<string, RunResult>();
  const confirmations: Promise<void>[] = [];
  const planned = new Set<string>();

  const confirm = (id: string, hash: string) =>
    confirmed(input.provider, hash).then(
      () => input.emit({ type: "tx", id, status: "confirmed", hash }),
      (error) => {
        results.set(id, { id, hash, error: error instanceof Error ? error.message : String(error) });
        input.emit({ type: "tx", id, status: "failed", hash, error: results.get(id)!.error });
      },
    );

  for (const [index, ids] of plan.batches.entries()) {
    await Promise.all(
      ids.map(async (id) => {
        const node = byId.get(id)!;
        const incoming = plan.edges.filter((edge) => edge.to === id);
        const failed = incoming.find((edge) => results.get(edge.from)?.error || results.get(edge.from)?.skipped);
        if (failed) {
          results.set(id, { id, skipped: true });
          input.emit({ type: "tx", id, status: "skipped", note: failed.from });
          return;
        }
        // A predecessor whose output cannot be chained must be in a block first.
        const unchainable = incoming.filter((edge) => !edge.chained);
        if (unchainable.length) {
          input.emit({ type: "tx", id, status: "waiting", note: unchainable.map((edge) => edge.from).join(", ") });
          await Promise.all(unchainable.map((edge) => confirmed(input.provider, results.get(edge.from)!.hash!)));
        }
        const after = incoming.map((edge) => built.get(edge.from)).filter((item): item is Built => Boolean(item) && !unchainable.some((edge) => built.get(edge.from) === item));
        const utxosAt = async (address: string): Promise<UTxO[]> => {
          const live = await input.provider.fetchAddressUTxOs(address);
          const spent = new Set(after.flatMap((tx) => tx.inputs.map(refOf)));
          const key = (utxo: UTxO) => utxo.input.txHash + "#" + utxo.input.outputIndex;
          const kept = live.filter((utxo) => !spent.has(key(utxo)));
          const known = new Set(kept.map(key));
          const added = after
            .flatMap((tx) => tx.outputs)
            .filter((out) => out.address === address && !spent.has(refOf(out)) && !known.has(refOf(out)))
            .map((out) => out as unknown as UTxO);
          return [...kept, ...added];
        };
        input.emit({ type: "tx", id, status: "building" });
        try {
          const tx = await node.run({
            after,
            utxosAt,
            onBuilt: (item) => {
              built.set(id, item);
              input.emit({
                type: "tx",
                id,
                status: "building",
                hash: item.txHash,
                view: viewOf({ id, built: item, batch: index, batchSize: ids.length, mockUnit: input.mockUnit, label: input.label, planned: new Set(planned) }),
              });
            },
            onSubmitted: (item) => {
              planned.add(item.txHash);
              input.emit({ type: "tx", id, status: "submitted", hash: item.txHash });
            },
          });
          results.set(id, { id, hash: tx.txHash });
          confirmations.push(confirm(id, tx.txHash));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          results.set(id, { id, error: message });
          input.emit({ type: "tx", id, status: "failed", error: message });
        }
      }),
    );
    const members = ids.map((id) => built.get(id)).filter((item): item is Built => Boolean(item));
    input.emit({ type: "batch", index, ids, disjoint: disjoint(members) });
  }
  await Promise.all(confirmations);
  return input.nodes.map((node) => results.get(node.id)!);
}
