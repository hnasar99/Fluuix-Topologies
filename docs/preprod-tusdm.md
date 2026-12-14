# Settling in Moneta's tUSDM on preprod

> Post-submission work (after the hackathon deadline). The judged submission is commit `f4fd285`, which settles the **mock token**. Nothing here changes it: this is a **second, separate deployment** on Cardano preprod, recorded in [frontend/public/preprod-tusdm.json](../frontend/public/preprod-tusdm.json). `frontend/public/preprod.json` and the judged scripts are untouched.

**Testnet only.** tUSDM here is Moneta's preprod faucet token. It has no value. The companies are the same synthetic demo companies and their published test keys.

Everything below was run on 14 Dec 2026, between 10:36 and 10:46 (America/Buenos_Aires), and every hash was read back from the chain with the public Koios API.

## What was proven on chain

- A deployment whose Settings name tUSDM as the settlement asset: obligations are denominated in tUSDM, and the netting rule and the agent mandates move real tUSDM.
- A ring of three obligations (10 / 8 / 7 tUSDM) settled in **one** netting transaction by the key wallets.
- The same ring between three **agent mandates**, with the obligations authorized by the agents and the settlement signed by the net debtor's agent under its mandate.

What was **not** done: the dashboard's signing server, the Radar button and the agent panel still run on the judged mock deployment. Only the read-only dashboard views can show this deployment (`?asset=tusdm`, see below), and that view was type-checked and built but not opened in a browser.

## The asset is a parameter of Settings, not of the scripts

The validators never mention the settlement asset. It lives in the Settings datum (`config.settlement_asset`), and each obligation and mandate datum repeats it. So "settle in tUSDM" means a new Settings UTxO that names tUSDM, plus the scripts parameterized by that new Settings. The new deployment therefore has its own hashes:

| | judged (mock) | tUSDM |
|---|---|---|
| Settings policy | `d6768d1b…` | `bb5afc159308997118a2c8f6d0d498d86924477fe8e7ecc7837aeb97` |
| Settings address | `addr_test1wrt8drgm…` | `addr_test1wza44lq4jvyfjugc5ty0d5x5nrvxjfz80l5w0mx8sdawh9cd9lxd2` |
| Obligation policy | `ae3c6780…` | `4569886978edcab64187bcebb403f323836a53333f13aeba97a2c4c3` |
| Obligation address | `addr_test1wzhrceuq…` | `addr_test1wpzknzrf0rku4djps77whdqr7v3cx6jnxvl38t46j73vfsc387k6n` |
| Netting script | `fecd9f15…` | `2a602136e3ff9f72e49ccad08b998e5a54823bb140b3ee3ad21810a5` |
| Settlement asset | mock `b0cbfc97…4d4f434b` | tUSDM `e675b46e4d2242c991a8932a99db3044e80515ae14b4c4ccf6b3f4c9` + `0014df10745553444d` (CIP-67 label 333 + "tUSDM"), 6 decimals |
| Fee cap / party limit | 20 bps / 12 | 20 bps / 12 |

Mandates (agent_mandate, one per company, parameterized by their own seed):

| Company | Mandate script hash | Address |
|---|---|---|
| Andes | `ff76ab02136ec6da26f1a168a09ea8e068da26540d43e485bb00301b` | `addr_test1wrlhd2czzdhvdk3x7xsk3gy74rsx3k3x2sx58ey9hvqrqxcq8egdx` |
| Sur | `63c5dfc9f5fff663ae05d9b75cedf5d1e8f934b31ca46d97d83c1093` | `addr_test1wp3uth7f7hllvcawqhvmwh8d7hg737f5kvw2gmvhmq7ppycj2lzhz` |
| Pampeana | `cef26c0091627c51e901d37a03cc59f5255f0de5f34ae753e79c276d` | `addr_test1wr80ymqqj938c50fq8fh5q7vt86j2hcduhe54e6nu7wzwmghr40c5` |

Mandate caps are in base units: 25 tUSDM per transaction and 50 tUSDM per period. The mandate owners are the published demo keys; the agents' keys were brewed for this run and are not published (they hold nothing and sign only inside the mandate).

## Transactions

Times are America/Buenos_Aires (UTC-3), 14 Dec 2026. All links are Cardanoscan preprod.

| Step | Time | Transaction | tUSDM movement |
|---|---|---|---|
| Deploy Settings (names tUSDM) | 10:36 | [`9254c2443f…127735`](https://preprod.cardanoscan.io/transaction/9254c2443fc3fd1f8658656d35cd5959710e279c2605e52305213ad2dc127735) | – |
| Register the netting credential | 10:36 | [`47169df8c1…19cc5a`](https://preprod.cardanoscan.io/transaction/47169df8c1539167d9377acc9b4b43fbc09d0c269f60453cc7d5fee6cb19cc5a) | – |
| **Distribution** from the deployer to the 5 companies | 10:36 | [`c7ee89fef8…5ff022`](https://preprod.cardanoscan.io/transaction/c7ee89fef82d7358b4a7b6a507e675b4b4b82bcd5b3cee7c784e093b0d5ff022) | deployer → Andes, Sur, Pampeana, Litoral, Cuyo: 100 each |
| **Ring registration** Andes owes Sur 10 | 10:37 | [`6392c5bee5…af157b`](https://preprod.cardanoscan.io/transaction/6392c5bee5aaeb4e385fdbaca809fd2c380ff9d6e7059957087131c720af157b) | – (mints the obligation NFT) |
| Ring registration Sur owes Pampeana 8 | 10:37 | [`bd86b991a1…016cad`](https://preprod.cardanoscan.io/transaction/bd86b991a1924d255dce37c51857b13a58290bf17b959298f4dc7ebafb016cad) | – |
| Ring registration Pampeana owes Andes 7 | 10:37 | [`9ea6842bd6…e1a55d`](https://preprod.cardanoscan.io/transaction/9ea6842bd64503b701f420bba9eb255170099c5cc92e9b30f3bd6cbc00e1a55d) | – |
| **Netting settlement** (key wallets) | 10:37 | [`f6223810ea…f9f696`](https://preprod.cardanoscan.io/transaction/f6223810eae983a77cdfc1094d1313d0f40fc84c48f4290ff9c0ae3f69f9f696) | Andes pays 3; Sur receives 1.996; Pampeana receives 0.998; deployer (fee) 0.006; three NFTs burned |
| Open mandate · Andes | 10:39 | [`2fa8bda288…bdfc10`](https://preprod.cardanoscan.io/transaction/2fa8bda28822e6c9411b2b9cca910117666c4732e134961d2c4c0537dcbdfc10) | deployer → mandate: 50 |
| Open mandate · Sur | 10:39 | [`5e766a1b80…a2ac5c`](https://preprod.cardanoscan.io/transaction/5e766a1b800f3568ca0c44a1246a83655edacfbc952e22c515b2a424daa2ac5c) | deployer → mandate: 50 |
| Open mandate · Pampeana | 10:40 | [`2564c1c2f7…531321`](https://preprod.cardanoscan.io/transaction/2564c1c2f76b5321bbfad5d37767d613cb94597038a58e41882878d4b0531321) | deployer → mandate: 50 |
| Stake credential · Andes / Sur / Pampeana | 10:39–10:40 | [`e13f2e841c…1b8b40`](https://preprod.cardanoscan.io/transaction/e13f2e841c9f1db4e3adabf5653dc37c2309867c2f890d022d4d0875a31b8b40), [`fe0bccde60…c0ddf0`](https://preprod.cardanoscan.io/transaction/fe0bccde60bc8d7fdd57a7069cd6b7faec026e1b2730a72c265922d988c0ddf0), [`a6bf277607…737433`](https://preprod.cardanoscan.io/transaction/a6bf2776079a5816c3ffb48c22604ead1ad083a58855e868835cd2923f737433) | – (lets the mandate be a withdraw-0 credential) |
| Agent registers Andes → Sur 10 (both agents authorize) | 10:44 | [`24c1444814…8eb153`](https://preprod.cardanoscan.io/transaction/24c14448148d94665fce06fc12eb657ca63c7307c43905802f37987ffd8eb153) | – |
| Agent registers Sur → Pampeana 8 | 10:45 | [`4e581e001a…68f658`](https://preprod.cardanoscan.io/transaction/4e581e001a26c9635f6712f949d5c6c2892dbdab1e107b7f41cc2e21c868f658) | – |
| Agent registers Pampeana → Andes 7 | 10:45 | [`4bfa807a47…ad0e1d`](https://preprod.cardanoscan.io/transaction/4bfa807a47516b1bfc822255b15358665af86eaf564774c6669ea094efad0e1d) | – |
| **Agent settlement** (Andes' agent, under its mandate) | 10:46 | [`0549dd79b7…cf69ee`](https://preprod.cardanoscan.io/transaction/0549dd79b7f816481680549563d57259b982c9cd1c6647f7e1588be65ecf69ee) | Andes' mandate pays 3; Sur's mandate +1.996; Pampeana's mandate +0.998; the 0.006 haircut stays on Andes' mandate |

One transaction of the agent run (`de901f76…`, the first obligation registration of that attempt) was submitted and never reached a block; Koios has no record of it. The run resumed from its saved state, re-used the three already-open mandates and registered the obligations again (the hashes above). No funds were involved in the lost one.

## tUSDM balances

Before this work the deployer held **1,000 tUSDM** and every other address held 0. After the agent settlement:

| Holder | Before | After |
|---|---|---|
| Deployer | 1,000 | **350.006** (kept as a reserve; includes the 0.006 fee of the key-wallet settlement) |
| Andes (wallet) | 0 | 97 (100 − 3) |
| Sur (wallet) | 0 | 101.996 |
| Pampeana (wallet) | 0 | 100.998 |
| Litoral (wallet) | 0 | 100 |
| Cuyo (wallet) | 0 | 100 |
| Andes (mandate) | 0 | 47.006 |
| Sur (mandate) | 0 | 51.996 |
| Pampeana (mandate) | 0 | 50.998 |
| Obligation script | 0 | 0 |
| **Total** | 1,000 | **1,000** |

The tADA the deployer spent on fees, min-ADA and the mandates went from about 7,604.9 to about 7,518.8.

## Provenance

`just check-preprod` now covers both deployments. For the tUSDM one it recompiles the validators from this checkout, recovers each seed from the creation transaction (public Koios API, no key), and compares the settings, obligation, netting and three mandate hashes and addresses with the record **and** with the script bytes the chain holds. It also reads the Settings datum from the chain and checks that its settlement asset, fee cap, party limit and netting hash are the recorded ones. Result: every row matches.

## Reproduce

```sh
# off-chain/.env.local: CARDANO_NETWORK=preprod, BLOCKFROST_URL, BLOCKFROST_PROJECT_ID, MNEMONIC (a deployer that holds the token)
just tusdm-deploy       # Settings naming tUSDM + the netting credential -> frontend/public/preprod-tusdm.json
just tusdm-pitch        # send tUSDM to the five companies, register the 10 / 8 / 7 ring, net it
just tusdm-agent-ring   # three mandates funded with tUSDM, the ring between them, settled by the net debtor's agent
just check-preprod      # provenance for both deployments
```

The asset is configured with `SETTLEMENT_POLICY`, `SETTLEMENT_ASSET_NAME` (hex), `SETTLEMENT_TICKER` and `SETTLEMENT_DECIMALS` (see `off-chain/src/node.ts`); `DEPLOYMENT_FILE` chooses where the record is written, so the judged `preprod.json` is never overwritten. Without those variables everything behaves as before and settles in the mock token. A real token cannot be minted by this code, so the distribution and the mandate funding are paid from the deployer's own wallet.

## Dashboard

Open the dashboard with `?asset=tusdm` to read `/preprod-tusdm.json`: the live view then shows tUSDM balances, obligations, mandates and history with the token's decimals and its ticker, and finds the settlements through the new deployment's netting credential. Without the parameter the dashboard reads the judged mock deployment, as before.

## Limits

- The five demo wallets of the mock deployment also hold tUSDM now, in separate UTxOs. The mock flow selects by its own token unit, so it does not pick them as payment; it was not re-run after the distribution.
- Obligations here are 10 / 8 / 7 tUSDM, the Radar's ring divided by a million. The Radar's own book (millions) is not settled on this deployment.
- Amounts in the contracts are integers of base units; the 20 bps haircut of a 2 tUSDM net is 0.004 tUSDM, which is why Sur receives 1.996. The 0.006 total is the sum of the haircuts, paid to the deployer by the key-wallet settlement and left on Andes' mandate by the agent settlement.
