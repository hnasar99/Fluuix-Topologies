// Live network: balances, mandates, open obligations and settlement history,
// read from preprod every 20 s. Every figure links to Cardanoscan.

import type { LiveState } from "../../off-chain/src/liveState.js";
import { drawGraph } from "./graph.js";
import { t, type Key } from "./i18n.js";
import { assetFormat, assetTicker, connected, history, onLive, preprodRecord, refresh, type HistoryItem, type PreprodFile } from "./net.js";
import { addrLink, ada, badge, dateTime, el, errorText, esc, money, policyLink, short, txLink, txUrl } from "./ui.js";
import { viewHtml } from "./utxoview.js";

const KIND: Record<HistoryItem["kind"], Key> = {
  settle: "live.kind.settle",
  register: "live.kind.register",
  cancel: "live.kind.cancel",
  capital: "live.kind.capital",
  other: "live.kind.other",
};

export function renderLive(root: HTMLElement): void {
  root.innerHTML = "";
  if (!connected) {
    root.append(el("div", "card empty", `<h2>${t("live.offline.title")}</h2><p>${t("live.offline.body")}</p>`));
    return;
  }
  const top = el("div", "grid live-grid");
  top.append(
    el("section", "card span2", `<div class="card-head"><h2>${t("live.obligations")}</h2><span id="obl-count" class="muted"></span></div><div id="live-graph" class="graph-wrap"><p class="muted">${t("live.reading")}</p></div><div id="obl-list"></div>`),
    el("section", "card", `<div class="card-head"><h2>${t("live.companies")}</h2><span class="muted">${t("live.companies.sub")}</span></div><div id="companies"></div>`),
    el("section", "card span2", `<div class="card-head"><h2>${t("live.mandates")}</h2><span class="muted">${t("live.mandates.sub")}</span></div><div id="mandates"></div>`),
    el("section", "card", `<div class="card-head"><h2>${t("live.contracts")}</h2></div><div id="contracts"></div>`),
    el("section", "card span3", `<div class="card-head"><h2>${t("live.history")}</h2><span class="muted">${t("live.history.sub")}</span></div><div id="history"><p class="muted">${t("live.reading")}</p></div>`),
  );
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
        if (lastAt) void paintHistory();
        lastAt = state.at;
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
  root.querySelector("#companies")!.innerHTML = `<table class="data"><thead><tr><th>${t("live.col.company")}</th><th class="num">tADA</th><th class="num">${esc(assetTicker())}</th></tr></thead><tbody>${state.companies
    .map(
      (company) => `<tr>
        <th>${esc(company.short)}<div class="addr">${addrLink(company.address)}</div></th>
        <td class="num">${addrLink(company.address, ada(company.lovelace))}</td>
        <td class="num">${addrLink(company.address, assetFormat(company.mock))}</td>
      </tr>`,
    )
    .join("")}</tbody></table>`;

  const withMandate = state.companies.filter((item) => item.mandate);
  root.querySelector("#mandates")!.innerHTML = withMandate.length
    ? `<table class="data"><thead><tr><th>${t("live.col.mandate")}</th><th class="num">${t("live.col.onScript")}</th><th class="num">${t("live.col.perTx")}</th><th class="num">${t("live.col.period")}</th><th>${t("live.col.allowed")}</th><th>${t("live.col.state")}</th></tr></thead><tbody>${withMandate
        .map((company) => {
          const m = company.mandate!;
          const allowed = m.terms.allowedScripts
            .map((hash) => {
              const target = record.mandates.find((item) => item.hash === hash);
              if (target) return nameOf(target.id);
              return hash === record.deployment.nettingHash ? t("live.netting") : short(hash);
            })
            .join(", ");
          const expired = Number(m.terms.expiry) <= Date.now();
          const status = m.terms.revoked
            ? badge(t("live.revoked"), "warn")
            : expired
              ? badge(t("live.expired"), "warn")
              : badge(t("live.validUntil", { date: dateTime(Number(m.terms.expiry)) }), "ok");
          return `<tr>
            <th>${esc(company.short)} <div class="addr">${policyLink(m.hash)} · ${txLink(m.utxo.input.txHash, t("live.lastUtxo"))}</div></th>
            <td class="num">${addrLink(m.address, assetFormat(m.total))}<div class="addr">${t("live.nftUtxo", { n: assetFormat(m.hold) })}</div></td>
            <td class="num">${assetFormat(m.terms.maxAmountPerTx)}</td>
            <td class="num">${assetFormat(m.terms.spentInPeriod)} / ${assetFormat(m.terms.maxAmountPerPeriod)}</td>
            <td>${esc(allowed)}</td>
            <td>${status}${m.terms.canSettleNetting ? " " + badge(t("live.canSettle"), "muted") : ""}</td>
          </tr>`;
        })
        .join("")}</tbody></table>`
    : `<p class="muted">${t("live.noMandates")}</p>`;

  const open = state.obligations;
  root.querySelector("#obl-count")!.textContent = open.length ? t("live.openCount", { n: open.length }) : t("live.noneOpen");
  const graph = root.querySelector("#live-graph")!;
  graph.innerHTML = "";
  graph.append(
    drawGraph(
      state.companies.map((company) => ({
        id: company.id,
        label: company.short,
        sub: `${assetFormat(company.mock)} ${assetTicker()}`,
        href: `https://preprod.cardanoscan.io/address/${company.address}`,
      })),
      open
        .filter((item) => item.via !== "other")
        .map((item) => ({ from: item.debtor, to: item.creditor, amount: Number(item.amount), href: txUrl(item.txHash), hot: true })),
    ),
  );
  if (!open.length) graph.append(el("p", "muted center", t("live.empty")));
  root.querySelector("#obl-list")!.innerHTML = open.length
    ? `<table class="data"><thead><tr><th>${t("live.col.pair")}</th><th class="num">${t("live.col.amount")}</th><th>${t("live.col.due")}</th><th>NFT</th><th>${t("live.col.reg")}</th></tr></thead><tbody>${open
        .map(
          (item) => `<tr><th>${esc(nameOf(item.debtor))} → ${esc(nameOf(item.creditor))}${item.via === "mandate" ? " " + badge(t("live.viaMandates"), "muted") : ""}</th>
          <td class="num">${assetFormat(item.amount)}</td>
          <td>${dateTime(Number(item.due))}</td>
          <td>${policyLink(record.deployment.obligationPolicy, `<code>${short(item.nft.slice(56), 6, 4)}</code>`)}</td>
          <td>${txLink(item.txHash)}${viewHtml(item.txHash)}</td></tr>`,
        )
        .join("")}</tbody></table>`
    : "";
}

function renderContracts(box: Element, record: PreprodFile): void {
  const d = record.deployment;
  const rows: [string, string][] = [
    [t("live.k.settings"), `${policyLink(d.settingsPolicy)} · ${addrLink(d.settingsAddress)}`],
    [t("live.k.obligation"), `${policyLink(d.obligationPolicy)} · ${addrLink(d.obligationAddress)}`],
    [t("live.k.netting"), `<code>${short(d.nettingHash)}</code> · ${txLink(record.nettingTx, t("live.registration"))}`],
    [t("live.k.mock"), policyLink(d.mockPolicy, `<code>${short(d.mockPolicy)}</code> · ${d.settlementTicker ? esc(d.settlementTicker) : "MOCK"}`)],
    [t("live.k.fee"), t("live.feeVal", { pct: d.feeCapBps / 100, n: d.maxParties })],
  ];
  box.innerHTML = `<dl class="kv">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>`;
}

function renderHistory(box: Element, items: HistoryItem[], record: PreprodFile): void {
  const nameOf = (raw: string) => {
    const [id, via] = raw.split(" ");
    const known = record.wallets.some((item) => item.id === id);
    const label = known ? id!.charAt(0).toUpperCase() + id!.slice(1) : id!;
    const viaText = via === "(mandato)" ? t("live.via.mandate") : via === "(billetera)" ? t("live.via.wallet") : "";
    return `${label} <span class="muted">${viaText}</span>`;
  };
  box.innerHTML = items.length
    ? `<table class="data"><thead><tr><th>${t("live.col.when")}</th><th>${t("live.col.type")}</th><th>${t("live.col.moves")}</th><th>Tx</th></tr></thead><tbody>${items
        .map(
          (item) => `<tr>
          <td>${item.time ? dateTime(item.time) : "—"}</td>
          <td>${t(KIND[item.kind])}${item.kind === "settle" ? ` <span class="muted">· ${t("live.burned", { n: item.obligations })}</span>` : ""}${item.kind === "register" ? ` <span class="muted">· ${t("live.minted")}</span>` : ""}</td>
          <td class="deltas">${item.deltas.map((d) => `<span class="${d.mock > 0 ? "pos" : "neg"}">${nameOf(d.id)} ${d.mock > 0 ? "+" : ""}${assetFormat(d.mock)}</span>`).join(" ") || `<span class="muted">${t("live.noMoves")}</span>`}</td>
          <td>${txLink(item.hash)}${viewHtml(item.hash)}</td></tr>`,
        )
        .join("")}</tbody></table>`
    : `<p class="muted">${t("live.noTxs")}</p>`;
}
