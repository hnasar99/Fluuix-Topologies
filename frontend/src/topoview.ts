// Topologías: apply netting, then a balancer, then a rotating pool to one debt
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
import { drawGraph } from "./graph.js";
import { chain, connected, preprodRecord, refresh, type PreprodFile } from "./net.js";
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
    `<div class="card-head"><h2>Topologías</h2><span class="muted">mismo libro, una topología después de otra</span></div>
     <div class="controls">
       <label>Libro <select id="source">
         <option value="live">Obligaciones abiertas y mandatos en vivo (preprod)</option>
         <option value="ring" selected>Anillo demo 100 / 80 / 70 sobre los mandatos en vivo</option>
         <option value="synthetic">Libro sintético del Radar (12 empresas)</option>
       </select></label>
       <label>Aporte del pool <input id="contribution" type="number" min="1" value="10" /></label>
       <label>Ronda <input id="round" type="number" min="1" value="1" /></label>
     </div>
     <div id="topo-out"><p class="muted">Calculando…</p></div>`,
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
  if (!connected) throw new Error("Sin conexión a preprod: elegí el libro sintético o completá frontend/.env.");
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
  out.innerHTML = '<p class="muted">Calculando…</p>';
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
      ["Libro", `${money.format(gross)} bruto`, `${setup.book.length} obligaciones`],
      ["1 · Netting", `mueve ${money.format(netting.moved)}`, gross ? `evita ${money.format(netting.avoided)} (${((netting.avoided / gross) * 100).toFixed(1)}%)` : "sin deudas"],
      ["2 · Balancer", `mueve ${money.format(balancerMoved)}`, `${plans.length} tx de Capital`],
      ["3 · Pool", `bote ${money.format(pool.pot)}`, `cobra ${nameOf(pool.receiver)}`],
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
      `<h4>Liquidez que cambia de manos</h4>${[
        ["Sin topología (pagar todo bruto)", gross, "gross"],
        ["Netting", netting.moved, "net"],
        ["Balancer", balancerMoved, "bal"],
        ["Pool (una ronda)", pool.transfers.reduce((s, t) => s + t.amount, 0), "pool"],
      ]
        .map(([label, value, cls]) => `<div class="mrow"><span>${label}</span><i class="${cls}" style="width:${Math.min(100, (Number(value) / maxBar) * 100)}%"></i><b>${money.format(Number(value))}</b></div>`)
        .join("")}<p class="muted small">Mismos números que calcula el motor (off-chain/src/topologies.ts). Balancer y pool miden saldos de tesorería, no deudas.</p>`,
    ),
  );

  // Netting card
  const nettingCard = el(
    "div",
    "step",
    `<div class="step-head"><span class="step-n">1</span><strong>Netting multilateral</strong> ${ON_CHAIN}</div>
     <p>Cancela los anillos de deuda: cada empresa paga o cobra solo su posición neta. En preprod lo hace el script de neteo (withdraw-0) y quema los NFT de obligación.${
       record
         ? ` Liquidaciones reales: ${txLink(record.settleTx, "primer anillo")}${record.agentSettleTx ? ` · ${txLink(record.agentSettleTx, "anillo de agentes")}` : ""}.`
         : ""
     }</p>
     <div class="two"><div class="graph-small" id="topo-graph"></div><div>${compareTable(setup.wallets, netting.after, nameOf)}<p class="muted small">Saldos de ${setup.live ? "las billeteras demo (mock)" : "caja sintética"}. Fee tope ${setup.feeCapBps / 100}% sobre lo que se mueve.</p></div></div>`,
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
    `<div class="step-head"><span class="step-n">2</span><strong>Balancer</strong> ${setup.live ? ON_CHAIN + " " + badge("Capital de agent_mandate", "muted") : SIMULATED}</div>
     <p>Lleva cada tesorería hacia el promedio: quien tiene superávit le pasa a quien tiene déficit. ${
       setup.live
         ? "En vivo se hace con el redeemer <code>Capital</code> de cada mandato, dentro de sus topes y solo hacia mandatos de su lista."
         : "En el libro sintético es solo un cálculo: estas empresas no tienen mandato."
     }</p>
     <ul class="plain">${plans.length ? plans.map((plan) => `<li>${esc(nameOf(plan.source))} reparte ${money.format(plan.total)}: ${plan.transfers.map((t) => `${money.format(t.amount)} a ${esc(nameOf(t.to))}`).join(", ")}</li>`).join("") : "<li>Las tesorerías ya están parejas: no hay nada que mover.</li>"}</ul>
     ${compareTable(treasuryStart, balanced, nameOf)}
     <div class="actions" id="bal-actions"></div>`,
  );
  out.append(balancerCard);
  if (setup.live && plans.length) {
    const actions = balancerCard.querySelector<HTMLElement>("#bal-actions")!;
    actions.innerHTML = '<button type="button" id="bal-run">Ejecutar el balancer en preprod</button><span class="muted small">Una tx de Capital por empresa con superávit, firmada con su billetera demo.</span>';
    actions.querySelector("#bal-run")!.addEventListener("click", () => void runBalancer(plans, treasuryStart, balanced, actions, nameOf));
  }

  // Pool card
  out.append(
    el(
      "div",
      "step",
      `<div class="step-head"><span class="step-n">3</span><strong>Pool rotativo (tanda)</strong> ${SIMULATED}</div>
       <p>Cada empresa aporta ${money.format(contribution)} y el bote de ${money.format(pool.pot)} va a ${esc(nameOf(pool.receiver))} en la ronda ${round}. Es el diseño de <code>spec/anillo.md</code>: no hay validador ni transacción.</p>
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
  const status = el("div", "muted small", "Armando las tx de Capital…");
  actions.append(status);
  try {
    const [{ live, provider, builder }, record, state] = await Promise.all([chain(), preprodRecord(), refresh()]);
    const steps: TopologyStep[] = plans.map((plan) => ({
      kind: "balancer",
      onChain: true,
      ledger: "mandates",
      reason: `${nameOf(plan.source)} reparte ${plan.total}`,
      capital: [{ source: plan.source, total: plan.total, split: plan.split }],
      transfers: plan.transfers,
      before,
      after,
      moved: plan.total,
    }));
    const selection: Selection = { instruction: { kind: "balancer" }, steps, narrative: [] };
    const results = await live.executeSelection({ builder, provider, record, state: state as LiveState, selection });
    const hashes = results.flatMap((item) => item.txHashes);
    const failed = results.find((item) => item.error);
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const fresh = await refresh();
    const now = live.mandateBalances(fresh);
    status.innerHTML = `${failed ? `<p class="neg">${esc(failed.error ?? "")}</p>` : ""}${hashes.map((hash) => txLink(hash, hash)).join("<br>")}<h4>Mandatos en preprod, antes y después</h4>${compareTable(before, now, nameOf)}`;
  } catch (error) {
    status.className = "neg";
    status.textContent = errorText(error);
  }
}
