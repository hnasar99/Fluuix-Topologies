// Access code for on-chain actions on the public demo. The code is typed by the
// visitor before the first signing action, kept in sessionStorage (this tab
// only) and sent as the x-demo-code header. It is never put in a URL or logged.
// Reads and pre-flight checks do not need it.

import { lang } from "./i18n.js";

const KEY = "fluuix-topologies-demo-code";
const L = (en: string, es: string) => (lang() === "es" ? es : en);

export function getCode(): string | null {
  try {
    return sessionStorage.getItem(KEY) || null;
  } catch {
    return null;
  }
}

export function clearCode(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Storage unavailable: nothing kept.
  }
}

function saveCode(code: string): void {
  try {
    sessionStorage.setItem(KEY, code);
  } catch {
    // Storage unavailable: asked again next time.
  }
}

const listeners = new Set<() => void>();
export function onCodeChange(fn: () => void): void {
  listeners.add(fn);
}
const changed = () => listeners.forEach((fn) => fn());

let asking: Promise<string | null> | null = null;

/** Shows the small modal. Resolves with the code, or null if cancelled. */
export function askCode(wrong = false): Promise<string | null> {
  if (asking) return asking;
  asking = new Promise<string | null>((resolve) => {
    const back = document.createElement("div");
    back.className = "code-back";
    back.innerHTML =
      '<form class="code-modal" role="dialog" aria-modal="true" aria-labelledby="code-title">' +
      '<h3 id="code-title">' + L("Enter access code to run on-chain", "Ingresá el código de acceso para ejecutar on-chain") + "</h3>" +
      '<p class="small muted">' + L("Reading the chain and the pre-flight checks are open to everyone. Signing on preprod needs the demo access code.", "Leer la cadena y los chequeos previos están abiertos a todos. Firmar en preprod requiere el código de acceso de la demo.") + "</p>" +
      (wrong ? '<p class="small neg">' + L("That code was not accepted. Try again.", "Ese código no fue aceptado. Probá de nuevo.") + "</p>" : "") +
      '<input id="code-input" type="password" autocomplete="off" spellcheck="false" aria-label="' + L("Access code", "Código de acceso") + '" />' +
      '<div class="actions"><button type="submit">' + L("Continue", "Continuar") + '</button><button type="button" class="ghost" id="code-cancel">' + L("Cancel", "Cancelar") + "</button></div>" +
      "</form>";
    const done = (value: string | null) => {
      back.remove();
      asking = null;
      resolve(value);
    };
    back.querySelector("form")!.addEventListener("submit", (event) => {
      event.preventDefault();
      const value = (back.querySelector<HTMLInputElement>("#code-input")!.value ?? "").trim();
      if (!value) return;
      saveCode(value);
      changed();
      done(value);
    });
    back.querySelector("#code-cancel")!.addEventListener("click", () => done(null));
    back.addEventListener("keydown", (event) => {
      if ((event as KeyboardEvent).key === "Escape") done(null);
    });
    document.body.append(back);
    back.querySelector<HTMLInputElement>("#code-input")!.focus();
  });
  return asking;
}

/** The code to send: the stored one, or asks for it. null: the visitor cancelled. */
export async function ensureCode(): Promise<string | null> {
  return getCode() ?? (await askCode());
}

export function forgetCode(): void {
  clearCode();
  changed();
}

/** Subtle hint shown while this tab has no code. */
export function codeHint(): string {
  return getCode() ? "" : '<span class="code-hint small muted">' + L("Read-only without access code", "Solo lectura sin código de acceso") + "</span>";
}

/** Adds the hint next to the action buttons of the current view. */
export function paintHints(root: ParentNode = document): void {
  const targets = [
    ...root.querySelectorAll<HTMLElement>("#view .actions"),
    ...root.querySelectorAll<HTMLElement>("#view form#ask"),
  ];
  for (const target of targets) {
    const next = target.nextElementSibling;
    const has = Boolean(next?.classList.contains("code-hint"));
    const html = codeHint();
    // Only touch the DOM when the hint must appear or disappear: the view is watched
    // by a MutationObserver, and rewriting an unchanged hint would loop forever.
    if (!html && has) next!.remove();
    else if (html && !has) target.insertAdjacentHTML("afterend", html);
    else if (html && has && next!.outerHTML !== html) next!.outerHTML = html;
  }
}
