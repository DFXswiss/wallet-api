# EVM foundation: networks, assets, sync, sending

The binding description of the wallet family `evm`: tables, sync jobs, provider, simulator and endpoints. It belongs to
[architecture-rule.md](architecture-rule.md) and follows the Bitcoin path ([sync-service.md](sync-service.md),
[payment-lifecycle.md](payment-lifecycle.md)) wherever EVM does not force a difference.

A section is in force once the pull request that builds it is merged (section 1). That pull request corrects this
document where the code differs, and moves what a client needs into the README.

Fixed decisions:

- Everything here is behind `walletFamilies.evm`. There is no second switch; the network switches (README.md, "Wallet
  networks") only narrow it.
- This series changes the value of `evm` in no environment file and needs no provider key.
- A client talks to wallet-api only. The sync service alone talks to the RPC provider, which may receive customer
  addresses and signed transactions.
- The wallet knows only the assets of the registry. A customer adds neither a token nor an RPC server.

## 1. The pull requests

Each starts from `develop` after the one before it is merged, and is complete by itself.

1. This document, and the networks `BinanceSmartChain`, `Polygon`, `Arbitrum`, `Optimism` and `Base` beside `Ethereum`
   (section 2).
2. Migration: registry rows of the five networks and of every asset (section 3).
3. Chain access: provider interface, Alchemy client, simulator, start check, budget, and the tables and job of the chain
   head and the fees (sections 4 to 7).
4. Account sync: balances, nonce, transfers, old history, reorgs, and what counts as a request of an address (sections 6
   to 8).
5. Read endpoints: account, transactions, fees, destination check with ERC-681 (section 10); `receive` of the assets on,
   but for four (section 3).
6. Sending: prepare, submit, state, speed up, cancel, broadcaster, passkey confirmation; `send` of the assets on
   (sections 9 and 10).
7. Integration: portfolio, fiat values, merged history, receipts, export, live events, and the measured response times
   of the family in its final state (sections 11 and 12).

The sync is two pull requests (3 and 4) because the first can be reviewed without any customer data. Every pull request
brings the architecture test case and the response time row of each route it adds.

## 2. Networks

One address (chain `ethereum` of `passkey_address`, path `m/44'/60'/0'/0/i`) serves all six networks.

| Network id          | Chain id | Simulated chain id | Native coin | Type | Confirmed after |
| ------------------- | -------- | ------------------ | ----------- | ---- | --------------- |
| `Ethereum`          | 1        | 900000001          | ETH         | 2    | 12 blocks       |
| `BinanceSmartChain` | 56       | 900000056          | BNB         | 0    | 20 blocks       |
| `Polygon`           | 137      | 900000137          | POL         | 2    | 64 blocks       |
| `Arbitrum`          | 42161    | 900042161          | ETH         | 2    | 240 blocks      |
| `Optimism`          | 10       | 900000010          | ETH         | 2    | 30 blocks       |
| `Base`              | 8453     | 900008453          | ETH         | 2    | 30 blocks       |

- The table is one constant, `src/evm/evm-networks.ts`, used by wallet-api and the sync service.
- Type 2 is EIP-1559. BNB Smart Chain uses legacy transactions (type 0) with an EIP-155 chain id: its base fee is zero,
  so one gas price says all there is to say.
- Optimism and Base charge an L1 data fee on top of the gas. On Arbitrum the L1 part is within the gas.
- A simulated chain has a chain id of its own, so a transaction signed on `dev` or `stg` is invalid on every real
  network. `prepare` answers the chain id to sign for.
- Which of the two chain ids counts is decided by the environment alone (`evmChainId`): the real one on `prd`, the
  simulated one everywhere else. On a simulated chain the assets of these networks are test assets (section 11), although
  `wallet_network.testnet` is false for them.

## 3. Assets

Source: `GET https://api.dfx.swiss/v1/asset`, every entry that is `buyable` or `sellable` on the six networks, plus FPS,
WFPS and ZCHF wherever the list has them there. Migration `1799520000000-EvmAssets` holds them as fixed rows, 93 with
`Ethereum:ETH`, which is older:

- 86 tradable entries: Ethereum 33, BinanceSmartChain 18, Polygon 13, Arbitrum 12, Optimism 5, Base 5;
- 7 listed without trading: ZCHF on BinanceSmartChain, Arbitrum, Optimism and Base, FPS on Ethereum, WFPS on Ethereum
  and Polygon.

The migration also adds the rows of the five networks beside `Ethereum`.

- The registry id is `<network id>:<DFX name>`; every name fits the registry's symbol rule, none is there twice. The
  symbol a contract answers itself is not used: it would name USDC.e `USDC`.
- The name is DFX's `description` without outer spaces. The contract is DFX's, in the checksummed form of EIP-55. A coin
  has no contract; the `chainId` DFX lists for it is that of its wrapped token and is not stored.
- Decimals belong to the entry, never to the symbol: USDT and USDC have 18 on BinanceSmartChain and 6 elsewhere. Those of
  a token are the ones its contract answers to `decimals()`, those of a coin the 18 of DFX's list.
- Rows come with `send` and `receive` false. Migration `1799548800000-EvmReceive` of pull request 5 sets `receive` of 89
  entries: from then on the sync stores what arrives and the routes answer it. Migration `1799580120000-EvmSend` of pull
  request 6 sets `send` of the same 89, so the registry never offers what the service cannot do.
- `receive` stays false for four ZCHF entries; those of Ethereum and Polygon, which DFX trades, are received:
  - `Arbitrum:ZCHF`, `Optimism:ZCHF`, `Base:ZCHF`: the listed contracts are the older tokens of each network's own
    bridge, backed 1:1 on Ethereum. Frankencoin names `0xD4dD9e2F021BB459D5A5f6c24C12fE09c5D45553`, bridged over
    Chainlink CCIP, as ZCHF there. That contract is an unknown token (below), so the wallet would not show what a sender
    of it delivers. Which of the two the list of DFX carries is not decided;
  - `BinanceSmartChain:ZCHF`: the listed contract, `0xD89BD06fAB624b6Bc27Cf7968Ba29EDecBd2c267`, has a supply of about
    50, its bridge is not identified, and Frankencoin does not list the network.
- A client offers no address for an entry without `receive`. Sync and routes treat it like any other, so what an address
  holds of a listed contract is shown.
- Which entries are the same asset is stated only by `wallet_asset.asset` and `wallet_asset_identity`; there is no second
  relation here. Entries of one DFX symbol are one asset, whatever the network: `ETH` is the coin of four networks and
  the token on BinanceSmartChain, `POL` the coin of Polygon and the token on Ethereum. A symbol of its own is an asset of
  its own: WBTC, BTCB, kBTC, BBTC, USDC.e, USDbC, and each of FPS, WFPS, DEPS and nDEPS.
- With #441 each asset also names its price source (`wallet_asset_identity.price_asset`). Whichever of the two pull
  requests is merged later sets it for these assets.
- `wallet_sync` gets `SELECT` on `wallet_network`, `wallet_asset` and `wallet_registry_state` in pull request 3
  (migration `EvmChain`); `wallet_asset_identity` stays with `wallet_api` ([sync-service.md](sync-service.md)).

**Unknown tokens.** A transfer or balance of a contract that is not in the registry is neither requested, stored nor
answered. Token columns are foreign keys to `wallet_asset`, so the database refuses anything else.

## 4. Provider

`src/sync/evm/evm-provider.ts`. Everything else in `src/sync/evm/` uses this interface; no type of a provider leaves its
implementation. Amounts are `bigint` in the smallest unit; addresses and hashes are lower-case hex.

```ts
export interface EvmProvider {
  chainId(): Promise<bigint>;
  /** The newest block, or the block of a height, with the hash of the one below it; null when the chain has none there. */
  block(height: 'latest' | number): Promise<EvmBlock | null>;
  /** The block of a height with the hash of the one below it; null when the chain has none there. */
  header(height: number): Promise<{ hash: Hex; parentHash: Hex } | null>;
  /**
   * The transactions of the block of a height, with what each one sends and who signed an authorization in it (EIP-7702);
   * it does not say which of them reverted.
   */
  blockTransactions(height: number): Promise<EvmBlockTransactions | null>;
  /** The hash of the block of this height, at most 250 below the block of this hash, from the state after that one. */
  ancestor(blockHash: Hex, height: number): Promise<Hex>;
  /**
   * Who used this nonce in the block of a height, and all its transactions: the whole block or an error, never a part of
   * it; authorizations in pages.
   */
  nonceUser(height: number, address: Hex, nonce: number, skip?: number): Promise<EvmNonceRead | null>;
  /** Tells every new block with its hash, also those that replace others in a reorg; the answer ends it. */
  subscribeHeads(listener: EvmHeadListener): () => void;
  /** With the height of the newest block they are of; null where the network names none. */
  fees(): Promise<EvmFeeData>;
  /** Native and token balances of many addresses at the block of this hash; null for a token that cannot be read. */
  balances(addresses: readonly Hex[], tokens: readonly Hex[], blockHash: Hex): Promise<EvmBalances>;
  /** The next nonce of an address after the block of this hash: its transactions and its valid authorizations so far. */
  nonce(address: Hex, blockHash: Hex): Promise<number>;
  /** Transfer events of the named contracts from or to the addresses, in a short range at the head of the chain. */
  recentTokenTransfers(query: RecentTransferQuery): Promise<EvmTokenTransfer[]>;
  /** Transfers of one address from the provider's index, for any range, in pages. */
  indexedTransfers(query: IndexedTransferQuery): Promise<{ transfers: EvmIndexedTransfer[]; next: string | null }>;
  transaction(hash: Hex): Promise<EvmTransactionState | null>;
  /** With the `Transfer` events the transaction emitted (section 8, "Proof of a token transfer"). */
  receipt(hash: Hex): Promise<EvmReceipt | null>;
  /** Gas of the transaction; a revert and missing funds are answers, not errors. */
  estimateGas(call: EvmCall): Promise<{ gas: bigint } | { refused: 'reverted' | 'insufficientFunds' }>;
  /** A read of a contract at the newest block, for a contract price (section 11). */
  read(contract: Hex, data: Hex): Promise<{ result: Hex; block: EvmBlock }>;
  /**
   * Fee of the L1 data of an unsigned transaction of this size, at the block of this hash or else the newest one; 0n
   * where the network charges none.
   */
  l1DataFee(unsignedBytes: number, gas: bigint, blockHash?: Hex): Promise<bigint>;
  /**
   * `known` when the node has it already; `refused` only for an answer about the transaction itself. `mayGo` is asked
   * after the wait for the budget and right before the request: `withheld` when it says no.
   */
  broadcast(
    raw: Hex,
    mayGo?: () => Promise<boolean>,
  ): Promise<'accepted' | 'known' | { refused: EvmRefusal } | 'withheld'>;
}
```

`EvmRefusal` is `nonceTooLow`, `underpriced`, `insufficientFunds` or `invalid`. No answer, a timeout, a 429 and an
unknown error are thrown as `EvmProviderUnavailable` and never read as a refusal. A refusal says only that this node did
not take these bytes this time; whether the payment has ended is decided in section 9.

State that belongs to a block is read at its hash, never at its height (EIP-1898, with `requireCanonical`): balances, the
nonce, `read`, the operator fee of a receipt, and the L1 data fee that is stored with a head. After a reorg the same height is another block; the hash is then no
answer, so two requests never combine two blocks. A node that says it does not have the block is told from every other
failure (`EvmBlockUnknown`): it says nothing about the address that was asked for.

**Alchemy** (`src/sync/evm/alchemy-provider.ts`): one instance per network, JSON-RPC over HTTPS, no redirect, 10 s and
4 MiB per answer, 32 MiB for the requests of `follow`, which reads whole blocks. The methods used:

- Chain id, head, reorgs: `eth_chainId`, `eth_getBlockByNumber` without transactions.
- New blocks as events: `eth_subscribe` with `newHeads` over a WebSocket of the same endpoint, one connection per network
  ([reference](https://www.alchemy.com/docs/reference/newheads)). It exists on all six networks, and each event holds the
  height, the hash and the time of its block. After a reorg the new blocks are told again.
- Fees: `eth_feeHistory` (20 blocks, percentiles 10, 50, 90), which names its blocks; `eth_gasPrice` on
  BinanceSmartChain, which names none.
- Balances: `eth_call` of Multicall3 (`0xcA11bde05977b3631167028862bE2a173976CA11`) with `getEthBalance` and
  `balanceOf`.
- Nonce: `eth_getTransactionCount` at the same block as the balances.
- New token transfers: `eth_getLogs` of `Transfer`, registry contracts only, the addresses as topic 1 or 2, at most 500
  blocks back.
- New native transfers: `eth_getBlockByNumber` with transactions, once for every new block, for its senders (section 7);
  an address whose native balance moved or that sent something is read from the same copies (section 8).
- Internal transfers and old history: `alchemy_getAssetTransfers` (section 8), for native ones with the categories
  `external` and, where indexed, `internal`.
- Outgoing transactions: `eth_estimateGas`, `eth_sendRawTransaction`, `eth_getTransactionReceipt`,
  `eth_getTransactionByHash`.
- A whole block, for who used a nonce (section 9, "A whole block"): `eth_getBlockByNumber` with transactions and
  `eth_getBlockTransactionCountByHash` of the same block, 20 CU each. Compared on public nodes of all six networks,
  also for blocks of Polygon with a state-sync transaction: the count was the length of the list each time. Whether
  Alchemy's nodes answer the same has to be confirmed before `evm` is switched on; where they do not, a payment stays
  uncertain and is never ended wrongly.
- L1 data fee: `eth_call` of the OP Stack `GasPriceOracle` (`0x420000000000000000000000000000000000000F`) with
  `getL1FeeUpperBound` and `getOperatorFee`.
- Blocks far below the head (section 9, "Proof of a block"): `eth_call` of Multicall3 with `getBlockHash`, on Arbitrum of
  `ArbSys` (`0x0000000000000000000000000000000000000064`) with `arbBlockHash`, and the nonce, each at the state of an old
  block. That needs the archive of the provider, which every plan of Alchemy has
  ([plans](https://www.alchemy.com/docs/reference/pricing-plans)).

Alchemy indexes `internal` transfers on Ethereum, Polygon, Base and BNB Smart Chain, not on Arbitrum and Optimism
([reference](https://www.alchemy.com/docs/data/transfers-api/transfers-endpoints/alchemy-get-asset-transfers)).
Section 8 says how their amounts are still accounted for.

**Variables.** Only the sync service reads them, and only while the family `evm` is on; wallet-api never does. While it
is off they may be missing (section 5).

- `SYNC_EVM_ALCHEMY_KEY`: the provider key, for a later activation on `prd`. No other environment and no test uses a
  key.
- `SYNC_EVM_SIMULATOR_ORIGIN`: the origin of the simulator on `loc`, `dev` and `stg`, `http://` on a private IPv4
  address or a host name without a dot. It needs no key.

The Alchemy hosts are constants in the code. The key goes in the `Authorization` header, also that of the WebSocket,
never into a URL, a log, an error text or the database.

## 5. Simulator and start check

`dev`, `stg`, `loc` and the tests never reach a real network, not even a public test network. They use a simulator of
our own, because no local node answers the indexed transfer API and the L1 fee oracle together.

- **Where it lives.** `simulators/evm/`, outside `src/`, with a `tsconfig` of its own. The stage `evm-simulator` of the
  Dockerfile builds it into an image of its own, published only by the release workflows of `dev` and `stg` under the
  tags `evm-simulator-<commit>` and `evm-simulator-beta` or `evm-simulator-stg` of the same repository. Nothing in
  `src/` imports it, and the last Dockerfile stage holds nothing of it. A test checks this for the build files, `src/`,
  the Dockerfile and the Production workflow, as `spark-production-build.spec.ts` does for the Spark simulator.
- **How it is reached.** It speaks the JSON-RPC methods of section 4, so the deployed code path, the Alchemy client
  included, is the one of Production. One origin serves the six chains, each under the path of its network id; a
  WebSocket on the same path takes the subscription to new blocks. Tests start it in the process on a free port.
- **Chain.** Six chains with the simulated chain ids. It mines by the clock in hosted environments and on command in
  tests, executes native and `Transfer` movements, checks signatures, nonces and balances, and keeps its state in
  `EVM_SIMULATOR_STORAGE`, so a restart is no reorg. The state is stored before a new block is told to a subscription,
  whether a request or the clock made it. Only tests let it keep a list of the requests it got.
- **Tokens.** Every token of the registry is a contract on its chain, with a balance of zero until a transfer says
  otherwise. The simulator reads them from the statements of the migration that fills the registry (section 3), so there
  is no second list. A contract the registry does not name answers nothing (`0x`), as an address without code does. For a
  token of the registry the sync counts that as an incomplete read. `test/evm/evm-simulator-registry.spec.ts` fails when
  a migration names a token the simulator does not know.
- **Money.** An address it sees for the first time receives a start balance of the native coin and of two tokens as
  ordinary incoming transfers, the native one about two years back, so the old history has something to read. On Optimism
  and Base they are deposits from L1 (type `0x7e`), whose receipts have no `l1Fee`.
- **Flows.** Tests drive each by command; in hosted environments the last three bytes of the recipient choose it, for a
  token payment those of the token recipient:
  - `c0de01` stays pending until a replacement with higher fees takes its nonce;
  - `c0de02` is accepted and dropped once, and mined after the same bytes are sent again;
  - `c0de03` is refused by the node;
  - `c0de04` is mined and reverts, although the estimate succeeded;
  - `c0de05` leaves its block in a reorg and is mined again later;
  - `c0de06` is mined successfully, but a token payment moves nothing and has no `Transfer` event;
  - `c0de07` is accepted, but the first answer to the broadcast is lost;
  - `c0de08` reverts already in the estimate.

  Fees move with time and include the L1 data fee. An unknown token is sent along with each start balance and must never
  show.

**While the family `evm` is off**, in every environment, there is no start check. A missing or wrong key or origin stops
neither wallet-api nor the sync service, writes no log line, changes neither `/health` nor `/metrics`, and raises no
alarm.

**Start check** of the sync service, while the family `evm` is on:

1. By configuration, before any connection:
   - on `prd` a missing key stops the start, and so does a set simulator origin;
   - elsewhere a set key stops the start. A missing simulator origin does not: no EVM job runs, `/health` is
     `unhealthy` and names the variable, and the other parts of the service go on.
2. By the provider: each network's `chainId()` must be the chain id of section 2 for the environment. Another one stops
   the process. No EVM job of a network runs, and no subscription opens, before its chain id was confirmed. A provider
   that does not answer stops nothing else: the check is repeated every 15 s and `/health` is `unhealthy`, while the
   other parts of the service go on.

**Tests**, written with pull request 3; each sets the switch itself:

- `test/evm/evm-off.spec.ts`, `evm` off, for each environment, without a variable and with wrong ones: wallet-api and
  the sync service start, nothing reads an EVM variable, there is no EVM job, request, WebSocket, timer or log line, and
  `/health` and `/metrics` are the same as without the module.
- `test/evm/evm-start-check.spec.ts`, `evm` on: `prd` without a key and `prd` with a simulator origin refuse the start
  and name the variable, never its value; `dev` with a key refuses it; `dev` with the simulator and no key starts and
  confirms the simulated chain ids; `dev` without an origin starts with an unhealthy EVM part; a wrong chain id stops
  the process.

## 6. Tables

Heights are `bigint`, amounts `numeric(78,0)`, the signed ones (`evm_balance.unexplained`, `evm_transfer.amount`)
`numeric(79,0)`, addresses and hashes lower-case hex with a `CHECK`. The sync service writes every table unless it says otherwise, and wallet-api reads every table but `evm_block`. Every table with
`wallet_account_id` cascades with the account.

- **`evm_chain_head`**, key `network_id`: `chain_id`, `height`, `hash`, `block_time`, `synced_at`, `checked_at` (when
  the provider was last asked for its newest block, null: not yet; a block it only told of leaves it as it is),
  `unlinked_height` (the checkpoints from here up were not all compared with the chain by the hashes yet, null: they
  were; section 8, "Reorg").
- **`evm_block`**, key (`network_id`, `height`): `hash`, `created_at`. One checkpoint per stored head: all of the last
  10 min, then the newest of every 15 s up to 24 h, about 7,000 on the fastest network; and one of confirmed depth below
  the first head, which is stored only together with it. The newest one of confirmed depth
  always stays, so a reorg has a block to end at also after the first run and after a long stop. The newest one of
  confirmed depth below that one stays too, or the lowest there is: after a stop the first of the two is the last head of
  before, and a reorg can have replaced it. While
  `unlinked_height` is set none is removed, whatever its age: the one removed could be the last that is on the chain, and
  a reorg would have no block to end at. Only the head job writes them. They say where a reorg ends, and prove nothing of any other block (section 9, "Proof of a block").
- **`evm_fee`**, key `network_id`: `base_fee`, `priority_slow`, `priority_normal`, `priority_fast` (legacy: the gas
  prices), `transfer_l1_fee`, `synced_at`. A node behind the stored head changes neither the fees nor `synced_at`: fees
  of an older block than the head of the run are asked for again after 0.1, 0.25 and 0.5 s, and after that not stored
  (`evm fees not stored`). On BinanceSmartChain the price names no block, so there only the head itself is compared.
- **`evm_account_address`**, key `wallet_account_id`, indexes `address` and `asked_at`: `address`, `last_requested_at`
  (the wallet was open), `asked_at` (the user opened or reloaded it, with each reload). Written by wallet-api, read by the sync service.
- **`evm_address`**, key (`network_id`, `address`), index (`network_id`, `due_at`): `nonce`, `synced_height`,
  `synced_at`, `due_at`, `nonce_height` (up to where everything that used a nonce is known, section 7;
  while the chain counts a payment that is not found, `nonce` and `nonce_height` stay below it, section 8), `chain_nonce` and `chain_nonce_height` (the nonce the chain
  counted at the newest read and its block, whatever used the ones before: for the payments, section 9; written with each snapshot and by `follow`, and null after a reorg that took its block), `explained_height` (up to where
  the ledger explained every balance), `asked_at` (the newest request that was taken up),
  `asked_height` (the newest block of the provider when it was asked after that request), `comparing` (generated,
  section 7: the comparison a user asked for has not ended), `index_due` (the next read asks the transfer index without
  the pause of an open difference), `index_answered` (it did since the newest request), `index_asked_at` (when a look at
  the index last opened or answered for the address: a look a request asks for waits until ten seconds after it),
  `taken_back` (set by a trigger: a reorg took the block of a balance,
  which was not read again yet), `history_height` (read back to), `history_from` (where that ends, null: at the first block),
  `history_done_at` (set only by the comparison after the last read), `history_registry_at` and `history_scan_at` (the
  registry a finished and a running read belong to), `last_error`, `failed_attempts`, `incomplete_reads` (reads in a row
  that lacked the balance of a token or a payment the nonce counts; while it is not 0 the address is read again, by
  itself only for an open wallet).
- **`evm_balance`**, key (`network_id`, `address`, `asset_id`): `amount`, `height`, and the difference the ledger does
  not explain: `unexplained`, `unexplained_height`, `unexplained_since` (null: none). The native coin always has a row, a
  token only while its balance is not zero or unexplained.
- **`evm_transaction`**, key (`network_id`, `hash`), index (`network_id`, `height`): `height` and `block_time` (null:
  not in a block), `from`, `to`, `success`, `fee` (with the L1 part), `l1_fee`, `fee_known`
  (false: without the operator fee of an old block, section 8), `moved` (indexed; only while it is not in
  a block: the addresses whose transfers a reorg removed). Only transactions with a receipt. No nonce: nothing reads it,
  and it would cost a second request per transaction.
- **`evm_transfer`**, key (`network_id`, `address`, `id`), indexes (`network_id`, `address`, `block_time` desc, `id`),
  (`network_id`, `height`) and (`network_id`, `address`, `asset_id`) with `amount`, for the sum of an asset: `hash` (null
  for an adjustment), `asset_id`, `kind` (`native`, `internal`, `token`, `fee`, `adjustment`), `amount` (signed),
  `counterparty`, `height`, `block_time`. The `id` is `<hash>:log:<index>` for a token, `<hash>:external` for what the
  transaction itself sends, the index's own id for an internal movement, `<hash>:fee`, and `adjustment:<asset>:<height>`.
  None of them depends on where the transfer was read, so the block and the index write it once.
- **`evm_prepared_payment`**, key `id`, indexes (`wallet_account_id`, `network_id`), `replaces_id`, `expires_at` where
  not submitted, and `created_at` where `estimating`. An unsubmitted row is deleted a day after its end, by the next
  `prepare` of anybody; a submitted one stays as long as the account. wallet-api inserts the row and each side updates
  only its own columns:
  - wallet-api: `wallet_account_id`, `network_id`, `from`, `action` (text with a `CHECK`, today only `transfer`),
    `params` (jsonb, the request of the action), `kind` (`payment`, `speedUp`, `cancel`), `replaces_id`, `nonce`,
    `version`, type and fee fields, `expires_at`, `submitted_at`;
  - sync service: `state`, `refusal` (jsonb), `result` (jsonb, the completed action), `call_to`, `call_value`,
    `call_data`, `gas_limit`, `l1_fee`, `signing_hash`.
- **`evm_outgoing_transaction`**, key `id`, unique `prepare_id`, unique (`network_id`, `hash`) where not `rejected` (the
  same bytes can be paid again after a refusal), unique (`network_id`, `from`, `nonce`, `version`) where `queued` or
  `broadcast`, indexes (`network_id`, `from`, `nonce`), (`network_id`, `next_attempt_at`), (`network_id`, `next_look_at`),
  (`network_id`, `height`) and (`network_id`, `ended_height`) where they are set, and (`wallet_account_id`, `network_id`,
  `created_at`). Two jobs work on the rows, each by its own time: `next_attempt_at` is when the row has to be handed to a
  node, the first time or again, and `next_look_at` when it has to be looked for or, in a block of the confirmed depth,
  decided. Each is null while its job has nothing to do with the row. `ended_height` is the block that decided the end of the row, also when that is the block of
  another version or of another transaction, so a reorg finds every row it has to take back. `nonce_height` is the block
  at which the chain counted the nonce of a queued or sent row in no block as used: the payment is being checked since
  then (section 9, state 7). `named_height` is the block of the history the row was last made due for, and `ahead_height`
  a block above the head a node named for it: each makes the row due at once, and once. `is_told`: news made the row due,
  and no look has answered them yet (section 7, "Hard rule on events"). A reorg takes each of these heights above the last
  valid block back, and with it the nonce the chain counted there, and has every live payment of such an address looked for
  at once (section 9, "A reorg of many payments"). `follow` takes due
  payments only while the head of its run is still on the chain, so a run from before a reorg never uses up the look the
  reorg made due; while the reorg is taking that head, it does not wait for it and runs again every 250 ms until it is
  over, which is mostly once, as the transaction of the head is short. A statement that waits for the locks of several rows
  takes them in the order of `id` as a number; it holds per statement. A transaction that locks payments in more than one
  first locks what keeps any other one out of them: the head, or the row of `evm_payment_roll_back`. `sends` counts how
  often the bytes were about to be handed to a node, and `sending_until` is when the latest of these requests can no
  longer be on its way (null: none is; section 9, "The starts of one version"):
  - wallet-api inserts: `prepare_id`, `wallet_account_id`, `network_id`, `from`, `nonce`, `version`, `hash`, `raw`,
    `action`, `result`, `call_to`, `call_value`, `fee_ceiling`;
  - the sync service updates: `status`, `attempts`, `sends`, `sending_until`, `next_attempt_at`, `next_look_at`, `last_error`, `broadcast_at`, `height`,
    `ended_height`, `nonce_height`, `named_height`, `ahead_height`, `is_told`, `ended_at` (when it got its last state, whichever that is), `updated_at`.

- **`evm_payment_roll_back`**, key (`network_id`, `from`, `nonce`): one row per payment a reorg took something of, until
  that is written to its versions; `fork_height` is the last valid block. Written by the sync service alone: inserted right before
  the head of the reorg is stored, deleted with the versions it is about. wallet-api reads it with every state of a payment. Its
  trigger sends `chain` to every account with the address when the block, the end or the check of the payment is gone
  (section 9, "A reorg of many payments").

Neither payment table has a column that only a transfer needs, so both hold the contract calls of other features
(section 9).

`evm_account_address` is written with `PUT /v1/wallet/addresses`, which from pull request 4 on accepts only a valid
address of the chain `ethereum` (400 `AddressInvalid`; checksum checked when the case is mixed). Before that the route
stores any text, so the account route skips a stored value that is no address. The address needs no proof of its key:
what the chain says about it is public, an account watches one address at most, and only its key can send.

**Statement times.** Every request reads by a full key or by an index above, at most one balance per asset of the
registry and 101 transfers at a time. The history pages by (`block_time`, `id`), never by offset. Each pull request measures its statements with
1 million transfers, 100,000 addresses and one address of 100,000 transfers; the maximum is 500 ms
([response-time-rule.md](response-time-rule.md)).

`chain_nonce_height` has no index on purpose. Measured on Postgres 16 with 100,000 addresses and 2,500 live payments: the
addresses whose nonce is to be read are found in 12 ms, and the nonces above the last valid block in 7 ms, with an index
in 1 ms. An index would be written with every read of a nonce.

A reorg of 2,500 payments with 25 versions each, which is 62,500 rows, beside 100,000 addresses: the events of all
payments go out 90 to 107 ms after the head begins to be stored, and the head is stored after 0.22 s. The versions are
written in the background in 125 parts of 20 payments, at most 500 rows and 40 ms each, all within 2.8 s. With 10,000 such
payments the last event goes out after 0.36 s and all is written after 11 s. When all 100,000 addresses were read above
the fork, the head takes 2.5 s, most of it for them, and the last event still goes out after 0.24 s. These figures and those
of the next paragraph come from measuring scripts that are not part of the repository.

A speed-up or a cancellation of a payment with 20 signed versions, beside 100,000 payments of other addresses, is
prepared in 15 ms, and in 25 ms at most (60 of each), also when it names an unfinished replacement.

## 7. Jobs and request budget

One set per effective network; a network that is switched off has none. Costs are Alchemy's compute units (CU,
[table](https://www.alchemy.com/docs/reference/compute-unit-costs)): `alchemy_getAssetTransfers` 120, `eth_getLogs` 60,
`eth_sendRawTransaction` 40, `eth_call` 26, the others at most 20. Two methods weigh more in a second than on the bill:
`eth_sendRawTransaction` counts 50 there and `eth_chainId`, which costs nothing, 5.

- **`evm.<network>.head`**, on each new block the subscription tells of and on the `NOTIFY` of a request of a user,
  together at most twice a second; at the latest every 15 s: head, comparison of the checkpoints with its parents
  (section 8, "Reorg"), fees. 30 to 80 CU a run, and 20 for each block below it whose parent is not known: after a gap,
  since the subscription names the parent of every block it tells of. What is more than 1,000 blocks below costs 26 CU
  for 250 blocks, at most five such requests a run, with the share and the cap of `proof`. A block it was told of costs no request of its own, unless a request waits: then the newest one is asked for
  after the told one is stored, 20 CU, and 20 more when it is another one, once for all users of the network.
- **`evm.<network>.changes`**, after each head and on the `NOTIFY` for the addresses requested in the last 15 min, every
  5 min for all: native balances and token events, 500 addresses at a time, the longest unread first. It only marks the
  changed addresses due, and notes the height for the others; what is stored of a change is one snapshot of the next
  job. About 150 CU per 500 addresses. For an open wallet it compares the nonce too, 20 CU per address: when the wallet
  opens, when the user asks, and every 5 min (section 8), at most 25 per run. A comparison counts only when all of its
  nonces were answered and stored; else the next run makes it again.
- **`evm.<network>.addresses`**, on `NOTIFY evm_address_requested` of a new or requested address, after each head,
  when `changes` found a changed address, and when `history` has read all of an address; at the latest every 60 s: registers all new addresses, 1,000 per statement, and syncs the due ones, 25 at a time, which share the reads of balances, events and blocks. Balances and
  nonce at the hash of one block, token events, native transfers and receipts. At the end it reads the block of that height again:
  only while its hash is the one of the start, everything is stored in one transaction as one snapshot; else nothing is
  stored and the address stays due. A node that does not have that block yet is asked again after 0.1, 0.25 and 0.5 s,
  each time with a log line (`evm block not at the node yet`); after that the next head starts the run again. About 90 CU;
  after a native change 20 CU more per new block and per incoming transfer. It never asks
  the transfer index: what the blocks do not explain is stored as an open difference, and only then opens a look for `index`. The next head reads an address that failed again, and it keeps none of the others back.
- **`evm.<network>.index`**, when `addresses` has stored a comparison that left something unexplained: asks the provider's
  transfer index for it, one address after the other (below), and stores what it finds in a transaction of its own. 240 CU a look,
  480 when a token is not explained either, from a share of its own below that of `addresses`.
- **`evm.<network>.history`**, when `addresses` stored an address whose history begins, then every 30 s for an address
  whose history is not read: old history (section 8), one address after the other. A turn belongs to one scan: when
  `addresses` begins the history anew meanwhile, the turn stores no progress of the old scan and ends. The load of a gap
  (section 8, "After a stop") comes before every old history. 480 CU per page of 1,000 in every direction, and the
  receipts of its own transactions.
- **`evm.<network>.estimates`**, on `NOTIFY evm_prepare`, at the latest every 15 s: completes the prepared payments
  (section 9), at most 10 at once, each on its own, so a slow answer holds only its own place. 20 CU for the gas, and 26
  for the L1 data fee on Optimism and Base; `max` of the native coin needs up to four and five of these, at most 210 CU. One the provider did not answer, whose asset was not read, or whose funds
  changed while the provider was asked, is estimated again after 1 s, while its 30 s last. Whoever was never tried comes
  first, by age, then the one whose last attempt is the longest ago.
- **`evm.<network>.broadcast`**, on `NOTIFY evm_outgoing`, after each head, when `follow` finds that no node has a sent
  payment anymore, and at the moment the next row is due (`next_attempt_at`); at the latest every 60 s: hands the signed
  bytes to a node, 40 CU each, and nothing else. At most 20 payments are on their way at once, each on its own, and its
  requests are capped at 300 in any minute, so at most 12,000 CU. A first refusal costs 20 CU more: no node may show the
  transaction (section 9, "What a refusal needs").
- **`evm.<network>.follow`**, after each head, when `addresses` or `index` stored something of an address, after each batch
  `history` stored, after each send ([sync-service.md](sync-service.md#evm-networks), "Who wakes the follower"), and at the
  moment the next row is due (`next_look_at`); at the latest every 60 s: finds the block of a payment, its depth and its
  end, and never waits for a send. At most 50 payments at once, each on its own, each look noted before it is made and the
  longest untried first, so one without an answer waits 5 s and keeps no other back. The receipt is asked when the address
  data names the transaction and again at the confirmed depth, 20 CU each, and 20 more for each block between the head and
  the one the receipt names whose parent no job has read yet, at most 300 in an attempt (section 9, "Proof of a block").
  While the service runs that is almost none. What is more than 300 blocks below the head, as after a stop, is asked with
  the share `proof` and a cap of its own, 240 requests in any minute, so at most 6,240 CU. A payment that is in no block is looked for every minute, about 80 CU, and
  marked for `broadcast` when no node has it. Whether another transaction replaced one does not wait for that minute: the
  head that gives its used nonce the confirmed depth starts that check, about 120 CU and 20 to 40 for each step back to
  the block that used the nonce. With each head it reads the nonce of every address with a payment that is in no block
  and whose nonce is not noted as used yet, 20 CU each, ten at once and beside the payments, the longest unread first. The
  cap of these reads is 120 at once and 4 more each second, so at most 7,200 CU in any minute. Once those
  at once are used up, each of N waiting addresses is read every N/4 seconds. On
  Arbitrum, Base and BinanceSmartChain, with two stored heads a second, that is every N/2 heads. None is left out, but beyond 240 addresses the look of each minute comes first, and what it finds then is a gap of the events (below).

**Hard rule on events.** An interval above may only be the safety net beside an event
([CONTRIBUTING.md](../CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)). What the
net of these finds without an event is logged and counted
(`evm prepare event gap`, `evm outgoing event gap`, `evm payment event gap`). What waited before the service listened is
no gap: of a payment in a block that is the first head the service saw or a block below it, while that head is on the
chain. A block that replaced it at the same height came later. For a payment that is a property of the look and not of what it finds: news make the payment due and are noted
with it (`is_told`). A look without any, which the timer brought, and which stores a block, another block, an end or a
replacement, is a gap. So is one that comes between a block and the answer to the read of its nonce, which is rare and
harmless. That a node has a payment, or has it no longer, is told by no event, so the look finds it alone and that is no gap.

**The event path of the account data.** Every link pushes:

1. The provider tells a new block over the subscription (section 4), on all six networks alike. `EvmHeadSubscription`
   hands it to `head`, which stores it with its hash.
2. The stored head wakes `changes` and `addresses`, which find what the block changed for the open wallets and store it.
3. The write sends the live event of the accounts in its own transaction (section 12), and the open stream passes it on.

- **Pace.** Arbitrum has four blocks a second. Blocks that come faster than two a second share a run of `head`, which
  takes the newest; none waits longer than 0.5 s.
- **A lost connection** opens again by itself after 0.25 s, then after twice as long each time up to 2 s. A block told
  before the loss that no run has taken yet is dropped, so with the opening `head` asks for the newest one. It runs at once, and so do `changes` and `addresses` after it. The balances and token transfers of what came in
  between are there with that run, and so are the native transfers of up to 40 blocks. Those of more blocks follow with
  the load of the gap, which starts by itself (section 8, "After a stop"). A start of the service does the same.
- **What the event leads to.** Every token transfer and every transfer a transaction itself makes is in the block the
  event names, and is stored from it without the provider's index (section 8). With the balances they are there within
  a second of the event.
- **A node behind the event.** The provider has many nodes, and the asked one can lack the block another one told of. It
  is asked again within the same second, and that is logged. The same holds while the nodes do not agree on a reorg yet.
- **Who sent something.** The event carries the header of the block and no transactions. So the first run of `changes`
  after it reads the block with its transactions, 20 CU, once for the network however many addresses it keeps, and makes
  each of them that is a sender in it due at once, whether its balance changed or not and whether its wallet is open or
  not. Blocks no event told of are read with the next head, each linked to the one before by its hash: up to 40, and the
  same 40 again after a reorg. `addresses` reads the same copies (`EvmBlocks`), so no block is asked for twice. A block
  that could not be read is asked for again with each head while it is among the 40.
- **An authorization** (EIP-7702) raises the nonce of the address that signed it, whoever sent the transaction. The block
  lists it, so its signer is recovered from the signature and is due like a sender; at most 200 per block, about a
  millisecond each. Whether it was valid the block does not say: the nonce before and after the block does, beside the
  transactions of the address in it. A block with more than 200 says so and does not count as read for whoever signed
  one: the nonce of each address that is not known up to it is compared as for a block nobody read.
- **Blocks nobody read**, those below the 40 after a stop or below one the node did not have (`evm block senders not
read`), are caught up by the nonce: `nonce_height` says up to where the transactions of an address are known, and one
  that is behind is compared with the next head while its wallet is open, else when it opens.
- **An address the provider could not answer for** is read again by the event of the next head. While it keeps failing,
  a growing pause (0, 1, 3, 7, 15 s and so on, at most 5 min) lets heads pass. The pause starts nothing: it is a
  throttle that keeps an address that fails for long from using up the provider's budget. When the user opens or reloads
  the wallet, the pause is over and the address is read at once. The same holds for an address with a token whose
  contract did not answer: what was read is stored, and while the wallet is open the token is read again by the next
  head, then after the same growing pause. Is it closed, the token waits for the next request of the user, so a contract
  that is broken for good does not keep every address of the network busy. Blocks that passed meanwhile are caught up as after a stop.
- **The safety net.** The 15 s of `head` find a block no event named, and the minute of `addresses` finds a new address
  no notification named. The nonce of an address, compared when its wallet opens, at each request and every 5 min while
  it is open, finds a transaction whose block was read and did not name it. Each is logged as a defect of the event path
  (`evm head event gap`, `evm address event gap`, `evm sender event gap`, and `evm reload event gap` for a request of a
  user, below) and counted. A block is known by its height and hash, so one that replaced another of the same height counts too. Events
  come in the order of the chain, so a found block counts as lost as soon as a higher one is told, when the subscription
  ends before its event, or after 5 s; a notification after 5 s. The
  notification of a new address carries it, so that of another one neither ends its 5 s nor hides its loss. What the first run after an opening finds came before
  the subscription and is no gap. A subscription that is still silent 5 s after a found block is replaced by itself.
- **No `logs` subscription.** Every transfer is in a block, so the event of the block already is the event of the
  transfer: it leads to the same request at the same moment. A `logs` subscription would not be earlier, would have to
  change its filter with every wallet that opens, and never names a native transfer, which has no log.

**What still follows an interval**, and why:

- An address nobody asked for in the last 15 min is compared every 5 min. No app is open for it: an open stream renews
  the time every minute, and opening the wallet wakes `changes` at once by `NOTIFY`.
- The next turn of a history that is not complete, every 30 s. These are old blocks and no news; the pause leaves the
  budget to the others, and each stored part sends a live event. New tokens of the registry come only with a migration.

**The transfer index and internal transfers.** An internal transfer is native coin a contract moves inside a call. It is
in no transaction of the block and has no log; only the provider's transfer index names it (section 4). The index is
asked for an address only:

- **in the load of its old history**, once: when the address is new, for a token that joins the registry, and for the
  blocks in between after a stop or a run with more than it may hold (section 8). The load ends with one more look at
  what its balances still lack;
- **when the user asks**, while the address has a difference the blocks do not explain: at once, without the pause of an
  open difference, once per comparison, and at most once in ten seconds per address (`INDEX_SECONDS`, counted from when
  its last look opened or answered, `index_asked_at`), however many accounts hold it. A request within them is compared
  with the chain at once like any other; only its look at the index waits, and is not lost: the address is due again at
  the moment the ten seconds are over, and `addresses` is woken for that moment by the run that stored the rest. When the
  index does not answer, the history job asks it until it does;
- **while it lacks a payment the nonce counts** (section 8), with the next heads after a growing pause of 1 s to 5 min,
  for an open wallet only. While that payment is missing, this pause alone
  sets the pace, also for a native difference beside it;
- **while the native balance has a difference the blocks do not explain**: when it is found, then again with later heads,
  each address after a pause of its own (below). On Arbitrum and Optimism only when the difference is 10 min old and is to
  become an adjustment (section 8), because the index names no internal transfer there. Blocks nobody read are not looked for this way: they are loaded once
  (section 8, "After a stop"). An index that does not answer is asked again by the next look. What is open of a token alone starts no look,
  because the events already name every transfer of a token.

**The index holds up no balance.** `addresses` stores the balances, the nonce and the transfers of the blocks, and with them
the live event goes out. Only then a look opens, and the job `index` takes it. So an index that is slow or does not answer
delays neither the balance of this address nor that of another one, nor the next head. Nor can many looks use up the budget
of the balances: they have a smaller share of it ("Budget" below).

- A look reads for the block of its comparison and stores under the same conditions: the provider still names that block,
  and its checkpoint is there. Else nothing of it is stored.
- What it finds is stored in any case. How it ended (explained, open, an adjustment, a payment that is still missing, or a
  load of the history) is stored only for the newest comparison of the address, and not when the user has asked again or the
  history began again since. Then the next comparison decides. Blocks that only passed the address change nothing of this.
- An address has one look at a time, the newest. A comparison during a look opens the next one. The index is asked for the
  tokens as well when they differ.
- Comparison and look share the 50 receipts of an address. When the budget or a node stops a look, the next head goes on
  with it. A block a node lacks lets it begin again once; after that it ends as if the index had not answered.
- The open looks are in memory. An address whose look nobody ended, as after a restart, is compared again after 2 min.

The balance shows an internal transfer within a second of its block. Its history row waits for the index; until then the
difference is stored as `unexplained`, and `complete` is false. A transfer of an ordinary transaction never waits for a request:
blocks that were not read are loaded once, by themselves (section 8, "After a stop").

**Point 7 of the rule: this source has no event here.** Asking the index again is no event path. The pages of the provider
named here were read on 2026-12-31.

- **Source:** the transfer index of the provider,
  [`alchemy_getAssetTransfers`](https://www.alchemy.com/docs/data/transfers-api/transfers-endpoints/alchemy-get-asset-transfers)
  with the category `internal`. It can lag behind the head. It has internal transfers on Ethereum, Polygon, Base and
  BinanceSmartChain, not on Arbitrum and Optimism.
- **No event over the connection we hold:** the provider's
  [WebSocket subscriptions](https://www.alchemy.com/docs/reference/subscription-api) for these networks are new blocks,
  logs, pending transactions and, not on Base and BinanceSmartChain, mined transactions. None carries an internal
  transfer, and none tells that the index has caught up.
- **The provider has an event elsewhere:** its
  [Address Activity webhooks](https://www.alchemy.com/docs/reference/address-activity-webhook) report internal transfers
  by address on all six networks, also on Arbitrum and Optimism. A webhook holds up to 100,000 addresses and calls a URL
  of ours ([overview](https://www.alchemy.com/docs/reference/webhooks-overview)). That needs a public inbound endpoint of
  the sync service and the registration of customer addresses at the provider; the architecture has neither.
- **What the customer sees meanwhile:** the new balance within a second, from the block, marked as not fully explained.
  Only the history row waits. It comes with the first look after the index has it: at most one pause and one block later.
  That holds while the difference is open, so for 10 min: an index that answers but lags longer leaves an adjustment
  (section 8), the difference is 0 with it, and no later look follows by itself. The row then comes only with a later
  read of the index for the address that covers its block, and takes the place of the adjustment.
  On Arbitrum and Optimism no look can find it, and one adjustment stands for it with the first look after 10 min
  (section 8). That look is the only one there without a request of the user. It is kept because the index can also have
  had an ordinary transfer too late, at the end of the load of a gap.
- **The fastest way that remains, built here** for the four networks whose index names internal transfers: once per new head, at the earliest 2 s after the last look while the
  difference is younger than a minute, then at the earliest every 2 min, for each address on its own and whether its
  wallet is open or not. A new amount makes the difference young again. An address that is read in between for another
  reason, such as a payment, neither asks earlier nor moves the next look. The time of the last look is kept in memory,
  so a restart of the service costs at most one look more per open difference.

The rule reserves this decision to the owner before the merge. It is open; the alternative is the way over the webhooks.
It has to stand before `evm` is switched on anywhere: `GET transactions` (section 10) shows this history only while the
family is on.

**Reload.** Point 4 of the rule asks for a fresh comparison on demand: a request of the user, as follows, wakes `head`,
`changes` and `addresses` at once. The route is `GET account` (section 10): it writes the request and answers what is
stored. `head` notes the time, asks the provider for its newest block and stores both, and `addresses` takes up only the
requests from before that time (`checked_at`). So no request is answered by a head from before it, nor by a block the
provider only told of, which can be older than the request. A node that is behind the told block answers none either, nor
does one that names another block of the same height, which can be the one a reorg replaced: that is asked again after
0.1, 0.25 and 0.5 s (`evm newest block differs from the told one`). A told block is stored and told before the provider
is asked, so an answer that takes long or fails holds no block up (`evm newest block not answered`, counted in
`wallet_sync_evm_reload_head_failures_total`). `checked_at` stays then, the request stays open, and `head` asks again
with the next block, or by itself after 1, 2, 4 s and so on, at most 15 s.
That holds for every way a run of `head` can end without such a head while a request waits: the provider names a block
below the stored one or none, does not answer, or lacks the stored block or the one of confirmed depth below the first
head; no checkpoint is on its chain; the head cannot be stored; the chain id is not confirmed; or the requests cannot
be read, which counts as one waiting. The pause starts at the end of that run, and the first head that answers ends it;
a request is open for 15 minutes at most, so the asking ends with it.
The notification of a request can be lost. The next block or the 15 s of `head` then find the request waiting and answer
it as any other; because no notification told of it, `head` reports it, and when none has come 5 s later either, that
is logged once as a defect of the event path (`evm reload event gap`, `wallet_sync_evm_reload_event_gaps_total`), also
when the head is the same block as before. Notifications name no request, so one that comes within the 5 s ends the
wait whichever request it belongs to, and a second request that is lost while `head` still asks again for the first is
not told apart from it. What waited before the service listened, at a start or after the connection for the
notifications opened again, is no gap.
`GET transactions` writes none, because the app reads it beside the account and page by page. Nor does
`GET account?refresh=false`, which the app uses after a live event: every head sends one, and without that difference an
open wallet would ask for a comparison with every head, and for the index every ten seconds, by itself.

**The progress of a comparison.** Both routes answer `refreshing`, decided in the database alone: true while the request
of the account is not taken up (for at most 15 min, after which the sync service takes up no request) or `comparing` of
its address is true. The sync service notes with each request the head that answers it. The comparison ends when the address
is known up to that block, by `changes` or by a read, and nothing the request made due is left, such as a look at the
index or an address the provider does not answer for. When a read leaves blocks to the history job (section 8, "After a
stop"), or the index did not answer, the comparison lasts until that load and the look at its end are done; a load that
began by itself counts too. The first history does not: it can take long, and `complete` tells of it. A token whose
contract does not answer does not hold the comparison open either, nor does a payment the nonce counts and the index does
not have yet (section 8), once the index was asked since the request (`index_answered`): `complete` stays false, and the
reads after it bring the rest as `chain`. A new request asks again and is a comparison of its own. An address known up to
that block already is read there again, so every request leads to a read of the chain. A trigger tells the accounts of each end as `chain`, also when nothing changed.

**What counts as a request of the address.** wallet-api notes three things, each by the primary key of the account.

- **A reload** (`EvmAddressRequests.reloaded`): `GET account` of section 10, each time and before the answer is read, so
  the answer says `refreshing`. It sets `asked_at` and `last_requested_at` and sends the `NOTIFY` of a requested address.
  When that fails the route answers 500: an answer without the request would show a stored state as a compared one. Both
  times are those of the database clock at the write and never go back, so of two writers the one that began first and
  finishes last cannot move the request to before a head that was asked for in between. The sync service takes each
  request up once and at once, however soon it follows another one and however many accounts hold the address; only
  the look at the index is spaced (ten seconds, above), and `refreshing` stays true until that has ended too. The pause
  of a failed address ends, and an address is read again also at the head it was read at.
- **The portfolio** (`EvmAddressRequests.requested`): `GET /v1/wallet/portfolio`, after its answer is read, does the same
  at most once a minute per account, because the app also reads it after live events. A failed write is logged and never
  fails the answer.
- **The wallet is open** (`EvmAddressRequests.stillOpen`): `GET /v1/wallet/events`, when a stream opens and then once a
  minute for all open streams of the process, in one statement. It sets only `last_requested_at`, and sends the `NOTIFY`
  only when that was older than 15 min. It ends no pause and never has the index asked at once: a timer keeps it, and the
  app opens a new stream by itself when one ends. A failed write is logged.

So an open home stays among the addresses that `changes` reads after each head, without a call of `GET account`. This
costs no extra run: it only keeps the address in the group of the last 15 min, within the shares below. While `evm` is
off neither writes or sends anything. Pull request 4 builds it, the calls in the portfolio and the stream included;
the portfolio's model (#417) does not change.

**Budget.** `ComputeBudget` (`src/sync/evm/compute-budget.ts`), two sliding windows in memory. Every request takes its
weight from both before it is sent, so neither maximum can be exceeded:

- **Per network: 36,000 CU in any minute.** A head and the changes after it, twice a second, need up to 25,000, and
  the four blocks a second of Arbitrum with their transactions 4,800.
- **All networks together: 3,000 CU in any second**, one window the six share, counted with the weights of a second. The
  provider's plan has to allow it: 10,000 a second with payment by use, 300 without payment.
- **The events of the subscription** cost 0.04 CU a byte. The chain decides how many come, so they are counted
  (`wallet_sync_evm_compute_units_total`) but take nothing from the windows; opening the subscription does, as `head`.
- **Shares, in this order, of both windows:** broadcasts and estimates may use all of it, the following of payments up to
  97 %, the head up to 95 %, changes
  and addresses up to 85 %, the proofs of old blocks up to 80 %, the looks at the index up to 75 %, the old history up to
  50 %. So a long history never delays
  a payment, and looks leave at least 10 % to the balances, 3,600 CU in a minute. The load of a gap is
  news of known addresses, so it takes the share of the addresses: old histories cannot hold it up.
- **Sending and following leave each other room.** 3 % of a minute stay for sends, 27 of them, whatever is followed. The
  cap of 300 requests of `broadcast` leaves two thirds of the minute to everything else, whatever waits to be sent.
- **The nonces of the payments** take the share of the following, with a cap of their own below it: 120 requests at once
  and 4 more each second, at most 360 and so 7,200 CU in any minute. It refills all the time and not once a minute, so
  no payment goes without a read for the rest of a minute. That share is above the one of the balances, so the reads are
  taken from what the balances could use. One waiting payment costs 2,400 CU a minute on Arbitrum, with two stored heads
  a second, as on Base and BinanceSmartChain, and those of three addresses or more up to the cap. Of the 30,600 CU of the balances 28,200 are left then, and 23,400 at the
  cap. The head and the changes after it need up to 25,000, so with one waiting payment there is room for both; at the
  cap up to 1,600 can be missing in a minute, and then the balances of some heads are read with a later one.
- **Proofs of old blocks never hold a balance back.** Their cap of 240 requests leaves the changes and addresses 24,360 CU
  of their 30,600 in any minute. Looks at the index and histories leave them at least 1,800 CU, so they go on beside both.
- **The state per address of `dEUROFrankencoin`** takes the share of the addresses too, with a cap of its own below it:
  400 requests, 10,400 CU, in any minute, each counted when it is sent, 40 of them for closed wallets alone
  ([sync-service.md](sync-service.md), "EVM networks").
- **A full second is waited for**, at most 5 s; a full minute is not, the request fails as unavailable at once.
- **Reloads** cost at most six looks at the index a minute per address. A comparison without an open difference is a read of about 90 CU;
  one with it has the index asked as well, up to about 480 CU, so at most about 2,900 CU a minute, 8 % of the network's window.
  The comparison is taken from the share of changes and addresses and the look from that of the index, so reloads delay neither the head nor a payment.
- **Per customer and network:** one address, synced at most once per head and once more per comparison a user asked for, with 50
  receipts, one number for what came in, what it paid, what a reorg took out of its block, what the index names and what the search by the nonce finds. The look after it has at most 10 indexed requests, one number for both ranges the index is asked for
  (section 8, "The range"). An address with more goes to the old history. There 40 indexed requests and 200 receipts per turn, then the
  next customer. The limits of `prepare` and `submit` (section 10) bound estimates and broadcasts.
- **Used up, or after a 429** (then for a whole minute): the job stops asking, what is left stays due and comes first in
  the next run. Nothing is lost or marked failed; `wallet_sync_evm_budget_stops_total` counts it. The age shows in
  `syncedAt` and `complete`, and `prepare` refuses with 503 `ChainSyncStale` once the head is older than 60 s.

**Use at rest**, estimated from the size of real events and the block times, without an open wallet: about 58,000 CU a
minute, 2.5 billion a month, for all six networks. That is eleven times what an interval of 15 s would use, and about
1,320 USD a month at 0.525 USD per million. The events make up about 36,000 of it, Arbitrum (16,000) and
BinanceSmartChain (12,400) most, and the blocks read for their senders 9,400, about 470 a minute at 20 CU; a network that is switched off costs nothing. An open wallet adds the run of `changes` after each head.

## 8. Balances, history, reorgs

- **Balances are read, never added up.** An address sync reads the native balance, every registry token and the nonce at
  one block. The ledger `evm_transfer` explains them.
- **Proof of a token transfer.** A successful transaction does not prove that tokens moved: a contract may return
  without moving any. A token transfer counts only by its `Transfer` event: emitted by the registry contract, with the
  expected `from`, `to` and value, in a transaction that succeeded. An incoming transfer is such an event itself, found
  by `eth_getLogs` or as an entry of the index that names its log. A payment of ours needs the matching event in its
  receipt (`hasTransfer`, section 9).
- **No token takes a fee from a transfer today.** The exact value is right only for a token that moves what was asked.
  Checked on 2 January 2027 for all 87 tokens of the registry: a transfer simulated at the latest block of the real chain
  moved exactly the amount, in its event and in both balances. The list has no rebasing token, such as stETH or AMPL. Two
  kinds have a fee that is 0 today and that their issuer can raise. A new token is checked the same way before `send` is
  on for it, and these again when their fee changes:
  - `Ethereum:USDT` (`basisPointsRate`, `maximumFee`): the event to the recipient would carry the amount less the fee, and
    a mined payment would end as `reverted` although it paid. Before such a fee is used, `send` of it goes off or the
    proof accepts the lower value.
  - `Polygon:DGC` and `Polygon:DSC` (`feeRate`, at most 5 % a year, at least 182.5 days between two raises): a fee for
    holding, taken from the balance over time. The event of a payment keeps the exact amount, so its proof holds; the
    balance would fall without an event until the contract collects the fee, and a `max` payment could revert.
- **New transfers.** Token transfers come from the events since `synced_height`. When the native balance is not the sum
  of the ledger, the blocks since `synced_height` are read with their transactions, at most 40: each transaction from the
  address, and each one to it whose receipt says that it succeeded. When that left something out (more than 40 blocks, a
  block or receipt the provider did not have, more receipts than the run may read), the history job loads the range once ("After a
  stop"). A run with more than its bounds stores only the balances; the transactions a reorg took out of their block are
  then asked for with the next head. For what is still not explained the index is asked (section 7): for the assets
  that differ, since `explained_height`, with an overlap of 50 blocks; the primary key drops what is known already. What
  it does not explain either stays an open difference. An
  index that is slow or does not answer delays no balance, in no case: what the blocks say is stored before it is asked, and the next look asks again,
  or the history job when the user had asked. When only the budget kept it from being asked, the next head goes on with the look. The amount is the raw hex value of the answer, never its rounded decimal. A
  movement of zero is not stored: anybody can emit one in a customer's name to plant a look-alike address.
- **A payment the balance does not show.** When exactly the amount and the fee of a payment came in within the same
  comparison, or a transaction costs nothing and moves no token of the registry, the native balance is the same again.
  The block names its sender, so the address is read at once (section 7), with the blocks since `synced_height`. When
  earlier comparisons have passed the block, which happens only where nobody could read it, the nonce is ahead of the
  payments found, and the history job loads the range once, or the index is asked when the user asked.
- **A payment the index does not have yet.** The index can answer and still lack the newest blocks. So a payment counts
  as found only when it is stored: until everything the nonce grew by is known, as a transaction or an authorization,
  the history is not complete (`history_done_at` is null) and `explained_height` keeps its value.
  - **The range.** The index is asked from `nonce_height` on, the last block up to which every payment is known, however
    long ago that is. When that is more than a look may ask, it is asked from `explained_height` on alone, because the
    history job has read the blocks before. Both share the 10 requests of a look: the first one leaves one for each query
    of the second.
  - **The search.** What the index does not name either is searched by the nonce at older blocks, by halves: two
    requests a step, so 22 for 2,000 blocks, and then the transactions of the block found are read. It finds a transaction that reverted, which no index names,
    and an authorization in a block nobody read. At most 5 blocks per look; `nonce` and `nonce_height` move up to the last
    one found, so the next look goes on there. Of a block with more transactions of the address than receipts are left, as
    many as these are stored and both stay below it: the next look finds it again and reads the others. The search is part
    of the look (section 7), so it holds up no balance.
  - **The limit of the search.** It needs the state of the older blocks. Where the provider does not have it, the log says
    `evm nonce not searched`, and `nonce` and `nonce_height` stay.
  - **Again.** The index is asked again with the next head after a pause of 1, 3, 7 s and so on, at most 5 min, while the
    wallet is open; a closed one waits for its user. The log says `evm transfer index lacks a payment`.
  - **The adjustment instead.** The fee of a reverted transaction that was not found is a difference. When it becomes an
    adjustment (below) it stands for one payment the nonce counts, but only when it took native coin away and was first
    seen above `nonce_height`: a credit, or a difference from before, says nothing of the payment. What is missing beside
    it stays open, such as a payment that left the balance as it was. So several fees that became one adjustment, where
    no node has the state for the search, keep the history incomplete.
  - **One limit:** what an address sent before its first sync is not checked against its nonce, because the index names
    no old transaction that reverted.
- **What remains without a row:** a transfer that an internal one the
  other way offsets exactly within one comparison. Neither balance nor nonce changes, and only the internal calls of
  every block would show it. An internal transfer can leave an address only when it has code, which the address of a
  plain key has not. The balance is right all the time; the rows come only when the index is asked for the native coin
  for another reason, such as an open difference or a load of the history, and its range holds that block.
- **Fees.** Every transaction from the address gets a receipt; `gasUsed * effectiveGasPrice`, plus `l1Fee` and the
  operator fee on Optimism and Base, is a `fee` movement. The receipt names the parameters of the operator fee but not its
  amount, and the formula depends on the upgrade of the chain, so its contract computes it at that block. A node that does
  not hold the state of an old block anymore cannot say it. Only the error -32000 with the exact sentence of a client
  counts as that; every other error is asked again. The payment is then stored without that part and with
  `fee_known` false, never with a guess, and the missing part stays visible as a difference of the balance. A new transaction that failed is found in its block. The index
  does not list one, so in the old history and in a long gap its fee is found only for a payment of this wallet (section 9) and is an adjustment otherwise.
- **Old history.** From the provider's transfer index only; no log scan, and nothing that needs archive state. For each direction, newest
  first: once `external` and `internal`, once `erc20` limited to the registry contracts. The job goes on from
  `history_height`, so it needs no page key after a restart. When the registry changes after `history_registry_at`, only
  the new contracts are read. The end of the reading wakes `addresses`, which compares the balances and the nonce with the
  ledger at once, at the same head too; only this comparison sets `history_done_at`, in the transaction that stores what
  is still open.
- **Adjustment.** What the ledger does not explain, for example an internal transfer on Arbitrum or Optimism or a
  withdrawal of staked ETH, becomes one movement of kind `adjustment` without a transaction, as the opening entry of the
  fiat balances does. It is written only when the history is complete and the look at the index after the same comparison does not explain
  a difference that has been the same for 10 minutes, because the index can lag behind the head; its height and time are
  those at which the difference was first seen. Until then the difference stays marked as open. A transfer found later
  replaces it: its amount is taken off the adjustment. Nothing looks for that transfer by itself once the adjustment is
  written, also on the networks whose index names internal transfers: it is found when the index is read for the address
  again over its block, for another difference within the overlap of a look (`OVERLAP_BLOCKS`) or in a load of the
  history. So an index that lags more than 10 minutes behind leaves the adjustment in the history until then.
- **`complete`** is true when `history_done_at` is set, `incomplete_reads` is 0, no balance has an `unexplained`
  difference and none was read above `synced_height`: a reorg takes that height back at once, and until the address is
  read again its balances are those of blocks that are gone. The write that reads the last of them again sends `chain`,
  also when every amount is the same.
- **After a stop.** The first stored head starts the comparison, and the balances are stored at once, however long the
  gap. Token events cover up to 2,000 blocks, in up to four requests of 500; five minutes, the pause of an address nobody
  asks for, are about 1,200 blocks on Arbitrum. After a longer gap only those of the last 500 blocks are read at once.
  - **The load of the gap.** The history job loads what was not read, from `history_from` on, once, before every old
    history and with the larger share of the budget (section 7), and each stored part sends the live event. It begins 50
    blocks below `explained_height` or `nonce_height`, whichever is lower. It starts by itself: after more than 2,000 blocks always, and
    after 41 to 2,000 when they changed the native balance by something the events do not explain. So long the history is
    not complete. An address with more in a run than its bounds allow is handed over the same way.
  - **Why the index and not the blocks.** One block costs 20 CU, so 41 cost 820 and 2,000 cost 40,000; the index answers
    for any range at once, 480 CU and at most 240 more for the look at the end.
  - **It ends.** What the index does not name either, such as an internal transfer on Arbitrum, stays as the open
    difference. Only a difference that is new starts a load, so the next long gap does not repeat it.
- **Reorg.** `head` compares its checkpoints with the chain of each new block by the parent hashes from that block down,
  50 blocks in a run. What a node says of a height does not count there: one that is behind still names the block a reorg
  took, and a checkpoint kept by its word would stay beside a head that is not above it. Where the asked nodes do not
  lead down to the last checkpoint, the block is not stored, and the next run asks again. Over a longer way, as after a
  stop, the heights decide first, so the head is stored at once, but never for good: the runs after it compare each
  checkpoint the hashes did not reach yet, however long the gap was, up to 1,000 blocks below the head by the parents and
  further below by the links of 250 blocks (section 9, "Far below the head"). They begin with the lowest one, a few
  requests in each run, and `unlinked_height` notes where they stand, so a restart goes on there. What is then not on the
  chain is removed in the same way, with the payments in it opened again. Until every one is compared none is pruned, neither
  these nor one below them: a run prunes after it has compared.
  The reorg ends at the last checkpoint that still holds: in one
  transaction, `head` removes the checkpoints and the transfers above it, takes their transactions out of
  their block, forgets the nonce the chain counted there, marks the payments it had decided, which are open again from then on with all their versions (section 9, "A reorg of many payments"), and
  marks the addresses due. Whoever writes several addresses in one transaction locks them in the order of their names. When no checkpoint holds, the job
  fails and changes nothing. The next sync of an address asks for each stored transaction without a block that it paid or
  that moved something of it, whoever paid: it is in one again, still waiting, or unknown to the chain and then removed.
  A run asks for as many as its receipts allow; while there are more, or when it had no room for any, the next head goes on with them.
  Every write of account data holds the newest checkpoint
  (`FOR SHARE`), so none can store what a reorg just took back. The state per address of `dEUROFrankencoin` above the
  valid block gets the height 0 in the same transaction, so it is read again. A trigger holds that checkpoint for its writes
  as well, also for those of a wallet-sync of before.
- **A reorg during a run.** What a run reads is of one chain. Balances and nonce are read at the hash of the head; the
  events of the head's block, the time of a block and a receipt have to name the hash of the block they are taken for.
  When one names another block, or a read is refused and the head's height holds another block, the head has moved: the
  run ends, stores nothing more and notes no failure of an address, and the next head reads what is still due.
  - **The newest 40 blocks** are known by the parent hashes from the head down, as far as the run has read them. An answer
    that names one of them has to agree with that, not only with a second answer of the same node. Where the row of
    parents stops before it, because a node does not have a block or answers from another chain, the answer is refused:
    the address is read again with the next head. The same holds for an older block as long as it is not at the confirmed
    depth, where that is more than 40.
  - **The index** names no hash and can lag behind a reorg. An entry of the newest 40 blocks counts only when its
    transaction is in the block that is there now and its receipt there says the same: a token transfer needs its event
    at the same place of the block, every other one a transaction that succeeded, or the fee of one the address sent. It
    takes the time of that block. These receipts are of the number of the look or the turn (section 7); with more of them the history job
    reads the page again until the blocks are older. An older entry is compared by its height, and the checkpoint above
    guards it. Whether an internal transfer of a transaction that succeeded is still the same one only the index says.
  - **The history** is compared with the newest head of each turn, never with the one its run began at: a gap can go up
    to a newer one. A scan above the head, as right after a reorg, waits for a later run.
  - **A block a node does not have** when the index led to it, or that the row of parents does not lead to, lets the look begin again after a moment, once. After that
    the look ends without the answer of the index, which the next look asks again, or the history job when the user had
    asked. The balances are stored before the look in either case.
- **Confirmed** is the depth of section 2. Balances and history show a transaction from its first block on, with its
  `confirmations`.

## 9. Sending

States as in [payment-lifecycle.md](payment-lifecycle.md), with one more at the start: `estimating`, `prepared` or
`refused`, `queued`, `broadcast`, `confirmed`, and `rejected`, `reverted`, `replaced`, `expired` as ends.

1. **Prepare.** wallet-api checks the amount against the balance without what open payments take (below). Under an
   advisory lock per network and address, it refuses while a payment of the account is
   `queued` (`PaymentUnresolved`), ends the account's earlier unsubmitted one, takes the nonce and stores the action as
   `estimating`. The answer is 202. Gas depends on the recipient (a contract may need more than 21,000, a blocked one
   makes a token revert), so only the provider can tell it, and a request never waits for the provider: accept and
   return, as `POST /v1/wallet/spark/send` does.
2. **Estimate.** The sync service estimates gas and L1 data fee and completes the row with the pure functions of
   `src/evm/`, which wallet-api uses as well. A revert, or a fee the native coin does not cover, ends it as `refused`
   with the reason; a call the chain refuses for its funds counts as one that would revert. What is signed is always a
   call the chain was asked about. `max` of the native coin needs the fee before its amount is known. The first question
   is about what the fee of a plain transfer leaves, never about the whole balance, which nobody can send and a receiver
   may refuse. Where the answer is more gas, the chain is
   asked again about the final amount, with the larger gas limit and L1 fee of all answers. When amount and fee do not
   settle within four questions, or the final call is refused, the payment is `refused` with `WouldRevert`. An estimate that does not
   come within 30 s is not made anymore: the payment answers 503 `ChainSyncStale` until it expires.
3. **Sign.** The device checks the fields and signs (section 10).
4. **Submit.** wallet-api decodes the signed transaction and compares every field with the prepared one: type, chain id,
   nonce, gas limit, fees, `to`, value, data, empty access list. It recovers the signer (low `s` only), which must
   be the account's address, checks the confirmation, and queues the row in the same transaction. Under the same lock it
   checks the funds once more ("The funds at a submit").
5. **Broadcast.** The sync service sends the row and follows its hash.

### States and transitions

A payment is one nonce with up to 25 signed versions: the payment itself, speed-ups and cancellations. `src/evm/evm-payment-states.ts`
decides every transition after the submit, for the broadcaster, the follower, both stores, the roll-back of a reorg and
the answers, also while that roll-back is not written yet (`VERSIONS_NOW`); statements that have to decide in the database take their states from it.

**The states of a payment**, of all its versions together and of whatever else happens to its nonce. The two tables are
one: a number is the same state in both. The first says what the customer is told, the second what the store holds and
what can come next. The two tables after them are the transitions of one version.

`speedUp` and `cancel` are those of section 10. "Not sent" is what every route answers for a version that was not sent:
refused by the network, expired, released, not submitted, with a used nonce, or not accepted for its content or its
confirmation. A repeated submit of a version that was sent answers its state. "Pay again" is what the sentence of that
answer says of it (section 10).

| #   | The payment                                                               | `speedUp`                 | `cancel`                 | Not sent: answer and `reason`                                                                                   | Pay again                                      |
| --- | ------------------------------------------------------------------------- | ------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| 1   | not submitted                                                             | `PaymentNotBroadcast`     | `PaymentNotBroadcast`    | its own code: nothing was sent                                                                                  | yes, once it has ended                         |
| 2   | its only version was refused by the network                               | `SpeedUpNotPossible`      | `PaymentNotCancellable`  | 422 `BroadcastRejected`, `evmBroadcastRejected`: nothing left the wallet                                        | yes                                            |
| 3   | its newest version waits for a node                                       | `PaymentNotBroadcast`     | `PaymentNotBroadcast`    | its own code, `evmPaymentInProgress`; for a refusal 422 `BroadcastRejected`, `evmReplacementRejected`           | no                                             |
| 4   | on its way                                                                | possible                  | possible                 | as 3                                                                                                            | no                                             |
| 5   | on its way, the newest version is a cancellation                          | `CancelPending`           | possible                 | as 3                                                                                                            | no                                             |
| 6   | on its way with 25 versions, or with a gap between them                   | `SpeedUpNotPossible`      | `PaymentNotCancellable`  | as 3                                                                                                            | no                                             |
| 7   | being checked: its nonce is used, and by what is not proven               | `PaymentBeingChecked`     | `PaymentBeingChecked`    | 409 `PaymentBeingChecked`                                                                                       | no: it can be the one that used the nonce      |
| 8   | the payment or a speed-up is in a block below the confirmed depth         | `PaymentInBlock`          | `PaymentInBlock`         | 409 `PaymentInBlock`                                                                                            | no                                             |
| 9   | its cancellation is in a block below the confirmed depth                  | `CancellationInBlock`     | `CancellationInBlock`    | 409 `CancellationInBlock`                                                                                       | not before that is final                       |
| 10  | a shallow reorg took the block of 8 or 9                                  | as 3 to 6                 | as 3 to 6                | as 3                                                                                                            | no                                             |
| 11  | the payment or a speed-up is `confirmed`                                  | `PaymentAlreadyConfirmed` | `PaymentConfirmed`       | 409 `PaymentAlreadyConfirmed`, for a cancellation `PaymentConfirmed`                                            | no: it arrived                                 |
| 12  | the payment or a speed-up is `reverted`                                   | `PaymentReverted`         | `PaymentReverted`        | 409 `PaymentReverted`                                                                                           | after a look at the balance                    |
| 13  | its cancellation is `confirmed` or `reverted`                             | `PaymentCancelled`        | `PaymentCancelled`       | 409 `PaymentCancelled`, `evmPaymentCancelled`                                                                   | not named: the sentence says it did not arrive |
| 14  | its nonce was used by none of its versions, proven at the confirmed depth | `SpeedUpNotPossible`      | `PaymentNotCancellable`  | its own code, for a valid submit 409 `NonceTaken`, each with `evmPaymentOvertaken`                              | after a look at the balance                    |
| 15  | a deep reorg took the block that decided 11, 12, 13 or 14                 | as 3 to 6                 | as 3 to 6                | as 3                                                                                                            | no                                             |
| 16  | not sent, but its very transaction was, under another `prepareId`         | as 1, 2, or its versions  | as 1, 2, or its versions | by the other payment: its own code with `evmPaymentInProgress` or `evmPaymentOvertaken`, or the code of 8 to 13 | as the other payment says                      |

| #   | Versions                                                                                          | `ended_height`                        | Nonce                                         | Reserved of the balance                                                       | Event                                     | Next                                                                                                                                                             |
| --- | ------------------------------------------------------------------------------------------------- | ------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | none, only the prepared payment                                                                   | none                                  | chosen, not held: another payment can take it | nothing                                                                       | `chain` for the estimate and an early end | 3, or its end                                                                                                                                                    |
| 2   | `rejected`                                                                                        | none                                  | free again                                    | nothing                                                                       | `chain`                                   | none                                                                                                                                                             |
| 3   | the newest `queued`, the others `broadcast`                                                       | none                                  | held; no other payment of the account starts  | the version that takes most                                                   | `chain`; the broadcaster is told          | 2 to 9, 14                                                                                                                                                       |
| 4   | all `broadcast`                                                                                   | none                                  | held                                          | the version that takes most                                                   | `chain`                                   | 3, 7, 8, 14                                                                                                                                                      |
| 5   | all `broadcast`                                                                                   | none                                  | held                                          | the version that takes most                                                   | `chain`                                   | 3, 7, 8, 9, 14                                                                                                                                                   |
| 6   | as 3 or 4                                                                                         | none                                  | held                                          | the version that takes most                                                   | as 3 or 4                                 | 7, 8, 9, 14                                                                                                                                                      |
| 7   | as before, with the block of the used nonce in `nonce_height`                                     | none                                  | used: the next payment takes a higher one     | as before, all of it                                                          | `chain` when it begins and when it ends   | 8 or 9 when the proven transaction is ours, 14 when it is another one or the nonce passed without one, 3 to 6 when a reorg takes the nonce back; no time ends it |
| 8   | the winner `broadcast` with its `height`, the others as before                                    | none                                  | used                                          | the winner until the address is read at its block, the others until the end   | `chain`                                   | 10, 11, 12                                                                                                                                                       |
| 9   | as 8, the winner is the cancellation                                                              | none                                  | used                                          | as 8                                                                          | `chain`                                   | 10, 13                                                                                                                                                           |
| 10  | as before the block, without `height` (at first only by `evm_payment_roll_back`), and due at once | none                                  | held again                                    | the version that takes most; the balances count as unread until the next read | `chain`                                   | 3 to 9                                                                                                                                                           |
| 11  | the winner `confirmed`, the others `replaced`                                                     | the winner's block                    | used for good                                 | the winner until the address is read at its block                             | `chain`                                   | 15                                                                                                                                                               |
| 12  | the winner `reverted`, the others `replaced`                                                      | the winner's block                    | used for good                                 | as 11                                                                         | `chain`                                   | 15                                                                                                                                                               |
| 13  | the cancellation `confirmed` or `reverted`, the others `replaced`                                 | the winner's block                    | used for good                                 | as 11; for a token its amount too, although a cancellation moves none         | `chain`                                   | 15                                                                                                                                                               |
| 14  | all `replaced`                                                                                    | the block in which the nonce was used | used for good                                 | nothing                                                                       | `chain`                                   | 15                                                                                                                                                               |
| 15  | each `broadcast`, or `queued` when it never was sent (at first as in 10); due at once             | none                                  | held again                                    | as 10                                                                         | `chain`                                   | 3 to 9                                                                                                                                                           |
| 16  | `rejected`, or none; the other payment has its own row with the same signing hash, not `rejected` | of the other payment                  | of the other payment                          | of the other payment                                                          | of the other payment                      | as the other payment                                                                                                                                             |

Row 7 is the state of every uncertain outcome. The chain counts the nonce as used, and that says neither whether this
payment did it nor whether it arrived. So the customer is told that it is being checked and not to send it again, the
amount and the fee stay reserved, and the payment is looked for like any other. It begins when a read of the address
counts the nonce as used and the history names no version of the payment. Only four things end it: a version of ours in
a proven block, another transaction that is proven to have used the nonce at the confirmed depth, the proof that the nonce
passed there without any of ours ("What ends a payment"), and a reorg after which the nonce is unused. While none of them is known it goes on, for as long as that takes: after an hour as after a week a
payment that is uncertain is not replaced. From the confirmed depth on the search is repeated every 5 s while the
provider does not answer, and every minute while the proof is not finished or its block decides nothing. Each
goes on where the one before ended, and each failure is logged (`evm payment not looked for`). "Proof of a block" says
what can keep a payment here and how each of it ends.

Row 16: after a refusal the nonce is free, so a second prepare can have the same content and with it the same signing
hash, and is signed to the same bytes. Once those are queued, the first payment may not say anymore that nothing left the
wallet. So each answer of a version that was not sent first looks for another payment of the same network, address and
nonce with its signing hash that was submitted and not refused (`decisiveOf`). It is the signing hash and not the hash
of the bytes, so another signature of the same transaction counts, and so does one of another account with the address. The
first payment reads as `replaced`, no longer as `rejected` or `expired`. `speedUp` and `cancel` still follow its own
versions: those of 1 for one that was not submitted, those of 2 for one that was refused.

An answer can therefore change by the payment of another account with the same address, and so can `unresolved`, when a
version of that account gets into a block. So each change of a submitted payment sends `chain` to every account with the
address, in the transaction of the change. This is the event of every row from 2 on; an estimate and an early end concern
the account alone.

Only 1 and 2 say that nothing was sent or left the wallet, because only there no version can be with a node. A
cancellation that reverts still used the nonce, so the payment is cancelled. An id nobody knows (404 `PrepareNotFound`,
`evmPrepareNotFound`) says nothing of a payment either: a replacement is deleted a day after its end.

One function decides the first table from the states of all versions (`outcomeOf`, with `unsentAnswer` and `possibleOf`).

What each rule that guards the money comes from:

| Rule                                                                                         | Rows                             |
| -------------------------------------------------------------------------------------------- | -------------------------------- |
| A version whose cancellation was queued is not sent, also not after a wait ("The last look") | 3, 5                             |
| Only a proof in a proven block ends a payment ("What ends a payment")                        | 7 to 9, 11 to 14                 |
| An uncertain outcome stays live and reserved without a time limit (row 7)                    | 7                                |
| Only a definite answer to the very request is a refusal ("What a refusal needs")             | 2, 3                             |
| A version that was not sent never says that nothing was sent while another one counts        | 3 to 15, "Not sent"              |
| The winner, its depth and its result are told apart                                          | 8, 9, 11 to 13                   |
| A balance counts only with its evidence ("What can be spent")                                | 8 to 13, 15, "Reserved"          |
| The used nonce starts the check, not the timer ("Replaced")                                  | 7, 14                            |
| A request waits at most 100 ms for its locks together ("Locks")                              | every one a request enters: 1, 3 |
| Only the first start, while it is the only one, can be refused ("The starts of one version") | 2, 3                             |
| A replacement goes out after what it replaces has arrived ("The starts of one version")      | 3, 5                             |
| A signed call is one the chain was asked about, and is paid for at the submit too            | 1                                |
| The same transaction under another `prepareId` is looked for first                           | 2, 16                            |

The tests name the rows by their numbers. `test/evm/evm-payment-states.spec.ts` has the first table and each transition
below that changes a state or a block, `test/evm/evm-payments-unsent.spec.ts` the answers and their sentences on every
route, and `test/evm/evm-payment-locks.spec.ts` the locks. `test/sync/evm/evm-broadcast.spec.ts` has the starts of one
version, each order of their answers held and released by the test, every refusal and what is none, and a node that
answers nothing while another payment is followed. `test/sync/evm/evm-payment-proof.spec.ts` has the evidence of the
table "What ends a payment" and everything that is none, and `test/sync/evm/evm-hops.spec.ts` the proofs far below the
head with the figures of their table. `test/sync/evm/evm-payments.db-spec.ts` has what needs a
database and a node: what each row reserves, the events, row 7, the reorgs of 10 and 15, the table before the submit, and
the transitions that change nothing (no definite answer, seen waiting, dropped). The first and the last of these three
have the version a node shows after each answer to its send was lost.

**Before the submit** (`evm_prepared_payment`). Nothing was sent, so no other version is touched.

| From                     | Event                                                                                   | To           | Effect                                                                             |
| ------------------------ | --------------------------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------- |
| none                     | prepared                                                                                | `estimating` | the account's earlier unsubmitted one expires; the sync service is told            |
| `estimating`             | estimate ready                                                                          | `prepared`   | event `chain`; the device can sign                                                 |
| `estimating`             | estimate refused                                                                        | `refused`    | event `chain`; the reason stands in `refusal`                                      |
| `estimating`, `prepared` | its 10 minutes are over                                                                 | `expired`    | no event: the client knows `expiresAt`                                             |
| `estimating`, `prepared` | released, followed by another prepare, or asked for its outcome without a submit before | `expired`    | event `chain`                                                                      |
| `prepared`               | confirmed by passkey or password                                                        | `prepared`   | the confirmation is checked, and used up with the submit in one transaction        |
| `prepared`               | submitted                                                                               | `queued`     | event `chain`; the broadcaster is told; refused when the nonce or version is taken |
| `prepared`               | submitted, but the funds do not cover amount and fee ceiling anymore                    | `prepared`   | 422 `InsufficientFunds` or `InsufficientFundsForFee`; nothing is queued            |
| `prepared`               | submitted while a balance it needs is unread                                            | `prepared`   | 409 `AccountSyncPending`; the same bytes can be submitted again                    |

**The funds at a submit.** The balance can fall after the estimate without a new nonce: somebody with an allowance moves
a token. So `submit` compares what the payment spends and its fee ceiling with the funds again, under the lock of the
address and in the transaction that queues the row. What the other open payments take is left out of the funds, but not
what the versions of the same nonce take, because only one of them can be mined. Between two looks at the address the
chain can still change, which only the chain itself can decide: then the payment reverts.

**After the submit** (`evm_outgoing_transaction`), for one version and its siblings, the other versions of the nonce. A
`rejected` version is out of the payment and changes no more. Each change of a state or a block sends `chain` to every
account with the address. The last column is the evidence without which the transition does not happen; "proven" always
means by the one function of "Proof of a block", on the chain of the head that is locked with the write. A transition
that neither ends a version nor releases what it reserves needs none of that.

A block decides only under the lock on the head, which a reorg waits for. That lock keeps the blocks up to this head, and
the address data can be ahead of it. So a block above the head that is held is not taken over: a reorg could take it back
before the payment is written, and nothing would take back the payment then. The next head covers it. A look that began
before a reorg does not move the next look of a payment the reorg opened again.

**A reorg of many payments.** The head of a reorg waits for no payment. Right before it is stored, a transaction of its own inserts one row per payment into
`evm_payment_roll_back`, with the last valid block (`markRollBack`): for each that has a block, an end or a note above it,
and for each live one of an address whose nonce was counted there. So the events wait neither for the versions nor for the
addresses, of which all that were read above the fork go back with the head. The transaction of the head does the same
once more, for what the old head stored in between. The versions of a payment, up to 25, are written after that commit,
in parts of 20 payments with a transaction each (`takeBackPart`), by `follow` and at the latest by whoever writes the
payment next. In between the rows still name the block that is gone, and nobody goes by them:

| Who                                                  | While the payment waits for its roll-back                                                                        |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| every route, `unresolved`, the next nonce, the funds | read the versions as the roll-back will leave them: state 10 or 15, so 3 to 6, with nonce and amount held        |
| the live event                                       | `chain` right before the head is stored, when the block, the end or the check of the payment is gone             |
| `submit` of a replacement                            | goes by the same state; its version is queued, and the roll-back leaves it as it is                              |
| the sender                                           | sends no version of it; the one it has taken takes the payment back and is due again                             |
| `follow`                                             | takes back up to 200 payments first, then goes on with the others, and begins again at once while there are more |
| a block, an end, a replacement, the answer to a send | takes the payment back in the same transaction, then decides; so nothing it stores is taken back by a later part |

`VERSIONS_NOW` in `evm-payment-states.ts` says for a statement what `afterEvent` says for a roll-back, and nothing else
reads those columns for a state. The row goes in the transaction that writes the versions, so a stop at any moment leaves
what is still to be done, and the next service goes on with it. A second reorg in between keeps the lower of the two
blocks. The roll-back only opens payments, so nothing ends and nothing is released by a part. The locks are taken in one
order: the head, the row of `evm_payment_roll_back`, the versions by their ids. A start of a send and the end by
another transaction, which hold the lock of the address, do not wait for a reorg that takes the head and try again
instead; the latter waits at most for one part.

| From                                 | Event                                                                      | To                                                       | Siblings                                                                       | Evidence it needs                                                                                                                                                                                                            |
| ------------------------------------ | -------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queued`                             | a node accepted or knew it                                                 | `broadcast`                                              | unchanged                                                                      | none: nothing ends                                                                                                                                                                                                           |
| `queued`, its only start             | refused, but not for a used nonce                                          | `rejected`, nothing reserved                             | unchanged: the payment goes on with them                                       | the definite answer to exactly this start ("What a refusal needs"), no other start, and no node that shows the transaction                                                                                                   |
| `queued`, its only start             | refused for a used nonce                                                   | `broadcast`                                              | unchanged                                                                      | none: nothing ends                                                                                                                                                                                                           |
| `queued`, a start before or after it | refused                                                                    | `broadcast`                                              | unchanged                                                                      | none: nothing ends                                                                                                                                                                                                           |
| `queued`                             | a sibling is still on its way to a node                                    | `queued`, due when that is over                          | unchanged                                                                      | none: nothing ends                                                                                                                                                                                                           |
| `queued`                             | no definite answer                                                         | `queued`, and looked for at once                         | unchanged                                                                      | none: nothing ends                                                                                                                                                                                                           |
| `queued`                             | no definite answer, but a node shows it waiting                            | `broadcast`                                              | unchanged                                                                      | none: nothing ends                                                                                                                                                                                                           |
| `broadcast`                          | seen waiting at a node                                                     | `broadcast`                                              | unchanged                                                                      | none: nothing ends                                                                                                                                                                                                           |
| `broadcast`, the newest version      | dropped: no node has it, the nonce is unused                               | `broadcast`, sent again                                  | unchanged                                                                      | none: nothing ends                                                                                                                                                                                                           |
| `broadcast`, an older version        | dropped                                                                    | `broadcast`, never sent again                            | unchanged: only the newest one is sent                                         | none: nothing ends                                                                                                                                                                                                           |
| `queued`, `broadcast`                | the history names it, or the chain counts its nonce as used                | unchanged, looked for at once and at the confirmed depth | unchanged                                                                      | none: both only say where to look                                                                                                                                                                                            |
| `queued`, `broadcast`, `replaced`    | mined at a block                                                           | `broadcast` in that block                                | unchanged; none is sent while one is in a block                                | this very transaction, by its receipt or by the block that holds it, in a proven block                                                                                                                                       |
| `broadcast` in a block               | its block has the confirmed depth                                          | `confirmed`                                              | all `replaced`, by the same block                                              | its receipt of now with success and, for a token, the transfer, in a proven block of that depth                                                                                                                              |
| `broadcast` in a block               | the same, but it reverted or moved no token                                | `reverted`                                               | all `replaced`, by the same block                                              | the same receipt with the failure, or without the transfer                                                                                                                                                                   |
| `queued`, `broadcast`                | another transaction used the nonce at the confirmed depth                  | `replaced`, by that block, nothing reserved              | the same                                                                       | that transaction itself: its hash, which is none of ours, at this nonce in a proven block of that depth                                                                                                                      |
| `queued`, `broadcast`                | the nonce passed at the confirmed depth without a transaction that used it | `replaced`, by that block, nothing reserved              | the same                                                                       | the nonce at two proven blocks, one right above the other: that of the payment or lower after the lower one, higher after the upper one, which has the confirmed depth, was read in full and holds no version of the payment |
| `queued`, `broadcast`                | the nonce is used, and by what is not proven                               | unchanged, all of it reserved: state 7                   | unchanged                                                                      | nothing can end it without one of the rows above                                                                                                                                                                             |
| `queued`                             | found beside a version that has ended in a block                           | `replaced`, by that block                                | unchanged                                                                      | the stored end of that version, which had its own proof, read with all versions locked                                                                                                                                       |
| `broadcast` in a block               | shallow reorg: that block is gone                                          | `broadcast` in no block                                  | unchanged, and due at once                                                     | the other chain the head job has proven; it only opens again                                                                                                                                                                 |
| `confirmed`, `reverted`              | deep reorg: that block is gone                                             | `broadcast` in no block                                  | each `replaced` one as before: `broadcast`, or `queued` when it never was sent | the same                                                                                                                                                                                                                     |
| `replaced` by none of its versions   | deep reorg: that block is gone                                             | `broadcast`, or `queued` when it never was sent          | the same                                                                       | the same                                                                                                                                                                                                                     |
| any                                  | a reorg above the block that decided it                                    | unchanged                                                | unchanged                                                                      | none: nothing changes                                                                                                                                                                                                        |

**Shown by a node.** The answer to a send can be lost each time although the bytes arrived. So the look for a `queued`
version after such an attempt also counts when it finds the transaction waiting, but only the very one: its hash, sender,
nonce, target and value are those of the version, and the stored bytes have that hash. Anything else is no answer.
The version is `broadcast` then, the payment in state 4 or 5 instead of 3: `chain` tells every account with the address,
the app shows the payment as on its way, and `speedUp` and `cancel` are possible. A start that is still open keeps its
time, so a replacement goes out after it as always.

**The starts of one version.** A start is the moment the bytes are about to go out. It is noted under the lock of the
address, in the transaction that looks at all versions for the last time (`startSend`): `sends` goes up by one, which is
the number of the start, and `sending_until` is set 20 s ahead. That is the longest a start may take to begin (5 s, or
the bytes are kept back), the longest its request may take (10 s), and 5 s for bytes that still travel then. An answer
is stored for the start it belongs to, and what it means is decided in the transaction that stores it (`sendEvent`):

| Start                         | Answer                                         | Meaning                                 | `sends`   | `sending_until`                                        |
| ----------------------------- | ---------------------------------------------- | --------------------------------------- | --------- | ------------------------------------------------------ |
| the only one                  | accepted, known                                | `broadcast`                             | stays     | cleared                                                |
| the only one                  | refused, but not for a used nonce              | `rejected`                              | stays     | cleared                                                |
| the only one                  | refused, but a node shows it                   | `broadcast`                             | stays     | cleared                                                |
| the only one                  | refused, and no node says whether it has it    | none: `queued`                          | stays     | stays until it has passed                              |
| the only one                  | refused for a used nonce                       | `broadcast`, followed                   | stays     | cleared                                                |
| the latest of several         | accepted, known or refused                     | `broadcast`, followed                   | stays     | cleared, unless the one before can still be on its way |
| one that a later one followed | accepted, known or refused                     | `broadcast`, followed: never `rejected` | stays     | stays: it is that of the later one                     |
| any                           | none, or none that is definite                 | `queued`, or `broadcast` as before      | stays     | stays until it has passed                              |
| the latest                    | the bytes were kept back                       | no start                                | one less  | cleared, as for an answer                              |
| not allowed                   | none: no budget, or another version came first | no start and no attempt                 | unchanged | unchanged                                              |

So a start and the submit of a replacement have one order, that of the lock:

| First                     | Then                      | What happens                                                                                                    |
| ------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------- |
| the replacement is queued | the version before starts | It does not: its last look sees the replacement, and its bytes stay here.                                       |
| the version before starts | the replacement is queued | The replacement waits (`wait`) until that start is answered, and is due at once then, or until `sending_until`. |

The first time and each later time go the same way. A row somebody writes at the moment is left out when the next due one
is taken, so one that is just being rejected is never taken again. What remains is a request that reaches a node more than
20 s after its start. The node then has both versions and keeps the one with the higher fee, which is the replacement.

**What a refusal needs.** A refusal ends a payment only when the answer leaves no doubt. All of this has to hold; else
there was no answer, the payment stays live and the start counts as one a node can have:

1. The answer is to exactly this request. Every send has a JSON-RPC id of its own, and the answer is one object that
   carries that id. Another id, none, a list or several objects are no answer.
2. It is well formed and has one outcome: `jsonrpc` `2.0`, and either a `result` or an `error` with a whole number and a
   text, never both and never neither. A refusal comes with HTTP 200 only; every other status, a broken connection and a
   timeout are none.
3. Its error is on the closed list of `src/sync/evm/evm-send-refusals.ts`: the codes -32000, -32003 and -32010, with a
   text that begins with one of its sentences. Each entry has its reason there. An unknown code or text is no answer, and
   "already known" says that the node has the transaction.
4. Nothing contradicts it. Before a refusal counts, the transaction is asked for by its hash: a node that shows it has it.
   Without an answer to that there is none to the start either.
5. It answers the very first start, while that is the only one. A used nonce never rejects: this very transaction can have
   used it.

| Refusal             | For example                                                 | Why it is definite                                             |
| ------------------- | ----------------------------------------------------------- | -------------------------------------------------------------- |
| `nonceTooLow`       | `nonce too low`                                             | never an end: it only starts the search for who used the nonce |
| `underpriced`       | `replacement transaction underpriced`                       | checked before the pool took it                                |
| `insufficientFunds` | `insufficient funds for gas * price + value`                | checked before the pool took it                                |
| `invalid`           | `invalid sender`, `intrinsic gas too low`, `oversized data` | the signed bytes break a rule of the chain and never change    |

**What ends a payment.** One function checks the evidence of every write that gives a payment a block, ends it or releases
what it reserves (`lockProof` in `evm-payment-store.ts`): a transaction in a proven block, or the proven block in which the
nonce passed without one. Only `EvmPaymentProof` (`src/sync/evm/evm-payment-proof.ts`) makes either, for the very head that
is locked with the write. What is neither cannot be handed to it:

| What is known                                                | What it says                                         |
| ------------------------------------------------------------ | ---------------------------------------------------- |
| a row of the history or of the index names the transaction   | where to look: it is asked for its receipt at once   |
| the chain counts the nonce as used                           | that the payment is being checked (state 7)          |
| no version has a receipt                                     | nothing: a node can lack it                          |
| a height, also one below the head                            | nothing: the block there can be another one          |
| a receipt whose block is not proven                          | nothing, also not that there is no receipt           |
| a transaction proven below a head that is not stored anymore | nothing: it is asked for again below the head of now |

Who used a nonce is looked for like this, from one head. The nonce of the address at the proven block of the confirmed
depth has to be above that of the payment. Each version is asked for its receipt. Without one the block is searched
after which the nonce was used first, by the nonce at the hash of proven blocks, and read in full: the transaction of the
address with this nonce is the winner or, when the address sent none, the one that carries its authorization of this
nonce (EIP-7702), which uses a nonce too. Of the authorizations those of this nonce have their signers recovered, 1,000 a
page and four pages an attempt; the next attempt goes on with the next page. When its hash is that of a version, this
version is mined, whether its receipt is there or not. When it is another one, it replaces them. A version a node names a
block for without a receipt is looked for in that block in the same way, and gets it only when the block holds it.

**A whole block.** What a block does not hold counts only when nothing of it is missing. A list of its transactions is
taken as whole when all of this holds; otherwise it is no answer, and is asked for again:

- the block has the hash that is proven on the chain of the locked head;
- each transaction names that hash, that height and its own place in the block, with no place twice and none left out;
- their number is the one the provider states for the block of this hash (`eth_getBlockTransactionCountByHash`), a
  request of its own that can reach another node. So a list that lacks its end is found too, and an empty one as well.

**The nonce passed without a transaction.** When the block names none, the payment is replaced all the same once all of
this is proven:

1. The block is on the chain of the locked head, by the one function of "Proof of a block", and has the confirmed depth.
2. The nonce of the address is that of the payment or a lower one after the block right below it, and higher after this
   one. Both are read at the hashes of these blocks.
3. The block was read whole, to the last page, and holds no transaction with the hash of any version of the payment.

A block takes a transaction only while the nonce of its sender is the one the transaction has, and then raises it; no
block lowers it. So a version in a block below would have left a higher nonce there, in this block no version stands, and
above it the nonce is gone. No version can ever be on this chain, whatever raised the nonce. It may have been lower before
the block: then it rose by more than one in it, as when the payment waited behind an earlier nonce, and the same holds.
What raises it is mostly a transaction or an authorization, which
are named then; but since EIP-7702 an address that has delegated its code can also create a contract inside a call of
somebody else, which raises its nonce and leaves nothing to name. What ends the payment is not who won but that ours lost.
It is state 14, with the same answer as after another transaction: nothing of this payment left the wallet, and what it
reserved is free. A reorg that takes the block opens the payment again like every other end.

The end comes by events alone, as after another transaction, also when nothing else of the address moved. With each head
`follow` reads the nonce of every address whose payment is in no block (section 7), and stores what the chain counts
(`chain_nonce`) also while nothing explains it, beside the explained `nonce` the history of the address goes by (section
8). That one never stands in for it here, as it can still count a transaction a reorg took. A snapshot of the address stores it as well. So the payment is being checked from that read on (state 7), and the head
that gives its block the confirmed depth decides it. Such a read ends nothing by itself. One that fails is made again with
the next head, and the look of each minute is only the safety net.

Each of these has to hold for itself. A block read in part, a nonce that is not read or not at that hash, and a block
without any transaction, in which no nonce can move, leave the payment uncertain. The proof names the versions that were
looked for, and the store refuses it when there is another one by now, as one queued while the block was read. It looks
at them and ends them under the lock of the address, which every submit needs.

`settle` and the roll-back of a reorg need no new proof. `settle` carries the stored end of one version over to the others
of its nonce. The roll-back only opens payments again and reserves what they take; its own proof is that of the head.
`rejected` is the only end without a block, and needs the refusal above.

**What a receipt proves.** A receipt decides only when each of these holds. Otherwise it is no answer, and is asked for
again after 5 s:

| Field      | Has to be                                                         |
| ---------- | ----------------------------------------------------------------- |
| hash       | that of the version                                               |
| sender     | the address of the payment                                        |
| target     | the `to` of the signed call                                       |
| status     | `0x0` or `0x1`; any other value, or none, is no result            |
| block      | proven to be on the chain of the head, as below                   |
| each log   | of the same transaction and block, and not marked as removed      |
| `Transfer` | for a token, of the amount confirmed; without it it is `reverted` |

The other answers are checked in the same way: a block or a header is that of the height asked for, a transaction that of
the hash asked for, a transfer of a range of blocks is inside of it, and an accepted broadcast names the hash of the bytes
that were sent.

**Proof of a block.** Every block of the section above is proven to be on the chain of the stored head. Near it, up to
300 blocks below, there is one proof (`src/sync/evm/evm-ancestry.ts`): an unbroken row of parent hashes from that head
down to the block. That the provider has the same block at that height proves nothing, because both answers can be of a fork, and a
checkpoint proves nothing either. Which block is the parent of which is part of its hash and never becomes wrong, so the
jobs of a network remember it together and ask for each header once; a reorg only leads to other blocks. The transaction
that decides locks the head the proof began at: with another head stored meanwhile it writes nothing. An answer that
fails this is no answer. It decides nothing, also not that the version has no receipt, and is asked again after 5 s; a
long way down goes on where the attempt before ended.

**Far below the head**, as for a payment of before a stop of the service, a row of every header would be too long. There
the row has one link per 250 blocks (`src/sync/evm/evm-hops.ts`). Each chain keeps the hashes of the 256 blocks below a
block in the state after it, for its contracts. That state is asked for by the hash of the block, which is the head or the
end of the link before, so each link leads to an ancestor just as a parent hash does, and no height is trusted. The links
end at the multiples of 250, where the ways down from all heads meet: a later head adds its own links and uses the rest.
What was learned is kept in memory: the links, the blocks between which the nonce was used, and the page of a block that
comes next. So an attempt that the budget ends is no loss, and the next one goes on a minute later, also below another
head. A restart begins again. A hop was compared with the headers on the public nodes of Ethereum, Polygon, Optimism and
Base over two hours of blocks and led to the same hash; those of BinanceSmartChain and Arbitrum have no old state to ask.

A stop of `B` blocks costs at most, with `L` the logarithm of `B` to the base 2, rounded up:

- a block the receipt names: `B / 250 + 1` links of 26 CU;
- the search for who used the nonce: `2B / 250 + 2L + 4` links, `2L + 3` nonces of 20 CU, and two requests, 40 CU, for
  each page.

| Network           | Seconds per block | Stop | Blocks  | Named block: requests, CU | Search: requests, CU | Minutes of the cap |
| ----------------- | ----------------- | ---- | ------- | ------------------------- | -------------------- | ------------------ |
| Ethereum          | 12                | 2 h  | 600     | 4, 104                    | 54, 1,254            | 1                  |
| BinanceSmartChain | 0.45              | 2 h  | 16,000  | 65, 1,690                 | 193, 4,820           | 1                  |
| Polygon           | 1.5               | 2 h  | 4,800   | 21, 546                   | 100, 2,414           | 1                  |
| Arbitrum          | 0.25              | 2 h  | 28,800  | 117, 3,042                | 300, 7,590           | 2                  |
| Optimism          | 2                 | 2 h  | 3,600   | 16, 416                   | 86, 2,062            | 1                  |
| Base              | 0.2               | 2 h  | 36,000  | 145, 3,770                | 361, 9,164           | 2                  |
| Ethereum          | 12                | 24 h | 7,200   | 30, 780                   | 119, 2,908           | 1                  |
| BinanceSmartChain | 0.45              | 24 h | 192,000 | 769, 19,994               | 1,617, 41,796        | 7                  |
| Polygon           | 1.5               | 24 h | 57,600  | 232, 6,032                | 534, 13,662          | 3                  |
| Arbitrum          | 0.25              | 24 h | 345,600 | 1,384, 35,984             | 2,850, 73,842        | 12                 |
| Optimism          | 2                 | 24 h | 43,200  | 174, 4,524                | 419, 10,672          | 2                  |
| Base              | 0.2               | 24 h | 432,000 | 1,729, 44,954             | 3,541, 91,808        | 15                 |

The figures are calculated, and the test counts that no search needs more. The last column is for the search: how many
minutes of 240 requests it takes. An attempt that ends with the cap waits a minute, so one payment alone needs that
minute and the time of its own requests for each. Payments of one network share the links, and only the nonces and
the pages are asked for each. While histories and looks at the index use all they may, 1,800 CU a minute are left, and
the units are what counts. Beyond the cap nothing is decided: the payment stays uncertain and reserved, and its proof
goes on. The minutes hold only while the budget has room for these requests, which it may not have on Arbitrum ("Where the
budget can hold a proof back").

**What can keep a payment uncertain**, and what ends it:

| Condition                                                       | How it ends                                               |
| --------------------------------------------------------------- | --------------------------------------------------------- |
| the provider does not answer, or the budget is used up          | asked again after 5 s                                     |
| the node is behind, ahead of the head, or on another chain      | with the next answers, or the head that reaches the block |
| the proof is not finished                                       | each minute goes on with it; the table above is its bound |
| the receipt is missing                                          | the block itself proves it                                |
| the list of a block lacks a transaction, or may lack one        | asked again until it is whole                             |
| the authorization stands behind many others in its block        | its page is read                                          |
| the provider has no state of an old block                       | once it has; its plan has to contain the archive          |
| the full block names nothing that used the nonce                | replaced: the nonce passed without a version of ours      |
| the minute of the budget is taken by others, far below the head | asked again each minute; see below                        |

None of them is permanent by what the chain can hold: each block in which the nonce passed decides, whoever raised it and
by how much. What is left depends on the provider alone: a proof needs its answers, its state of old blocks and room in
the budget.

**Where the budget can hold a proof back.** A proof far below the head takes nothing once 28,800 of the 36,000 CU of the
minute are used (80 %, `compute-budget.ts`). On Arbitrum the head, the blocks read for their senders and one open wallet
can use 25,900 to 31,900 CU a minute. So a block more than 300 below the head may not be proven there for as long as that
lasts. The payment stays uncertain and reserved then, nothing is decided, and the proof is tried again each minute and
goes on where it stood. The share has to be set by a measurement on Arbitrum before `evm` is switched on.

Everything that compares blocks near the head rests on this function: the checkpoints of the head job, the receipts and
used nonces of payments, and what `addresses`, `index` and `history` read of a block above the confirmed depth. The
checkpoints far below the head rest on the links of 250 blocks, as the payments there do.

A payment is `PaymentUnresolved` for the next one of the account while it is `queued` and none of its versions is in a
block. One statement over all payments of the account decides that, for `prepare`, `submit` and `unresolved` of the
account route.

**Locks.** All locks of a request together are waited for at most 100 ms: for a payment 503 `SpendLockBusy`, for
`confirm/begin` 503 `ChallengeLockBusy`. Both existed for Bitcoin. Nothing is written then, and the client tries again.
The work under the locks takes milliseconds, so a longer wait would only hold a connection. PostgreSQL bounds each wait
alone (`lock_timeout`), so `LockDeadline` (`src/common/lock-deadline.ts`) sets it before every statement to what is left
of one deadline. A statement that waits twice can use it twice, so these are counted:

| Request                                     | Its transaction waits for                                                                                                                           | At most in one statement |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `prepare`, speed-up, cancel                 | the address; the one unsubmitted row it ends; the insert, which holds the account and the payment it replaces; the notification at the commit       | 2, the insert            |
| `submit`                                    | the address; the credential or login it was confirmed with and its challenge; the insert, which holds the account and the payment; the notification | 2, each of both          |
| release, and a submit without a transaction | the address; the row it ends; the notification                                                                                                      | 1                        |
| `confirm/begin`                             | the challenges; the one challenge it evicts when the account has too many; the insert                                                               | 2, the insert            |

The rows a cleanup deletes are never waited for: both cleanups, of old payments and of expired challenges, leave out what
another request holds (`SKIP LOCKED`), however many there are. Each request has one such transaction, so its waits end
after 100 ms, and the last statement adds at most the same again for its second wait: 200 ms in the worst case, below the
500 ms of the whole request. The look at the funds in a submit is one more read under the lock of the address: it waits
for no lock, so the worst case stays 200 ms. The reads of payments wait for no lock. `GET account` notes its request in the one row of the
account (section 7), which every writer holds for one statement.

The sync service takes the lock of the address too, in two places: when it stores an estimate, and for the last look
before it hands a payment to a node, with the note of the start. Neither asks the provider while it holds it.

**Nonce.** The lowest free one: the lowest nonce from the chain's nonce on for which the address has no version that is
`queued` or `broadcast`, all from the database. So a nonce that became free below a live one, because its payment ended
as `rejected`, is taken by the next payment, and the later payments that waited for it can be mined. The chain's nonce is
the one the address was read at, or the one the chain counted (`chain_nonce`) where that is higher, so a nonce is never
taken that is used already without an explanation; when a payment of ours has ended on the chain above it, the nonce
after that one counts.
The lock and the unique index on `nonce` and `version` decide between two payments, also of two accounts with the same
address: the second submit gets 409 `NonceTaken` and the client prepares again. A prepared payment alone reserves nothing
against other accounts.

**What can be spent** is the balance that was read, without what the payments of the address take that it does not show
yet: those that are `queued` or `broadcast`, and those in a block after the one the address was read at, also when they
are `confirmed` or `reverted` by now. Balances and payments are read in one statement, in both services, so a payment that
gets into its block meanwhile is in one of them. A payment is followed by its receipt, so it can end while the read of its address
fails. Of several versions of one nonce the one that takes most
counts, with its fee ceiling. So a second payment right after the first one cannot be signed for coins that are gone.

A stored balance counts only with the evidence for it: its row was read at the same block as that of the native coin, and
that block is still on the chain. A token that did not answer at the last read keeps its old amount for the display, but
gets the height 0: that amount can lack a payment the other balances show. After a reorg the block of the read is above
the height the address is known up to, until it is read again. Such an asset is unread: a payment of it, and of anything
while the native coin is unread, gets 409 `AccountSyncPending`, and its estimate waits. An asset without a row was never
seen and counts as 0. `prepare` and `submit` check the funds under the lock of the address, and the sync service stores an
estimate only while the funds it was made with are still the same.

**Idempotent.** One outgoing row per prepared payment. A repeated submit answers its state, also with another valid
signature: the first stored transaction counts. Submitting the `prepareId` alone answers the outcome or 409
`PaymentNotSubmitted`, as for Bitcoin.

**Fees.** Type 2: `maxFeePerGas` is twice the base fee plus the priority fee of the choice (`slow`, `normal`, `fast`),
with the 25 gwei floor of Polygon. Legacy: the gas price of the choice. The gas limit is the estimate, plus 20 % unless
it is exactly 21,000. The fee ceiling is gas limit times maximum fee per gas, plus the L1 data fee with 25 % on top. The
signature bounds the first part; on Optimism and Base the L1 data fee is an estimate, and the answer says so. On Arbitrum
the L1 share is gas: the estimate of the chain holds it, so it is in the gas limit and in the ceiling.

**Missing fee.** `refused` with `InsufficientFundsForFee` and `assetId`, `required`, `available` and `missing` of the
native coin. For the native coin, `required` includes the amount. `max` of it is the balance less the fee ceiling of
exactly that amount.

**Broadcaster.** It sends, and decides nothing else. `known` counts as sent. No answer keeps the row `queued`, with the backoff of Bitcoin but without its end
after 24 h: a signed EVM transaction does not expire, so giving it up would leave a payment that may still happen. No
payment is declared as ended while its transaction can still be mined:

- **`rejected`** needs a definite refusal ("What a refusal needs") of the very first start, while that is still the only
  one ("The starts of one version"). With any other start a node may hold the transaction, whichever answer comes first, and a refusal proves nothing: the row
  becomes `broadcast` and is followed by its hash. `nonceTooLow` never rejects; it starts the search for the receipt. An
  attempt the budget did not allow was none. `attempts` only counts for the pause until the next one.
- **The last look.** The request waits for the budget first, up to 5 s, and what was decided before can be wrong by then.
  So whether a version may be sent is decided after that wait, right before the bytes go out, under the lock a submit
  holds, together with the note that it starts. A cancellation that was queued in between keeps the payment back; one that
  is queued after it sees the note and goes out once the payment has arrived, so it replaces what was sent. This holds for the first attempt and for each later one. A version that was kept back made no attempt.
- **Each payment on its own.** A run only starts the sends that are due, at most 20 at once, and ends; none waits for
  another one. A payment whose send is open is not taken again, and the end of a send starts the next run.

**Follower.** It finds out what becomes of the payments, and sends nothing. The two jobs share only the rows: what one
writes for the other is a time (`next_look_at` after a send, `next_attempt_at` for a lost payment), and the last look
before a start, under the lock of the address, sees everything the follower wrote until then. So the order of a start and
its replacement above does not depend on which job is faster.

News of a payment makes it due at once, whenever its next look was planned, and also while a look at it is on its way: that
one can no longer put the next one off. Each block of the history and each block above the head does so once, so a node
that has no receipt yet is asked every 5 s and not without a pause.

- **After an accepted, known or unanswered attempt** a payment ends only by the chain, at a block of the depth of section
  2: `confirmed` or `reverted` by a receipt of one of its versions, `replaced` as below.
- **Dropped:** the node no longer knows the hash and the nonce is unused. The same bytes are sent again every minute, of
  the newest version alone: once a cancellation is queued, the payment before it is only followed. The payment stays `broadcast`, and the customer can speed it up or cancel it.
- **Replaced:** another transaction used the nonce, for example a payment from another wallet with the same seed, and it
  is proven itself, or the nonce passed without any version of the payment, at the depth of section 2 and never at the
  head ("What ends a payment"). What starts the check is an
  event: with each head the nonce the chain counts is read and stored for every address with such a payment, whether
  anything else of it moved or not, the next run notes the block of the
  first one above the nonce of the payment (`nonce_height`) and makes the payment due, as it can be in that block itself,
  and the head that gives this block the confirmed depth makes
  it due again, also when no transaction used the nonce. The timer of a minute only covers what was lost of this. A `queued` payment is checked in the same way,
  after each attempt without an answer: a node that answers reads but takes no transaction would otherwise keep the
  account waiting for good. It keeps the pause of its attempts and is sent by them alone. Until either is proven the
  payment stays `broadcast` or `queued` and is being checked (state 7). A row that ended as `replaced` is not looked for
  anymore: one nonce has one transaction on a chain, and only a reorg can bring another.
- **A token payment** is `confirmed` only when its receipt holds the matching `Transfer` event (section 8). A successful
  receipt without it ends the payment as `reverted`: it was mined, and what was confirmed was not moved.
- **Speed up and cancel** are prepared payments with the same nonce and the next version: the same recipient, value and
  data, or zero to the own address. Only a payment of `max` of the native coin has nothing else to pay the higher fee
  from: its speed-up sends the balance less the new fee ceiling, and never more than the payment itself. Both fees are
  at least 12.5 %, and at least one wei, above those of the version before and not below the current `fast`. Whichever
  version is mined decides; the others become `replaced`. A payment has at most 25 versions, as for Bitcoin. A stuck
  cancellation is raised by a second cancel; after a cancel there is no speed-up. A `rejected` version counts nowhere
  here.
- **Proof of what is replaced.** The answer carries the signed transactions of all versions so far, from
  `evm_outgoing_transaction.raw`. The device signs a replacement only with the nonce it finds there under its own
  signature (section 10). Otherwise a wrong nonce would turn a speed-up into a second payment. When the stored versions
  are not one unbroken chain, the route refuses instead of answering a gap.

**Confirmation.** While `transactionPasskeyConfirmation` is on, submit needs the confirmation Bitcoin has, over another
digest: SHA-256 of the UTF-8 text `dfx-wallet-evm-confirmation:v1`, the network id, the lower-case `prepareId` and the
lower-case signing hash with `0x`, one per line without a line feed at the end. The transaction hash cannot stand there
as for Bitcoin, because it covers the signature. The signing hash covers the whole call, so the digest fits every
action.

`confirm/begin` answers `EvmConfirmationBegin` (section 10), the answer of Bitcoin without `txid`: the device compares
the last 32 bytes of `challenge` with the digest it computes from its own signing hash, and runs no ceremony when they
differ. A passkey account gets the WebAuthn request options beside the other fields, not in an object of their own. An
e-mail account gets `keyParameters` and signs as for Bitcoin (README.md, "Transaction confirmation", "E-mail accounts").
The answer names no end: the challenge lives 5 minutes and is used once, the payment ends at its own `expiresAt`.

### Contract calls of other features

Every EVM transaction of the wallet goes out through these two tables and the one broadcaster. A feature that needs its
own contract call adds an action, not a second outbox.

**Generic:** prepare, estimate, nonce, fees, submit, confirmation, broadcast, reorg, speed up and cancel. They know a
call only as `call_to`, `call_value` and `call_data`, and the action as a name.

**Implemented by this series:** the one action `transfer`, of a native coin or an ERC-20 token of the registry.

An action is one file in `src/evm/actions/`, used by wallet-api and the sync service:

```ts
export interface EvmActionHandler<Params, Result> {
  /** The value of the column `action` and of `action.type` in the answers. */
  type: string;
  /** Checks the stored parameters; pure, without the database. */
  parse(params: unknown): Params;
  /** The call and the completed action, from the parameters and values of the database only; pure. */
  build(params: Params, context: EvmActionContext): { call: EvmActionCall; result: Result };
  /** Whether these parameters take what the fee leaves of the native coin, so that a speed-up makes the amount smaller. */
  leavesFee(params: Params, nativeAssetId: string): boolean;
  /** What the completed action takes, for the balance check of this payment and of the later ones. */
  spends(result: Result): EvmSpend[];
  /** The `Transfer` without which a mined payment did not do what was confirmed; null when its success is enough. */
  proof(result: Result, call: EvmActionCall, from: Hex): TransferEvent | null;
}
export type EvmSpend = { assetId: string; amount: bigint };
```

The first action that belongs to a feature adds `feature?: WalletFeature` to it, and the check of it to the generic
prepare and submit: `transfer` has none, so there is nothing to test yet.

A feature adds four things:

1. the handler, and a migration that adds its name to the `CHECK` of `action`;
2. a prepare route of its own, which checks its request and calls the shared `EvmPayments.prepare` with the parameters
   (as `prepareTransfer` does).
   No route takes a contract address or call data from a client;
3. the same call in the device's code (section 10), because the device signs no action it cannot build itself;
4. its own table keyed by `prepare_id`, when it has to remember more than the payment.

What then holds for it without further code:

- The status, `submit`, confirmation, speed-up and cancel routes of section 10 serve it. Prepare and submit refuse it
  while its feature is not effective, with the error of that feature. What is queued already is still sent, because it
  is signed.
- `spends` is checked against the balances before the estimate, with the fee on top. The estimate runs the real call, so
  a call that would revert is `refused` before anybody signs it.
- Two calls that depend on each other, such as an approval and the call that uses it, are two payments. The second is
  prepared when the first is `confirmed`, because the estimate runs on the state of the chain.
- Tokens that move are found by their `Transfer` events and appear in balances and history like any other.

`evm` (`walletFamilies.evm`) covers the EVM assets, send, receive, scan, buy and sell. The deposit of a sale is a
`transfer`. Swap (`dfxSwap`, #420), OpenCryptoPay (`openCryptoPay`, #418) and the exchange and savings of dEURO and
Frankencoin (`dEUROFrankencoin`, #423) are switches of other tasks: this series neither builds nor reads them. A payment
of such a feature that leaves an EVM address goes through this outbox and therefore needs `evm` as well; what else its
switch depends on is stated by its own pull request.

## 10. Endpoints

All under this base path need a session and read or write the database only. Guard order as for Bitcoin: family (403 `WalletFamilyDisabled`),
network switch (403 `WalletNetworkDisabled`; an unknown `:network` 404 `EvmNetworkUnknown`), session, validation. There
is no JSON-RPC route. Amounts are decimal strings in the smallest unit. The base path is `/v1/wallet/evm/:network`.

- **`GET account`** answers `EvmAccount`. `balances` holds the native coin once it was read, also with 0, and every token
  above 0, in the order of the registry, which bounds their number; `receive` of the entry plays no part. The read is a
  request of the user and starts a comparison unless `refresh` is `false`; `refreshing` says whether one runs or waits
  (section 7). Another value of `refresh` is 400 `BadRequest`. `address` is that of the network and always answered: `receive` says for which assets a client offers it. `outgoing`
  are the signed payments of the account (section 12, "Where each state of a payment appears"). Balances and payments are
  of one moment: a block stored meanwhile is in both or in none. Error: 409 `AddressNotRegistered`, an account without an
  address of the chain `ethereum`.
- **`GET transactions`** (`limit` 50, at most 100; `cursor`; `assetId`, one of the network) answers
  `EvmTransactionPage`, newest first and within one block time by `id`. The cursor is opaque: time and `id` of the last
  entry. `fee` repeats on every entry of a transaction the address paid for; the entry of kind `fee` is the movement
  itself. With `fee_known` false `feeKnown` is false and `fee` null, because the stored sum lacks a part; the `amount` of
  the entry of kind `fee` is the known part, and the client says "at least". A transfer has one confirmation at least. Errors: 400 `BadRequest`, before any read; 409
  `AddressNotRegistered`.
- **`GET fees`** answers `EvmFees`, the stored fees whatever their age (`syncedAt`). Error: 503
  `FeeEstimatesUnavailable` before the first ones. `transferCost` counts 21,000 gas, those of a transfer to an address
  without code: an estimate, no upper bound. A contract can need more, and on Arbitrum the gas of the L1 part comes on
  top; only the estimate of `prepare` knows either.
- **`POST prepare`** (`EvmPrepareRequest`) answers 202 with the `EvmPayment`, `estimating`. Errors: 400
  `AssetUnsupported`, `DestinationInvalid`, `AmountInvalid`; 409 `AddressNotRegistered`, `PaymentUnresolved` (with the
  `prepareId` of that payment), `AccountSyncPending`; 422 `InsufficientFunds` (with `assetId`, `required`, `available`
  and `missing`), `DestinationIsOwnAddress`; 429 `PrepareRateLimited`; 503 `ChainSyncStale`, `FeeEstimatesStale`,
  `SpendLockBusy`.
- **`GET payments/:prepareId`** answers the `EvmPayment`; the client has to read it on the live event `chain`, never
  in a polling loop, until it is no longer `estimating`. No event tells that an estimate did not come: the client reads
  once more 30 s after it prepared. Errors: 404 `PrepareNotFound`; 503 `ChainSyncStale` for an estimate that did not
  come in 30 s, until the payment expires.
- **`POST prepare/:prepareId/cancel`** answers 204 and releases a payment that was not submitted. Errors: 404
  `PrepareNotFound`, 409 `PrepareAlreadySubmitted`, 503 `SpendLockBusy`.
- **`POST prepare/:prepareId/confirm/begin`** (no body) answers 200 with `EvmConfirmationBegin`, with the errors of
  Bitcoin; 503 `ChallengeLockBusy` comes after 100 ms (section 9, "Locks"). A payment that is not `prepared` has nothing to sign: 404 `PrepareNotFound`.
- **`POST submit`** (`EvmSubmitRequest`) answers 202 with the `EvmPayment` while it is `queued`, else 200. Errors: 403
  `TransactionConfirmationRequired`; 404 `PrepareNotFound`; 409 `NonceTaken`, `PaymentNotSubmitted`, `PaymentUnresolved`
  (a payment of another device was queued meanwhile), `AccountSyncPending`, and for a speed-up or a cancellation that is not possible anymore
  its code of the list below. Every error of a version that was not sent follows the column "Not sent" of the first table
  in section 9, here and for `confirm/begin`; 410 `PrepareExpired`; 422
  `TransactionMismatch` (also for what is no signed transaction), `SignatureInvalid`, `InsufficientFunds` and
  `InsufficientFundsForFee` as for `prepare` when the balance fell after the estimate, `BroadcastRejected`; 429
  `SubmitRateLimited`; 503 `SpendLockBusy`.
- **`POST payments/:prepareId/speed-up`** (`fee`) and **`POST payments/:prepareId/cancel`** (no body) answer 202 with a
  new `EvmPayment`, `estimating`, which is signed and submitted like any other. `:prepareId` is that of any version of
  the payment; all mean the same payment. Errors: 404 `PaymentNotFound`, 409 with a code of the list below, and 429 and
  503 as for `prepare`.

**Whether they are possible** stands in `speedUp` and `cancel` of every `EvmPayment`, with the code the route would
answer. It covers what is known without a fee: the route can still refuse for the funds. All versions of a payment carry
the same answer. The first that applies:

- a version is in a block below the confirmed depth: `PaymentInBlock`, or `CancellationInBlock` when it is the
  cancellation;
- a version has ended in a block: `PaymentCancelled` for a cancellation, `PaymentReverted` for one that reverted, else
  `PaymentAlreadyConfirmed` for a speed-up and `PaymentConfirmed` for a cancel;
- the chain counts the nonce as used, and by what is not proven: `PaymentBeingChecked`;
- the payment has ended otherwise, has 25 versions, or misses one in between: `SpeedUpNotPossible`,
  `PaymentNotCancellable`;
- the newest version is `queued`, or the payment was not submitted: `PaymentNotBroadcast`;
- the newest version is a cancellation: `CancelPending`, for a speed-up only.

`PaymentBeingChecked`, `PaymentInBlock`, `CancellationInBlock` and `PaymentReverted` are new, and so is `InsufficientFundsForFee` of a submit; the other codes exist for Bitcoin. Where the sentence of an existing code names Bitcoin, it stays as it is, because released
clients use it as their translation key. The EVM routes answer such a code with a `reason` that has a sentence of its own,
as `DestinationInvalid` with `evmAddressInvalid` (below); code and status are the same. Sending needs these sentences as
new translation keys in the app:

| Code                      | `reason`                 | `userMessage`                                                                                                           |
| ------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `AmountInvalid`           | `evmAmountInvalid`       | This amount is not valid. Please enter another amount.                                                                  |
| `BroadcastRejected`       | `evmBroadcastRejected`   | The network refused this payment. Nothing left your wallet. Please start a new payment.                                 |
| `BroadcastRejected`       | `evmReplacementRejected` | The network refused this change. Your original payment is still on its way. Please do not send it again.                |
| `ChainSyncStale`          | `evmChainSyncStale`      | The network data is not up to date. Please try again in a few seconds.                                                  |
| `PaymentNotBroadcast`     | `evmPaymentNotBroadcast` | This payment is still being sent. Please try again once the network has accepted it.                                    |
| `DestinationInvalid`      | `evmAddressInvalid`      | This address is not valid. Please check what you scanned or entered.                                                    |
| `AssetUnsupported`        | none                     | The wallet cannot send this asset.                                                                                      |
| `NonceTaken`              | none                     | Another payment of this address was sent first. Nothing was sent. Please start a new payment.                           |
| `PaymentBeingChecked`     | none                     | Your payment is being checked. Please do not send it again.                                                             |
| `PaymentInBlock`          | none                     | This payment is in a block but not final yet. It can no longer be changed. Please do not send it again.                 |
| `CancellationInBlock`     | none                     | The cancellation of this payment is in a block but not final yet. Please wait until it is final.                        |
| `InsufficientFundsForFee` | none                     | Your balance is not enough for the network fee.                                                                         |
| `PaymentReverted`         | none                     | This payment failed on the network. A network fee was charged. Please check your balance before you send it again.      |
| `PaymentCancelled`        | `evmPaymentCancelled`    | This payment was cancelled. It did not reach its destination. A network fee was charged.                                |
| `PrepareNotFound`         | `evmPrepareNotFound`     | This payment is not known. Please check your payments before you start a new one.                                       |
| any, section 9            | `evmPaymentInProgress`   | Nothing new was sent. Your payment is still being processed. Please do not send it again.                               |
| any, section 9            | `evmPaymentOvertaken`    | The transaction number (nonce) of this payment was used without it. Please check your balance before you send it again. |

`speedUp.reason` and `cancel.reason` carry the code alone: for `PaymentNotBroadcast` and `PaymentCancelled` of an EVM
payment the client shows the sentences of `evmPaymentNotBroadcast` and `evmPaymentCancelled`.

### Types

`src/evm/evm-api.types.ts`; the client library has the same. Times are ISO 8601.

```ts
export type Hex = `0x${string}`;
/** A whole number in the smallest unit of the asset, decimal. */
export type Amount = string;
export type EvmNetworkId = 'Ethereum' | 'BinanceSmartChain' | 'Polygon' | 'Arbitrum' | 'Optimism' | 'Base';
export type EvmFeeChoice = 'slow' | 'normal' | 'fast';

export type EvmAccount = {
  network: EvmNetworkId;
  /** With the EIP-55 checksum, like every address in an answer. */
  address: Hex;
  chainId: number;
  syncedAt: string | null;
  /** False while the first sync, the old history or an unexplained difference is open. */
  complete: boolean;
  /** True while a comparison with the chain the user asked for has not ended. */
  refreshing: boolean;
  /** Every asset of the network the address holds; `assetId` is that of `GET /v1/wallet/assets`. */
  balances: { assetId: string; amount: Amount }[];
  /**
   * One row per version: first those that are `queued` or `broadcast`, then those that ended in the last 7 days, each
   * newest first, together at most 50.
   */
  outgoing: EvmPayment[];
  /** True while a payment is `queued`: `prepare` refuses then. */
  unresolved: boolean;
};

export type EvmTransactionEntry = {
  id: string;
  /** Null only for an `adjustment`. */
  hash: Hex | null;
  kind: 'native' | 'internal' | 'token' | 'fee' | 'adjustment';
  assetId: string;
  /** Signed: negative for what left the address. */
  amount: Amount;
  counterparty: Hex | null;
  /**
   * The whole fee the address paid for the transaction, in the native coin; null when another address paid it, and when
   * a part of it is not known.
   */
  fee: Amount | null;
  /** False when the address paid and a part is not known: the `amount` of the entry of kind `fee` is the known part. */
  feeKnown: boolean;
  time: string;
  confirmations: number;
  success: boolean;
};
export type EvmTransactionPage = {
  entries: EvmTransactionEntry[];
  nextCursor: string | null;
  syncedAt: string | null;
  complete: boolean;
  refreshing: boolean;
};

export type EvmGasPrice =
  { type: 'eip1559'; maxFeePerGas: Amount; maxPriorityFeePerGas: Amount } | { type: 'legacy'; gasPrice: Amount };
/** `transferCost`: an estimate for a native transfer to an address without code at this price, no upper bound. */
export type EvmFees = Record<EvmFeeChoice, EvmGasPrice & { transferCost: Amount }> & { syncedAt: string };

export type EvmPrepareRequest = {
  assetId: string;
  recipient: Hex;
  fee: EvmFeeChoice;
  allowOwnDestination?: boolean;
} & ({ amount: Amount } | { max: true });

/** What the payment does. Other features add members; a client refuses to sign a `type` it does not know. */
export type EvmAction = {
  type: 'transfer';
  assetId: string;
  recipient: Hex;
  /** Null while a `max` payment has no amount yet, and so for a speed-up of one in the native coin. */
  amount: Amount | null;
};

export type EvmPaymentState =
  | 'estimating'
  | 'prepared'
  | 'refused'
  | 'queued'
  | 'broadcast'
  | 'confirmed'
  | 'rejected'
  | 'reverted'
  | 'replaced'
  | 'expired';

export type EvmPaymentRefusal =
  | { code: 'WouldRevert' }
  | {
      code: 'InsufficientFunds' | 'InsufficientFundsForFee';
      assetId: string;
      required: Amount;
      available: Amount;
      missing: Amount;
    };

/** The unsigned transaction. The access list is always empty. */
export type EvmUnsignedTransaction = EvmGasPrice & {
  chainId: number;
  nonce: number;
  to: Hex;
  value: Amount;
  data: Hex;
  gasLimit: Amount;
};

/** `reason` is the error code the route would answer; it is there exactly when `possible` is false. */
export type EvmPossible = { possible: true } | { possible: false; reason: string };

/** Decimal strings with 2 decimals. Null where the asset has no price in the currency. */
export type EvmFiatValue = { amount: string | null; fee: string | null };
export type EvmFiat = Partial<Record<'chf' | 'eur' | 'usd', EvmFiatValue>> & {
  sourceTime: string;
  stale: boolean;
  /** As for Bitcoin: true on a simulated chain, where the coins are worth nothing (section 11). */
  testValue: boolean;
};

export type EvmPayment = {
  prepareId: string;
  network: EvmNetworkId;
  /** The address the nonce was read for and that has to sign, as `evm_prepared_payment` stores it. */
  from: Hex;
  state: EvmPaymentState;
  kind: 'payment' | 'speedUp' | 'cancel';
  /** For a `speedUp` and a `cancel`, the `prepareId` of the payment itself, its first version. */
  replaces: string | null;
  /**
   * For a `speedUp` and a `cancel` while `signing` is there: the signed transactions of all versions so far, from the
   * payment itself to the newest. Else empty.
   */
  versionTransactions: Hex[];
  /**
   * For a `speedUp` and a `cancel`, the action of the payment they replace; a `speedUp` of `max` of the native coin has
   * an amount of its own, which is never higher.
   */
  action: EvmAction;
  /** `signing` is there exactly while the state is `prepared`. */
  signing: { transaction: EvmUnsignedTransaction; signingHash: Hex } | null;
  /** In the native coin. `l1DataFee` is an estimate within `ceiling`. Null while `estimating`. */
  fee: { assetId: string; ceiling: Amount; l1DataFee: Amount } | null;
  /**
   * The values of the amount and of `fee.ceiling` (section 11), only while `prepared`; left out without any price. Comes
   * with pull request 7.
   */
  fiat?: EvmFiat;
  speedUp: EvmPossible;
  cancel: EvmPossible;
  /** Only while `refused`. */
  refusal: EvmPaymentRefusal | null;
  /** Until when it can be submitted. */
  expiresAt: string;
  hash: Hex | null;
  confirmations: number;
};

/** The answer of `confirm/begin`; `kind` tells the two forms apart. */
export type EvmConfirmationBegin = {
  /** base64url of 64 bytes: 32 random ones, then the digest of section 9. */
  challenge: string;
  /** Goes into `confirmation.challengeId` of the submit. */
  challengeId: string;
  prepareId: string;
} & (
  | {
      /** The WebAuthn request options for the active passkeys of the account; `challenge` belongs to them. */
      kind: 'passkey';
      rpId?: string;
      timeout?: number;
      userVerification?: string;
      allowCredentials?: object[];
    }
  | {
      /** An e-mail account. */
      kind: 'password';
      keyParameters?: {
        /** How the login key is derived from the password; `salt` is base64url. */
        kdf: {
          name: string;
          version: number;
          memoryKiB: number;
          iterations: number;
          parallelism: number;
          salt: string;
        };
        algorithm: 'Ed25519';
        /** The HKDF info of the confirmation key. */
        keyInfo: 'dfx-wallet-email-confirm-v1';
      };
    }
);

export type EvmSubmitRequest = {
  prepareId: string;
  /** The signed transaction; without it the answer is the outcome of an earlier submit. */
  transaction?: Hex;
  /** As in the submit of Bitcoin. */
  confirmation?: unknown;
};
```

### What the device signs

One secp256k1 signature over the Keccak-256 hash of the unsigned transaction, with low `s`:

- `eip1559`: `0x02 || rlp([chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, gasLimit, to, value, data, []])`. The
  signed transaction is the same list with `yParity, r, s` at its end.
- `legacy` (EIP-155): `rlp([nonce, gasPrice, gasLimit, to, value, data, chainId, 0, 0])`. The signed transaction has
  `v, r, s` in place of the last three, with `v = chainId * 2 + 35 + yParity`.

It signs no message and no typed data (EIP-191, EIP-712). Before it signs, the device checks, and refuses otherwise:

1. `network` is the one the customer chose, `from` is the address of the own key, and `chainId` is the one of section 2:
   the real one in Production, the simulated one elsewhere.
2. `action` is what the customer confirmed on the screen, and its `type` is known.
3. `to`, `value` and `data` are equal to the call the device builds itself from `action`. A native `transfer` has the
   recipient, the amount and `0x`. A token `transfer` has the contract of the registry, 0 and
   `transfer(address,uint256)` with recipient and amount. A `cancel` has the own address, 0 and `0x`.
4. `gasLimit` times `maxFeePerGas` or `gasPrice`, plus `l1DataFee`, is at most `fee.ceiling`, and the screen showed this
   ceiling.
5. `signingHash` is equal to the hash the device computed. It signs its own hash, never the answered one.
6. For a `speedUp` and a `cancel`, `versionTransactions` proves what is replaced:
   - it is not empty, and each entry is signed by the own key, for the same `chainId` and the same nonce;
   - the nonce to sign is that nonce;
   - the first entry is the call of `action`, the payment the customer chose. For a `speedUp` every entry is; for a
     `cancel` a later one may be a cancellation, zero to the own address;
   - of a native `transfer` of `max`, `value` alone may differ between the payment and its speed-ups, and never be higher
     than that of the first entry. The screen shows the amount of this `action` before the customer confirms it;
   - both fees to sign, or the gas price, are higher than those of the last entry.

A device that is asked to speed up or cancel signs nothing whose `kind` is another one. With check 6 at most one of the
versions can ever be in a block, whatever the service answers.

**Limits** are those of Bitcoin and shared with it: 10 prepares (speed-ups and cancellations included), 30 submits and 10
begins of a confirmation a minute for an account. A prepared payment lives 10 minutes. `prepare`
refuses the zero address and every registry contract as recipient.

**`POST /v1/wallet/destination`** (feature `destinationCheck`) also knows, while `evm` is on:

- an EVM address: `kind` `evmAddress`, `family` `evm`, `normalized`, and `networks`, the effective networks it can be
  paid on;
- ERC-681, `ethereum:[pay-]<address>[@<chain id>]` with `value`, or `/transfer` with exactly `address` and `uint256` in
  this order; `gas`, `gasLimit` and `gasPrice` are read past: also
  `network` (then the only one in `networks`), `assetId` and, when it names one above zero, `amount`. `normalized` is
  the recipient, never the contract. Without a chain id it is Ethereum. Outside `prd` the real chain ids are read as
  their network, beside the simulated ones. The request pays somebody else, so an asset without `receive` is answered as
  well.

What it knows but cannot pay is a 400 with a code or `reason` of its own, each with its own `userMessage`, as
`hostNotAllowed` has today. The first that applies:

- `DestinationUnsupported`, `reason` `notAPayment`: a request with any other function or other arguments, also beside a
  payment of the native coin, without a target or recipient, with an amount that is no whole number, with `value` or a
  gas parameter given twice, or with a `value` above zero beside a token payment;
- `DestinationOtherNetwork`, the existing code: the chain id is none of the six, or its network is switched off;
- `DestinationUnsupported`, `reason` `nameNotSupported`: an ENS name in place of the address, or a name ending in `.eth`
  on its own;
- `DestinationInvalid`, `reason` `evmAddressInvalid`: a wrong checksum or the zero address. The reason has the sentence,
  because that of the code names Bitcoin and released clients use it as their translation key;
- `DestinationUnsupported`, `reason` `assetNotListed`: the contract is not in the registry of that network.

While `evm` is off it answers such text as today, 400 `DestinationUnrecognized`. `prepare` checks its recipient itself
and does not need the feature.

**Password accounts.** The routes read the session's account and never `seedProtection`. The device unlocks the same key
by PRF or by password, and each account confirms a payment as it does for Bitcoin, so a password account has every route
above.

## 11. Prices

Prices in CHF, EUR and USD come from the common price model of #422 (`docs/asset-prices.md` there), one per asset and
not per network. This family adds no price table and no price job.

- The holdings of section 12 carry the `price_asset` of the identity, and the portfolio job values them.
- An asset without a price has the value null and says so, never zero. What the total is then: section 12.
- #422 reads the prices of FPS, WFPS, nDEPS and DEPS from their contracts, with `read` of section 4. The provider exists
  only while `evm` is on. While it is off, these prices are `unknown` with `not_synced`, and the wallet offers none of
  these assets.
- `dEURO`, `DGC` and `DSC` have no price source there.

**Fiat values** belong to the existing feature `fiatValues`, come with pull request 7 and read the price through
`AssetPriceService.current` of #422. They are computed on integers with the decimals of the registry entry and rounded
half-up to 2 decimals once, as in README.md, "BTC value".

- **`fiat` of `EvmPayment`**, as `fiat` of the Bitcoin prepare: the values of the amount and of `fee.ceiling` in CHF,
  EUR and USD. A price that cannot be read never fails a payment. A currency without a price of either asset is left
  out, and so is `fiat` without any. While the feature is off no price is read and there is no `fiat`.
- **`GET /v1/wallet/prices/value?assetId=&amount=&currency=`**, for every asset of the registry, answers `assetId`,
  `amount`, `currency`, `value`, `sourceTime`, `stale` and `testValue`. It is `GET /v1/wallet/prices/btc/value` for any
  asset: no session, the same caching, and the value of one whole coin turns a typed fiat amount into an amount. Errors
  in this order: 403 `WalletFeatureDisabled`; 400 `CurrencyInvalid`, `AmountInvalid`; 404 `AssetNotFound`, also for an
  asset `GET /v1/wallet/assets` does not answer; 422 `AssetWithoutPrice` without a price source; 503 `PricesNotSynced`.
- **On a simulated chain** these assets are test assets, as the coins of the Bitcoin test networks are
  (`src/prices/price-value.service.ts`): they are valued at the price of the real asset, also at a simulated one, and
  the answer has `testValue` true. So `dev` and `stg` show values. On `prd` they are mainnet assets: `testValue` is
  false and a simulated price counts as none. The environment decides, as for the chain id (section 2). A stale price is
  answered with `stale`, as for Bitcoin.

## 12. Integration

- **Portfolio.** `evmHoldings` beside `bitcoinHoldings` in the portfolio job: one holding per asset and network with the
  ledger of section 8, source `evm`. The sum by asset is that of #417; no view groups by network. The first address sync
  counts as `syncing`. A changed `evm_balance` makes the account due in the portfolio job. On a simulated chain the
  holdings are test values (section 11), marked and counted as those of the Bitcoin test networks.
- **Total with an asset without a price.** Today `total` is null then (README.md, "GET portfolio"). Anybody could blank
  a customer's total by sending a listed token without a price source, such as `DGC`. This is a requirement toward the
  portfolio (#417 and its task), which owns the model; this series builds no second one:
  - an asset without a price is listed with its balance and the value null;
  - `total` is the sum of the counted assets that have a price, and a field of the answer says that it is incomplete;
  - the points of `portfolio/history` follow the same rule;
  - a balance that still syncs keeps `total` null, as today;
  - pull request 7 adds the EVM holdings only once `develop` fulfils this, and tests it with `DGC`.
- **Merged history.** The matcher gets the outgoing and incoming transactions of the six networks as it gets those of
  Bitcoin: a token payment and its fee are one entry with two legs. DFX business transactions match by network and hash.
- **Own payments in the history.** All versions of a payment are one entry, whose internal key is the `prepareId` of the
  payment itself, so its id stays when another version is mined. The entry, in the list and in the detail, and also an
  entry of DFX that contains the payment, has `evm: { network, prepareId, outcome }`. With both ids the page reads
  `GET payments/:prepareId` and opens speed-up and cancel. `outcome` is `sent`, `reverted`, `cancelled`, or null while
  it is open. Other entries have no `evm`.
- **Adjustment.** An entry of the new `kind` `adjustment`, state `completed`, with one leg, no fee and empty
  `chainTxIds`. It is neither `send` nor `receive`, because nobody is known to have paid.
- **History while the family is off.** The answers withhold no entry because it names one of the six networks, whatever
  the family and the switches say (README.md, "Wallet networks"). So a business entry of DFX stays visible. While `evm`
  is off the matcher reads no `evm_*` table (section 13), and each match computes the whole history anew: an entry that
  comes from EVM chain data alone is gone with the next match, and back with the first match after `evm` is on again.
- **Receipts and export** follow the merged history; amounts use the decimals of the registry.
- **Live events.** Triggers on `evm_prepared_payment` and `evm_outgoing_transaction` (pull request 6) send the kind
  `chain` to the account of the payment when an estimate ended and when a payment that was not submitted is ended before its
  time, and to every account with the address when one is queued, for each new state or block of it, and when a check of it begins or ends (section 9, rows 7 and 16). That its 10 minutes are over sends nothing: nobody
  writes then, and the client has `expiresAt`. Triggers on `evm_address`, `evm_balance`, `evm_transfer` and `evm_transaction` (pull request 4) send it to every
  account that has the address: for a balance that changed, a transfer that came or went, a transaction that is in a block, in none or in
  another, whose fee is known only now or not anymore, the end of the first sync, a history that is complete or read
  again, a token that cannot be read or can again, a difference that opens or closes, balances read
  again after a reorg, and the end of a comparison the user asked for. A write to them that changes only heights, times or the bookkeeping of the sync sends
  nothing.
  Triggers on `evm_chain_head` and `evm_fee` (pull request 5) send `*:evmHead` for every other block and for other fees,
  because `confirmations` and `GET fees` change with them. `GET fees` answers every account, also one without an EVM
  address, so the event goes to every open stream, as that of the contract state (`*:deuroFrankencoin`) does. It is a
  kind of its own, because `chain` also stands for Bitcoin data, which no EVM block changes. Each write sends one
  notification and reads no table, so four blocks a second on Arbitrum, stored at most twice a second, cost the same with
  one account as with all. The event names no network, so the client reads only what it shows, and one read at a time.
- **`GET /v1/wallet/config`** needs nothing more: `families.evm` and `networks` say it all.

### Where each state of a payment appears

`outgoing` is that of `EvmAccount`; an ended version stays there for 7 days, and `GET payments/:prepareId` answers a
submitted payment for as long as the account exists. The history entry of an own payment that belongs to no transaction
of DFX has the `kind` `send`; an entry of DFX keeps its own kind and state.

- **`queued`**: in `outgoing`, not in the history.
- **`broadcast`**: in `outgoing`; in the history `pending`, also in a block until the depth of section 2.
- **Dropped** is no state: the payment stays `broadcast` and `pending` with 0 confirmations.
- **`confirmed`**: history `completed`, `outcome` `sent`, the hash of the mined version in `chainTxIds`.
- **`reverted`**: mined, but what was confirmed was not moved (section 9). History `failed`, `outcome` `reverted`, with the fee as its only leg.
- **`rejected`**: never on the chain. Only in `outgoing`; an entry that was `pending` is removed.
- **`replaced` by an own speed-up**: no entry of its own. The entry of the payment names the version that was mined.
- **`replaced` by an own cancel**: in `outgoing` the cancel is `confirmed`. History `failed`, `outcome` `cancelled`,
  with the fee as its only leg.
- **`replaced` by the same transaction under another `prepareId`**: only in `outgoing`. The other payment has the entry.
- **`replaced` by a transaction that is not ours**: only in `outgoing`; an entry that was `pending` is removed. The
  other transaction has its own entry from the chain data.
- **`estimating`, `prepared`, `refused`, `expired`**: neither in `outgoing` nor in the history; nothing was sent.

## 13. Off means off

While `walletFamilies.evm` is off:

- every route under `/v1/wallet/evm/` answers 403 `WalletFamilyDisabled` before the session check. The shared routes keep
  the answer they have without this family: `POST /v1/wallet/destination` answers 400 `DestinationUnrecognized` to EVM
  text, and `networks` of `GET /v1/wallet/config` lists the networks as `false`;
- the module of the sync service returns no jobs before it reads a variable, creates a provider client, opens a
  subscription, sets a timer or logs a line;
  `/health` and `/metrics` name nothing of it, and missing access data has no effect (section 5);
- the portfolio job and the matcher read no `evm_*` table. The tables exist and stay as they are;
- reading the portfolio and an open event stream write neither `last_requested_at` nor `asked_at` (section 7).

Each pull request tests both positions, and tests set the switches themselves (`test/wallet-families.fixtures.ts`,
`withSwitches`). None compares with a shipped value. For the sync service, the test of the off position fails on any
access to a variable, the network or the log.

ENS stays as it is (`walletLookups.ens`).

## 14. Not part of this

- Switching `evm` on in any environment, and a provider account or key.
- Swap, OpenCryptoPay, WalletConnect, bridges, contacts, savings, and the native exchange of FPS and WFPS. Section 9
  says how such a task sends its own contract calls through this outbox.
- Tokens or RPC servers of a customer; NFTs; every action but `transfer`, approvals included.
- Sponsored gas and smart accounts.
- Signing on the device (DFXswiss/packages) and the screens (DFXswiss/app). Signing has to accept the simulated chain
  ids outside Production.
