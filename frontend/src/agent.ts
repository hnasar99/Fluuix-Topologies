// Pedile al agente: a Spanish instruction, a deterministic parser and topology
// selector, the mandate checks, and the transactions it sends on preprod.

import type { LiveState } from "../../off-chain/src/liveState.js";
import { checkCapital, type Selection, type TopologyStep } from "../../off-chain/src/topologies.js";
import { chain, connected, preprodRecord, refresh } from "./net.js";
import { badge, compareTable, el, errorText, esc, money, ON_CHAIN, SIMULATED, txLink } from "./ui.js";

const EXAMPLES = [
  "Elegí vos la topología",
  "Distribuí 40 de Andes: 50% a Sur y el resto a Pampeana",
  "Neteá lo que esté abierto",
  "Balanceá los mandatos",
  "Simulá el pool rotativo",
];

const KIND_LABEL: Record<TopologyStep["kind"], string> = {
  netting: "Netting",
  balancer: "Balancer (Capital)",
  split: "Reparto (Capital)",
  pool: "Pool rotativo",
};

export function renderAgent(root: HTMLElement): void {
  root.innerHTML = "";
  const card = el(
    "section",
    "card agent",
    `<div class="card-head"><h2>Pedile al agente</h2>${badge("parser determinístico · sin LLM", "muted")}</div>
     <p class="lead">El agente lee la red en vivo y decide: si hay un anillo cerrado lo netea, si quedan superávit y déficit rebalancea con <code>Capital</code> del mandato, y si le pedís un reparto lo hace. Los agentes proponen, el contrato garantiza.</p>
     <form id="ask" class="ask"><input id="instruction" autocomplete="off" placeholder="Ej.: Distribuí 40 de Andes: 50% a Sur y el resto a Pampeana" /><button type="submit">Planificar</button></form>
     <div class="chips">${EXAMPLES.map((text) => `<button type="button" class="chip">${esc(text)}</button>`).join("")}</div>
     <div id="plan"></div>`,
  );
  root.append(card);
  const input = card.querySelector<HTMLInputElement>("#instruction")!;
  const planBox = card.querySelector<HTMLElement>("#plan")!;
  card.querySelectorAll<HTMLButtonElement>(".chip").forEach((chip) =>
    chip.addEventListener("click", () => {
      input.value = chip.textContent ?? "";
      void plan(input.value, planBox);
    }),
  );
  card.querySelector("#ask")!.addEventListener("submit", (event) => {
    event.preventDefault();
    void plan(input.value, planBox);
  });
  if (!connected) planBox.innerHTML = '<p class="neg">Sin conexión a preprod: completá frontend/.env.</p>';
}

async function plan(instruction: string, box: HTMLElement): Promise<void> {
  box.innerHTML = '<p class="muted">Leyendo la red en preprod…</p>';
  try {
    const [{ live }, record, state] = await Promise.all([chain(), preprodRecord(), refresh()]);
    const { limitsOf } = await import("../../off-chain/src/capital.js");
    const selection = live.selectOnLive(state, record, instruction);
    const nameOf = (id: string) => state.companies.find((item) => item.id === id)?.short ?? id;
    const limits = state.companies.filter((c) => c.mandate).map((c) => limitsOf(c.mandate!, record.mandates, Date.now()));
    box.innerHTML = "";
    box.append(el("div", "decision", `<h3>Decisión</h3><ol>${selection.narrative.map((line) => `<li>${esc(line)}</li>`).join("")}</ol>`));
    selection.steps.forEach((step, index) => {
      const checks = (step.capital ?? []).flatMap((move) =>
        checkCapital(limits.find((item) => item.id === move.source), move.total, move.split, nameOf),
      );
      const stepBox = el(
        "div",
        "step",
        `<div class="step-head"><span class="step-n">${index + 1}</span><strong>${KIND_LABEL[step.kind]}</strong> ${step.onChain ? ON_CHAIN : SIMULATED}${step.blocked ? " " + badge("bloqueado por el mandato", "warn") : ""}<span class="tx" id="tx-${index}"></span></div>
         <p>${esc(step.reason)}</p>
         ${checks.length ? `<ul class="checks">${checks.map((c) => `<li class="${c.ok ? "ok" : "bad"}"><b>${c.ok ? "✓" : "✗"} ${esc(c.label)}</b> ${esc(c.detail)}</li>`).join("")}</ul>` : ""}
         <p class="muted small">Plan del motor · ${step.ledger === "wallets" ? "saldos de las billeteras demo" : "saldos de los mandatos"} · mueve ${money.format(step.moved)}${step.avoided ? ` · evita mover ${money.format(step.avoided)}` : ""}</p>
         ${compareTable(step.before, step.after, nameOf)}`,
      );
      box.append(stepBox);
    });
    const runnable = selection.steps.some((step) => step.onChain && !step.blocked);
    if (runnable) {
      const actions = el("div", "actions", `<button id="run" type="button">Ejecutar en preprod</button><span class="muted small">Firma con las billeteras demo publicadas (testnet, token mock).</span>`);
      box.append(actions);
      actions.querySelector("#run")!.addEventListener("click", () => void execute(selection, state, box, actions));
    }
  } catch (error) {
    box.innerHTML = `<p class="neg">${esc(errorText(error))}</p>`;
  }
}

function snapshot(state: LiveState) {
  return {
    wallets: Object.fromEntries(state.companies.map((c) => [c.id, Number(c.mock)])),
    mandates: Object.fromEntries(state.companies.filter((c) => c.mandate).map((c) => [c.id, Number(c.mandate!.total)])),
  };
}

async function execute(selection: Selection, state: LiveState, box: HTMLElement, actions: HTMLElement): Promise<void> {
  const button = actions.querySelector<HTMLButtonElement>("#run")!;
  button.disabled = true;
  const status = el("p", "muted", "Armando y firmando…");
  actions.append(status);
  const nameOf = (id: string) => state.companies.find((item) => item.id === id)?.short ?? id;
  try {
    const [{ live, provider, builder }, record] = await Promise.all([chain(), preprodRecord()]);
    const before = snapshot(state);
    const results = await live.executeSelection({
      builder,
      provider,
      record,
      state,
      selection,
      onEvent: (event) => {
        const slot = box.querySelector(`#tx-${event.index}`);
        if (!slot) return;
        if (event.status === "building") slot.innerHTML = badge("firmando y enviando…", "muted");
        if (event.status === "confirmed" && event.txHash) slot.innerHTML = `${badge("confirmada", "ok")} ${txLink(event.txHash)}`;
        if (event.status === "failed") slot.innerHTML = badge("falló", "warn");
        if (event.status === "skipped") slot.innerHTML = badge(event.note ?? "omitido", "muted");
      },
    });
    const failed = results.find((item) => item.error);
    status.textContent = "Releyendo saldos en preprod…";
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const after = snapshot(await refresh());
    const hashes = results.flatMap((item) => item.txHashes);
    const result = el(
      "div",
      "result",
      `<h3>Resultado en preprod</h3>
       ${failed ? `<p class="neg">${esc(failed.error ?? "")}</p>` : ""}
       <p>${hashes.length ? hashes.map((hash) => txLink(hash, hash)).join("<br>") : "No se envió ninguna transacción."}</p>
       <div class="two"><div><h4>Billeteras demo (mock)</h4>${compareTable(before.wallets, after.wallets, nameOf)}</div>
       <div><h4>Mandatos (mock en el script)</h4>${compareTable(before.mandates, after.mandates, nameOf)}</div></div>`,
    );
    box.append(result);
    status.textContent = failed ? "Terminó con un error." : "Listo. Todo verificable en Cardanoscan.";
  } catch (error) {
    status.className = "neg";
    status.textContent = errorText(error);
  }
}
