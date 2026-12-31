# DFX Ultra: watch-only 2-of-3 multisig

The DFX Ultra account is a 2-of-3 multisig of three keys: two on hardware devices of the customer and one of the DFX
co-signer. This service holds only the public keys. It never signs, and no private key, seed, or password reaches it.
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
  - a private key and a key given twice are refused.

  Parser and derivation: `src/bitcoin/chain/multisig-descriptor.ts`. Each address is P2WSH of
  `OP_2 <k1> <k2> <k3> OP_3 OP_CHECKMULTISIG`, with the three child keys `KEY/chain/index` sorted (BIP-67), chain 0
  receive and chain 1 change.

- **Storage.** The descriptor is a row of `btc_wallet_descriptor` (migration `UltraMultisig1799000000000`). Its
  `account_key` is `wsh:` followed by the three account keys (chain code and public key), sorted. The same key set
  registered again is the same registration, whatever the key order or the spelling of the origins. The selectors of
  the single-key wallets (the DFX Web Wallet's own wallet and the imported seeds) leave `wsh(` descriptors out. The prepared payments
  and the outbox rows of an Ultra account carry `multisig_descriptor_id`, and the outbox view of that own wallet leaves
  them out.
- **Sync.** The sync service parses every stored descriptor with `parseRegisteredDescriptor`
  (`src/bitcoin/chain/registered-descriptor.ts`). It derives, watches, and gap-scans the Ultra addresses like the
  single-key descriptors (`SYNC_BITCOIN_GAP_LIMIT`). No new job and no new grant were needed.
- **Portfolio.** The portfolio job (README.md, "Portfolio") reads every descriptor of the wallet account, so the Ultra
  addresses count in the BTC holding of their blockchain like the addresses of the single-key wallets, each address
  once.
- **DFX history.** The matching job of the DFX history (README.md, "DFX history") reads the chain transactions of the
  same address set (`accountAddressesSql`), so the Ultra payments are entries of the account's history like those of
  the single-key wallets (a database case in `test/sync/dfx/dfx-history.db-spec.ts`).
- **Prepare.** The PSBT is built from the synced confirmed outputs only (no request field spends unconfirmed ones),
  largest first. The coin selection uses the P2WSH 2-of-3 input
  size (105 vB per input, `P2WSH_MULTISIG_SPEND`). Change goes to the first unused change address (chain 1). Every input
  carries:
  - `witnessUtxo` and `nonWitnessUtxo`;
  - `witnessScript`;
  - the `bip32Derivation` of all three keys (fingerprint and full path).

  The change output carries its `witnessScript` and the three derivations. The inputs are reserved like those of the
  single-key prepare. The prepared payment has no time limit; the next prepare of the same Ultra account ends it, and so
  does `POST prepare/:prepareId/cancel` (docs/payment-lifecycle.md, "What ends a prepared payment"). While a payment of the wallet
  account is `queued` (of any of its wallets), prepare answers 409 `PaymentUnresolved`, as the single-key prepare does
  (docs/payment-lifecycle.md, "Unresolved payments"). So does a prepare that would build exactly a transaction that is out
  already ("The same payment prepared again" there).

- **Combine.** It merges the `partialSig` entries of PSBTs of exactly the prepared unsigned transaction. It also takes
  the signatures of an input that a device finalized. Every signature is verified (BIP-143, `SIGHASH_ALL`, strict DER,
  low `s`) against the stored spent output and witness script. The answer gives the valid signatures per input and
  `complete`. Its PSBT carries no previous transactions, so a client combines the devices one at a time and stays
  within the 1 MB body limit (README.md, "DFX Ultra").
- **Submit.** Two valid signatures per input are put into the witness in the order of their keys in the witness script.
  The transaction is checked against the prepared txid and queued in `btc_outgoing_transaction`, unless another payment
  of the wallet account is `queued` (409 `PaymentUnresolved`). The broadcaster of the sync service sends it.

Sale: prepare with the DFX deposit address as the destination, one device signs, the DFX co-signer adds its signature,
then combine and submit. Transfer: prepare, both devices sign, then combine and submit.

### Known limitation: change address reuse

Prepare takes the first change address (chain 1) without a transaction. It does not reserve it: a payment prepared after
another one of the Ultra account was submitted gets the same change address, until the sync service has seen the first
one's change output. The funds are safe (the address belongs to
the account), but the address is used twice, which links the two payments on chain. A fix would skip the change
addresses of queued or broadcast outbox rows of the account (they are in the database),
and let the sync service extend the gap of chain 1 accordingly.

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
