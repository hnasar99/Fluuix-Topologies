import { authorizationParts } from "@contracts-library/meshjs";
import { DEFAULT_PROTOCOL_PARAMETERS, MeshWallet, TxBuilder, output, resolvePaymentKeyHash, type UTxO } from "@meshsdk/core";
import { Address } from "@meshsdk/core-cst";
import { describe, expect, it } from "vitest";

import { keyCredential } from "../protocol.js";
import {
  HybridError,
  completeHybrid,
  issueTicket,
  playerAddress,
  readTicket,
  ticketSecret,
  unsignedFrom,
  type Player,
  type Ticket,
} from "./hybrid.js";

const SECRET = "test-secret";

async function brewed(): Promise<{ wallet: MeshWallet; address: string }> {
  const brew = MeshWallet.brew();
  const words = Array.isArray(brew) ? brew : String(brew).split(" ");
  const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } });
  await wallet.init();
  return { wallet, address: await wallet.getChangeAddress() };
}

function utxoAt(address: string, lovelace: bigint, index: number): UTxO {
  return {
    input: { txHash: "ab".repeat(32), outputIndex: index },
    output: { address, amount: [{ unit: "lovelace", quantity: lovelace.toString() }] },
  };
}

/** An offline builder: fixed protocol parameters, UTxOs from memory, nothing on the network. */
function offline(utxos: UTxO[]) {
  const provider = {
    fetchAddressUTxOs: async (address: string) => utxos.filter((item) => item.output.address === address),
    fetchUTxOs: async (hash: string, index?: number) =>
      utxos.filter((item) => item.input.txHash === hash && (index === undefined || item.input.outputIndex === index)),
    fetchProtocolParameters: async () => DEFAULT_PROTOCOL_PARAMETERS,
  };
  return new TxBuilder({ network: "preprod", provider: provider as never, params: DEFAULT_PROTOCOL_PARAMETERS, evaluator: null });
}

/** The shape of a hybrid register, without the Plutus parts: the player pays, both keys must sign. */
async function scenario() {
  const player = await brewed();
  const demo = await brewed();
  const stranger = await brewed();
  const utxos = [utxoAt(player.address, 50_000_000n, 0), utxoAt(demo.address, 50_000_000n, 1)];
  const builder = offline(utxos);
  const parts = [
    authorizationParts(keyCredential(player.address), undefined),
    authorizationParts(keyCredential(demo.address), undefined),
    output({ address: demo.address, value: { lovelace: 2_000_000n } }),
  ];
  const built = await builder.build(parts as never, { payer: { changeAddress: player.address, utxos: [utxos[0]!] } as never });
  const who: Player = { company: "cuyo", address: player.address };
  const unsigned = unsignedFrom("register", built, who, ["andes"], SECRET, Date.now());
  const demoOf = async (id: string) => {
    if (id !== "andes") throw new Error("unexpected demo " + id);
    return demo.wallet;
  };
  return { player, demo, stranger, builder, unsigned, demoOf };
}

describe("hybrid tickets", () => {
  const base: Ticket = {
    v: 1,
    op: "register",
    txHash: "11".repeat(32),
    serverSigns: ["andes"],
    player: { company: "cuyo", address: "addr_test1..." },
    playerSigns: true,
    exp: Date.now() + 60_000,
  };

  it("round-trips a ticket issued with the same secret", () => {
    expect(readTicket(issueTicket(base, SECRET), SECRET)).toEqual(base);
  });

  it("refuses a ticket signed with another secret", () => {
    expect(() => readTicket(issueTicket(base, "other"), SECRET)).toThrow(HybridError);
  });

  it("refuses a ticket whose body was edited (for example, to add a company the server signs for)", () => {
    const token = issueTicket(base, SECRET);
    const [, sig] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ ...base, serverSigns: ["andes", "sur"] })).toString("base64url") + "." + sig;
    expect(() => readTicket(forged, SECRET)).toThrow(/not issued by this server/);
  });

  it("refuses an expired or malformed ticket", () => {
    expect(() => readTicket(issueTicket({ ...base, exp: Date.now() - 1 }, SECRET), SECRET)).toThrow(/expired/);
    expect(() => readTicket("garbage", SECRET)).toThrow(/Malformed/);
  });

  it("derives the secret from the access code without exposing it, and has none without a code", () => {
    const derived = ticketSecret({ DEMO_ACCESS_CODE: "1234" });
    expect(derived).toMatch(/^[0-9a-f]{64}$/);
    expect(derived).not.toContain("1234");
    expect(ticketSecret({ HYBRID_TICKET_SECRET: "own", DEMO_ACCESS_CODE: "1234" })).toBe("own");
    expect(ticketSecret({})).toBeNull();
  });
});

describe("hybrid wallet address", () => {
  it("accepts a preprod address in bech32 or the hex a CIP-30 wallet returns", async () => {
    const { address } = await brewed();
    expect(playerAddress(address)).toBe(address);
    const hex = Buffer.from(Address.fromBech32(address).toBytes(), "hex").toString("hex");
    expect(playerAddress(hex)).toBe(address);
  });

  it("refuses mainnet, script and garbage addresses", () => {
    const mainnet = "addr1qx2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3n0d3vllmyqwsx5wktcd8cc3sq835lu7drv2xwl2wywfgse35a3x";
    expect(() => playerAddress(mainnet)).toThrow(/preprod/);
    expect(() => playerAddress("addr_test1wzuhyzuvkzh4zfrlvpcv29y7tjklwdx07kryav3ewg0reaql487j0")).toThrow(/key payment/);
    expect(() => playerAddress("not an address")).toThrow(HybridError);
    expect(() => playerAddress("")).toThrow(HybridError);
  });
});

describe("hybrid unsigned build and witness merge (offline)", () => {
  it("builds an unsigned body that needs the player's key and the demo key", async () => {
    const { player, demo, unsigned } = await scenario();
    expect(unsigned.playerSigns).toBe(true);
    expect(unsigned.missing).toEqual(expect.arrayContaining([resolvePaymentKeyHash(player.address), resolvePaymentKeyHash(demo.address)]));
    const ticket = readTicket(unsigned.ticket, SECRET);
    expect(ticket.txHash).toBe(unsigned.txHash);
    expect(ticket.serverSigns).toEqual(["andes"]);
  });

  it("merges a CIP-30 style witness set and the server's demo witness into a complete tx", async () => {
    const { player, builder, unsigned, demoOf } = await scenario();
    // A CIP-30 wallet answers signTx(tx, true) with a witness set, not the whole tx.
    const witness = await player.wallet.signTx(unsigned.tx, true, false);
    const done = await completeHybrid({ builder, demo: demoOf, tx: unsigned.tx, witness, ticket: unsigned.ticket, secret: SECRET, submit: false });
    expect(done.txHash).toBe(unsigned.txHash);
    expect(done.signedTx.length).toBeGreaterThan(unsigned.tx.length);
  });

  it("also accepts a wallet that returns the full signed transaction", async () => {
    const { player, builder, unsigned, demoOf } = await scenario();
    const full = await player.wallet.signTx(unsigned.tx, true, true);
    const done = await completeHybrid({ builder, demo: demoOf, tx: unsigned.tx, witness: full, ticket: unsigned.ticket, secret: SECRET, submit: false });
    expect(done.txHash).toBe(unsigned.txHash);
  });

  it("refuses to sign when the player's witness is missing", async () => {
    const { builder, unsigned, demoOf } = await scenario();
    await expect(completeHybrid({ builder, demo: demoOf, tx: unsigned.tx, ticket: unsigned.ticket, secret: SECRET, submit: false })).rejects.toThrow(/missing/);
  });

  it("refuses a witness from another wallet: the player's key is still missing", async () => {
    const { stranger, builder, unsigned, demoOf } = await scenario();
    const witness = await stranger.wallet.signTx(unsigned.tx, true, false);
    await expect(completeHybrid({ builder, demo: demoOf, tx: unsigned.tx, witness, ticket: unsigned.ticket, secret: SECRET, submit: false })).rejects.toThrow(HybridError);
  });

  it("never signs a body the ticket was not issued for", async () => {
    const a = await scenario();
    const b = await scenario();
    const witness = await b.player.wallet.signTx(b.unsigned.tx, true, false);
    // Body of b, ticket of a.
    await expect(completeHybrid({ builder: b.builder, demo: b.demoOf, tx: b.unsigned.tx, witness, ticket: a.unsigned.ticket, secret: SECRET, submit: false })).rejects.toThrow(/another transaction body/);
  });
});
