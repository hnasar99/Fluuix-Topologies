import { describe, expect, it } from "vitest";

import type { MandateRecord } from "./capital.js";
import { MANDATE_TOKEN_NAME, type MandateTerms } from "./mandate.js";
import { renewedTerms, selectRenewInputs } from "./renew.js";

const terms: MandateTerms = {
  owner: "aa".repeat(28),
  agent: "bb".repeat(28),
  canSettleNetting: true,
  maxAmountPerTx: 1_000_000n,
  maxAmountPerPeriod: 1_000_000n,
  periodLength: 0n,
  periodStart: 0n,
  spentInPeriod: 170n,
  allowedScripts: ["cc".repeat(28), "dd".repeat(28)],
  expiry: 1_797_726_275_939n,
  revoked: false,
  assetPolicy: "ee".repeat(28),
  assetName: "4d4f434b",
};

describe("renewedTerms", () => {
  it("moves only the expiry", () => {
    const next = renewedTerms(terms, 1_801_000_000_000n);
    expect(next.expiry).toBe(1_801_000_000_000n);
    expect({ ...next, expiry: terms.expiry }).toEqual(terms);
  });
  it("refuses to shorten or repeat the expiry", () => {
    expect(() => renewedTerms(terms, terms.expiry)).toThrow(/not later/);
    expect(() => renewedTerms(terms, terms.expiry - 1n)).toThrow(/not later/);
  });
  it("refuses to un-revoke a revoked mandate", () => {
    expect(() => renewedTerms({ ...terms, revoked: true }, terms.expiry + 1n)).toThrow(/revoked/);
  });
});

describe("selectRenewInputs", () => {
  // A mandate datum read from preprod (Andes after its first Capital spend).
  const DATUM =
    "d8799f581cd45cb5b27269a5ee90bacdfbdfe2d28fec8479e819cd7265eb775251581c3cd4978dd9b4eb728466f2e68a31eccfaded4eae2507966c977bceb2d87a801a000f42401a000f4240000018289f581cfecd9f15e5099f312a346c8100517f774cf6ae9f2a71c632a7dd50d9581c181023754fd391fad8fb12d927c543287089660dd51f998016999b9c581c4d3d76e92ee91a622dd94888df5d5d93fe8374ef36484bd36589d8a3ff1b000001a290d60963d87980d8799f581cb0cbfc979b3131854c0558e4e77ca8548f9b19e2e6800242ead237b8444d4f434bffff";
  const record: MandateRecord = { id: "andes", hash: "ff".repeat(28), address: "addr_test1x", code: "00" };
  const utxo = (index: number, units: Record<string, bigint>, datum?: string) =>
    ({
      input: { txHash: "01".repeat(32), outputIndex: index },
      output: {
        address: record.address,
        amount: Object.entries(units).map(([unit, quantity]) => ({ unit, quantity: quantity.toString() })),
        plutusData: datum,
      },
    }) as never;
  const nftUnit = record.hash + MANDATE_TOKEN_NAME;

  it("folds receipts with a datum into the NFT output and leaves outputs without one", () => {
    const nft = utxo(0, { lovelace: 10_000_000n, [nftUnit]: 1n }, DATUM);
    const receipt = utxo(1, { lovelace: 2_500_000n }, DATUM);
    const locked = utxo(2, { lovelace: 3_000_000n });
    const found = selectRenewInputs(record, [receipt, locked, nft]);
    expect(found.nft).toBe(nft);
    expect(found.receipts).toEqual([receipt]);
    expect(found.skipped).toEqual([locked]);
    expect(found.terms.spentInPeriod).toBe(40n);
  });
  it("refuses a mandate without its NFT output or its datum", () => {
    expect(() => selectRenewInputs(record, [utxo(1, { lovelace: 3_000_000n })])).toThrow(/no NFT output/);
    expect(() => selectRenewInputs(record, [utxo(0, { lovelace: 10_000_000n, [nftUnit]: 1n })])).toThrow(/no inline datum/);
  });
});
