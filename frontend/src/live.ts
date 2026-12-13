// Red en vivo: balances, mandates, open obligations and settlement history,
// read from preprod every 20 s. Every figure links to Cardanoscan.

import type { LiveState } from "../../off-chain/src/liveState.js";
import { drawGraph } from "./graph.js";
import { connected, history, onLive, preprodRecord, refresh, type HistoryItem, type PreprodFile } from "./net.js";
import { addrLink, ada, badge, dateTime, el, errorText, esc, money, policyLink, short, time, txLink, txUrl } from "./ui.js";

const KIND: Record<HistoryItem["kind"], string> = {
  settle: "Liquidación por neteo",
  register: "Alta de obligación",
  cancel: "Cancelación",
  capital: "Capital entre mandatos",
  other: "Otro",
};

export function renderLive(root: HTMLElement): void {
  root.innerHTML = "";
  if (!connected) {
    root.append(
      el(
        "div",
        "card empty",
        "<h2>Sin conexión a preprod</h2><p>Copiá <code>frontend/.env.example</code> a <code>frontend/.env</code> y completá la URL y el project id de Blockfrost (o Demeter). Después, <code>just frontend</code>.</p>",
      ),
    );
    return;
  }
  const top = el("div", "grid live-grid");
  const graphCard = el("section", "card span2", `<div class="card-head"><h2>Obligaciones abiertas</h2><span id="obl-count" class="muted"></span></div><div id="live-graph" class="graph-wrap"><p class="muted">Leyendo preprod…</p></div><div id="obl-list"></div>`);
  const companiesCard = el("section", "card", `<div class="card-head"><h2>Empresas</h2><span class="muted">billetera demo · tADA · mock</span></div><div id="companies"></div>`);
  const mandatesCard = el("section", "card span2", `<div class="card-head"><h2>Mandatos de agentes</h2><span class="muted">topes que hace cumplir agent_mandate</span></div><div id="mandates"></div>`);
  const contractsCard = el("section", "card", "<div class=\"card-head\"><h2>Contratos</h2></div><div id=\"contracts\"></div>");
  const historyCard = el("section", "card span3", `<div class="card-head"><h2>Historial on-chain</h2><span class="muted">netting (withdraw-0), altas y Capital</span></div><div id="history"><p class="muted">Leyendo…</p></div>`);
  top.append(graphCard, companiesCard, mandatesCard, contractsCard, historyCard);
  root.append(top);

  void preprodRecord().then((record) => {
    const contracts = root.querySelector("#contracts");
    if (!contracts) return;
    renderContracts(contracts, record);
    const paintHistory = () =>
      history(record)
        .then((items) => {
          const box = root.querySelector("#history");
          if (box) renderHistory(box, items, record);
        })
        .catch((error) => {
          const box = root.querySelector("#history");
          if (box) box.innerHTML = `<p class="neg">${esc(errorText(error))}</p>`;
        });
    void paintHistory();
    let lastAt = 0;
    const stop = onLive((state) => {
      if (!root.querySelector("#companies")) {
        stop();
        return;
      }
      renderState(root, state, record);
      if (state.at - lastAt > 19_000) {
        lastAt = state.at;
        void paintHistory();
      }
    });
    void refresh().catch((error) => {
      const box = root.querySelector("#live-graph");
      if (box) box.innerHTML = `<p class="neg">${esc(errorText(error))}</p>`;
    });
  });
}

function renderState(root: HTMLElement, state: LiveState, record: PreprodFile): void {
  const nameOf = (id: string) => state.companies.find((item) => item.id === id)?.short ?? short(id);
  const list = root.querySelector("#companies")!;
  list.innerHTML = `<table class="data"><thead><tr><th>Empresa</th><th class="num">tADA</th><th class="num">mock</th></tr></thead><tbody>${state.companies
    .map(
      (company) => `<tr>
        <th>${esc(company.short)}<div class="addr">${addrLink(company.address)}</div></th>
        <td class="num">${addrLink(company.address, ada(company.lovelace))}</td>
        <td class="num">${addrLink(company.address, money.format(company.mock))}</td>
      </tr>`,
    )
    .join("")}</tbody></table>`;

  const mandates = root.querySelector("#mandates")!;
  const withMandate = state.companies.filter((item) => item.mandate);
  mandates.innerHTML = withMandate.length
    ? `<table class="data"><thead><tr><th>Mandato</th><th class="num">mock en el script</th><th class="num">Tope por tx</th><th class="num">Gastado / tope período</th><th>Destinos permitidos</th><th>Estado</th></tr></thead><tbody>${withMandate
        .map((company) => {
          const m = company.mandate!;
          const allowed = m.terms.allowedScripts
            .map((hash) => record.mandates.find((item) => item.hash === hash)?.id ?? (hash === record.deployment.nettingHash ? "neteo" : short(hash)))
            .map((id) => (id === "neteo" ? "neteo" : nameOf(id)))
            .join(", ");
          const expired = Number(m.terms.expiry) <= Date.now();
          const status = m.terms.revoked ? badge("revocado", "warn") : expired ? badge("vencido", "warn") : badge(`vigente hasta ${dateTime(Number(m.terms.expiry))}`, "ok");
          return `<tr>
            <th>${esc(company.short)} <div class="addr">${policyLink(m.hash)} · ${txLink(m.utxo.input.txHash, "último UTxO")}</div></th>
            <td class="num">${addrLink(m.address, money.format(m.total))}<div class="addr">${money.format(m.hold)} en el UTxO del NFT</div></td>
            <td class="num">${money.format(m.terms.maxAmountPerTx)}</td>
            <td class="num">${money.format(m.terms.spentInPeriod)} / ${money.format(m.terms.maxAmountPerPeriod)}</td>
            <td>${esc(allowed)}</td>
            <td>${status}${m.terms.canSettleNetting ? " " + badge("puede liquidar", "muted") : ""}</td>
          </tr>`;
        })
        .join("")}</tbody></table>`
    : '<p class="muted">No hay mandatos en preprod.json.</p>';

  const open = state.obligations;
  root.querySelector("#obl-count")!.textContent = open.length
    ? `${open.length} abierta${open.length === 1 ? "" : "s"} en el script de obligaciones`
    : "ninguna abierta";
  const graph = root.querySelector("#live-graph")!;
  graph.innerHTML = "";
  graph.append(
    drawGraph(
      state.companies.map((company) => ({
        id: company.id,
        label: company.short,
        sub: `${money.format(company.mock)} mock`,
        href: `https://preprod.cardanoscan.io/address/${company.address}`,
      })),
      open
        .filter((item) => item.via !== "other")
        .map((item) => ({ from: item.debtor, to: item.creditor, amount: Number(item.amount), href: txUrl(item.txHash), hot: true })),
    ),
  );
  if (!open.length) {
    graph.append(el("p", "muted center", "No hay obligaciones abiertas ahora. En <a href=\"#rerun\">Re-correr</a> podés registrar un anillo y dejarlo abierto para que lo netee el agente."));
  }
  root.querySelector("#obl-list")!.innerHTML = open.length
    ? `<table class="data"><thead><tr><th>Deudor → acreedor</th><th class="num">Importe</th><th>Vence</th><th>NFT</th><th>Alta</th></tr></thead><tbody>${open
        .map(
          (item) => `<tr><th>${esc(nameOf(item.debtor))} → ${esc(nameOf(item.creditor))}${item.via === "mandate" ? " " + badge("mandatos", "muted") : ""}</th>
          <td class="num">${money.format(item.amount)}</td>
          <td>${dateTime(Number(item.due))}</td>
          <td>${policyLink(record.deployment.obligationPolicy, `<code>${short(item.nft.slice(56), 6, 4)}</code>`)}</td>
          <td>${txLink(item.txHash)}</td></tr>`,
        )
        .join("")}</tbody></table>`
    : "";
  const stamp = document.querySelector("#last-read");
  if (stamp) stamp.textContent = `última lectura ${time(state.at)} (ART)`;
}

function renderContracts(box: Element, record: PreprodFile): void {
  const d = record.deployment;
  const rows: [string, string][] = [
    ["Settings", `${policyLink(d.settingsPolicy)} · ${addrLink(d.settingsAddress)}`],
    ["Obligación (NFT)", `${policyLink(d.obligationPolicy)} · ${addrLink(d.obligationAddress)}`],
    ["Neteo (withdraw-0)", `<code>${short(d.nettingHash)}</code> · ${txLink(record.nettingTx, "registro")}`],
    ["Token mock", policyLink(d.mockPolicy, `<code>${short(d.mockPolicy)}</code> · MOCK`)],
    ["Fee tope", `${d.feeCapBps / 100}% · hasta ${d.maxParties} partes por lote`],
  ];
  box.innerHTML = `<dl class="kv">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>`;
}

function renderHistory(box: Element, items: HistoryItem[], record: PreprodFile): void {
  const nameOf = (raw: string) => {
    const [id, via] = raw.split(" ");
    const wallet = record.wallets.find((item) => item.id === id);
    const label = wallet ? id!.charAt(0).toUpperCase() + id!.slice(1) : id!;
    return `${label} <span class="muted">${via ?? ""}</span>`;
  };
  box.innerHTML = items.length
    ? `<table class="data"><thead><tr><th>Cuándo (ART)</th><th>Tipo</th><th>Movimientos de mock</th><th>Tx</th></tr></thead><tbody>${items
        .map(
          (item) => `<tr>
          <td>${item.time ? dateTime(item.time) : "—"}</td>
          <td>${KIND[item.kind]}${item.kind === "settle" ? ` <span class="muted">· ${item.obligations} NFT quemados</span>` : ""}${item.kind === "register" ? ` <span class="muted">· NFT minteado</span>` : ""}</td>
          <td class="deltas">${item.deltas.map((d) => `<span class="${d.mock > 0 ? "pos" : "neg"}">${nameOf(d.id)} ${d.mock > 0 ? "+" : ""}${money.format(d.mock)}</span>`).join(" ") || '<span class="muted">sin movimiento de mock</span>'}</td>
          <td>${txLink(item.hash)}</td></tr>`,
        )
        .join("")}</tbody></table>`
    : '<p class="muted">Sin transacciones.</p>';
}
