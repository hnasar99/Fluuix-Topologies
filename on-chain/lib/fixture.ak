//// Shared shapes for validator unit tests. Not used on-chain.

use cardano/address.{
  Credential, Script, VerificationKey, from_script, from_verification_key,
}
use cardano/assets.{Assets, from_asset, from_lovelace, merge}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Spend, Transaction,
  placeholder,
}
use contracts_library/settings/types as settings_types
use types.{AssetId, NetworkConfig, NetworkSettings, ObligationDatum, Settle}

pub const settings_policy =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

pub const obligation_policy =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

pub const mock_policy =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

pub const netting_hash =
  #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

pub const hash_a = #"111111111111111111111111111111111111111111111111111111"

pub const hash_b = #"222222222222222222222222222222222222222222222222222222"

pub const hash_c = #"333333333333333333333333333333333333333333333333333333"

pub const hash_op = #"444444444444444444444444444444444444444444444444444444"

pub const settings_name = "settings"

pub const mock_name = "MOCK"

pub const party_a = VerificationKey(hash_a)

pub const party_b = VerificationKey(hash_b)

pub const party_c = VerificationKey(hash_c)

pub const operator = VerificationKey(hash_op)

pub const netting_cred = Script(netting_hash)

pub const mock_asset = AssetId { policy: mock_policy, name: mock_name }

pub fn ref(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

pub fn config_with(fee_cap_bps: Int, max_parties: Int) -> NetworkConfig {
  NetworkConfig {
    settlement_asset: mock_asset,
    fee_cap_bps,
    operator,
    max_parties,
    netting: netting_cred,
  }
}

pub fn default_config() -> NetworkConfig {
  config_with(200, 8)
}

pub fn settings_ref(config: NetworkConfig) -> Input {
  Input {
    output_reference: ref(90),
    output: Output {
      address: from_script(settings_policy),
      value: with_token(settings_policy, settings_name, 1),
      datum: InlineDatum(
        settings_types.SettingsDatum {
          current: NetworkSettings { config },
          next: None,
          next_apply: None,
        },
      ),
      reference_script: None,
    },
  }
}

pub fn obligation_of(
  debtor: Credential,
  creditor: Credential,
  amount: Int,
  asset: AssetId,
) -> ObligationDatum {
  ObligationDatum { debtor, creditor, amount, asset, due: 1_735_689_600_000 }
}

pub fn obligation_input(
  index: Int,
  datum: ObligationDatum,
  name: ByteArray,
) -> Input {
  Input {
    output_reference: ref(index),
    output: Output {
      address: from_script(obligation_policy),
      value: with_token(obligation_policy, name, 1),
      datum: InlineDatum(datum),
      reference_script: None,
    },
  }
}

pub fn wallet_input(index: Int, party: Credential, mock_qty: Int) -> Input {
  Input { output_reference: ref(index), output: wallet_output(party, mock_qty) }
}

pub fn wallet_output(party: Credential, mock_qty: Int) -> Output {
  expect VerificationKey(hash) = party
  Output {
    address: from_verification_key(hash),
    value: with_token(mock_policy, mock_name, mock_qty),
    datum: NoDatum,
    reference_script: None,
  }
}

pub fn with_token(policy: ByteArray, name: ByteArray, qty: Int) -> Assets {
  merge(from_lovelace(2_000_000), from_asset(policy, name, qty))
}

/// A owes B 10000, B owes C 8000, C owes A 7000.
/// Nets: A −3000, B +2000, C +1000. At 200 bps, B is owed at least 1960 and C 980.
pub fn triangle(
  left_a: Int,
  recv_b: Int,
  recv_c: Int,
  sign_a: Bool,
  burn: Bool,
  wrong_asset: Bool,
  fee_cap_bps: Int,
  max_parties: Int,
) -> Transaction {
  let asset = if wrong_asset {
    AssetId { policy: mock_policy, name: "NOPE" }
  } else {
    mock_asset
  }
  let d_ab = obligation_of(party_a, party_b, 10_000, mock_asset)
  let d_bc = obligation_of(party_b, party_c, 8000, mock_asset)
  let d_ca = obligation_of(party_c, party_a, 7000, asset)
  let name_ab = #"ab"
  let name_bc = #"bc"
  let name_ca = #"ca"
  let burns = if burn {
    merge(
      merge(
        from_asset(obligation_policy, name_ab, -1),
        from_asset(obligation_policy, name_bc, -1),
      ),
      from_asset(obligation_policy, name_ca, -1),
    )
  } else {
    from_lovelace(0)
  }
  let signers = if sign_a {
    [hash_a]
  } else {
    []
  }
  let settle: Data = Settle
  Transaction {
    ..placeholder,
    inputs: [
      obligation_input(1, d_ab, name_ab),
      obligation_input(2, d_bc, name_bc),
      obligation_input(3, d_ca, name_ca),
      wallet_input(4, party_a, 10_000),
    ],
    reference_inputs: [settings_ref(config_with(fee_cap_bps, max_parties))],
    outputs: [
      wallet_output(party_a, left_a),
      wallet_output(party_b, recv_b),
      wallet_output(party_c, recv_c),
      wallet_output(operator, 60),
    ],
    mint: burns,
    withdrawals: [Pair(netting_cred, 0)],
    extra_signatories: signers,
    redeemers: [
      Pair(Spend(ref(1)), settle),
      Pair(Spend(ref(2)), settle),
      Pair(Spend(ref(3)), settle),
    ],
  }
}
