# Threat model

> Written after the hackathon deadline (`post-submission` branch). The judged submission is commit `f4fd285`. The contracts are unchanged; this page maps what they defend against to the evidence that they do.

**Testnet only, mock token, not audited.** See [SECURITY.md](../SECURITY.md) for the preprod attack run and what it does not prove.

## Assets and actors

- **Obligations:** an NFT at the `obligation` script, whose datum says who owes whom how much of the settlement asset.
- **Settlement:** one transaction that consumes a batch of obligations, runs the `netting` rule as a withdraw-0, moves the net amounts and burns the NFTs.
- **Mandates:** a company's capital at the `agent_mandate` script, which an AI agent may move inside caps, an allowlist, an expiry and a revocation flag.
- **Actors:** a company (key holder), its agent (key holder, limited by the mandate), a counterparty, a third party who submits transactions, the operator who controls Settings (after a timelock).

Evidence columns:

- **Tests:** Aiken unit and property tests (`cd on-chain && aiken check`, 92 tests).
- **Mutations:** `just mutation-test` changes one rule in `on-chain/lib/logic.ak` or `on-chain/lib/mandate.ak` and expects some test to fail ("killed"). IDs from [scripts/mutation-test.mjs](../scripts/mutation-test.mjs).
- **Preprod:** the hand-built malicious transaction sent to a preprod node and refused ([SECURITY.md](../SECURITY.md)).

## Obligations and netting

| # | Threat | Rule | Tests | Mutations | Preprod |
|---|---|---|---|---|---|
| T1 | Register a debt the debtor never agreed to | both parties authorize the mint | `fails_to_mint_without_the_debtor`, `fails_to_mint_without_the_creditor` | — (`obligation.ak`, not mutated) | A1 |
| T2 | Register in another asset | `datum.asset == config.settlement_asset` | `fails_to_mint_the_wrong_asset`, `fails_on_the_wrong_asset` | — | A8 |
| T3 | Re-mint a burned obligation | NFT name derived from a spent seed | `fails_to_mint_without_the_seed`, `fails_to_mint_a_name_not_derived_from_the_seed` | — | A10 |
| T4 | Net debtor pays less than its net (a creditor short-changed) | creditor receives ≥ net − fee cap | `fails_when_a_creditor_is_underpaid`, `prop_any_creditor_shortfall_is_rejected` | N2 | A3 |
| T5 | A debtor is made to pay more than its net | debtor loses ≤ its net | `fails_when_a_debtor_overpays`, `prop_any_debtor_overpayment_is_rejected` | N1 | — |
| T6 | A third party settles without the net debtor | net debtor authorizes | `fails_without_the_debtor_signature`, `fails_when_a_debtor_signs_with_the_wrong_key` | N3 | A2 |
| T7 | Settle and keep the NFTs (replay later) | every settled NFT burns | `fails_when_an_obligation_nft_is_not_burned` | N4 | A5 |
| T8 | Drop a ring member while burning its obligation | every party of the batch goes through the position check | `fails_when_a_creditor_is_underpaid`, `settles_a_triangle_inside_the_fee_cap` | N2 | A4 |
| T9 | Burn a debt with no netting run | obligation settle needs the netting withdrawal | `fails_to_settle_without_the_withdrawal`, `fails_without_the_netting_withdrawal` | N10 | A6 |
| T10 | Netting "withdrawal" with a non-zero amount | withdraw-0 | `fails_when_the_netting_withdrawal_is_not_zero` | N16 | — |
| T11 | Point Settings at a foreign netting script, or omit Settings | Settings names this script, read as reference input | `read_config_rejects_a_foreign_netting_script`, `fails_when_settings_names_another_netting_script`, `fails_without_the_settings_reference_input` | N9 | — |
| T12 | Mint the settlement asset inside the batch to fake payments | asset untouched by mint | `fails_when_the_settlement_asset_is_minted_in_the_batch` | N8 | — |
| T13 | Hide value at the obligation script (custody) | obligation UTxOs hold no settlement asset; no output parks it at the obligation script | `fails_when_an_obligation_utxo_holds_the_settlement_asset`, `fails_when_an_output_parks_the_asset_at_the_obligation_script` | N5, N7 | — |
| T14 | Count one obligation twice to inflate a position | NFT names unique in the batch | `fails_when_the_same_obligation_nft_is_counted_twice` | N6 | — |
| T15 | Empty batch, too many parties, fee cap above 100 % | shape and bounds | `fails_with_an_empty_batch`, `fails_when_the_batch_has_too_many_parties`, `fails_when_the_fee_cap_is_above_100_percent` | N11, N12, N13 | — |
| T16 | Self-owed obligation in a batch | debtor ≠ creditor | `fails_when_a_settled_obligation_is_self_owed` | N15 | — |
| T17 | One side cancels a debt alone | cancel needs both | `fails_to_cancel_with_one_signature`, `fails_when_a_cancel_lacks_the_counterparty` | N14 | A7 |
| T18 | Mint the mock token without the issuer | admin credential | `fails_when_someone_else_mints` | — | A9 |
| T19 | Settle the same batch twice | the ledger (UTxO spent once) + T7 + T3 | — | — | L1 |

## Agent mandates

| # | Threat | Rule | Tests | Mutations | Preprod |
|---|---|---|---|---|---|
| M-T1 | Agent pays a key address (itself) | outputs only to this script or allowlisted scripts | `fails_when_the_agent_pays_an_arbitrary_address` | M8 | A11 |
| M-T2 | Agent pays a script not on the allowlist | same | `fails_when_the_agent_pays_a_script_off_the_allowlist` | M9 | — |
| M-T3 | Over the per-transaction cap | `left <= max_amount_per_tx` | `fails_when_the_agent_exceeds_the_per_tx_cap`, `prop_capital_over_the_per_tx_cap_is_rejected` | M13 | A12 |
| M-T4 | Over the period cap | `already + left <= max_amount_per_period` | `fails_when_the_agent_exceeds_the_period_cap`, `prop_capital_over_the_period_cap_is_rejected` | M14 | A13 |
| M-T5 | Agent rewrites its terms (caps, expiry, allowlist, revoked) | terms unchanged on agent paths | `fails_when_the_agent_edits_the_mandate`, `fails_when_the_agent_extends_the_expiry`, `fails_when_the_agent_adds_a_script_to_the_allowlist`, `fails_when_the_agent_un_revokes_the_mandate`, `fails_when_the_agent_writes_the_revoked_flag` | M1, M2, M3, M4 | A14 |
| M-T6 | Agent cheats the spent counter or period | counter = already + moved; period start fixed | `fails_when_the_agent_resets_its_spent_counter`, `fails_when_the_agent_under_reports_what_it_moved`, `fails_when_the_agent_moves_the_period_start`, `fails_when_settle_changes_the_spent_counter` | M15, M16, M23 | — |
| M-T7 | Tokens vanish from the accounting (burned / sent to a place not counted) | moved = what leaves the script | `fails_when_capital_makes_tokens_disappear` | M17 | — |
| M-T8 | Act after expiry or with an open-ended validity window | upper bound required, ≤ expiry | `fails_after_expiry`, `fails_without_an_upper_validity_bound`, `fails_when_the_validity_window_ends_past_expiry`, `fails_when_register_runs_after_expiry` | M5, M6 | A15 |
| M-T9 | Act after revocation | `active` requires `!revoked` | `fails_after_revocation` | M7 | A17 |
| M-T10 | A stranger moves capital | owner or agent signs | `fails_when_a_stranger_moves_capital` | M12 | A16 |
| M-T11 | Agent uses the owner path | Owner redeemer needs the owner key | `fails_when_the_agent_uses_the_owner_redeemer` | M25 | — |
| M-T12 | Settle path abused (no netting, netting not allowed, non-zero withdrawal) | netting withdraw-0 of an allowlisted script; `can_settle_netting` | `fails_when_settle_is_not_a_netting_withdrawal`, `fails_when_the_agent_cannot_settle_netting`, `fails_when_the_netting_withdrawal_is_not_zero`, `fails_when_netting_is_not_on_the_allowlist` | M10, M11, M24 | — |
| M-T13 | Register path moves funds | Register moves no metered asset | `fails_when_register_moves_the_metered_asset` | M18 | — |
| M-T14 | NFT tricks (leave the script, extra NFT, two at mint, no seed) | one NFT, stays, one-shot seed | `fails_when_the_mandate_nft_leaves_the_script`, `fails_when_a_second_mandate_nft_is_minted_on_spend`, `fails_to_mint_two_mandate_nfts`, `fails_to_mint_without_the_seed` | M20, M21, M26 | — |
| M-T15 | Mint a mandate with bogus state (spending already counted, negative cap) | fresh mandate starts at zero, caps ≥ 0 | `fails_to_mint_a_mandate_with_spending_already_counted`, `fails_to_mint_a_mandate_with_a_negative_cap` | M19 | — |
| M-T16 | Mandate withdrawal with a non-zero amount | withdraw-0 | `fails_when_the_mandate_withdrawal_is_not_zero` | M22 | — |

## Mutation run

Full run on 14 Dec 2026 (Aiken v1.1.24): **42 mutations, 42 killed, 0 survived, 0 broken.** Each mutation copies `on-chain/` to a temporary folder, applies one textual change and runs `aiken check`; the run takes about 30 minutes.

Two mutations survived on earlier runs and led to sharper tests (not to contract changes):

- **N15** (drop "debtor differs from creditor"): the self-owed test also broke the batch in other ways, so another rule caught it. Rewritten so the only defect is the self-owed obligation.
- **M3** (drop "revoked unchanged" from the agent's terms): un-revoking is already refused by `active` on the input, so the only behavior the line adds is that an agent cannot set the flag itself. Covered by `fails_when_the_agent_writes_the_revoked_flag` (re-run: killed).

A surviving mutation means the tests do not pin that rule, not that the contract is wrong.

## Known gaps

- **Stake credential not pinned** in `agent_mandate` (payment credential only): an agent can choose the stake credential of outputs it creates, redirecting staking rewards and delegation, not the funds. Documented in [SECURITY.md](../SECURITY.md#known-limitation-stake-credential-not-pinned); roadmap, no contract change.
- **Due date not enforced** at settlement (README, "Deviations from the design").
- **Operator key:** Settings can change after the timelock; a malicious operator is out of scope.
- **Not mutated:** `obligation.ak`, `mock_stablecoin.ak` and the Settings library script are covered by unit tests and the preprod run, not by the mutation script.
- **Off-chain:** the dashboard, the demo API, the MCP server and key management are not covered by this model beyond their unit tests. The hybrid CIP-30 mode adds HMAC tickets and the access-code gate ([docs/cip30-hybrid.md](cip30-hybrid.md)); it has not been tested with a real wallet.
- **Not audited.**
