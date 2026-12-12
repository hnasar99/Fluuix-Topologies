//// Conservation rule for one settlement transaction.
////
//// For every party `p`, `net(p)` is what the consumed obligations owe `p`
//// minus what `p` owes. `delta(p)` is how much of the settlement asset `p`
//// receives in this transaction, minus how much `p` contributes.
////
//// - `net > 0`: `delta >= net - floor(net * fee_cap_bps / 10000)`
//// - `net < 0`: `delta >= net` (pays at most `|net|`) and `p` authorized
//// - `net == 0`: `delta >= 0`
////
//// Every obligation NFT that is spent is burned. The settlement asset itself
//// is not minted or burned here.

use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{blake2b_256}
use aiken/fuzz
use aiken/primitive/bytearray
use cardano/address.{Credential, Script, VerificationKey}
use cardano/assets.{AssetName, Assets, PolicyId, quantity_of, tokens}
use cardano/transaction.{
  InlineDatum, Input, OutputReference, Spend, Transaction,
}
use contracts_library/authorization.{is_authorized}
use contracts_library/settings/types as settings_types
use contracts_library/settings/utils.{get_settings_datum}
use types.{
  AssetId, Cancel, NetworkConfig, NetworkSettings, ObligationAction,
  ObligationDatum, Settle,
}

pub fn nft_name(seed: OutputReference) -> ByteArray {
  blake2b_256(
    bytearray.concat(
      seed.transaction_id,
      bytearray.from_int_big_endian(seed.output_index, 8),
    ),
  )
}

pub fn read_config(
  self: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> NetworkConfig {
  let settings_types.SettingsDatum { current, .. } = get_settings_datum(
    self,
    settings_policy,
    settings_token_name,
  )
  expect NetworkSettings { config } = current
  config
}

pub fn flow(self: Transaction, asset: AssetId, party: Credential) -> Int {
  let incoming = list.foldl(
    self.outputs,
    0,
    fn(output, acc) {
      if output.address.payment_credential == party {
        acc + quantity(output.value, asset)
      } else {
        acc
      }
    },
  )
  let outgoing = list.foldl(
    self.inputs,
    0,
    fn(input, acc) {
      if input.output.address.payment_credential == party {
        acc + quantity(input.output.value, asset)
      } else {
        acc
      }
    },
  )
  incoming - outgoing
}

pub fn positions(items: List<ObligationDatum>) -> List<Pair<Credential, Int>> {
  list.foldl(
    items,
    [],
    fn(item, acc) {
      acc
        |> credit(item.creditor, item.amount)
        |> credit(item.debtor, -item.amount)
    },
  )
}

pub fn sum_positions(nets: List<Pair<Credential, Int>>) -> Int {
  list.foldl(nets, 0, fn(pair, acc) { acc + pair.2nd })
}

/// Minimum a creditor must receive after the fee cap.
pub fn min_receipt(net: Int, fee_cap_bps: Int) -> Int {
  let haircut = net * fee_cap_bps / 10_000
  net - haircut
}

pub type Scan {
  settled: List<ObligationDatum>,
  names: List<AssetName>,
  ok: Bool,
}

/// Walk every input locked at the obligation script. Settle inputs form the
/// net. Cancel inputs must be authorized by both parties and are not netted.
/// Every such input's NFT must be burned, and the settlement asset must not
/// sit on the obligation UTxO (the script does not custody funds).
pub fn scan_obligations(
  self: Transaction,
  obligation_policy: PolicyId,
  asset: AssetId,
) -> Scan {
  list.foldl(
    self.inputs,
    Scan { settled: [], names: [], ok: True },
    fn(input, acc) {
      if !acc.ok {
        acc
      } else if input.output.address.payment_credential != Script(
        obligation_policy,
      ) {
        acc
      } else {
        expect InlineDatum(raw) = input.output.datum
        expect datum: ObligationDatum = raw
        expect Some(redeemer) = pairs.get_first(
          self.redeemers,
          Spend(input.output_reference),
        )
        expect action: ObligationAction = redeemer
        let name = single_nft(input, obligation_policy)
        let burned = quantity_of_name(self.mint, obligation_policy, name) == -1
        let no_custody = quantity(input.output.value, asset) == 0
        let shaped = datum.amount > 0 && datum.debtor != datum.creditor && datum.asset == asset
        when action is {
          Settle ->
            Scan {
              settled: [datum, ..acc.settled],
              names: [name, ..acc.names],
              ok: acc.ok && burned && no_custody && shaped,
            }
          Cancel ->
            Scan {
              settled: acc.settled,
              names: [name, ..acc.names],
              ok: acc.ok && burned && no_custody && shaped && cancel_ok(
                self,
                datum,
              ),
            }
        }
      }
    },
  )
}

pub fn validate_settlement(
  self: Transaction,
  config: NetworkConfig,
  obligation_policy: PolicyId,
  account: Credential,
) -> Bool {
  let asset = config.settlement_asset
  let bounds = config.fee_cap_bps >= 0 && config.fee_cap_bps <= 10_000 && config.max_parties >= 1
  let pointed_here = account == config.netting
  let withdrawn = withdrawal_is_zero(self, account)
  let asset_untouched = quantity(self.mint, asset) == 0
  let scan = scan_obligations(self, obligation_policy, asset)
  let names_unique = list.length(list.unique(scan.names)) == list.length(
    scan.names,
  )
  let no_leak = list.all(
    self.outputs,
    fn(output) {
      when output.address.payment_credential is {
        Script(hash) ->
          hash != obligation_policy || quantity(output.value, asset) == 0
        _ -> True
      }
    },
  )
  let nets = positions(scan.settled)
  and {
    bounds,
    pointed_here,
    withdrawn,
    asset_untouched,
    scan.ok,
    names_unique,
    no_leak,
    list.length(scan.settled) > 0,
    list.length(nets) <= config.max_parties,
    list.all(nets, fn(pair) { party_ok(self, config, pair.1st, pair.2nd) }),
  }
}

fn party_ok(
  self: Transaction,
  config: NetworkConfig,
  party: Credential,
  net: Int,
) -> Bool {
  let delta = flow(self, config.settlement_asset, party)
  if net < 0 {
    delta >= net && is_authorized(
      party,
      self.extra_signatories,
      self.withdrawals,
    )
  } else if net > 0 {
    delta >= min_receipt(net, config.fee_cap_bps)
  } else {
    delta >= 0
  }
}

fn cancel_ok(self: Transaction, datum: ObligationDatum) -> Bool {
  is_authorized(datum.debtor, self.extra_signatories, self.withdrawals) && is_authorized(
    datum.creditor,
    self.extra_signatories,
    self.withdrawals,
  )
}

fn withdrawal_is_zero(self: Transaction, account: Credential) -> Bool {
  when pairs.get_first(self.withdrawals, account) is {
    Some(amount) -> amount == 0
    None -> False
  }
}

fn credit(
  nets: List<Pair<Credential, Int>>,
  party: Credential,
  delta: Int,
) -> List<Pair<Credential, Int>> {
  let hit = list.any(nets, fn(pair) { pair.1st == party })
  if hit {
    list.map(
      nets,
      fn(pair) {
        if pair.1st == party {
          Pair(party, pair.2nd + delta)
        } else {
          pair
        }
      },
    )
  } else {
    [Pair(party, delta), ..nets]
  }
}

fn quantity(value: Assets, asset: AssetId) -> Int {
  quantity_of(value, asset.policy, asset.name)
}

fn quantity_of_name(value: Assets, policy: PolicyId, name: AssetName) -> Int {
  quantity_of(value, policy, name)
}

/// The obligation UTxO carries exactly one NFT of its own policy.
fn single_nft(input: Input, policy: PolicyId) -> AssetName {
  expect [Pair(name, qty)] = input.output.value
    |> tokens(policy)
    |> dict.to_pairs()
  expect qty == 1
  name
}

// --------------------------------------------------------------------- tests

const party_a =
  VerificationKey(#"111111111111111111111111111111111111111111111111111111")

const party_b =
  VerificationKey(#"222222222222222222222222222222222222222222222222222222")

const party_c =
  VerificationKey(#"333333333333333333333333333333333333333333333333333333")

const sample_asset =
  AssetId {
    policy: #"cc112233445566778899aabbccddeeff00112233445566778899aa",
    name: "MOCK",
  }

fn sample(
  debtor: Credential,
  creditor: Credential,
  amount: Int,
) -> ObligationDatum {
  ObligationDatum { debtor, creditor, amount, asset: sample_asset, due: 0 }
}

fn lookup(nets: List<Pair<Credential, Int>>, party: Credential) -> Int {
  expect Some(pair) = list.find(nets, fn(pair) { pair.1st == party })
  pair.2nd
}

test triangle_nets_match_the_pitch() {
  // A owes B 10, B owes C 8, C owes A 7. Gross 25, one payment of 3.
  let nets = positions(
    [
      sample(party_a, party_b, 10),
      sample(party_b, party_c, 8),
      sample(party_c, party_a, 7),
    ],
  )
  and {
    sum_positions(nets) == 0,
    lookup(nets, party_a) == -3,
    lookup(nets, party_b) == 2,
    lookup(nets, party_c) == 1,
  }
}

test fee_cap_floors_the_haircut() {
  min_receipt(2000, 200) == 1960 && min_receipt(1, 200) == 1 && min_receipt(
    100,
    0,
  ) == 100
}

fn amount_fuzzer() -> Fuzzer<Int> {
  fuzz.int_between(1, 50_000)
}

fn obligation_fuzzer() -> Fuzzer<ObligationDatum> {
  fuzz.and_then(
    fuzz.tuple3(amount_fuzzer(), fuzz.int_between(0, 2), fuzz.int_between(0, 2)),
    fn(picked) {
      let (amount, debtor_i, creditor_i) = picked
      let parties = [party_a, party_b, party_c]
      expect Some(debtor) = list.at(parties, debtor_i)
      expect Some(creditor) = list.at(parties, creditor_i)
      fuzz.constant(sample(debtor, creditor, amount))
    },
  )
}

test prop_positions_sum_to_zero(
  obs via fuzz.list_at_most(obligation_fuzzer(), 8),
) {
  sum_positions(positions(obs)) == 0
}

test nft_name_matches_the_offchain_vector() {
  let seed =
    OutputReference {
      transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
      output_index: 1,
    }
  nft_name(seed) == #"53ab70c9205987ccac8cec0d5793acbeb1a810051e8dfb45bd579d13b8b2bba8"
}

test prop_exact_net_satisfies_a_zero_fee(amount via amount_fuzzer()) {
  // A creditor paid exactly `net`, and a debtor paying exactly `|net|`,
  // are inside a zero fee cap. The haircut only shrinks the creditor's floor.
  let net = amount
  min_receipt(net, 0) == net && min_receipt(net, 10_000) == 0 && min_receipt(
    net,
    200,
  ) <= net
}
