// Mandates: the live terms of each mandate, the attention queue
// ("Needs attention"), deliberate rejections for the demo, and the owner's
// amendments (templates or the queue's proposal), signed with the Owner
// redeemer by the demo API. Preprod testnet · mock token · synthetic data.

import {
  amendedTerms,
  blockingLegs,
  classifyMove,
  coherent,
  DAY,
  diffTerms,
  HOUR,
  onlyDiscard,
  periodName,
  reason,
  TEMPLATES,
  templateChange,
  type AmendChange,
  type QueueItem,
  type Rejection,
  type TemplateId,
} from "../../off-chain/src/attention.js";
import type { LiveState } from "../../off-chain/src/liveState.js";
import { admitRound } from "../../off-chain/src/rounds.js";
import { proposalChange, proposeMandate, SYNTHETIC_FLOWS } from "../../off-chain/src/mandateProposer.js";
import { act } from "./api.js";
import { lang } from "./i18n.js";
import { connected, onLive, preprodRecord, refresh, type PreprodFile } from "./net.js";
import { add, clearClosed, items, legOf, onQueue, patch } from "./queue.js";
import { badge, dateTime, el, errorText, esc, money, short, txLink } from "./ui.js";

const L = (en: string, es: string) => (lang() === "es" ? es : en);
const cap = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);
const RING = [
  { debtor: "andes", creditor: "sur", amount: 100 },
  { debtor: "sur", creditor: "pampeana", amount: 80 },
  { debtor: "pampeana", creditor: "andes", amount: 70 },
];

const STATUS: Record<QueueItem["status"], [string, string, "warn" | "muted" | "ok" | "chain"]> = {
  on_hold: ["On hold", "En espera", "warn"],
  amendment_requested: ["Amendment requested", "Enmienda pedida", "chain"],
  approved: ["Approved · amended", "Aprobada · enmendado", "ok"],
  rerun: ["Re-running", "Reintentando", "chain"],
  done: ["Done", "Listo", "ok"],
  discarded: ["Discarded", "Descartado", "muted"],
};

type Ctx = { record: PreprodFile; state: LiveState };

const big = (_: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);

/** Polls the live state until the mandate datum changes (the amendment is visible), up to about a minute. */
async function untilChanged(mandate: string, before: string): Promise<void> {
  for (let i = 0; i < 12; i++) {
    const state = await refresh();
    if (JSON.stringify(state.companies.find((c) => c.id === mandate)?.mandate?.terms, big) !== before) return;
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}

function views(state: LiveState) {
  return state.companies.filter((item) => item.mandate).map((item) => ({ id: item.id, hash: item.mandate!.hash, terms: item.mandate!.terms, hold: item.mandate!.hold }));
}

function hashName(record: PreprodFile) {
  return (hash: string) => {
    const m = record.mandates.find((item) => item.hash === hash);
    if (m) return cap(m.id);
    return hash === record.deployment.nettingHash ? "netting" : short(hash);
  };
}

const reasonLine = (r: Rejection) => {
  const info = reason(r.code)[lang()];
  return '<li><code>' + r.code + "</code> <b>" + esc(info.label) + "</b> " + (r.detail ? '<span class="muted">(' + esc(r.detail) + ")</span>" : "") + '<div class="small">' + esc(info.explain) + " → " + esc(info.fix) + "</div></li>";
};

export function renderMandates(root: HTMLElement): void {
  root.innerHTML = "";
  if (!connected) {
    root.append(el("div", "card empty", "<p>" + L("Not connected to preprod.", "Sin conexión a preprod.") + "</p>"));
    return;
  }
  const grid = el("div", "grid live-grid");
  grid.append(
    el("section", "card span3", '<div class="card-head"><h2>' + L("Mandates: current terms", "Mandatos: términos vigentes") + '</h2><span class="muted">' + L("read from the datum on preprod · mock token", "leídos del datum en preprod · token mock") + '</span></div><div id="m-terms"><p class="muted">…</p></div>'),
    el("section", "card span3 attention", '<div class="card-head"><h2>' + L("Needs attention", "Requiere atención") + '</h2><span class="muted">' + L("Agents propose, the contract guarantees: what the mandate refuses waits here for the owner.", "Los agentes proponen, el contrato garantiza: lo que el mandato rechaza espera acá a la dueña.") + '</span></div><div id="m-queue"></div>'),
    el("section", "card span3", '<div class="card-head"><h2>' + L("Try a rejection", "Probá un rechazo") + '</h2><span class="muted">' + L("pre-flight only: nothing is submitted until you re-run", "solo pre-chequeo: no se envía nada hasta reintentar") + '</span></div><div id="m-try"></div>'),
    el("section", "card span3", '<div class="card-head"><h2>' + L("Round admission (netting 100 / 80 / 70)", "Admisión a la ronda (netting 100 / 80 / 70)") + '</h2><span class="muted">' + L("a company joins only if its mandate covers its net and outlives the round", "una empresa entra solo si su mandato cubre su neto y vence después de la ronda") + '</span></div><div id="m-round"></div>'),
    el("section", "card span3", '<div class="card-head"><h2>' + L("Amend a mandate (owner signs)", "Enmendar un mandato (firma la dueña)") + '</h2><span class="muted">' + L("templates the owner picks and adjusts · Owner redeemer · same NFT and address", "plantillas que la dueña elige y ajusta · redeemer Owner · mismo NFT y dirección") + '</span></div><div id="m-amend"></div>'),
    el("section", "card span3", '<div class="card-head"><h2>' + L("Mandate creation agent", "Agente creador de mandatos") + '</h2><span class="muted">' + L("proposes terms from payment flows · synthetic data · owner approves", "propone términos a partir de los flujos de pago · datos sintéticos · aprueba la dueña") + '</span></div><div id="m-creator"></div>'),
  );
  root.append(grid);
  let ctx: Ctx | null = null;
  const paint = () => {
    if (!ctx || !root.querySelector("#m-terms")) return;
    renderTerms(root.querySelector("#m-terms")!, ctx);
    renderQueue(root.querySelector("#m-queue")!, ctx, reload);
    renderRound(root.querySelector("#m-round")!, ctx);
  };
  const reload = async () => {
    const [record, state] = await Promise.all([preprodRecord(), refresh()]);
    ctx = { record, state };
    paint();
  };
  void Promise.all([preprodRecord(), refresh()])
    .then(([record, state]) => {
      ctx = { record, state };
      paint();
      renderTry(root.querySelector("#m-try")!, () => ctx!);
      renderAmend(root.querySelector("#m-amend")!, () => ctx!, reload);
      renderCreator(root.querySelector("#m-creator")!, () => ctx!, reload);
    })
    .catch((error) => {
      root.querySelector("#m-terms")!.innerHTML = '<p class="neg">' + esc(errorText(error)) + "</p>";
    });
  const stopLive = onLive((state) => {
    if (!root.querySelector("#m-terms")) return stopLive();
    if (ctx) {
      ctx = { ...ctx, state };
      paint();
    }
  });
  const stopQueue = onQueue(() => {
    if (!root.querySelector("#m-queue")) return stopQueue();
    paint();
  });
}

function renderTerms(box: Element, { record, state }: Ctx): void {
  const name = hashName(record);
  const rows = state.companies
    .filter((c) => c.mandate)
    .map((c) => {
      const m = c.mandate!;
      const t = m.terms;
      const now = Date.now();
      const rolled = t.periodLength > 0n && BigInt(now) >= t.periodStart + t.periodLength;
      const spent = rolled ? 0n : t.spentInPeriod;
      const resets = t.periodLength > 0n ? (rolled ? L("new period on next spend", "período nuevo en el próximo gasto") : L("resets ", "se reinicia ") + dateTime(Number(t.periodStart + t.periodLength))) : L("never resets", "no se reinicia");
      const expired = Number(t.expiry) <= now;
      const state = t.revoked ? badge(L("revoked", "revocado"), "warn") : expired ? badge(L("expired", "vencido"), "warn") : badge(L("active", "vigente"), "ok");
      return (
        "<tr><th>" + esc(c.short) + " " + state + '<div class="addr">' + money.format(m.hold) + " mock " + L("on the NFT output", "en la salida del NFT") + "</div></th>" +
        '<td><div class="addr">owner <code>' + short(t.owner) + "</code></div><div class=\"addr\">agent <code>" + short(t.agent) + "</code></div></td>" +
        '<td class="num">' + money.format(t.maxAmountPerTx) + "</td>" +
        '<td class="num">' + money.format(spent) + " / " + money.format(t.maxAmountPerPeriod) + '<div class="addr">' + periodName(t.periodLength) + " · " + esc(resets) + "</div></td>" +
        "<td>" + dateTime(Number(t.expiry)) + "</td>" +
        "<td>" + esc(t.allowedScripts.map(name).join(", ")) + (t.canSettleNetting ? " " + badge(L("can settle netting", "puede liquidar netting"), "muted") : "") + "</td></tr>"
      );
    })
    .join("");
  box.innerHTML =
    '<table class="data"><thead><tr><th>' + L("Mandate", "Mandato") + "</th><th>" + L("Keys", "Claves") + '</th><th class="num">' + L("Per-tx cap", "Tope por tx") + '</th><th class="num">' + L("Spent / per-period cap", "Gastado / tope del período") + "</th><th>" + L("Expiry", "Vencimiento") + "</th><th>" + L("Allowlist", "Allowlist") + "</th></tr></thead><tbody>" + rows + "</tbody></table>";
}

function changeText(record: PreprodFile, state: LiveState, mandate: string, change: AmendChange): string {
  const m = state.companies.find((c) => c.id === mandate)?.mandate;
  if (!m) return "";
  const next = amendedTerms(m.terms, coherent(m.terms, change), Date.now());
  const diff = diffTerms(m.terms, next, hashName(record));
  return diff.length ? '<ul class="diff">' + diff.map((d) => "<li><code>" + d.field + "</code> " + esc(d.from) + " → <b>" + esc(d.to) + "</b></li>").join("") + "</ul>" : '<p class="muted">' + L("No change: the mandate already allows it.", "Sin cambios: el mandato ya lo permite.") + "</p>";
}

function renderQueue(box: Element, ctx: Ctx, reload: () => Promise<void>): void {
  const list = items();
  if (!list.length) {
    box.innerHTML = '<p class="muted">' + L("Nothing waiting. Try a rejection below, or ask the agent for more than a mandate allows.", "Nada en espera. Probá un rechazo abajo, o pedile al agente más de lo que permite un mandato.") + "</p>";
    return;
  }
  box.innerHTML = "";
  for (const item of list) {
    const [en, es, kind] = STATUS[item.status];
    const blocking = blockingLegs(item);
    const legs = item.legs
      .map((leg) => '<li class="' + (leg.rejections.length ? "bad" : "ok") + '"><b>' + (leg.rejections.length ? "✗ " : "✓ ") + esc(leg.label) + "</b>" + (leg.rejections.length ? "<ul>" + leg.rejections.map(reasonLine).join("") + "</ul>" : "") + "</li>")
      .join("");
    const open = item.status !== "done" && item.status !== "discarded";
    const discardOnly = onlyDiscard(blocking.flatMap((leg) => leg.rejections));
    const card = el(
      "div",
      "q-item " + item.status,
      '<div class="step-head"><strong>' + esc(item.title) + "</strong> " + badge(L(en, es), kind) + (item.kind === "round" && blocking.length && open ? " " + badge(L("whole round on hold · blocked by ", "toda la ronda en espera · la bloquea ") + blocking.map((l) => l.label).join(", "), "warn") : "") + ' <span class="muted small">' + dateTime(item.createdAt) + "</span></div>" +
        '<ul class="checks">' + legs + "</ul>" +
        (item.proposal && (item.status === "on_hold" || item.status === "amendment_requested") && !discardOnly ? '<div class="proposal"><b>' + L("What is needed", "Qué hace falta") + ":</b> " + L("amend the mandate of ", "enmendar el mandato de ") + cap(item.proposal.mandate) + changeText(ctx.record, ctx.state, item.proposal.mandate, item.proposal.change) + "</div>" : "") +
        (discardOnly && open ? '<p class="muted small">' + L("No amendment can allow this: the allowlist never takes key addresses or unknown scripts. Discard it.", "Ninguna enmienda lo permite: la allowlist nunca acepta claves ni scripts desconocidos. Descartalo.") + "</p>" : "") +
        (item.note ? '<p class="small">' + esc(item.note) + "</p>" : "") +
        (item.txHashes.length ? '<p class="small">' + item.txHashes.map((h) => txLink(h)).join(" ") + "</p>" : "") +
        '<div class="actions q-actions"></div>',
    );
    const actions = card.querySelector<HTMLElement>(".q-actions")!;
    const button = (label: string, ghost: boolean, run: (b: HTMLButtonElement) => Promise<void> | void) => {
      const b = el("button", ghost ? "ghost" : "", esc(label)) as HTMLButtonElement;
      b.type = "button";
      b.addEventListener("click", async () => {
        actions.querySelectorAll("button").forEach((x) => ((x as HTMLButtonElement).disabled = true));
        try {
          await run(b);
        } catch (error) {
          patch(item.id, { note: errorText(error) });
        }
      });
      actions.append(b);
    };
    if (open && item.proposal && !discardOnly && item.status === "on_hold") button(L("Request amendment", "Pedir enmienda"), false, () => patch(item.id, { status: "amendment_requested", note: L("Proposed to the owner of ", "Propuesta a la dueña de ") + cap(item.proposal!.mandate) + "." }));
    if (open && item.proposal && !discardOnly && item.status === "amendment_requested")
      button(L("Approve & amend (owner signs)", "Aprobar y enmendar (firma la dueña)"), false, async () => {
        patch(item.id, { note: L("Owner signing the amendment on preprod…", "La dueña firma la enmienda en preprod…") });
        const before = JSON.stringify(ctx.state.companies.find((c) => c.id === item.proposal!.mandate)?.mandate?.terms, big);
        const done = await act({ action: "amend", mandate: item.proposal!.mandate, change: item.proposal!.change }, () => undefined, { label: L("Amend ", "Enmienda ") + cap(item.proposal!.mandate) });
        if (done.error) patch(item.id, { note: done.error });
        else {
          await untilChanged(item.proposal!.mandate, before);
          patch(item.id, { status: "approved", txHashes: done.txHashes, note: L("Mandate amended on preprod. Re-run the action.", "Mandato enmendado en preprod. Reintentá la acción.") });
        }
        await reload();
      });
    if (open && item.request.action !== "none" && !discardOnly)
      button(L("Re-run", "Reintentar"), item.status !== "approved", async () => {
        await reload();
        const fresh = ctx.state;
        // Re-check the condition on the fresh datum first.
        if (item.request.action === "capital") {
          let rejections = item.request.moves.flatMap((move) => classifyMove(views(fresh), ctx.record.mandates, move, Date.now()));
          for (let i = 0; rejections.length && item.status === "approved" && i < 6; i++) {
            // Just amended: the read side may lag a block.
            await new Promise((resolve) => setTimeout(resolve, 5000));
            const again = await refresh();
            rejections = item.request.moves.flatMap((move) => classifyMove(views(again), ctx.record.mandates, move, Date.now()));
          }
          if (rejections.length) {
            patch(item.id, { legs: [legOf(item.legs[0]?.label ?? item.title, item.mandate, rejections)], status: item.status === "approved" ? "on_hold" : item.status, note: L("Still refused by the mandate.", "El mandato lo sigue rechazando.") });
            return;
          }
        }
        if (item.kind === "round" && item.request.action === "agent") {
          // A round re-runs through the agent, which plans again on the live state.
        }
        patch(item.id, { status: "rerun", note: L("Submitting…", "Enviando…") });
        const done = await act(item.request as never, () => undefined, { label: L("Re-run: ", "Reintento: ") + item.title });
        if (done.error) patch(item.id, { status: "on_hold", note: done.error, txHashes: done.txHashes });
        else patch(item.id, { status: "done", note: L("Settled on preprod.", "Liquidado en preprod."), txHashes: done.txHashes, legs: item.legs.map((leg) => ({ ...leg, rejections: [] })) });
        await reload();
      });
    if (open) button(L("Discard", "Descartar"), true, () => patch(item.id, { status: "discarded" }));
    box.append(card);
  }
  const clear = el("button", "ghost", L("Clear done and discarded", "Limpiar listos y descartados")) as HTMLButtonElement;
  clear.addEventListener("click", () => clearClosed());
  box.append(clear);
}

function renderTry(box: Element, get: () => Ctx): void {
  box.innerHTML =
    '<div class="chips">' +
    '<button type="button" class="chip" data-try="cap">' + L("Over the per-tx cap: 150 from Pampeana → Sur", "Sobre el tope por tx: 150 de Pampeana → Sur") + "</button>" +
    '<button type="button" class="chip" data-try="key">' + L("Pay a key address (not allowlisted): 10 from Andes", "Pagar a una dirección de clave (fuera de la allowlist): 10 de Andes") + "</button>" +
    '<button type="button" class="chip" data-try="script">' + L("Pay an unknown script: 10 from Sur", "Pagar a un script desconocido: 10 de Sur") + "</button>" +
    "</div><p class=\"muted small\" id=\"try-note\"></p>";
  const note = box.querySelector("#try-note")!;
  box.querySelectorAll<HTMLButtonElement>("[data-try]").forEach((b) =>
    b.addEventListener("click", () => {
      const { record, state } = get();
      const kind = b.dataset.try;
      const litoral = record.wallets.find((w) => w.id === "litoral")?.address ?? record.wallets[0]!.address;
      const move =
        kind === "cap"
          ? { source: "pampeana", total: 150, split: [{ to: "sur", pct: 100 }] }
          : kind === "key"
            ? { source: "andes", total: 10, split: [{ to: "key:" + litoral, pct: 100 }] }
            : { source: "sur", total: 10, split: [{ to: "script:" + "0f".repeat(28), pct: 100 }] };
      const rejections = classifyMove(views(state), record.mandates, move, Date.now());
      if (!rejections.length) {
        note.textContent = L("The mandate allows this right now (its cap was raised). Restore the demo defaults below to try again.", "El mandato hoy lo permite (subieron el tope). Restaurá los valores de la demo abajo para probar de nuevo.");
        return;
      }
      const target = kind === "cap" ? "Sur" : kind === "key" ? "addr " + short(litoral, 12, 4) : "script 0f0f…";
      add({
        kind: "capital",
        title: L("Capital ", "Capital ") + move.total + " " + cap(move.source) + " → " + target,
        mandate: move.source,
        request: kind === "cap" ? { action: "capital", moves: [move] } : { action: "none" },
        legs: [legOf(cap(move.source) + " → " + target + " · " + move.total + " mock", move.source, rejections)],
      });
      note.textContent = L("Refused by the pre-flight: added to Needs attention.", "Rechazado por el pre-chequeo: agregado a Requiere atención.");
    }),
  );
}

function renderRound(box: Element, { record, state }: Ctx): void {
  const now = Date.now();
  const plan = admitRound({ legs: RING, mandates: views(state), nettingHash: record.deployment.nettingHash, now, closeAt: now + 10 * 60_000 });
  const rows = plan.admissions
    .map((a) => "<li class=\"" + (a.admitted ? "ok" : "bad") + "\"><b>" + (a.admitted ? "✓ " : "✗ ") + cap(a.company) + "</b> " + L("net ", "neto ") + (a.netOut > 0 ? L("pays ", "paga ") + a.netOut : L("receives ", "recibe ") + -a.netOut) + (a.rejections.length ? "<ul>" + a.rejections.map(reasonLine).join("") + "</ul>" : "") + "</li>")
    .join("");
  box.innerHTML =
    '<ul class="checks">' + rows + "</ul>" +
    (plan.excluded.length
      ? '<p class="neg">' + L("Left out of this round: ", "Quedan fuera de esta ronda: ") + plan.excluded.map(cap).join(", ") + ". " + L("The round is recomputed without them and still settles: ", "La ronda se recalcula sin ellas y igual liquida: ") + (plan.legs.map((l) => cap(l.debtor) + "→" + cap(l.creditor) + " " + l.amount).join(", ") || "—") + '</p><button type="button" id="round-queue">' + L("Queue \"amend mandate to join the round\"", "Encolar \"enmendar el mandato para entrar a la ronda\"") + "</button>"
      : '<p class="muted small">' + L("Everyone is admitted. If a leg still fails when the round runs, the agent settles the rest without that company and only that leg goes to the queue (Run it again tab).", "Entran todas. Si una pata igual falla al correr la ronda, el agente liquida el resto sin esa empresa y solo esa pata va a la cola (pestaña Correrlo de nuevo).") + "</p>");
  box.querySelector("#round-queue")?.addEventListener("click", () => {
    for (const a of plan.admissions.filter((x) => !x.admitted && x.rejections.length)) {
      add({
        kind: "round",
        title: L("Amend mandate to join the round: ", "Enmendar el mandato para entrar a la ronda: ") + cap(a.company),
        mandate: a.company,
        request: { action: "none" },
        legs: [legOf(cap(a.company) + L(" (net ", " (neto ") + a.netOut + ")", a.company, a.rejections)],
      });
    }
  });
}

function renderAmend(box: Element, get: () => Ctx, reload: () => Promise<void>): void {
  const { record } = get();
  const ids = record.mandates.map((m) => m.id);
  box.innerHTML =
    '<form class="amend-form"><label>' + L("Mandate", "Mandato") + ' <select name="mandate">' + ids.map((id) => '<option value="' + id + '">' + cap(id) + "</option>").join("") + "</select></label>" +
    '<label>' + L("Template", "Plantilla") + ' <select name="template">' + TEMPLATES.map((t) => '<option value="' + t.id + '">' + esc(t[lang()].name) + "</option>").join("") + "</select></label>" +
    '<p class="muted small" id="tpl-about"></p>' +
    '<label>' + L("Per-tx cap", "Tope por tx") + ' <input name="perTx" type="number" min="1" max="1000000" /></label>' +
    '<label>' + L("Per-period cap", "Tope del período") + ' <input name="perPeriod" type="number" min="1" max="1000000" /></label>' +
    '<label>' + L("Period", "Período") + ' <select name="period"><option value="' + HOUR + '">1h</option><option value="' + DAY + '">1d</option><option value="' + 7 * DAY + '">7d</option><option value="' + 30 * DAY + '">30d</option><option value="0">' + L("none", "sin reinicio") + "</option></select></label>" +
    '<fieldset><legend>' + L("Destinations (allowlist; the netting script always stays)", "Destinos (allowlist; el script de netting queda siempre)") + '</legend><span id="dests"></span></fieldset>' +
    '<div id="amend-diff"></div><div class="actions"><button type="submit">' + L("Approve & sign (owner)", "Aprobar y firmar (dueña)") + '</button><span class="muted small">' + L("Owner redeemer on preprod · only demo mandate scripts can be allowlisted, never key addresses", "Redeemer Owner en preprod · solo se pueden agregar scripts de mandatos demo, nunca claves") + '</span></div><p class="small" id="amend-out"></p></form>';
  const form = box.querySelector<HTMLFormElement>("form")!;
  const field = <T extends HTMLElement>(name: string) => form.querySelector<T>('[name="' + name + '"]')!;
  const fill = () => {
    const tpl = TEMPLATES.find((t) => t.id === field<HTMLSelectElement>("template").value)!;
    const self = field<HTMLSelectElement>("mandate").value;
    const ctx = { self, mandates: record.mandates, nettingHash: record.deployment.nettingHash, now: Date.now(), currentExpiry: 0n };
    const change = templateChange(tpl.id, {}, ctx);
    box.querySelector("#tpl-about")!.textContent = tpl[lang()].about;
    field<HTMLInputElement>("perTx").value = String(change.maxPerTx);
    field<HTMLInputElement>("perPeriod").value = String(change.maxPerPeriod);
    field<HTMLSelectElement>("period").value = String(change.periodLength);
    const allowed = change.allowedScripts ?? [];
    box.querySelector("#dests")!.innerHTML = record.mandates
      .filter((m) => m.id !== self)
      .map((m) => '<label class="inline"><input type="checkbox" value="' + m.id + '"' + (allowed.includes(m.hash) ? " checked" : "") + " /> " + cap(m.id) + "</label>")
      .join(" ");
    preview();
  };
  const current = (): { mandate: string; template: TemplateId; params: { perTx: number; perPeriod: number; periodLength: number; destinations: string[] } } => ({
    mandate: field<HTMLSelectElement>("mandate").value,
    template: field<HTMLSelectElement>("template").value as TemplateId,
    params: {
      perTx: Number(field<HTMLInputElement>("perTx").value),
      perPeriod: Number(field<HTMLInputElement>("perPeriod").value),
      periodLength: Number(field<HTMLSelectElement>("period").value),
      destinations: [...box.querySelectorAll<HTMLInputElement>("#dests input:checked")].map((i) => i.value),
    },
  });
  const preview = () => {
    const { state } = get();
    const c = current();
    const m = state.companies.find((x) => x.id === c.mandate)?.mandate;
    if (!m) return;
    const change = templateChange(c.template, c.params, { self: c.mandate, mandates: record.mandates, nettingHash: record.deployment.nettingHash, now: Date.now(), currentExpiry: m.terms.expiry });
    box.querySelector("#amend-diff")!.innerHTML = "<b>" + L("Proposed datum change", "Cambio propuesto del datum") + "</b>" + changeText(record, state, c.mandate, change);
  };
  form.addEventListener("change", (event) => {
    const name = (event.target as HTMLElement).getAttribute("name");
    if (name === "template" || name === "mandate") fill();
    else preview();
  });
  form.addEventListener("input", preview);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const out = box.querySelector("#amend-out")!;
    const button = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    button.disabled = true;
    out.textContent = L("Owner signing on preprod…", "La dueña firma en preprod…");
    try {
      const c = current();
      const before = JSON.stringify(get().state.companies.find((x) => x.id === c.mandate)?.mandate?.terms, big);
      const done = await act({ action: "amend", mandate: c.mandate, template: c.template, params: c.params }, () => undefined, { label: L("Amend ", "Enmienda ") + cap(c.mandate) });
      if (!done.error) await untilChanged(c.mandate, before);
      out.innerHTML = done.error ? '<span class="neg">' + esc(done.error) + "</span>" : L("Amended: ", "Enmendado: ") + done.txHashes.map((h) => txLink(h)).join(" ");
      await reload();
      preview();
    } catch (error) {
      out.innerHTML = '<span class="neg">' + esc(errorText(error)) + "</span>";
    } finally {
      button.disabled = false;
    }
  });
  fill();
}

function renderCreator(box: Element, get: () => Ctx, reload: () => Promise<void>): void {
  const { record } = get();
  const ids = record.mandates.map((m) => m.id);
  box.innerHTML =
    '<p class="muted small">' + L("Deterministic, no LLM: it reads the company's payment flows (last 28 days, synthetic data, mock token) and proposes terms with headroom. The owner approves; the same amend endpoint and checks apply.", "Determinístico, sin LLM: lee los flujos de pago de la empresa (últimos 28 días, datos sintéticos, token mock) y propone términos con margen. La dueña aprueba; aplican el mismo endpoint y los mismos chequeos.") + "</p>" +
    '<div class="chips">' + ids.map((id) => '<button type="button" class="chip" data-propose="' + id + '">' + L("Propose for ", "Proponer para ") + cap(id) + "</button>").join("") + '</div><div id="proposal"></div>';
  box.querySelectorAll<HTMLButtonElement>("[data-propose]").forEach((b) =>
    b.addEventListener("click", () => {
      const id = b.dataset.propose!;
      const { state } = get();
      const proposal = proposeMandate(id, SYNTHETIC_FLOWS, ids, cap);
      const change = proposalChange(proposal, { mandates: record.mandates, nettingHash: record.deployment.nettingHash, now: Date.now() });
      const out = box.querySelector("#proposal")!;
      out.innerHTML =
        "<h4>" + cap(id) + " " + badge(L("synthetic data", "datos sintéticos"), "sim") + "</h4><ul>" + proposal.rationale[lang()].map((line) => "<li>" + esc(line) + "</li>").join("") + "</ul>" +
        "<b>" + L("Proposed datum change", "Cambio propuesto del datum") + "</b>" + changeText(record, state, id, change) +
        '<div class="actions"><button type="button" id="approve-proposal">' + L("Approve & sign (owner)", "Aprobar y firmar (dueña)") + '</button><span class="small" id="proposal-out"></span></div>';
      out.querySelector("#approve-proposal")!.addEventListener("click", async (event) => {
        const button = event.currentTarget as HTMLButtonElement;
        button.disabled = true;
        const note = out.querySelector("#proposal-out")!;
        note.textContent = L("Owner signing on preprod…", "La dueña firma en preprod…");
        try {
          const before = JSON.stringify(get().state.companies.find((x) => x.id === id)?.mandate?.terms, big);
          const done = await act({ action: "amend", mandate: id, change }, () => undefined, { label: L("Proposed mandate ", "Mandato propuesto ") + cap(id) });
          if (!done.error) await untilChanged(id, before);
          note.innerHTML = done.error ? '<span class="neg">' + esc(done.error) + "</span>" : L("Applied: ", "Aplicado: ") + done.txHashes.map((h) => txLink(h)).join(" ");
          await reload();
        } catch (error) {
          note.innerHTML = '<span class="neg">' + esc(errorText(error)) + "</span>";
        } finally {
          button.disabled = false;
        }
      });
    }),
  );
}
