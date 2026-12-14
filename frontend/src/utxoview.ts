// The eUTXO view of a transaction, and the execution plan of an action.
//
// Everything shown is read from the transaction itself, never invented:
//  - for a tx this browser's request built, the server sends the built body
//    (resolved inputs, outputs, redeemers) as soon as it is built, before it is
//    even in a block;
//  - for any other tx (another visitor's, an older one) the same view is read
//    from the chain through the read-only proxy (/txs/<hash>/utxos, /redeemers).
// The view is collapsible; its open state survives the panel's redraws.

import { makeLabeler } from "../../off-chain/src/labels.js";
import { DEMO_NAMES } from "../../off-chain/src/demoNames.js";
import type { PlanEdge, TxEvent, TxView } from "../../off-chain/src/parallel.js";
import { t, type Key } from "./i18n.js";
import { assetFormat, assetTicker, preprodRecord, rest } from "./net.js";
import { ada, esc, short, txLink } from "./ui.js";

const nameOf = (id: string) => DEMO_NAMES.find((item) => item.id === id)?.name.split(" ")[0] ?? id;

/** "andes → sur" in a label becomes "Andes → Sur". */
export const pretty = (label: string) => label.replace(/\b(andes|sur|pampeana|litoral|cuyo)\b/g, (id) => nameOf(id));

export const refShort = (ref: string) => {
  const [hash, index] = ref.split("#");
  return (hash ?? "").slice(0, 8) + "…#" + (index ?? "");
};

export const ownerText = (kind: string, label: string) =>
  t(("ev.k." + kind) as Key) + (label ? " " + (DEMO_NAMES.some((item) => item.id === label) ? nameOf(label) : label) : "");

// ------------------------------------------------------------------ views

type Source = "built" | "chain";
const views = new Map<string, { view: TxView; source: Source; fee?: string }>();
const disjointOf = new Map<string, boolean>();
const missing = new Set<string>();
const loading = new Set<string>();
const openKeys = new Set<string>();

export function registerView(view: TxView): void {
  views.set(view.hash, { view, source: "built" });
}

const lovelaceOf = (amount: { unit: string; quantity: string }[], unit: string) => ({
  lovelace: amount.find((item) => item.unit === "lovelace")?.quantity ?? "0",
  mock: amount.find((item) => item.unit === unit)?.quantity ?? "0",
});

type ChainOut = {
  address: string;
  amount: { unit: string; quantity: string }[];
  tx_hash?: string;
  output_index: number;
  data_hash: string | null;
  inline_datum: string | null;
  collateral?: boolean;
  reference?: boolean;
};

async function loadChain(hash: string): Promise<void> {
  if (views.has(hash) || loading.has(hash) || missing.has(hash)) return;
  loading.add(hash);
  try {
    const record = await preprodRecord();
    const label = makeLabeler(record);
    const unit = record.deployment.mockPolicy + record.deployment.mockTokenName;
    const [utxos, redeemers, tx] = await Promise.all([
      rest<{ inputs: (ChainOut & { tx_hash: string })[]; outputs: ChainOut[] }>("/txs/" + hash + "/utxos"),
      rest<{ purpose: string }[]>("/txs/" + hash + "/redeemers").catch(() => [] as { purpose: string }[]),
      rest<{ fees: string }>("/txs/" + hash).catch(() => null),
    ]);
    const counts = new Map<string, number>();
    for (const item of redeemers) counts.set(item.purpose, (counts.get(item.purpose) ?? 0) + 1);
    const spent = utxos.inputs.filter((item) => !item.reference && !item.collateral);
    const view: TxView = {
      id: "",
      hash,
      fee: tx?.fees ?? "0",
      batch: -1,
      batchSize: 0,
      inputs: spent.map((item) => {
        const who = label(item.address);
        const amounts = lovelaceOf(item.amount, unit);
        return { ref: item.tx_hash + "#" + item.output_index, owner: who.label, kind: who.kind, mock: amounts.mock, lovelace: amounts.lovelace, datum: Boolean(item.inline_datum || item.data_hash) };
      }),
      referenceInputs: utxos.inputs
        .filter((item) => item.reference)
        .map((item) => ({ ref: item.tx_hash + "#" + item.output_index, owner: label(item.address).label, kind: label(item.address).kind, datum: Boolean(item.inline_datum || item.data_hash) })),
      outputs: utxos.outputs
        .filter((item) => !item.collateral)
        .map((item) => {
          const who = label(item.address);
          const amounts = lovelaceOf(item.amount, unit);
          const nft = item.amount.find((entry) => entry.unit !== "lovelace" && entry.unit !== unit && entry.quantity === "1");
          return { index: item.output_index, owner: who.label, kind: who.kind, mock: amounts.mock, lovelace: amounts.lovelace, datum: Boolean(item.inline_datum || item.data_hash), nft: nft ? nft.unit.slice(0, 8) + "…" : undefined };
        }),
      scripts: [...counts.entries()].map(([purpose, n]) => purpose + (n > 1 ? " ×" + n : "")),
      chainedFrom: [],
    };
    views.set(hash, { view, source: "chain" });
  } catch {
    missing.add(hash);
  } finally {
    loading.delete(hash);
    refresh(hash);
  }
}

const datumText = (datum: boolean) => '<span class="ev-datum ' + (datum ? "yes" : "no") + '">' + esc(t(datum ? "ev.datum.yes" : "ev.datum.no")) + "</span>";
const amountText = (mock: string, lovelace: string) =>
  (mock !== "0" ? "<b>" + esc(assetFormat(BigInt(mock))) + "</b> " + esc(assetTicker()) + " · " : "") + esc(ada(BigInt(lovelace))) + " tADA";

function bodyHtml(hash: string): string {
  const entry = views.get(hash);
  if (!entry) return '<p class="muted small">' + esc(t(missing.has(hash) ? "ev.notOnChain" : "ev.loading")) + "</p>";
  const { view } = entry;
  const inputs = view.inputs
    .map(
      (item) =>
        "<li><code>" + esc(refShort(item.ref)) + "</code> · " + esc(ownerText(item.kind, item.owner)) + " · " + amountText(item.mock, item.lovelace) + " · " + datumText(item.datum) +
        (item.redeemer ? ' · <span class="ev-redeemer">' + esc(t("ev.redeemer", { r: item.redeemer })) + "</span>" : "") +
        (item.spendsUnconfirmedOf ? '<br><span class="ev-chain">↳ ' + esc(t("ev.chain", { h: short(item.spendsUnconfirmedOf, 8, 4) })) + "</span>" : "") +
        "</li>",
    )
    .join("");
  const outputs = view.outputs
    .map(
      (item) =>
        "<li><code>#" + item.index + "</code> → " + esc(ownerText(item.kind, item.owner)) + " · " + amountText(item.mock, item.lovelace) + " · " + datumText(item.datum) +
        (item.nft ? ' · <span class="muted">NFT ' + esc(item.nft) + "</span>" : "") + "</li>",
    )
    .join("");
  const refs = view.referenceInputs.length
    ? '<h5>' + esc(t("ev.refs")) + "</h5><ul>" + view.referenceInputs.map((item) => "<li><code>" + esc(refShort(item.ref)) + "</code> · " + esc(ownerText(item.kind, item.owner)) + " · " + datumText(item.datum) + "</li>").join("") + "</ul>"
    : "";
  const notes: string[] = [];
  if (view.scripts.length) notes.push(esc(t("ev.scripts")) + ": " + esc(view.scripts.join(", ")));
  if (view.batch >= 0 && view.batchSize > 1) {
    const flag = disjointOf.get(hash);
    notes.push(esc(t(flag === false ? "ev.batch.shared" : "ev.batch.disjoint", { k: view.batch + 1 })));
    if (flag === undefined) notes[notes.length - 1] = esc(t("ev.batch.n", { k: view.batch + 1, n: view.batchSize }));
  } else if (view.batch >= 0) notes.push(esc(t("ev.batch.one", { k: view.batch + 1 })));
  notes.push(esc(t(entry.source === "built" ? "ev.src.built" : "ev.src.chain")));
  return (
    '<div class="ev-grid"><div><h5>' + esc(t("ev.inputs")) + "</h5><ul>" + inputs + "</ul>" + refs + "</div><div><h5>" + esc(t("ev.outputs")) + "</h5><ul>" + outputs + "</ul></div></div>" +
    '<p class="muted small">' + notes.join(" · ") + "</p>"
  );
}

function summaryText(hash: string): string {
  const entry = views.get(hash);
  if (!entry) return "";
  const { view } = entry;
  return t("ev.sum", { i: view.inputs.length, o: view.outputs.length, fee: ada(BigInt(view.fee || "0")) }) + (view.chainedFrom.length ? " · " + t("ev.chained") : "");
}

/** Collapsible eUTXO view of one tx. Fills itself from the chain when it was not built here. */
export function viewHtml(hash: string): string {
  const open = openKeys.has(hash);
  return (
    '<details class="eutxo" data-eutxo="' + esc(hash) + '"' + (open ? " open" : "") + "><summary>" + esc(t("ev.title")) +
    ' <span class="muted small">' + esc(summaryText(hash)) + '</span></summary><div class="ev-body">' + (open ? bodyHtml(hash) : "") + "</div></details>"
  );
}

function refresh(hash: string): void {
  if (typeof document === "undefined") return;
  document.querySelectorAll<HTMLElement>('details.eutxo[data-eutxo="' + hash + '"]').forEach((node) => {
    const next = document.createElement("div");
    next.innerHTML = viewHtml(hash);
    node.replaceWith(next.firstElementChild!);
  });
}

if (typeof document !== "undefined") {
  document.addEventListener(
    "toggle",
    (event) => {
      const node = event.target as HTMLElement;
      if (!node?.matches?.("details.eutxo")) return;
      const hash = node.dataset.eutxo!;
      if ((node as HTMLDetailsElement).open) {
        openKeys.add(hash);
        const body = node.querySelector(".ev-body");
        if (body && !body.innerHTML.trim()) body.innerHTML = bodyHtml(hash);
        void loadChain(hash);
      } else openKeys.delete(hash);
    },
    true,
  );
}

// ------------------------------------------------------------------- plan

export type NodeState = { id: string; label: string; kind: string; batch: number; status: "pending" | "building" | "waiting" | "submitted" | "confirmed" | "failed" | "skipped"; hash?: string; error?: string };
export type PlanState = { nodes: NodeState[]; edges: PlanEdge[]; batches: string[][]; disjoint: Record<number, boolean> };

/** Folds a plan event of the stream into the plan state. */
export function applyEvent(plan: PlanState | undefined, event: { type: string }): PlanState | undefined {
  const e = event as TxEvent;
  if (e.type === "batches") {
    return { nodes: e.nodes.map((node) => ({ ...node, status: "pending" })), edges: e.edges, batches: e.batches, disjoint: {} };
  }
  if (!plan) return plan;
  if (e.type === "tx") {
    const node = plan.nodes.find((item) => item.id === e.id);
    if (!node) return plan;
    node.status = e.status;
    if (e.hash) node.hash = e.hash;
    if (e.error) node.error = e.error;
    if (e.view) registerView(e.view);
    if (e.status === "submitted" || e.status === "confirmed") refreshLater(e.hash);
  }
  if (e.type === "batch") {
    plan.disjoint[e.index] = e.disjoint;
    for (const id of e.ids) {
      const hash = plan.nodes.find((item) => item.id === id)?.hash;
      if (hash) {
        disjointOf.set(hash, e.disjoint);
        refreshLater(hash);
      }
    }
  }
  return plan;
}

function refreshLater(hash?: string) {
  if (hash && openKeys.has(hash)) refresh(hash);
}

const STATUS: Record<NodeState["status"], Key> = {
  pending: "run.s.queued",
  building: "run.s.building",
  waiting: "run.s.waiting",
  submitted: "run.s.submitted",
  confirmed: "run.s.confirmed",
  failed: "run.s.failed",
  skipped: "ev.skipped",
};

export const kindName = (kind: string) => t(("ev.nk." + kind) as Key);

export function planHtml(plan: PlanState | undefined): string {
  if (!plan || !plan.nodes.length) return "";
  const rows = plan.batches.map((ids, k) => {
    const nodes = ids.map((id) => plan.nodes.find((item) => item.id === id)!);
    const incoming = plan.edges.filter((edge) => ids.includes(edge.to));
    let note = "";
    if (k === 0 || !incoming.length) note = nodes.length > 1 ? t(plan.disjoint[k] === true ? "ev.plan.parallel" : "ev.plan.parallelNow") : t("ev.plan.single");
    else if (incoming.every((edge) => edge.chained)) note = t("ev.plan.chained", { k });
    else note = t("ev.plan.waits");
    if (nodes.length > 1 && k > 0 && incoming.every((edge) => edge.chained) && plan.disjoint[k] === true) note += " · " + t("ev.plan.parallel");
    const chips = nodes
      .map(
        (node) =>
          '<span class="chip ' + node.status + '" title="' + esc(node.error ?? "") + '"><b>' + esc(kindName(node.kind)) + "</b> " + esc(pretty(node.label)) +
          ' <span class="muted small">' + esc(t(STATUS[node.status])) + "</span>" + (node.hash ? " " + txLink(node.hash) : "") + "</span>",
      )
      .join("");
    return '<div class="plan-batch"><span class="plan-k">' + esc(t("ev.plan.batch", { k: k + 1 })) + '</span><span class="muted small plan-note">' + esc(note) + '</span><div class="chips">' + chips + "</div></div>";
  });
  return '<div class="plan"><div class="plan-title">' + esc(t("ev.plan.title")) + "</div>" + rows.join("") + "</div>";
}

/** The plan plus one collapsible eUTXO view per tx that has a hash. */
export function planWithViews(plan: PlanState | undefined): string {
  if (!plan) return "";
  const withHash = plan.nodes.filter((node) => node.hash);
  return planHtml(plan) + withHash.map((node) => '<div class="ev-tx"><span class="muted small">' + esc(kindName(node.kind) + " " + pretty(node.label)) + "</span> " + viewHtml(node.hash!) + "</div>").join("");
}
