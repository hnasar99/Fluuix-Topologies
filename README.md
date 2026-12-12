# Fluuix Topologies

Multilateral netting for a network of companies, on Cardano. A batch of obligations settles in one transaction: each debtor pays at most their net position, each creditor receives at least that net minus a capped fee, and the obligation NFTs burn in the same transaction. Nobody custodies the balance.

Built for the AlwaysTrue Cardano DevX Hackathon 2026 by **Hernán Nasar** (Fluuix).

Repository: <https://github.com/hnasar99/Fluuix-Topologies>

This repository was formerly named TreasuryBox-Cardano. It was renamed to Fluuix-Topologies on 12 Dec 2026.

The Radar is a demo. Its books are synthetic and the token it settles is a mock with no value.

## What it does

Companies register bilateral obligations (debtor, creditor, amount, asset, due date). Both parties authorize the registration. A settlement transaction then:

- reads the network parameters from a ContractsLibrary Settings UTxO,
- runs the netting rule once, as a zero-lovelace withdrawal,
- pays creditors and returns each debtor's surplus,
- burns every obligation NFT in the batch.

The conservation rule is in [`spec/netting.md`](spec/netting.md). A rotating pool (anillo / tanda) is designed only, in [`spec/anillo.md`](spec/anillo.md), and is not implemented.

## ContractsLibrary

The validators are new code. They use [ContractsLibrary](https://github.com/input-output-hk/contracts-library) v0.2.0, pinned in `on-chain/aiken.toml` (`contracts-library-aiken` v0.2.0, Aiken stdlib v4.0.0, compiler v1.1.24):

- **Settings** (`settings_typed`). Propose, apply and close stay the library's rules, including the timelock. Our value is `NetworkSettings { config }` because `settings_typed` only admits `Constr(0, [_])`.
- **Authorization.** Debtor and creditor are `Credential`s. A key signs; a script would approve with its own withdraw-0.
- **withdraw-0.** Netting publishes a stake registration and, on settlement, withdraws 0 lovelace so the rule sees the whole batch once.

The obligation script is parameterized only by the settings policy. The netting script is parameterized by that policy and the obligation policy, and its credential is stored in the Settings datum. That breaks the hash cycle: the obligation script can require "the netting credential named in Settings" without being compiled against a script that itself depends on the obligation policy. The operator can later point that credential at a new script through the library's propose and timelock. Until that delay passes, the credential is the one written at launch.

## Run

Requirements: Node 22, [Aiken](https://aiken-lang.org) v1.1.24, [just](https://github.com/casey/just), and, for the devnet, `npm install -g @bloxbean/yaci-devkit@0.12`.

```bash
just build          # Aiken blueprint, then the MeshJS library
just test           # validator tests, off-chain tests, and a Yaci round-trip
just frontend       # Radar at http://localhost:5173
```

`just test` starts an ephemeral devnet when `yaci-devkit` is on `PATH`, runs the three-party settlement against it, and tears the devnet down. Without `yaci-devkit` the chain test skips.

To click **Liquidar lote** against a devnet that stays up:

```bash
just -f devnet/Justfile dev    # writes INDEXER_URL into .env; leave it running
# in off-chain/.env.local (see off-chain/.env.example):
#   MNEMONIC="<24 words of a throwaway wallet>"
just demo                      # funds five companies, deploys, registers the ring
just frontend                  # then press Liquidar lote
```

`just measure` asks the same devnet how large a settlement can be. It is not part of `just test`. On this devnet a zero-net ring of 20 parties and 20 obligations fits in one transaction. 21 parties ask for more than the 16,500,000 memory units a transaction may use. The table and the transaction ids are in [`spec/batch-size.md`](spec/batch-size.md). A batch that also moves the settlement asset does more work per party; the demo settles a ring of 3, and the design's figure of about 8 parties sits inside that measured ceiling.

### Blockfrost

For preprod, leave `INDEXER_URL` empty and set either a Blockfrost-compatible URL or a project id, plus a mnemonic, in `off-chain/.env.local` (gitignored):

```bash
BLOCKFROST_URL=
BLOCKFROST_PROJECT_ID=
MNEMONIC=
```

`CARDANO_NETWORK=preprod` in the root `.env`. The frontend reads `frontend/.env` (`VITE_BLOCKFROST_URL`, `VITE_BLOCKFROST_PROJECT_ID`). Do not commit either file with real keys. The five company mnemonics in `off-chain/src/demoWallets.ts` are published devnet and preprod test keys. They have never held real value.

`just deploy` submits the scripts with that mnemonic. Copy the printed ids into the table below.

## Preprod

Not deployed in this repository yet. A funded preprod wallet and a Blockfrost (or Demeter) project are the two things left. After `just deploy` with `CARDANO_NETWORK=preprod`, fill this table:

| Script | Address or id |
| --- | --- |
| Settings policy | `pending` |
| Settings address | `pending` |
| Obligation policy | `pending` |
| Obligation address | `pending` |
| Netting script hash | `pending` |
| Mock token policy | `pending` |

The settlement asset is a Settings field. Swapping the mock token for preprod USDCx (`31dde3db98ad05feb688d4dbb146b3b6054e1246cbcef98c79b0bf66` / `5553444378`) is a Settings update, not a code change.

## Tests

`just test` runs:

- Aiken tests, including overpaying, underpaying, the wrong asset, a missing debtor signature, an obligation NFT that is not burned, and a fuzz check that positions sum to zero.
- Off-chain tests for the radar (the pitch triangle, topologies, batches) and for script parameters. The NFT name vector matches `blake2b_256` of the transaction id plus the output index as 8 big-endian bytes.
- An end-to-end settlement of a 10_000 / 8_000 / 7_000 cycle on Yaci, with a 200 bps cap, when the devnet is available.

## Deviations from the design

- The due date is stored and shown. Settlement does not compare it to the clock, so a batch can settle early.
- The contract caps the haircut. It does not require the residual to land on the operator; the transaction builder sends it there.
- The netting credential is datum, not a script parameter, so the two scripts can be compiled. Changing it is a timelocked Settings proposal.
- `settings_typed` needs the `NetworkSettings { config }` wrapper.
- Devnet and preprod use the mock token. It is labeled mock and has no value. The rule never hardcodes its policy.
- The mint handler issues one obligation per transaction. A settlement burns the whole batch at once.
- The first commit of the working branch is the untouched `cardano-init` v0.6.1 scaffold (Aiken, MeshJS, Yaci). `main` still has the placeholder README until this branch is merged.

## Monetization

These figures are **hypotheses**, not a forecast and not a price list.

The on-chain fee is a number of basis points on the net that actually moves, capped in Settings, and split between the accounting firm and Fluuix. Around that, a subscription per firm and per active company, a white-label implementation, and later modules (the rotating pool is the first candidate, and it is only a design today).

Illustration, using the 0.2% cap from the pitch: 100 active firms, each with USD 100,000 of gross obligations, is USD 10 million of book. If netting means 60% of that never has to move, USD 4 million does. At 0.2% that is about USD 8,000 a month, plus subscriptions. The number that matters commercially is liquidity released, not gross invoice volume.

The protocol is non-custodial: the firm does not hold client funds to run a batch, which is what makes it plausible without the firm itself becoming a deposit-taker. Netting between private parties still needs both sides to have accepted the obligation. Anything that is a regulated payment or a deposit stays with whoever already has that license.

## Layout

```
on-chain/     Aiken validators
off-chain/    MeshJS builders, radar, demo command
frontend/     Radar de red
devnet/       Yaci DevKit
spec/         Netting rule, rotating-pool design, batch size
blueprint/    CIP-57 blueprint written by `just build`
```
