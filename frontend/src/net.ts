// Connection to preprod, shared by every view. Reads go through the demo API's
// read-only proxy (/api/bf), which holds the Blockfrost key on the server; the
// bundle carries no key. Mesh is loaded lazily so the first paint is fast.

import type { PreprodRecord, LiveState } from "../../off-chain/src/liveState.js";
import { locale } from "./i18n.js";
import { money } from "./ui.js";

const JUDGED_NETTING_HASH = "fecd9f15e5099f312a346c8100517f774cf6ae9f2a71c632a7dd50d9";
export const NETTING_STAKE = "stake_test17rlvm8c4u5ye7vf2x3kgzqz30am5ea4wnu48r33j5lw4pkgxq4060";

const url = typeof location === "undefined" ? "" : location.origin + "/api/bf";

export const connected = Boolean(url);

export type PreprodFile = PreprodRecord & {
  settleTx: string;
  agentSettleTx?: string;
  nettingTx: string;
  obligations: { txHash: string; debtor: string; creditor: string; amount: string }[];
};

/**
 * Which deployment the dashboard reads. The default is the judged one (mock
 * token, /preprod.json). Opening it with ?asset=tusdm reads the post-deadline
 * deployment that settles in Moneta's tUSDM (/preprod-tusdm.json). Only the
 * read-only views follow that switch: signing, the Radar button and the agent
 * panel stay on the judged deployment.
 */
export const recordFile = (): string =>
  typeof location !== "undefined" && new URLSearchParams(location.search).get("asset") === "tusdm" ? "/preprod-tusdm.json" : "/preprod.json";

/** Ticker and decimals of the settlement asset of the record in view; "mock" and 0 until a record loads. */
const asset = { ticker: "mock", decimals: 0 };
export const assetTicker = (): string => asset.ticker;

/** Raw base units of the settlement asset, as text with its decimals (1_996_000 at 6 is "1.996"). */
export function assetFormat(value: number | bigint): string {
  if (asset.decimals === 0) return money.format(value);
  return new Intl.NumberFormat(locale(), { maximumFractionDigits: asset.decimals }).format(Number(value) / 10 ** asset.decimals);
}

let recordPromise: Promise<PreprodFile> | null = null;
export function preprodRecord(): Promise<PreprodFile> {
  recordPromise ??= fetch(recordFile()).then(async (response) => {
    if (!response.ok) throw new Error("No está " + recordFile().slice(1));
    const record = (await response.json()) as PreprodFile;
    asset.ticker = record.deployment.settlementTicker || "mock";
    asset.decimals = record.deployment.settlementDecimals ?? 0;
    return record;
  });
  return recordPromise;
}

export async function rest<T>(path: string): Promise<T> {
  if (!url) throw new Error("No API");
  const response = await fetch(url + path);
  if (!response.ok) throw new Error(`${response.status} en ${path}`);
  return response.json() as Promise<T>;
}

type Chain = {
  provider: import("@meshsdk/core").BlockfrostProvider;
  live: typeof import("../../off-chain/src/liveState.js");
};

let chainPromise: Promise<Chain> | null = null;
export function chain(): Promise<Chain> {
  chainPromise ??= (async () => {
    if (!url) throw new Error("No API");
    const [protocol, live] = await Promise.all([import("../../off-chain/src/protocol.js"), import("../../off-chain/src/liveState.js")]);
    const provider = protocol.openBlockfrost(url);
    return { provider, live };
  })();
  return chainPromise;
}

// ------------------------------------------------------------ live store

type Listener = (state: LiveState, at: number) => void;
const listeners = new Set<Listener>();
let current: LiveState | null = null;
let timer: number | undefined;
let reading: Promise<LiveState> | null = null;

export function lastState(): LiveState | null {
  return current;
}

export function onLive(listener: Listener): () => void {
  listeners.add(listener);
  if (current) listener(current, current.at);
  return () => listeners.delete(listener);
}

export async function refresh(): Promise<LiveState> {
  reading ??= (async () => {
    try {
      const [{ provider, live }, record] = await Promise.all([chain(), preprodRecord()]);
      const state = await live.readLiveState(provider, record);
      current = state;
      for (const listener of listeners) listener(state, state.at);
      return state;
    } finally {
      reading = null;
    }
  })();
  return reading;
}

export function startPolling(ms = 20_000): void {
  if (timer !== undefined || !connected) return;
  void refresh().catch(() => undefined);
  timer = window.setInterval(() => {
    if (document.visibilityState === "visible") void refresh().catch(() => undefined);
  }, ms);
}

// --------------------------------------------------------------- history

export type TxUtxos = {
  hash: string;
  inputs: { address: string; amount: { unit: string; quantity: string }[]; collateral?: boolean; reference?: boolean }[];
  outputs: { address: string; amount: { unit: string; quantity: string }[] }[];
};

export type HistoryItem = {
  hash: string;
  time: number;
  kind: "settle" | "register" | "cancel" | "capital" | "other";
  deltas: { id: string; mock: number }[];
  obligations: number;
};

const txCache = new Map<string, Promise<{ utxos: TxUtxos; time: number }>>();

function txDetail(hash: string) {
  let hit = txCache.get(hash);
  if (!hit) {
    hit = Promise.all([rest<TxUtxos>(`/txs/${hash}/utxos`), rest<{ block_time: number }>(`/txs/${hash}`)]).then(
      ([utxos, tx]) => ({ utxos, time: tx.block_time * 1000 }),
    );
    hit.catch(() => txCache.delete(hash));
    txCache.set(hash, hit);
  }
  return hit;
}

/** The reward address of the record's netting script, which a settlement withdraws 0 from. */
async function nettingStake(record: PreprodFile): Promise<string> {
  const { serializeRewardAddress } = await import("@meshsdk/core");
  return record.deployment.nettingHash === JUDGED_NETTING_HASH ? NETTING_STAKE : serializeRewardAddress(record.deployment.nettingHash, true, 0);
}

/** Latest transactions that touch the netting credential, the obligation script or a mandate. */
export async function history(record: PreprodFile, limit = 14): Promise<HistoryItem[]> {
  const unit = record.deployment.mockPolicy + record.deployment.mockTokenName;
  const stake = await nettingStake(record);
  const [withdrawals, obligationTxs, ...mandateTxs] = await Promise.all([
    rest<{ tx_hash: string }[]>(`/accounts/${stake}/withdrawals?order=desc&count=20`),
    rest<{ tx_hash: string; block_time: number }[]>(`/addresses/${record.deployment.obligationAddress}/transactions?order=desc&count=20`),
    ...record.mandates.map((item) =>
      rest<{ tx_hash: string; block_time: number }[]>(`/addresses/${item.address}/transactions?order=desc&count=10`).catch(() => []),
    ),
  ]);
  const settles = new Set(withdrawals.map((item) => item.tx_hash));
  const times = new Map<string, number>();
  for (const item of [...obligationTxs, ...mandateTxs.flat()]) times.set(item.tx_hash, item.block_time * 1000);
  for (const hash of settles) if (!times.has(hash)) times.set(hash, 0);
  const hashes = [...times.keys()];
  const details = await Promise.all(hashes.map((hash) => txDetail(hash).catch(() => null)));
  const owners = [
    ...record.mandates.map((item) => ({ id: item.id, address: item.address, via: "mandato" })),
    ...record.wallets.map((item) => ({ id: item.id, address: item.address, via: "billetera" })),
  ];
  const items: HistoryItem[] = [];
  details.forEach((detail, index) => {
    if (!detail) return;
    const hash = hashes[index]!;
    const qty = (list: { address: string; amount: { unit: string; quantity: string }[] }[], address: string) =>
      list
        .filter((row) => row.address === address)
        .reduce((sum, row) => sum + Number(row.amount.find((a) => a.unit === unit)?.quantity ?? 0), 0);
    const ins = detail.utxos.inputs.filter((row) => !row.collateral && !row.reference);
    const deltas = owners
      .map((owner) => ({ id: `${owner.id} (${owner.via})`, mock: qty(detail.utxos.outputs, owner.address) - qty(ins, owner.address) }))
      .filter((row) => row.mock !== 0);
    const oblIn = ins.filter((row) => row.address === record.deployment.obligationAddress).length;
    const oblOut = detail.utxos.outputs.filter((row) => row.address === record.deployment.obligationAddress).length;
    const kind = settles.has(hash)
      ? "settle"
      : oblOut > 0 && oblIn === 0
        ? "register"
        : oblIn > 0
          ? "cancel"
          : deltas.some((row) => row.id.includes("mandato"))
            ? "capital"
            : "other";
    items.push({ hash, time: detail.time, kind, deltas, obligations: kind === "settle" ? oblIn : oblOut });
  });
  return items.sort((a, b) => b.time - a.time).slice(0, limit);
}
