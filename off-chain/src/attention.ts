// Attention queue for mandate rejections. Browser-safe: no keys, no Node.
//
// Every condition under which agent_mandate (or the demo API in front of it)
// refuses an agent action has a code here, a plain explanation in English and
// Spanish, and a resolution: amend the mandate (the owner signs an Owner-redeemer
// transaction), wait (period reset, rate limit), re-run, or discard. The
// classifier runs the same checks as agent_mandate's capital_ok/accounted/active
// on the live datum before anything is submitted, so a refused action lands in
// the queue with its reason instead of failing at the node.

import type { MandateTerms } from "./mandate.js";

export type Resolution = "amend" | "wait" | "rerun" | "discard" | "reissue";

export type ReasonCode =
  | "MANDATE_MISSING"
  | "MANDATE_REVOKED"
  | "MANDATE_EXPIRED"
  | "DEST_KEY_ADDRESS"
  | "DEST_NOT_ALLOWLISTED"
  | "DEST_SELF"
  | "OVER_PER_TX"
  | "OVER_PER_PERIOD"
  | "INSUFFICIENT_BALANCE"
  | "INVALID_AMOUNT"
  | "INVALID_SPLIT"
  | "NETTING_NOT_PERMITTED"
  | "NETTING_NOT_ALLOWLISTED"
  | "MISSING_SIGNATURE"
  | "TERMS_TAMPERED"
  | "COUNTER_MISMATCH"
  | "NFT_VIOLATION"
  | "VALUE_NOT_CONSERVED"
  | "REGISTER_MOVES_FUNDS"
  | "VALIDITY_WINDOW"
  | "CONTENTION"
  | "SCRIPT_REJECTED"
  | "DEMO_POLICY_LIMIT"
  | "RATE_LIMITED"
  | "DAILY_CAP"
  | "SIGNING_DISABLED"
  | "ACCESS_CODE_REQUIRED";

export type Reason = {
  code: ReasonCode;
  /** Where the check lives: the validator, or the demo API in front of it. */
  source: "agent_mandate" | "ledger" | "demo_api";
  /** Detectable before submitting, from the live datum. */
  preflight: boolean;
  resolution: Resolution[];
  en: { label: string; explain: string; fix: string };
  es: { label: string; explain: string; fix: string };
};

const R = (
  code: ReasonCode,
  source: Reason["source"],
  preflight: boolean,
  resolution: Resolution[],
  en: [string, string, string],
  es: [string, string, string],
): Reason => ({
  code,
  source,
  preflight,
  resolution,
  en: { label: en[0], explain: en[1], fix: en[2] },
  es: { label: es[0], explain: es[1], fix: es[2] },
});

export const REASONS: Reason[] = [
  R("MANDATE_MISSING", "agent_mandate", true, ["reissue"], ["No mandate", "The company has no agent mandate on chain, so the agent has no authority at all.", "The owner opens (issues) a mandate."], ["Sin mandato", "La empresa no tiene mandato on-chain: el agente no tiene ninguna autoridad.", "La dueña emite un mandato."]),
  R("MANDATE_REVOKED", "agent_mandate", true, ["amend"], ["Mandate revoked", "The owner revoked the mandate; every agent action is refused.", "The owner un-revokes it (amend) or issues a new one."], ["Mandato revocado", "La dueña revocó el mandato; se rechaza toda acción del agente.", "La dueña lo reactiva (enmienda) o emite uno nuevo."]),
  R("MANDATE_EXPIRED", "agent_mandate", true, ["amend"], ["Mandate expired", "The transaction window ends after the mandate expiry.", "The owner extends the expiry (amend)."], ["Mandato vencido", "La ventana de la transacción termina después del vencimiento.", "La dueña extiende el vencimiento (enmienda)."]),
  R("DEST_KEY_ADDRESS", "agent_mandate", true, ["discard"], ["Pays a key address", "The agent may only pay scripts on the allowlist, never a key (wallet) address.", "Discard. Only the owner can pay a wallet directly; the allowlist never takes keys."], ["Paga a una dirección de clave", "El agente solo puede pagar a scripts de la allowlist, nunca a una billetera.", "Descartar. Solo la dueña puede pagar a una billetera; la allowlist no admite claves."]),
  R("DEST_NOT_ALLOWLISTED", "agent_mandate", true, ["amend", "discard"], ["Destination not allowlisted", "The destination script is not on the mandate's allowed_scripts.", "The owner adds the destination (only known mandate scripts), or discard."], ["Destino fuera de la allowlist", "El script de destino no está en allowed_scripts del mandato.", "La dueña agrega el destino (solo scripts de mandatos conocidos), o descartar."]),
  R("DEST_SELF", "agent_mandate", true, ["discard"], ["Pays itself", "A leg sends funds back to the same mandate.", "Discard and fix the split."], ["Se paga a sí mismo", "Una pata devuelve fondos al mismo mandato.", "Descartar y corregir el reparto."]),
  R("OVER_PER_TX", "agent_mandate", true, ["amend", "discard"], ["Over the per-tx cap", "The amount is above max_amount_per_tx.", "The owner raises the per-tx cap, or split the payment, or discard."], ["Supera el tope por tx", "El importe supera max_amount_per_tx.", "La dueña sube el tope por tx, o se parte el pago, o descartar."]),
  R("OVER_PER_PERIOD", "agent_mandate", true, ["wait", "amend", "discard"], ["Over the per-period cap", "spent_in_period plus this amount goes above max_amount_per_period.", "Wait for the period to reset, or the owner raises the period cap."], ["Supera el tope del período", "Lo gastado en el período más este importe supera max_amount_per_period.", "Esperar a que se reinicie el período, o la dueña sube el tope."]),
  R("INSUFFICIENT_BALANCE", "ledger", true, ["wait", "discard"], ["Not enough on the mandate", "The mandate output holds less of the asset than the action moves.", "Fund the mandate (or wait for receipts to be consolidated), or discard."], ["Saldo insuficiente", "El UTxO del mandato tiene menos del activo de lo que se mueve.", "Fondear el mandato (o consolidar recibos), o descartar."]),
  R("INVALID_AMOUNT", "demo_api", true, ["discard"], ["Invalid amount", "The amount must be a whole number above zero.", "Discard and fix the request."], ["Importe inválido", "El importe tiene que ser un entero mayor que cero.", "Descartar y corregir."]),
  R("INVALID_SPLIT", "demo_api", true, ["discard"], ["Invalid split", "The split percentages do not add up to 100%.", "Discard and fix the split."], ["Reparto inválido", "Los porcentajes no suman 100%.", "Descartar y corregir el reparto."]),
  R("NETTING_NOT_PERMITTED", "agent_mandate", true, ["amend"], ["Netting not permitted", "can_settle_netting is off: the agent cannot settle a netting batch without the owner.", "The owner enables netting (amend) or co-signs the settlement."], ["Netting no permitido", "can_settle_netting está apagado: el agente no puede liquidar sin la dueña.", "La dueña habilita el netting (enmienda) o co-firma."]),
  R("NETTING_NOT_ALLOWLISTED", "agent_mandate", true, ["amend"], ["Netting script not allowlisted", "The settlement runs a netting script that is not on allowed_scripts.", "The owner adds the netting script to the allowlist."], ["Netting fuera de la allowlist", "La liquidación usa un script de netting que no está en allowed_scripts.", "La dueña agrega el script de netting."]),
  R("MISSING_SIGNATURE", "agent_mandate", false, ["rerun"], ["Missing signature", "Neither the agent key nor the owner key signed the transaction.", "Re-run, signed by the agent or the owner."], ["Falta la firma", "No firmó ni la clave del agente ni la de la dueña.", "Reintentar firmando con el agente o la dueña."]),
  R("TERMS_TAMPERED", "agent_mandate", false, ["discard"], ["Terms changed by the agent", "The continuing mandate output changes caps, allowlist, expiry or keys; only the Owner redeemer may.", "Discard. Terms change only through an owner amendment."], ["El agente cambió los términos", "La salida que continúa el mandato cambia topes, allowlist, vencimiento o claves; solo puede la dueña.", "Descartar. Los términos cambian solo por enmienda de la dueña."]),
  R("COUNTER_MISMATCH", "agent_mandate", false, ["rerun"], ["Spent counter mismatch", "The new spent_in_period or period_start is not what the validator computes.", "Re-run: the transaction is rebuilt from the fresh datum."], ["Contador no coincide", "El nuevo spent_in_period o period_start no es el que calcula el validador.", "Reintentar: se reconstruye con el datum actual."]),
  R("NFT_VIOLATION", "agent_mandate", false, ["discard"], ["NFT rule broken", "The mandate NFT must stay on the script in exactly one output and cannot be minted again.", "Discard."], ["Regla del NFT", "El NFT del mandato debe quedar en el script en una sola salida y no se puede volver a mintear.", "Descartar."]),
  R("VALUE_NOT_CONSERVED", "agent_mandate", false, ["discard"], ["Value not conserved", "Asset leaving the mandate does not arrive at the outputs (nothing may vanish).", "Discard."], ["Valor no conservado", "Lo que sale del mandato no llega a las salidas (nada puede desaparecer).", "Descartar."]),
  R("REGISTER_MOVES_FUNDS", "agent_mandate", false, ["discard"], ["Registration moves funds", "Authorizing an obligation must leave the metered asset on the mandate.", "Discard."], ["El registro mueve fondos", "Autorizar una obligación debe dejar el activo en el mandato.", "Descartar."]),
  R("VALIDITY_WINDOW", "ledger", false, ["rerun"], ["Validity window", "The transaction has no upper bound before the expiry, no lower bound, or its window passed.", "Re-run with a fresh window."], ["Ventana de validez", "La tx no tiene cota superior antes del vencimiento, ni inferior, o ya pasó.", "Reintentar con una ventana nueva."]),
  R("CONTENTION", "ledger", false, ["rerun"], ["UTxO contention", "Another transaction spent the same UTxO first.", "Re-run; the agent plans again on the new state."], ["Contención de UTxO", "Otra transacción gastó el mismo UTxO primero.", "Reintentar; el agente replanifica con el estado nuevo."]),
  R("SCRIPT_REJECTED", "agent_mandate", false, ["rerun", "discard"], ["Contract rejected", "agent_mandate refused the transaction and no pre-flight rule explains it.", "Inspect, re-run or discard."], ["El contrato rechazó", "agent_mandate rechazó la tx y ninguna regla previa lo explica.", "Revisar, reintentar o descartar."]),
  R("DEMO_POLICY_LIMIT", "demo_api", true, ["discard"], ["Over the demo limit", "The public demo moves at most 500 mock per action.", "Use a smaller amount."], ["Supera el límite de la demo", "La demo pública mueve como máximo 500 mock por acción.", "Usar un importe menor."]),
  R("RATE_LIMITED", "demo_api", false, ["wait"], ["Rate limited", "Too many actions from this address in 10 minutes.", "Wait a few minutes and re-run."], ["Límite de frecuencia", "Demasiadas acciones desde esta dirección en 10 minutos.", "Esperar unos minutos y reintentar."]),
  R("DAILY_CAP", "demo_api", false, ["wait"], ["Daily cap reached", "The demo reached its daily cap of preprod transactions.", "Wait for 00:00 UTC and re-run."], ["Tope diario", "La demo llegó a su tope diario de transacciones.", "Esperar a las 00:00 UTC y reintentar."]),
  R("SIGNING_DISABLED", "demo_api", false, ["wait"], ["Signing off", "Signing is switched off on this deployment.", "Wait until it is switched on."], ["Firma apagada", "La firma está apagada en este deploy.", "Esperar a que se encienda."]),
  R("ACCESS_CODE_REQUIRED", "demo_api", false, ["wait"], ["Access code required", "Signing on the public demo needs the demo access code (header x-demo-code). Reads and pre-flight checks stay open.", "Enter code and re-run."], ["Se requiere código de acceso", "Firmar en la demo pública requiere el código de acceso de la demo (header x-demo-code). Las lecturas y los chequeos previos siguen abiertos.", "Ingresar el código y reintentar."]),
];

export const reason = (code: ReasonCode): Reason => REASONS.find((item) => item.code === code)!;

/** Agent transactions carry a short window; it must end before the expiry (capital.ts CAPITAL_WINDOW_MS). */
export const WINDOW_MS = 5 * 60_000;
export const DEMO_MAX_MOCK = 500;

export type Destination = { kind: "mandate"; id: string; hash: string } | { kind: "script"; hash: string } | { kind: "key"; address: string };

export type Rejection = { code: ReasonCode; detail: string; leg?: number; proposal?: AmendChange };

export type CapitalAttempt = {
  source: string;
  sourceHash: string;
  terms: MandateTerms | undefined;
  /** Metered asset on the NFT output. */
  hold: bigint;
  total: number;
  legs: { to: Destination; pct: number }[];
  now: number;
  maxMock?: number;
};

const nice = (value: number) => {
  const step = value <= 100 ? 10 : value <= 1000 ? 50 : 500;
  return Math.ceil(value / step) * step;
};

/** Period accounting exactly as agent_mandate's accounted(). */
export function periodState(terms: MandateTerms, now: number) {
  const rolled = terms.periodLength > 0n && BigInt(now) >= terms.periodStart + terms.periodLength;
  const already = rolled ? 0n : terms.spentInPeriod;
  const resetsAt = terms.periodLength > 0n ? Number(terms.periodStart + terms.periodLength) : null;
  return { rolled, already, left: terms.maxAmountPerPeriod - already, resetsAt };
}

/** Classifies a Capital action against the live datum. Empty array: agent_mandate would accept it. */
export function classifyCapital(attempt: CapitalAttempt): Rejection[] {
  const out: Rejection[] = [];
  const { terms, total, now } = attempt;
  if (!terms) return [{ code: "MANDATE_MISSING", detail: attempt.source }];
  if (!Number.isInteger(total) || total <= 0) out.push({ code: "INVALID_AMOUNT", detail: String(total) });
  const pct = attempt.legs.reduce((sum, leg) => sum + leg.pct, 0);
  if (attempt.legs.length === 0 || pct !== 100) out.push({ code: "INVALID_SPLIT", detail: pct + "%" });
  if (total > (attempt.maxMock ?? DEMO_MAX_MOCK)) out.push({ code: "DEMO_POLICY_LIMIT", detail: total + " > " + (attempt.maxMock ?? DEMO_MAX_MOCK) });
  if (terms.revoked) out.push({ code: "MANDATE_REVOKED", detail: "revoked", proposal: { revoked: false } });
  if (BigInt(now + WINDOW_MS) > terms.expiry) {
    out.push({ code: "MANDATE_EXPIRED", detail: new Date(Number(terms.expiry)).toISOString(), proposal: { expiry: now + 30 * DAY } });
  }
  attempt.legs.forEach((leg, index) => {
    const to = leg.to;
    if (to.kind === "key") {
      out.push({ code: "DEST_KEY_ADDRESS", detail: to.address, leg: index });
      return;
    }
    if (to.hash === attempt.sourceHash) {
      out.push({ code: "DEST_SELF", detail: attempt.source, leg: index });
      return;
    }
    if (!terms.allowedScripts.includes(to.hash)) {
      const label = to.kind === "mandate" ? to.id : to.hash;
      // Only known mandate scripts are proposed; an unknown script is never added.
      out.push({ code: "DEST_NOT_ALLOWLISTED", detail: label, leg: index, ...(to.kind === "mandate" ? { proposal: { addScripts: [to.hash] } } : {}) });
    }
  });
  if (Number.isInteger(total) && total > 0) {
    if (BigInt(total) > terms.maxAmountPerTx) {
      out.push({ code: "OVER_PER_TX", detail: total + " > " + terms.maxAmountPerTx, proposal: { maxPerTx: nice(total) } });
    }
    const period = periodState(terms, now);
    if (BigInt(total) > period.left) {
      out.push({
        code: "OVER_PER_PERIOD",
        detail: period.already + " + " + total + " > " + terms.maxAmountPerPeriod,
        proposal: { maxPerPeriod: nice(Number(period.already) + total) },
      });
    }
    if (BigInt(total) > attempt.hold) out.push({ code: "INSUFFICIENT_BALANCE", detail: total + " > " + attempt.hold });
  }
  return out;
}

/** Settlement through a netting script (Settle redeemer). */
export function classifySettle(terms: MandateTerms | undefined, nettingHash: string, now: number, ownerSigns = false): Rejection[] {
  if (!terms) return [{ code: "MANDATE_MISSING", detail: "" }];
  const out: Rejection[] = [];
  if (terms.revoked) out.push({ code: "MANDATE_REVOKED", detail: "revoked", proposal: { revoked: false } });
  if (BigInt(now + WINDOW_MS) > terms.expiry) out.push({ code: "MANDATE_EXPIRED", detail: new Date(Number(terms.expiry)).toISOString(), proposal: { expiry: now + 30 * DAY } });
  if (!terms.canSettleNetting && !ownerSigns) out.push({ code: "NETTING_NOT_PERMITTED", detail: "can_settle_netting = false", proposal: { canSettleNetting: true } });
  if (!terms.allowedScripts.includes(nettingHash)) out.push({ code: "NETTING_NOT_ALLOWLISTED", detail: nettingHash, proposal: { addScripts: [nettingHash] } });
  return out;
}

/** Maps a submit/evaluation error (or an API error code) to a reason. Pre-flight reasons win when known. */
export function classifyError(message: string, preflight: Rejection[] = []): ReasonCode {
  if (preflight.length) return preflight[0]!.code;
  const text = message || "";
  if (/rate_limited|Too many actions/i.test(text)) return "RATE_LIMITED";
  if (/daily_cap|daily cap/i.test(text)) return "DAILY_CAP";
  if (/signing_disabled/i.test(text)) return "SIGNING_DISABLED";
  if (/ACCESS_CODE_REQUIRED|access code/i.test(text)) return "ACCESS_CODE_REQUIRED";
  if (/over_policy|at most \d+ mock/i.test(text)) return "DEMO_POLICY_LIMIT";
  if (/MissingRequiredSigners|MissingVKeyWitnesses|missing.*signat/i.test(text)) return "MISSING_SIGNATURE";
  if (/OutsideValidityInterval|validity interval|ttl/i.test(text)) return "VALIDITY_WINDOW";
  if (/busy|BadInputsUTxO|UnknownInput|Unknown transaction input|already been spent|ValueNotConservedUTxO|ledger refused/i.test(text)) return "CONTENTION";
  if (/no NFT|NFT/i.test(text) && /mandate/i.test(text)) return "NFT_VIOLATION";
  if (/script|plutus|evaluat|validator|ExUnits|failed/i.test(text)) return "SCRIPT_REJECTED";
  return "SCRIPT_REJECTED";
}

// ------------------------------------------------------------- amendments

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const PERIODS = [0, HOUR, DAY, 7 * DAY, 30 * DAY] as const;

/** A change the owner signs. Owner, agent, asset and the NFT never change here. */
export type AmendChange = {
  maxPerTx?: number;
  maxPerPeriod?: number;
  /** Milliseconds; one of PERIODS. Changing it starts a new period. */
  periodLength?: number;
  addScripts?: string[];
  removeScripts?: string[];
  /** Replaces the whole allowlist (templates). */
  allowedScripts?: string[];
  expiry?: number;
  revoked?: boolean;
  canSettleNetting?: boolean;
  /** Start a new period: period_start = now, spent = 0. */
  resetPeriod?: boolean;
};

export const CAP_MAX = 1_000_000;

/** The new datum for an amendment. Pure: the caller signs. */
export function amendedTerms(old: MandateTerms, change: AmendChange, now: number): MandateTerms {
  let allowed = change.allowedScripts ? [...change.allowedScripts] : [...old.allowedScripts];
  for (const hash of change.addScripts ?? []) if (!allowed.includes(hash)) allowed.push(hash);
  allowed = allowed.filter((hash) => !(change.removeScripts ?? []).includes(hash));
  const periodLength = change.periodLength === undefined ? old.periodLength : BigInt(change.periodLength);
  const restart = change.resetPeriod || periodLength !== old.periodLength;
  return {
    ...old,
    maxAmountPerTx: change.maxPerTx === undefined ? old.maxAmountPerTx : BigInt(change.maxPerTx),
    maxAmountPerPeriod: change.maxPerPeriod === undefined ? old.maxAmountPerPeriod : BigInt(change.maxPerPeriod),
    periodLength,
    periodStart: restart ? BigInt(now) : old.periodStart,
    spentInPeriod: restart ? 0n : old.spentInPeriod,
    allowedScripts: allowed,
    expiry: change.expiry === undefined ? old.expiry : BigInt(change.expiry),
    revoked: change.revoked === undefined ? old.revoked : change.revoked,
    canSettleNetting: change.canSettleNetting === undefined ? old.canSettleNetting : change.canSettleNetting,
  };
}

/** What the public demo endpoint accepts. Returns the problems; empty means OK. */
export function validateAmendment(
  old: MandateTerms,
  next: MandateTerms,
  policy: { allowedHashes: string[]; nettingHash: string; selfHash: string; now: number },
): string[] {
  const problems: string[] = [];
  if (next.owner !== old.owner || next.agent !== old.agent) problems.push("owner and agent keys cannot change here");
  if (next.assetPolicy !== old.assetPolicy || next.assetName !== old.assetName) problems.push("the metered asset cannot change");
  if (next.maxAmountPerTx < 1n || next.maxAmountPerTx > BigInt(CAP_MAX)) problems.push("per-tx cap must be 1 to " + CAP_MAX);
  if (next.maxAmountPerPeriod < 1n || next.maxAmountPerPeriod > BigInt(CAP_MAX)) problems.push("per-period cap must be 1 to " + CAP_MAX);
  if (next.maxAmountPerPeriod < next.maxAmountPerTx) problems.push("per-period cap must be at least the per-tx cap");
  if (!PERIODS.includes(Number(next.periodLength) as (typeof PERIODS)[number])) problems.push("period must be none, 1 hour, 1 day, 7 days or 30 days");
  for (const hash of next.allowedScripts) {
    if (!/^[0-9a-f]{56}$/.test(hash)) problems.push("allowlist entries must be script hashes");
    else if (hash === policy.selfHash) problems.push("a mandate cannot allowlist itself");
    else if (hash !== policy.nettingHash && !policy.allowedHashes.includes(hash)) problems.push("only the demo mandate scripts and the netting script can be allowlisted: " + hash.slice(0, 8));
  }
  if (new Set(next.allowedScripts).size !== next.allowedScripts.length) problems.push("allowlist has duplicates");
  if (!next.allowedScripts.includes(policy.nettingHash)) problems.push("the netting script must stay on the allowlist");
  if (next.expiry < BigInt(policy.now + HOUR)) problems.push("expiry must be at least 1 hour ahead");
  if (next.expiry > BigInt(policy.now + 400 * DAY)) problems.push("expiry must be within 400 days");
  if (next.spentInPeriod < 0n || next.periodStart < 0n) problems.push("period counters must be positive");
  return problems;
}

/** Human summary of a change, old → new. */
export function diffTerms(old: MandateTerms, next: MandateTerms, nameOf: (hash: string) => string = (h) => h.slice(0, 8)): { field: string; from: string; to: string }[] {
  const out: { field: string; from: string; to: string }[] = [];
  const add = (field: string, a: unknown, b: unknown) => {
    if (String(a) !== String(b)) out.push({ field, from: String(a), to: String(b) });
  };
  add("max_amount_per_tx", old.maxAmountPerTx, next.maxAmountPerTx);
  add("max_amount_per_period", old.maxAmountPerPeriod, next.maxAmountPerPeriod);
  add("period_length", periodName(old.periodLength), periodName(next.periodLength));
  add("allowed_scripts", old.allowedScripts.map(nameOf).join(", "), next.allowedScripts.map(nameOf).join(", "));
  add("expiry", new Date(Number(old.expiry)).toISOString().slice(0, 16) + "Z", new Date(Number(next.expiry)).toISOString().slice(0, 16) + "Z");
  add("revoked", old.revoked, next.revoked);
  add("can_settle_netting", old.canSettleNetting, next.canSettleNetting);
  if (next.periodStart !== old.periodStart) add("spent_in_period", old.spentInPeriod, next.spentInPeriod);
  return out;
}

export function periodName(length: bigint | number): string {
  const ms = Number(length);
  if (ms === 0) return "none";
  if (ms === HOUR) return "1h";
  if (ms === DAY) return "1d";
  if (ms === 7 * DAY) return "7d";
  if (ms === 30 * DAY) return "30d";
  return ms + "ms";
}

// --------------------------------------------------------------- templates

export type TemplateId = "supplier" | "intragroup" | "thirdparty" | "defaults";

export type TemplateParams = { perTx: number; perPeriod: number; periodLength: number; destinations: string[]; expiryDays?: number };

export type Template = {
  id: TemplateId;
  en: { name: string; about: string };
  es: { name: string; about: string };
  /** Defaults; destinations "*" means every other demo mandate. */
  defaults: TemplateParams;
};

export const TEMPLATES: Template[] = [
  {
    id: "supplier",
    en: { name: "Supplier payments", about: "Recurring payments to known counterparties, weekly budget." },
    es: { name: "Pagos a proveedores", about: "Pagos recurrentes a contrapartes conocidas, presupuesto semanal." },
    defaults: { perTx: 150, perPeriod: 600, periodLength: 7 * DAY, destinations: ["*"] },
  },
  {
    id: "intragroup",
    en: { name: "Intra-group rebalancing", about: "Move capital between group companies; larger tickets, daily budget." },
    es: { name: "Rebalanceo intra-grupo", about: "Mover capital entre empresas del grupo; tickets más grandes, presupuesto diario." },
    defaults: { perTx: 300, perPeriod: 1500, periodLength: DAY, destinations: ["*"] },
  },
  {
    id: "thirdparty",
    en: { name: "Third-party agent, small payments", about: "A tight mandate for an outside agent: small tickets, one destination." },
    es: { name: "Agente de terceros, pagos chicos", about: "Un mandato acotado para un agente externo: tickets chicos, un destino." },
    defaults: { perTx: 50, perPeriod: 200, periodLength: DAY, destinations: [] },
  },
  {
    id: "defaults",
    en: { name: "Demo defaults (restore)", about: "The terms the public demo starts from." },
    es: { name: "Valores de la demo (restaurar)", about: "Los términos con los que arranca la demo pública." },
    defaults: { perTx: 300, perPeriod: 1500, periodLength: DAY, destinations: ["*"] },
  },
];

/** The demo's starting terms per mandate. Pampeana is tighter so "over the per-tx cap" can be shown with small values. */
export const DEMO_DEFAULTS: Record<string, { perTx: number; perPeriod: number; periodLength: number }> = {
  andes: { perTx: 300, perPeriod: 1500, periodLength: DAY },
  sur: { perTx: 300, perPeriod: 1500, periodLength: DAY },
  pampeana: { perTx: 100, perPeriod: 400, periodLength: DAY },
};

/** The demo expiry floor: restoring never shortens the mandate below this. */
export const DEMO_EXPIRY = Date.parse("2027-01-31T23:59:00Z");

/**
 * Turns a template (with the owner's parameters) into a change. "*" means all
 * other demo mandates; the netting script is always kept.
 */
export function templateChange(
  template: TemplateId,
  params: Partial<TemplateParams>,
  ctx: { self: string; mandates: { id: string; hash: string }[]; nettingHash: string; now: number; currentExpiry: bigint },
): AmendChange {
  const base = TEMPLATES.find((item) => item.id === template);
  if (!base) throw new Error("unknown template " + template);
  const defaults = template === "defaults" ? { ...base.defaults, ...(DEMO_DEFAULTS[ctx.self] ?? {}) } : base.defaults;
  const p = { ...defaults, ...Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined)) } as TemplateParams;
  const others = ctx.mandates.filter((item) => item.id !== ctx.self);
  let dest = p.destinations.includes("*") ? others.map((item) => item.id) : p.destinations;
  if (template === "thirdparty" && dest.length === 0) dest = others.slice(0, 1).map((item) => item.id);
  const scripts = [ctx.nettingHash, ...others.filter((item) => dest.includes(item.id)).map((item) => item.hash)];
  const expiry =
    template === "defaults"
      ? Math.max(Number(ctx.currentExpiry), DEMO_EXPIRY)
      : p.expiryDays
        ? ctx.now + p.expiryDays * DAY
        : undefined;
  return {
    maxPerTx: p.perTx,
    maxPerPeriod: p.perPeriod,
    periodLength: p.periodLength,
    allowedScripts: scripts,
    resetPeriod: true,
    ...(expiry !== undefined ? { expiry } : {}),
    ...(template === "defaults" ? { revoked: false, canSettleNetting: true } : {}),
  };
}

// ------------------------------------------------------------------ queue

export type QueueStatus = "on_hold" | "amendment_requested" | "approved" | "rerun" | "done" | "discarded";

/** One leg of a round (a netting/balancer selection or a capital move). */
export type QueueLeg = { label: string; mandate?: string; rejections: Rejection[] };

export type QueueItem = {
  id: string;
  createdAt: number;
  /** "capital": one move. "round": a selection with several steps; one blocked leg holds the whole round. */
  kind: "capital" | "round";
  title: string;
  mandate: string;
  /** What to resubmit on re-run. */
  request: { action: "capital"; moves: { source: string; total: number; split: { to: string; pct: number }[] }[] } | { action: "agent"; instruction: string } | { action: "none" };
  legs: QueueLeg[];
  status: QueueStatus;
  proposal?: { mandate: string; change: AmendChange };
  txHashes: string[];
  note?: string;
};

/** A round is on hold while any leg is blocked; returns the blocking legs. */
export function blockingLegs(item: Pick<QueueItem, "legs">): QueueLeg[] {
  return item.legs.filter((leg) => leg.rejections.length > 0);
}

/** Merges the proposals of every amendable rejection on one mandate into a single change. */
export function proposalOf(rejections: Rejection[]): AmendChange | undefined {
  const parts = rejections.filter((item) => item.proposal && reason(item.code).resolution.includes("amend"));
  if (!parts.length) return undefined;
  const change: AmendChange = {};
  for (const part of parts) {
    const p = part.proposal!;
    if (p.maxPerTx !== undefined) change.maxPerTx = Math.max(change.maxPerTx ?? 0, p.maxPerTx);
    if (p.maxPerPeriod !== undefined) change.maxPerPeriod = Math.max(change.maxPerPeriod ?? 0, p.maxPerPeriod);
    if (p.addScripts) change.addScripts = [...new Set([...(change.addScripts ?? []), ...p.addScripts])];
    if (p.expiry !== undefined) change.expiry = p.expiry;
    if (p.revoked !== undefined) change.revoked = p.revoked;
    if (p.canSettleNetting !== undefined) change.canSettleNetting = p.canSettleNetting;
  }
  return change;
}

/** A change that keeps per-period >= per-tx after raising per-tx. */
export function coherent(old: MandateTerms, change: AmendChange): AmendChange {
  const perTx = change.maxPerTx ?? Number(old.maxAmountPerTx);
  const perPeriod = change.maxPerPeriod ?? Number(old.maxAmountPerPeriod);
  return perPeriod < perTx ? { ...change, maxPerPeriod: perTx } : change;
}

/** Only discard-type reasons left: no amendment or re-run can fix it. */
export function onlyDiscard(rejections: Rejection[]): boolean {
  return rejections.length > 0 && rejections.every((item) => {
    const r = reason(item.code).resolution;
    return !r.includes("amend") && !r.includes("wait") && !r.includes("rerun") || (item.code === "DEST_NOT_ALLOWLISTED" && !item.proposal);
  });
}

// ------------------------------------------------- moves against live state

export type MoveTarget = string; // a company id, "key:<bech32 address>" or "script:<56 hex>"

export type LiveMandateView = { id: string; hash: string; terms: MandateTerms; hold: bigint };

export function destinationOf(to: MoveTarget, mandates: { id: string; hash: string }[]): Destination {
  if (to.startsWith("key:")) return { kind: "key", address: to.slice(4) };
  if (to.startsWith("script:")) {
    const hash = to.slice(7);
    const known = mandates.find((item) => item.hash === hash);
    return known ? { kind: "mandate", id: known.id, hash } : { kind: "script", hash };
  }
  const known = mandates.find((item) => item.id === to);
  return known ? { kind: "mandate", id: known.id, hash: known.hash } : { kind: "script", hash: "unknown:" + to };
}

/** Classifies one capital move (source, total, split) against the live mandates. */
export function classifyMove(
  live: LiveMandateView[],
  records: { id: string; hash: string }[],
  move: { source: string; total: number; split: { to: MoveTarget; pct: number }[] },
  now: number,
  maxMock = DEMO_MAX_MOCK,
): Rejection[] {
  const source = live.find((item) => item.id === move.source);
  const record = records.find((item) => item.id === move.source);
  return classifyCapital({
    source: move.source,
    sourceHash: source?.hash ?? record?.hash ?? "",
    terms: source?.terms,
    hold: source?.hold ?? 0n,
    total: move.total,
    legs: move.split.map((leg) => ({ to: destinationOf(leg.to, records), pct: leg.pct })),
    now,
    maxMock,
  });
}
