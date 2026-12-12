// How many parties and obligations fit in one settlement on this devnet.
// Not part of `just test`: a full sweep is slow, and a too-large transaction
// is a result, not a failure of the suite.

import { MeshWallet, YaciProvider, type TxBuilder } from "@meshsdk/core";

import { deployNetwork, fund, registerObligation, settleFlat, type Party } from "./chain.js";
import { waitForUtxos } from "./protocol.js";

export const MEASURE_SIZES = [3, 6, 8, 10, 12, 14, 16, 20, 21];

export type MeasureRow = {
  parties: number;
  obligations: number;
  ok: boolean;
  txHash?: string;
  error?: string;
};

async function party(provider: YaciProvider, id: string): Promise<Party> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return { id, wallet, address: await wallet.getChangeAddress() };
}

export async function measureBatches(input: {
  builder: TxBuilder;
  provider: YaciProvider;
  operator: Party;
}): Promise<MeasureRow[]> {
  await fund(input.provider, input.operator.address, "20");
  await fund(input.provider, input.operator.address, "12000");
  await waitForUtxos(input.provider, input.operator.address, 2);

  const { deployment, settings } = await deployNetwork({
    builder: input.builder,
    provider: input.provider,
    operator: input.operator.wallet,
    networkId: 0,
    feeCapBps: 0,
    maxParties: 40,
  });

  const wallets: Party[] = [];
  for (let index = 0; index < MEASURE_SIZES[MEASURE_SIZES.length - 1]!; index += 1) {
    wallets.push(await party(input.provider, `p${index}`));
  }

  const rows: MeasureRow[] = [];
  for (const size of MEASURE_SIZES) {
    const obligations = [];
    try {
      for (let index = 0; index < size; index += 1) {
        const debtor = wallets[index]!;
        const creditor = wallets[(index + 1) % size]!;
        obligations.push(
          await registerObligation({
            builder: input.builder,
            provider: input.provider,
            operator: input.operator.wallet,
            deployment,
            settings,
            debtor,
            creditor,
            amount: 1n,
            due: 0n,
          }),
        );
      }
      const txHash = await settleFlat({
        builder: input.builder,
        provider: input.provider,
        payer: input.operator.wallet,
        deployment,
        settings,
        obligations: obligations.map((item) => item.utxo),
      });
      rows.push({ parties: size, obligations: size, ok: true, txHash });
      console.log(`size ${size}: ok ${txHash}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      rows.push({ parties: size, obligations: size, ok: false, error: message.slice(0, 500) });
      console.log(`size ${size}: failed ${message.slice(0, 300)}`);
      break;
    }
  }
  return rows;
}
