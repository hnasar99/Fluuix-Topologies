// Client of the demo API. POST /api/agent/act builds, signs and submits on
// preprod on the server, and streams its progress as NDJSON events. The
// browser holds no keys and no Blockfrost key: reads go through /api/bf.
//
// Actions from this browser run one at a time. When the server answers
// "busy" (another action, possibly another visitor's, is in flight or in the
// mempool) the call waits and retries with backoff for up to about 90 s and
// the "Running now" panel says what it is waiting for.

import { DEMO_NAMES } from "../../off-chain/src/demoNames.js";
import type { ActEvent, ActRequest, BusyBody } from "../../off-chain/src/server/agentApi.js";
import { lang, t, type Key } from "./i18n.js";
import { setPending, startJob, update, type Job } from "./running.js";
import { applyEvent, ownerText, refShort } from "./utxoview.js";
import { askCode, ensureCode, forgetCode } from "./access.js";

export type DoneEvent = Extract<ActEvent, { type: "done" }>;

/** Every streamed event also goes here: the attention queue listens (attentionHook.ts). */
let hook: ((event: ActEvent, request: ActRequest) => void) | null = null;
export function setActHook(next: (event: ActEvent, request: ActRequest) => void): void {
  hook = next;
}

const CODES: Record<string, Key> = {
  busy: "api.busy",
  signing_disabled: "api.disabled",
  rate_limited: "api.rate",
  daily_cap: "api.daily",
  ACCESS_CODE_REQUIRED: "api.code",
};

export class ActError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const WAIT_MS = 90_000;
const DELAYS = [3, 4, 5, 6, 8];
const nameOf = (id: string) => DEMO_NAMES.find((item) => item.id === id)?.name.split(" ")[0] ?? id;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function labelOf(request: ActRequest): string {
  switch (request.action) {
    case "agent":
      return t("run.a.agent") + (request.instruction ? ": " + request.instruction.slice(0, 48) : "");
    case "capital":
      return t("run.a.capital");
    case "register":
      return t("run.a.register", { d: nameOf(request.leg.debtor), c: nameOf(request.leg.creditor), n: request.leg.amount });
    case "settle":
      return t("run.a.settle");
    case "amend":
      return (lang() === "es" ? "Enmienda del mandato de " : "Amend the mandate of ") + nameOf(request.mandate);
    default:
      return t("run.a.rerun");
  }
}

function busyNote(body: BusyBody): string {
  // Say which UTxOs the tx in flight is spending, and whether this action spends from the same owner.
  const spends = body.contention ?? [];
  if (spends.length) {
    const same = spends.filter((item) => item.overlaps);
    const shown = (same.length ? same : spends).slice(0, 2);
    const refs = shown.map((item) => refShort(item.ref) + " (" + ownerText(item.kind, item.owner) + ")").join(", ");
    if (same.length) return t("run.why.utxo", { refs, owner: ownerText(same[0]!.kind, same[0]!.owner) });
    return t("run.why.spending", { refs });
  }
  const flight = body.pending?.inFlight;
  if (body.reason === "mempool") return t("run.why.mempool", { n: body.pending?.mempool?.length ?? 1 });
  return t("run.why.inflight", { what: flight ? flight.action + " · " + flight.step : "…" });
}

let tail: Promise<unknown> = Promise.resolve();

/** Sends one action. Calls from this browser are queued, so they never collide with each other. */
export type ActOptions = { label?: string; onWait?: (note: string) => void };

export function act(request: ActRequest, onEvent: (event: ActEvent) => void, options?: ActOptions): Promise<DoneEvent> {
  const job = startJob(options?.label ?? labelOf(request), "queued");
  const run = tail.then(() => attempt(request, onEvent, job, options));
  tail = run.catch(() => undefined);
  return run;
}

async function attempt(request: ActRequest, onEvent: (event: ActEvent) => void, job: Job, options?: ActOptions): Promise<DoneEvent> {
  const began = Date.now();
  let tries = 0;
  let codeTries = 0;
  try {
    // Signing needs the access code: ask once per tab, before the first on-chain action.
    let code = await ensureCode();
    if (!code) throw new ActError("ACCESS_CODE_REQUIRED", lang() === "es" ? "Se requiere código de acceso para ejecutar on-chain." : "Access code required to run on-chain.");
    for (;;) {
      update(job, { status: tries ? "waiting" : "building", startedAt: tries ? job.startedAt : Date.now() });
      let response: Response;
      try {
        response = await fetch("/api/agent/act", { method: "POST", headers: { "content-type": "application/json", "x-demo-code": code ?? "" }, body: JSON.stringify(request) });
      } catch {
        throw new ActError("network", t("api.unreachable", { s: "network" }));
      }
      if (response.status === 409) {
        let body = {} as BusyBody;
        try {
          body = (await response.json()) as BusyBody;
        } catch {
          // Not JSON.
        }
        if (body.pending) setPending(body.pending);
        const left = WAIT_MS - (Date.now() - began);
        if (left <= 0) throw new ActError("busy", t("api.busyGaveUp"));
        update(job, { status: "waiting", note: busyNote(body) });
        options?.onWait?.(busyNote(body));
        const delay = Math.min(DELAYS[Math.min(tries, DELAYS.length - 1)]! * 1000, left);
        tries += 1;
        await sleep(delay);
        continue;
      }
      if (response.status === 401 && codeTries < 2) {
        // Missing or wrong code: forget it and ask again.
        codeTries += 1;
        forgetCode();
        code = await askCode(true);
        if (!code) throw new ActError("ACCESS_CODE_REQUIRED", lang() === "es" ? "Se requiere código de acceso para ejecutar on-chain." : "Access code required to run on-chain.");
        continue;
      }
      if (!response.ok || !response.body) {
        let body: { error?: string; message?: string } = {};
        try {
          body = await response.json();
        } catch {
          // Not JSON: a platform error page.
        }
        const code = body.error ?? String(response.status);
        throw new ActError(code, CODES[code] ? t(CODES[code]!) : body.message ?? t("api.unreachable", { s: response.status }));
      }
      update(job, { status: "building", note: undefined });
      const done = await readStream(response, request, onEvent, job);
      update(job, { status: done.error ? "failed" : "confirmed", note: done.error, txHash: done.txHashes[done.txHashes.length - 1] ?? job.txHash });
      if (done.error?.startsWith("busy")) {
        const both = /UTxO (\S+…#\d+)/.exec(done.error);
        throw new ActError("busy", both ? t("run.why.both", { id: both[1]! }) : t("api.busy"));
      }
      return done;
    }
  } catch (error) {
    update(job, { status: "failed", note: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

async function readStream(response: Response, request: ActRequest, onEvent: (event: ActEvent) => void, job: Job): Promise<DoneEvent> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let done: DoneEvent | null = null;
  let kinds: string[] = [];
  const take = (line: string) => {
    if (!line.trim()) return;
    const event = JSON.parse(line) as ActEvent;
    if (event.type === "done") done = event;
    if (event.type === "plan") kinds = event.steps.map((step) => step.kind);
    if (event.type === "step") {
      const n = event.index + 1;
      const total = kinds.length || 1;
      update(job, {
        step: t("run.step", { n, total }),
        status: event.status === "confirmed" || event.status === "skipped" ? "building" : event.status === "failed" ? "failed" : "building",
        txHash: event.txHash ?? job.txHash,
      });
    }
    if (event.type === "rerun") {
      const what = event.kind === "register" ? t("run.reg") : t("run.settle");
      update(job, { step: what, status: event.status === "confirmed" ? "confirmed" : "building", txHash: event.txHash ?? job.txHash });
    }
    if (event.type === "submitted") update(job, { status: "submitted", txHash: event.txHash });
    if (event.type === "batches" || event.type === "tx" || event.type === "batch") {
      job.plan = applyEvent(job.plan, event);
      const plan = job.plan;
      if (plan) {
        const total = plan.nodes.length;
        const confirmed = plan.nodes.filter((node) => node.status === "confirmed").length;
        const sent = plan.nodes.filter((node) => node.hash).length;
        update(job, {
          step: t("run.progress", { n: confirmed, total }),
          status: sent === total && total > 0 ? "submitted" : "building",
          txHash: event.type === "tx" && event.hash ? event.hash : job.txHash,
        });
      }
    }
    try {
      hook?.(event, request);
    } catch {
      // The queue never breaks a run.
    }
    onEvent(event);
  };
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let cut = buffer.indexOf("\n");
    while (cut >= 0) {
      take(buffer.slice(0, cut));
      buffer = buffer.slice(cut + 1);
      cut = buffer.indexOf("\n");
    }
  }
  take(buffer);
  const result = done as DoneEvent | null;
  if (!result) throw new ActError("stream", t("api.stream"));
  void request;
  return result;
}
