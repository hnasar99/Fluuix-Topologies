import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { planSettlement } from "./chain.js";
import {
  settlementDecimals,
  settlementTicker,
  settlementUnit,
  settlesInMock,
  TUSDM_PREPROD,
  type Deployment,
} from "./protocol.js";

describe("the recorded tUSDM deployment (frontend/public/preprod-tusdm.json)", () => {
  const raw = readFileSync(new URL("../../frontend/public/preprod-tusdm.json", import.meta.url), "utf8");
  const record = JSON.parse(raw) as {
    deployment: Deployment;
    settleTx: string;
    agentSettleTx: string;
    distributeTx: string;
    obligations: { txHash: string; debtor: string; creditor: string; amount: string }[];
    agentObligations: { txHash: string; debtor: string; creditor: string; amount: string }[];
    mandates: { id: string; hash: string; address: string; code: string }[];
    agentMandateBalances: Record<string, string>;
  };
  const judged = JSON.parse(readFileSync(new URL("../../frontend/public/preprod.json", import.meta.url), "utf8")) as { deployment: Deployment };
  const hash = /^[0-9a-f]{64}$/;

  it("names tUSDM as the settlement asset and carries no mock script", () => {
    expect(settlementUnit(record.deployment)).toBe(TUSDM_PREPROD.policy + TUSDM_PREPROD.name);
    expect(settlementTicker(record.deployment)).toBe("tUSDM");
    expect(settlementDecimals(record.deployment)).toBe(6);
    expect(settlesInMock(record.deployment)).toBe(false);
  });

  it("is a different set of scripts from the judged deployment, which it leaves alone", () => {
    expect(record.deployment.settingsPolicy).not.toBe(judged.deployment.settingsPolicy);
    expect(record.deployment.obligationPolicy).not.toBe(judged.deployment.obligationPolicy);
    expect(record.deployment.nettingHash).not.toBe(judged.deployment.nettingHash);
    expect(settlesInMock(judged.deployment)).toBe(true);
    expect(settlementUnit(judged.deployment)).not.toBe(settlementUnit(record.deployment));
  });

  it("records every transaction it claims, as 64-hex hashes", () => {
    for (const value of [record.settleTx, record.agentSettleTx, record.distributeTx, ...record.obligations.map((item) => item.txHash), ...record.agentObligations.map((item) => item.txHash)]) {
      expect(value).toMatch(hash);
    }
    expect(record.mandates.map((item) => item.id)).toEqual(["andes", "sur", "pampeana"]);
  });

  it("records rings that net to 3 tUSDM, and mandate balances that add up to what was funded", () => {
    for (const ring of [record.obligations, record.agentObligations]) {
      const plan = planSettlement(ring.map((item) => ({ debtor: item.debtor, creditor: item.creditor, amount: BigInt(item.amount) })), 20);
      expect(plan.pay).toBe(3_000_000n);
    }
    const held = Object.values(record.agentMandateBalances).reduce((sum, item) => sum + Number(item), 0);
    expect(held).toBeCloseTo(150, 6);
  });

  it("holds no key material", () => {
    expect(raw.toLowerCase()).not.toMatch(/mnemonic|"words"|project_id|blockfrost[a-z0-9]{20}/);
  });
});
