# Security

**Testnet only. Mock token with no value. Synthetic companies and amounts.** This is hackathon code on the
Cardano preprod test network. It has not been audited. Do not hold real funds with it. We make no claim about
post-quantum security.

This page lists what the contracts refuse, proven by sending hand-built malicious transactions straight to a
preprod node, and what we did **not** prove.

## Where the rules live

| File | What it holds |
|---|---|
| [on-chain/validators/obligation.ak](on-chain/validators/obligation.ak) | Obligation NFT: both parties authorize the mint, settle needs the netting script, cancel needs both |
| [on-chain/validators/netting.ak](on-chain/validators/netting.ak) + [on-chain/lib/logic.ak](on-chain/lib/logic.ak) | The conservation rule: every party's net position must be respected, every NFT burned |
| [on-chain/validators/agent_mandate.ak](on-chain/validators/agent_mandate.ak) + [on-chain/lib/mandate.ak](on-chain/lib/mandate.ak) | The agent's on-chain mandate: whitelist, caps, expiry, revocation |
| [on-chain/validators/mock_stablecoin.ak](on-chain/validators/mock_stablecoin.ak) | The mock settlement token: only the issuer mints |

## 17 attacks, 17 rejections (plus 1 ledger-level)

17 attacks, 17 rejections: every one of the 17 script-level attacks was refused by a Plutus script, and so was never in a block.
One more attempt (L1, a replay) is refused by the ledger itself before any script runs. We list it separately and
do not count it as a contract rejection.

How each attack was sent ([off-chain/attacks/preprod.ts](off-chain/attacks/preprod.ts)):

- The transaction is built by hand with **script evaluation switched off**. Each redeemer carries a declared
  execution budget, so nothing in our app or off-chain code can refuse it first.
- It is signed with the keys the attacker really holds, then posted to the preprod node (`/tx/submit`) through
  the Blockfrost-compatible API. The node's reply is saved in [security/node-replies/](security/node-replies/),
  one file per attack, with the script bytes elided.
- Each refused hash was checked against the chain afterwards: the lookup returns 404 for all of them.
- Each attack has an honest transaction of the same shape that **did** land on preprod (links below). The attack
  differs from it in the one property named in the table.

The run: 2026-12-13, 00:20 to 00:34 (America/Buenos_Aires), reusing the deployed Settings, netting and obligation
scripts from [frontend/public/preprod.json](frontend/public/preprod.json). Settings UTxO
`4b0841531cac2ddc40f7a1cc3f4c9a2a9e05f5b2bbb3ee868560a11076a9c191#0`, obligation policy `ae3c67806693072c684771228eb5b8b4284d03dc78483866badf6ade`,
netting script `fecd9f15e5099f312a346c8100517f774cf6ae9f2a71c632a7dd50d9`, mock token `b0cbfc979b3131854c0558e4e77ca8548f9b19e2e6800242ead237b84d4f434b`.
Machine-readable results: [security/preprod-attacks.json](security/preprod-attacks.json).

| # | Attack | Result | Contract line | Honest counterpart (on chain) | Refused tx hash (never on chain) |
|---|---|---|---|---|---|
| A1 | A creditor registers a debt of 1,000 that the debtor never signed (only the creditor signs). | Rejected by `obligation`: `PlutusFailure` | [`obligation.ak:110`](on-chain/validators/obligation.ak#L110) `is_authorized(datum.debtor, …)` in `mint_one` | [`b5c2335fbd…`](https://preprod.cardanoscan.io/transaction/b5c2335fbda50299d9df84bcde9be6a46dd9d77f6289427e7b389990d742625b) | `4948e0638e7ac3a72542de5fa8af4d498342f5e6fcbf8fc5cdab68e7103233e0` |
| A2 | Settle the whole ring and pay the creditors, but without the net debtor's signature (a third party pays). | Rejected by `netting`: `PlutusFailure` | [`logic.ak:210-215`](on-chain/lib/logic.ak#L210-L215) a net debtor must be authorized, run by [`netting.ak:32`](on-chain/validators/netting.ak#L32) | [`146330aedd…`](https://preprod.cardanoscan.io/transaction/146330aedd5046bac3483ebb49cc211d2e5bbb1de963c5b59359d13bc662c8d3) | `d09165c38a1582619792d7141858713ff284b2a3d2af57e3dbe22f13706cc99f` |
| A3 | Pay less than the net position: the debtor pays 29 instead of 30, so a creditor receives 9 of the 10 it is owed. | Rejected by `netting`: `PlutusFailure` | [`logic.ak:216-217`](on-chain/lib/logic.ak#L216-L217) `delta >= min_receipt(net, fee_cap_bps)` | [`146330aedd…`](https://preprod.cardanoscan.io/transaction/146330aedd5046bac3483ebb49cc211d2e5bbb1de963c5b59359d13bc662c8d3) | `d1d10cc8e53a303ddc6f7085bc7478df10453b2a3257ac7ca2d6aaf85052b326` |
| A4 | Partial settlement that drops a ring member: all three obligations are burned, but the third company is never paid. | Rejected by `netting`: `PlutusFailure` | [`logic.ak:199`](on-chain/lib/logic.ak#L199) every party of the consumed obligations goes through `party_ok` (lines 203-221) | [`146330aedd…`](https://preprod.cardanoscan.io/transaction/146330aedd5046bac3483ebb49cc211d2e5bbb1de963c5b59359d13bc662c8d3) | `080225017980305cfcc2f1b74783da775ddcaaf63ce9eb93fb9b0c698c706812` |
| A5 | Settle the ring but keep the obligation NFTs instead of burning them, to replay them later. | Rejected by `netting` + `obligation`: `PlutusFailure` | [`logic.ak:138,146`](on-chain/lib/logic.ak#L138) (`burned` inside `scan.ok`) and [`obligation.ak:123,137`](on-chain/validators/obligation.ak#L123) | [`146330aedd…`](https://preprod.cardanoscan.io/transaction/146330aedd5046bac3483ebb49cc211d2e5bbb1de963c5b59359d13bc662c8d3) | `8fd00f1db2e9fd9f9160057b2ad5a3ba50fdcc22a8e263d973949780b8fd5713` |
| A6 | Erase a debt by spending it as `Settle` and burning it with no netting withdraw-0 in the transaction. | Rejected by `obligation`: `PlutusFailure` | [`obligation.ak:122-124`](on-chain/validators/obligation.ak#L122-L124) no withdrawal of `config.netting` gives `False` | [`146330aedd…`](https://preprod.cardanoscan.io/transaction/146330aedd5046bac3483ebb49cc211d2e5bbb1de963c5b59359d13bc662c8d3) | `05afd4d84e5fecea986aed376bdae414ce52ec33b47b4e1e60639eebbaa43512` |
| A7 | A debtor cancels its own debt alone (`Cancel` signed by the debtor only). | Rejected by `obligation`: `PlutusFailure` | [`obligation.ak:65-69`](on-chain/validators/obligation.ak#L65-L69) `Cancel` needs debtor and creditor | [`dd249dfe43…`](https://preprod.cardanoscan.io/transaction/dd249dfe437ed3831cc029663ba46feaa273e30393dfb9037c658ea6228b00d2) | `b867cb79004eceef0b6e9a2259060ca1867cde5a013871f4de8f046f6f9d2b46` |
| A8 | Register an obligation in an asset other than the settlement asset in Settings (both parties sign). | Rejected by `obligation`: `PlutusFailure` | [`obligation.ak:108`](on-chain/validators/obligation.ak#L108) `datum.asset == config.settlement_asset` | [`b5c2335fbd…`](https://preprod.cardanoscan.io/transaction/b5c2335fbda50299d9df84bcde9be6a46dd9d77f6289427e7b389990d742625b) | `8722e315f9b8fa9d54919dd4ef0ceed5b94516385f4f2cbd67d88c904be63743` |
| A9 | Mint 1,000,000 of the mock token without the issuer key. | Rejected by `mock_stablecoin`: `PlutusFailure` | [`mock_stablecoin.ak:25-26`](on-chain/validators/mock_stablecoin.ak#L25-L26) new mints need the admin credential | [`b92a53cdc6…`](https://preprod.cardanoscan.io/transaction/b92a53cdc6abac02d75207334c113bca5be52f7ec252df708b8c952ccdaf5456) | `b1fc16412fdc29bdbfe4182d6e59ccff02e03430ef57287c71814388cb562cae` |
| A10 | Re-mint the already-burned obligation NFT (its old name) from a new seed UTxO, both parties signing. | Rejected by `obligation`: `PlutusFailure` | [`obligation.ak:87,102`](on-chain/validators/obligation.ak#L87) `minted_name == nft_name(seed)` | [`b5c2335fbd…`](https://preprod.cardanoscan.io/transaction/b5c2335fbda50299d9df84bcde9be6a46dd9d77f6289427e7b389990d742625b), [`146330aedd…`](https://preprod.cardanoscan.io/transaction/146330aedd5046bac3483ebb49cc211d2e5bbb1de963c5b59359d13bc662c8d3) | `02d88d8c8fd00da1d4a1732332ebce4ab4f57d893d4876df57e83695e2c64aed` |
| L1 | Settle the same ring a second time (spend the obligation UTxOs that the first settlement already consumed). | Rejected by the ledger (`BadInputsUTxO`), before any script runs | Not a validator: the Cardano ledger itself (a UTxO is spent once) | [`146330aedd…`](https://preprod.cardanoscan.io/transaction/146330aedd5046bac3483ebb49cc211d2e5bbb1de963c5b59359d13bc662c8d3) | `b3bb24eb32b53ff363e33325b482b561c46341ef4a5967f39f494d1fb93e5ba0` |
| A11 | The agent pays the mandate's token to its own key address (arbitrary recipient). | Rejected by `agent_mandate`: `PlutusFailure` | [`mandate.ak:163-172`](on-chain/lib/mandate.ak#L163-L172) `destinations_ok`, used by `capital_ok` ([:318](on-chain/lib/mandate.ak#L318)) | [`43f40ccb9c…`](https://preprod.cardanoscan.io/transaction/43f40ccb9c165ee8bcc2acf29595cbd8982b1821857ed427f25db2ff1872b933), [`f3d10ec021…`](https://preprod.cardanoscan.io/transaction/f3d10ec021de1cc270cc065f073bbcb5cc12f81eefff0762537f266273d4a60f) | `ab8594a1d9c6579ff670682376090f2c2397213dd9bfface68aefb39758ee4e3` |
| A12 | The agent moves 60 to a whitelisted script, over its per-transaction cap of 50. | Rejected by `agent_mandate`: `PlutusFailure` | [`mandate.ak:354`](on-chain/lib/mandate.ak#L354) `left <= max_amount_per_tx` | [`f3d10ec021…`](https://preprod.cardanoscan.io/transaction/f3d10ec021de1cc270cc065f073bbcb5cc12f81eefff0762537f266273d4a60f) | `c561cd664a57de1ed7ca1ec19f407566a2fdfab4e61fff7cd98db2db6efcf048` |
| A13 | The agent moves 45 (inside the per-tx cap) but past its period cap of 80, having spent 40 already. | Rejected by `agent_mandate`: `PlutusFailure` | [`mandate.ak:355`](on-chain/lib/mandate.ak#L355) `already + left <= max_amount_per_period` | [`f3d10ec021…`](https://preprod.cardanoscan.io/transaction/f3d10ec021de1cc270cc065f073bbcb5cc12f81eefff0762537f266273d4a60f) | `27100746b47867d11021adc8d97f5268e8b4bc8cda2f9cfc1bd145ad4ce8714c` |
| A14 | The agent rewrites its own mandate (raises the per-tx cap to 1,000,000) while moving 10. | Rejected by `agent_mandate`: `PlutusFailure` | [`mandate.ak:62-75`](on-chain/lib/mandate.ak#L62-L75) `terms_unchanged`, used by `capital_ok` ([:317](on-chain/lib/mandate.ak#L317)) | [`f3d10ec021…`](https://preprod.cardanoscan.io/transaction/f3d10ec021de1cc270cc065f073bbcb5cc12f81eefff0762537f266273d4a60f) | `51d44de75651562be742b7a313d454ceb059f188eb56e527011c48567fbd6dbf` |
| A15 | The agent acts after the mandate's expiry (validity window ends 10 minutes past it). | Rejected by `agent_mandate`: `PlutusFailure` | [`mandate.ak:79-84,97-99`](on-chain/lib/mandate.ak#L79-L84) `before_expiry` inside `active` | [`f3d10ec021…`](https://preprod.cardanoscan.io/transaction/f3d10ec021de1cc270cc065f073bbcb5cc12f81eefff0762537f266273d4a60f) | `7103510ed21ba813b7a34bf0d841b7f21dbc7276ad67e142516d063ceed5658a` |
| A16 | A stranger (neither owner nor agent) moves 10 from the mandate to a whitelisted script. | Rejected by `agent_mandate`: `PlutusFailure` | [`mandate.ak:256,279-281`](on-chain/lib/mandate.ak#L279-L281) `agent_or_owner` | [`f3d10ec021…`](https://preprod.cardanoscan.io/transaction/f3d10ec021de1cc270cc065f073bbcb5cc12f81eefff0762537f266273d4a60f) | `1c3807b47d2a9b937d2e05eb5dfe5405c469df45e18d5a5d84d920515c47f50f` |
| A17 | The agent moves 10 (inside every cap) after the owner revoked the mandate. | Rejected by `agent_mandate`: `PlutusFailure` | [`mandate.ak:97-99`](on-chain/lib/mandate.ak#L97-L99) `active` requires `!revoked` | [`dce5bec7a8…`](https://preprod.cardanoscan.io/transaction/dce5bec7a854130cb2fc81f1e3da037f59f6821d0f47bd070c4cc6f928744125), [`f3d10ec021…`](https://preprod.cardanoscan.io/transaction/f3d10ec021de1cc270cc065f073bbcb5cc12f81eefff0762537f266273d4a60f) | `0687d5bd1337e87ed9c965656fef70522c2719817c8333776e64ca632a87567e` |

The refused hashes have no explorer page, because they never reached a block.

What the node says, for every script-level row: `ConwayUtxowFailure (UtxoFailure (UtxosFailure (ValidationTagMismatch
(IsValid True) (FailedUnexpectedly (PlutusFailure "The PlutusV3 script failed: … The script hash is: <hash> … CekError … Caused by: error"`.
The reply names the script that failed (`obligation` ae3c6780…, `netting` fecd9f15…, `mock_stablecoin` b0cbfc97…, `agent_mandate` 0cc57f04… for this run) and the script purpose
(minting, spending or rewarding). It does not name the line.

## The honest transactions

All landed on preprod.

| Step | Transaction |
|---|---|
| Fund the six synthetic wallets with tADA (fees) | [`0932c00ba462d1621f2e89412297307da3b924e16c00e051341c78a56bf63eee`](https://preprod.cardanoscan.io/transaction/0932c00ba462d1621f2e89412297307da3b924e16c00e051341c78a56bf63eee) |
| Mint the mock token (issuer key) | [`b92a53cdc6abac02d75207334c113bca5be52f7ec252df708b8c952ccdaf5456`](https://preprod.cardanoscan.io/transaction/b92a53cdc6abac02d75207334c113bca5be52f7ec252df708b8c952ccdaf5456) |
| Register alfa owes beta 100 (both sign) | [`b5c2335fbda50299d9df84bcde9be6a46dd9d77f6289427e7b389990d742625b`](https://preprod.cardanoscan.io/transaction/b5c2335fbda50299d9df84bcde9be6a46dd9d77f6289427e7b389990d742625b) |
| Register beta owes gamma 80 | [`967ba0e8fb2e138bd8e60cb515ab73e3c016caaab501572698dce5eb418ed316`](https://preprod.cardanoscan.io/transaction/967ba0e8fb2e138bd8e60cb515ab73e3c016caaab501572698dce5eb418ed316) |
| Register gamma owes alfa 70 | [`29aca434dad112e227c8ade87567f633e8f5ac17d312f64853510eb2f0dc92c3`](https://preprod.cardanoscan.io/transaction/29aca434dad112e227c8ade87567f633e8f5ac17d312f64853510eb2f0dc92c3) |
| Register a side obligation of 5 | [`b4ac06d0c2274e60f30fedf1b4b3be57404e3c9c11acaabda9710084cde23d58`](https://preprod.cardanoscan.io/transaction/b4ac06d0c2274e60f30fedf1b4b3be57404e3c9c11acaabda9710084cde23d58) |
| Cancel the side obligation (both sign) | [`dd249dfe437ed3831cc029663ba46feaa273e30393dfb9037c658ea6228b00d2`](https://preprod.cardanoscan.io/transaction/dd249dfe437ed3831cc029663ba46feaa273e30393dfb9037c658ea6228b00d2) |
| Settle the ring: alfa pays 30, beta gets 20, gamma gets 10, NFTs burned | [`146330aedd5046bac3483ebb49cc211d2e5bbb1de963c5b59359d13bc662c8d3`](https://preprod.cardanoscan.io/transaction/146330aedd5046bac3483ebb49cc211d2e5bbb1de963c5b59359d13bc662c8d3) |
| Open an agent mandate (cap 50 per tx, 80 per period, expires in 3 h) | [`43f40ccb9c165ee8bcc2acf29595cbd8982b1821857ed427f25db2ff1872b933`](https://preprod.cardanoscan.io/transaction/43f40ccb9c165ee8bcc2acf29595cbd8982b1821857ed427f25db2ff1872b933) |
| The agent moves 40 to the whitelisted netting script, inside its caps | [`f3d10ec021de1cc270cc065f073bbcb5cc12f81eefff0762537f266273d4a60f`](https://preprod.cardanoscan.io/transaction/f3d10ec021de1cc270cc065f073bbcb5cc12f81eefff0762537f266273d4a60f) |
| The owner revokes the mandate | [`dce5bec7a854130cb2fc81f1e3da037f59f6821d0f47bd070c4cc6f928744125`](https://preprod.cardanoscan.io/transaction/dce5bec7a854130cb2fc81f1e3da037f59f6821d0f47bd070c4cc6f928744125) |

## What this does not prove

- **The line is from reading the code, not from the node.** The validators carry no trace messages, so the node
  only says that a script failed. We matched each attack to the rule that is meant to refuse it by building
  the attack to differ from an honest, landed transaction in exactly one property, and by the unit tests in
  `on-chain/validators`. A different clause failing for the same input is not excluded by the node reply alone.
  Two attacks are also covered by new unit tests added with this page: `fails_to_mint_without_the_debtor` (A1) and
  `fails_to_mint_a_name_not_derived_from_the_seed` (A10).
- **A3 is caught on the creditor side.** The rule checks that every creditor receives at least its net minus the fee
  cap, and that a net debtor does not lose more than its net. Paying less is refused because someone is underpaid.
  The contract does not require the debtor to pay the exact net on its own.
- **L1 is the ledger, not our contract.** Double spending is stopped by the Cardano ledger. The contract's own
  protection against a replay is A5 and A10: the NFT must be burned and cannot be minted again under an old name.
- **Not attacked:** a settlement above the 12-party limit (Aiken unit test only), the
  Settings validator (a library script we did not write), the agent's `Settle` and `Register` paths on preprod
  (covered only by Aiken unit tests), and anything off-chain (the Radar, the MCP server, key management).
  The Aiken unit tests and the devnet integration test cover more than this page. Neither is a substitute for an audit.
- **The attacker model is limited.** These are transactions a dishonest signer or submitter can build. Collusion
  of all parties, a compromised owner key, or a malicious operator key (which can change Settings after the apply
  delay) are out of scope.
- Preprod is a test network. The fee cap, the mock token and the party limit are test parameters, and nothing here
  says how the contracts behave on mainnet or with a real stablecoin.

## Known limitation: stake credential not pinned

*Documented after the hackathon deadline (post-submission branch). No contract change and no redeploy: the scripts on preprod are the judged ones.*

`agent_mandate` checks only the **payment** part of an address, never the **stake** part:

- [`mandate.ak:105-107`](on-chain/lib/mandate.ak#L105-L107) `at_script` recognizes the mandate's own continuing output by `payment_credential == Script(policy)`.
- [`mandate.ak:163-174`](on-chain/lib/mandate.ak#L163-L174) `destinations_ok` accepts any output whose payment credential is the mandate script or a whitelisted script.

So an agent acting inside its mandate can choose the stake credential of the continuing mandate output and of the outputs it sends to whitelisted scripts (for example its own stake key). The funds stay under script control: spending still needs the mandate (or the whitelisted script) to approve, and the caps, expiry and revocation still hold. What the agent can redirect is what the stake credential controls: staking rewards and the stake (and therefore the voting/delegation weight) of the ADA in those outputs. On preprod, with a mock token and min-ADA outputs, this is negligible. With real value it is not.

Roadmap: store the expected stake credential in the mandate datum (or require `stake_credential == None` / the owner's stake key) and compare the full address in `at_script` and `destinations_ok`, as PayDay and Sworn pin it. This changes the script hash, so it needs a new deployment and new mandates; it is not part of the judged commit `f4fd285`.

## Run it yourself

```
cp off-chain/.env.example off-chain/.env.local   # CARDANO_NETWORK=preprod, BLOCKFROST_URL, BLOCKFROST_PROJECT_ID, MNEMONIC
just attack-preprod
```

`MNEMONIC` is the wallet that deployed the preprod network (it is the issuer of the mock token, so it can mint
the honest balances) with about 300 tADA (the six wallets are funded with 35 to 60 tADA each, and the leftover stays in them). The script brews six fresh synthetic wallets per run, funds them, runs
the honest and the malicious transactions, and rewrites [security/preprod-attacks.json](security/preprod-attacks.json)
and [security/node-replies/](security/node-replies/). The brewed wallets are kept in `off-chain/.attack-runs/`
(gitignored). Keys are never committed. A run takes about 15 minutes, mostly waiting for blocks.

The Aiken tests that back the rules run with `just test-on-chain`.
