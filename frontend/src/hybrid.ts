// "Your wallet" tab: the opt-in hybrid CIP-30 mode (post-submission).
// The visitor plays one company with a browser wallet; the other companies stay
// server-signed demo wallets. Flow per step: the server builds (hybrid-build),
// the wallet signs (signTx(tx, true)), the server merges and submits
// (hybrid-submit). Every call goes through act(), so the access code, the
// busy/retry logic and the "Running now" panel work as for the other actions.

import { DEMO_NAMES } from "../../off-chain/src/demoNames.js";
import type { ActEvent, ActRequest, Leg } from "../../off-chain/src/server/agentApi.js";
import { act } from "./api.js";
import { t } from "./i18n.js";
import { esc, short, txLink } from "./ui.js";
import { availableWallets, connectWallet, declined, type Connected } from "./wallet.js";

const MODE_KEY = "fluuix-topologies-hybrid";
const BOOK_KEY = "fluuix-topologies-hybrid-book";

type Registered = { leg: Leg; txHash: string; company: string };

let wallet: Connected | null = null;
let company = sessionStorage.getItem(MODE_KEY + ":company") ?? "cuyo";
const listeners = new Set<() => void>();

export function hybridOn(): boolean {
  return sessionStorage.getItem(MODE_KEY) === "on";
}
export function setHybrid(on: boolean): void {
  if (on) sessionStorage.setItem(MODE_KEY, "on");
  else {
    sessionStorage.removeItem(MODE_KEY);
    wallet = null;
  }
  listeners.forEach((fn) => fn());
}
export function onHybrid(fn: () => void): void {
  listeners.add(fn);
}
export function toggleLabel(): string {
  return hybridOn() && wallet ? t("hy.toggle.on", { company: nameOf(company) }) : t("hy.toggle.off");
}

const nameOf = (id: string) => DEMO_NAMES.find((item) => item.id === id)?.name.split(" ")[0] ?? id;

function book(): Registered[] {
  try {
    return JSON.parse(sessionStorage.getItem(BOOK_KEY) ?? "[]") as Registered[];
  } catch {
    return [];
  }
}
function saveBook(items: Registered[]): void {
  sessionStorage.setItem(BOOK_KEY, JSON.stringify(items));
}

const player = () => ({ company, address: wallet!.address });

/** One wallet step: build on the server, sign in the wallet if needed, submit. */
async function walletStep(request: ActRequest, say: (html: string) => void): Promise<string | null> {
  say(t("hy.step.build"));
  let unsigned: Extract<ActEvent, { type: "unsigned" }> | null = null;
  const built = await act(request, (event) => {
    if (event.type === "unsigned") unsigned = event;
  });
  if (built.error) throw new Error(built.error);
  const body = unsigned as Extract<ActEvent, { type: "unsigned" }> | null;
  if (!body) throw new Error("no unsigned transaction");
  let witness: string | undefined;
  if (body.playerSigns) {
    say(t("hy.step.sign"));
    try {
      witness = await wallet!.api.signTx(body.tx, true);
    } catch (error) {
      if (declined(error)) {
        say(t("hy.declined"));
        return null;
      }
      throw error;
    }
  } else {
    say(t("hy.noSign"));
  }
  say(t("hy.step.submit"));
  const done = await act({ action: "hybrid-submit", tx: body.tx, witness, ticket: body.ticket }, () => undefined);
  if (done.error) throw new Error(done.error);
  const hash = done.txHashes[done.txHashes.length - 1] ?? body.txHash;
  say(t("hy.step.done") + " " + txLink(hash));
  return hash;
}

export function renderHybrid(root: HTMLElement): void {
  const others = DEMO_NAMES.filter((item) => item.id !== company);
  const wallets = availableWallets();
  const items = book().filter((item) => item.company === company);
  root.innerHTML = '<section class="card hybrid">' +
    "<h2>" + t("hy.tab") + "</h2>" +
    '<p class="small">' + t("hy.intro") + "</p>" +
    (wallet
      ? '<p class="small">' + t("hy.connected", { wallet: esc(wallet.name), addr: "<code>" + esc(short(wallet.address, 12, 8)) + "</code>" }) + "</p>" +
        '<label class="small">' + t("hy.play") + ' <select id="hy-company">' +
        DEMO_NAMES.map((item) => '<option value="' + item.id + '"' + (item.id === company ? " selected" : "") + ">" + esc(item.name) + "</option>").join("") +
        "</select></label> " +
        '<button type="button" id="hy-leave" class="ghost">' + t("hy.leave") + "</button>" +
        "<h3>" + t("hy.fund.title") + "</h3>" +
        '<p class="small">' + t("hy.fund.body", { company: esc(nameOf(company)), n: 100 }) + "</p>" +
        '<button type="button" id="hy-fund">' + t("hy.fund.go") + "</button>" +
        "<h3>" + t("hy.reg.title") + "</h3>" +
        '<p class="small">' + t("hy.reg.body", { company: esc(nameOf(company)) }) + "</p>" +
        '<select id="hy-dir"><option value="owe">' + t("hy.reg.owe", { company: esc(nameOf(company)) }) + '</option><option value="owed">' + t("hy.reg.owed", { company: esc(nameOf(company)) }) + "</option></select> " +
        '<select id="hy-other">' + others.map((item) => '<option value="' + item.id + '">' + esc(item.name) + "</option>").join("") + "</select> " +
        '<label class="small">' + t("hy.reg.amount") + ' <input id="hy-amount" type="number" min="1" max="500" value="10" /></label> ' +
        '<button type="button" id="hy-register">' + t("hy.reg.go") + "</button>" +
        "<h3>" + t("hy.settle.title") + "</h3>" +
        '<p class="small">' + t("hy.settle.body", { company: esc(nameOf(company)) }) + "</p>" +
        (items.length
          ? '<ul class="hy-book">' + items.map((item, index) => '<li><label><input type="checkbox" data-i="' + index + '" checked /> ' + esc(nameOf(item.leg.debtor)) + " → " + esc(nameOf(item.leg.creditor)) + " · " + item.leg.amount + " · " + txLink(item.txHash) + "</label></li>").join("") + "</ul>" +
            '<button type="button" id="hy-settle">' + t("hy.settle.go") + "</button>"
          : '<p class="small muted">' + t("hy.settle.none") + "</p>")
      : wallets.length
        ? "<p>" + t("hy.pick") + "</p>" + wallets.map((item) => '<button type="button" class="hy-wallet" data-key="' + esc(item.key) + '">' + esc(item.name) + "</button>").join(" ")
        : '<p class="small">' + t("hy.noWallet") + "</p>") +
    '<div id="hy-log" class="small" aria-live="polite"></div>' +
    "</section>";

  const log = root.querySelector<HTMLElement>("#hy-log")!;
  const say = (html: string) => {
    log.innerHTML = html;
  };
  const guard = (fn: () => Promise<void>) => async () => {
    root.querySelectorAll<HTMLButtonElement>("button").forEach((button) => (button.disabled = true));
    try {
      await fn();
    } catch (error) {
      say('<span class="warn">' + esc(error instanceof Error ? error.message : String(error)) + "</span>");
    } finally {
      root.querySelectorAll<HTMLButtonElement>("button").forEach((button) => (button.disabled = false));
    }
  };

  root.querySelectorAll<HTMLButtonElement>(".hy-wallet").forEach((button) =>
    button.addEventListener("click", guard(async () => {
      const next = await connectWallet(button.dataset.key!);
      if (next.networkId !== 0) {
        say(t("hy.wrongNet", { n: next.networkId }));
        return;
      }
      wallet = next;
      setHybrid(true);
      renderHybrid(root);
    })),
  );
  root.querySelector<HTMLSelectElement>("#hy-company")?.addEventListener("change", (event) => {
    company = (event.target as HTMLSelectElement).value;
    sessionStorage.setItem(MODE_KEY + ":company", company);
    listeners.forEach((fn) => fn());
    renderHybrid(root);
  });
  root.querySelector("#hy-leave")?.addEventListener("click", () => {
    setHybrid(false);
    location.hash = "#vivo";
  });
  root.querySelector("#hy-fund")?.addEventListener("click", guard(async () => {
    say(t("hy.step.submit"));
    const done = await act({ action: "hybrid-fund", player: player(), amount: 100 }, () => undefined);
    if (done.error) throw new Error(done.error);
    say(t("hy.step.done") + " " + txLink(done.txHashes[0]!));
  }));
  root.querySelector("#hy-register")?.addEventListener("click", guard(async () => {
    const other = root.querySelector<HTMLSelectElement>("#hy-other")!.value;
    const owe = root.querySelector<HTMLSelectElement>("#hy-dir")!.value === "owe";
    const amount = Number(root.querySelector<HTMLInputElement>("#hy-amount")!.value);
    const leg: Leg = owe ? { debtor: company, creditor: other, amount } : { debtor: other, creditor: company, amount };
    const hash = await walletStep({ action: "hybrid-build", op: "register", player: player(), leg }, say);
    if (hash) {
      saveBook([...book(), { leg, txHash: hash, company }]);
      const note = log.innerHTML;
      renderHybrid(root);
      root.querySelector<HTMLElement>("#hy-log")!.innerHTML = note;
    }
  }));
  root.querySelector("#hy-settle")?.addEventListener("click", guard(async () => {
    const picked = [...root.querySelectorAll<HTMLInputElement>(".hy-book input:checked")].map((input) => items[Number(input.dataset.i)]!);
    if (!picked.length) return;
    const hash = await walletStep(
      { action: "hybrid-build", op: "settle", player: player(), legs: picked.map((item) => item.leg), registered: picked.map((item) => item.txHash) },
      say,
    );
    if (hash) {
      const gone = new Set(picked.map((item) => item.txHash));
      saveBook(book().filter((item) => !gone.has(item.txHash)));
      const note = log.innerHTML;
      renderHybrid(root);
      root.querySelector<HTMLElement>("#hy-log")!.innerHTML = note;
    }
  }));
}
