import { describe, expect, it } from "vitest";

import { planSettlement } from "./chain.js";
import { hasBundledBlueprint } from "./contract.js";
import { DEMO_RING, ringInBaseUnits } from "./demoData.js";
import { mandateTerms } from "./agentCycle.js";
import { compileMandate, openMandateParts } from "./mandate.js";
import { settlementAssetFromEnv } from "./node.js";
import {
  compileScripts,
  formatUnits,
  mintMockParts,
  networkConfigData,
  settlementDecimals,
  settlementParts,
  settlementTicker,
  settlementUnit,
  settlesInMock,
  toBaseUnits,
  TUSDM_PREPROD,
  type Deployment,
} from "./protocol.js";

const bundled = hasBundledBlueprint();
const SEED = { txHash: "00".repeat(32), outputIndex: 0 };
const OPERATOR = { kind: "key" as const, hash: "11".repeat(28) };
const DEBTOR = { kind: "key" as const, hash: "29".repeat(28) };
const ADDRESS = "addr_test1qr29eddjwf56tm5shtxlhhlz6287epreaqvu6un9adm4y5w59nfe5qhfsk5ezd93hnsqyfhmeqcptezphl5dflnkvkksp4y9zn";
const json = (value: unknown) => JSON.stringify(value, (_, item) => (typeof item === "bigint" ? item.toString() : item));

function deployments(): { mock: Deployment; real: Deployment } {
  return {
    mock: compileScripts(SEED, OPERATOR, ADDRESS, 0).deployment,
    real: compileScripts(SEED, OPERATOR, ADDRESS, 0, { settlementAsset: TUSDM_PREPROD }).deployment,
  };
}

describe("settlement asset is a parameter of the deployment", () => {
  it.runIf(bundled)("a real asset replaces the mock token and nothing else in the script set", () => {
    const { mock, real } = deployments();
    expect(settlementUnit(real)).toBe(TUSDM_PREPROD.policy + TUSDM_PREPROD.name);
    expect(settlesInMock(real)).toBe(false);
    expect(real.mockScript).toBe("");
    // The validators do not mention the asset: the same seed gives the same scripts.
    expect(real.settingsPolicy).toBe(mock.settingsPolicy);
    expect(real.obligationPolicy).toBe(mock.obligationPolicy);
    expect(real.nettingHash).toBe(mock.nettingHash);
    expect(real.settingsAddress).toBe(mock.settingsAddress);
  });

  it.runIf(bundled)("the default is still the mock token, with no ticker field", () => {
    const { mock } = deployments();
    expect(settlesInMock(mock)).toBe(true);
    expect(mock.mockScript.length).toBeGreaterThan(0);
    expect(mock.mockTokenName).toBe("4d4f434b");
    expect(mock).not.toHaveProperty("settlementTicker");
    expect(settlementTicker(mock)).toBe("MOCK");
    expect(settlementDecimals(mock)).toBe(0);
  });

  it.runIf(bundled)("the Settings datum carries the asset", () => {
    const { real } = deployments();
    const data = networkConfigData(real) as { fields: { fields: unknown[] }[] };
    expect(data.fields[0]!.fields[0]).toEqual({ alternative: 0, fields: [TUSDM_PREPROD.policy, TUSDM_PREPROD.name] });
  });

  it.runIf(bundled)("a real asset cannot be minted by this code", () => {
    const { mock, real } = deployments();
    expect(() => mintMockParts(mock, [{ address: ADDRESS, amount: 1n }])).not.toThrow();
    expect(() => mintMockParts(real, [{ address: ADDRESS, amount: 1n }])).toThrow(/tUSDM/);
  });

  it.runIf(bundled)("a mandate opened in a real asset mints nothing and holds the asset", () => {
    const { mock, real } = deployments();
    const mandate = compileMandate(SEED, 0);
    const seed = { input: SEED, output: { address: ADDRESS, amount: [{ unit: "lovelace", quantity: "12000000" }] } };
    const terms = (deployment: Deployment) =>
      mandateTerms({
        owner: OPERATOR.hash,
        agent: "22".repeat(28),
        allowedScripts: [],
        assetPolicy: deployment.mockPolicy,
        assetName: deployment.mockTokenName,
        expiry: 1n,
        maxAmountPerTx: 25_000_000n,
        maxAmountPerPeriod: 50_000_000n,
      });
    const open = (deployment: Deployment) =>
      openMandateParts({ deployment, mandate, seed: seed as never, terms: terms(deployment), mockAmount: 50_000_000n });
    const withMint = open(mock);
    const without = open(real);
    expect(withMint.length).toBe(without.length + 1);
    expect(json(without)).toContain('"' + real.mockPolicy + '":{"' + real.mockTokenName + '":"50000000"}');
    const mints = (parts: unknown) => json(parts).split('"kind":"mint"').length - 1;
    expect(mints(withMint)).toBe(2); // the mandate NFT and the mock token
    expect(mints(without)).toBe(1); // the mandate NFT only
    expect(terms(real).maxAmountPerTx).toBe(25_000_000n);
    expect(mandateTerms({ owner: "a", agent: "b", allowedScripts: [], assetPolicy: "", assetName: "", expiry: 1n }).maxAmountPerTx).toBe(1_000_000n);
  });

  it.runIf(bundled)("a settlement pays the debtor's change and the receipts in the real asset", () => {
    const { real } = deployments();
    const unit = settlementUnit(real);
    const obligation = {
      input: { txHash: "aa".repeat(32), outputIndex: 0 },
      output: {
        address: real.obligationAddress,
        amount: [
          { unit: "lovelace", quantity: "5000000" },
          { unit: real.obligationPolicy + "bb".repeat(32), quantity: "1" },
        ],
      },
    };
    const debtorUtxo = {
      input: { txHash: "cc".repeat(32), outputIndex: 1 },
      output: { address: ADDRESS, amount: [{ unit: "lovelace", quantity: "3000000" }, { unit, quantity: "100000000" }] },
    };
    const parts = settlementParts({
      deployment: real,
      settings: debtorUtxo as never,
      obligations: [obligation as never],
      debtors: [OPERATOR],
      legs: [{ utxo: debtorUtxo as never, address: ADDRESS, hold: 100_000_000n, pay: 3_000_000n, lovelace: 3_000_000n }],
      receipts: [{ address: ADDRESS, amount: 1_996_000n }],
    });
    const text = json(parts);
    expect(text).toContain(unit);
    expect(text).toContain("97000000");
    expect(text).toContain("1996000");
  });
});

describe("amounts in base units", () => {
  it("scales whole units by the decimals", () => {
    expect(toBaseUnits(10, 6)).toBe(10_000_000n);
    expect(toBaseUnits(10, 0)).toBe(10n);
  });

  it("formats base units without float rounding", () => {
    expect(formatUnits(1_996_000n, 6)).toBe("1.996");
    expect(formatUnits(1_000_000_000n, 6)).toBe("1000");
    expect(formatUnits(5n, 6)).toBe("0.000005");
    expect(formatUnits(-1_500_000n, 6)).toBe("-1.5");
    expect(formatUnits(42n, 0)).toBe("42");
  });

  it("turns the demo ring into the 10 / 8 / 7 ring of a 6-decimal asset", () => {
    const ring = ringInBaseUnits(DEMO_RING, 6, 1_000_000);
    expect(ring.map((item) => item.amount)).toEqual([10_000_000, 8_000_000, 7_000_000]);
    expect(ring.map((item) => item.debtor)).toEqual(["andes", "sur", "pampeana"]);
  });

  it("nets the ring to 3 tUSDM paid by Andes, with the fee cap applied in base units", () => {
    const ring = ringInBaseUnits(DEMO_RING, 6, 1_000_000).map((item) => ({ ...item, amount: BigInt(item.amount) }));
    const plan = planSettlement(ring, 20);
    expect(plan.debtorId).toBe("andes");
    expect(plan.pay).toBe(3_000_000n);
    expect(plan.receipts).toEqual([
      { id: "sur", amount: 1_996_000n },
      { id: "pampeana", amount: 998_000n },
    ]);
    expect(plan.fee).toBe(6_000n);
  });
});

describe("settlementAssetFromEnv", () => {
  it("is undefined when nothing is set, so a deployment keeps its own mock token", () => {
    expect(settlementAssetFromEnv({})).toBeUndefined();
  });

  it("reads policy, name, ticker and decimals", () => {
    expect(
      settlementAssetFromEnv({
        SETTLEMENT_POLICY: TUSDM_PREPROD.policy.toUpperCase(),
        SETTLEMENT_ASSET_NAME: TUSDM_PREPROD.name,
        SETTLEMENT_TICKER: "tUSDM",
        SETTLEMENT_DECIMALS: "6",
      }),
    ).toEqual({ policy: TUSDM_PREPROD.policy, name: TUSDM_PREPROD.name, ticker: "tUSDM", decimals: 6 });
  });

  it("refuses a malformed policy, name or decimals", () => {
    expect(() => settlementAssetFromEnv({ SETTLEMENT_POLICY: "abc" })).toThrow(/56-character/);
    expect(() => settlementAssetFromEnv({ SETTLEMENT_POLICY: TUSDM_PREPROD.policy, SETTLEMENT_ASSET_NAME: "zz" })).toThrow(/hex/);
    expect(() => settlementAssetFromEnv({ SETTLEMENT_POLICY: TUSDM_PREPROD.policy, SETTLEMENT_DECIMALS: "-1" })).toThrow(/DECIMALS/);
  });
});
