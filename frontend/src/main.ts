import "./style.css";
import { onCodeChange, paintHints } from "./access.js";

import { renderAgent } from "./agent.js";
import { lang, setLang, t, type Key } from "./i18n.js";
import { renderLive } from "./live.js";
import { renderMandates } from "./mandates.js";
import { onQueue, openCount } from "./queue.js";
import "./attentionHook.js";
import { connected, lastState, onLive, startPolling } from "./net.js";
import { renderRadar } from "./radar.js";
import { renderRerun } from "./rerun.js";
import { mountRunning } from "./running.js";
import { renderTopologies } from "./topoview.js";
import { badge, time } from "./ui.js";
import { hybridOn, onHybrid, renderHybrid, setHybrid, toggleLabel } from "./hybrid.js";

const VIEWS: { id: string; label: Key; render: (root: HTMLElement) => void }[] = [
  { id: "vivo", label: "tab.live", render: renderLive },
  { id: "agente", label: "tab.agent", render: renderAgent },
  { id: "rerun", label: "tab.rerun", render: renderRerun },
  { id: "topologias", label: "tab.topologies", render: renderTopologies },
  { id: "mandatos", label: "tab.mandates", render: renderMandates },
  { id: "radar", label: "tab.radar", render: renderRadar },
];

/** The opt-in wallet tab (hybrid CIP-30 mode) appears only after "Connect wallet". */
const HYBRID_VIEW: { id: string; label: Key; render: (root: HTMLElement) => void } = { id: "billetera", label: "hy.tab", render: renderHybrid };
const views = () => (hybridOn() ? [...VIEWS, HYBRID_VIEW] : VIEWS);

const app = document.querySelector<HTMLElement>("#app");
if (!app) throw new Error("missing #app");

// ?lang=es or ?lang=en sets the language too (handy for links and screenshots).
const asked = new URLSearchParams(location.search).get("lang");
if (asked === "es" || asked === "en") setLang(asked);
document.documentElement.lang = lang();

function stampText(): string {
  const state = lastState();
  if (state) return t("status.last", { time: time(state.at) });
  return connected ? t("status.reading") : t("status.offline");
}

function shell(): void {
  document.title = `Fluuix Topologies — ${t("app.title")}`;
  app!.innerHTML = `
  <header class="banner">
    <div class="brand">
      <div class="eyebrow">Fluuix Topologies</div>
      <h1>${t("app.title")}</h1>
    </div>
    <div class="status">
      ${badge(t("badge.network"), "chain")}
      ${badge(t("badge.demo"), "muted")}
      <span id="last-read" class="last-read">${stampText()}</span>
      <button type="button" id="wallet-toggle" class="ghost">${toggleLabel()}</button>
      <div class="lang" role="group" aria-label="Language">
        <button type="button" data-lang="en" class="${lang() === "en" ? "on" : ""}">EN</button>
        <button type="button" data-lang="es" class="${lang() === "es" ? "on" : ""}">ES</button>
      </div>
    </div>
  </header>
  <nav class="tabs" role="tablist">${views().map((view) => `<a role="tab" href="#${view.id}" data-view="${view.id}">${t(view.label)}${view.id === "mandatos" ? '<span class="q-count" id="q-count"></span>' : ""}</a>`).join("")}</nav>
  <section id="running" class="running" aria-live="polite"></section>
  <main id="view"></main>
  <footer class="foot">${t("foot")}</footer>`;
  app!.querySelector<HTMLButtonElement>("#wallet-toggle")?.addEventListener("click", () => {
    setHybrid(true);
    location.hash = "#billetera";
  });
  app!.querySelectorAll<HTMLButtonElement>(".lang button").forEach((button) =>
    button.addEventListener("click", () => {
      setLang(button.dataset.lang === "es" ? "es" : "en");
      shell();
      paintCount();
      mountRunning();
      route();
    }),
  );
}

function route(): void {
  const id = location.hash.replace("#", "") || "vivo";
  const view = views().find((item) => item.id === id) ?? VIEWS[0]!;
  app!.querySelectorAll<HTMLAnchorElement>(".tabs a").forEach((tab) => tab.classList.toggle("active", tab.dataset.view === view.id));
  view.render(app!.querySelector<HTMLElement>("#view")!);
  paintHints();
  window.scrollTo({ top: 0 });
}

function paintCount(): void {
  const badge = document.querySelector("#q-count");
  const n = openCount();
  if (badge) badge.textContent = n ? " " + n : "";
}
onQueue(paintCount);
onHybrid(() => {
  shell();
  paintCount();
  mountRunning();
  route();
});

shell();
paintCount();
mountRunning();
window.addEventListener("hashchange", route);
route();
onLive(() => {
  const stamp = document.querySelector("#last-read");
  if (stamp) stamp.textContent = stampText();
});
startPolling(20_000);
// The "Read-only without access code" hint follows the action buttons as views re-render.
{
  const view = document.querySelector<HTMLElement>("#view")!;
  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      paintHints();
    });
  }).observe(view, { childList: true, subtree: true });
  onCodeChange(() => paintHints());
}
