# Waystone: rules generation 3 and the contract of the live path

The Waystone experiment of this service (README.md, "Waystone regtest experiment") follows the published drafts below.
**The drafts are not active Bitcoin consensus, on no network, and the coins of the test network have no value.** Never
send bitcoin to an address of this experiment.

## Sources

These four commits are the only place of this repository that pins the drafts; `src/waystone/drafts.ts` holds the same
commits for the code, and `test/waystone/drafts.spec.ts` compares the two.

| Draft                            | Repository           | Commit                                     | File                       |
| -------------------------------- | -------------------- | ------------------------------------------ | -------------------------- |
| Waystone (P2MR)                  | BitcoinWaystone/bips | `e656aaba7c9838165a531de302e754f3c4307cac` | `bip-waystone.md`          |
| Wayscript                        | BitcoinWaystone/bips | `411ae09456b249a0410ce0a06d2600cd4137f228` | `bip-wayscript.md`         |
| Schnorr signatures for secp521r1 | BitcoinWaystone/bips | `32ad551193791e36c4aad572d3f42951129798d9` | `bip-schnorr-secp521r1.md` |
| SHRINCS (BIP 363)                | bitcoin/bips         | `19e39029f73ff8a1b096ec67798d8d9675955406` | `bip-0363.md`              |

## Generations

| Generation | Rules                                                         | Chain                                                                                           |
| ---------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 1          | demo keys with the flags 0xa1 and 0xa3                        | regtest, genesis `0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206`             |
| 2          | triple key with the flag 0xa7                                 | the same chain                                                                                  |
| 3          | the drafts above; the network is called "DFX test network v3" | regtest, genesis `4afd0e6341011a3e8157a2d3f29bda85344e8e16a7037236317e07e515b6f87a`, HRP `bcrt` |

The generation is `rulesVersion` in the answers and `rules_version` in the database. The rows of the first chain carry 2,
also those of generation 1: the two shared one chain, and the key type tells them apart.

The sync service takes a node only when `getblockchaininfo` answers `chain` `regtest` and `waystone_rules_version` 3
and `getblockhash 0` answers the genesis hash of generation 3. Any other node, also the node of generation 2
(`waystone_experimental` true, no rules version), is unavailable: nothing is signed, submitted, queued or rolled back.

## The key of the wallet

The live path knows one key, the hybrid of all three schemes of Wayscript, key type byte 0x43:

- public key: 147 bytes, `43 || secp256k1 x-only key (32) || secp521r1 key (66) || SHRINCS key (48)`. The secp256k1 key
  lifts to a point (BIP 340); the secp521r1 key is the encoding of its draft (header byte 0x08 to 0x0b, X below p, on the
  curve); the SHRINCS key is `pk_seed || sl_root || sf_root`, and an `sl_root` of 16 zero bytes, a disabled stateless
  component, is refused, because the wallet signs with that component only;
- leaf script: 150 bytes, `4c 93 || public key || ac` (`<public key> OP_CHECKSIG`), leaf version 0xc2;
- output: P2MR with this one leaf. The Merkle root is `hash_TapLeaf(c2 || 96 || leaf script)`, the scriptPubKey
  `52 20 || root`, the address bech32m with HRP `bcrt` (`bcrt1z...`), the control block the one byte `c2`;
- witness of every input: exactly `[signature, leaf script, control block]`, no annex;
- signature: 5973 bytes, `BIP 340 (64) || secp521r1 (131) || stateless SHRINCS (5777) || hash type 01`.

What is signed. `m1 = hash_TapSighash(01 || msg)` with the message of Wayscript, "Signature message", for `hash_type`
0x01 (SIGHASH_ALL), all integers little-endian:

```text
hash_type (1) = 01 || nVersion (4) || nLockTime (4)
|| sha_prevouts || sha_amounts || sha_scriptpubkeys || sha_sequences
|| sha_annexes      SHA256 of compact_size(len(a)) || a per input, a = its annex; without annexes one byte 00 per input
|| sha_outputs
|| spend_type (1) = 02 || input_index (4)
|| leaf_path_hash = hash_TapLeafPath(tapleaf_hash || control block after its first byte), here hash_TapLeafPath(tapleaf_hash)
|| public key (147) || codesep_pos (4) = ffffffff
```

- BIP 340 signs `m1`;
- secp521r1 signs `m2 = hash_TapCombine(m1 || BIP 340 signature)`;
- SHRINCS signs `m3 = hash_TapCombine(m2 || secp521r1 signature)` with the context `bitcoin0`, statelessly (its first
  byte, the indicator, is 0xff).

The budget of Wayscript is the serialized witness, 6130 bytes; the check costs 50 + 131 + 5777 = 5958.

## The contract of the live path

`/v1/wallet/waystone/regtest/live/*`. Every answer with status 200 carries `rulesVersion: 3`. An answer without
`rulesVersion` 3 is from a service of an earlier generation, and a client of generation 3 treats Waystone as not
available then. Errors carry their `code` as before and no `rulesVersion`; `statusCode` in the body is always the HTTP
status of the answer.

| Route          | Request (beside the session)                                          | Answer 200 (beside `rulesVersion`)                                                                                   |
| -------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `POST address` | `rulesVersion: 3`, `keyType`, `publicKey`, `address`, `stableAddress` | `address`, `scriptPubKey`, `keyType`, `welcomeGrant`                                                                 |
| `POST faucet`  | none                                                                  | `requestId`, `status` (isolated mode only)                                                                           |
| `GET account`  | none                                                                  | as before; every entry of `payments` and `faucet.requests`, and `welcomeGrant`, also carry `rulesVersion` (2 or 3)   |
| `POST prepare` | `rulesVersion: 3`, `destination`, `amountSats`                        | `prepareId`, `unsignedTx`, `prevouts`, `inputs`, `hashType` 1, `keyVersion` 67, `feeSats`, `changeSats`, `expiresAt` |
| `POST submit`  | `prepareId`, `signedTx`, `confirmation`                               | `paymentId`, `txid`, `status`                                                                                        |

- `rulesVersion` of `address` and `prepare` is the JSON number 3. Without it, or with any other value of any type, the
  answer is 503 `WaystoneNodeUnavailable` and nothing changes. It is judged with the state of the node, so after the
  feature (403), the network switch (403), the session (401), the JSON types of the other fields (400 `BadRequest`), the
  budget (429) and the environment (403), and before every check of the other values. `faucet`, `account` and `submit`
  ask for no `rulesVersion`.
- `publicKey` is the whole Wayscript public key: 294 lower-case hex digits that begin with `43`; 400
  `WaystonePublicKeyInvalid` for anything that is not the key above. `address` is its `bcrt1z` address (either case), else
  400 `WaystoneAddressMismatch`.
- `keyType` is `secp256k1+secp521r1+shrincs`, the only one a registration takes, in the isolated mode as well. The names
  `secp521r1` and `secp256k1+secp521r1` answer 400 `WaystoneKeyTypeRetired`; any other name 400
  `WaystonePublicKeyInvalid`.
- `stableAddress: true` stays required in the shared mode (400 `WaystoneStableAddressRequired`). An address of an earlier
  generation is replaced once by the address of generation 3 and archived; a stable address of generation 3 is never
  replaced (409 `WaystoneStableAddressLocked`).
- `inputs[]` is `{ index, leafScript, controlBlock }`: the 150-byte leaf script and `c2`. `keyVersion` is the key type byte
  (0x43); it is no part of the signature message by itself, the whole public key is.
- `submit` takes exactly the witness above. The service checks the form and then all three signatures of every input; 400
  `WaystoneWitnessInvalid` for either, and nothing is queued. While too many signatures wait for their check it answers
  429 `WaystoneRateLimited` with `retryAfter`; the same request may be sent again after that many seconds. A prepared payment of an earlier generation answers 409
  `WaystonePrepareStale`, and so does one with a coin that is no unspent output of the chain any more, that another
  queued or confirmed payment spends, or that is a coinbase output without its 100 confirmations any more (a reorg to a
  shorter chain): the app starts a new payment.
- `address`, `faucet`, `prepare` and `submit` judge the node again under their locks: 503 `WaystoneNodeUnavailable`, and
  nothing is changed, when it became unavailable meanwhile.
- `account` before the registration of generation 3: `address` and `keyType` null, no balance, no `utxos`, no `incoming`.
  The payments and the grant of an earlier generation stay listed as history with `rulesVersion` 2 and `confirmations` 0:
  their chain has ended. A grant of an earlier generation is `retired: true`. `height` and `blockHash` of such a row are
  those of its own chain.
- The fee is unchanged: the virtual size at 1 sat/vB with a change output counted, at least 1000 sats (1670 sats for one
  input, 12685 sats for eight); the sizes of the witness are those of generation 2.

| App          | Service      | What happens                                                                                             |
| ------------ | ------------ | -------------------------------------------------------------------------------------------------------- |
| generation 3 | generation 3 | the live path, once the node of generation 3 runs; until then 503 `WaystoneNodeUnavailable`              |
| generation 2 | generation 3 | `address` and `prepare` answer 503 `WaystoneNodeUnavailable`, which the app shows as "not available"     |
| generation 3 | generation 2 | the answers carry no `rulesVersion`: "not available"; the older service ignores the field of the request |
