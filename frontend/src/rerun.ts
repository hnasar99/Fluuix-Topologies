// Re-correr el ejercicio: a fresh ring among the demo companies, registered on
// preprod (debtor and creditor sign each obligation) and settled in one tx.

import type { LiveState } from "../../off-chain/src/liveState.js";
import type { RerunEvent } from "../../off-chain/src/rerun.js";
import { DEMO_WALLETS } from "../../off-chain/src/demoWallets.js";
import { netDebtors } from "../../off-chain/src/topologies.js";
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
    `<div class="card-head"><h2>Re-correr el ejercicio</h2>${ON_CHAIN}</div>
     <p class="lead">Arma un anillo nuevo entre las empresas demo, registra cada obligación en preprod con las dos firmas (deudor y acreedor), espera la confirmación y liquida todo en una sola transacción de neteo. Las billeteras son de prueba y están publicadas en el repo; no hay CIP-30.</p>
     <form id="ring" class="ring">
       ${DEFAULT.map(
         (leg, index) => `<div class="leg"><span class="step-n">${index + 1}</span>
           <select name="debtor${index}">${options(leg.debtor)}</select><span class="arrow">debe a</span>
           <select name="creditor${index}">${options(leg.creditor)}</select>
           <input name="amount${index}" type="number" min="1" step="1" value="${leg.amount}" /><span class="muted">mock</span></div>`,
       ).join("")}
       <p id="ring-check" class="small"></p>
       <div class="actions"><button type="submit" data-settle="1">Registrar y liquidar</button><button type="submit" class="ghost" data-settle="0">Solo registrar (que lo netee el agente)</button></div>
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
    if (ring.some((leg) => leg.debtor === leg.creditor)) problem = "Una empresa no se puede deber a sí misma.";
    else if (ring.some((leg) => !(leg.amount > 0))) problem = "Los importes tienen que ser enteros positivos.";
    else if (netDebtors(ring).length !== 1) problem = "El lote tiene que dejar un solo deudor neto (por ejemplo 100 / 80 / 70).";
    const gross = ring.reduce((sum, leg) => sum + leg.amount, 0);
    const debtor = netDebtors(ring)[0];
    check.className = problem ? "small neg" : "small muted";
    check.textContent = problem || `Bruto ${money.format(gross)}. Deudor neto: ${nameOf(debtor ?? "")}. Solo se mueve su posición neta.`;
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
      check.textContent = "Sin conexión a preprod: completá frontend/.env.";
      return;
    }
    void run(ring, settle, form, card.querySelector<HTMLElement>("#timeline")!);
  });
}

type Row = { label: string; status: string; hash?: string };

async function run(ring: { debtor: string; creditor: string; amount: number }[], settle: boolean, form: HTMLFormElement, box: HTMLElement) {
  const buttons = form.querySelectorAll<HTMLButtonElement>("button");
  buttons.forEach((button) => (button.disabled = true));
  const rows: Row[] = [
    { label: "Leer saldos antes", status: "…" },
    ...ring.map((leg) => ({ label: `Alta ${nameOf(leg.debtor)} → ${nameOf(leg.creditor)} · ${leg.amount}`, status: "en espera" })),
    ...(settle ? [{ label: "Liquidación del anillo (withdraw-0 de neteo)", status: "en espera" }] : []),
    { label: "Leer saldos después", status: "en espera" },
  ];
  const paint = (extra = "") => {
    box.innerHTML = `<h3>Línea de tiempo</h3><ol class="timeline">${rows
      .map((row) => `<li class="${row.status === "confirmada" || row.status === "listo" ? "done" : row.status.startsWith("firmando") || row.status === "…" ? "busy" : row.status === "falló" ? "bad" : ""}"><span>${esc(row.label)}</span><span>${row.hash ? txLink(row.hash) + " " : ""}${badge(row.status, row.status === "confirmada" || row.status === "listo" ? "ok" : row.status === "falló" ? "warn" : "muted")}</span></li>`)
      .join("")}</ol>${extra}`;
  };
  paint();
  try {
    const [{ provider, builder, live }, record] = await Promise.all([chain(), preprodRecord()]);
    const { rerunRing } = await import("../../off-chain/src/rerun.js");
    const before = await refresh();
    rows[0]!.status = "listo";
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
        row.status = event.status === "building" ? "firmando (deudor + acreedor)…" : "confirmada";
        if (event.txHash) {
          row.hash = event.txHash;
          registered += 1;
        }
      } else {
        const row = rows[1 + ring.length]!;
        row.status = event.status === "building" ? `firmando (${nameOf(event.debtor ?? "")}, deudor neto)…` : "confirmada";
        if (event.txHash) row.hash = event.txHash;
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
    rows[rows.length - 1]!.status = "…";
    paint();
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const after = await refresh();
    rows[rows.length - 1]!.status = "listo";
    paint(balances(before, after) + (settle ? "" : '<p class="small">El anillo quedó abierto. Pasá a <a href="#agente">Pedile al agente</a> y pedile que elija la topología: lo va a netear.</p>'));
  } catch (error) {
    const row = rows.find((item) => item.status !== "confirmada" && item.status !== "listo");
    if (row) row.status = "falló";
    paint(`<p class="neg">${esc(errorText(error))}</p>`);
  } finally {
    buttons.forEach((button) => (button.disabled = false));
  }
}

function balances(before: LiveState, after: LiveState): string {
  const mock = (state: LiveState) => Object.fromEntries(state.companies.map((c) => [c.id, Number(c.mock)]));
  const tada = (state: LiveState) => Object.fromEntries(state.companies.map((c) => [c.id, Math.round(Number(c.lovelace) / 10_000) / 100]));
  return `<div class="two"><div><h4>Token mock</h4>${compareTable(mock(before), mock(after), nameOf)}</div><div><h4>tADA (fees y depósitos de UTxO)</h4>${compareTable(tada(before), tada(after), nameOf, "tADA")}</div></div><p class="muted small">El tADA solo paga fees y el depósito mínimo de cada UTxO. Las deudas se liquidan en el token mock.</p>`;
}
