# Fluuix Topologies

Multilateral netting for a network of companies, on Cardano. A batch of obligations settles in one transaction: each debtor pays at most their net position, each creditor receives at least that net minus a capped fee, and the obligation NFTs burn in the same transaction. Nobody custodies the balance.

Built for the AlwaysTrue Cardano DevX Hackathon 2026 by **Hernán Nasar** (Fluuix).

Repository: <https://github.com/hnasar99/Fluuix-Topologies>

The Radar is a demo. Its books are synthetic and the token it settles is a mock with no value.

## Post-submission work (after the hackathon deadline)

**The judged submission is commit [`f4fd285`](https://github.com/hnasar99/Fluuix-Topologies/commit/f4fd285) on `main`.** Everything in this section was done after the deadline, on the `post-submission` branch, and is not part of the judged SHA. The validators deployed on preprod are unchanged.

What the branch adds:

- **Provenance check:** `just check-preprod` recompiles the validators, recovers the seeds from the creation transactions, and compares the script hashes and addresses with `frontend/public/preprod.json` and with the script bytes on chain (public Koios API, no key). Result: every hash matches (settings, obligation, netting, mock token, the three mandates), so this checkout compiles to exactly the scripts deployed on preprod. It also covers the tUSDM deployment below and reads each Settings datum from the chain.
- **Evidence manifest:** [security/evidence.sha256](security/evidence.sha256), a SHA-256 manifest of the node replies of the 17 attacks (plus L1) and of `security/preprod-attacks.json`; `just verify-evidence` checks it.
- **CI:** [.github/workflows/ci.yml](.github/workflows/ci.yml) with pinned versions (Aiken v1.1.24 checked by SHA-256, Node 22): Aiken build and tests, off-chain typecheck and tests, evidence manifest, provenance.
- **Strict end-to-end:** `E2E_STRICT=1` (or `just test-e2e-strict`) makes the devnet tests fail instead of skipping when no Yaci devnet is running.
- **More Aiken tests:** from 50 tests (48 unit + 2 property) to 92 (84 unit + 8 property) for netting and mandates; [docs/threat-model.md](docs/threat-model.md) maps each threat to its tests, mutations and preprod attack; `just mutation-test` (optional, slow) mutates `lib/logic.ak` and `lib/mandate.ak` and checks that the tests catch each mutation (last full run: 42 mutations, all killed).
- **Known limitation documented:** `agent_mandate` pins the payment credential, not the stake credential ([SECURITY.md](SECURITY.md#known-limitation-stake-credential-not-pinned)). Roadmap item; no contract change.
- **Settled with Moneta's real preprod tUSDM:** a second, separate deployment (Settings, obligation, netting and three mandates; `frontend/public/preprod-tusdm.json`) whose Settings name tUSDM instead of the mock token, next to the judged one, which is untouched. A ring of obligations denominated in tUSDM was netted in one transaction, [`f6223810…`](https://preprod.cardanoscan.io/transaction/f6223810eae983a77cdfc1094d1313d0f40fc84c48f4290ff9c0ae3f69f9f696), and the same ring was settled by an agent under its mandate, [`0549dd79…`](https://preprod.cardanoscan.io/transaction/0549dd79b7f816481680549563d57259b982c9cd1c6647f7e1588be65ecf69ee). Every transaction, the balances and how to reproduce it are in [docs/preprod-tusdm.md](docs/preprod-tusdm.md); `just check-preprod` checks this deployment against the chain too. The signing demo still runs on the judged mock deployment.
- **Hybrid CIP-30 mode (experimental, opt-in):** connect a preprod wallet and play one company while the other four stay server-signed demo wallets. The server builds the unsigned transaction, the wallet signs it (`signTx(tx, true)`), the server merges the witnesses and submits. Demo mode stays the default. Unit-tested offline; **not yet tested end-to-end with a real wallet**. See [docs/cip30-hybrid.md](docs/cip30-hybrid.md).
- [SKILL.md](SKILL.md) and [llms.txt](llms.txt) for agents (also served by the dashboard), English `lang` and title on the dashboard page.

## At a glance

- **Live demo:** <https://fluuix-topologies.vercel.app> (English by default, ES toggle).
- **What is on chain:** Cardano **preprod testnet** only. The settlement asset is a **mock token** with no value; the companies and books are **synthetic data**; the demo owner keys are published testnet wallets. Validators: `obligation`, `netting` (withdraw-0), `agent_mandate`, `settings`, `mock_stablecoin` (Aiken).
- **Tests:** `cd on-chain && aiken check` (92 tests: 84 unit + 8 property; Aiken reports 884 checks counting property runs) and `cd off-chain && npm test` (vitest), or `just test`.
- **Mandates:** each company's agent acts under an on-chain mandate (caps, period, allowlist, expiry, revoked). See [Agent mandates](#agent-mandates), [Renewing the mandates](#renewing-the-mandates) and [Attention queue](#attention-queue-mandate-rejections).

## What it does

Companies register bilateral obligations (debtor, creditor, amount, asset, due date). Both parties authorize the registration. A settlement transaction then:

- reads the network parameters from a ContractsLibrary Settings UTxO,
- runs the netting rule once, as a zero-lovelace withdrawal,
- pays creditors and returns each debtor's surplus,
- burns every obligation NFT in the batch.

The conservation rule is in [`spec/netting.md`](spec/netting.md). A rotating pool (anillo / tanda) is designed only, in [`spec/anillo.md`](spec/anillo.md), and is not implemented. Treasury agents and the on-chain mandate are in [`spec/agents.md`](spec/agents.md).

## Agentes de tesorería sobre Topologies

El agente propone y el contrato garantiza. Lo que puede hacer no vive en el proceso del agente: vive en un mandato on-chain (`agent_mandate`). La credencial de la empresa es ese script, así que el neteo no se toca.

Tres formas de conectarse:

- **Agente de Fluuix**, con las mismas herramientas.
- **Cualquier agente** (ERP o propio) por MCP. `just mcp` levanta el servidor. Sin un keystore responde el libro sintético y no firma.

```json
{
  "mcpServers": {
    "fluuix-topologies": {
      "command": "just",
      "args": ["mcp"]
    }
  }
}
```

- **El estudio, como respaldo.** Después del KYB, el operador escribe la clave del titular en el mandato. Esa clave puede todo, incluso revocar. No hace falta un agente para operar.

Niveles: leer la posición propia; proponer una obligación o una oferta de liquidez; aceptar, que siempre pide la cofirma de la contraparte; liquidar un neteo si el mandato lo permite; mover capital solo hacia scripts de la lista y dentro de los topes. Nunca pagar a una clave arbitraria, nunca reescribir el propio mandato, nunca actuar vencido o revocado.

`just agent-demo` conecta tres agentes de empresa por MCP, detectan el anillo y el deudor neto liquida en un devnet bajo su mandato. El token es mock. El diseño completo, el withdraw-0 y el cruce de superávit y déficit están en [`spec/agents.md`](spec/agents.md). El contrato de la oferta de liquidez no está: el Radar muestra los cruces del libro sintético, y la prenda de cuentas a cobrar queda como paso siguiente.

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
just mcp            # MCP server for a treasury agent
just agent-demo     # three agents settle a ring on a devnet
just -f off-chain/Justfile agent-demo-preprod   # the same cycle on the preprod deployment, ring 100 / 80 / 70
```

`just test` starts an ephemeral devnet when `yaci-devkit` is on `PATH`, runs the three-party settlement against it, and tears the devnet down. Without `yaci-devkit` the chain test skips.

To click **Liquidar lote** against preprod, copy `frontend/.env.example` to `frontend/.env` and fill `VITE_BLOCKFROST_URL` and `VITE_BLOCKFROST_PROJECT_ID`. Leave `VITE_INDEXER_URL` empty. The project id is sent as the `project_id` header, which is what a Demeter Blockfrost-compatible endpoint expects. Then `just frontend`. The Radar still draws the synthetic book. **Liquidar lote** loads `frontend/public/preprod.json` (the deployment below) and submits with the published demo wallets. That ring is already settled, so the button reports the obligations as spent until a new batch is registered.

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

For preprod, leave `INDEXER_URL` empty. Put the network, a Blockfrost-compatible URL, the project id, and a mnemonic in `off-chain/.env.local` (gitignored). Values in that file override the shared `.env`. The project id is sent as the `project_id` header when a URL is set.

```bash
CARDANO_NETWORK=preprod
BLOCKFROST_URL=
BLOCKFROST_PROJECT_ID=
MNEMONIC=
```

The frontend reads `frontend/.env` (`VITE_BLOCKFROST_URL`, `VITE_BLOCKFROST_PROJECT_ID`). Do not commit either file with real keys. The five company mnemonics in `off-chain/src/demoWallets.ts` are published devnet and preprod test keys. They have never held real value.

```bash
just deploy    # Settings, the netting stake credential, and the mock policy
just pitch     # 50 tADA and 100_000 mock to each company, then the ring, then settlement
```

Scripts are carried in the transaction witnesses. The Settings UTxO is a reference input. There is no reference-script output.

## Preprod

Deployed on 12 Dec 2026. The operator is `addr_test1qzy30uwdwps92zsls87262r7a4p52eqkj3t58pmxspsqqel2gpyctredldlpzrj82gvhucsn6h92dt3ppmeydxpd0rrsxkcll5`. After the batch it held 9,708.468710 tADA. Explorer links use [preprod.cardanoscan.io](https://preprod.cardanoscan.io).

| What | Value |
| --- | --- |
| Settings policy | [`d6768d1bdfb45ceee2579de36da87f29cc8090260dc0ff7d0222fce6`](https://preprod.cardanoscan.io/tokenPolicy/d6768d1bdfb45ceee2579de36da87f29cc8090260dc0ff7d0222fce6) |
| Settings address | [`addr_test1wrt8drgmm769emhz27w7xmdg0u5ueqysycxuplmaqg30ees8mctaa`](https://preprod.cardanoscan.io/address/addr_test1wrt8drgmm769emhz27w7xmdg0u5ueqysycxuplmaqg30ees8mctaa) |
| Settings UTxO | [`4b0841531cac2ddc40f7a1cc3f4c9a2a9e05f5b2bbb3ee868560a11076a9c191#0`](https://preprod.cardanoscan.io/transaction/4b0841531cac2ddc40f7a1cc3f4c9a2a9e05f5b2bbb3ee868560a11076a9c191) |
| Obligation policy | [`ae3c67806693072c684771228eb5b8b4284d03dc78483866badf6ade`](https://preprod.cardanoscan.io/tokenPolicy/ae3c67806693072c684771228eb5b8b4284d03dc78483866badf6ade) |
| Obligation address | [`addr_test1wzhrceuqv6fswtrggacj9r44hz6zsngrm3uyswrxht0k4hssqg9mp`](https://preprod.cardanoscan.io/address/addr_test1wzhrceuqv6fswtrggacj9r44hz6zsngrm3uyswrxht0k4hssqg9mp) |
| Netting script hash | `fecd9f15e5099f312a346c8100517f774cf6ae9f2a71c632a7dd50d9` |
| Netting stake address | [`stake_test17rlvm8c4u5ye7vf2x3kgzqz30am5ea4wnu48r33j5lw4pkgxq4060`](https://preprod.cardanoscan.io/stakeAddress/stake_test17rlvm8c4u5ye7vf2x3kgzqz30am5ea4wnu48r33j5lw4pkgxq4060) |
| Mock token policy | [`b0cbfc979b3131854c0558e4e77ca8548f9b19e2e6800242ead237b8`](https://preprod.cardanoscan.io/tokenPolicy/b0cbfc979b3131854c0558e4e77ca8548f9b19e2e6800242ead237b8) |
| Mock token unit | [`b0cbfc979b3131854c0558e4e77ca8548f9b19e2e6800242ead237b84d4f434b`](https://preprod.cardanoscan.io/token/b0cbfc979b3131854c0558e4e77ca8548f9b19e2e6800242ead237b84d4f434b) |

The pitch ring is Andes → Sur 10,000, Sur → Pampeana 8,000, Pampeana → Andes 7,000, fee cap 20 bps. Settlement left Andes at 97,000 mock (paid 3,000), Sur at 101,996 (minimum 1,996), Pampeana at 100,998 (minimum 998), and the operator with the 6-token residual.

| Step | Transaction |
| --- | --- |
| Settings | [`4b0841531cac2ddc40f7a1cc3f4c9a2a9e05f5b2bbb3ee868560a11076a9c191`](https://preprod.cardanoscan.io/transaction/4b0841531cac2ddc40f7a1cc3f4c9a2a9e05f5b2bbb3ee868560a11076a9c191) |
| Netting registration | [`c215d314c7010718e5d8a65cf9c4e12c28c9239b34093dfb4fdd7383fda90b10`](https://preprod.cardanoscan.io/transaction/c215d314c7010718e5d8a65cf9c4e12c28c9239b34093dfb4fdd7383fda90b10) |
| Fund the five companies | [`196fa09a5027947e6991b96a28f16099ab3b933981d1156db27833707c46dc44`](https://preprod.cardanoscan.io/transaction/196fa09a5027947e6991b96a28f16099ab3b933981d1156db27833707c46dc44) |
| Mint mock | [`ebf4bf3d4418e8eb80fcea10479df5cec7c83cbd5934f1a0fd5809174a5a0ea9`](https://preprod.cardanoscan.io/transaction/ebf4bf3d4418e8eb80fcea10479df5cec7c83cbd5934f1a0fd5809174a5a0ea9) |
| Register Andes → Sur | [`f8fa049f8fd75b43f648fe191a37411c8e79f91c06663ada28e3eef3d07522f7`](https://preprod.cardanoscan.io/transaction/f8fa049f8fd75b43f648fe191a37411c8e79f91c06663ada28e3eef3d07522f7) |
| Register Sur → Pampeana | [`19c541da36041b1e31723131265ce06ba326c043d52b0ecc7f88696db9374425`](https://preprod.cardanoscan.io/transaction/19c541da36041b1e31723131265ce06ba326c043d52b0ecc7f88696db9374425) |
| Register Pampeana → Andes | [`6a726e12f9e1bdc4f9970803771214b3c19cc816dde7846cad548dab824d2d65`](https://preprod.cardanoscan.io/transaction/6a726e12f9e1bdc4f9970803771214b3c19cc816dde7846cad548dab824d2d65) |
| Settlement | [`a413c84a462b47e0cd008fb17aaf3ad6bfdd43f24c08eca9f211083291eb33dc`](https://preprod.cardanoscan.io/transaction/a413c84a462b47e0cd008fb17aaf3ad6bfdd43f24c08eca9f211083291eb33dc) |

A gateway 404 arrived after the first Andes → Sur registration had already been accepted, and the retry minted a second copy ([`4b6580d6…`](https://preprod.cardanoscan.io/transaction/4b6580d6241b5757bd22a7d7f51055af90693a7bdf2616fc3b1db027737ff3df)). That copy was cancelled in [`252a00d5…`](https://preprod.cardanoscan.io/transaction/252a00d5b8443d78ecd9dfee57106380ecd13475e6e8fc691da457bbcc538d7c) before the other two legs and the settlement. `just pitch` now waits out that 404 and will not register another ring once `settleTx` is set, unless `PITCH_AGAIN=1`.

The settlement asset is a Settings field. Swapping the mock token for preprod USDCx (`31dde3db98ad05feb688d4dbb146b3b6054e1246cbcef98c79b0bf66` / `5553444378`) is a Settings update, not a code change.

### Agent mandates

On 13 Dec 2026 the MCP demo opened a mandate for Andes, Sur and Pampeana on the same deployment and settled a new ring of 100 / 80 / 70 mock. The 10_000 / 8_000 / 7_000 ring above is a separate batch. Owners are the published demo wallets. The agent keys are ephemeral and stay out of the repository. The token is still the mock.

| | Andes | Sur | Pampeana |
| --- | --- | --- | --- |
| Mandate | [`b9720b8c…`](https://preprod.cardanoscan.io/tokenPolicy/b9720b8cb0af51247f6070c5149e5cadf734cff5864eb239721e3cf4) | [`18102375…`](https://preprod.cardanoscan.io/tokenPolicy/181023754fd391fad8fb12d927c543287089660dd51f998016999b9c) | [`4d3d76e9…`](https://preprod.cardanoscan.io/tokenPolicy/4d3d76e92ee91a622dd94888df5d5d93fe8374ef36484bd36589d8a3) |
| Address | [`addr_test1wzuh…`](https://preprod.cardanoscan.io/address/addr_test1wzuhyzuvkzh4zfrlvpcv29y7tjklwdx07kryav3ewg0reaql487j0) | [`addr_test1wqvp…`](https://preprod.cardanoscan.io/address/addr_test1wqvpqgm4flfer7kclvfdjf79gv58pztxph23lxvqz6veh8qrrakm2) | [`addr_test1wpxn…`](https://preprod.cardanoscan.io/address/addr_test1wpxn6ahf9m535c3dm9yg3h6atkflaqm5aumysj7nvkya3gcgx05va) |
| Open | [`9122e7be…`](https://preprod.cardanoscan.io/transaction/9122e7be07c3d06b8cebb8da187a443fb2501f98cda99ed2fa46b5f8a75d5c7f) | [`fe4a71b1…`](https://preprod.cardanoscan.io/transaction/fe4a71b1e1501a25828e202a08c6d5f69d4e1c939dd8d42ef15a705ffa8a3403) | [`a36b842a…`](https://preprod.cardanoscan.io/transaction/a36b842a63761427ae3ba3724e604672b66764454caa9a67b9d6f62f0ec56118) |
| Stake | [`f05bc555…`](https://preprod.cardanoscan.io/transaction/f05bc555ef5f84eedd42a54a68c7e8ac06c2d6104208eb1d581ea5a972f41f8e) | [`c5fa2ff7…`](https://preprod.cardanoscan.io/transaction/c5fa2ff7a8ebd31471b17d354e29ca27610887c27f380fa09deee91f9074487a) | [`fdda84aa…`](https://preprod.cardanoscan.io/transaction/fdda84aa0dd2d965873e514ef87ce8a61f60d98bd6ebad0515090757951e35fa) |

| Step | Transaction |
| --- | --- |
| Register Andes → Sur, 100 | [`67f5f7977ec8f86cc3cf875c4e6818d7a0892e4522e3a2b146d0d481bb424dd2`](https://preprod.cardanoscan.io/transaction/67f5f7977ec8f86cc3cf875c4e6818d7a0892e4522e3a2b146d0d481bb424dd2) |
| Register Sur → Pampeana, 80 | [`c72d18d74674b41afe85557aecc7692810c387d55f5b95c0ccd41dd3f1af09fd`](https://preprod.cardanoscan.io/transaction/c72d18d74674b41afe85557aecc7692810c387d55f5b95c0ccd41dd3f1af09fd) |
| Register Pampeana → Andes, 70 | [`9d6ec5846c97336653f597845aaaf039865a1d0edb3d0c655da6135f99c75d09`](https://preprod.cardanoscan.io/transaction/9d6ec5846c97336653f597845aaaf039865a1d0edb3d0c655da6135f99c75d09) |
| Settlement | [`3586bd93a9b6ccd2313033275d2e40b43d2584110d92f1673d2f8c510ba21c00`](https://preprod.cardanoscan.io/transaction/3586bd93a9b6ccd2313033275d2e40b43d2584110d92f1673d2f8c510ba21c00) |

### Renewing the mandates

The Andes, Sur and Pampeana mandates were opened with an expiry of 20 Dec 2026 (00:24 UTC). On 13 Dec 2026 they were renewed to **31 Jan 2027 (23:59 UTC)** without redeploying anything: the expiry lives in the mandate's inline datum, not in the script parameters, so the script hashes, addresses, NFTs and the Capital allowlist (which names the other mandates' script hashes) are unchanged. `agent_mandate` lets the owner key spend the mandate with the `Owner` redeemer and recreate it with any datum as long as the NFT stays on the script, so no validator change was needed. Preprod, mock token only.

One transaction per mandate, signed by the owner key (the published demo wallet), spends the NFT output together with the capital receipts that carry a datum and recreates a single NFT output with the same terms and the new expiry. Caps, spent counter, period, allowlist, owner and agent are untouched; the mock token and tADA are conserved (receipts are folded into the NFT output). Outputs that earlier fee leftovers left without a datum cannot be spent by the validator and stay where they are. The code is [`off-chain/src/renew.ts`](off-chain/src/renew.ts) with its CLI [`renewCli.ts`](off-chain/src/renewCli.ts) (`npx tsx src/renewCli.ts 2027-01-31T23:59:00Z [--dry] [andes sur pampeana]`).

| Mandate | Renewal transaction (13 Dec 2026) |
| --- | --- |
| Andes | [`7ee029b2…`](https://preprod.cardanoscan.io/transaction/7ee029b24b41fd4bcdf0af4adb5d10a4ed33c254664fceb84ae7c3947705f1a4) |
| Sur | [`fae95b2d…`](https://preprod.cardanoscan.io/transaction/fae95b2d4f0b8d0c8a20666c4569f3bf5d58c89e15ad60963401f4e2e162a12d) |
| Pampeana | [`42a782d7…`](https://preprod.cardanoscan.io/transaction/42a782d746f6eea8a1f25d9b2995bd7fd468a05e16aaa9311a5d88aaec74fb57) |

After the renewal, through the public deployment: a Capital split of 40 from Andes to Sur and Pampeana ([`022c4c61…`](https://preprod.cardanoscan.io/transaction/022c4c61c826e6cc9ecf5b44d35ac439f69d8700078afb549731939cbe8ff9f9)), and a "Run it again" ring of 100 / 80 / 70 with settlement ([`fcf1f3c6…`](https://preprod.cardanoscan.io/transaction/fcf1f3c6f03b82b3d0bfbb5918d4cad770dab316857242ba2b1888e28c6d1e5f), [`3d4aa7ce…`](https://preprod.cardanoscan.io/transaction/3d4aa7ce02f31b44f5a76fa8ee74e0652c319850dbac6eab1fafac6e4b269f25), [`5a887eea…`](https://preprod.cardanoscan.io/transaction/5a887eea020222804cd64a7538ad494b3a4ed5aa5df3ec46bff5c612b19ba183), settlement [`222033c2…`](https://preprod.cardanoscan.io/transaction/222033c274aa3063ba1ef97770971b05e774e7af5302d37f334415f6a17e99ea)).

### Attention queue (mandate rejections)

Agents propose, the contract guarantees. When an agent asks for more than its mandate allows, nothing fails silently: the action is classified **before** it is submitted, against the live datum, with the same rules `agent_mandate` runs (`capital_ok`, `accounted`, `active`, `destinations_ok`, `netting_runs`), and lands in a **Needs attention / Requiere atención** queue (dashboard tab *Mandates*) with its reason code, what is needed, and a status: *on hold → amendment requested → approved → re-run → done* (or *discarded*). Submit and API errors that slip through are mapped to the same codes. No validator changed: the owner rewrites the datum with the existing `Owner` redeemer, same script hash, address and NFT.

- **Pre-flight:** [`off-chain/src/attention.ts`](off-chain/src/attention.ts) (`classifyCapital`, `classifySettle`, `classifyError`). The demo API runs it before signing a Capital move and streams a `rejected` event instead of submitting.
- **Amend:** `POST /api/agent/act` with `{"action":"amend","mandate":"pampeana","change":{"maxPerTx":150}}` or a template (`{"template":"supplier","params":{...}}`). Same guards as every action (kill switch, per-IP rate limit, lock, daily cap, mempool check). The public policy ([`validateAmendment`](off-chain/src/attention.ts)) keeps owner, agent and asset unchanged, caps within 1 to 1,000,000, period one of none/1h/1d/7d/30d, expiry within 1 hour to 400 days, the netting script always on the allowlist, and **only the demo mandate scripts can ever be allowlisted, never a key address or an unknown script**. Code: [`amend.ts`](off-chain/src/amend.ts) (reuses `renew.ts`).
- **Mandate creation agent** ([`mandateProposer.ts`](off-chain/src/mandateProposer.ts)): deterministic, no LLM. It reads a company's payment flows (last 28 days, synthetic data) and proposes a per-tx cap (largest payment + 25%, rounded), a weekly cap (busiest week + 50%), an allowlist of only the mandates it actually pays plus the netting script, and a 90-day expiry, with the reasons in EN/ES. The owner approves and it goes through the same amend action and policy.
- **Templates** the owner picks and adjusts: *Supplier payments*, *Intra-group rebalancing*, *Third-party agent, small payments*, and *Demo defaults (restore)*.
- **Demo defaults** (set on 13 Dec 2026): Andes and Sur 300 per tx / 1,500 per day; Pampeana 100 per tx / 400 per day, so "over the per-tx cap" shows with small values (the public API moves at most 500 mock per action).
- **Rounds are not interrupted by mandates** ([`rounds.ts`](off-chain/src/rounds.ts)): before a netting round runs, every company's part is simulated against its mandate (net outflow vs per-tx cap and period headroom, netting script allowlisted, `can_settle_netting`, not revoked, expires after the round closes). A company that does not pass is **left out of that round**, the netting is recomputed without it and the rest settles; an item "amend mandate to join the round" goes to the queue. If a leg still fails when the round runs, the adaptive planner settles the registered legs without that company and only the failing leg goes to the queue. This gate is the agent's policy, checked off chain against the on-chain datums; the demo ring itself is settled from the demo wallets.

CLI (preprod, `BLOCKFROST_URL` and `BLOCKFROST_PROJECT_ID` in the environment; owner keys are the published demo wallets):

```sh
cd off-chain
npx tsx src/amendCli.ts show                                  # live terms of the three mandates
npx tsx src/amendCli.ts check pampeana 150 sur                # pre-flight only, prints reason codes
npx tsx src/amendCli.ts amend pampeana --per-tx 150 [--dry]   # also --per-period, --period 1d, --add/--remove <id>,
                                                              #   --expiry ISO, --revoke/--unrevoke, --template <id>
npx tsx src/amendCli.ts rerun pampeana 150 sur                # re-check, then submit the Capital move
npx tsx src/amendCli.ts restore [andes sur pampeana]          # back to the demo defaults
```

Reason codes:

| Code | EN | ES | Checked by | Pre-flight | Resolution |
| --- | --- | --- | --- | --- | --- |
| `MANDATE_MISSING` | No mandate | Sin mandato | agent_mandate | yes | reissue: The owner opens (issues) a mandate. |
| `MANDATE_REVOKED` | Mandate revoked | Mandato revocado | agent_mandate | yes | amend: The owner un-revokes it (amend) or issues a new one. |
| `MANDATE_EXPIRED` | Mandate expired | Mandato vencido | agent_mandate | yes | amend: The owner extends the expiry (amend). |
| `DEST_KEY_ADDRESS` | Pays a key address | Paga a una dirección de clave | agent_mandate | yes | discard: Discard. Only the owner can pay a wallet directly; the allowlist never takes keys. |
| `DEST_NOT_ALLOWLISTED` | Destination not allowlisted | Destino fuera de la allowlist | agent_mandate | yes | amend, discard: The owner adds the destination (only known mandate scripts), or discard. |
| `DEST_SELF` | Pays itself | Se paga a sí mismo | agent_mandate | yes | discard: Discard and fix the split. |
| `OVER_PER_TX` | Over the per-tx cap | Supera el tope por tx | agent_mandate | yes | amend, discard: The owner raises the per-tx cap, or split the payment, or discard. |
| `OVER_PER_PERIOD` | Over the per-period cap | Supera el tope del período | agent_mandate | yes | wait, amend, discard: Wait for the period to reset, or the owner raises the period cap. |
| `INSUFFICIENT_BALANCE` | Not enough on the mandate | Saldo insuficiente | ledger | yes | wait, discard: Fund the mandate (or wait for receipts to be consolidated), or discard. |
| `INVALID_AMOUNT` | Invalid amount | Importe inválido | demo_api | yes | discard: Discard and fix the request. |
| `INVALID_SPLIT` | Invalid split | Reparto inválido | demo_api | yes | discard: Discard and fix the split. |
| `NETTING_NOT_PERMITTED` | Netting not permitted | Netting no permitido | agent_mandate | yes | amend: The owner enables netting (amend) or co-signs the settlement. |
| `NETTING_NOT_ALLOWLISTED` | Netting script not allowlisted | Netting fuera de la allowlist | agent_mandate | yes | amend: The owner adds the netting script to the allowlist. |
| `MISSING_SIGNATURE` | Missing signature | Falta la firma | agent_mandate | mapped from the error | rerun: Re-run, signed by the agent or the owner. |
| `TERMS_TAMPERED` | Terms changed by the agent | El agente cambió los términos | agent_mandate | mapped from the error | discard: Discard. Terms change only through an owner amendment. |
| `COUNTER_MISMATCH` | Spent counter mismatch | Contador no coincide | agent_mandate | mapped from the error | rerun: Re-run: the transaction is rebuilt from the fresh datum. |
| `NFT_VIOLATION` | NFT rule broken | Regla del NFT | agent_mandate | mapped from the error | discard: Discard. |
| `VALUE_NOT_CONSERVED` | Value not conserved | Valor no conservado | agent_mandate | mapped from the error | discard: Discard. |
| `REGISTER_MOVES_FUNDS` | Registration moves funds | El registro mueve fondos | agent_mandate | mapped from the error | discard: Discard. |
| `VALIDITY_WINDOW` | Validity window | Ventana de validez | ledger | mapped from the error | rerun: Re-run with a fresh window. |
| `CONTENTION` | UTxO contention | Contención de UTxO | ledger | mapped from the error | rerun: Re-run; the agent plans again on the new state. |
| `SCRIPT_REJECTED` | Contract rejected | El contrato rechazó | agent_mandate | mapped from the error | rerun, discard: Inspect, re-run or discard. |
| `DEMO_POLICY_LIMIT` | Over the demo limit | Supera el límite de la demo | demo_api | yes | discard: Use a smaller amount. |
| `RATE_LIMITED` | Rate limited | Límite de frecuencia | demo_api | mapped from the error | wait: Wait a few minutes and re-run. |
| `DAILY_CAP` | Daily cap reached | Tope diario | demo_api | mapped from the error | wait: Wait for 00:00 UTC and re-run. |
| `SIGNING_DISABLED` | Signing off | Firma apagada | demo_api | mapped from the error | wait: Wait until it is switched on. |
| `ACCESS_CODE_REQUIRED` | Access code required | Se requiere código de acceso | demo_api | mapped from the error | enter code: Enter code and re-run. |

Verified on preprod (13 Dec 2026):

| Step | Tx |
| --- | --- |
| Demo defaults: Andes / Sur / Pampeana (CLI `restore`) | [`21f6c5dd…`](https://preprod.cardanoscan.io/transaction/21f6c5ddfeccf7d9257f01e1c6ccf25e8ea951a9c08323a65c17fd1e06710777) [`f2e1307d…`](https://preprod.cardanoscan.io/transaction/f2e1307d67f2986730be6618e0463fa7c7802631c7be9f39de6e90db30175b1e) [`11cfae72…`](https://preprod.cardanoscan.io/transaction/11cfae72473469b487e203e148a79cbe5b9c226f4dba4638c6ddee8293acb74b) |
| CLI: `check pampeana 150 sur` → `OVER_PER_TX`; `amend --per-tx 150`; `rerun` (Capital 150); `restore` | [`3d041c59…`](https://preprod.cardanoscan.io/transaction/3d041c595f8b32a4f2f92d5f3bed550921afd401badd9956a7aab7c9f86cdf45) [`626518c9…`](https://preprod.cardanoscan.io/transaction/626518c9747ade739508b047bec3c65cf313182e2b19a24cfedf49303856ed08) [`4441e431…`](https://preprod.cardanoscan.io/transaction/4441e431a01215f54df632438e004a0fedac1e6b97133ea6a777428f4ee5d616) |
| Dashboard + demo API: "Over the per-tx cap" → queue → request → **approve & amend** (owner signs) | [`d095a9ab…`](https://preprod.cardanoscan.io/transaction/d095a9ab8fbe2b59ba9cde4dd065abf76c52719bf6882d22eaeb2b02adbf24d1) |
| Same item: **re-run** → Capital 150 Pampeana → Sur settles, item *done* | [`a7a98b1a…`](https://preprod.cardanoscan.io/transaction/a7a98b1a0b2aeafb53a9d20d1e5d052fd1ef6cb466dc8a0470bfcf535758ed33) |
| Amend form, template *Demo defaults (restore)* | [`956fe521…`](https://preprod.cardanoscan.io/transaction/956fe521dcca7dbf7ff51c991311e02d3c725231f0d05b3e5efeed1052e82dcc) |
| Admission gate: Andes per-tx set to 20; ring 100 / 80 / 70 → Andes (net 30) left out, `OVER_PER_TX` queued; the round shrinks to Sur → Pampeana 80: register, settle | [`5a39ae5c…`](https://preprod.cardanoscan.io/transaction/5a39ae5c71e3d8f324b06b8139d5eba5a97586afc63742fe75fe70cb0675d387) [`1b221a65…`](https://preprod.cardanoscan.io/transaction/1b221a65127f2eb659ea599c7f72de445c87ca521983b7eebd232396ff64cf91) [`f6ec8030…`](https://preprod.cardanoscan.io/transaction/f6ec8030dd96722f339b83dae731b52daae0d642ebe66b9a73b7392fd6e9e578) |
| Mandate creation agent: proposal for Pampeana approved (owner signs), then demo defaults restored | [`27310d17…`](https://preprod.cardanoscan.io/transaction/27310d17374d36db5feccb268b9362b431796a018e9535ddbb70f39d95752e89) [`f782b1ae…`](https://preprod.cardanoscan.io/transaction/f782b1aef187c6636848db58b0a03409b714029a26aeefdf105075f1997b4082) |
| Andes restored to the defaults | [`b7eede8a…`](https://preprod.cardanoscan.io/transaction/b7eede8aa2787882f63afefd10458ac87277198333806f0864897a0e7d3d721f) |

## Live demo

**<https://fluuix-topologies.vercel.app>**: Cardano **preprod testnet**, a **mock token** with no value, fictitious companies (**synthetic data**).

What is real:

- **Reads.** Every number in the dashboard is read live from preprod through `GET /api/bf/*`, a read-only proxy to the Blockfrost-compatible endpoint (Demeter). The key lives in a server environment variable; the browser bundle carries no key (the build is checked with `grep`). The proxy serves only the paths the dashboard reads (address UTxOs and transactions, tx details, the netting withdrawals, `blocks/latest`, scripts and datums), only for the demo's own addresses, caches answers for 15 s and rate-limits per IP.
- **Actions.** *Ask the agent*, *Run it again* and the *Topologies* balancer send real preprod transactions through `POST /api/agent/act`. The server runs the same deterministic selector as the dashboard (no LLM), or the explicit split, or a fresh ring; rechecks each mandate's caps and allowlist off chain (`planCapital`); builds the transactions with Mesh; signs; submits; and streams its progress as NDJSON. `agent_mandate` checks the caps and the allowlist again on chain.

Transactions sent through the public deployment's `/api/agent/act` (13 Dec 2026):

| Action | Tx |
| --- | --- |
| Ask the agent, "Distribute 40 from Andes: 50% to Sur, rest to Pampeana" (one Capital tx) | [`4ad8e944…`](https://preprod.cardanoscan.io/transaction/4ad8e9449e338c386713ad2917892ece96fd5859af9927a85572f7693e5032e5) |
| Run it again: register Andes → Sur 100 | [`fc57239c…`](https://preprod.cardanoscan.io/transaction/fc57239c22ea7f338ce53bae49c0620eaa7ca60ea428652e183d4a7770667434) |
| Run it again: register Sur → Pampeana 80 | [`9605723e…`](https://preprod.cardanoscan.io/transaction/9605723ee38d59b1952db23660d5533d57b50c056e8b6dd5a40a5d38c9bc9837) |
| Run it again: register Pampeana → Andes 70 | [`6ceb5422…`](https://preprod.cardanoscan.io/transaction/6ceb5422dfb0e664de5594e9b4da007ad4075674efbdf217033dab6cb02f551e) |
| Run it again: settlement of the ring in one tx (about 2 min 45 s for the four txs, streamed) | [`0a494a1a…`](https://preprod.cardanoscan.io/transaction/0a494a1a300e93272be9f438150b73ee02a5a4e4ea64009c302f7a01679cf37a) |

Earlier, the same functions bundled for Vercel and served locally against preprod:

| Action | Tx |
| --- | --- |
| Capital split: Andes 20 → Sur 50% / Pampeana 50% (fee leftover folded into the mandate output, no datum-less change) | [`aa0ff27f…`](https://preprod.cardanoscan.io/transaction/aa0ff27fefa5ff0538676694a8d15bbf3b92a572144db2cf2e5f0a0a324a74b1) |
| Run it again, register only: Andes → Sur 100 | [`1ab9d225…`](https://preprod.cardanoscan.io/transaction/1ab9d225a895266c28ff2467eb7a7fbc7e4e1b776496a3aca5418ac170949053) |
| Run it again, register only: Sur → Pampeana 80 | [`5c9f55c2…`](https://preprod.cardanoscan.io/transaction/5c9f55c2128851430420b71f62c5da11fb0c41646ec3951a0f0222d8e8e52080) |
| Run it again, register only: Pampeana → Andes 70 | [`558073dd…`](https://preprod.cardanoscan.io/transaction/558073ddef7803b5e9037802fd96fd7cced6eaa20c6f912c0d2408efa47411b6) |
| Ask the agent, "You choose the topology": netting of the ring | [`1cf412c7…`](https://preprod.cardanoscan.io/transaction/1cf412c7ac9b4e7084bb33b295cf280571b49c3def0aa235619943561884b0fe) |
| Same request: balancer Sur → Andes 30 (Capital) | [`af062d48…`](https://preprod.cardanoscan.io/transaction/af062d485c5d482270cfac1c894070c4bd5c88924ee101a55c01ddfcf00b0e61) |
| Same request: balancer Pampeana → Andes 30 (Capital) | [`5c70e8ff…`](https://preprod.cardanoscan.io/transaction/5c70e8ffc0d96c59fedb6c754639077d7cb24c6590d10384717909072acb67b6) |
| Capital Sur 10 → Andes, sent together with a second request that got `409 busy` | [`b1f5c868…`](https://preprod.cardanoscan.io/transaction/b1f5c86886bceb2dfb85d7bf45c3776ae5870d4968ddcfa63c9fa5e6a3d2d924) |

### Parallel execution, chained txs and the eUTXO view

An action is not run tx by tx. The server turns it into a **conflict graph** and colors it into batches (`off-chain/src/parallel.ts`, `planBatches`):

- Two txs **conflict** when they spend from the same owner (the UTxOs of one wallet, or one mandate) or when one needs the output of the other. A greedy coloring in dependency order gives the batches (the Radar's "lotes" idea, here for execution).
- The txs of a batch share no input, so they are built, signed and **submitted together**. The build reads each tx's inputs from the built body and the server reports whether the batch really shares none (`disjoint`).
- A tx that depends on an earlier one is **chained**: it is built on the earlier tx's unconfirmed outputs, computed locally from the built body (Mesh `after`), and submitted **without waiting for a block**. In *Run it again* the three registrations are batch 1 and the settlement is batch 2: it spends the three obligation outputs and Andes' change, none of which is in a block yet.
- A tx that cannot be chained (a second Capital from the same mandate reads the confirmed mandate datum) waits for the block of the tx before it. The plan says so.
- If a tx fails, the txs that need it are skipped, and "Retry from this step" sends the hashes of the registrations already confirmed so they are not registered twice.

Chaining worked on preprod through the Blockfrost-compatible endpoint (Demeter); the fallback of splitting the signer's UTxOs was not needed. Evidence from the public deployment (13 Dec 2026): in each run all four txs were submitted within about 7 s, before the first was confirmed. In the first two runs below all four landed **in the same block**, the settlement after the three registrations in block order; in a third run (from a script, while a second request was refused as busy) the three registrations shared a block and the settlement landed in the next one.

| Run | Txs | Block |
| --- | --- | --- |
| Run it again, browser (EN) | [`e4229dcf…`](https://preprod.cardanoscan.io/transaction/e4229dcf4922ae363a7403f747da2052926dfbdfaa107281f5d9799eb02c9cb5) [`39e35886…`](https://preprod.cardanoscan.io/transaction/39e3588629a5f8aa01260943eee180a3e2885b8712b235eb8bec5f5945cb95f6) [`d6df3ac1…`](https://preprod.cardanoscan.io/transaction/d6df3ac1383ee0114ce681b6e65d16fd0d6b25b7bd37d0d04a42705824b98ac1), settle [`5027adb4…`](https://preprod.cardanoscan.io/transaction/5027adb4fa12a6a0418b0d8f8d3cc5a811deca9c5a04eba430af0a17001a912f) | 5523621 (tx index 14, 16, 15, 17) |
| Run it again, second click right after | [`2d6da3da…`](https://preprod.cardanoscan.io/transaction/2d6da3da42e61177c192a681b314c3c23d6f2bb81e380c9692af58d9b86100c9) [`0e39fff2…`](https://preprod.cardanoscan.io/transaction/0e39fff24fe8257c8aff447b42b17691d4a28c7a6491cea133e5d4edb406de10) [`d9804d7e…`](https://preprod.cardanoscan.io/transaction/d9804d7e92b3409fb9e2d90bcacca24759eb405ac8b69cb13b8efbfdbe2c406f), settle [`29c958c3…`](https://preprod.cardanoscan.io/transaction/29c958c3c8057e522ac93f070b7146123be4a84a6e6caee54c32954221cb7fb2) | 5523636 |
| Three Capital moves from three mandates in one request | [`c2b6246a…`](https://preprod.cardanoscan.io/transaction/c2b6246adfc3eeea8785cfdda75d84e52d589092b747e071245a1fa53be3e2dd) [`00fdab7a…`](https://preprod.cardanoscan.io/transaction/00fdab7a99aca5bc35eae1e8b9ccb72f8f4b3298a904e0b3934f030089bd5df7) [`2fb4ffa5…`](https://preprod.cardanoscan.io/transaction/2fb4ffa562b930c37970c77c989c4e27c76f8285b0556b2834efcfaa7c759036) (local functions against preprod) | 5523602 |

**eUTXO view.** Every tx row (the *Running now* panel, the *Run it again* and *Ask the agent* timelines, the history) has a collapsible "eUTXO view": the inputs consumed (short `txhash#ix`, owner: wallet, mandate, obligation script; datum yes/no; the redeemer: Capital, Settle, Register for mandate spends, the script label for the others; "spends output of tx … (unconfirmed)" for chained inputs), the reference inputs, the outputs created (owner, mock and tADA, datum yes/no, NFT) and the batch ("no shared inputs"). For a tx that the server just built, it is read from the built tx body (inputs, outputs and redeemers) before the tx is even in a block; for any other tx it is read from the chain through `/txs/<hash>/utxos` and `/redeemers`. Nothing is filled in by hand. When a request is busy, the panel names the UTxOs the tx in flight is spending and whether the request spends from the same wallet or mandate; when the ledger itself refuses a tx for a spent input, the message names that UTxO.

Guards on the signing endpoint:

- `SIGNING_ENABLED`: kill switch. Anything other than `true` answers `503` and signs nothing; the reads keep working.
- Per IP: 24 requests per 10 minutes. At most 500 mock per action.
- One action in flight per instance, held until its txs are confirmed (with a start time and a 330 s TTL, so a cut-off function cannot leave it stuck; always released in `finally`), plus a mempool check on the demo addresses, answered with `409 busy` and what is in flight. The txs of one action are chained, so they never trip the lock. The browser retries a busy answer with backoff for up to 90 s while *Running now* shows what it waits for.
- `GET /api/agent/act` returns what the server knows (the action in flight and the UTxOs it spends, the demo txs in the mempool, the recent ones); the *Running now* panel under the tabs polls it, so it also shows other visitors' txs. The server logs one JSON line per lock, busy, release and error.
- **Access code.** Every signing request to `POST /api/agent/act` (agent, Run it again, capital, register, settle, amend, approving a proposed mandate) needs the header `x-demo-code` equal to the server env `DEMO_ACCESS_CODE` (constant-time compare). Missing or wrong: 401 `ACCESS_CODE_REQUIRED`. The dashboard asks for it in a small modal before the first on-chain action and keeps it in sessionStorage. Reads (`GET`, `/api/bf`) and the pre-flight checks stay open.
- Daily cap: with the access code, `DAILY_TX_CAP_WITH_CODE` (default 300) preprod transactions per day, counted **on chain** from the demo wallets' history since 00:00 UTC, so it holds across instances. (`DAILY_TX_CAP`, the old cap of 80, no longer applies because signing without the code is refused.)
- Serverless instances share no memory, so the rate limit and the lock hold per instance. The cross-instance lock is the ledger itself: two transactions that spend the same mandate or wallet UTxO cannot both land, and the loser's error is answered as "busy, retry". No external store (KV/Redis) is used.

Limits, stated plainly:

- **The signing keys are the mandate owner keys, and they are the published demo wallets** in [`off-chain/src/demoWallets.ts`](off-chain/src/demoWallets.ts) (preprod, worth nothing). The separate agent keys of the preprod mandates were lost, so the agent-key path is not exercised on preprod; for `Capital` the validator accepts the owner or the agent key, with the same caps and allowlist. Because the keys are public, anyone could sign with them outside this API: what protects the funds is the on-chain mandate (caps of 1,000,000 mock per tx and per period, the allowlist of mandate scripts, expiry), not key secrecy.
- The preprod mandates expire on **31 Jan 2027 (23:59 UTC)**; they were renewed in place on 13 Dec 2026 (see *Renewing the mandates*). After that date, `Capital` and agent settlement are refused on chain and the demo's actions will fail; the reads keep working. Testnet and mock token only.
- Each `Capital` tx brings about 9 tADA from the signer's wallet for the fee and the 2.5 tADA receipts; what is left over stays in the source mandate (with its datum, so the owner can withdraw it). The demo wallets hold a few hundred tADA each, which covers the hackathon.
- Chaining relies on the node accepting txs that spend outputs still in the mempool; it did on preprod, but a restart or a rollback of an unconfirmed parent would fail the children (they are reported as failed and can be retried). Right after a block, the indexer behind the endpoint can lag a few seconds: a second action that reads a mandate it just spent may be refused by the ledger, and is answered as busy.
- The lock and the rate limit are per serverless instance; the in-flight panel's mempool and recent lists are global (read from the chain).
- The rotating pool is a simulation; no validator exists for it.
- tADA only pays fees and min-UTxO; debts settle in the mock token. Any Cardano stablecoin can be the metered asset.
- `Capital` transactions sent before this change left the fee leftover as a change output without a datum at the source mandate; on testnet that tADA stays locked. Since this change the leftover is folded into the continuing mandate output (see below).

Deploy (Vercel, Node functions; not Edge, because Mesh loads WASM):

```sh
(cd frontend && npm ci) && (cd off-chain && npm ci)
node scripts/build-vercel.mjs          # .vercel/output: static dashboard + api/bf + api/agent/act
vercel env add BLOCKFROST_URL production < <file>          # values piped from files, never typed into a log
vercel env add BLOCKFROST_PROJECT_ID production < <file>
vercel env add SIGNING_ENABLED production                    # true, or false to switch signing off
vercel deploy --prebuilt --prod
```

Required for signing: `DEMO_ACCESS_CODE`. Optional: `DAILY_TX_CAP_WITH_CODE` (300), `ACT_PER_IP_PER_10MIN` (24), `MAX_MOCK_PER_ACTION` (500), `LOCK_TTL_SECONDS` (330). The MCP tools `distribute_capital` and `apply_topology` send their executions to the same endpoint when `TOPOLOGIES_API_URL` is set, so there is one place that signs.

## Live dashboard

```sh
# The demo API on :3001 (reads through /api/bf, signs on /api/agent/act).
# The key goes in the server's environment, never in frontend/.env.
(cd off-chain && BLOCKFROST_URL=... BLOCKFROST_PROJECT_ID=... SIGNING_ENABLED=true npx tsx vercel/dev.ts)
just frontend                            # http://localhost:5173, vite proxies /api to :3001
```

The UI is in English by default, with a Spanish alternative (EN/ES toggle in the header, saved in localStorage, or `?lang=es`). Everything runs on **preprod testnet** with a **mock token** that has no value. The companies are fictitious and their demo keys are published in this repo.

| View | What it shows | Live or simulated |
| --- | --- | --- |
| Live network | Demo wallet balances (tADA and mock), open obligation NFTs decoded from their inline datums and drawn on the graph, agent mandates with caps, spent-in-period and allowlist, and the settlement / registration / Capital history. Refreshes every 20 s, shows the last read time, and links everything to Cardanoscan. | Live, read from preprod via Blockfrost |
| Ask the agent | An instruction in English or Spanish ("Distribute 40 from Andes: 50% to Sur, rest to Pampeana", "You choose the topology"). A deterministic parser and topology selector (no LLM) explain the decision, check the mandate caps and allowlist, and can execute: the server signs through `/api/agent/act`. | Netting and Capital steps are real preprod txs; the pool is simulated |
| Run it again | Builds a fresh ring among the demo companies, registers each obligation (debtor and creditor sign), and settles it in one tx, or leaves it open for the agent. Timeline with tx links, balances before and after. | Live preprod txs |
| Topologies | The same book through netting, the balancer and the rotating pool, with before/after tables. The balancer can be executed through `agent_mandate`'s `Capital` redeemer. | Netting and balancer on-chain; pool simulated |
| Synthetic Radar | The original panels over the 12-company synthetic book. | Synthetic data |

Topology selector order (`off-chain/src/topologies.ts`, also used by the MCP tool `apply_topology`): net a closed cycle with `settle_batch`; then move surplus to deficit between mandates with `Capital`, or run the explicit split that was asked for. The rotating pool is only a simulation: no validator exists for it.

MCP tools added: `distribute_capital` (one `Capital` tx with one output per destination mandate; refuses anything over the per-tx or per-period cap, or outside the allowlist) and `apply_topology`. Without `TOPOLOGIES_NETWORK=preprod` and Blockfrost settings they dry-run on the synthetic snapshot.

Notes:

- `Capital` txs from the dashboard are signed by each mandate's **owner** key (the published demo wallet), which the validator accepts as well as the agent key. Caps and the allowlist apply either way. A `Capital` attempt to a key address outside the allowlist was refused by the mandate script during evaluation.
- The validator only allows outputs to the mandate itself or to allowlisted scripts, so the fee change cannot go back to the signer's key address. A plain change output at the mandate would carry no datum, and the validator can never spend it. So `distributeCapital` builds twice: the first pass sizes the fee, the second folds the leftover into the continuing mandate output, which keeps its datum (the owner can withdraw it), and leaves no change output (`foldChange` in `off-chain/src/capital.ts`, tested in `off-chain/src/server/server.test.ts`).
- Receipts to other mandates carry the destination mandate's datum inline, so they stay spendable under that mandate.

## Tests

```sh
cd on-chain && aiken check     # 92 tests (84 unit + 8 property), 884 checks
cd off-chain && npm test        # vitest: 168 passing, 1 skipped (the Yaci end-to-end needs a devnet)
```

`just test` runs:

- Aiken tests, including overpaying, underpaying, the wrong asset, a missing debtor signature, an obligation NFT that is not burned, and a fuzz check that positions sum to zero.
- Off-chain tests for the radar (the pitch triangle, topologies, batches) and for script parameters. The NFT name vector matches `blake2b_256` of the transaction id plus the output index as 8 big-endian bytes.
- An end-to-end settlement of a 10_000 / 8_000 / 7_000 cycle on Yaci, with a 200 bps cap, when the devnet is available.

## Deviations from the design

- The due date is stored and shown. Settlement does not compare it to the clock, so a batch can settle early.
- The contract caps the haircut. It does not require the residual to land on the operator. A key-wallet settlement sends it there. An agent settlement leaves it on the debtor, because the mandate rejects a key output.
- The netting credential is datum, not a script parameter, so the two scripts can be compiled. Changing it is a timelocked Settings proposal.
- `settings_typed` needs the `NetworkSettings { config }` wrapper.
- Devnet and preprod use the mock token. It is labeled mock and has no value. The rule never hardcodes its policy.
- The mint handler issues one obligation per transaction. A settlement burns the whole batch at once.
- The first commit of the history is the untouched `cardano-init` v0.6.1 scaffold (Aiken, MeshJS, Yaci).

## Monetization

These figures are **hypotheses**, not a forecast and not a price list.

The on-chain fee is a number of basis points on the net that actually moves, capped in Settings, and split between the accounting firm and Fluuix. Around that, a subscription per firm and per active company, a white-label implementation, and later modules (the rotating pool is the first candidate, and it is only a design today).

Illustration, using the 0.2% cap from the pitch: 100 active firms, each with USD 100,000 of gross obligations, is USD 10 million of book. If netting means 60% of that never has to move, USD 4 million does. At 0.2% that is about USD 8,000 a month, plus subscriptions. The number that matters commercially is liquidity released, not gross invoice volume.

The protocol is non-custodial: the firm does not hold client funds to run a batch, which is what makes it plausible without the firm itself becoming a deposit-taker. Netting between private parties still needs both sides to have accepted the obligation. Anything that is a regulated payment or a deposit stays with whoever already has that license.

## Layout

```
on-chain/     Aiken validators, including the agent mandate
off-chain/    MeshJS builders, radar, demo command
agents/       MCP server and the deterministic demo agent
frontend/     Network Radar (dashboard)
devnet/       Yaci DevKit
spec/         Netting rule, agents, rotating-pool design, batch size
blueprint/    CIP-57 blueprint written by `just build`
```
