//// One script hash for a company's treasury agent.
////
//// `else` is the only handler, so mint, spend, withdraw and publish compile
//// to the same script. That hash is the payment credential (where the
//// company's funds and the mandate NFT sit), the stake credential (the
//// withdraw-0 that satisfies `is_authorized`), and the NFT policy. Netting
//// already treats a script credential as a party, so it stays as it is.
////
//// The owner key can do anything, including revoke the mandate. The agent
//// key can settle through a whitelisted netting script, move the metered
//// asset to a whitelisted script within the caps, or authorize an obligation
//// while leaving that asset in place. It cannot pay a key, edit the mandate,
//// or act once the mandate is revoked or expired.

use aiken/collection/list
use aiken/interval.{between}
use cardano/address.{Script, from_script, from_verification_key}
use cardano/assets.{from_asset, from_lovelace, merge}
use cardano/certificate.{Certificate, RetireStakePool}
use cardano/script_context.{ScriptContext, ScriptInfo}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/withdraw_zero.{accept_registration}
use fixture.{hash_a, hash_b, hash_c, mock_asset, mock_name, mock_policy, netting_hash, ref}
use mandate.{
  Mandate, MandateAction, Capital, Owner, Register, Settle, fresh, mandate_name,
  mint_ok, spend_ok, withdraw_ok,
}

validator agent_mandate(seed: OutputReference) {
  else(ctx: ScriptContext) {
    expect action: MandateAction = ctx.redeemer
    let self = ctx.transaction
    when ctx.info is {
      ScriptInfo.Minting(policy) -> mint_ok(self, policy, seed)
      ScriptInfo.Spending { output, .. } -> {
        expect Some(input) =
          list.find(self.inputs, fn(item) { item.output_reference == output })
        expect Script(policy) = input.output.address.payment_credential
        expect InlineDatum(raw) = input.output.datum
        expect mandate: Mandate = raw
        spend_ok(self, policy, mandate, action)
      }
      ScriptInfo.Withdrawing(account) -> {
        expect Script(policy) = account
        withdraw_ok(self, policy, action)
      }
      ScriptInfo.Publishing { certificate, .. } ->
        accept_registration(certificate)
      _ -> False
    }
  }
}

// ------------------------------------------------------------------- tests

const mandate_hash =
  #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const vault = #"ababababababababababababababababababababababababababab"

const opened_at = 1_000_000

const expiry = 2_000_000

fn sample() -> Mandate {
  Mandate {
    owner: hash_a,
    agent: hash_b,
    can_settle_netting: True,
    max_amount_per_tx: 500,
    max_amount_per_period: 800,
    period_length: 100_000,
    period_start: opened_at,
    spent_in_period: 0,
    allowed_scripts: [netting_hash, vault],
    expiry,
    revoked: False,
    asset: mock_asset,
  }
}

fn funds(mock_qty: Int) {
  merge(
    merge(from_lovelace(2_000_000), from_asset(mandate_hash, mandate_name, 1)),
    from_asset(mock_policy, mock_name, mock_qty),
  )
}

fn locked(mandate: Mandate, mock_qty: Int) -> Input {
  Input {
    output_reference: ref(2),
    output: Output {
      address: from_script(mandate_hash),
      value: funds(mock_qty),
      datum: InlineDatum(mandate),
      reference_script: None,
    },
  }
}

fn back(mandate: Mandate, mock_qty: Int) -> Output {
  Output {
    address: from_script(mandate_hash),
    value: funds(mock_qty),
    datum: InlineDatum(mandate),
    reference_script: None,
  }
}

fn to_vault(mock_qty: Int) -> Output {
  Output {
    address: from_script(vault),
    value: merge(from_lovelace(2_000_000), from_asset(mock_policy, mock_name, mock_qty)),
    datum: NoDatum,
    reference_script: None,
  }
}

fn to_key(mock_qty: Int) -> Output {
  Output {
    address: from_verification_key(hash_c),
    value: merge(from_lovelace(2_000_000), from_asset(mock_policy, mock_name, mock_qty)),
    datum: NoDatum,
    reference_script: None,
  }
}

fn during(tx: Transaction) -> Transaction {
  Transaction { ..tx, validity_range: between(opened_at, expiry) }
}

fn run(action: MandateAction, info: ScriptInfo, tx: Transaction) -> Bool {
  agent_mandate.else(ref(7), ScriptContext { transaction: tx, redeemer: action, info })
}

fn spend(action: MandateAction, tx: Transaction) -> Bool {
  run(action, ScriptInfo.Spending { output: ref(2), datum: None }, tx)
}

fn withdraw(action: MandateAction, tx: Transaction) -> Bool {
  run(action, ScriptInfo.Withdrawing(Script(mandate_hash)), tx)
}

test owner_mints_the_mandate() {
  let mandate = sample()
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        Input {
          output_reference: ref(7),
          output: Output {
            address: from_verification_key(hash_a),
            value: from_lovelace(5_000_000),
            datum: NoDatum,
            reference_script: None,
          },
        },
      ],
      outputs: [back(mandate, 0)],
      mint: from_asset(mandate_hash, mandate_name, 1),
      extra_signatories: [hash_a],
    }
  fresh(mandate) && run(Owner, ScriptInfo.Minting(mandate_hash), tx)
}

test fails_when_a_stranger_mints() fail {
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        Input {
          output_reference: ref(7),
          output: Output {
            address: from_verification_key(hash_c),
            value: from_lovelace(5_000_000),
            datum: NoDatum,
            reference_script: None,
          },
        },
      ],
      outputs: [back(sample(), 0)],
      mint: from_asset(mandate_hash, mandate_name, 1),
      extra_signatories: [hash_c],
    }
  run(Owner, ScriptInfo.Minting(mandate_hash), tx)
}

test fails_to_mint_without_the_seed() fail {
  let tx =
    Transaction {
      ..placeholder,
      outputs: [back(sample(), 0)],
      mint: from_asset(mandate_hash, mandate_name, 1),
      extra_signatories: [hash_a],
    }
  run(Owner, ScriptInfo.Minting(mandate_hash), tx)
}

test agent_settles_through_the_whitelisted_netting_script() {
  let mandate = sample()
  let tx =
    during(
      Transaction {
        ..placeholder,
        inputs: [locked(mandate, 1000)],
        outputs: [back(mandate, 700), to_vault(300)],
        withdrawals: [
          Pair(Script(netting_hash), 0),
          Pair(Script(mandate_hash), 0),
        ],
        extra_signatories: [hash_b],
      },
    )
  spend(Settle, tx) && withdraw(Settle, tx)
}

test fails_when_settle_is_not_a_netting_withdrawal() fail {
  let mandate = sample()
  let tx =
    during(
      Transaction {
        ..placeholder,
        inputs: [locked(mandate, 1000)],
        outputs: [back(mandate, 700), to_vault(300)],
        withdrawals: [Pair(Script(mandate_hash), 0)],
        extra_signatories: [hash_b],
      },
    )
  spend(Settle, tx)
}

test fails_when_the_agent_cannot_settle_netting() fail {
  let mandate = Mandate { ..sample(), can_settle_netting: False }
  let tx =
    during(
      Transaction {
        ..placeholder,
        inputs: [locked(mandate, 1000)],
        outputs: [back(mandate, 1000)],
        withdrawals: [
          Pair(Script(netting_hash), 0),
          Pair(Script(mandate_hash), 0),
        ],
        extra_signatories: [hash_b],
      },
    )
  withdraw(Settle, tx)
}

test agent_moves_capital_to_a_whitelisted_script() {
  let mandate = sample()
  let next = Mandate { ..mandate, spent_in_period: 300 }
  let tx =
    during(
      Transaction {
        ..placeholder,
        inputs: [locked(mandate, 1000)],
        outputs: [back(next, 700), to_vault(300)],
        extra_signatories: [hash_b],
      },
    )
  spend(Capital, tx)
}

test agent_spends_again_after_the_period_rolls() {
  let mandate = Mandate { ..sample(), period_start: 0, spent_in_period: 800 }
  let next = Mandate { ..mandate, period_start: opened_at, spent_in_period: 100 }
  let tx =
    during(
      Transaction {
        ..placeholder,
        inputs: [locked(mandate, 1000)],
        outputs: [back(next, 900), to_vault(100)],
        extra_signatories: [hash_b],
      },
    )
  spend(Capital, tx)
}

test fails_when_the_agent_exceeds_the_per_tx_cap() fail {
  let mandate = sample()
  let next = Mandate { ..mandate, spent_in_period: 501 }
  let tx =
    during(
      Transaction {
        ..placeholder,
        inputs: [locked(mandate, 1000)],
        outputs: [back(next, 499), to_vault(501)],
        extra_signatories: [hash_b],
      },
    )
  spend(Capital, tx)
}

test fails_when_the_agent_exceeds_the_period_cap() fail {
  let mandate = Mandate { ..sample(), spent_in_period: 700 }
  let next = Mandate { ..mandate, spent_in_period: 900 }
  let tx =
    during(
      Transaction {
        ..placeholder,
        inputs: [locked(mandate, 1000)],
        outputs: [back(next, 800), to_vault(200)],
        extra_signatories: [hash_b],
      },
    )
  spend(Capital, tx)
}

test fails_when_the_agent_pays_an_arbitrary_address() fail {
  let mandate = sample()
  let next = Mandate { ..mandate, spent_in_period: 100 }
  let tx =
    during(
      Transaction {
        ..placeholder,
        inputs: [locked(mandate, 1000)],
        outputs: [back(next, 900), to_key(100)],
        extra_signatories: [hash_b],
      },
    )
  spend(Capital, tx)
}

test fails_when_the_agent_edits_the_mandate() fail {
  let mandate = sample()
  let next = Mandate { ..mandate, max_amount_per_tx: 9_999, spent_in_period: 100 }
  let tx =
    during(
      Transaction {
        ..placeholder,
        inputs: [locked(mandate, 1000)],
        outputs: [back(next, 900), to_vault(100)],
        extra_signatories: [hash_b],
      },
    )
  spend(Capital, tx)
}

test fails_when_the_agent_uses_the_owner_redeemer() fail {
  let mandate = sample()
  let tx =
    during(
      Transaction {
        ..placeholder,
        inputs: [locked(mandate, 1000)],
        outputs: [back(mandate, 1000)],
        extra_signatories: [hash_b],
      },
    )
  spend(Owner, tx)
}

test fails_after_revocation() fail {
  let mandate = Mandate { ..sample(), revoked: True }
  let tx =
    during(
      Transaction {
        ..placeholder,
        reference_inputs: [locked(mandate, 1000)],
        withdrawals: [
          Pair(Script(netting_hash), 0),
          Pair(Script(mandate_hash), 0),
        ],
        extra_signatories: [hash_b],
      },
    )
  withdraw(Settle, tx)
}

test fails_after_expiry() fail {
  let mandate = sample()
  let tx =
    Transaction {
      ..placeholder,
      validity_range: between(expiry + 1, expiry + 2),
      reference_inputs: [locked(mandate, 1000)],
      withdrawals: [
        Pair(Script(netting_hash), 0),
        Pair(Script(mandate_hash), 0),
      ],
      extra_signatories: [hash_b],
    }
  withdraw(Settle, tx)
}

test owner_overrides_a_revoked_mandate() {
  let mandate = Mandate { ..sample(), revoked: True }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [locked(mandate, 1000)],
      outputs: [back(mandate, 0), to_key(1000)],
      extra_signatories: [hash_a],
    }
  spend(Owner, tx)
}

test agent_can_authorize_an_obligation_without_moving_funds() {
  let mandate = sample()
  let tx =
    during(
      Transaction {
        ..placeholder,
        reference_inputs: [locked(mandate, 1000)],
        withdrawals: [Pair(Script(mandate_hash), 0)],
        extra_signatories: [hash_b],
      },
    )
  withdraw(Register, tx)
}

test fails_when_register_moves_the_metered_asset() fail {
  let mandate = sample()
  let tx =
    during(
      Transaction {
        ..placeholder,
        inputs: [locked(mandate, 1000)],
        outputs: [back(mandate, 0), to_key(1000)],
        withdrawals: [Pair(Script(mandate_hash), 0)],
        extra_signatories: [hash_b],
      },
    )
  withdraw(Register, tx)
}

test fails_to_publish_anything_but_registration() fail {
  let certificate: Certificate =
    RetireStakePool { stake_pool: mandate_hash, at_epoch: 1 }
  run(Owner, ScriptInfo.Publishing { at: 0, certificate }, placeholder)
}
