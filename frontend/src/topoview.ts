// Topologies: apply netting, then a balancer, then a rotating pool to one debt
// book and compare balances after each step. Netting and the balancer have a
// contract on preprod (netting withdraw-0, agent_mandate Capital); the pool is
// a simulation of spec/anillo.md.

import { COMPANIES, DEMO_RING, OBLIGATIONS } from "../../off-chain/src/demoData.js";
import type { LiveState } from "../../off-chain/src/liveState.js";
import {
  applyNetting,
  applyTransfers,
  planBalancer,
  simulatePool,
  type Balances,
  type BookItem,
  type MandateLimits,
  type Selection,
  type TopologyStep,
} from "../../off-chain/src/topologies.js";
import { act } from "./api.js";
import { drawGraph } from "./graph.js";
import { t } from "./i18n.js";
import { chain, connected, preprodRecord, refresh, type PreprodFile } from "./net.js";
import { applyEvent, planWithViews, viewHtml, type PlanState } from "./utxoview.js";
import { badge, compareTable, el, errorText, esc, money, ON_CHAIN, SIMULATED, txLink, txUrl } from "./ui.js";

type Source = "live" | "ring" | "synthetic";

type Setup = {
  book: BookItem[];
  wallets: Balances;
  treasury: Balances;
  limits: MandateLimits[];
  names: Map<string, string>;
  live: boolean;
  feeCapBps: number;
};

export function renderTopologies(root: HTMLElement): void {
  root.innerHTML = "";
  const card = el(
    "section",
    "card topo",
    `<div class="card-head"><h2>${t("topo.title")}</h2><span class="muted">${t("topo.sub")}</span></div>
     <div class="controls">
       <label>${t("topo.book")} <select id="source">
         <option value="live">${t("topo.src.live")}</option>
         <option value="ring" selected>${t("topo.src.ring")}</option>
         <option value="synthetic">${t("topo.src.synthetic")}</option>
       </select></label>
       <label>${t("topo.contribution")} <input id="contribution" type="number" min="1" value="10" /></label>
       <label>${t("topo.round")} <input id="round" type="number" min="1" value="1" /></label>
     </div>
     <div id="topo-out"><p class="muted">${t("topo.computing")}</p></div>`,
  );
  root.append(card);
  const out = card.querySelector<HTMLElement>("#topo-out")!;
  const paint = () => void compute(card, out).catch((error) => (out.innerHTML = `<p class="neg">${esc(errorText(error))}</p>`));
  card.querySelectorAll("select, input").forEach((item) => item.addEventListener("change", paint));
  paint();
}

async function setupFor(source: Source): Promise<Setup> {
  if (source === "synthetic") {
    const names = new Map(COMPANIES.map((c) => [c.id, c.name.split(" ")[0]!]));
    const wallets = Object.fromEntries(COMPANIES.map((c) => [c.id, c.cash]));
    return {
      book: OBLIGATIONS.map((item) => ({ debtor: item.debtor, creditor: item.creditor, amount: item.amount })),
      wallets,
      treasury: wallets,
      limits: COMPANIES.map((c) => ({
        id: c.id,
        allowed: COMPANIES.filter((o) => o.id !== c.id).map((o) => o.id),
        maxPerTx: Number.MAX_SAFE_INTEGER,
        periodLeft: Number.MAX_SAFE_INTEGER,
        hold: Number.MAX_SAFE_INTEGER,
        active: true,
      })),
      names,
      live: false,
      feeCapBps: 20,
    };
  }
  if (!connected) throw new Error(t("topo.offline"));
  const [{ live }, record, state] = await Promise.all([chain(), preprodRecord(), refresh()]);
  const { limitsOf } = await import("../../off-chain/src/capital.js");
  const names = new Map(state.companies.map((c) => [c.id, c.short]));
  const book =
    source === "live"
      ? live.bookOf(state)
      : DEMO_RING.map((item, index) => ({ debtor: item.debtor, creditor: item.creditor, amount: [100, 80, 70][index]! }));
  const ids = new Set(["andes", "sur", "pampeana", ...book.flatMap((item) => [item.debtor, item.creditor])]);
  return {
    book,
    wallets: Object.fromEntries(state.companies.filter((c) => ids.has(c.id)).map((c) => [c.id, Number(c.mock)])),
    treasury: live.mandateBalances(state),
    limits: state.companies.filter((c) => c.mandate).map((c) => limitsOf(c.mandate!, record.mandates, Date.now())),
    names,
    live: true,
    feeCapBps: record.deployment.feeCapBps,
  };
}

async function compute(card: HTMLElement, out: HTMLElement): Promise<void> {
  out.innerHTML = `<p class="muted">${t("topo.computing")}</p>`;
  const source = (card.querySelector("#source") as HTMLSelectElement).value as Source;
  const contribution = Math.max(1, Math.floor(Number((card.querySelector("#contribution") as HTMLInputElement).value)));
  const round = Math.max(1, Math.floor(Number((card.querySelector("#round") as HTMLInputElement).value)));
  const setup = await setupFor(source);
  const record = setup.live ? await preprodRecord() : null;
  const nameOf = (id: string) => setup.names.get(id) ?? id;
  const gross = setup.book.reduce((sum, item) => sum + item.amount, 0);

  // 1. Netting over the whole book: every party pays or receives only its net.
  const netting = applyNetting(setup.wallets, setup.book, { feeCapBps: setup.feeCapBps });
  // 2. Balancer over the treasuries (mandates in vivo, cash in the synthetic book).
  const treasuryStart = source === "synthetic" ? netting.after : setup.treasury;
  const plans = planBalancer(treasuryStart, setup.limits);
  const balanced = plans.reduce((acc, plan) => applyTransfers(acc, plan.transfers), treasuryStart);
  const balancerMoved = plans.reduce((sum, plan) => sum + plan.total, 0);
  // 3. Pool round, simulated.
  const members = setup.limits.map((item) => item.id).filter((id) => id in balanced);
  const pool = simulatePool(balanced, members, contribution, round - 1);

  out.innerHTML = "";
  const summary = el(
    "div",
    "flow",
    [
      [t("topo.f.book"), t("topo.f.gross", { n: money.format(gross) }), t("topo.f.count", { n: setup.book.length })],
      [t("topo.f.netting"), t("topo.f.moves", { n: money.format(netting.moved) }), gross ? t("topo.f.avoids", { n: money.format(netting.avoided), pct: ((netting.avoided / gross) * 100).toFixed(1) }) : t("topo.f.noDebts")],
      [t("topo.f.balancer"), t("topo.f.moves", { n: money.format(balancerMoved) }), t("topo.f.txs", { n: plans.length })],
      [t("topo.f.pool"), t("topo.f.pot", { n: money.format(pool.pot) }), t("topo.f.gets", { who: nameOf(pool.receiver) })],
    ]
      .map(([title, big, small]) => `<div class="flow-step"><span>${title}</span><strong>${big}</strong><em>${small}</em></div>`)
      .join('<i class="flow-arrow">→</i>'),
  );
  out.append(summary);
  const maxBar = Math.max(1, gross);
  out.append(
    el(
      "div",
      "moved",
      `<h4>${t("topo.moved")}</h4>${[
        [t("topo.m.gross"), gross, "gross"],
        [t("topo.m.netting"), netting.moved, "net"],
        [t("topo.m.balancer"), balancerMoved, "bal"],
        [t("topo.m.pool"), pool.transfers.reduce((acc, item) => acc + item.amount, 0), "pool"],
      ]
        .map(([label, value, cls]) => `<div class="mrow"><span>${label}</span><i class="${cls}" style="width:${Math.min(100, (Number(value) / maxBar) * 100)}%"></i><b>${money.format(Number(value))}</b></div>`)
        .join("")}<p class="muted small">${t("topo.m.note")}</p>`,
    ),
  );

  // Netting card
  const nettingCard = el(
    "div",
    "step",
    `<div class="step-head"><span class="step-n">1</span><strong>${t("topo.n.title")}</strong> ${ON_CHAIN()}</div>
     <p>${t("topo.n.body")}${
       record
         ? t("topo.n.real", { first: txLink(record.settleTx, t("topo.n.first")), agents: record.agentSettleTx ? txLink(record.agentSettleTx, t("topo.n.agents")) : "" })
         : ""
     }</p>
     <div class="two"><div class="graph-small" id="topo-graph"></div><div>${compareTable(setup.wallets, netting.after, nameOf)}<p class="muted small">${t("topo.n.note", { what: t(setup.live ? "topo.n.wallets" : "topo.n.cash"), pct: setup.feeCapBps / 100 })}</p></div></div>`,
  );
  nettingCard
    .querySelector("#topo-graph")!
    .append(
      drawGraph(
        [...new Set(setup.book.flatMap((item) => [item.debtor, item.creditor]))].map((id) => ({ id, label: nameOf(id) })),
        setup.book.map((item) => ({ from: item.debtor, to: item.creditor, amount: item.amount, hot: true, href: item.ref ? txUrl(item.ref.split("#")[0]!) : undefined })),
        { width: 520, height: 360 },
      ),
    );
  out.append(nettingCard);

  // Balancer card
  const balancerCard = el(
    "div",
    "step",
    `<div class="step-head"><span class="step-n">2</span><strong>${t("topo.b.title")}</strong> ${setup.live ? ON_CHAIN() + " " + badge(t("topo.b.badge"), "muted") : SIMULATED()}</div>
     <p>${t("topo.b.body")}${setup.live ? t("topo.b.live") : t("topo.b.synthetic")}</p>
     <ul class="plain">${plans.length ? plans.map((plan) => `<li>${t("topo.b.plan", { who: esc(nameOf(plan.source)), n: money.format(plan.total), legs: plan.transfers.map((leg) => t("legs.to", { n: money.format(leg.amount), who: esc(nameOf(leg.to)) })).join(", ") })}</li>`).join("") : `<li>${t("topo.b.even")}</li>`}</ul>
     ${compareTable(treasuryStart, balanced, nameOf)}
     <div class="actions" id="bal-actions"></div>`,
  );
  out.append(balancerCard);
  if (setup.live && plans.length) {
    const actions = balancerCard.querySelector<HTMLElement>("#bal-actions")!;
    actions.innerHTML = `<button type="button" id="bal-run">${t("topo.b.run")}</button><span class="muted small">${t("topo.b.runNote")}</span>`;
    actions.querySelector("#bal-run")!.addEventListener("click", () => void runBalancer(plans, treasuryStart, balanced, actions, nameOf));
  }

  // Pool card
  out.append(
    el(
      "div",
      "step",
      `<div class="step-head"><span class="step-n">3</span><strong>${t("topo.p.title")}</strong> ${SIMULATED()}</div>
       <p>${t("topo.p.body", { c: money.format(contribution), pot: money.format(pool.pot), who: esc(nameOf(pool.receiver)), round })}</p>
       ${compareTable(balanced, pool.after, nameOf)}`,
    ),
  );
}

async function runBalancer(
  plans: ReturnType<typeof planBalancer>,
  before: Balances,
  after: Balances,
  actions: HTMLElement,
  nameOf: (id: string) => string,
): Promise<void> {
  const button = actions.querySelector<HTMLButtonElement>("#bal-run")!;
  button.disabled = true;
  const status = el("div", "muted small", t("topo.b.building"));
  actions.append(status);
  const sent: string[] = [];
  const planBox = el("div", "plan-box");
  actions.append(planBox);
  let remaining = plans.slice();
  const attempt = async (): Promise<void> => {
    status.className = "muted small";
    status.textContent = t("topo.b.building");
    try {
      const { live } = await chain();
      // The server rechecks each mandate's caps and allowlist, signs and submits.
      // One request with every move: the server batches them (each move spends its own
      // mandate and wallet, so they go out in parallel). After a failure only the moves
      // that did not land are sent again.
      if (remaining.length) {
        let plan: PlanState | undefined;
        const done = await act({ action: "capital", moves: remaining.map((item) => ({ source: item.source, total: item.total, split: item.split })) }, (event) => {
          if (event.type === "batches" || event.type === "tx" || event.type === "batch") {
            plan = applyEvent(plan, event);
            planBox.innerHTML = planWithViews(plan);
          }
        });
        const landed = (done.steps ?? []).map((step) => step.txHashes.length > 0);
        sent.push(...done.txHashes.filter((hash) => !sent.includes(hash)));
        remaining = remaining.filter((_, index) => !landed[index]);
        if (done.error) throw new Error(done.error);
        remaining = [];
      }
      await new Promise((resolve) => setTimeout(resolve, 4000));
      const fresh = await refresh();
      const now = live.mandateBalances(fresh);
      status.innerHTML = `${sent.map((hash) => txLink(hash, hash) + viewHtml(hash)).join("")}<h4>${t("topo.b.after")}</h4>${compareTable(before, now, nameOf)}`;
    } catch (error) {
      status.className = "neg";
      status.innerHTML = `${esc(errorText(error))}${sent.length ? "<br>" + sent.map((hash) => txLink(hash, hash)).join("<br>") : ""}<div class="actions"><button type="button" id="bal-retry">${t("topo.b.retry")}</button></div>`;
      status.querySelector("#bal-retry")!.addEventListener("click", () => void attempt());
    }
  };
  await attempt();
}
