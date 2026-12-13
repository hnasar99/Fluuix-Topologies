// Run it again: a fresh ring among the demo companies, registered on preprod
// (debtor and creditor sign each obligation) and settled in one tx.

import type { LiveState } from "../../off-chain/src/liveState.js";
import { DEMO_NAMES as DEMO_WALLETS } from "../../off-chain/src/demoNames.js";
import { netDebtors } from "../../off-chain/src/topologies.js";
import { act } from "./api.js";
import { lang, t } from "./i18n.js";
import { connected, refresh } from "./net.js";
import { applyEvent, planHtml, viewHtml, type PlanState } from "./utxoview.js";
import { badge, compareTable, el, errorText, esc, money, ON_CHAIN, txLink } from "./ui.js";

const DEFAULT = [
  { debtor: "andes", creditor: "sur", amount: 100 },
  { debtor: "sur", creditor: "pampeana", amount: 80 },
  { debtor: "pampeana", creditor: "andes", amount: 70 },
];

/** One ring at a time per browser, even if the tab is redrawn (language switch) while it runs. */
let ringRunning = false;

const nameOf = (id: string) => DEMO_WALLETS.find((item) => item.id === id)?.name.split(" ")[0] ?? id;

const options = (selected: string) =>
  DEMO_WALLETS.map((item) => `<option value="${item.id}" ${item.id === selected ? "selected" : ""}>${esc(nameOf(item.id))}</option>`).join("");

export function renderRerun(root: HTMLElement): void {
  root.innerHTML = "";
  const card = el(
    "section",
    "card rerun",
    `<div class="card-head"><h2>${t("rerun.title")}</h2>${ON_CHAIN()}</div>
     <p class="lead">${t("rerun.lead")}</p>
     <form id="ring" class="ring">
       ${DEFAULT.map(
         (leg, index) => `<div class="leg"><span class="step-n">${index + 1}</span>
           <select name="debtor${index}">${options(leg.debtor)}</select><span class="arrow">${t("rerun.owes")}</span>
           <select name="creditor${index}">${options(leg.creditor)}</select>
           <input name="amount${index}" type="number" min="1" step="1" value="${leg.amount}" /><span class="muted">mock</span></div>`,
       ).join("")}
       <p id="ring-check" class="small"></p>
       <div class="actions"><button type="submit" data-settle="1">${t("rerun.both")}</button><button type="submit" class="ghost" data-settle="0">${t("rerun.only")}</button></div>
     </form>
     <div id="timeline"></div>`,
  );
  root.append(card);
  const form = card.querySelector<HTMLFormElement>("#ring")!;
  const check = card.querySelector<HTMLElement>("#ring-check")!;
  const legs = () =>
    DEFAULT.map((_, index) => ({
      debtor: (form.elements.namedItem(`debtor${index}`) as HTMLSelectElement).value,
      creditor: (form.elements.namedItem(`creditor${index}`) as HTMLSelectElement).value,
      amount: Math.floor(Number((form.elements.namedItem(`amount${index}`) as HTMLInputElement).value)),
    }));
  const validate = () => {
    const ring = legs();
    let problem = "";
    if (ring.some((leg) => leg.debtor === leg.creditor)) problem = t("rerun.self");
    else if (ring.some((leg) => !(leg.amount > 0))) problem = t("rerun.amounts");
    else if (netDebtors(ring).length !== 1) problem = t("rerun.oneDebtor");
    const gross = ring.reduce((sum, leg) => sum + leg.amount, 0);
    check.className = problem ? "small neg" : "small muted";
    check.textContent = problem || t("rerun.summary", { gross: money.format(gross), debtor: nameOf(netDebtors(ring)[0] ?? "") });
    return problem ? null : ring;
  };
  form.addEventListener("input", validate);
  validate();
  let settle = true;
  form.querySelectorAll<HTMLButtonElement>("button[type=submit]").forEach((button) =>
    button.addEventListener("click", () => (settle = button.dataset.settle === "1")),
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const ring = validate();
    if (!ring) return;
    if (!connected) {
      check.textContent = t("agent.offline");
      return;
    }
    if (ringRunning) {
      check.className = "small neg";
      check.textContent = t("rerun.already");
      return;
    }
    ringRunning = true;
    void run(ring, settle, form, card.querySelector<HTMLElement>("#timeline")!).finally(() => (ringRunning = false));
  });
}

type Status = "waiting" | "busy" | "done" | "failed";
type Row = { label: string; status: Status; text: string; hash?: string };

/**
 * The ring runs as separate steps (one request per registration, then the
 * settlement). Confirmed steps are kept: when a step fails, "Retry from this
 * step" continues from it and never repeats the confirmed ones.
 */
async function run(ring: { debtor: string; creditor: string; amount: number }[], settle: boolean, form: HTMLFormElement, box: HTMLElement) {
  const buttons = form.querySelectorAll<HTMLButtonElement>("button");
  buttons.forEach((button) => (button.disabled = true));
  const waiting = (label: string): Row => ({ label, status: "waiting", text: t("rerun.waiting") });
  const rows: Row[] = [
    { label: t("rerun.readBefore"), status: "busy", text: "…" },
    ...ring.map((leg) => waiting(t("rerun.reg", { d: nameOf(leg.debtor), c: nameOf(leg.creditor), n: leg.amount }))),
    ...(settle ? [waiting(t("rerun.settle"))] : []),
    waiting(t("rerun.readAfter")),
  ];
  const set = (row: Row, status: Status, text: string) => {
    row.status = status;
    row.text = text;
  };
  let plan: PlanState | undefined;
  const waitText = () => t("run.s.waiting");
  const paint = (extra = "") => {
    box.innerHTML = `<h3>${t("rerun.timeline")}</h3>${planHtml(plan)}<ol class="timeline">${rows
      .map((row) => `<li class="${row.status}"><span>${esc(row.label)}</span><span>${row.hash ? txLink(row.hash) + " " : ""}${badge(row.text, row.status === "done" ? "ok" : row.status === "failed" ? "warn" : "muted")}</span>${row.hash ? `<span class="ev-wrap">${viewHtml(row.hash)}</span>` : ""}</li>`)
      .join("")}</ol>${extra}`;
    box.querySelector("#retry")?.addEventListener("click", () => void go());
  };
  // Hashes of the registrations that are confirmed, kept across retries.
  const registered: (string | null)[] = ring.map(() => null);
  let settled = false;
  let before: LiveState | null = null;

  async function go(): Promise<void> {
    buttons.forEach((button) => (button.disabled = true));
    let current: Row = rows[0]!;
    try {
      if (!before) {
        set(rows[0]!, "busy", "…");
        paint();
        before = await refresh();
        set(rows[0]!, "done", t("rerun.ready"));
      }
      if (!settled) {
        // One request: the server plans the batches (registrations of different
        // debtors share no input, so they go out together) and chains the
        // settlement behind them without waiting for a block.
        for (const [index, row] of rows.slice(1, 1 + ring.length).entries()) {
          if (registered[index]) continue;
          row.hash = undefined;
          set(row, "busy", t("rerun.signBoth"));
        }
        const settleRow = settle ? rows[1 + ring.length]! : undefined;
        if (settleRow) {
          settleRow.hash = undefined;
          set(settleRow, "waiting", t("rerun.chained"));
        }
        plan = undefined;
        paint();
        const rowOf = (id: string) => (id === "settle" ? settleRow : rows[1 + Number(id.slice(3))]);
        let shrunk: { excluded: string[]; kept: string } | null = null;
        const done = await act({ action: "rerun", legs: ring, settle, registered }, (event) => {
          if (event.type === "round" && event.excluded.length) {
            // Admission gate or adaptive planner: the round goes on without these companies.
            shrunk = { excluded: event.excluded, kept: event.legs.map((l) => nameOf(l.debtor) + "→" + nameOf(l.creditor) + " " + l.amount).join(", ") };
            ring.forEach((leg, index) => {
              if (event.excluded.includes(leg.debtor) || event.excluded.includes(leg.creditor)) set(rows[1 + index]!, "waiting", lang() === "es" ? "fuera de la ronda: mandato (ver Mandatos)" : "left out of the round: mandate (see Mandates)");
            });
            paint();
            return;
          }
          if (event.type === "rerun" && shrunk && event.kind === "settle" && event.status === "confirmed" && settleRow) {
            settleRow.hash = event.txHash;
            set(settleRow, "done", t("agent.confirmed"));
            paint();
            return;
          }
          if (event.type !== "batches" && event.type !== "tx" && event.type !== "batch") return;
          plan = applyEvent(plan, event);
          if (event.type === "tx") {
            const row = rowOf(event.id);
            if (!row) return;
            current = row;
            if (event.hash) row.hash = event.hash;
            if (event.status === "building") set(row, "busy", event.hash ? t("rerun.built") : t("rerun.signBoth"));
            if (event.status === "waiting") set(row, "waiting", waitText());
            if (event.status === "submitted") set(row, "busy", t("run.s.submitted"));
            if (event.status === "confirmed") {
              set(row, "done", t("agent.confirmed"));
              if (event.id === "settle") settled = true;
              else registered[Number(event.id.slice(3))] = event.hash ?? null;
            }
            if (event.status === "failed") set(row, "failed", t("agent.failed"));
            if (event.status === "skipped") set(row, "waiting", t("ev.skipped"));
          }
          paint();
        });
        if (shrunk) {
          const s = shrunk as { excluded: string[]; kept: string };
          if (done.error) throw new Error(done.error);
          settled = true;
          const last = rows[rows.length - 1]!;
          await new Promise((resolve) => setTimeout(resolve, 4000));
          const after = await refresh();
          set(last, "done", t("rerun.ready"));
          paint(
            '<p class="neg">' + (lang() === "es" ? "La ronda se achicó: quedaron fuera " + s.excluded.map(nameOf).join(", ") + " (su mandato no cubre su parte; está en Requiere atención). Se liquidó el resto: " + s.kept + "." : "The round shrank: " + s.excluded.map(nameOf).join(", ") + " left out (its mandate does not cover its part; see Needs attention). The rest settled: " + s.kept + ".") + "</p>" + balances(before!, after),
          );
          buttons.forEach((button) => (button.disabled = false));
          return;
        }
        // Registrations that confirmed stay confirmed even when the action failed later.
        for (const [index, hash] of done.txHashes.slice(0, ring.length).entries()) if (!registered[index] && !done.error) registered[index] = hash;
        if (done.error) throw new Error(done.error);
      }
      const last = rows[rows.length - 1]!;
      current = last;
      set(last, "busy", "…");
      paint();
      await new Promise((resolve) => setTimeout(resolve, 4000));
      const after = await refresh();
      set(last, "done", t("rerun.ready"));
      paint(balances(before!, after) + (settle ? "" : `<p class="small">${t("rerun.leftOpen")}</p>`));
      buttons.forEach((button) => (button.disabled = false));
    } catch (error) {
      set(current, "failed", t("agent.failed"));
      const text = errorText(error);
      const both = /UTxO (\S+…#\d+)/.exec(text);
      paint(
        `<p class="neg">${esc(both ? t("run.why.both", { id: both[1]! }) : text)}</p><p class="small muted">${t("rerun.retryNote")}</p><div class="actions"><button id="retry" type="button">${t("rerun.retry")}</button></div>`,
      );
      buttons.forEach((button) => (button.disabled = false));
    }
  }
  paint();
  await go();
}

function balances(before: LiveState, after: LiveState): string {
  const mock = (state: LiveState) => Object.fromEntries(state.companies.map((c) => [c.id, Number(c.mock)]));
  const tada = (state: LiveState) => Object.fromEntries(state.companies.map((c) => [c.id, Math.round(Number(c.lovelace) / 10_000) / 100]));
  return `<div class="two"><div><h4>mock</h4>${compareTable(mock(before), mock(after), nameOf)}</div><div><h4>${t("rerun.tada")}</h4>${compareTable(tada(before), tada(after), nameOf, "tADA")}</div></div><p class="muted small">${t("rerun.tadaNote")}</p>`;
}
