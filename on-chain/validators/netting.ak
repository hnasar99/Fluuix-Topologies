//// Settlement, once per transaction.
////
//// This is a withdraw-0 script: the ledger runs it when the transaction
//// withdraws 0 lovelace from its stake credential, so the conservation rule
//// sees every obligation in the batch. Registration is the library's
//// `accept_registration` publish handler.
////
//// The script is parameterized by the obligation policy (compiled first) and
//// reads the settlement asset, fee cap, party limit and its own credential
//// from Settings.

use aiken/collection/list
use aiken/fuzz
use cardano/address.{Credential, Script, from_script}
use cardano/assets.{AssetName, PolicyId, from_asset, from_lovelace, merge}
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Input, NoDatum, Output, Spend, Transaction}
use contracts_library/withdraw_zero.{accept_registration}
use fixture.{
  config_with, default_config, hash_a, hash_b, hash_c, hash_op, mock_asset,
  mock_name, mock_policy, netting_cred, obligation_input, obligation_of,
  obligation_policy, party_a, party_b, party_c, ref, settings_name,
  settings_policy, settings_ref, triangle, wallet_input, wallet_output,
  with_token,
}
use logic.{read_config, validate_settlement}
use types.{Cancel, NetworkConfig, Settle}

validator netting(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  obligation_policy: PolicyId,
) {
  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    let config = read_config(self, settings_policy, settings_token_name)
    validate_settlement(self, config, obligation_policy, account)
  }

  publish(_redeemer: Data, certificate: Certificate, _self: Transaction) {
    accept_registration(certificate)
  }

  else(_) {
    fail
  }
}

// ------------------------------------------------------------------- tests

fn run(tx: Transaction) -> Bool {
  netting.withdraw(
    settings_policy,
    settings_name,
    obligation_policy,
    "",
    netting_cred,
    tx,
  )
}

test settles_a_triangle_inside_the_fee_cap() {
  // A keeps 7000 of 10000 (pays 3000). B receives 1960, C 980.
  run(triangle(7000, 1960, 980, True, True, False, 200, 8))
}

test fails_when_a_debtor_overpays() fail {
  // A keeps 6999, so the loss is 3001 against a net of 3000.
  run(triangle(6999, 1960, 980, True, True, False, 200, 8))
}

test fails_when_a_creditor_is_underpaid() fail {
  run(triangle(7000, 1959, 980, True, True, False, 200, 8))
}

test fails_on_the_wrong_asset() fail {
  run(triangle(7000, 1960, 980, True, True, True, 200, 8))
}

test fails_without_the_debtor_signature() fail {
  run(triangle(7000, 1960, 980, False, True, False, 200, 8))
}

test fails_when_an_obligation_nft_is_not_burned() fail {
  run(triangle(7000, 1960, 980, True, False, False, 200, 8))
}

test fails_when_the_batch_has_too_many_parties() fail {
  run(triangle(7000, 1960, 980, True, True, False, 200, 2))
}

test creditor_can_be_paid_in_full_when_the_fee_is_zero() {
  run(triangle(7000, 2000, 1000, True, True, False, 0, 8))
}

test cancel_does_not_enter_the_net() {
  // Drop C's obligation by cancelling it, and settle only A→B.
  // A owes B 10000, so A must pay 10000 and B must receive at least 9800 at 200 bps.
  // Both A and B sign the cancellation of a second obligation that is not settled.
  let open = obligation_of(party_a, party_b, 10_000, mock_asset)
  let dropped = obligation_of(party_b, party_c, 8000, mock_asset)
  let settle: Data = Settle
  let cancel: Data = Cancel
  let tx = Transaction {
    ..triangle(0, 9800, 0, True, True, False, 200, 8),
    inputs: [
      obligation_input(1, open, #"ab"),
      obligation_input(2, dropped, #"bc"),
      wallet_input(4, party_a, 10_000),
    ],
    outputs: [
      wallet_output(party_a, 0),
      wallet_output(party_b, 9800),
      wallet_output(party_c, 0),
    ],
    extra_signatories: [hash_a, hash_b, hash_c],
    redeemers: [Pair(Spend(ref(1)), settle), Pair(Spend(ref(2)), cancel)],
    mint: merge(
      from_asset(obligation_policy, #"ab", -1),
      from_asset(obligation_policy, #"bc", -1),
    ),
  }
  run(tx)
}

test read_config_rejects_a_foreign_netting_script() fail {
  let tx = triangle(7000, 1960, 980, True, True, False, 200, 8)
  let config = default_config()
  validate_settlement(tx, config, obligation_policy, party_a)
}


// ------------------------------------------- post-submission negative tests
//
// Each case below changes one property of a transaction that passes
// (settles_a_triangle_inside_the_fee_cap or cancel_does_not_enter_the_net),
// so the failure points at that property. Mapped in docs/threat-model.md.

test fails_when_the_netting_withdrawal_is_not_zero() fail {
  let tx = triangle(7000, 1960, 980, True, True, False, 200, 8)
  run(Transaction { ..tx, withdrawals: [Pair(netting_cred, 1)] })
}

test fails_without_the_netting_withdrawal() fail {
  let tx = triangle(7000, 1960, 980, True, True, False, 200, 8)
  run(Transaction { ..tx, withdrawals: [] })
}

test fails_when_settings_names_another_netting_script() fail {
  let tx = triangle(7000, 1960, 980, True, True, False, 200, 8)
  let other =
    NetworkConfig { ..config_with(200, 8), netting: Script(obligation_policy) }
  run(Transaction { ..tx, reference_inputs: [settings_ref(other)] })
}

test fails_without_the_settings_reference_input() fail {
  let tx = triangle(7000, 1960, 980, True, True, False, 200, 8)
  run(Transaction { ..tx, reference_inputs: [] })
}

test fails_when_the_settlement_asset_is_minted_in_the_batch() fail {
  let tx = triangle(7000, 1960, 980, True, True, False, 200, 8)
  run(
    Transaction {
      ..tx,
      mint: merge(tx.mint, from_asset(mock_policy, mock_name, 1)),
    },
  )
}

test fails_when_an_obligation_utxo_holds_the_settlement_asset() fail {
  let tx = triangle(7000, 1960, 980, True, True, False, 200, 8)
  let d_ab = obligation_of(party_a, party_b, 10_000, mock_asset)
  let custodial =
    Input {
      output_reference: ref(1),
      output: Output {
        address: from_script(obligation_policy),
        value: merge(
          with_token(obligation_policy, #"ab", 1),
          from_asset(mock_policy, mock_name, 5),
        ),
        datum: InlineDatum(d_ab),
        reference_script: None,
      },
    }
  expect [_, second, third, wallet] = tx.inputs
  run(Transaction { ..tx, inputs: [custodial, second, third, wallet] })
}

test fails_when_an_output_parks_the_asset_at_the_obligation_script() fail {
  let tx = triangle(7000, 1960, 980, True, True, False, 200, 8)
  let parked =
    Output {
      address: from_script(obligation_policy),
      value: with_token(mock_policy, mock_name, 1),
      datum: NoDatum,
      reference_script: None,
    }
  run(Transaction { ..tx, outputs: list.concat(tx.outputs, [parked]) })
}

test fails_when_the_same_obligation_nft_is_counted_twice() fail {
  // Two obligation inputs carry the same NFT name. Balances are right for the
  // doubled book (A −13000, B +12000, C +1000), so only uniqueness can fail.
  let tx = triangle(7000, 1960, 980, True, True, False, 200, 8)
  let d_ab = obligation_of(party_a, party_b, 10_000, mock_asset)
  let settle: Data = Settle
  expect [first, second, third, _] = tx.inputs
  run(
    Transaction {
      ..tx,
      inputs: [
        first, second, third, obligation_input(5, d_ab, #"ab"),
        wallet_input(4, party_a, 20_000),
      ],
      outputs: [
        wallet_output(party_a, 7000),
        wallet_output(party_b, 11_760),
        wallet_output(party_c, 980),
      ],
      redeemers: list.concat(tx.redeemers, [Pair(Spend(ref(5)), settle)]),
    },
  )
}

test fails_with_an_empty_batch() fail {
  let tx = triangle(7000, 1960, 980, True, True, False, 200, 8)
  run(
    Transaction {
      ..tx,
      inputs: [wallet_input(4, party_a, 10_000)],
      mint: from_lovelace(0),
      redeemers: [],
    },
  )
}

test fails_when_the_fee_cap_is_above_100_percent() fail {
  // At 10_001 bps every creditor floor is negative; the bounds check refuses it.
  run(triangle(7000, 0, 0, True, True, False, 10_001, 8))
}

test fails_when_a_cancel_lacks_the_counterparty() fail {
  // Same shape as cancel_does_not_enter_the_net, without C's signature on the
  // cancelled B→C obligation.
  let open = obligation_of(party_a, party_b, 10_000, mock_asset)
  let dropped = obligation_of(party_b, party_c, 8000, mock_asset)
  let settle: Data = Settle
  let cancel: Data = Cancel
  let tx =
    Transaction {
      ..triangle(0, 9800, 0, True, True, False, 200, 8),
      inputs: [
        obligation_input(1, open, #"ab"),
        obligation_input(2, dropped, #"bc"),
        wallet_input(4, party_a, 10_000),
      ],
      outputs: [
        wallet_output(party_a, 0),
        wallet_output(party_b, 9800),
        wallet_output(party_c, 0),
      ],
      extra_signatories: [hash_a, hash_b],
      redeemers: [Pair(Spend(ref(1)), settle), Pair(Spend(ref(2)), cancel)],
      mint: merge(
        from_asset(obligation_policy, #"ab", -1),
        from_asset(obligation_policy, #"bc", -1),
      ),
    }
  run(tx)
}

test fails_when_a_settled_obligation_is_self_owed() fail {
  // debtor == creditor is not a well-formed obligation. A self-owed A→A
  // obligation is added to a passing triangle; it nets to zero, so only the
  // shape check can refuse it.
  let tx = triangle(7000, 1960, 980, True, True, False, 200, 8)
  let selfish = obligation_of(party_a, party_a, 5000, mock_asset)
  let settle: Data = Settle
  expect [first, second, third, wallet] = tx.inputs
  run(
    Transaction {
      ..tx,
      inputs: [first, second, third, obligation_input(6, selfish, #"aa"), wallet],
      mint: merge(tx.mint, from_asset(obligation_policy, #"aa", -1)),
      redeemers: list.concat(tx.redeemers, [Pair(Spend(ref(6)), settle)]),
    },
  )
}

test fails_when_a_debtor_signs_with_the_wrong_key() fail {
  let tx = triangle(7000, 1960, 980, True, True, False, 200, 8)
  run(Transaction { ..tx, extra_signatories: [hash_op] })
}

test prop_any_creditor_shortfall_is_rejected(shortfall via fuzz.int_between(1, 1960)) {
  !run(triangle(7000, 1960 - shortfall, 980, True, True, False, 200, 8))
}

test prop_any_debtor_overpayment_is_rejected(extra via fuzz.int_between(1, 7000)) {
  !run(triangle(7000 - extra, 1960, 980, True, True, False, 200, 8))
}

test prop_paying_a_creditor_more_than_the_floor_is_accepted(
  extra via fuzz.int_between(0, 50_000),
) {
  run(triangle(7000, 1960 + extra, 980, True, True, False, 200, 8))
}
