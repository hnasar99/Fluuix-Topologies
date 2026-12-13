// Radar sintético: the five original panels over the synthetic book.

import { COMPANIES, DEMO_LABEL, DEMO_RING, OBLIGATIONS, type Company } from "../../off-chain/src/demoData.js";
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

const money = new Intl.NumberFormat("es-AR");
const names = new Map(COMPANIES.map((company) => [company.id, company.name]));
const nameOf = (id: string) => names.get(id) ?? id;
const topologyName = { ring: "anillo", star: "estrella", mesh: "malla" } as const;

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
  <p class="lead">Análisis del libro sintético del Radar: 12 empresas inventadas. ${DEMO_LABEL}. El botón liquida en preprod el anillo de preprod.json, si sigue abierto.</p>
  <div class="grid">
    <section class="card">
      <h2>Grafo de deudas</h2>
      <div id="graph"></div>
    </section>
    <section class="card">
      <h2>Liquidez</h2>
      <div class="metrics">
        <div class="metric"><span>Bruta</span><strong>${money.format(gross)}</strong></div>
        <div class="metric"><span>Neta a mover</span><strong>${money.format(net)}</strong></div>
        <div class="metric"><span>Eficiencia de neteo</span><strong>${(efficiency * 100).toFixed(1)}%</strong></div>
        <div class="metric"><span>Capital / liquidez</span><strong>${capitalEfficiency(OBLIGATIONS).toFixed(1)}×</strong></div>
      </div>
      <div class="bar" title="Ámbar: lo que igual hay que pagar. Verde: lo que el neteo evita mover.">
        <i class="net" style="width:${(net / gross) * 100}%"></i>
        <i class="freed" style="width:${(1 - net / gross) * 100}%"></i>
      </div>
      <div class="metric"><span>Topología</span><strong>${topologyName[topology]}</strong></div>
      <p class="eyebrow" style="margin-top:18px">Lote en cadena · anillo</p>
      <ul>
        ${DEMO_RING.map((item) => `<li>${nameOf(item.debtor)} → ${nameOf(item.creditor)} · ${money.format(item.amount)} · vence ${item.due}</li>`).join("")}
      </ul>
      <div class="actions">
        <button id="settle" type="button">Liquidar lote</button>
        <span id="status"></span>
      </div>
    </section>
    <section class="card">
      <h2>Posición neta</h2>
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
      <h2>Ciclos, plan y lotes</h2>
      <p class="eyebrow">Ciclos</p>
      <ul>${cycles.map((cycle) => `<li>${cycle.map(nameOf).join(" → ")}</li>`).join("") || "<li>Ninguno</li>"}</ul>
      <p class="eyebrow" style="margin-top:14px">Plan mínimo del anillo, tope 0,2%</p>
      <ul>
        ${plan.payments.map((item) => `<li>${nameOf(item.from)} paga ${money.format(item.amount)} a ${nameOf(item.to)}</li>`).join("")}
        <li>Fee de hipótesis: ${money.format(plan.fee)}</li>
      </ul>
      <p class="eyebrow" style="margin-top:14px">Lotes que entran en una transacción</p>
      <ul>
        ${batches
          .map(
            (batch, index) =>
              `<li>Lote ${index + 1}: ${batch.obligations.length} obligaciones, ${batch.parties.length} partes (${batch.parties.map(nameOf).join(", ")})</li>`,
          )
          .join("")}
      </ul>
    </section>
    <section class="card wide">
      <h2>Superávit y déficit</h2>
      <p class="eyebrow">Datos sintéticos · token mock · sin movimiento de fondos</p>
      <ul>
        ${offers
          .map((offer) => {
            const side = offer.side === "surplus" ? "superávit" : "déficit";
            const rate = offer.side === "surplus" ? "tasa mínima" : "tasa máxima";
            return `<li>${nameOf(offer.company)} · ${side} ${money.format(offer.amount)} · ${offer.termDays} días · ${rate} ${(offer.rateBps / 100).toFixed(1)}%</li>`;
          })
          .join("")}
      </ul>
      <p class="eyebrow" style="margin-top:14px">Cruces propuestos</p>
      <ul>
        ${matches
          .map(
            (match) =>
              `<li>${nameOf(match.lender)} presta ${money.format(match.amount)} a ${nameOf(match.borrower)} · ${match.termDays} días · ${(match.rateBps / 100).toFixed(1)}%</li>`,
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
  status.textContent = "Armando la liquidación…";
  try {
    const response = await fetch("/deployment.json");
    const remote = Boolean(
      (import.meta.env.VITE_BLOCKFROST_URL ?? "").trim() || (import.meta.env.VITE_BLOCKFROST_PROJECT_ID ?? "").trim(),
    );
    const fallback = !response.ok && remote ? await fetch("/preprod.json") : null;
    const body = response.ok ? response : fallback;
    if (!body?.ok) {
      status.textContent = remote
        ? "No está preprod.json. Hace falta el despliegue de preprod."
        : "No hay lote preparado. En una devnet: just demo";
      return;
    }
    const record = await body.json();
    const { settlePrepared } = await import("./settle.js");
    const txHash = await settlePrepared(record);
    status.textContent = `Liquidado ${txHash.slice(0, 16)}…`;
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
