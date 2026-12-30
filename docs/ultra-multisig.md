# DFX Ultra: 2-of-3 multisig of own keys

A key set is a 2-of-3 multisig of three keys the customer holds: three hardware devices, or two and the DFX Web Wallet with
its key at `m/48'/coin'/0'/2'` (CONTRIBUTING.md, "Frozen derivations and formats"). This service holds only the public keys. It never signs, and no private key, seed, or password reaches it.
The routes are in README.md, section "DFX Ultra". Like every endpoint, they read and write only the database of this
service ([architecture-rule.md](architecture-rule.md)). The sync service syncs the account's addresses and broadcasts
its payments.

The feature switch `ultra` (`walletFeatures` in `src/config/environments/<env>.ts`, which alone says where it is on;
`src/config/wallet-features.ts`); the tests set it themselves. While it is off, every Ultra route answers 403 `WalletFeatureDisabled`
(WalletFeatureGuard, after the bitcoin family guard and before the session). The sync service keeps syncing Ultra
descriptors stored while it was on (CONTRIBUTING.md, "Feature configuration", point 5). Switching it on is a configuration pull
request of its own, on the order of a person, that changes only the switch line of each environment it switches
(CONTRIBUTING.md, "Switch changes").

## Bitcoin (built)

- **Descriptor.** `wsh(sortedmulti(2,K1,K2,K3))` with each key `[fingerprint/48h/coin h/account h/2h]xpub/<0;1>/*`
  (BIP-48, script type 2: native segwit P2WSH). The rules:
  - an optional BIP-380 checksum is checked when present;
  - exactly three keys and threshold 2;
  - coin type 0 on `Bitcoin` and 1 on the test networks (`BitcoinMutinynet`, `BitcoinTestnet4`, `BitcoinRegtest`);
  - every key is an extended public key of the route's network at depth 4;
  - a private key, a key given twice and two keys with one master fingerprint are refused.

  Parser and derivation: `src/bitcoin/chain/multisig-descriptor.ts`. Each address is P2WSH of
  `OP_2 <k1> <k2> <k3> OP_3 OP_CHECKMULTISIG`, with the three child keys `KEY/chain/index` sorted (BIP-67), chain 0
  receive and chain 1 change.

- **Storage.** The descriptor is a row of `btc_wallet_descriptor` (migration `UltraMultisig1799000000000`). Its
  `account_key` is `wsh:` followed by the three account keys (chain code and public key), sorted. The same key set
  registered again is the same registration, whatever the key order or the spelling of the origins. The selectors of
  the single-key wallets (the DFX Web Wallet's own wallet and the imported seeds) leave `wsh(` descriptors out. The prepared payments
  and the outbox rows of an Ultra account carry `multisig_descriptor_id`, and the outbox view of that own wallet leaves
  them out.
- **Binding.** A proof of one key binds a key set no account has bound, proofs of two keys move a bound one
  (`UltraStore.bindDescriptor`). The binding is a row of `account_wallet_binding`, the table of the device accounts: one
  row per key, of an `xpub` wallet or of a key set (`descriptor_id`), so every read of who owns an address is the same
  lookup by `btc_watched_address.key_id`. The id of a key set is a hash of its `account_key` (`multisigKeyId`). The
  account of the binding owns every address of the key set, now and later, ahead of whoever asked for one, registered the
  key set without a proof or submitted a payment from one before; a removal ends the ownership with the binding.
  A move ends the open payments of the previous account for good: their expiry is stored, so no later removal, move, or
  registration makes one valid again. Where that account also watches an address of the key set in a wallet of its own,
  it goes on watching that address (`keepSingleAddresses`).
- **Locks.** A registration with proofs and a removal take the account's prepare lock and the spend lock of the
  blockchain first, then the lock of the key set and the one of the account's descriptors, so no payment is prepared or
  queued while the key set changes hands.
- **Removal.** The request ends the binding and marks the row (`removed_at`), which then belongs to no account; the job
  `.keys` of the sync service deletes the addresses with their coins ([sync-service.md](sync-service.md), "Key sets"). A
  registration of the same keys in between takes the row over and scans it from the start.
- **Sync.** The sync service parses every stored descriptor with `parseRegisteredDescriptor`
  (`src/bitcoin/chain/registered-descriptor.ts`). It derives, watches, and gap-scans the Ultra addresses like the
  single-key descriptors (`SYNC_BITCOIN_GAP_LIMIT`), and stores the three public keys with each address
  (`btc_watched_address.multisig_keys`).
- **Portfolio.** The portfolio job (README.md, "Portfolio") reads every descriptor of the wallet account, so the Ultra
  addresses count in the BTC holding of their blockchain like the addresses of the single-key wallets, each address
  once.
- **DFX history.** The matching job of the DFX history (README.md, "DFX history") reads the chain transactions of the
  same address set (`accountAddressesSql`), so the Ultra payments are entries of the account's history like those of
  the single-key wallets (a database case in `test/sync/dfx/dfx-history.db-spec.ts`).
- **Prepare.** The PSBT is built from the synced confirmed outputs only (no request field spends unconfirmed ones),
  largest first. The coin selection uses the P2WSH 2-of-3 input
  size (105 vB per input, `P2WSH_MULTISIG_SPEND`) and at most 100 inputs (`MAX_MULTISIG_INPUTS`): as many as one
  `combine` verifies within 100 ms, well within its maximum ([response-time-rule.md](response-time-rule.md)). Prepare
  reads the 101 largest free outputs, and the 300 largest only when those do not decide the payment. Nothing is derived
  per input: the keys are stored with the address. Change goes to the first change address (chain 1) without a transaction that no live prepared,
  queued or broadcast payment of the key set pays, chosen under the spend lock. Every input
  carries:
  - `witnessUtxo` and `nonWitnessUtxo`;
  - `witnessScript`;
  - the `bip32Derivation` of all three keys (fingerprint and full path).

  The change output carries its `witnessScript` and the three derivations. The inputs are reserved like those of the
  single-key prepare, except that a new prepare does not replace an Ultra prepared payment: only
  `POST prepare/:prepareId/cancel` frees it before it expires (README, `POST prepare`). While a payment of the wallet
  account is `queued` (of any of its wallets), prepare answers 409 `PaymentUnresolved`, as the single-key prepare does
  (docs/payment-lifecycle.md, "Unresolved payments").

- **Combine.** It merges the `partialSig` entries of PSBTs of exactly the prepared unsigned transaction. It also takes
  the signatures of an input that a device finalized. Every signature is verified (BIP-143, `SIGHASH_ALL`, strict DER,
  low `s`) against the stored spent output and witness script, at most two per input: two spend it. The PSBTs are read by
  `src/bitcoin/ultra/psbt-maps.ts`, which takes nothing from them but the signatures. The answer gives the valid signatures per input and
  `complete`. Its PSBT carries no previous transactions, so a client combines the devices one at a time and stays
  within the 1 MB body limit (README.md, "DFX Ultra").
- **Submit.** Two valid signatures per input are put into the witness in the order of their keys in the witness script.
  The transaction is checked against the prepared txid and queued in `btc_outgoing_transaction`, unless another payment
  of the wallet account is `queued` (409 `PaymentUnresolved`). The broadcaster of the sync service sends it.

A payment and a sale (with the DFX deposit address as the destination) are the same: prepare, two of the keys sign, then
combine and submit.

## Ethereum: Safe 2-of-3 (finding, not built)

What exists in this service today:

- The `evm` wallet family switch (`walletFamilies.evm` in `src/config/environments/<env>.ts`). While it is off, its
  routes answer 403 `WalletFamilyDisabled`.
- `PUT /v1/wallet/addresses` stores an Ethereum address of the account when `evm` is on.
- The ENS lookup routes. They are switched off (`walletLookups.ens` is `false`) until their sync exists.
- A Keccak-256 implementation (`src/ens/keccak.ts`), the hash that EIP-712 needs.

What is missing for a Safe 2-of-3 account:

1. **No EVM chain data in the database.** There are no tables and no sync jobs for EVM: no blocks, nonces, balances,
   token balances, or receipts. The EVM JSON-RPC passthrough was removed in step 8 of
   [sync-migration-plan.md](sync-migration-plan.md). Decision D2 there says EVM gets named endpoints over tables like
   Bitcoin's, not a passthrough.
2. **No sync of a Safe.** The sync service has no EVM client. A Safe account needs these from the chain, written to
   tables:
   - the Safe's ETH and token balances;
   - its `nonce`, `getOwners`, `getThreshold`, and version;
   - its executed transactions (`ExecutionSuccess` and `ExecutionFailure` events).
3. **No SafeTx preparation.** No route builds a SafeTx with the EIP-712 domain (`chainId`, `verifyingContract` = the
   Safe) and the type `SafeTx(to, value, data, operation, safeTxGas, baseGas, gasPrice, gasToken, refundReceiver, nonce)`
   from the synced nonce. Nothing answers the `safeTxHash` that the devices sign.
4. **No signature collection.** Nothing stores the owners' EIP-712 signatures per prepared SafeTx. Nothing checks them:
   recovering each signer, checking that it is an owner from the synced `getOwners`, ordering the signatures by owner
   address as `checkSignatures` needs, and reporting `complete` at the threshold.
5. **No execution through the sync service.** There is no EVM outbox. `execTransaction` with the packed signatures must
   be sent by an executor account that pays the gas. That account's key and funding are an open decision: it is a
   secret of the sync service, and it must never reach this service. Its status must follow the receipts.

Recommendation: build it in the same way as Bitcoin, in this order:

1. EVM chain tables and an EVM sync in `src/sync/` (decision D2).
2. A Safe registration (`POST /v1/wallet/ultra/:chainId/safe` with the Safe address, its owners, and its threshold,
   checked against the synced `getOwners` and `getThreshold`).
3. `prepare` answering the SafeTx and its `safeTxHash` from the synced nonce.
4. `combine`, which verifies the signatures with secp256k1 recovery and Keccak.
5. `submit`, which queues `execTransaction` in an EVM outbox for an executor in the sync service.

Each step is one pull request. Each step is switched on only when the `evm` family is switched on, by an order of a
person. Until then the app shows the Ultra account for Bitcoin only.
