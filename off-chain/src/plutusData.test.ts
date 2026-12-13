import { describe, expect, it } from "vitest";

import { decodePlutusData, readMandateDatum, readObligationDatum } from "./plutusData.js";

// Inline datums read from preprod: the Andes mandate after the first Capital
// spend, and the Pampeana -> Andes obligation of the rerun ring.
const MANDATE =
  "d8799f581cd45cb5b27269a5ee90bacdfbdfe2d28fec8479e819cd7265eb775251581c3cd4978dd9b4eb728466f2e68a31eccfaded4eae2507966c977bceb2d87a801a000f42401a000f4240000018289f581cfecd9f15e5099f312a346c8100517f774cf6ae9f2a71c632a7dd50d9581c181023754fd391fad8fb12d927c543287089660dd51f998016999b9c581c4d3d76e92ee91a622dd94888df5d5d93fe8374ef36484bd36589d8a3ff1b000001a290d60963d87980d8799f581cb0cbfc979b3131854c0558e4e77ca8548f9b19e2e6800242ead237b8444d4f434bffff";
const OBLIGATION =
  "d8799fd8799f581c4d53de834e935fb15eef699d431d534abf404e7157195c44c10214a3ffd8799f581cd45cb5b27269a5ee90bacdfbdfe2d28fec8479e819cd7265eb775251ff1846d8799f581cb0cbfc979b3131854c0558e4e77ca8548f9b19e2e6800242ead237b8444d4f434bff1b000001a2a136b5e0ff";

describe("plutus data reader", () => {
  it("reads a mandate datum field by field", () => {
    const mandate = readMandateDatum(MANDATE);
    expect(mandate.owner).toBe("d45cb5b27269a5ee90bacdfbdfe2d28fec8479e819cd7265eb775251");
    expect(mandate.canSettleNetting).toBe(true);
    expect(mandate.maxAmountPerTx).toBe(1_000_000n);
    expect(mandate.maxAmountPerPeriod).toBe(1_000_000n);
    expect(mandate.spentInPeriod).toBe(40n);
    expect(mandate.allowedScripts).toHaveLength(3);
    expect(mandate.revoked).toBe(false);
    expect(mandate.assetName).toBe("4d4f434b");
  });

  it("reads an obligation datum", () => {
    const obligation = readObligationDatum(OBLIGATION);
    expect(obligation.debtor).toEqual({ kind: "key", hash: "4d53de834e935fb15eef699d431d534abf404e7157195c44c10214a3" });
    expect(obligation.creditor.hash).toBe("d45cb5b27269a5ee90bacdfbdfe2d28fec8479e819cd7265eb775251");
    expect(obligation.amount).toBe(70n);
  });

  it("decodes negative ints, maps and constructor 102", () => {
    expect(decodePlutusData("20")).toEqual({ int: -1n });
    expect(decodePlutusData("a10102")).toEqual({ map: [[{ int: 1n }, { int: 2n }]] });
    expect(decodePlutusData("d866820880")).toEqual({ constr: 8, fields: [] });
  });

  it("rejects trailing bytes", () => {
    expect(() => decodePlutusData("0101")).toThrow();
  });
});
