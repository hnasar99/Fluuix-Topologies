//// Obligation NFT. Minting locks the agreed terms and requires both the
//// debtor and the creditor to authorize. Spending is either a settlement,
//// which must run the network's netting script as a withdraw-0, or a
//// cancellation authorized by both parties. In both cases the NFT is burned.
//// The script does not hold the settlement asset.

use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use cardano/address.{Script, from_script}
use cardano/assets.{
  AssetName, PolicyId, from_asset, has_nft_strict, quantity_of, tokens,
}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Spend, Transaction,
  placeholder,
}
use contracts_library/authorization.{is_authorized}
use fixture.{
  default_config, hash_a, hash_b, mock_asset, mock_name, mock_policy,
  netting_cred, obligation_policy, party_a, party_b, ref, settings_name,
  settings_policy, settings_ref, with_token,
}
use logic.{nft_name, read_config}
use types.{
  AssetId, Burn, Cancel, Mint, ObligationAction, ObligationDatum,
  ObligationMintRedeemer, Settle,
}

validator obligation(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  mint(redeemer: ObligationMintRedeemer, policy_id: PolicyId, self: Transaction) {
    when redeemer is {
      Mint { out_ix, seed } ->
        mint_one(
          self,
          settings_policy,
          settings_token_name,
          policy_id,
          out_ix,
          seed,
        )
      Burn ->
        list.all(
          self.mint
            |> tokens(policy_id)
            |> dict.to_pairs(),
          fn(pair) { pair.2nd < 0 },
        )
    }
  }

  spend(
    datum: Option<ObligationDatum>,
    redeemer: ObligationAction,
    input: OutputReference,
    self: Transaction,
  ) {
    expect Some(datum) = datum
    when redeemer is {
      Settle -> settled(self, settings_policy, settings_token_name, input)
      Cancel ->
        is_authorized(datum.debtor, self.extra_signatories, self.withdrawals) && is_authorized(
          datum.creditor,
          self.extra_signatories,
          self.withdrawals,
        ) && burned(self, input)
    }
  }

  else(_) {
    fail
  }
}

fn mint_one(
  self: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  policy_id: PolicyId,
  out_ix: Int,
  seed: OutputReference,
) -> Bool {
  let config = read_config(self, settings_policy, settings_token_name)
  let name = nft_name(seed)
  expect [Pair(minted_name, qty)] = self.mint
    |> tokens(policy_id)
    |> dict.to_pairs()
  expect Some(output) = list.at(self.outputs, out_ix)
  expect  
      Output { address, value, datum: InlineDatum(raw), reference_script: None }
    = output
  expect datum: ObligationDatum = raw
  let seed_spent = list.any(
    self.inputs,
    fn(input) { input.output_reference == seed },
  )
  and {
    qty == 1,
    minted_name == name,
    seed_spent,
    address.payment_credential == Script(policy_id),
    has_nft_strict(value, policy_id, name),
    datum.amount > 0,
    datum.debtor != datum.creditor,
    datum.asset == config.settlement_asset,
    datum.due >= 0,
    is_authorized(datum.debtor, self.extra_signatories, self.withdrawals),
    is_authorized(datum.creditor, self.extra_signatories, self.withdrawals),
  }
}

fn settled(
  self: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  input: OutputReference,
) -> Bool {
  let config = read_config(self, settings_policy, settings_token_name)
  when pairs.get_first(self.withdrawals, config.netting) is {
    Some(amount) -> amount == 0 && burned(self, input)
    None -> False
  }
}

fn burned(self: Transaction, input: OutputReference) -> Bool {
  expect Some(spent) = list.find(
    self.inputs,
    fn(item) { item.output_reference == input },
  )
  expect Script(policy) = spent.output.address.payment_credential
  expect [Pair(name, qty)] = spent.output.value
    |> tokens(policy)
    |> dict.to_pairs()
  qty == 1 && quantity_of(self.mint, policy, name) == -1
}

// ------------------------------------------------------------------- tests

fn mint_tx(
  asset: AssetId,
  signers: List<ByteArray>,
  spend_seed: Bool,
) -> Transaction {
  let seed = ref(7)
  let datum = ObligationDatum {
    debtor: party_a,
    creditor: party_b,
    amount: 100,
    asset,
    due: 1_735_689_600_000,
  }
  let name = nft_name(seed)
  let inputs = if spend_seed {
    [wallet_input_bare(seed)]
  } else {
    []
  }
  Transaction {
    ..placeholder,
    inputs,
    reference_inputs: [settings_ref(default_config())],
    outputs: [
      Output {
        address: from_script(obligation_policy),
        value: with_token(obligation_policy, name, 1),
        datum: InlineDatum(datum),
        reference_script: None,
      },
    ],
    mint: from_asset(obligation_policy, name, 1),
    extra_signatories: signers,
  }
}

fn wallet_input_bare(seed: OutputReference) -> Input {
  Input {
    output_reference: seed,
    output: Output {
      address: from_script(obligation_policy),
      value: with_token(mock_policy, mock_name, 0),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

test mints_when_both_parties_authorize() {
  obligation.mint(
    settings_policy,
    settings_name,
    Mint { out_ix: 0, seed: ref(7) },
    obligation_policy,
    mint_tx(mock_asset, [hash_a, hash_b], True),
  )
}

test fails_to_mint_without_the_creditor() fail {
  obligation.mint(
    settings_policy,
    settings_name,
    Mint { out_ix: 0, seed: ref(7) },
    obligation_policy,
    mint_tx(mock_asset, [hash_a], True),
  )
}

test fails_to_mint_the_wrong_asset() fail {
  obligation.mint(
    settings_policy,
    settings_name,
    Mint { out_ix: 0, seed: ref(7) },
    obligation_policy,
    mint_tx(
      AssetId { policy: mock_policy, name: "NOPE" },
      [hash_a, hash_b],
      True,
    ),
  )
}

test fails_to_mint_without_the_seed() fail {
  obligation.mint(
    settings_policy,
    settings_name,
    Mint { out_ix: 0, seed: ref(7) },
    obligation_policy,
    mint_tx(mock_asset, [hash_a, hash_b], False),
  )
}

fn spent(action: ObligationAction, signers: List<ByteArray>, burn: Bool) -> Bool {
  let seed = ref(7)
  let name = nft_name(seed)
  let datum = ObligationDatum {
    debtor: party_a,
    creditor: party_b,
    amount: 100,
    asset: mock_asset,
    due: 1,
  }
  let own = ref(1)
  let mint = if burn {
    from_asset(obligation_policy, name, -1)
  } else {
    from_asset(obligation_policy, name, 0)
  }
  let action_data: Data = action
  let tx = Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: own,
        output: Output {
          address: from_script(obligation_policy),
          value: with_token(obligation_policy, name, 1),
          datum: InlineDatum(datum),
          reference_script: None,
        },
      },
    ],
    reference_inputs: [settings_ref(default_config())],
    mint,
    withdrawals: [Pair(netting_cred, 0)],
    extra_signatories: signers,
    redeemers: [Pair(Spend(own), action_data)],
  }
  obligation.spend(settings_policy, settings_name, Some(datum), action, own, tx)
}

test settles_only_alongside_the_netting_withdrawal() {
  spent(Settle, [], True)
}

test fails_to_settle_without_the_withdrawal() fail {
  let seed = ref(7)
  let name = nft_name(seed)
  let datum = ObligationDatum {
    debtor: party_a,
    creditor: party_b,
    amount: 100,
    asset: mock_asset,
    due: 1,
  }
  let own = ref(1)
  let tx = Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: own,
        output: Output {
          address: from_script(obligation_policy),
          value: with_token(obligation_policy, name, 1),
          datum: InlineDatum(datum),
          reference_script: None,
        },
      },
    ],
    reference_inputs: [settings_ref(default_config())],
    mint: from_asset(obligation_policy, name, -1),
    withdrawals: [],
  }
  obligation.spend(settings_policy, settings_name, Some(datum), Settle, own, tx)
}

test cancels_when_both_authorize_and_the_nft_burns() {
  spent(Cancel, [hash_a, hash_b], True)
}

test fails_to_cancel_with_one_signature() fail {
  spent(Cancel, [hash_a], True)
}

test fails_to_cancel_without_burning_the_nft() fail {
  spent(Cancel, [hash_a, hash_b], False)
}

test burn_redeemer_only_destroys_nfts() {
  let tx = Transaction {
    ..placeholder,
    mint: from_asset(obligation_policy, #"ab", -1),
  }
  obligation.mint(settings_policy, settings_name, Burn, obligation_policy, tx)
}

test fails_when_the_burn_redeemer_mints() fail {
  let tx = Transaction {
    ..placeholder,
    mint: from_asset(obligation_policy, #"ab", 1),
  }
  obligation.mint(settings_policy, settings_name, Burn, obligation_policy, tx)
}

// Preprod attacks A1 and A10 (SECURITY.md), as unit tests.

test fails_to_mint_without_the_debtor() fail {
  obligation.mint(
    settings_policy,
    settings_name,
    Mint { out_ix: 0, seed: ref(7) },
    obligation_policy,
    mint_tx(mock_asset, [hash_b], True),
  )
}

test fails_to_mint_a_name_not_derived_from_the_seed() fail {
  // Both parties sign and the seed is spent, but the NFT carries another
  // obligation's name (for example one that was already burned).
  let reused = nft_name(ref(3))
  let tx = mint_tx(mock_asset, [hash_a, hash_b], True)
  expect [output] = tx.outputs
  obligation.mint(
    settings_policy,
    settings_name,
    Mint { out_ix: 0, seed: ref(7) },
    obligation_policy,
    Transaction {
      ..tx,
      outputs: [
        Output { ..output, value: with_token(obligation_policy, reused, 1) },
      ],
      mint: from_asset(obligation_policy, reused, 1),
    },
  )
}
