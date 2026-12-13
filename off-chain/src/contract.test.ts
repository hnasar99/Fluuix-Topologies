import { describe, expect, it } from "vitest";

import { findValidator, hasBundledBlueprint, requireBlueprint } from "./contract.js";
import { compileScripts, nftName } from "./protocol.js";

const bundled = hasBundledBlueprint();

const SEED = {
  txHash: "0000000000000000000000000000000000000000000000000000000000000000",
  outputIndex: 0,
};

describe("blueprint", () => {
  it.runIf(bundled)("carries settings, obligation, netting and the mock token", () => {
    const blueprint = requireBlueprint();
    for (const suffix of [
      "settings_typed.mint",
      "obligation.mint",
      "obligation.spend",
      "netting.withdraw",
      "netting.publish",
      "mock_stablecoin.mint",
    ]) {
      expect(findValidator(blueprint, suffix).length).toBeGreaterThan(0);
    }
  });

  it("names an obligation NFT the way the validator does", () => {
    expect(nftName(SEED.txHash, 1)).toBe(
      "53ab70c9205987ccac8cec0d5793acbeb1a810051e8dfb45bd579d13b8b2bba8",
    );
  });

  it.runIf(bundled)("applies parameters to our compiled code", () => {
    const { deployment } = compileScripts(
      SEED,
      { kind: "key", hash: "11".repeat(28) },
      "addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqkzv3r",
      0,
    );
    expect(deployment.settingsPolicy).toMatch(/^[0-9a-f]{56}$/);
    expect(deployment.obligationPolicy).toMatch(/^[0-9a-f]{56}$/);
    expect(deployment.nettingHash).toMatch(/^[0-9a-f]{56}$/);
    expect(deployment.mockPolicy).toMatch(/^[0-9a-f]{56}$/);
    expect(deployment.settingsAddress.startsWith("addr_test")).toBe(true);
    expect(deployment.obligationAddress.startsWith("addr_test")).toBe(true);
  });
});
