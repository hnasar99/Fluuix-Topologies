//// Agent mandate. The company credential is this script: one hash is the
//// payment address, the stake credential, and the mandate NFT policy.
//// Netting already accepts a script credential, so it does not change.
////
//// The owner key can rewrite the mandate and send funds anywhere. The agent
//// key can settle a netting batch and can move the metered asset to a
//// whitelisted script, inside the per-transaction and per-period caps. The
//// agent cannot pay a key address, edit the mandate, or act after expiry or
//// revocation.

use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval.{Finite}
use cardano/address.{Script, VerificationKey}
use cardano/assets.{AssetName, Assets, PolicyId, quantity_of, tokens}
use cardano/transaction.{
  InlineDatum, Output, OutputReference, Transaction, ValidityRange,
}
use types.{AssetId}

pub const mandate_name: AssetName = "mandate"

pub type Mandate {
  owner: VerificationKeyHash,
  agent: VerificationKeyHash,
  can_settle_netting: Bool,
  max_amount_per_tx: Int,
  max_amount_per_period: Int,
  /// POSIX milliseconds. Zero means the spent counter never resets.
  period_length: Int,
  period_start: Int,
  spent_in_period: Int,
  /// Script hashes that may receive the metered asset from the agent.
  /// The netting script must be here, or the agent cannot settle.
  allowed_scripts: List<ScriptHash>,
  /// POSIX milliseconds. An agent transaction must be invalid from here on.
  expiry: Int,
  revoked: Bool,
  /// The asset the capital caps apply to. Settlement is not capped here.
  asset: AssetId,
}

pub type MandateAction {
  Owner
  Settle
  Capital
  Register
}

pub fn quantity(value: Assets, asset: AssetId) -> Int {
  quantity_of(value, asset.policy, asset.name)
}

pub fn read_mandate(output: Output) -> Mandate {
  expect InlineDatum(raw) = output.datum
  expect mandate: Mandate = raw
  mandate
}

pub fn terms_unchanged(left: Mandate, right: Mandate) -> Bool {
  and {
    left.owner == right.owner,
    left.agent == right.agent,
    left.can_settle_netting == right.can_settle_netting,
    left.max_amount_per_tx == right.max_amount_per_tx,
    left.max_amount_per_period == right.max_amount_per_period,
    left.period_length == right.period_length,
    left.allowed_scripts == right.allowed_scripts,
    left.expiry == right.expiry,
    left.revoked == right.revoked,
    left.asset == right.asset,
  }
}

/// Upper bound present and no later than the expiry. Plutus ranges are open
/// on the right, so an upper bound equal to the expiry excludes later times.
pub fn before_expiry(range: ValidityRange, expiry: Int) -> Bool {
  when range.upper_bound.bound_type is {
    Finite(end) -> end <= expiry
    _ -> False
  }
}

pub fn lower_bound(range: ValidityRange) -> Option<Int> {
  when range.lower_bound.bound_type is {
    Finite(start) -> Some(start)
    _ -> None
  }
}

pub fn signed(self: Transaction, key: VerificationKeyHash) -> Bool {
  list.has(self.extra_signatories, key)
}

pub fn active(mandate: Mandate, range: ValidityRange) -> Bool {
  !mandate.revoked && before_expiry(range, mandate.expiry)
}

pub fn has_nft(value: Assets, policy: PolicyId) -> Bool {
  quantity_of(value, policy, mandate_name) == 1
}

pub fn at_script(output: Output, policy: PolicyId) -> Bool {
  output.address.payment_credential == Script(policy)
}

/// Metered asset on inputs or outputs whose payment credential is this script.
pub fn balance_of(items: List<Assets>, asset: AssetId) -> Int {
  list.foldl(items, 0, fn(value, acc) { acc + quantity(value, asset) })
}

pub fn script_inputs(self: Transaction, policy: PolicyId) -> List<Assets> {
  list.filter_map(
    self.inputs,
    fn(input) {
      if at_script(input.output, policy) {
        Some(input.output.value)
      } else {
        None
      }
    },
  )
}

pub fn script_outputs(self: Transaction, policy: PolicyId) -> List<Assets> {
  list.filter_map(
    self.outputs,
    fn(output) {
      if at_script(output, policy) {
        Some(output.value)
      } else {
        None
      }
    },
  )
}

/// How much of the metered asset leaves this script. Negative means tokens appeared.
pub fn amount_leaving(self: Transaction, policy: PolicyId, asset: AssetId) -> Int {
  balance_of(script_inputs(self, policy), asset) - balance_of(
    script_outputs(self, policy),
    asset,
  )
}

pub fn sent_outside(self: Transaction, policy: PolicyId, asset: AssetId) -> Int {
  list.foldl(
    self.outputs,
    0,
    fn(output, acc) {
      if at_script(output, policy) {
        acc
      } else {
        acc + quantity(output.value, asset)
      }
    },
  )
}

/// Every output is this script, or a script the owner whitelisted.
pub fn destinations_ok(self: Transaction, policy: PolicyId, allowed: List<ScriptHash>) -> Bool {
  list.all(
    self.outputs,
    fn(output) {
      when output.address.payment_credential is {
        Script(hash) -> hash == policy || list.has(allowed, hash)
        VerificationKey(_) -> False
      }
    },
  )
}

pub fn netting_runs(
  self: Transaction,
  policy: PolicyId,
  allowed: List<ScriptHash>,
) -> Bool {
  pairs.foldl(
    self.withdrawals,
    False,
    fn(credential, amount, found) {
      found || when credential is {
        Script(hash) -> amount == 0 && hash != policy && list.has(allowed, hash)
        VerificationKey(_) -> False
      }
    },
  )
}

pub fn find_state(self: Transaction, policy: PolicyId) -> Mandate {
  let sources = list.concat(self.inputs, self.reference_inputs)
  expect Some(input) =
    list.find(
      sources,
      fn(input) {
        at_script(input.output, policy) && has_nft(input.output.value, policy)
      },
    )
  read_mandate(input.output)
}

pub fn continuing(self: Transaction, policy: PolicyId) -> Output {
  expect [output] =
    list.filter(
      self.outputs,
      fn(output) { at_script(output, policy) && has_nft(output.value, policy) },
    )
  output
}

pub fn fresh(mandate: Mandate) -> Bool {
  and {
    !mandate.revoked,
    mandate.spent_in_period == 0,
    mandate.max_amount_per_tx >= 0,
    mandate.max_amount_per_period >= 0,
    mandate.period_length >= 0,
    mandate.period_start >= 0,
    mandate.expiry >= 0,
  }
}

pub fn mint_ok(self: Transaction, policy: PolicyId, seed: OutputReference) -> Bool {
  let seed_spent =
    list.any(self.inputs, fn(input) { input.output_reference == seed })
  expect [Pair(name, qty)] = self.mint |> tokens(policy) |> dict.to_pairs()
  let output = continuing(self, policy)
  let mandate = read_mandate(output)
  and {
    seed_spent,
    name == mandate_name,
    qty == 1,
    fresh(mandate),
    signed(self, mandate.owner),
    has_nft(output.value, policy),
  }
}

pub fn spend_ok(
  self: Transaction,
  policy: PolicyId,
  mandate: Mandate,
  action: MandateAction,
) -> Bool {
  let output = continuing(self, policy)
  let next = read_mandate(output)
  let nft_stays = has_nft(output.value, policy)
  let nft_not_minted = quantity_of(self.mint, policy, mandate_name) == 0
  when action is {
    Owner -> signed(self, mandate.owner) && nft_stays && nft_not_minted
    Settle ->
      agent_or_owner(self, mandate) && settle_ok(self, policy, mandate, next) && nft_stays && nft_not_minted
    Capital ->
      agent_or_owner(self, mandate) && capital_ok(self, policy, mandate, next) && nft_stays && nft_not_minted
    Register -> False
  }
}

pub fn withdraw_ok(
  self: Transaction,
  policy: PolicyId,
  action: MandateAction,
) -> Bool {
  expect Some(amount) = pairs.get_first(self.withdrawals, Script(policy))
  let mandate = find_state(self, policy)
  amount == 0 && when action is {
    Owner -> signed(self, mandate.owner)
    Settle ->
      agent_or_owner(self, mandate) && settle_authorized(self, policy, mandate)
    Capital ->
      agent_or_owner(self, mandate) && capital_ok_state(self, policy, mandate)
    Register ->
      agent_or_owner(self, mandate) && register_ok(self, policy, mandate)
  }
}

fn agent_or_owner(self: Transaction, mandate: Mandate) -> Bool {
  signed(self, mandate.owner) || signed(self, mandate.agent)
}

fn settle_ok(
  self: Transaction,
  policy: PolicyId,
  mandate: Mandate,
  next: Mandate,
) -> Bool {
  and {
    active(mandate, self.validity_range),
    mandate.can_settle_netting || signed(self, mandate.owner),
    terms_unchanged(mandate, next),
    next.period_start == mandate.period_start,
    next.spent_in_period == mandate.spent_in_period,
    conserved(self, policy, mandate.asset),
    destinations_ok(self, policy, mandate.allowed_scripts),
    netting_runs(self, policy, mandate.allowed_scripts),
  }
}

fn settle_authorized(self: Transaction, policy: PolicyId, mandate: Mandate) -> Bool {
  and {
    active(mandate, self.validity_range),
    mandate.can_settle_netting || signed(self, mandate.owner),
    netting_runs(self, policy, mandate.allowed_scripts),
  }
}

fn capital_ok(
  self: Transaction,
  policy: PolicyId,
  mandate: Mandate,
  next: Mandate,
) -> Bool {
  and {
    active(mandate, self.validity_range),
    terms_unchanged(mandate, next),
    destinations_ok(self, policy, mandate.allowed_scripts),
    accounted(self, policy, mandate, next),
  }
}

fn capital_ok_state(self: Transaction, policy: PolicyId, mandate: Mandate) -> Bool {
  let next = read_mandate(continuing(self, policy))
  capital_ok(self, policy, mandate, next)
}

fn register_ok(self: Transaction, policy: PolicyId, mandate: Mandate) -> Bool {
  // Registration creates an obligation output at another script. That is not
  // a capital payment: the metered asset must stay on this script.
  active(mandate, self.validity_range) && amount_leaving(self, policy, mandate.asset) == 0
}

/// Tokens that leave the script arrive on some other output. Nothing is burned.
fn conserved(self: Transaction, policy: PolicyId, asset: AssetId) -> Bool {
  let left = amount_leaving(self, policy, asset)
  left >= 0 && left == sent_outside(self, policy, asset)
}

fn accounted(
  self: Transaction,
  policy: PolicyId,
  mandate: Mandate,
  next: Mandate,
) -> Bool {
  expect Some(now) = lower_bound(self.validity_range)
  let left = amount_leaving(self, policy, mandate.asset)
  let rolled =
    mandate.period_length > 0 && now >= mandate.period_start + mandate.period_length
  let start = if rolled { now } else { mandate.period_start }
  let already = if rolled { 0 } else { mandate.spent_in_period }
  and {
    conserved(self, policy, mandate.asset),
    left <= mandate.max_amount_per_tx,
    already + left <= mandate.max_amount_per_period,
    next.period_start == start,
    next.spent_in_period == already + left,
  }
}
