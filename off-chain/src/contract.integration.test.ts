import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, TxBuilder, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  deployNetwork,
  fund,
  mintMock,
  registerObligation,
  settleBatch,
  type Party,
} from "./chain.js";
import { hasBundledBlueprint } from "./contract.js";
import { resolveNetwork, type AppEnv } from "./node.js";
import { quantityOf, waitForUtxos } from "./protocol.js";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();
// E2E_STRICT=1 (post-submission) is the project-level alias of CARDANO_INIT_REQUIRE_DEVNET:
// with either set, this suite fails instead of skipping when it cannot run.
const strictFlag = (value: string | undefined) =>
  !["", "0", "false", "no"].includes((value ?? "").trim().toLowerCase());
const requireDevnet =
  (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "" || strictFlag(process.env.E2E_STRICT);

if (requireDevnet && !canRun) {
  describe("netting round-trip on a Yaci devnet", () => {
    it("must run when E2E_STRICT / CARDANO_INIT_REQUIRE_DEVNET is set", () => {
      throw new Error(
        indexerUrl === ""
          ? "E2E_STRICT is set but no devnet is configured (INDEXER_URL is empty). Run just test-integration, which starts one."
          : "Devnet is live but no bundled blueprint. Build the on-chain component first.",
      );
    });
  });
}

async function brewedParty(provider: YaciProvider, id: string): Promise<Party> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await fund(provider, address, "20");
  await fund(provider, address, "4000");
  await waitForUtxos(provider, address, 2);
  return { id, wallet, address };
}

(canRun ? describe : describe.skip)("netting round-trip on a Yaci devnet", () => {
  it("settles a three-party cycle inside the fee cap", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const operator = await brewedParty(provider, "operator");
    const andes = await brewedParty(provider, "andes");
    const sur = await brewedParty(provider, "sur");
    const pampeana = await brewedParty(provider, "pampeana");
    const parties = [andes, sur, pampeana];

    const env: AppEnv = {
      network: "preview",
      networkId: 0,
      provider: { kind: "yaci", url: indexerUrl, adminUrl },
      mnemonic: ["unused"],
    };
    const builder = new TxBuilder({
      network: await resolveNetwork(env, provider),
      provider,
      submitter: provider,
    });

    const { deployment, settings } = await deployNetwork({
      builder,
      provider,
      operator: operator.wallet,
      networkId: 0,
      feeCapBps: 200,
      maxParties: 8,
    });

    await mintMock({
      builder,
      provider,
      operator: operator.wallet,
      deployment,
      payments: [{ address: andes.address, amount: 20_000_000n }],
    });

    const ring = [
      { debtor: andes, creditor: sur, amount: 10_000n },
      { debtor: sur, creditor: pampeana, amount: 8_000n },
      { debtor: pampeana, creditor: andes, amount: 7_000n },
    ];
    const obligations = [];
    for (const item of ring) {
      obligations.push(
        await registerObligation({
          builder,
          provider,
          operator: operator.wallet,
          deployment,
          settings,
          debtor: item.debtor,
          creditor: item.creditor,
          amount: item.amount,
          due: 0n,
        }),
      );
    }

    const before = quantityOf(
      (await provider.fetchAddressUTxOs(andes.address)).find((utxo) =>
        quantityOf(utxo, deployment.mockPolicy + deployment.mockTokenName),
      )!,
      deployment.mockPolicy + deployment.mockTokenName,
    );

    const txHash = await settleBatch({
      builder,
      provider,
      payer: operator.wallet,
      deployment,
      settings,
      obligations,
      parties,
    });
    expect(txHash).toMatch(/^[0-9a-f]{64}$/);

    const unit = deployment.mockPolicy + deployment.mockTokenName;
    const balance = async (address: string) => {
      const utxos = await provider.fetchAddressUTxOs(address);
      return utxos.reduce((sum, utxo) => sum + quantityOf(utxo, unit), 0n);
    };
    // 200 bps on nets +2000 and +1000. Andes pays 3000 of 20000.
    expect(await balance(andes.address)).toBe(before - 3_000n);
    expect(await balance(sur.address)).toBe(1_960n);
    expect(await balance(pampeana.address)).toBe(980n);
    expect(await balance(operator.address)).toBe(60n);
  }, 600_000);
});
