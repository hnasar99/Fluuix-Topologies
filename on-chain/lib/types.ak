//// Shared types for the Fluuix Topologies netting protocol.
////
//// Network parameters live in a ContractsLibrary Settings UTxO. `settings_typed`
//// only admits a setting value of the shape `Constr(0, [_])`, so the active
//// value is a `NetworkSettings` wrapper around `NetworkConfig`.

use cardano/address.{Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}

/// A native asset identified by policy and name. The settlement asset is one
/// of these and is swappable (mock token today, USDCx later) without changing
/// the validators' rule, only this field.
pub type AssetId {
  policy: PolicyId,
  name: AssetName,
}

/// What one accounting network is allowed to settle.
///
/// `netting` is the stake credential of the withdraw-0 script that must run
/// for a settlement. It is datum, not a script parameter, so the obligation
/// script can be compiled before the netting script exists.
pub type NetworkConfig {
  settlement_asset: AssetId,
  /// Maximum haircut on a creditor's net position, in basis points (0–10000).
  fee_cap_bps: Int,
  /// Estudio that operates the network. Off-chain, the settlement fee is paid
  /// here. The on-chain rule caps the haircut; it does not custody the fee.
  operator: Credential,
  /// Upper bound on distinct parties in one settlement transaction.
  max_parties: Int,
  netting: Credential,
}

/// The single field `settings_typed` requires around the network config.
pub type NetworkSettings {
  config: NetworkConfig,
}

/// An obligation both parties have accepted.
///
/// `due` is the agreed POSIX millisecond timestamp. The Radar uses it. The
/// settlement rule in the design does not depend on it, so spending does not
/// enforce it: parties may settle early.
pub type ObligationDatum {
  debtor: Credential,
  creditor: Credential,
  amount: Int,
  asset: AssetId,
  due: Int,
}

/// Mint redeemer. `Mint` is one new obligation; `Burn` only destroys NFTs
/// already locked at the script (the spend handler decides which ones).
///
/// The NFT name is `blake2b_256(seed)`, so each seed UTxO can mint one name,
/// and a UTxO can be spent only once. `Mint` is the first constructor, so its
/// data is `Constr(0, [out_ix, seed])`.
pub type ObligationMintRedeemer {
  Mint { out_ix: Int, seed: OutputReference }
  Burn
}

pub type ObligationAction {
  Settle
  Cancel
}
