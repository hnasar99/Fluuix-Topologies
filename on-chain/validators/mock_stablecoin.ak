//// MOCK stablecoin. It has no value and exists only so devnet and preprod
//// can settle without an external issuer. Burns are open. Mints require the
//// admin credential. The netting rule never hardcodes this policy: Settings
//// carries the settlement asset, so USDCx can replace this later.
////
//// Preprod USDCx, when that swap happens:
////   policy 31dde3db98ad05feb688d4dbb146b3b6054e1246cbcef98c79b0bf66
////   name   5553444378

use aiken/collection/dict
use aiken/collection/list
use cardano/address.{Credential, VerificationKey}
use cardano/assets.{PolicyId, from_asset, tokens}
use cardano/transaction.{Transaction, placeholder}
use contracts_library/authorization.{is_authorized}

validator mock_stablecoin(admin: Credential) {
  mint(_redeemer: Data, policy_id: PolicyId, self: Transaction) {
    let minted = self.mint
      |> tokens(policy_id)
      |> dict.to_pairs()
    expect [_one, ..] = minted
    let mints_new = list.any(minted, fn(pair) { pair.2nd > 0 })
    let well_formed = list.all(minted, fn(pair) { pair.2nd != 0 })
    well_formed && if mints_new {
      is_authorized(admin, self.extra_signatories, self.withdrawals)
    } else {
      True
    }
  }

  else(_) {
    fail
  }
}

// ------------------------------------------------------------------- tests

const admin =
  VerificationKey(#"111111111111111111111111111111111111111111111111111111")

const stranger =
  VerificationKey(#"222222222222222222222222222222222222222222222222222222")

const policy = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

fn mint_as(signer: Credential, qty: Int) -> Bool {
  expect VerificationKey(hash) = signer
  let tx = Transaction {
    ..placeholder,
    mint: from_asset(policy, "MOCK", qty),
    extra_signatories: [hash],
  }
  mock_stablecoin.mint(admin, "", policy, tx)
}

test admin_can_mint_the_mock_token() {
  mint_as(admin, 1_000)
}

test fails_when_someone_else_mints() fail {
  mint_as(stranger, 1_000)
}

test anyone_can_burn_the_mock_token() {
  mint_as(stranger, -1)
}
