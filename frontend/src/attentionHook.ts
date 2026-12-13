// Feeds the attention queue from the demo API's stream: a "rejected" event (the
// server's pre-flight refused a move) or a "round" event (the admission gate
// left a company out, or the adaptive planner settled without it).

import { lang } from "./i18n.js";
import { setActHook } from "./api.js";
import { add, legOf } from "./queue.js";

const L = (en: string, es: string) => (lang() === "es" ? es : en);
const cap = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);

setActHook((event, request) => {
  if (event.type === "rejected" && request.action !== "rerun") {
    const move = request.action === "capital" ? request.moves.find((m) => m.source === event.mandate) : undefined;
    add({
      kind: request.action === "agent" ? "round" : "capital",
      title: request.action === "agent" ? L("Agent: ", "Agente: ") + (request.instruction ?? L("you choose", "elegí vos")) : L("Capital from ", "Capital de ") + cap(event.mandate),
      mandate: event.mandate,
      request: request.action === "capital" && move ? { action: "capital", moves: [move] } : request.action === "agent" ? { action: "agent", instruction: request.instruction ?? "" } : { action: "none" },
      legs: [legOf(cap(event.mandate) + (move ? " · " + move.total + " mock" : ""), event.mandate, event.rejections)],
    });
  }
  if (event.type === "round" && event.excluded.length && request.action === "rerun") {
    const kept = event.legs.map((l) => cap(l.debtor) + "→" + cap(l.creditor) + " " + l.amount).join(", ") || "—";
    for (const company of event.excluded) {
      const a = event.admissions?.find((x) => x.company === company);
      add({
        kind: "round",
        title: (event.phase === "admission" ? L("Amend mandate to join the round: ", "Enmendar el mandato para entrar a la ronda: ") : L("Round shrunk, leg failed: ", "La ronda se achicó, falló la pata de: ")) + cap(company),
        mandate: company,
        request: { action: "none" },
        legs: [legOf(cap(company) + (a ? L(" (net ", " (neto ") + a.netOut + ")" : ""), company, a?.rejections ?? [{ code: "CONTENTION", detail: event.note ?? "" }])],
        note: L("The rest of the round went ahead: ", "El resto de la ronda siguió: ") + kept,
      });
    }
  }
});
