// Hybrid CIP-30 mode (post-submission). The visitor connects a CIP-30 wallet
// (Lace, Eternl, ... on preprod) and plays ONE company; the other companies stay
// server-signed demo wallets. For that company's steps the server builds the
// transaction with Mesh and hands back the unsigned CBOR plus a ticket; the
// browser wallet adds its witness (signTx(tx, true)); the server checks the
// ticket, merges the witness, adds the demo companies' witnesses and submits.
//
// The server never signs a body it did not build: the ticket is an HMAC over the
// body hash, the demo companies it will sign for, the player and an expiry.
// Tickets are stateless, so build and submit may land on different serverless
// instances. The secret is HYBRID_TICKET_SECRET, else derived from the access
// code; with neither, hybrid signing is refused like every other signing path.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import { deserializeAddress, resolvePaymentKeyHash, type IFetcher, type MeshWallet, type TxBuilder, type UTxO } from "@meshsdk/core";
import { Address, HexBlob } from "@meshsdk/core-cst";

import { freshUtxos, planSettlement, type RegisteredObligation } from "../chain.js";
import { readObligationDatum } from "../plutusData.js";
import {
  excludedRefs,
  holding,
  keyCredential,
  pickSeed,
  quantityOf,
  registerObligationParts,
  settlementParts,
  utxoRef,
  type Deployment,
  type TokenLeg,
} from "../protocol.js";

/** The company the visitor plays, and the wallet address that signs for it. */
export type Player = { company: string; address: string };

export type HybridLeg = { debtor: string; creditor: string; amount: number };

/** What the server promises to sign later, bound to one body. */
export type Ticket = {
  v: 1;
  op: "register" | "settle";
  txHash: string;
  /** Demo companies whose keys the server adds at submit. */
  serverSigns: string[];
  player: Player;
  /** Whether the player's key must sign this body. */
  playerSigns: boolean;
  exp: number;
};

export class HybridError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const TICKET_TTL_MS = 15 * 60_000;

/** HYBRID_TICKET_SECRET, else a value derived from the access code (never the code itself). */
export function ticketSecret(env: { HYBRID_TICKET_SECRET?: string; DEMO_ACCESS_CODE?: string }): string | null {
  const own = (env.HYBRID_TICKET_SECRET ?? "").trim();
  if (own) return own;
  const code = (env.DEMO_ACCESS_CODE ?? "").trim();
  if (!code) return null;
  return createHash("sha256").update("fluuix-topologies/hybrid-ticket/v1:" + code, "utf8").digest("hex");
}

const b64url = (text: string) => Buffer.from(text, "utf8").toString("base64url");
const mac = (body: string, secret: string) => createHmac("sha256", secret).update(body, "utf8").digest("base64url");

export function issueTicket(ticket: Ticket, secret: string): string {
  const body = b64url(JSON.stringify(ticket));
  return body + "." + mac(body, secret);
}

export function readTicket(token: string, secret: string, now = Date.now()): Ticket {
  const [body, sig, extra] = String(token ?? "").split(".");
  if (!body || !sig || extra !== undefined) throw new HybridError("bad_ticket", "Malformed ticket");
  const want = Buffer.from(mac(body, secret));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) throw new HybridError("bad_ticket", "This ticket was not issued by this server");
  let ticket: Ticket;
  try {
    ticket = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Ticket;
  } catch {
    throw new HybridError("bad_ticket", "Malformed ticket");
  }
  if (ticket.v !== 1) throw new HybridError("bad_ticket", "Unknown ticket version");
  if (!(ticket.exp > now)) throw new HybridError("expired", "The ticket expired: build the transaction again");
  return ticket;
}

/**
 * A CIP-30 wallet answers getChangeAddress() in hex; a person may paste bech32.
 * Accepts either, returns bech32. Testnet only, and the payment part must be a key.
 */
export function playerAddress(raw: unknown): string {
  const text = String(raw ?? "").trim();
  if (!text) throw new HybridError("bad_request", "Wallet address required");
  let bech32: string;
  try {
    bech32 = /^[0-9a-fA-F]+$/.test(text) ? Address.fromBytes(HexBlob(text.toLowerCase())).toBech32() : Address.fromBech32(text).toBech32();
  } catch {
    throw new HybridError("bad_request", "Not a Cardano address");
  }
  if (!bech32.startsWith("addr_test1")) throw new HybridError("bad_request", "Use a preprod (testnet) wallet address");
  const parts = deserializeAddress(bech32);
  if (!parts.pubKeyHash) throw new HybridError("bad_request", "The wallet address must have a key payment credential");
  return bech32;
}

/** A side of a transaction: the player's wallet (no keys here) or a demo wallet. */
type Side = { id: string; address: string; wallet: MeshWallet | null };

export type HybridChain = {
  builder: TxBuilder;
  provider: IFetcher;
  deployment: Deployment;
  settings: UTxO;
  /** Demo wallet of a company. */
  demo: (id: string) => Promise<MeshWallet>;
};

async function side(chain: HybridChain, player: Player, id: string): Promise<Side> {
  if (id === player.company) return { id, address: player.address, wallet: null };
  const wallet = await chain.demo(id);
  return { id, address: await wallet.getChangeAddress(), wallet };
}

export type Unsigned = {
  tx: string;
  txHash: string;
  fee: string;
  ticket: string;
  playerSigns: boolean;
  /** Key hashes still to sign, as the builder reports them. */
  missing: string[];
};

export function unsignedFrom(op: Ticket["op"], built: Awaited<ReturnType<TxBuilder["build"]>>, player: Player, serverSigns: string[], secret: string, now: number): Unsigned {
  const playerKey = resolvePaymentKeyHash(player.address);
  const missing = built.missing.map((item) => item.keyHash);
  const playerSigns = missing.includes(playerKey);
  const ticket = issueTicket({ v: 1, op, txHash: built.txHash, serverSigns, player, playerSigns, exp: now + TICKET_TTL_MS }, secret);
  return { tx: built.tx, txHash: built.txHash, fee: String(built.fee), ticket, playerSigns, missing };
}

/** One obligation between the player's company and a demo company. Both authorize; the debtor pays the fee and gives the seed. */
export async function buildHybridRegister(input: {
  chain: HybridChain;
  player: Player;
  leg: HybridLeg;
  secret: string;
  due?: bigint;
  now?: number;
}): Promise<Unsigned> {
  const { chain, player, leg } = input;
  if (leg.debtor !== player.company && leg.creditor !== player.company) {
    throw new HybridError("bad_request", "In wallet mode every obligation includes the company you play");
  }
  const now = input.now ?? Date.now();
  const debtor = await side(chain, player, leg.debtor);
  const creditor = await side(chain, player, leg.creditor);
  const debtorUtxos = await freshUtxos(chain.provider, debtor.address);
  let seed: UTxO;
  try {
    seed = pickSeed(debtorUtxos);
  } catch {
    throw new HybridError("no_funds", debtor.wallet ? "The demo wallet of " + debtor.id + " has no plain ADA UTxO" : "Your wallet needs a UTxO with only tADA (get some from the preprod faucet)");
  }
  const parts = registerObligationParts({
    deployment: chain.deployment,
    settings: chain.settings,
    debtor: keyCredential(debtor.address),
    creditor: keyCredential(creditor.address),
    amount: BigInt(leg.amount),
    due: input.due ?? BigInt(now + 10 * 24 * 60 * 60 * 1000),
    seed,
  });
  const payer = debtor.wallet ?? { changeAddress: debtor.address, utxos: debtorUtxos };
  const built = await chain.builder.build(parts as never, { payer: payer as never });
  const serverSigns = [debtor, creditor].filter((item) => item.wallet).map((item) => item.id);
  return unsignedFrom("register", built, player, serverSigns, input.secret, now);
}

/**
 * Settles registered obligations (one net debtor). If the player's company is
 * the net debtor, its wallet pays (and must hold the mock token); otherwise the
 * demo debtor pays and only the server signs.
 */
export async function buildHybridSettle(input: {
  chain: HybridChain;
  player: Player;
  legs: HybridLeg[];
  registered: string[];
  secret: string;
  now?: number;
}): Promise<Unsigned> {
  const { chain, player } = input;
  const now = input.now ?? Date.now();
  if (input.legs.length !== input.registered.length || !input.legs.length) throw new HybridError("bad_request", "One registered tx hash per leg");
  const ids = [...new Set(input.legs.flatMap((leg) => [leg.debtor, leg.creditor]))];
  if (!ids.includes(player.company)) throw new HybridError("bad_request", "The batch does not include the company you play");
  const sides = await Promise.all(ids.map((id) => side(chain, player, id)));
  const sideOf = (id: string) => sides.find((item) => item.id === id)!;
  const open = await chain.provider.fetchAddressUTxOs(chain.deployment.obligationAddress);
  const registered: RegisteredObligation[] = [];
  for (const [index, leg] of input.legs.entries()) {
    const hash = input.registered[index]!;
    const utxo = open.find((item) => utxoRef(item).txHash === hash);
    if (!utxo) throw new HybridError("not_open", "The obligation of leg " + (index + 1) + " (" + hash.slice(0, 8) + "…) is not open on chain");
    const raw = (utxo.output as { plutusData?: string }).plutusData;
    if (!raw) throw new HybridError("not_open", "The obligation of leg " + (index + 1) + " has no inline datum");
    const datum = readObligationDatum(raw);
    if (
      datum.debtor.hash !== resolvePaymentKeyHash(sideOf(leg.debtor).address) ||
      datum.creditor.hash !== resolvePaymentKeyHash(sideOf(leg.creditor).address) ||
      datum.amount !== BigInt(leg.amount)
    ) {
      throw new HybridError("mismatch", "The obligation " + hash.slice(0, 8) + "… does not match leg " + (index + 1));
    }
    registered.push({ txHash: hash, utxo, debtor: leg.debtor, creditor: leg.creditor, amount: datum.amount, due: datum.due });
  }
  const plan = planSettlement(registered, chain.deployment.feeCapBps);
  const debtor = sideOf(plan.debtorId);
  const unit = chain.deployment.mockPolicy + chain.deployment.mockTokenName;
  const utxos = await freshUtxos(chain.provider, debtor.address);
  const payment = holding(utxos, unit);
  if (!payment) throw new HybridError("no_funds", (debtor.wallet ? debtor.id : "Your wallet") + " holds none of the mock token");
  const leg: TokenLeg = { utxo: payment, address: debtor.address, hold: quantityOf(payment, unit), pay: plan.pay, lovelace: quantityOf(payment, "lovelace") };
  const receipts = [
    ...plan.receipts.map((item) => ({ address: sideOf(item.id).address, amount: item.amount })),
    { address: chain.deployment.operatorAddress, amount: plan.fee },
  ];
  const parts = settlementParts({
    deployment: chain.deployment,
    settings: chain.settings,
    obligations: registered.map((item) => item.utxo),
    debtors: [keyCredential(debtor.address)],
    legs: [leg],
    receipts,
  });
  const payer = debtor.wallet ?? { changeAddress: debtor.address, utxos };
  const built = await chain.builder.build(parts as never, { payer: payer as never, canSelect: excludedRefs([payment]) });
  const serverSigns = debtor.wallet ? [debtor.id] : [];
  return unsignedFrom("settle", built, player, serverSigns, input.secret, now);
}

/**
 * Checks the ticket against the body, merges the wallet's witness set (or the
 * full signed tx it returned), adds the demo witnesses the ticket names, and
 * submits. Refuses when any key is still missing.
 */
export async function completeHybrid(input: {
  builder: TxBuilder;
  demo: (id: string) => Promise<MeshWallet>;
  tx: string;
  witness?: string;
  ticket: string;
  secret: string;
  now?: number;
  submit?: boolean;
}): Promise<{ txHash: string; signedTx: string; ticket: Ticket }> {
  const ticket = readTicket(input.ticket, input.secret, input.now);
  const built = await input.builder.fromCbor(input.tx);
  if (built.txHash !== ticket.txHash) throw new HybridError("bad_ticket", "This ticket belongs to another transaction body");
  if (ticket.playerSigns && !input.witness) throw new HybridError("missing_witness", "Your wallet's signature is missing");
  if (input.witness) {
    try {
      await built.addWitnesses(input.witness);
    } catch (error) {
      throw new HybridError("bad_witness", "The wallet witness does not sign this transaction: " + (error instanceof Error ? error.message : String(error)));
    }
  }
  const wallets = await Promise.all(ticket.serverSigns.map((id) => input.demo(id)));
  if (wallets.length) await built.sign({ signers: wallets, partial: true });
  if (built.missing.length || !built.signedTx) {
    throw new HybridError("missing_witness", "Signatures still missing: " + built.missing.map((item) => item.keyHash.slice(0, 10)).join(", "));
  }
  if (input.submit !== false) await built.submit();
  return { txHash: built.txHash, signedTx: built.signedTx, ticket };
}
