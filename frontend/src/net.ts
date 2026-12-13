// Connection to preprod through a Blockfrost-compatible endpoint (frontend/.env),
// shared by every view. Mesh is loaded lazily so the first paint is fast.

import type { PreprodRecord, LiveState } from "../../off-chain/src/liveState.js";

export const NETTING_STAKE = "stake_test17rlvm8c4u5ye7vf2x3kgzqz30am5ea4wnu48r33j5lw4pkgxq4060";

const url = (import.meta.env.VITE_BLOCKFROST_URL ?? "").trim().replace(/\/$/, "");
const projectId = (import.meta.env.VITE_BLOCKFROST_PROJECT_ID ?? "").trim();

export const connected = Boolean(url);

export type PreprodFile = PreprodRecord & {
  settleTx: string;
  agentSettleTx?: string;
  nettingTx: string;
  obligations: { txHash: string; debtor: string; creditor: string; amount: string }[];
};

let recordPromise: Promise<PreprodFile> | null = null;
export function preprodRecord(): Promise<PreprodFile> {
  recordPromise ??= fetch("/preprod.json").then((response) => {
    if (!response.ok) throw new Error("No está preprod.json");
    return response.json() as Promise<PreprodFile>;
  });
  return recordPromise;
}

export async function rest<T>(path: string): Promise<T> {
  if (!url) throw new Error("Falta VITE_BLOCKFROST_URL en frontend/.env");
  const response = await fetch(url + path, { headers: projectId ? { project_id: projectId } : {} });
  if (!response.ok) throw new Error(`${response.status} en ${path}`);
  return response.json() as Promise<T>;
}

type Chain = {
  provider: import("@meshsdk/core").BlockfrostProvider;
  builder: import("@meshsdk/core").TxBuilder;
  live: typeof import("../../off-chain/src/liveState.js");
};

let chainPromise: Promise<Chain> | null = null;
export function chain(): Promise<Chain> {
  chainPromise ??= (async () => {
    if (!url) throw new Error("Falta VITE_BLOCKFROST_URL en frontend/.env");
    const [{ TxBuilder }, protocol, live] = await Promise.all([
      import("@meshsdk/core"),
      import("../../off-chain/src/protocol.js"),
      import("../../off-chain/src/liveState.js"),
    ]);
    const provider = protocol.openBlockfrost(url, projectId || undefined);
    const builder = new TxBuilder({ network: "preprod", provider, submitter: provider });
    return { provider, builder, live };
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

/** Latest transactions that touch the netting credential, the obligation script or a mandate. */
export async function history(record: PreprodFile, limit = 14): Promise<HistoryItem[]> {
  const unit = record.deployment.mockPolicy + record.deployment.mockTokenName;
  const [withdrawals, obligationTxs, ...mandateTxs] = await Promise.all([
    rest<{ tx_hash: string }[]>(`/accounts/${NETTING_STAKE}/withdrawals?order=desc&count=20`),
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
