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

import { createHash, timingSafeEqual } from "node:crypto";

import { TxBuilder, resolvePaymentKeyHash, type BlockfrostProvider } from "@meshsdk/core";

import { planSettlement, settleBatch, type Party, type RegisteredObligation } from "../chain.js";
import { readObligationDatum } from "../plutusData.js";

import { DEMO_NAMES } from "../demoNames.js";
import { demoWallet, executeSelectionParallel, type ExecEvent, type StepResult } from "../executor.js";
import { readLiveState, selectOnLive, type PreprodRecord } from "../liveState.js";
import { openBlockfrost, outputAddress, setSubmitHook, utxoRef } from "../protocol.js";
import { checkRing, registerKeyObligation, rerunRing, rerunRingParallel, type RerunEvent } from "../rerun.js";
import { makeLabeler } from "../labels.js";
import type { TxEvent } from "../parallel.js";
import type { Selection, SplitLeg, TopologyStep } from "../topologies.js";
import { allow, envFlag, envNumber } from "./guards.js";
import { classifyMove, PERIODS, TEMPLATES, templateChange, type AmendChange, type Rejection, type TemplateId, type TemplateParams } from "../attention.js";
import { amendMandate, planAmendment } from "../amend.js";
import { mockUnit } from "../liveState.js";
import { adaptAfterFailure, admitRound, type Admission } from "../rounds.js";
import { output } from "@meshsdk/core";
import { confirmed, notifySubmitted, submitParts } from "../protocol.js";
import { buildHybridRegister, buildHybridSettle, completeHybrid, HybridError, playerAddress, ticketSecret, type HybridChain, type Player } from "./hybrid.js";

export type Move = { source: string; total: number; split: SplitLeg[] };

export type Leg = { debtor: string; creditor: string; amount: number };

export type ActRequest =
  | { action: "agent"; instruction?: string; lang?: "en" | "es" }
  | { action: "capital"; moves: Move[]; lang?: "en" | "es" }
  | { action: "rerun"; legs: Leg[]; settle?: boolean; /** Tx hashes of legs already registered in an earlier attempt (null: register it). */ registered?: (string | null)[] }
  /** One obligation of a ring, registered on its own so a failed step can be retried alone. */
  | { action: "register"; leg: Leg }
  /** Settle a ring whose obligations are already registered (their tx hashes, in the order of legs). */
  | { action: "settle"; legs: Leg[]; registered: string[] }
  /** The owner rewrites one mandate (Owner redeemer): an explicit change, or a template with parameters. */
  | { action: "amend"; mandate: string; change?: AmendChange; template?: TemplateId; params?: Partial<TemplateParams> }
  /** Hybrid CIP-30 mode (post-submission): build an unsigned tx for the company the visitor plays with a browser wallet. */
  | { action: "hybrid-build"; op: "register"; player: Player; leg: Leg }
  | { action: "hybrid-build"; op: "settle"; player: Player; legs: Leg[]; registered: string[] }
  /** Hybrid CIP-30 mode: the wallet's witness for a body this server built (ticket), merged with the demo witnesses and submitted. */
  | { action: "hybrid-submit"; tx: string; witness?: string; ticket: string }
  /** Hybrid CIP-30 mode: the demo wallet of the played company hands the visitor's wallet some mock token. */
  | { action: "hybrid-fund"; player: Player; amount: number };

/** What the server knows right now. The in-flight lock is per instance; the mempool and the recent txs are read from the chain. */
export type Pending = {
  at: number;
  inFlight: { action: string; step: string; startedAt: number; txHashes: string[]; spends?: { ref: string; owner: string; kind: string }[] } | null;
  mempool: string[];
  /** What each mempool tx spends, from the node's mempool view. */
  mempoolSpends?: Record<string, { ref: string; owner: string; kind: string }[]>;
  recent: { hash: string; ageSeconds: number }[];
};

export type ActEvent =
  | { type: "accepted"; action: string }
  | { type: "plan"; narrative: string[]; steps: { kind: string; onChain: boolean; blocked?: string; reason: string }[] }
  | { type: "submitted"; txHash: string }
  | ({ type: "step" } & ExecEvent)
  | ({ type: "rerun" } & RerunEvent)
  | TxEvent
  | { type: "rejected"; mandate: string; rejections: Rejection[] }
  /** Admission gate and adaptive planner: who joins the round, who is left out and why. */
  | { type: "round"; phase: "admission" | "adaptive"; admissions?: Admission[]; excluded: string[]; legs: Leg[]; note?: string }
  | { type: "amend"; mandate: string; status: "building" | "confirmed" | "refused"; txHash?: string; problems?: string[]; diff?: { field: string; from: string; to: string }[] }
  /** Hybrid CIP-30 mode: the body the browser wallet signs next. */
  | { type: "unsigned"; op: "register" | "settle"; tx: string; txHash: string; fee: string; ticket: string; playerSigns: boolean }
  | { type: "done"; txHashes: string[]; steps?: { kind: string; txHashes: string[]; error?: string }[]; error?: string };

/** A UTxO that an in-flight tx spends. `overlaps`: the request also spends from the same owner (same wallet or mandate). */
export type Contention = { ref: string; owner: string; kind: string; overlaps: boolean; txHash?: string };

export type BusyBody = { error: "busy"; message: string; retryAfterSeconds: number; reason: "in_flight" | "mempool"; pending: Pending; contention?: Contention[] };

/** Owners ("wallet:andes", "mandate:sur") whose UTxOs a request spends. null: unknown until the agent plans. */
export function wantedOwners(request: ActRequest): Set<string> | null {
  switch (request.action) {
    case "capital":
      return new Set(request.moves.flatMap((move) => ["wallet:" + move.source, "mandate:" + move.source]));
    case "rerun":
    case "settle":
      return new Set(request.legs.map((leg) => "wallet:" + leg.debtor));
    case "register":
      return new Set(["wallet:" + request.leg.debtor]);
    case "amend":
      return new Set(["wallet:" + request.mandate, "mandate:" + request.mandate]);
    case "hybrid-fund":
      return new Set(["wallet:" + request.player.company]);
    case "hybrid-build":
      return new Set((request.op === "register" ? [request.leg] : request.legs).map((leg) => "wallet:" + leg.debtor));
    default:
      return null;
  }
}

export type ApiEnv = {
  SIGNING_ENABLED?: string;
  DAILY_TX_CAP?: string;
  ACT_PER_IP_PER_10MIN?: string;
  MAX_MOCK_PER_ACTION?: string;
  BLOCKFROST_URL?: string;
  BLOCKFROST_PROJECT_ID?: string;
  LOCK_TTL_SECONDS?: string;
  /** Access code required on every signing request (header x-demo-code). Unset: signing is refused. */
  DEMO_ACCESS_CODE?: string;
  /** Signs the hybrid-mode tickets. Unset: derived from DEMO_ACCESS_CODE. */
  HYBRID_TICKET_SECRET?: string;
  /** Daily tx cap that applies to requests with the access code (default 300). */
  DAILY_TX_CAP_WITH_CODE?: string;
};

/** Constant-time compare of the given code with the configured one (both hashed first, so lengths do not leak). */
export function accessCodeMatches(given: string | undefined, expected: string | undefined): boolean {
  const want = (expected ?? "").trim();
  const got = (given ?? "").trim();
  if (!want || !got) return false;
  const h = (text: string) => createHash("sha256").update(text, "utf8").digest();
  return timingSafeEqual(h(got), h(want));
}

export type Precheck =
  | { ok: false; status: number; body: { error: string; message: string; retryAfterSeconds?: number } | BusyBody }
  | { ok: true; run: (emit: (event: ActEvent) => void) => Promise<void> };

const IDS = new Set(DEMO_NAMES.map((item) => item.id));
/** A ledger rejection names the UTxO two txs both wanted to spend; keep that, say it plainly. */
export function contention(message: string): string {
  if (!BUSY.test(message)) return message;
  const ref = /([0-9a-f]{64})(?:#|"?,?\s*"?(?:index|outputIndex)"?\s*:?\s*)(\d+)/i.exec(message);
  const short = ref ? ref[1]!.slice(0, 8) + "…#" + ref[2] : null;
  return short ? "busy: both txs wanted to spend UTxO " + short + " and the ledger took the other first. Retry." : "busy: another transaction spent the same UTxO first. Retry.";
}
const BUSY = /the ledger refused the transaction|BadInputsUTxO|UnknownInput|Unknown transaction input|already been spent|ValueNotConservedUTxO|OutsideValidityInterval/i;

/** One JSON line per event, so "vercel logs" can explain a busy answer afterwards. */
const log = (event: string, data: Record<string, unknown> = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...data }));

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
    let registered: (string | null)[] | undefined;
    if (body.registered !== undefined) {
      if (!Array.isArray(body.registered) || body.registered.length !== legs.length) throw new ApiError(400, "bad_request", "registered: one entry per leg (a tx hash or null)");
      registered = body.registered.map((hash) => {
        if (hash === null || hash === "") return null;
        const text = String(hash).toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(text)) throw new ApiError(400, "bad_request", "registered: tx hashes of 64 hex characters");
        return text;
      });
    }
    return { action: "rerun", legs, settle: body.settle !== false, registered };
  }
  const leg = (raw: Record<string, unknown>): Leg => ({
    debtor: id(raw.debtor, "debtor"),
    creditor: id(raw.creditor, "creditor"),
    amount: int(raw.amount, 1, maxMock, "amount"),
  });
  if (body.action === "register") {
    if (!body.leg || typeof body.leg !== "object") throw new ApiError(400, "bad_request", "leg required");
    return { action: "register", leg: leg(body.leg as Record<string, unknown>) };
  }
  if (body.action === "settle") {
    if (!Array.isArray(body.legs) || body.legs.length < 2 || body.legs.length > 5) throw new ApiError(400, "bad_request", "legs: 2 to 5 items");
    if (!Array.isArray(body.registered) || body.registered.length !== body.legs.length) throw new ApiError(400, "bad_request", "registered: one tx hash per leg");
    const registered = body.registered.map((hash) => {
      const text = String(hash ?? "").toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(text)) throw new ApiError(400, "bad_request", "registered: tx hashes of 64 hex characters");
      return text;
    });
    return { action: "settle", legs: body.legs.map((item: Record<string, unknown>) => leg(item)), registered };
  }
  if (body.action === "amend") return { action: "amend", ...parseAmend(body) };
  if (body.action === "hybrid-build" || body.action === "hybrid-fund") {
    const raw = (body.player ?? {}) as Record<string, unknown>;
    let address: string;
    try {
      address = playerAddress(raw.address);
    } catch (error) {
      throw new ApiError(400, "bad_request", "player.address: " + (error instanceof Error ? error.message : String(error)));
    }
    const player: Player = { company: id(raw.company, "player.company"), address };
    if (body.action === "hybrid-fund") return { action: "hybrid-fund", player, amount: int(body.amount, 1, maxMock, "amount") };
    if (body.op === "register") {
      if (!body.leg || typeof body.leg !== "object") throw new ApiError(400, "bad_request", "leg required");
      const one = leg(body.leg as Record<string, unknown>);
      if (one.debtor === one.creditor) throw new ApiError(400, "bad_request", "debtor and creditor must differ");
      if (one.debtor !== player.company && one.creditor !== player.company) throw new ApiError(400, "bad_request", "the obligation must include the company you play");
      return { action: "hybrid-build", op: "register", player, leg: one };
    }
    if (body.op === "settle") {
      if (!Array.isArray(body.legs) || body.legs.length < 1 || body.legs.length > 5) throw new ApiError(400, "bad_request", "legs: 1 to 5 items");
      if (!Array.isArray(body.registered) || body.registered.length !== body.legs.length) throw new ApiError(400, "bad_request", "registered: one tx hash per leg");
      const registered = body.registered.map((hash) => {
        const text = String(hash ?? "").toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(text)) throw new ApiError(400, "bad_request", "registered: tx hashes of 64 hex characters");
        return text;
      });
      return { action: "hybrid-build", op: "settle", player, legs: body.legs.map((item: Record<string, unknown>) => leg(item)), registered };
    }
    throw new ApiError(400, "bad_request", "op must be register or settle");
  }
  if (body.action === "hybrid-submit") {
    const hex = (value: unknown, what: string, max: number) => {
      const text = String(value ?? "").trim().toLowerCase();
      if (!/^[0-9a-f]+$/.test(text) || text.length % 2 || text.length > max) throw new ApiError(400, "bad_request", what + ": CBOR hex");
      return text;
    };
    const ticket = String(body.ticket ?? "");
    if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(ticket) || ticket.length > 4096) throw new ApiError(400, "bad_request", "ticket required");
    return {
      action: "hybrid-submit",
      tx: hex(body.tx, "tx", 32_768),
      witness: body.witness === undefined || body.witness === null || body.witness === "" ? undefined : hex(body.witness, "witness", 32_768),
      ticket,
    };
  }
  throw new ApiError(400, "bad_request", "action must be agent, capital, rerun, register, settle, amend, hybrid-build, hybrid-submit or hybrid-fund");
}

const MANDATE_IDS = new Set(["andes", "sur", "pampeana"]);
const HASH = /^[0-9a-f]{56}$/;

/** Validates an amendment body. The datum-level policy (bounds, allowlist) is checked again against the live datum. */
function parseAmend(body: Record<string, unknown>): { mandate: string; change?: AmendChange; template?: TemplateId; params?: Partial<TemplateParams> } {
  const mandate = String(body.mandate ?? "").toLowerCase();
  if (!MANDATE_IDS.has(mandate)) throw new ApiError(400, "bad_request", "mandate: andes, sur or pampeana");
  const num = (value: unknown, what: string, min: number, max: number) => (value === undefined ? undefined : int(value, min, max, what));
  if (body.template !== undefined) {
    const template = String(body.template) as TemplateId;
    if (!TEMPLATES.some((item) => item.id === template)) throw new ApiError(400, "bad_request", "unknown template");
    const raw = (body.params ?? {}) as Record<string, unknown>;
    const periodLength = num(raw.periodLength, "periodLength", 0, 30 * 86_400_000);
    if (periodLength !== undefined && !PERIODS.includes(periodLength as (typeof PERIODS)[number])) throw new ApiError(400, "bad_request", "periodLength must be one of " + PERIODS.join(", "));
    const destinations = raw.destinations === undefined ? undefined : Array.isArray(raw.destinations) ? raw.destinations.map((item) => String(item).toLowerCase()) : null;
    if (destinations === null || destinations?.some((item) => item !== "*" && !MANDATE_IDS.has(item))) throw new ApiError(400, "bad_request", "destinations: demo mandate ids only");
    return {
      mandate,
      template,
      params: {
        perTx: num(raw.perTx, "perTx", 1, 1_000_000),
        perPeriod: num(raw.perPeriod, "perPeriod", 1, 1_000_000),
        periodLength,
        destinations,
        expiryDays: num(raw.expiryDays, "expiryDays", 1, 400),
      },
    };
  }
  const raw = (body.change ?? {}) as Record<string, unknown>;
  const hashes = (value: unknown, what: string) => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > 4) throw new ApiError(400, "bad_request", what + ": up to 4 script hashes");
    return value.map((item) => {
      const text = String(item).toLowerCase();
      if (!HASH.test(text)) throw new ApiError(400, "bad_request", what + ": script hashes only (56 hex); key addresses are never allowlisted");
      return text;
    });
  };
  const periodLength = num(raw.periodLength, "periodLength", 0, 30 * 86_400_000);
  if (periodLength !== undefined && !PERIODS.includes(periodLength as (typeof PERIODS)[number])) throw new ApiError(400, "bad_request", "periodLength must be one of " + PERIODS.join(", "));
  const bool = (value: unknown) => (value === undefined ? undefined : value === true);
  const change: AmendChange = {
    maxPerTx: num(raw.maxPerTx, "maxPerTx", 1, 1_000_000),
    maxPerPeriod: num(raw.maxPerPeriod, "maxPerPeriod", 1, 1_000_000),
    periodLength,
    addScripts: hashes(raw.addScripts, "addScripts"),
    removeScripts: hashes(raw.removeScripts, "removeScripts"),
    expiry: raw.expiry === undefined ? undefined : int(raw.expiry, Date.now(), Date.now() + 400 * 86_400_000, "expiry"),
    revoked: bool(raw.revoked),
    canSettleNetting: bool(raw.canSettleNetting),
    resetPeriod: bool(raw.resetPeriod),
  };
  for (const key of Object.keys(change) as (keyof AmendChange)[]) if (change[key] === undefined) delete change[key];
  if (Object.keys(change).length === 0) throw new ApiError(400, "bad_request", "change: nothing to amend");
  return { mandate, change };
}

const plain = <T>(value: T): T =>
  JSON.parse(JSON.stringify(value, (_, item) => (typeof item === "bigint" ? item.toString() : item))) as T;

export function makeAgentApi(input: { record: PreprodRecord; env: ApiEnv; fetchImpl?: typeof fetch }) {
  const env = input.env;
  const record = input.record;
  const upstream = (env.BLOCKFROST_URL ?? "").trim().replace(/\/$/, "");
  const projectId = (env.BLOCKFROST_PROJECT_ID ?? "").trim() || undefined;
  const doFetch = input.fetchImpl ?? fetch;
  // Signing needs the access code, so the cap that applies is the with-code one.
  const dailyCap = envNumber(env.DAILY_TX_CAP_WITH_CODE, 300);
  // A ring is four requests (three registrations and the settlement).
  const perIp = envNumber(env.ACT_PER_IP_PER_10MIN, 24);
  const maxMock = envNumber(env.MAX_MOCK_PER_ACTION, 500);
  let provider: BlockfrostProvider | null = null;
  let builder: TxBuilder | null = null;
  /** The lock of this instance. It always carries a start time, so a lock that outlives the function limit is stale and ignored. */
  type Lock = { action: string; step: string; startedAt: number; txHashes: string[]; spends: { ref: string; owner: string; kind: string }[] };
  const labeler = makeLabeler(record);
  const LOCK_TTL_MS = envNumber(env.LOCK_TTL_SECONDS, 330) * 1000;
  let lock: Lock | null = null;
  const held = (now = Date.now()) => {
    if (lock && now - lock.startedAt > LOCK_TTL_MS) lock = null;
    return lock;
  };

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

  /** Hashes in the mempool that touch a demo address. Unsupported endpoints count as empty. */
  async function mempoolHashes(): Promise<string[]> {
    const addresses = [...record.wallets.map((item) => item.address), ...record.mandates.map((item) => item.address)];
    const hits = await Promise.all(
      addresses.map((address) =>
        rest<{ tx_hash: string }[]>("/mempool/addresses/" + address).catch(() => ({ status: 0, body: null as { tx_hash: string }[] | null })),
      ),
    );
    return [...new Set(hits.flatMap((hit) => (Array.isArray(hit.body) ? hit.body.map((row) => row.tx_hash) : [])))];
  }

  async function recentTxs(now = Date.now()): Promise<{ hash: string; ageSeconds: number }[]> {
    const lists = await Promise.all(
      record.wallets.map((item) =>
        rest<{ tx_hash: string; block_time: number }[]>("/addresses/" + item.address + "/transactions?order=desc&count=4").catch(() => ({ status: 0, body: null })),
      ),
    );
    const seen = new Map<string, number>();
    for (const list of lists) for (const row of list.body ?? []) seen.set(row.tx_hash, row.block_time);
    return [...seen.entries()]
      .map(([hash, time]) => ({ hash, ageSeconds: Math.max(0, Math.round(now / 1000 - time)) }))
      .filter((row) => row.ageSeconds <= 300)
      .sort((a, b) => a.ageSeconds - b.ageSeconds)
      .slice(0, 8);
  }

  let cached: { at: number; value: Pending } | null = null;
  /** For GET /api/agent/status: cached for 6 s so many visitors share one read. */
  async function status(now = Date.now()): Promise<Pending> {
    if (cached && now - cached.at < 6_000) return { ...cached.value, inFlight: held(now) };
    if (!upstream) return { at: now, inFlight: held(now), mempool: [], recent: [] };
    const [mempool, recent] = await Promise.all([mempoolHashes(), recentTxs(now)]);
    const mempoolSpends: Record<string, { ref: string; owner: string; kind: string }[]> = {};
    await Promise.all(
      mempool.slice(0, 6).map(async (hash) => {
        const tx = await rest<{ inputs: { address: string; tx_hash: string; output_index: number; reference?: boolean; collateral?: boolean }[] }>("/mempool/" + hash).catch(() => null);
        const inputs = tx?.body?.inputs?.filter((item) => !item.reference && !item.collateral);
        if (inputs) mempoolSpends[hash] = inputs.map((item) => ({ ref: item.tx_hash + "#" + item.output_index, owner: labeler(item.address).label, kind: labeler(item.address).kind }));
      }),
    );
    const value: Pending = { at: now, inFlight: null, mempool, mempoolSpends, recent };
    cached = { at: now, value };
    return { ...value, inFlight: held(now) };
  }

  const expected = (request: ActRequest) =>
    request.action === "rerun"
      ? request.legs.length + (request.settle === false ? 0 : 1)
      : request.action === "capital"
        ? request.moves.length
        : request.action === "register" || request.action === "settle" || request.action === "amend" || request.action.startsWith("hybrid-")
          ? 1
          : 3;

  async function precheck(raw: unknown, ip: string, accessCode?: string): Promise<Precheck> {
    const fail = (status: number, error: string, message: string, retryAfterSeconds?: number): Precheck => ({
      ok: false,
      status,
      body: { error, message, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) },
    });
    try {
      if (!envFlag(env.SIGNING_ENABLED)) return fail(503, "signing_disabled", "Signing is switched off on this deployment (SIGNING_ENABLED).");
      if (!accessCodeMatches(accessCode, env.DEMO_ACCESS_CODE)) {
        log("access_code", { result: accessCode ? "wrong" : "missing" });
        return fail(401, "ACCESS_CODE_REQUIRED", "Access code required to run on-chain. Enter the demo access code.");
      }
      const request = parseRequest(raw, maxMock);
      if (!allow("act:" + ip, perIp, 10 * 60_000)) return fail(429, "rate_limited", "Too many actions from this address. Try again in a few minutes.", 120);
      const now = Date.now();
      const wanted = wantedOwners(request);
      const busy = async (reason: "in_flight" | "mempool", message: string, retry: number): Promise<Precheck> => {
        const pending = await status(now).catch(() => ({ at: now, inFlight: held(now), mempool: [], recent: [] }) as Pending);
        // What the tx in flight is spending, and whether this request spends from the same owners.
        const spends = [
          ...(pending.inFlight?.spends ?? []).map((item) => ({ ...item, txHash: undefined as string | undefined })),
          ...Object.entries(pending.mempoolSpends ?? {}).flatMap(([hash, list]) => list.map((item) => ({ ...item, txHash: hash }))),
        ];
        const contention: Contention[] = spends.slice(0, 8).map((item) => ({ ...item, overlaps: Boolean(wanted?.has(item.kind + ":" + item.owner)) }));
        return { ok: false, status: 409, body: { error: "busy", message, retryAfterSeconds: retry, reason, pending, contention } };
      };
      const current = held(now);
      if (current) {
        log("busy", { reason: "in_flight", holder: current.action, step: current.step, heldSeconds: Math.round((now - current.startedAt) / 1000) });
        return busy("in_flight", "Another action is being signed (" + current.action + ", " + current.step + "). Retry in a few seconds.", 10);
      }
      chain();
      const mine: Lock = { action: request.action, step: "checking", startedAt: now, txHashes: [], spends: [] };
      lock = mine;
      // Whatever happens next, this lock is released: by run()'s finally, by the
      // early returns below, or by the TTL if the function is cut off.
      const release = () => {
        if (lock === mine) {
          lock = null;
          log("release", { action: mine.action, heldSeconds: Math.round((Date.now() - mine.startedAt) / 1000), txHashes: mine.txHashes });
        }
      };
      try {
        const [count, mempool] = await Promise.all([txsToday(), mempoolHashes()]);
        if (count + expected(request) > dailyCap) {
          release();
          return fail(429, "daily_cap", "The demo reached its daily cap of " + dailyCap + " preprod transactions. It resets at 00:00 UTC.", 3600);
        }
        if (mempool.length > 0) {
          log("busy", { reason: "mempool", hashes: mempool });
          release();
          return busy("mempool", "A demo transaction is still in the mempool (" + mempool.length + "). Retry in a few seconds.", 10);
        }
      } catch (error) {
        release();
        throw error;
      }
      mine.step = "building";
      log("lock", { action: request.action });
      return {
        ok: true,
        run: (emit) =>
          run(request, (event) => {
            if (event.type === "step") mine.step = event.status + " " + (event.index + 1);
            if (event.type === "rerun") mine.step = event.kind + " " + event.status;
            if (event.type === "tx") {
              mine.step = event.id + " " + event.status;
              // What the in-flight txs spend, read from the built bodies: it explains a busy answer.
              if (event.view) for (const item of event.view.inputs) if (!mine.spends.some((spend) => spend.ref === item.ref)) mine.spends.push({ ref: item.ref, owner: item.owner, kind: item.kind });
            }
            const hash = (event as { txHash?: string; hash?: string }).txHash ?? (event as { hash?: string }).hash;
            if (hash && !mine.txHashes.includes(hash)) mine.txHashes.push(hash);
            emit(event);
          }).finally(() => {
            setSubmitHook(null);
            release();
          }),
      };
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
    const error = failed?.error ? contention(failed.error) : failed?.error;
    return {
      type: "done" as const,
      txHashes: results.flatMap((item) => item.txHashes),
      steps: results.map((item) => ({ kind: item.step.kind, txHashes: item.txHashes, error: item.error })),
      error,
    };
  };

  /** Settles obligations that are already registered (one or more legs with a single net debtor). */
  async function settleRegistered(legs: Leg[], registeredHashes: string[], emit: (event: ActEvent) => void): Promise<string> {
    const { provider, builder } = chain();
    const parties: Party[] = [];
    for (const party of new Set(legs.flatMap((leg) => [leg.debtor, leg.creditor]))) {
      const wallet = await demoWallet(provider, party);
      parties.push({ id: party, wallet, address: await wallet.getChangeAddress() });
    }
    const party = (name: string) => parties.find((item) => item.id === name)!;
    const settingsUtxos = await provider.fetchUTxOs(record.settingsTx);
    const settings = settingsUtxos.find((utxo) => outputAddress(utxo) === record.deployment.settingsAddress);
    if (!settings) throw new Error("The Settings UTxO is not on chain");
    const open = await provider.fetchAddressUTxOs(record.deployment.obligationAddress);
    const registered: RegisteredObligation[] = [];
    for (const [index, leg] of legs.entries()) {
      const hash = registeredHashes[index]!;
      const utxo = open.find((item) => utxoRef(item).txHash === hash);
      if (!utxo) throw new Error("The obligation of leg " + (index + 1) + " (" + hash.slice(0, 8) + "…) is not open on chain yet");
      const raw = (utxo.output as { plutusData?: string }).plutusData;
      if (!raw) throw new Error("The obligation of leg " + (index + 1) + " has no inline datum");
      const datum = readObligationDatum(raw);
      registered.push({ txHash: hash, utxo, debtor: leg.debtor, creditor: leg.creditor, amount: datum.amount, due: datum.due });
    }
    const plan = planSettlement(registered, record.deployment.feeCapBps);
    emit({ type: "rerun", kind: "settle", status: "building", debtor: plan.debtorId } as ActEvent);
    const hash = await settleBatch({ builder, provider, payer: party(plan.debtorId).wallet, deployment: record.deployment, settings, obligations: registered, parties });
    emit({ type: "rerun", kind: "settle", status: "confirmed", txHash: hash, debtor: plan.debtorId } as ActEvent);
    return hash;
  }

  /** Waits until the obligation outputs are visible to the indexer. */
  async function untilOpen(hashes: string[]): Promise<void> {
    const { provider } = chain();
    for (let i = 0; i < 20; i++) {
      const open = await provider.fetchAddressUTxOs(record.deployment.obligationAddress);
      if (hashes.every((hash) => open.some((item) => utxoRef(item).txHash === hash))) return;
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }

  type HybridRequest = Extract<ActRequest, { action: "hybrid-build" | "hybrid-submit" | "hybrid-fund" }>;

  /** Hybrid CIP-30 mode. Errors become a done event with the message, like the other actions. */
  async function runHybrid(request: HybridRequest, emit: (event: ActEvent) => void): Promise<void> {
    const { provider, builder } = chain();
    const secret = ticketSecret(env);
    if (!secret) throw new ApiError(503, "signing_disabled", "Hybrid mode needs HYBRID_TICKET_SECRET or DEMO_ACCESS_CODE on the server");
    const demo = (company: string) => demoWallet(provider, company);
    try {
      if (request.action === "hybrid-fund") {
        const wallet = await demo(request.player.company);
        const unit = mockUnit(record.deployment);
        const hash = await submitParts(
          builder,
          provider,
          [output({ address: request.player.address, value: { lovelace: 2_000_000n, [unit]: BigInt(request.amount) } })],
          wallet,
          [wallet],
        );
        emit({ type: "done", txHashes: [hash] });
        return;
      }
      if (request.action === "hybrid-build") {
        const settingsUtxos = await provider.fetchUTxOs(record.settingsTx);
        const settings = settingsUtxos.find((utxo) => outputAddress(utxo) === record.deployment.settingsAddress);
        if (!settings) throw new Error("The Settings UTxO is not on chain");
        const ctx: HybridChain = { builder, provider, deployment: record.deployment, settings, demo };
        const unsigned =
          request.op === "register"
            ? await buildHybridRegister({ chain: ctx, player: request.player, leg: request.leg, secret })
            : await buildHybridSettle({ chain: ctx, player: request.player, legs: request.legs, registered: request.registered, secret });
        emit({ type: "unsigned", op: request.op, tx: unsigned.tx, txHash: unsigned.txHash, fee: unsigned.fee, ticket: unsigned.ticket, playerSigns: unsigned.playerSigns });
        emit({ type: "done", txHashes: [] });
        return;
      }
      const done = await completeHybrid({ builder, demo, tx: request.tx, witness: request.witness, ticket: request.ticket, secret });
      notifySubmitted(done.txHash);
      emit({ type: "submitted", txHash: done.txHash });
      await confirmed(provider, done.txHash);
      emit({ type: "done", txHashes: [done.txHash] });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log("hybrid_error", { action: request.action, code: error instanceof HybridError ? error.code : undefined, message: message.slice(0, 300) });
      emit({ type: "done", txHashes: [], error: contention(message) });
    }
  }

  async function run(request: ActRequest, emit: (event: ActEvent) => void): Promise<void> {
    const { provider, builder } = chain();
    emit({ type: "accepted", action: request.action });
    setSubmitHook((txHash) => emit({ type: "submitted", txHash }));
    try {
      if (request.action === "hybrid-build" || request.action === "hybrid-submit" || request.action === "hybrid-fund") {
        await runHybrid(request, emit);
        return;
      }
      if (request.action === "register" || request.action === "settle") {
        const legs = request.action === "register" ? [request.leg] : request.legs;
        const parties: Party[] = [];
        for (const party of new Set(legs.flatMap((leg) => [leg.debtor, leg.creditor]))) {
          const wallet = await demoWallet(provider, party);
          parties.push({ id: party, wallet, address: await wallet.getChangeAddress() });
        }
        const party = (name: string) => parties.find((item) => item.id === name)!;
        const settingsUtxos = await provider.fetchUTxOs(record.settingsTx);
        const settings = settingsUtxos.find((utxo) => outputAddress(utxo) === record.deployment.settingsAddress);
        if (!settings) throw new Error("The Settings UTxO is not on chain");
        if (request.action === "register") {
          const leg = request.leg;
          const ring = { debtor: leg.debtor, creditor: leg.creditor, amount: BigInt(leg.amount) };
          emit({ type: "rerun", kind: "register", leg: plain(ring), status: "building" } as ActEvent);
          const item = await registerKeyObligation({
            builder,
            provider,
            deployment: record.deployment,
            settings,
            debtor: party(leg.debtor),
            creditor: party(leg.creditor),
            amount: ring.amount,
            due: BigInt(Date.now() + 10 * 24 * 60 * 60 * 1000),
          });
          emit({ type: "rerun", kind: "register", leg: plain(ring), status: "confirmed", txHash: item.txHash } as ActEvent);
          emit({ type: "done", txHashes: [item.txHash] });
          return;
        }
        const open = await provider.fetchAddressUTxOs(record.deployment.obligationAddress);
        const registered: RegisteredObligation[] = [];
        for (const [index, leg] of request.legs.entries()) {
          const hash = request.registered[index]!;
          const utxo = open.find((item) => utxoRef(item).txHash === hash);
          if (!utxo) throw new Error("The obligation of leg " + (index + 1) + " (" + hash.slice(0, 8) + "…) is not open on chain: already settled, or not confirmed yet");
          const raw = (utxo.output as { plutusData?: string }).plutusData;
          if (!raw) throw new Error("The obligation of leg " + (index + 1) + " has no inline datum");
          const datum = readObligationDatum(raw);
          const debtorKey = resolvePaymentKeyHash(party(leg.debtor).address);
          const creditorKey = resolvePaymentKeyHash(party(leg.creditor).address);
          if (datum.debtor.hash !== debtorKey || datum.creditor.hash !== creditorKey || datum.amount !== BigInt(leg.amount)) {
            throw new Error("The obligation " + hash.slice(0, 8) + "… does not match leg " + (index + 1));
          }
          registered.push({ txHash: hash, utxo, debtor: leg.debtor, creditor: leg.creditor, amount: datum.amount, due: datum.due });
        }
        const plan = planSettlement(registered, record.deployment.feeCapBps);
        emit({ type: "rerun", kind: "settle", status: "building", debtor: plan.debtorId } as ActEvent);
        const settlement = await settleBatch({
          builder,
          provider,
          payer: party(plan.debtorId).wallet,
          deployment: record.deployment,
          settings,
          obligations: registered,
          parties,
        });
        emit({ type: "rerun", kind: "settle", status: "confirmed", txHash: settlement, debtor: plan.debtorId } as ActEvent);
        emit({ type: "done", txHashes: [settlement] });
        return;
      }
      if (request.action === "rerun") {
        // 1+2. Pre-flight and admission gate against the live mandate datums.
        const live = await readLiveState(provider, record);
        const views = live.companies.filter((item) => item.mandate).map((item) => ({ id: item.id, hash: item.mandate!.hash, terms: item.mandate!.terms, hold: item.mandate!.hold }));
        const now = Date.now();
        const gate = admitRound({ legs: request.legs, mandates: views, nettingHash: record.deployment.nettingHash, now, closeAt: now + 10 * 60_000 });
        emit({ type: "round", phase: "admission", admissions: gate.admissions, excluded: gate.excluded, legs: gate.legs });
        if (gate.excluded.length) {
          for (const item of gate.admissions.filter((a) => !a.admitted && a.rejections.length)) emit({ type: "rejected", mandate: item.company, rejections: item.rejections });
          if (!gate.legs.length) {
            emit({ type: "done", txHashes: [], error: "round_on_hold: no company left after the admission gate (" + gate.excluded.join(", ") + ")" });
            return;
          }
          const registeredKept = gate.kept.map((index) => request.registered?.[index] ?? null);
          if (gate.legs.length < 2 || checkRing(gate.legs.map((leg) => ({ ...leg, amount: BigInt(leg.amount) })), record.deployment.feeCapBps)) {
            // The shrunk round is not a ring: register what is missing, then settle it as a batch.
            const hashes: string[] = [];
            const parties: Party[] = [];
            for (const party of new Set(gate.legs.flatMap((leg) => [leg.debtor, leg.creditor]))) {
              const wallet = await demoWallet(provider, party);
              parties.push({ id: party, wallet, address: await wallet.getChangeAddress() });
            }
            const settingsUtxos = await provider.fetchUTxOs(record.settingsTx);
            const settings = settingsUtxos.find((utxo) => outputAddress(utxo) === record.deployment.settingsAddress)!;
            for (const [index, leg] of gate.legs.entries()) {
              if (registeredKept[index]) {
                hashes.push(registeredKept[index]!);
                continue;
              }
              emit({ type: "rerun", kind: "register", leg: plain({ ...leg }), status: "building" } as unknown as ActEvent);
              const item = await registerKeyObligation({
                builder,
                provider,
                deployment: record.deployment,
                settings,
                debtor: parties.find((p) => p.id === leg.debtor)!,
                creditor: parties.find((p) => p.id === leg.creditor)!,
                amount: BigInt(leg.amount),
                due: BigInt(Date.now() + 10 * 24 * 60 * 60 * 1000),
              });
              emit({ type: "rerun", kind: "register", leg: plain({ ...leg }), status: "confirmed", txHash: item.txHash } as unknown as ActEvent);
              hashes.push(item.txHash);
            }
            if (request.settle === false) {
              emit({ type: "done", txHashes: hashes });
              return;
            }
            await untilOpen(hashes);
            const settled = await settleRegistered(gate.legs, hashes, emit);
            emit({ type: "done", txHashes: [...hashes, settled] });
            return;
          }
          request.legs = gate.legs;
          request.registered = registeredKept;
        }
        const parties = [];
        for (const party of new Set(request.legs.flatMap((leg) => [leg.debtor, leg.creditor]))) {
          const wallet = await demoWallet(provider, party);
          parties.push({ id: party, wallet, address: await wallet.getChangeAddress() });
        }
        // Registrations of different debtors go out together; the settlement is chained behind them.
        const out = await rerunRingParallel({
          builder,
          provider,
          deployment: record.deployment,
          settingsTx: record.settingsTx,
          parties,
          legs: request.legs.map((leg) => ({ ...leg, amount: BigInt(leg.amount) })),
          due: BigInt(Date.now() + 10 * 24 * 60 * 60 * 1000),
          settle: request.settle,
          registered: request.registered,
          label: labeler,
          emit: (event) => emit(plain(event)),
        });
        const failed = out.results.find((item) => item.error);
        const hashes = [...out.registrations.filter((hash): hash is string => Boolean(hash)), ...(out.settlement ? [out.settlement] : [])];
        // 3. Adaptive planner: a leg failed and nothing settled. Settle the rest without that company.
        const legs = request.legs;
        const failedLegs = legs.map((_, index) => index).filter((index) => !out.registrations[index]);
        if (failed && !out.settlement && request.settle !== false && failedLegs.length && failedLegs.length < legs.length) {
          const adapt = adaptAfterFailure(legs, out.registrations, failedLegs);
          emit({ type: "round", phase: "adaptive", excluded: adapt.dropped, legs: adapt.legs, note: contention(failed.error!) });
          if (adapt.legs.length) {
            try {
              await untilOpen(adapt.registered);
              const settled = await settleRegistered(adapt.legs, adapt.registered, emit);
              emit({ type: "done", txHashes: [...hashes, settled], error: "round_shrunk: settled without " + adapt.dropped.join(", ") + " (" + contention(failed.error!) + ")" });
              return;
            } catch (error) {
              emit({ type: "done", txHashes: hashes, error: contention(error instanceof Error ? error.message : String(error)) });
              return;
            }
          }
        }
        emit({ type: "done", txHashes: hashes, ...(failed ? { error: contention(failed.error!) } : {}) });
        return;
      }
      if (request.action === "amend") {
        const target = record.mandates.find((item) => item.id === request.mandate)!;
        const policy = { allowedHashes: record.mandates.map((item) => item.hash), nettingHash: record.deployment.nettingHash };
        const utxos = await provider.fetchAddressUTxOs(target.address);
        const { selectRenewInputs } = await import("../renew.js");
        const old = selectRenewInputs(target, utxos).terms;
        const now = Date.now();
        const change = request.template
          ? templateChange(request.template, request.params ?? {}, { self: target.id, mandates: record.mandates, nettingHash: policy.nettingHash, now, currentExpiry: old.expiry })
          : request.change!;
        const { next, problems } = planAmendment(target, old, change, policy, now);
        const { diffTerms } = await import("../attention.js");
        const nameOf = (hash: string) => record.mandates.find((item) => item.hash === hash)?.id ?? (hash === policy.nettingHash ? "netting" : hash.slice(0, 8));
        const diff = diffTerms(old, next, nameOf);
        if (problems.length) {
          emit({ type: "amend", mandate: target.id, status: "refused", problems, diff });
          emit({ type: "done", txHashes: [], error: "amendment refused: " + problems.join("; ") });
          return;
        }
        emit({ type: "amend", mandate: target.id, status: "building", diff });
        const owner = await demoWallet(provider, target.id);
        const ownerHash = resolvePaymentKeyHash(await owner.getChangeAddress());
        const result = await amendMandate({ builder, provider, record: target, unit: mockUnit(record.deployment), change, policy, owner, ownerHash, now });
        emit({ type: "amend", mandate: target.id, status: "confirmed", txHash: result.txHash, diff });
        emit({ type: "done", txHashes: [result.txHash] });
        return;
      }
      const state = await readLiveState(provider, record);
      const liveMandates = state.companies.filter((item) => item.mandate).map((item) => ({ id: item.id, hash: item.mandate!.hash, terms: item.mandate!.terms, hold: item.mandate!.hold }));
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
        // Pre-flight: the same rules as agent_mandate, on the live datum. A refused move is not submitted.
        const refused = request.moves
          .map((move) => ({ move, rejections: classifyMove(liveMandates, record.mandates, move, Date.now(), maxMock) }))
          .filter((item) => item.rejections.length > 0);
        if (refused.length) {
          for (const item of refused) emit({ type: "rejected", mandate: item.move.source, rejections: item.rejections });
          emit({ type: "done", txHashes: [], error: "mandate_rejected: " + refused.flatMap((item) => item.rejections.map((r) => r.code)).join(", ") });
          return;
        }
      }
      if (request.action === "agent") {
        for (const step of selection.steps.filter((item) => item.blocked && item.capital)) {
          for (const move of step.capital!) {
            const rejections = classifyMove(liveMandates, record.mandates, move, Date.now(), maxMock);
            if (rejections.length) emit({ type: "rejected", mandate: move.source, rejections });
          }
        }
      }
      emit({ type: "plan", ...summary(selection) });
      const results = await executeSelectionParallel({
        builder,
        provider,
        record,
        state,
        selection,
        label: labeler,
        onEvent: (event) => emit({ type: "step", ...event }),
        emit: (event) => emit(plain(event)),
      });
      emit(finish(results));
    } catch (error) {
      setSubmitHook(null);
      const message = error instanceof Error ? error.message : String(error);
      log("run_error", { action: request.action, message: message.slice(0, 300) });
      emit({ type: "done", txHashes: [], error: contention(message) });
    }
  }

  return { precheck, status, txsToday, parseRequest: (raw: unknown) => parseRequest(raw, maxMock) };
}
