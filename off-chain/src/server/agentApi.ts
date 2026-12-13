// POST /api/agent/act: the demo API that signs. It runs the same deterministic
// selector as the dashboard (or an explicit capital split, or a fresh ring),
// builds the transactions with Mesh, signs them with the mandate owner keys
// (the published demo wallets of demoWallets.ts: preprod only, worth nothing)
// and submits them. Before signing it rechecks the mandate caps and the
// allowlist off chain (planCapital); agent_mandate checks them again on chain.
//
// Guards, in order: a kill switch (SIGNING_ENABLED), a per-IP rate limit, one
// action in flight per instance, a daily transaction cap counted on chain, and
// a mempool check on the demo addresses. Serverless instances do not share
// memory, so the cross-instance lock is the ledger itself: two transactions
// that spend the same mandate or wallet UTxO cannot both land, and the loser's
// error is answered as "busy, retry".

import { TxBuilder, type BlockfrostProvider } from "@meshsdk/core";

import { DEMO_NAMES } from "../demoNames.js";
import { demoWallet, executeSelection, type ExecEvent, type StepResult } from "../executor.js";
import { readLiveState, selectOnLive, type PreprodRecord } from "../liveState.js";
import { openBlockfrost } from "../protocol.js";
import { rerunRing, type RerunEvent } from "../rerun.js";
import type { Selection, SplitLeg, TopologyStep } from "../topologies.js";
import { allow, envFlag, envNumber } from "./guards.js";

export type Move = { source: string; total: number; split: SplitLeg[] };

export type ActRequest =
  | { action: "agent"; instruction?: string; lang?: "en" | "es" }
  | { action: "capital"; moves: Move[]; lang?: "en" | "es" }
  | { action: "rerun"; legs: { debtor: string; creditor: string; amount: number }[]; settle?: boolean };

export type ActEvent =
  | { type: "accepted"; action: string }
  | { type: "plan"; narrative: string[]; steps: { kind: string; onChain: boolean; blocked?: string; reason: string }[] }
  | ({ type: "step" } & ExecEvent)
  | ({ type: "rerun" } & RerunEvent)
  | { type: "done"; txHashes: string[]; steps?: { kind: string; txHashes: string[]; error?: string }[]; error?: string };

export type ApiEnv = {
  SIGNING_ENABLED?: string;
  DAILY_TX_CAP?: string;
  ACT_PER_IP_PER_10MIN?: string;
  MAX_MOCK_PER_ACTION?: string;
  BLOCKFROST_URL?: string;
  BLOCKFROST_PROJECT_ID?: string;
};

export type Precheck =
  | { ok: false; status: number; body: { error: string; message: string; retryAfterSeconds?: number } }
  | { ok: true; run: (emit: (event: ActEvent) => void) => Promise<void> };

const IDS = new Set(DEMO_NAMES.map((item) => item.id));
const BUSY = /BadInputsUTxO|UnknownInput|Unknown transaction input|already been spent|ValueNotConservedUTxO|OutsideValidityInterval/i;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const int = (value: unknown, min: number, max: number, what: string) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new ApiError(400, "bad_request", what + " must be a whole number from " + min + " to " + max);
  return n;
};
const id = (value: unknown, what: string) => {
  const text = String(value ?? "").trim().toLowerCase();
  if (!IDS.has(text)) throw new ApiError(400, "bad_request", what + ": unknown company " + JSON.stringify(value));
  return text;
};

/** Validates the body. Throws ApiError(400) on anything unexpected. */
export function parseRequest(raw: unknown, maxMock: number): ActRequest {
  if (!raw || typeof raw !== "object") throw new ApiError(400, "bad_request", "JSON body required");
  const body = raw as Record<string, unknown>;
  const lang = body.lang === "es" ? "es" : "en";
  if (body.action === "agent") {
    const instruction = body.instruction === undefined ? undefined : String(body.instruction);
    if (instruction && instruction.length > 300) throw new ApiError(400, "bad_request", "instruction is too long (300 characters max)");
    return { action: "agent", instruction, lang };
  }
  if (body.action === "capital") {
    if (!Array.isArray(body.moves) || body.moves.length < 1 || body.moves.length > 3) throw new ApiError(400, "bad_request", "moves: 1 to 3 items");
    const moves = body.moves.map((item: Record<string, unknown>) => {
      if (!Array.isArray(item.split) || item.split.length < 1 || item.split.length > 4) throw new ApiError(400, "bad_request", "split: 1 to 4 legs");
      return {
        source: id(item.source, "source"),
        total: int(item.total, 1, maxMock, "total"),
        split: item.split.map((leg: Record<string, unknown>) => ({ to: id(leg.to, "split.to"), pct: int(leg.pct, 1, 100, "split.pct") })),
      };
    });
    const sum = moves.reduce((acc, item) => acc + item.total, 0);
    if (sum > maxMock) throw new ApiError(400, "over_policy", "The demo API moves at most " + maxMock + " mock per action");
    return { action: "capital", moves, lang };
  }
  if (body.action === "rerun") {
    if (!Array.isArray(body.legs) || body.legs.length < 2 || body.legs.length > 5) throw new ApiError(400, "bad_request", "legs: 2 to 5 items");
    const legs = body.legs.map((leg: Record<string, unknown>) => ({
      debtor: id(leg.debtor, "debtor"),
      creditor: id(leg.creditor, "creditor"),
      amount: int(leg.amount, 1, maxMock, "amount"),
    }));
    return { action: "rerun", legs, settle: body.settle !== false };
  }
  throw new ApiError(400, "bad_request", "action must be agent, capital or rerun");
}

const plain = <T>(value: T): T =>
  JSON.parse(JSON.stringify(value, (_, item) => (typeof item === "bigint" ? item.toString() : item))) as T;

export function makeAgentApi(input: { record: PreprodRecord; env: ApiEnv; fetchImpl?: typeof fetch }) {
  const env = input.env;
  const record = input.record;
  const upstream = (env.BLOCKFROST_URL ?? "").trim().replace(/\/$/, "");
  const projectId = (env.BLOCKFROST_PROJECT_ID ?? "").trim() || undefined;
  const doFetch = input.fetchImpl ?? fetch;
  const dailyCap = envNumber(env.DAILY_TX_CAP, 80);
  const perIp = envNumber(env.ACT_PER_IP_PER_10MIN, 6);
  const maxMock = envNumber(env.MAX_MOCK_PER_ACTION, 500);
  let provider: BlockfrostProvider | null = null;
  let builder: TxBuilder | null = null;
  let inFlight = false;

  const chain = () => {
    if (!upstream) throw new ApiError(503, "not_configured", "BLOCKFROST_URL is not set on the server");
    provider ??= openBlockfrost(upstream, projectId);
    builder ??= new TxBuilder({ network: "preprod", provider, submitter: provider });
    return { provider, builder };
  };

  async function rest<T>(path: string): Promise<{ status: number; body: T | null }> {
    const response = await doFetch(upstream + path, { headers: projectId ? { project_id: projectId } : {} });
    if (!response.ok) return { status: response.status, body: null };
    return { status: response.status, body: (await response.json()) as T };
  }

  /** Transactions since 00:00 UTC that touch the demo wallets: the daily cap is counted on chain. */
  async function txsToday(now = Date.now()): Promise<number> {
    const start = Math.floor(new Date(new Date(now).toISOString().slice(0, 10) + "T00:00:00Z").getTime() / 1000);
    const lists = await Promise.all(
      record.wallets.map((item) =>
        rest<{ tx_hash: string; block_time: number }[]>("/addresses/" + item.address + "/transactions?order=desc&count=100"),
      ),
    );
    const today = new Set<string>();
    for (const list of lists) for (const row of list.body ?? []) if (row.block_time >= start) today.add(row.tx_hash);
    return today.size;
  }

  /** true when the mempool holds a transaction from a demo address. Unsupported endpoints count as empty. */
  async function mempoolBusy(): Promise<boolean> {
    const addresses = [...record.wallets.map((item) => item.address), ...record.mandates.map((item) => item.address)];
    const hits = await Promise.all(
      addresses.map((address) => rest<unknown[]>("/mempool/addresses/" + address).catch(() => ({ status: 0, body: null }))),
    );
    return hits.some((hit) => Array.isArray(hit.body) && hit.body.length > 0);
  }

  const expected = (request: ActRequest) =>
    request.action === "rerun" ? request.legs.length + (request.settle === false ? 0 : 1) : request.action === "capital" ? request.moves.length : 3;

  async function precheck(raw: unknown, ip: string): Promise<Precheck> {
    const fail = (status: number, error: string, message: string, retryAfterSeconds?: number): Precheck => ({
      ok: false,
      status,
      body: { error, message, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) },
    });
    try {
      if (!envFlag(env.SIGNING_ENABLED)) return fail(503, "signing_disabled", "Signing is switched off on this deployment (SIGNING_ENABLED).");
      const request = parseRequest(raw, maxMock);
      if (!allow("act:" + ip, perIp, 10 * 60_000)) return fail(429, "rate_limited", "Too many actions from this address. Try again in a few minutes.", 120);
      if (inFlight) return fail(409, "busy", "Another action is being signed. Retry in a few seconds.", 15);
      chain();
      inFlight = true;
      try {
        const [count, mempool] = await Promise.all([txsToday(), mempoolBusy()]);
        if (count + expected(request) > dailyCap) {
          inFlight = false;
          return fail(429, "daily_cap", "The demo reached its daily cap of " + dailyCap + " preprod transactions. It resets at 00:00 UTC.", 3600);
        }
        if (mempool) {
          inFlight = false;
          return fail(409, "busy", "A demo transaction is still in the mempool. Retry in a few seconds.", 20);
        }
      } catch (error) {
        inFlight = false;
        throw error;
      }
      return { ok: true, run: (emit) => run(request, emit).finally(() => (inFlight = false)) };
    } catch (error) {
      if (error instanceof ApiError) return fail(error.status, error.code, error.message);
      return fail(502, "upstream", error instanceof Error ? error.message : String(error));
    }
  }

  const summary = (selection: Selection) => ({
    narrative: selection.narrative,
    steps: selection.steps.map((step) => ({ kind: step.kind, onChain: step.onChain, blocked: step.blocked, reason: step.reason })),
  });

  const finish = (results: StepResult[]) => {
    const failed = results.find((item) => item.error);
    const error = failed?.error && BUSY.test(failed.error) ? "busy: another transaction spent the same UTxO first. Retry." : failed?.error;
    return {
      type: "done" as const,
      txHashes: results.flatMap((item) => item.txHashes),
      steps: results.map((item) => ({ kind: item.step.kind, txHashes: item.txHashes, error: item.error })),
      error,
    };
  };

  async function run(request: ActRequest, emit: (event: ActEvent) => void): Promise<void> {
    const { provider, builder } = chain();
    emit({ type: "accepted", action: request.action });
    try {
      if (request.action === "rerun") {
        const parties = [];
        for (const party of new Set(request.legs.flatMap((leg) => [leg.debtor, leg.creditor]))) {
          const wallet = await demoWallet(provider, party);
          parties.push({ id: party, wallet, address: await wallet.getChangeAddress() });
        }
        const out = await rerunRing({
          builder,
          provider,
          deployment: record.deployment,
          settingsTx: record.settingsTx,
          parties,
          legs: request.legs.map((leg) => ({ ...leg, amount: BigInt(leg.amount) })),
          due: BigInt(Date.now() + 10 * 24 * 60 * 60 * 1000),
          settle: request.settle,
          onEvent: (event) => emit(plain({ type: "rerun", ...event })),
        });
        emit({ type: "done", txHashes: [...out.registrations, ...(out.settlement ? [out.settlement] : [])] });
        return;
      }
      const state = await readLiveState(provider, record);
      let selection: Selection;
      if (request.action === "agent") {
        selection = selectOnLive(state, record, request.instruction, request.lang ?? "en");
        const moved = selection.steps.flatMap((step) => step.capital ?? []).reduce((sum, move) => sum + move.total, 0);
        if (moved > maxMock) throw new ApiError(400, "over_policy", "The demo API moves at most " + maxMock + " mock per action");
      } else {
        const steps: TopologyStep[] = request.moves.map((move) => ({
          kind: "balancer",
          onChain: true,
          ledger: "mandates",
          reason: move.source + " -> " + move.split.map((leg) => leg.to + " " + leg.pct + "%").join(", "),
          capital: [move],
          transfers: [],
          before: {},
          after: {},
          moved: move.total,
        }));
        selection = { instruction: { kind: "balancer" }, steps, narrative: [] } as unknown as Selection;
      }
      emit({ type: "plan", ...summary(selection) });
      const results = await executeSelection({
        builder,
        provider,
        record,
        state,
        selection,
        onEvent: (event) => emit({ type: "step", ...event }),
      });
      emit(finish(results));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emit({ type: "done", txHashes: [], error: BUSY.test(message) ? "busy: another transaction spent the same UTxO first. Retry." : message });
    }
  }

  return { precheck, txsToday, parseRequest: (raw: unknown) => parseRequest(raw, maxMock) };
}
