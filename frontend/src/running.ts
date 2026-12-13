// "Running now": an always-visible panel under the tabs. It lists this
// browser's in-flight demo actions (type, step, status, tx link, elapsed time)
// and what the server reports: the action it is signing, demo txs in the
// mempool and the demo txs confirmed in the last minutes, whoever started them.
// It explains a "busy" answer instead of letting it surprise.

import { t, type Key } from "./i18n.js";
import { el, esc, short, txLink } from "./ui.js";
import { ownerText, planWithViews, refShort, viewHtml, type PlanState } from "./utxoview.js";

export type JobStatus = "queued" | "building" | "submitted" | "waiting" | "confirmed" | "failed";

export type Job = {
  id: number;
  label: string;
  step: string;
  status: JobStatus;
  txHash?: string;
  note?: string;
  startedAt: number;
  endedAt?: number;
  /** Batches of the action and the state of each tx, from the server's plan events. */
  plan?: PlanState;
};

export type Pending = {
  at: number;
  inFlight: { action: string; step: string; startedAt: number; txHashes: string[]; spends?: { ref: string; owner: string; kind: string }[] } | null;
  mempool: string[];
  mempoolSpends?: Record<string, { ref: string; owner: string; kind: string }[]>;
  recent: { hash: string; ageSeconds: number }[];
};

const jobs: Job[] = [];
let seq = 0;
let pending: Pending | null = null;
let pendingAt = 0;
let timer: number | undefined;
let polling = false;

const STATUS_KEY: Record<JobStatus, Key> = {
  queued: "run.s.queued",
  building: "run.s.building",
  submitted: "run.s.submitted",
  waiting: "run.s.waiting",
  confirmed: "run.s.confirmed",
  failed: "run.s.failed",
};
const STATUS_KIND: Record<JobStatus, "chain" | "sim" | "warn" | "ok" | "muted"> = {
  queued: "muted",
  building: "chain",
  submitted: "chain",
  waiting: "sim",
  confirmed: "ok",
  failed: "warn",
};

export const isActive = (job: Job) => job.status !== "confirmed" && job.status !== "failed";

export function startJob(label: string, status: JobStatus = "queued"): Job {
  const job: Job = { id: ++seq, label, step: "", status, startedAt: Date.now() };
  jobs.unshift(job);
  render();
  void poll();
  return job;
}

export function update(job: Job, patch: Partial<Job>): void {
  Object.assign(job, patch);
  if (!isActive(job) && !job.endedAt) job.endedAt = Date.now();
  render();
}

export function setPending(value: Pending | null): void {
  pending = value;
  pendingAt = Date.now();
  render();
}

export async function poll(): Promise<void> {
  if (polling || typeof document === "undefined") return;
  polling = true;
  try {
    const response = await fetch("/api/agent/act", { cache: "no-store" });
    if (response.ok) setPending((await response.json()) as Pending);
  } catch {
    // The panel still shows this browser's own jobs.
  } finally {
    polling = false;
  }
}

/** "abcd1234…#1 (wallet Andes)" for the UTxOs a tx spends, at most two. */
function spendText(spends: { ref: string; owner: string; kind: string }[]): string {
  return spends.slice(0, 2).map((item) => refShort(item.ref) + " (" + ownerText(item.kind, item.owner) + ")").join(", ") + (spends.length > 2 ? " +" + (spends.length - 2) : "");
}

function seconds(from: number, to = Date.now()): string {
  const s = Math.max(0, Math.round((to - from) / 1000));
  return s >= 60 ? Math.floor(s / 60) + "m " + String(s % 60).padStart(2, "0") + "s" : s + "s";
}

function html(): { markup: string; active: number } {
  const now = Date.now();
  const mine = jobs.filter((job) => isActive(job) || now - (job.endedAt ?? now) < (job.status === "failed" ? 300_000 : 90_000)).slice(0, 6);
  const localHashes = new Set(jobs.map((job) => job.txHash).filter(Boolean));
  const rows: string[] = [];
  for (const job of mine) {
    rows.push(
      '<li class="run-row ' + job.status + '"><span class="run-what"><b>' + esc(job.label) + "</b>" +
        (job.step ? ' <span class="muted">· ' + esc(job.step) + "</span>" : "") +
        (job.note ? '<br><span class="muted small">' + esc(job.note) + "</span>" : "") +
        '</span><span class="run-st"><span class="badge ' + STATUS_KIND[job.status] + '">' + esc(t(STATUS_KEY[job.status])) + "</span></span>" +
        '<span class="run-tx">' + (job.txHash ? txLink(job.txHash) : "") + "</span>" +
        '<span class="run-t">' + seconds(job.startedAt, job.endedAt) + "</span></li>",
    );
    if (job.plan) rows.push('<li class="run-plan">' + planWithViews(job.plan) + "</li>");
  }
  const stale = now - pendingAt > 30_000;
  let serverRows = 0;
  if (pending && !stale) {
    const local = mine.some(isActive);
    const flight = pending.inFlight;
    if (flight && !local) {
      serverRows += 1;
      rows.push(
        '<li class="run-row building"><span class="run-what"><b>' + esc(t("run.server")) + "</b> <span class=\"muted\">· " + esc(flight.action + " · " + flight.step) +
          (flight.spends?.length ? '<br><span class="muted small">' + esc(t("run.spending", { refs: spendText(flight.spends) })) + "</span>" : "") +
          '</span></span><span class="run-st"><span class="badge chain">' + esc(t("run.s.building")) + '</span></span><span class="run-tx">' +
          flight.txHashes.map((hash) => txLink(hash)).join(" ") + '</span><span class="run-t">' + seconds(flight.startedAt) + "</span></li>",
      );
    }
    for (const hash of pending.mempool.filter((item) => !localHashes.has(item))) {
      serverRows += 1;
      rows.push(
        '<li class="run-row submitted"><span class="run-what"><b>' + esc(t("run.mempool")) + "</b>" +
          (pending.mempoolSpends?.[hash]?.length ? '<br><span class="muted small">' + esc(t("run.spending", { refs: spendText(pending.mempoolSpends[hash]!) })) + "</span>" : "") + '</span><span class="run-st"><span class="badge chain">' +
          esc(t("run.s.submitted")) + '</span></span><span class="run-tx">' + txLink(hash) + '</span><span class="run-t"></span></li>',
      );
    }
  }
  const recent = pending && !stale ? pending.recent.filter((item) => !localHashes.has(item.hash)).slice(0, 4) : [];
  const active = mine.filter(isActive).length + serverRows;
  const head =
    '<div class="run-head"><strong>' + esc(t("run.title")) + "</strong> " +
    '<span class="badge ' + (active ? "chain" : "muted") + '">' + esc(active ? t("run.count", { n: active }) : t("run.idle")) + "</span>" +
    (active && !mine.some(isActive) ? ' <span class="muted small">' + esc(t("run.others")) + "</span>" : "") + "</div>";
  const list = rows.length ? '<ul class="run-list">' + rows.join("") + "</ul>" : "";
  const tail = recent.length
    ? '<div class="run-recent muted small">' + esc(t("run.recent")) + "</div>" +
      recent.map((item) => '<div class="run-recent-row">' + txLink(item.hash) + ' <span class="muted small">(' + esc(t("run.ago", { s: item.ageSeconds })) + ")</span> " + viewHtml(item.hash) + "</div>").join("")
    : "";
  void short;
  return { markup: head + list + tail, active };
}

export function render(): void {
  const root = typeof document === "undefined" ? null : document.querySelector<HTMLElement>("#running");
  if (!root) return;
  const { markup, active } = html();
  const top = root.scrollTop;
  root.className = "running" + (active ? " live" : "");
  root.innerHTML = markup;
  root.scrollTop = top;
}

/** Call after the page shell is drawn (also after a language switch). */
export function mountRunning(): void {
  render();
  if (timer !== undefined) return;
  void poll();
  timer = window.setInterval(() => {
    const busy = jobs.some(isActive);
    render();
    if (document.visibilityState !== "visible") return;
    if (Date.now() - pendingAt > (busy ? 3_000 : 8_000)) void poll();
  }, 1000);
}

void el;
