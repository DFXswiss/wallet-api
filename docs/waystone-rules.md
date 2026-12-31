# Waystone: how this service follows the standard, and the contract of the live path

The standard of the Waystone test network is defined by waystoneinfo/waystone.info alone, on
**<https://waystone.info/standard/>** (for machines `harness/sources.json` of that repository): the drafts and their
commits, the rules version, the chain, the outputs, keys and signatures, the wallet profile, and what is left to the
network. This service follows it and defines none of it. Where the two differ, waystone.info is right.

**The drafts are not active Bitcoin consensus, on no network, and the coins of the test network have no value.** Never
send bitcoin to an address of this experiment.

This document describes only what belongs to this service: which generation its rows carry, and the API of the live path
(README.md, "Waystone regtest experiment"). The constants the code needs are copies; `src/waystone/drafts.ts` names their
source.

## Generations

The rules version of the standard is `rulesVersion` in the answers and `rules_version` in the database; the current one
is 3. The rows from before it, of every earlier rule set of the network, carry 2 in this database, because they were on
one chain; the key type tells them apart. How a row of an earlier generation is treated: README.md, "Rules generations".

The sync service takes a node only when `getblockchaininfo` names the chain and the rules version of the standard and
`getblockhash 0` answers its genesis block. Any other node is unavailable: nothing is signed, submitted, queued or rolled
back.

## The contract of the live path

`/v1/wallet/waystone/regtest/live/*`. Every answer with status 200 carries `rulesVersion: 3`. An answer without
`rulesVersion` 3 is from a service of an earlier generation, and a client of generation 3 treats Waystone as not
available then. Errors carry their `code` as before and no `rulesVersion`; `statusCode` in the body is always the HTTP
status of the answer.

| Route          | Request (beside the session)                                          | Answer 200 (beside `rulesVersion`)                                                                                 |
| -------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `POST address` | `rulesVersion: 3`, `keyType`, `publicKey`, `address`, `stableAddress` | `address`, `scriptPubKey`, `keyType`, `welcomeGrant`                                                               |
| `POST faucet`  | none                                                                  | `requestId`, `status` (isolated mode only)                                                                         |
| `GET account`  | none                                                                  | as before; every entry of `payments` and `faucet.requests`, and `welcomeGrant`, also carry `rulesVersion` (2 or 3) |
| `POST prepare` | `rulesVersion: 3`, `destination`, `amountSats`                        | `prepareId`, `unsignedTx`, `prevouts`, `inputs`, `hashType`, `keyVersion`, `feeSats`, `changeSats`, `expiresAt`    |
| `POST submit`  | `prepareId`, `signedTx`, `confirmation`                               | `paymentId`, `txid`, `status`                                                                                      |

- `rulesVersion` of `address` and `prepare` is the JSON number 3. Without it, or with any other value of any type, the
  answer is 503 `WaystoneNodeUnavailable` and nothing changes. It is judged with the state of the node, so after the
  feature (403), the network switch (403), the session (401), the JSON types of the other fields (400 `BadRequest`), the
  budget (429) and the environment (403), and before every check of the other values. `faucet`, `account` and `submit`
  ask for no `rulesVersion`.
- The live path takes one key, that of the
  [wallet profile](https://waystone.info/standard/) of the standard. `publicKey` is the whole public key, its key type
  byte included, in lower-case hex; anything else is 400 `WaystonePublicKeyInvalid`. So is a key the wallet could not
  spend with: a part that is no point of its curve, or a SHRINCS key without a stateless component. `address` is the
  address of its one output (either case), else 400 `WaystoneAddressMismatch`.
- `keyType` is `secp256k1+secp521r1+shrincs`, the name of that key in this API and the only one a registration takes, in
  the isolated mode as well. The names `secp521r1` and `secp256k1+secp521r1` answer 400 `WaystoneKeyTypeRetired`; any
  other name 400 `WaystonePublicKeyInvalid`.
- `stableAddress: true` stays required in the shared mode (400 `WaystoneStableAddressRequired`). An address of an earlier
  generation is replaced once by the address of generation 3 and archived; a stable address of generation 3 is never
  replaced (409 `WaystoneStableAddressLocked`).
- `inputs[]` is `{ index, leafScript, controlBlock }`, both in hex. `hashType` and `keyVersion` are the hash type and the
  key type byte of the wallet profile, as JSON numbers.
- `submit` takes exactly the witness of the wallet profile. The service checks its form and then every signature of every
  input; 400 `WaystoneWitnessInvalid` for either, and nothing is queued. While too many signatures wait for their check it
  answers 429 `WaystoneRateLimited` with `retryAfter`; the same request may be sent again after that many seconds. A
  prepared payment of an earlier generation answers 409 `WaystonePrepareStale`, and so does one with a coin that is no
  unspent output of the chain any more, that another queued or confirmed payment spends, or that is a coinbase output no
  longer mature (a reorg to a shorter chain): the app starts a new payment.
- `address`, `faucet`, `prepare` and `submit` judge the node again under their locks: 503 `WaystoneNodeUnavailable`, and
  nothing is changed, when it became unavailable meanwhile.
- `account` before the registration of generation 3: `address` and `keyType` null, no balance, no `utxos`, no `incoming`.
  The payments and the grant of an earlier generation stay listed as history with `rulesVersion` 2 and `confirmations` 0:
  their chain has ended. A grant of an earlier generation is `retired: true`. `height` and `blockHash` of such a row are
  those of its own chain.
- The fee is unchanged: the virtual size at 1 sat/vB with a change output counted, at least 1000 sats (1670 sats for one
  input, 12685 sats for eight).

| App          | Service      | What happens                                                                                             |
| ------------ | ------------ | -------------------------------------------------------------------------------------------------------- |
| generation 3 | generation 3 | the live path, once the node of generation 3 runs; until then 503 `WaystoneNodeUnavailable`              |
| generation 2 | generation 3 | `address` and `prepare` answer 503 `WaystoneNodeUnavailable`, which the app shows as "not available"     |
| generation 3 | generation 2 | the answers carry no `rulesVersion`: "not available"; the older service ignores the field of the request |
