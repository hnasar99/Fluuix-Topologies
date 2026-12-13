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

use cardano/address.{Credential}
use cardano/assets.{AssetName, PolicyId, from_asset, merge}
use cardano/certificate.{Certificate}
use cardano/transaction.{Spend, Transaction}
use contracts_library/withdraw_zero.{accept_registration}
use fixture.{
  default_config, hash_a, hash_b, hash_c, mock_asset, netting_cred,
  obligation_input, obligation_of, obligation_policy, party_a, party_b, party_c,
  ref, settings_name, settings_policy, triangle, wallet_input, wallet_output,
}
use logic.{read_config, validate_settlement}
use types.{Cancel, Settle}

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
