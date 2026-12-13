import "./style.css";

import { renderAgent } from "./agent.js";
import { renderLive } from "./live.js";
import { connected, onLive, startPolling } from "./net.js";
import { renderRadar } from "./radar.js";
import { renderRerun } from "./rerun.js";
import { renderTopologies } from "./topoview.js";
import { badge, time } from "./ui.js";

const VIEWS = [
  { id: "vivo", label: "Red en vivo", render: renderLive },
  { id: "agente", label: "Pedile al agente", render: renderAgent },
  { id: "rerun", label: "Re-correr el ejercicio", render: renderRerun },
  { id: "topologias", label: "Topologías", render: renderTopologies },
  { id: "radar", label: "Radar sintético", render: renderRadar },
] as const;

const app = document.querySelector<HTMLElement>("#app");
if (!app) throw new Error("missing #app");

app.innerHTML = `
  <header class="banner">
    <div class="brand">
      <div class="eyebrow">Fluuix Topologies</div>
      <h1>Radar de red</h1>
    </div>
    <div class="status">
      ${badge("preprod · testnet · token mock", "chain")}
      ${badge("billeteras demo publicadas · datos de prueba", "muted")}
      <span id="last-read" class="last-read">${connected ? "leyendo preprod…" : "sin conexión a preprod"}</span>
    </div>
  </header>
  <nav class="tabs" role="tablist">${VIEWS.map((view) => `<a role="tab" href="#${view.id}" data-view="${view.id}">${view.label}</a>`).join("")}</nav>
  <main id="view"></main>
  <footer class="foot">Testnet preprod. El token mock no tiene valor. Las empresas son ficticias y las claves demo están publicadas en el repo. Los agentes proponen, el contrato garantiza.</footer>
`;

const viewRoot = app.querySelector<HTMLElement>("#view")!;

function route(): void {
  const id = location.hash.replace("#", "") || "vivo";
  const view = VIEWS.find((item) => item.id === id) ?? VIEWS[0];
  app!.querySelectorAll<HTMLAnchorElement>(".tabs a").forEach((tab) => tab.classList.toggle("active", tab.dataset.view === view.id));
  view.render(viewRoot);
  window.scrollTo({ top: 0 });
}

window.addEventListener("hashchange", route);
route();
onLive((state) => {
  const stamp = document.querySelector("#last-read");
  if (stamp) stamp.textContent = `última lectura ${time(state.at)} ART · cada 20 s`;
});
startPolling(20_000);
