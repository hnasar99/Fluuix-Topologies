// Ask the agent: an instruction in English or Spanish, a deterministic parser
// and topology selector, the mandate checks, and the transactions it sends.

import type { LiveState } from "../../off-chain/src/liveState.js";
import { checkCapital, type Selection, type TopologyStep } from "../../off-chain/src/topologies.js";
import { act } from "./api.js";
import { classifyMove } from "../../off-chain/src/attention.js";
import { add, legOf } from "./queue.js";
import { lang, t, type Key } from "./i18n.js";
import { chain, connected, preprodRecord, refresh } from "./net.js";
import { applyEvent, planWithViews, viewHtml, type PlanState } from "./utxoview.js";
import { badge, compareTable, el, errorText, esc, money, ON_CHAIN, SIMULATED, txLink } from "./ui.js";

const KIND_LABEL: Record<TopologyStep["kind"], Key> = {
  netting: "agent.kind.netting",
  balancer: "agent.kind.balancer",
  split: "agent.kind.split",
  pool: "agent.kind.pool",
};

export function renderAgent(root: HTMLElement): void {
  root.innerHTML = "";
  const card = el(
    "section",
    "card agent",
    `<div class="card-head"><h2>${t("agent.title")}</h2>${badge(t("agent.badge"), "muted")}</div>
     <p class="lead">${t("agent.lead")}</p>
     <form id="ask" class="ask"><input id="instruction" autocomplete="off" placeholder="${esc(t("agent.placeholder"))}" /><button type="submit">${t("agent.plan")}</button></form>
     <div class="chips">${t("agent.examples").split("|").map((text) => `<button type="button" class="chip">${esc(text)}</button>`).join("")}</div>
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
  if (!connected) planBox.innerHTML = `<p class="neg">${t("agent.offline")}</p>`;
}

async function plan(instruction: string, box: HTMLElement): Promise<void> {
  box.innerHTML = `<p class="muted">${t("live.reading")}</p>`;
  try {
    const [{ live }, record, state] = await Promise.all([chain(), preprodRecord(), refresh()]);
    const { limitsOf } = await import("../../off-chain/src/capital.js");
    const selection = live.selectOnLive(state, record, instruction, lang());
    const nameOf = (id: string) => state.companies.find((item) => item.id === id)?.short ?? id;
    const limits = state.companies.filter((c) => c.mandate).map((c) => limitsOf(c.mandate!, record.mandates, Date.now()));
    box.innerHTML = "";
    box.append(el("div", "decision", `<h3>${t("agent.decision")}</h3><ol>${selection.narrative.map((line) => `<li>${esc(line)}</li>`).join("")}</ol>`));
    selection.steps.forEach((step, index) => {
      const checks = (step.capital ?? []).flatMap((move) =>
        checkCapital(limits.find((item) => item.id === move.source), move.total, move.split, nameOf, lang()),
      );
      box.append(
        el(
          "div",
          "step",
          `<div class="step-head"><span class="step-n">${index + 1}</span><strong>${t(KIND_LABEL[step.kind])}</strong> ${step.onChain ? ON_CHAIN() : SIMULATED()}${step.blocked ? " " + badge(t("agent.blocked"), "warn") : ""}<span class="tx" id="tx-${index}"></span></div>
           <p>${esc(step.reason)}</p>
           ${checks.length ? `<ul class="checks">${checks.map((c) => `<li class="${c.ok ? "ok" : "bad"}"><b>${c.ok ? "✓" : "✗"} ${esc(c.label)}</b> ${esc(c.detail)}</li>`).join("")}</ul>` : ""}
           <p class="muted small">${t("agent.engine", { ledger: t(step.ledger === "wallets" ? "agent.ledger.wallets" : "agent.ledger.mandates"), moved: money.format(step.moved) })}${step.avoided ? t("agent.avoids", { n: money.format(step.avoided) }) : ""}</p>
           ${compareTable(step.before, step.after, nameOf)}`,
        ),
      );
    });
    // Blocked by a mandate: the step goes to the attention queue with its reason codes, instead of failing silently.
    const blocked = selection.steps.filter((step) => step.blocked && step.capital?.length);
    if (blocked.length) {
      const live = state.companies.filter((c) => c.mandate).map((c) => ({ id: c.id, hash: c.mandate!.hash, terms: c.mandate!.terms, hold: c.mandate!.hold }));
      const legs = selection.steps.map((step) => {
        const move = step.capital?.[0];
        const rejections = step.blocked && move ? classifyMove(live, record.mandates, move, Date.now()) : [];
        return legOf(t(KIND_LABEL[step.kind]) + (move ? " · " + nameOf(move.source) + " " + move.total : ""), move?.source, rejections);
      });
      const moves = blocked.flatMap((step) => step.capital!);
      add({
        kind: selection.steps.length > 1 ? "round" : "capital",
        title: (lang() === "es" ? "Agente: " : "Agent: ") + (instruction || (lang() === "es" ? "elegí vos" : "you choose")),
        mandate: moves[0]!.source,
        request: selection.steps.length > 1 ? { action: "agent", instruction } : { action: "capital", moves },
        legs,
      });
      box.append(el("p", "neg", lang() === "es" ? 'El mandato bloquea un paso: quedó en <a href="#mandatos">Requiere atención</a> con el motivo y la enmienda que hace falta.' : 'A mandate blocks a step: it is in <a href="#mandatos">Needs attention</a> with the reason and the amendment it needs.'));
    }
    if (selection.steps.some((step) => step.onChain && !step.blocked)) {
      const actions = el("div", "actions", `<button id="run" type="button">${t("agent.run")}</button><span class="muted small">${t("agent.runNote")}</span>`);
      box.append(actions);
      actions.querySelector("#run")!.addEventListener("click", () => void execute(instruction, selection, state, box, actions));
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

async function execute(instruction: string, selection: Selection, state: LiveState, box: HTMLElement, actions: HTMLElement): Promise<void> {
  const button = actions.querySelector<HTMLButtonElement>("#run")!;
  button.disabled = true;
  const status = el("p", "muted", t("agent.signing"));
  actions.append(status);
  const nameOf = (id: string) => state.companies.find((item) => item.id === id)?.short ?? id;
  try {
    const before = snapshot(state);
    // The server runs the same selector on the state it reads, rechecks the
    // mandate caps and the allowlist, signs and submits.
    let plan: PlanState | undefined;
    const planBox = el("div", "plan-box");
    actions.append(planBox);
    const done = await act({ action: "agent", instruction, lang: lang() }, (event) => {
      if (event.type === "batches" || event.type === "tx" || event.type === "batch") {
        plan = applyEvent(plan, event);
        planBox.innerHTML = planWithViews(plan);
      }
      if (event.type !== "step") return;
      const slot = box.querySelector(`#tx-${event.index}`);
      if (!slot) return;
      if (event.status === "building") slot.innerHTML = badge(t("agent.sending"), "muted");
      if (event.status === "confirmed" && event.txHash) slot.innerHTML = `${badge(t("agent.confirmed"), "ok")} ${txLink(event.txHash)}`;
      if (event.status === "failed") slot.innerHTML = badge(t("agent.failed"), "warn");
      if (event.status === "skipped") slot.innerHTML = badge(t(event.note === "Simulación" ? "agent.skipped.sim" : "agent.skipped.blocked"), "muted");
    });
    void selection;
    status.textContent = t("agent.rereading");
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const after = snapshot(await refresh());
    const hashes = done.txHashes;
    box.append(
      el(
        "div",
        "result",
        `<h3>${t("agent.result")}</h3>
         ${done.error ? `<p class="neg">${esc(done.error)}</p>` : ""}
         <p>${hashes.length ? hashes.map((hash) => txLink(hash, hash) + viewHtml(hash)).join("") : t("agent.noTx")}</p>
         <div class="two"><div><h4>${t("agent.walletsMock")}</h4>${compareTable(before.wallets, after.wallets, nameOf)}</div>
         <div><h4>${t("agent.mandatesMock")}</h4>${compareTable(before.mandates, after.mandates, nameOf)}</div></div>`,
      ),
    );
    status.textContent = done.error ? t("agent.doneErr") : t("agent.done");
    if (done.error) retry(instruction, selection, state, box, actions, button);
  } catch (error) {
    status.className = "neg";
    status.textContent = errorText(error);
    retry(instruction, selection, state, box, actions, button);
  }
}

/** A failed run can be sent again: the server plans on the live state, so steps that already landed are not repeated. */
function retry(instruction: string, selection: Selection, state: LiveState, box: HTMLElement, actions: HTMLElement, button: HTMLButtonElement): void {
  button.disabled = false;
  button.textContent = t("agent.retry");
  actions.querySelector(".retry-note")?.remove();
  actions.append(el("p", "muted small retry-note", t("agent.retryNote")));
  const fresh = button.cloneNode(true) as HTMLButtonElement;
  button.replaceWith(fresh);
  fresh.addEventListener("click", () => {
    actions.querySelector(".retry-note")?.remove();
    void execute(instruction, selection, state, box, actions);
  });
}
