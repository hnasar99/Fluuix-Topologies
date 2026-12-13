// MCP tools that move capital and apply topologies. Without a preprod
// connection they answer with a plan over a synthetic snapshot and send
// nothing. With TOPOLOGIES_NETWORK=preprod and a Blockfrost-compatible
// endpoint, they read the live network and submit, signing with the demo
// owner keys published in demoWallets.ts (test keys, worth nothing).

import { readFileSync } from "node:fs";

import { TxBuilder, resolvePaymentKeyHash } from "@meshsdk/core";

import { distributeCapital, loadMandate, planCapital } from "./capital.js";
import { DEMO_RING } from "./demoData.js";
import { DEMO_WALLETS } from "./demoWallets.js";
import { demoWallet, executeSelection, readLiveState, selectOnLive, type PreprodRecord } from "./liveState.js";
import { openBlockfrost } from "./protocol.js";
import {
  checkCapital,
  selectTopology,
  splitAmounts,
  type MandateLimits,
  type Selection,
  type SplitLeg,
} from "./topologies.js";

export const COMPANY_NAMES = DEMO_WALLETS.map((item) => ({ id: item.id, name: item.name }));

/** Synthetic snapshot with the preprod mandate terms: caps of 1,000,000 per tx and per period, full allowlist. */
export const SNAPSHOT_MANDATES: MandateLimits[] = [
  { id: "andes", allowed: ["sur", "pampeana"], maxPerTx: 1_000_000, periodLeft: 1_000_000, hold: 1_200, active: true },
  { id: "sur", allowed: ["andes", "pampeana"], maxPerTx: 1_000_000, periodLeft: 1_000_000, hold: 900, active: true },
  { id: "pampeana", allowed: ["andes", "sur"], maxPerTx: 1_000_000, periodLeft: 1_000_000, hold: 900, active: true },
];

export const SNAPSHOT_BALANCES = { andes: 1_200, sur: 900, pampeana: 900 };

export function companyId(raw: unknown): string {
  const text = String(raw ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
  const hit = COMPANY_NAMES.find(
    (item) => item.id === text || item.name.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").startsWith(text),
  );
  if (!hit) throw new Error(`No conozco la empresa "${String(raw)}".`);
  return hit.id;
}

export function parseSplit(raw: unknown): SplitLeg[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("split tiene que ser una lista de {to, pct}.");
  return raw.map((item) => {
    const leg = item as { to?: unknown; pct?: unknown };
    return { to: companyId(leg.to), pct: Number(leg.pct) };
  });
}

type Live = { provider: ReturnType<typeof openBlockfrost>; builder: TxBuilder; record: PreprodRecord };

let live: Live | null = null;

export function liveMode(): boolean {
  return (process.env.TOPOLOGIES_NETWORK ?? "").trim() === "preprod" && Boolean((process.env.BLOCKFROST_URL ?? "").trim());
}

function openLive(): Live {
  if (live) return live;
  const provider = openBlockfrost(process.env.BLOCKFROST_URL!.trim(), (process.env.BLOCKFROST_PROJECT_ID ?? "").trim() || undefined);
  const builder = new TxBuilder({ network: "preprod", provider, submitter: provider });
  const path = new URL("../../frontend/public/preprod.json", import.meta.url);
  const record = JSON.parse(readFileSync(path, "utf8")) as PreprodRecord;
  live = { provider, builder, record };
  return live;
}

const plain = (value: unknown) =>
  JSON.parse(JSON.stringify(value, (_, item) => (typeof item === "bigint" ? item.toString() : item)));

export async function distributeCapitalTool(args: Record<string, unknown>): Promise<unknown> {
  const source = companyId(args.source ?? args.company);
  const total = Number(args.total ?? args.amount);
  const split = parseSplit(args.split);
  const execute = args.execute !== false;
  if (!liveMode()) {
    const limits = SNAPSHOT_MANDATES.find((item) => item.id === source);
    const checks = checkCapital(limits, total, split);
    const legs = splitAmounts(total, split);
    return {
      submitted: false,
      mode: "instantánea sintética (sin conexión a preprod)",
      ok: checks.every((check) => check.ok),
      source,
      total,
      legs: legs.map((leg) => ({ to: leg.to, amount: leg.amount })),
      checks,
    };
  }
  const { provider, builder, record } = openLive();
  const unit = record.deployment.mockPolicy + record.deployment.mockTokenName;
  const mandates = await Promise.all(record.mandates.map((item) => loadMandate(provider, item, unit)));
  const from = mandates.find((item) => item.id === source);
  if (!from) throw new Error(`${source} no tiene mandato en preprod.`);
  const plan = planCapital({ source: from, all: record.mandates, total: BigInt(total), split, now: Date.now() });
  if (!plan.ok || !execute) {
    return plain({ submitted: false, mode: "preprod", ...plan, refused: !plan.ok });
  }
  const signer = await demoWallet(provider, source);
  const txHash = await distributeCapital({
    builder,
    provider,
    deployment: record.deployment,
    signer,
    signerHash: resolvePaymentKeyHash(await signer.getChangeAddress()),
    source: from,
    destinations: mandates,
    plan,
  });
  return plain({
    submitted: true,
    mode: "preprod",
    txHash,
    explorer: `https://preprod.cardanoscan.io/transaction/${txHash}`,
    ...plan,
    signedBy: "clave titular del mandato (billetera demo publicada)",
  });
}

export function snapshotSelection(instruction?: string): Selection {
  return selectTopology({
    book: DEMO_RING.map((item) => ({ debtor: item.debtor, creditor: item.creditor, amount: item.amount })),
    balances: { andes: 4_000_000, sur: 500_000, pampeana: 1_200_000 },
    mandateBalances: SNAPSHOT_BALANCES,
    mandates: SNAPSHOT_MANDATES,
    feeCapBps: 20,
    instruction,
    companies: COMPANY_NAMES,
  });
}

export async function applyTopologyTool(args: Record<string, unknown>): Promise<unknown> {
  const instruction = typeof args.instruction === "string" ? args.instruction : undefined;
  const execute = args.execute !== false;
  if (!liveMode()) {
    const selection = snapshotSelection(instruction);
    return { submitted: false, mode: "instantánea sintética (sin conexión a preprod)", ...selection };
  }
  const { provider, builder, record } = openLive();
  const state = await readLiveState(provider, record);
  const selection = selectOnLive(state, record, instruction);
  if (!execute) return plain({ submitted: false, mode: "preprod", ...selection });
  const results = await executeSelection({ builder, provider, record, state, selection });
  return plain({
    submitted: results.some((item) => item.txHashes.length > 0),
    mode: "preprod",
    narrative: selection.narrative,
    steps: results.map((item) => ({
      kind: item.step.kind,
      onChain: item.step.onChain,
      reason: item.step.reason,
      txHashes: item.txHashes,
      explorer: item.txHashes.map((hash) => `https://preprod.cardanoscan.io/transaction/${hash}`),
      error: item.error,
    })),
  });
}
