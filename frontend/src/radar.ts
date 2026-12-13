// Synthetic Radar: the five original panels over the synthetic book.

import { t } from "./i18n.js";
import { money } from "./ui.js";
import { COMPANIES, DEMO_RING, OBLIGATIONS, type Company } from "../../off-chain/src/demoData.js";
import { matchLiquidity, offersFromCash } from "../../off-chain/src/liquidity.js";
import {
  capitalEfficiency,
  classifyTopology,
  findCycles,
  grossVolume,
  netLiquidity,
  nettingEfficiency,
  packBatches,
  paymentPlan,
  positions,
} from "../../off-chain/src/radar.js";

const names = new Map(COMPANIES.map((company) => [company.id, company.name]));
const nameOf = (id: string) => names.get(id) ?? id;

const gross = grossVolume(OBLIGATIONS);
const net = netLiquidity(OBLIGATIONS);
const efficiency = nettingEfficiency(OBLIGATIONS);
const topology = classifyTopology(OBLIGATIONS);
const cycles = findCycles(OBLIGATIONS);
const plan = paymentPlan(DEMO_RING, 20);
const batches = packBatches(OBLIGATIONS, 8, 12);
const nets = positions(OBLIGATIONS);
const offers = offersFromCash(COMPANIES);
const matches = matchLiquidity(offers);

export function renderRadar(app: HTMLElement): void {
app.innerHTML = `
  <p class="lead">${t("radar.lead")}</p>
  <div class="grid">
    <section class="card">
      <h2>${t("radar.graph")}</h2>
      <div id="graph"></div>
    </section>
    <section class="card">
      <h2>${t("radar.liquidity")}</h2>
      <div class="metrics">
        <div class="metric"><span>${t("radar.gross")}</span><strong>${money.format(gross)}</strong></div>
        <div class="metric"><span>${t("radar.net")}</span><strong>${money.format(net)}</strong></div>
        <div class="metric"><span>${t("radar.eff")}</span><strong>${(efficiency * 100).toFixed(1)}%</strong></div>
        <div class="metric"><span>${t("radar.cap")}</span><strong>${capitalEfficiency(OBLIGATIONS).toFixed(1)}×</strong></div>
      </div>
      <div class="bar" title="${t("radar.barTitle")}">
        <i class="net" style="width:${(net / gross) * 100}%"></i>
        <i class="freed" style="width:${(1 - net / gross) * 100}%"></i>
      </div>
      <div class="metric"><span>${t("radar.topology")}</span><strong>${t(`radar.topo.${topology}`)}</strong></div>
      <p class="eyebrow" style="margin-top:18px">${t("radar.batch")}</p>
      <ul>
        ${DEMO_RING.map((item) => `<li>${nameOf(item.debtor)} → ${nameOf(item.creditor)} · ${money.format(item.amount)} · ${t("radar.due", { d: item.due })}</li>`).join("")}
      </ul>
      <div class="actions">
        <button id="settle" type="button">${t("radar.settle")}</button>
        <span id="status"></span>
      </div>
    </section>
    <section class="card">
      <h2>${t("radar.positions")}</h2>
      <ul>
        ${nets
          .map((row) => {
            const klass = row.net > 0 ? "pos" : row.net < 0 ? "neg" : "";
            const sign = row.net > 0 ? "+" : "";
            return `<li>${nameOf(row.id)} <span class="${klass}">${sign}${money.format(row.net)}</span></li>`;
          })
          .join("")}
      </ul>
    </section>
    <section class="card">
      <h2>${t("radar.cycles")}</h2>
      <p class="eyebrow">${t("radar.cyclesH")}</p>
      <ul>${cycles.map((cycle) => `<li>${cycle.map(nameOf).join(" → ")}</li>`).join("") || `<li>${t("radar.none")}</li>`}</ul>
      <p class="eyebrow" style="margin-top:14px">${t("radar.plan")}</p>
      <ul>
        ${plan.payments.map((item) => `<li>${t("radar.pays", { a: nameOf(item.from), n: money.format(item.amount), b: nameOf(item.to) })}</li>`).join("")}
        <li>${t("radar.fee", { n: money.format(plan.fee) })}</li>
      </ul>
      <p class="eyebrow" style="margin-top:14px">${t("radar.batches")}</p>
      <ul>
        ${batches
          .map(
            (batch, index) =>
              `<li>${t("radar.batchRow", { i: index + 1, o: batch.obligations.length, p: batch.parties.length, names: batch.parties.map(nameOf).join(", ") })}</li>`,
          )
          .join("")}
      </ul>
    </section>
    <section class="card wide" id="surplus-deficit">
      <h2>${t("radar.surplus")}</h2>
      <p class="eyebrow">${t("radar.surplusSub")}</p>
      <ul>
        ${offers
          .map((offer) => {
            const side = t(offer.side === "surplus" ? "radar.side.surplus" : "radar.side.deficit");
            const rate = t(offer.side === "surplus" ? "radar.rate.min" : "radar.rate.max");
            return `<li>${nameOf(offer.company)} · ${side} ${money.format(offer.amount)} · ${t("radar.days", { n: offer.termDays })} · ${rate} ${(offer.rateBps / 100).toFixed(1)}%</li>`;
          })
          .join("")}
      </ul>
      <p class="eyebrow" style="margin-top:14px">${t("radar.matches")}</p>
      <ul>
        ${matches
          .map(
            (match) =>
              `<li>${t("radar.lends", { a: nameOf(match.lender), n: money.format(match.amount), b: nameOf(match.borrower) })} · ${t("radar.days", { n: match.termDays })} · ${(match.rateBps / 100).toFixed(1)}%</li>`,
          )
          .join("")}
      </ul>
    </section>
  </div>
`;

app.querySelector("#graph")!.append(drawRadarGraph(COMPANIES, OBLIGATIONS));

app.querySelector("#settle")!.addEventListener("click", async () => {
  const button = document.querySelector("#settle") as HTMLButtonElement;
  const status = document.querySelector("#status")!;
  button.disabled = true;
  status.textContent = t("radar.building");
  try {
    if (!import.meta.env.DEV) {
      status.textContent = t("radar.publicDemo");
      return;
    }
    const response = await fetch("/deployment.json");
    const remote = false;
    const fallback = !response.ok && remote ? await fetch("/preprod.json") : null;
    const body = response.ok ? response : fallback;
    if (!body?.ok) {
      status.textContent = remote
        ? t("radar.noPreprod")
        : t("radar.noBatch");
      return;
    }
    const record = await body.json();
    // Devnet only: the in-browser signer is left out of the production bundle.
    const devnet = import.meta.env.DEV ? await import("./settle.js") : null;
    if (!devnet) return;
    const txHash = await devnet.settlePrepared(record);
    status.textContent = t("radar.settled", { h: txHash.slice(0, 16) });
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : String(error);
  } finally {
    button.disabled = false;
  }
});
}

function drawRadarGraph(companies: Company[], obligations: typeof OBLIGATIONS): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 640 460");
  const ringIds = new Set(DEMO_RING.flatMap((item) => [`${item.debtor}>${item.creditor}`]));
  const points = new Map(
    companies.map((company, index) => {
      const angle = (Math.PI * 2 * index) / companies.length - Math.PI / 2;
      return [company.id, { x: 320 + 250 * Math.cos(angle), y: 230 + 180 * Math.sin(angle), company }];
    }),
  );
  for (const item of obligations) {
    const from = points.get(item.debtor)!;
    const to = points.get(item.creditor)!;
    const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
    line.setAttribute("x1", String(from.x));
    line.setAttribute("y1", String(from.y));
    line.setAttribute("x2", String(to.x));
    line.setAttribute("y2", String(to.y));
    const onRing = ringIds.has(`${item.debtor}>${item.creditor}`);
    line.setAttribute("stroke", onRing ? "#e2c27a" : "#3d4a34");
    line.setAttribute("stroke-width", onRing ? "2.4" : "1");
    svg.append(line);
  }
  for (const point of points.values()) {
    const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    circle.setAttribute("cx", String(point.x));
    circle.setAttribute("cy", String(point.y));
    circle.setAttribute("r", "16");
    circle.setAttribute("fill", "#12160f");
    circle.setAttribute("stroke", "#d6a23a");
    svg.append(circle);
    const label = document.createElementNS("http://www.w3.org/2000/svg", "text");
    label.setAttribute("x", String(point.x));
    label.setAttribute("y", String(point.y + 32));
    label.setAttribute("text-anchor", "middle");
    label.setAttribute("fill", "#f3efe2");
    label.setAttribute("font-size", "11");
    label.textContent = point.company.name;
    svg.append(label);
  }
  return svg;
}
