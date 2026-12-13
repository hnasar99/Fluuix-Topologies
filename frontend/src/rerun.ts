// Run it again: a fresh ring among the demo companies, registered on preprod
// (debtor and creditor sign each obligation) and settled in one tx.

import type { LiveState } from "../../off-chain/src/liveState.js";
import type { RerunEvent } from "../../off-chain/src/rerun.js";
import { DEMO_WALLETS } from "../../off-chain/src/demoWallets.js";
import { netDebtors } from "../../off-chain/src/topologies.js";
import { t } from "./i18n.js";
import { chain, connected, preprodRecord, refresh } from "./net.js";
import { badge, compareTable, el, errorText, esc, money, ON_CHAIN, txLink } from "./ui.js";

const DEFAULT = [
  { debtor: "andes", creditor: "sur", amount: 100 },
  { debtor: "sur", creditor: "pampeana", amount: 80 },
  { debtor: "pampeana", creditor: "andes", amount: 70 },
];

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
    void run(ring, settle, form, card.querySelector<HTMLElement>("#timeline")!);
  });
}

type Status = "waiting" | "busy" | "done" | "failed";
type Row = { label: string; status: Status; text: string; hash?: string };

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
  const paint = (extra = "") => {
    box.innerHTML = `<h3>${t("rerun.timeline")}</h3><ol class="timeline">${rows
      .map((row) => `<li class="${row.status}"><span>${esc(row.label)}</span><span>${row.hash ? txLink(row.hash) + " " : ""}${badge(row.text, row.status === "done" ? "ok" : row.status === "failed" ? "warn" : "muted")}</span></li>`)
      .join("")}</ol>${extra}`;
  };
  paint();
  try {
    const [{ provider, builder, live }, record] = await Promise.all([chain(), preprodRecord()]);
    const { rerunRing } = await import("../../off-chain/src/rerun.js");
    const before = await refresh();
    set(rows[0]!, "done", t("rerun.ready"));
    paint();
    const parties = [];
    for (const id of new Set(ring.flatMap((leg) => [leg.debtor, leg.creditor]))) {
      const wallet = await live.demoWallet(provider, id);
      parties.push({ id, wallet, address: await wallet.getChangeAddress() });
    }
    let registered = 0;
    const onEvent = (event: RerunEvent) => {
      if (event.kind === "register") {
        const row = rows[1 + registered]!;
        if (event.status === "building") set(row, "busy", t("rerun.signBoth"));
        else {
          set(row, "done", t("agent.confirmed"));
          row.hash = event.txHash;
          registered += 1;
        }
      } else {
        const row = rows[1 + ring.length]!;
        if (event.status === "building") set(row, "busy", t("rerun.signDebtor", { who: nameOf(event.debtor ?? "") }));
        else {
          set(row, "done", t("agent.confirmed"));
          row.hash = event.txHash;
        }
      }
      paint();
    };
    await rerunRing({
      builder,
      provider,
      deployment: record.deployment,
      settingsTx: record.settingsTx,
      parties,
      legs: ring.map((leg) => ({ ...leg, amount: BigInt(leg.amount) })),
      due: BigInt(Date.now() + 10 * 24 * 60 * 60 * 1000),
      settle,
      onEvent,
    });
    set(rows[rows.length - 1]!, "busy", "…");
    paint();
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const after = await refresh();
    set(rows[rows.length - 1]!, "done", t("rerun.ready"));
    paint(balances(before, after) + (settle ? "" : `<p class="small">${t("rerun.leftOpen")}</p>`));
  } catch (error) {
    const row = rows.find((item) => item.status !== "done");
    if (row) set(row, "failed", t("agent.failed"));
    paint(`<p class="neg">${esc(errorText(error))}</p>`);
  } finally {
    buttons.forEach((button) => (button.disabled = false));
  }
}

function balances(before: LiveState, after: LiveState): string {
  const mock = (state: LiveState) => Object.fromEntries(state.companies.map((c) => [c.id, Number(c.mock)]));
  const tada = (state: LiveState) => Object.fromEntries(state.companies.map((c) => [c.id, Math.round(Number(c.lovelace) / 10_000) / 100]));
  return `<div class="two"><div><h4>mock</h4>${compareTable(mock(before), mock(after), nameOf)}</div><div><h4>${t("rerun.tada")}</h4>${compareTable(tada(before), tada(after), nameOf, "tADA")}</div></div><p class="muted small">${t("rerun.tadaNote")}</p>`;
}
