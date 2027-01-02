# Payment life cycle

wallet-api owns the life cycle of a DFX Web Wallet payment: it stores every prepared, signed and submitted payment
with its status, and that status is the single source of truth for whether a payment of a wallet is unresolved. The
client shows what this service returns and keeps no payment state of its own.

## States

```text
prepare ──> prepared ──submit──> queued ──node takes it──> broadcast ──block──> confirmed
               │                   │  │                       │  ^                 │
               │ released or       │  │ 24 h without          │  └──── reorg ──────┘
               │ superseded        │  v the node              v rebroadcast refused
               v                   │ failed                rejected
             ended                 │
               │ 24 h              v
               v               rejected
           deleted (404)

broadcast ──its cancelling replacement in a block──> replaced ──reorg takes that block──> broadcast
```

- `prepared`: `POST prepare` stored the payment (`bitcoin_prepared_payment`) and reserved its inputs for the account. It
  has no time limit: it can be confirmed and submitted however long its review is open. Only a payment the provider of
  OpenCryptoPay broadcasts has one, the provider's own ("OpenCryptoPay payments").
- `ended`: it was released or superseded before it was submitted, or another wallet account proved the key of one of its
  input addresses ("What ends a prepared payment"). Its inputs are free
  again. A submit answers 410 `PrepareExpired` with its `reason` for 24 hours, then the row is deleted and a submit
  answers 404 `PrepareNotFound`. This service sent nothing; when its own transaction is out all the same, it is kept and
  answered as sent ("What ends a prepared payment").
- `queued`: `POST submit` stored the signed transaction in the outbox (`btc_outgoing_transaction`); the broadcaster of
  the sync service has not had it accepted by the node yet. This is the **unresolved** payment. Submit answers it at once
  (202) and does not wait for the broadcaster; the client follows the status in `outgoing` of `POST account`, whose
  change the live account events announce.
- `broadcast`: the node accepted it. `confirmed`: it is in a block (back to `broadcast` after a reorg).
- `rejected`: the node refused it (for example because its inputs were spent elsewhere). `failed`: the node did not
  accept it within 24 hours. Both free its inputs; nothing was sent. Should the chain sync still see the transaction,
  the status follows the chain (`broadcast`, `confirmed`). A `broadcast` payment that is sent again becomes `rejected`
  only when it conflicts or is invalid, not when the lowest fee the node takes rose above its fee: other nodes may still
  hold it, so it stays `broadcast`, and only its inputs become free ("A broadcast payment below the node's lowest fee").
- `replaced` (feature `bitcoinCancel`, README.md "Cancel a payment"): a cancelling replacement of the payment (an outbox
  row with `replaces_txid`) is in a block. Final: the payment never reached its destination, the replacement spent its
  inputs and paid them back to the wallet. A reorg that takes the replacement's block away sets it back to
  `broadcast`. While the replacement is `broadcast` or `confirmed`, the payment is never sent again. Its own
  replacement is a payment of its own with these states. With the feature `bitcoinSpeedUp` (README.md "Speed up a
  transaction") a payment has versions: the payment and every row whose `replaces_txid` is the payment (its speed-ups
  and cancellations, all spending an input common to every version). A version becomes `replaced` once a newer version
  (queued later) is in a block, and is not sent again while a newer one is `broadcast` or `confirmed`; a version newer
  than the one in a block (a miner may take the payment or an older speed-up) ends `rejected` at once by the sync
  service (`superseded: …`), and until then wallet-api reads the version in a block as the live one (`currentTxid`,
  409 `PaymentAlreadyConfirmed`). The unconfirmed outputs of a version older than one that is queued, broadcast or
  confirmed, of any version while another version of the payment is confirmed, or of a `replaced` one, are gone with
  it: prepare does not offer them and submit queues no
  payment that spends one (410 `PrepareExpired`, reason `inputsSpent`), whatever the switches say. A new speed-up or
  cancellation ends every replacement of the payment prepared before and not submitted (its submit answers 410
  `PrepareExpired`, reason `superseded`); this holds for a cancellation prepared again whatever `bitcoinSpeedUp` says.

`prepared` and `ended` come from the prepare row; every later status is the outbox row's `status`, moved only by
the sync service from what the node and the chain show. A submitted prepare is never deleted, so its outbox row keeps
its `prepare_id` and its outcome can be read by the prepare id at any time (for a DFX Ultra payment through the Ultra
routes, see "Lost answers").

## What ends a prepared payment

Time never does: neither a clock of a device nor one of this service refuses a payment because its review was open for
long. The one exception is not this service's: a payment the provider of OpenCryptoPay broadcasts ends with the
provider's quote ("OpenCryptoPay payments"). `expires_at` of `bitcoin_prepared_payment` is only the end marker. While the payment is live it holds a fixed
instant in the far future (`PREPARE_EXPIRES_AT`, `9999-12-31T23:59:59.999Z`), which every prepare also answers as
`expiresAt`: that field is deprecated and carries no meaning; released clients compare it with the clock of the device
and refuse to sign without it. A rollback to an image that ends payments by time needs a step of its own
(docs/sync-service.md, "Rollback condition"). When the payment ends, `expires_at` becomes that moment and `end_reason`
says why:

| `end_reason`  | What ended it                                                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `released`    | `POST prepare/:prepareId/cancel`; a submit by the prepare id alone (409 `PaymentNotSubmitted`); the delete of its imported seed |
| `superseded`  | a newer prepare of the same account, by the table below                                                                         |
| `inputsSpent` | the 410 with this `reason`, below                                                                                               |
| `feeTooLow`   | the 410 with this `reason`, below                                                                                               |

The removal of a device account ends its unsubmitted payments as `released`, like the delete of an imported seed.
One end has no `end_reason`: another wallet account proved the key of one of the payment's input addresses, or the wallet
that had proved it was removed (README, "Hardware wallets"; `src/bitcoin/chain/device-account.ts`). Until the sync service
has stored that end, the payment is refused all the same, also to a submit by the prepare id alone, which then releases
nothing. The answer is 410 `PrepareExpired` without a `reason`, which tells the account nothing about the other one.

So the coins of a review that was left (a closed tab, a lost connection, another device) never stay blocked: the next
prepare ends the unsubmitted payment in the transaction that stores the new one, before it selects its coins. When the
new prepare is refused, that transaction rolls back and the older payment stays as it was.

| The next prepare                   | ends of the account's unsubmitted payments on this blockchain                                                         |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `POST prepare`                     | every single-key one that spends from one of its `addresses` (also a cancellation, a speed-up or a child)             |
| `POST prepare` with `importId`     | every single-key one that spends from that device account                                                             |
| a cancellation                     | every cancellation and speed-up of the same payment                                                                   |
| a speed-up of an outgoing payment  | every cancellation and speed-up of the same payment, and every single-key one that spends from one of its `addresses` |
| a child of an incoming transaction | every child of the same transaction, and every single-key one that spends from one of its `addresses`                 |
| `prepare` of a DFX Ultra account   | every one of the same Ultra account                                                                                   |
| any prepare, at 20 live ones       | the oldest ones of the account (every blockchain and kind), until the new one is the 20th                             |

The cap of 20 live prepared payments (`MAX_LIVE_PREPARES`) bounds the rows of an account and refuses nothing.

What is live, and so what counts toward the cap, reserves coins or can still be ended, is decided by the database clock
at the statement that decides it, after the request has its locks, never by the start of its transaction: a payment that
ended while the request waited is over. The first end is final: a row that has an `end_reason` is ended by nothing else,
so its reason and its time stay (`STATEMENT_TIME` and `canEnd` in `src/bitcoin/bitcoin-send.store.ts`).

A live payment can still lose what it needs. Three moments check that, each with the same checks
(`BitcoinSendService.unsendable`):

- `POST prepare/:prepareId/check`, which a client asks before the device signs;
- `POST prepare/:prepareId/confirm/begin`, the same moment while the feature `transactionPasskeyConfirmation` is on;
- `submit` (of the Bitcoin and of the Ultra routes), binding, under the spend lock of the blockchain.

They refuse with 410 `PrepareExpired` and `reason`:

- `released`, `superseded`: the payment ended, as above. A row that ended without a recorded cause has no `reason`, nor
  has one whose key another account proved, nor a payment of OpenCryptoPay whose quote ended.
- `inputsSpent`: an input is spent or gone as far as this service's database knows: a transaction in the mempool spends
  it (also one of another wallet with the same seed), a `queued` or `broadcast` payment of any account reserves it, it is
  no longer among the unspent outputs of an address the sync service has in step, or it is an output of an out-of-date
  version of a payment.
- `feeTooLow`: a replacement pays no more than the version it replaces, or the fee is below the lowest one the node
  relays ("The lowest fee the node relays"). That today's recommendation is higher is no reason.

They refuse with 409 `AccountSyncPending`, as prepare does, while an address the payment spends from is not synced: its
watch expired while the review was open (docs/sync-service.md), a reorg has it read again, or its last sync failed. The
outputs of such an address are missing or old, and missing data is no proof that a coin is unspent. The request asks the
sync service to watch these addresses again, so the same request passes once they are synced, or answers `inputsSpent`
when the coin is gone (409 `TooManyAddresses` when the account cannot ask for them, as at prepare). It waits at most
100 ms for each lock of that request (`CHECK_LOCK_TIMEOUT_MS`): when another request of the account holds one longer, the
answer is the same 409 and the next call asks again. The coins of the
payment a cancellation or speed-up replaces need no such proof while that payment is `queued` or `broadcast`: it has
them itself. A coin a speed-up adds does.

They refuse with 503 `ChainSyncStale`, by the bounds of prepare, while the chain data as a whole is not current: the sync
service stored no chain tip in the last 60 seconds, or its index is more than 2 blocks behind its node. An address in
step with an old tip proves no more than one that is not synced. The refusal is about the data and never about the age
of the payment: the same request passes with the next tip. It comes before `inputsSpent`, so old data invites nobody to
prepare again, and never for a payment that was submitted or whose transaction is out, which is answered as such.

**A 410 ends the payment.** Its sentence tells the customer to start a new payment, and that one can spend entirely other
coins, so nothing else would keep both from being made: a signed submit that arrives late, or is sent again, would succeed
once the lowest fee fell or the coin was back after a reorg. So each of the three, and the `submit` of OpenCryptoPay and of
its recovery, stores the end with its `reason` in the transaction that decided the 410, under the locks of `submit`, and
answers only once that is committed (`BitcoinSendService.endRefused`). Before it ends the payment it reads once more
whether its transaction is out; if it is, that is the answer and nothing ends. Every later request for the payment gets
the same 410 with the same `reason`, also when the cause is gone, and its coins are free. The check ends it too, although
it is asked before the device signs: an earlier attempt can have signed the payment, and the answer invites the same new
payment. A cause that passes costs one more prepare, which shows the customer what changed.

Every refusal that passes by itself ends nothing and advises no new payment: after 409 `AccountSyncPending` and 503
`ChainSyncStale` nothing is queued, the payment stays prepared, and the same request passes later. A cancellation, a speed-up and a child are also refused with the codes of their own rules
(README.md, "Cancel a payment", "Speed up a transaction"), and an account with a `queued` payment with 409
`PaymentUnresolved` (below).

The node can still refuse a payment these checks let through. When it never took the payment before, 422
`BroadcastRejected` names the cause it gave, where that is certain:

- `feeTooLow`: `min relay fee not met` or `mempool min fee not met`, or, for a cancellation or speed-up,
  `insufficient fee` (too little above the version it replaces). Nothing was sent, and a payment with a higher fee can
  spend the coins.
- `inputsSpent`: `txn-mempool-conflict`, or `insufficient fee` for a payment that replaces none: the node's mempool has
  another transaction that spends the same coins. This payment was not sent. Its coins are no longer reserved by it, but
  they belong to that other transaction: a higher fee is no advice, and prepare leaves them out once the chain sync
  sees it.

When the node had taken the payment before and refuses it now, the `reason` is `refusedAfterSent`, whatever it says:
other nodes may still hold the payment, so the answer does not say that nothing was sent and invites no new one. Every
other refusal has no `reason`.

A client prepares again on a 410, on a 404 and after a release, so none is answered for a payment that may be out:

- A submitted payment is answered with its own row before any of these checks: by `submit` with its status, by `check` and
  `confirm/begin` with 409 `PrepareAlreadySubmitted`. A 410 is only answered under the spend lock (`check`,
  `confirm/begin` and the Ultra `combine` repeat a refusal of their snapshot there), so a parallel submit, of this or of
  another prepared payment of the same transaction, is always seen. These three, and the decision that the quote
  of an OpenCryptoPay payment ended, queue nothing, so they wait at most 100 ms for each of the two locks
  (`CHECK_LOCK_TIMEOUT_MS`), then answer 503 `SpendLockBusy` and end nothing.
- The signed transaction of an unsubmitted payment can be sent outside of this service, or through another prepared
  payment with the same txid. One rule says how far a transaction got through any prepared payment
  (`SpendTransaction.outState`): the chain sync has it in the mempool or in a block, or the outbox has it `queued`,
  `broadcast`, `confirmed`, `replaced`, or `rejected` after the node had taken it. `submit`, `check`, `confirm/begin` and
  the Ultra `submit` read it before every other check of an unsubmitted payment, live or ended, and it is read before a
  release and before the 404 of a payment that was deleted while the request waited. In every state but the last,
  `submit` then queues nothing and answers how far it got, also by the prepare id alone: 200 `broadcast`, or 202
  `queued` while an outbox row of another prepared payment only has it queued and the node has not taken it. `check` and
  `confirm/begin` answer 409 `PrepareAlreadySubmitted`, and so does `cancel`; `combine` combines. `rejected` after the
  node had taken it stops none of the first four before their other checks (`sentState`): a live payment is checked and
  queued as usual, because the same transaction can be sent again and cannot pay twice. It only replaces a 410 or 404,
  and a release is refused for it (below). When the node refuses the queued one without ever
  having taken it, nothing was sent, and the ended payment answers 410 again.
- So a transaction that is queued, out, in a block or replaced never gets a second outbox row. The node could refuse the
  second one at once, and its 422 would invite a new payment while the first one can still be in a block. A payment that
  has such a row all the same, refused or failed, answers how far the transaction got through the other one.
- When the node took the transaction and refused it later, other nodes may still hold it. The other prepared payments of
  it answer what the submitted one answers, 422 `BroadcastRejected`, never 410. One that is still live can be sent, and
  what passes by itself (`AccountSyncPending`, `ChainSyncStale`) stays the answer for it. Once the transaction is out
  again, through a later prepared payment or as the chain sync sees it, they all answer that instead, also one that was
  marked submitted meanwhile (below) and the submitted one whose own row was refused.
- A payment submitted through another prepared payment can be sped up or cancelled. While the replacement is `queued` or
  `broadcast`, the answer stays 200 `broadcast`. Once it is in a block, the transaction is `replaced`, and every prepared
  payment of it answers what the submitted one answers: 409 `PaymentSpedUp` with `replacedBy` (the payment was made) or
  409 `PaymentCancelled` (`BitcoinSendStore.endedOutgoing`).
- Nor does such a payment turn into a 404 `PrepareNotFound` 24 hours after its end: while its transaction is out the row
  is not deleted, and once that is final (it, or a replacement of it, is in a block, or the node refused it after it had
  taken it) the row is marked submitted and kept for good. While another prepared payment of the account for the same
  transaction is live, so it can still be paid, or was submitted, that one answers for it ("The same payment prepared
  again"). The delete decides this under the spend lock that every submit holds until it commits. Only a transaction that
  is first seen, or prepared again, after every row of it was deleted cannot be named any more.
- Known limit: that mark is final. The row has no outbox row of its own whose status could follow the chain, so after a
  reorg that takes the transaction out of its block for good, for example because another one spends its coins, `submit`
  still answers 200 `broadcast` and `check` 409 `PrepareAlreadySubmitted`. The history of the account shows what the chain has.
  This errs on the side of not paying twice, and its coins are not reserved by the row.

Nobody pays twice for it. A live prepared payment reserves its coins against the other prepares of the same account
only, not against another account, which could otherwise block the coins of an address nobody has spent from with a
payment it cannot sign. When two prepared payments share a coin, only one is queued: every submit of the blockchain
holds the same spend lock and reads whether its coins are spent, `queued` payments included, before it queues.

### The lowest fee the node relays

The sync service reads this rate from its node and stores it with the time of the read (`btc_relay_fee`). The node sends
no event when the rate changes, so every run of the tip job starts a read, unless an earlier one is still open: at the
start, after every (re)connect to the Electrum server, with every new block header, and otherwise every 5 seconds
(`SYNC_BITCOIN_TIP_INTERVAL_SECONDS`; [sync-service.md](sync-service.md#process)). The job does not wait for it. The three checks read the stored row in the transaction that judges the
payment (`SpendTransaction.relayFeeRate`): they ask nobody and wait for nothing. What they do with it:

- It was read at most 60 seconds ago (`MAX_TIP_AGE_MS`), the normal case: 410 `feeTooLow` when the fee is below it.
  `submit` counts it for the size of the signed transaction, the two checks before it for the smallest size that
  transaction can have. So a fee at the edge can pass the check before the signature and be refused by the submit.
- It is older, because the reads have failed since: they refuse nothing for the fee, as the node may ask less by now.
- There is none: the sync service never read one (an older image, or electrs whose node login may not call
  `getnetworkinfo`), or the node gives none (`rate` is null). They refuse nothing for the fee.

The age is counted by the database clock, from the moment the answer of the node arrived at the sync service (also when
its write had to wait) to the moment wallet-api reads the row, also after a wait for locks. The bound is the one of
the chain tip, which the three checks apply before this one (503 `ChainSyncStale`, above). So a rate that refuses a
payment is never older than 60 seconds, and normally not much older than one interval of the tip job. A read that the
server does not answer ends after 30 seconds and stores nothing; the age of the stored rate goes on meanwhile.

The backstop, without such a rate and when a full mempool asks for more than it (no source of the sync service
reports that), is the node itself:

- It never took the payment before: it refuses it at the broadcast without sending it. The answer is 422
  `BroadcastRejected` with `feeTooLow`, and the coins are free for a payment with a higher fee.
- It had taken the payment before: the payment stays `broadcast`, and its coins are free for one that outbids it
  ("A broadcast payment below the node's lowest fee").

No other value stands in for one that is old or missing, because each could refuse a payment the node takes. 0.1 sat/vB
is the lowest rate this service prepares at, so as a bound it refuses nothing; 1 sat/vB is above what the node relays;
an estimate says how fast a payment gets into a block and not whether it is relayed.

### The same payment prepared again

A payment prepared again with the same coins, outputs and fee is the same transaction, with the same txid: always with
amount `max`, often with change. Each prepare answers a new id and ends the one before. An account must not store rows
without a bound that way, and no earlier id may lose its truthful answer. So the ids carry the relation themselves
(`src/bitcoin/prepare-kin.ts`): the prepared payments of one account and one transaction share the first 80 bits of
their id, and any row of them that is left answers for an id whose row was deleted. Of the ended ones the account keeps
the 5 newest per transaction (`MAX_ENDED_PREPARES_PER_TRANSACTION`); the next prepare deletes the ones beyond.

Once the transaction is `queued`, out, in a block or replaced, it is not prepared again: every prepare that built exactly
this transaction (a payment, a speed-up, a cancellation, a child, DFX Ultra) stores nothing, ends no earlier payment and
answers 409 `PaymentUnresolved` with the `prepareId` of the payment that sent it, whose `submit` by that id says how far
it got. Without a `prepareId` it was sent through another account or outside of this service. Another fee, amount or
destination is another transaction and is prepared.

While the transaction is only `queued`, the answer asks to wait, as for every queued payment. Once it was sent, waiting
may never end: a payment the node refuses only for its fee stays `broadcast` (below). The answer then has `reason`
`alreadySent`, `retryable: false` and no `Retry-After`. Its sentence says that the payment is out and names only a
speed-up and a cancellation: they spend every coin of the payment, so at most one of them and the payment can be in a
block. No answer suggests a new payment in place of one that is out, and none suggests a higher fee for it: a new
payment chooses its coins afresh, and once a larger coin arrived it can spend entirely other ones, so both would be
made. The same holds for the other sentences about a payment that is out: a cancellation, a speed-up or a recovery that
was not sent says, whatever its `reason`, that the payment it was to replace may still be confirmed
(`REPLACEMENT_NOT_SENT`), and a payment the node refuses after it had taken it answers 422 `BroadcastRejected` with
`reason` `refusedAfterSent`.

Known limit: a different payment the customer orders, also one to the same recipient with another fee, is a second
payment and is prepared, as with every payment made while an earlier one is unconfirmed. Both can be in a block, unless
they happen to share a coin.

What the id of a payment that was never submitted itself answers after it ended:

| Its transaction                                                     | Its row is stored                             | Its row was deleted, another one of the transaction is left |
| ------------------------------------------------------------------- | --------------------------------------------- | ----------------------------------------------------------- |
| nowhere                                                             | 410 `PrepareExpired` with its `reason`        | 410 `PrepareExpired` without a `reason`                     |
| `queued`, `broadcast`, in a block or replaced, whoever submitted it | `submit` its status, `check` and `cancel` 409 | the same                                                    |
| refused after the node had taken it                                 | `submit` 422 `BroadcastRejected`, others 409  | the same                                                    |
| refused by the node at once, or never taken: nothing was sent       | 410 `PrepareExpired`                          | the same                                                    |

404 `PrepareNotFound` comes only when no row of the transaction is left: then none was submitted and none is live, so
nothing was sent and nobody can send it through this service. No ended id ever accepts a submit again, also while a newer
one of the same transaction is live.

The delete runs in the background, once an hour in each instance, and never in a request: a prepare holds the spend lock
for its own work alone. It decides 100 payments per transaction (`PREPARE_SWEEP_BATCH`) and gives the lock back between
two of them. A payment it has to keep (its transaction waits for a block) is looked at again a day later: `expires_at`
then says when it was looked at last.

## A broadcast payment below the node's lowest fee

A payment the node accepted can drop out of its mempool when that is full, and the node can then refuse to take it back
only because its lowest fee rose above the payment's (`min relay fee not met`, `mempool min fee not met`). It was sent,
other nodes and miners may still hold it, and a block may still take it, so it is not `rejected`: a customer who then
paid again with other coins could pay twice. The sync service keeps it `broadcast`, sends it again every 10 minutes,
writes the node's answer to `last_error` of the outbox row and logs `transaction not broadcast`.

Its inputs stay reserved while the node has it. They are free for a new payment while all of this holds
(`src/bitcoin/in-flight.ts`), for a single-key payment and one of a DFX Ultra account alike:

- the node's last answer is one of the two refusals above;
- the chain sync has the payment in neither the mempool nor a block;
- it is the newest version of the payment (its speed-ups and cancellations) that is `queued` or `broadcast`. The sync
  service sends only that one again, so its answer decides for every version;
- every version that is `queued` or `broadcast` spends the input. One that only a speed-up added stays reserved until the
  speed-up ends: the sync service then sends the version before it again, and a payment that spent only the added input
  would not conflict with that one;
- every other payment that is `queued` or `broadcast` and shares an input with it spends the input too. When a new payment
  took a freed input, added another one and is refused for its fee as well, only the shared input is free: a third
  payment that spent only the added one would not conflict with the first, and both could be in a block;
- no provider broadcasts it ("OpenCryptoPay payments").

So no customer is locked out of the coins of the payment, and no switch and no action is needed. Nobody pays twice
through these inputs: a payment that spends one of them conflicts with every version of the old payment that can be
sent, so at most one of them all can be in a block. The same payment again is not a new one: it is answered as the one
that is out ("The same payment prepared again").

The node checks the fee of a payment before its conflicts. So the old one stays `broadcast` while its fee is below the
lowest one, also when the node has the new one. It ends `rejected` once the node refuses it as a conflict (its fee is
high enough again) or because the new one, in a block, spent its inputs. When a block takes the old one after all, the
new one ends `rejected`. When the node takes the old one back first, `last_error` is cleared, its inputs are reserved
again, and a payment prepared with them meanwhile answers 410 `PrepareExpired` with `inputsSpent`, before the device signs
and at its submit.

### A cancellation or a recovery below the node's lowest fee

A cancellation, and the transaction that takes the coins of an OpenCryptoPay payment back, can get stuck the same way: it
stays `broadcast`, and no other one was prepared beside it. So it can be outbid while the first two conditions above hold
(the node's last answer is only its lowest fee; the chain sync has the transaction in neither the mempool nor a block) and
no `queued` or `broadcast` payment spends its output, which would end with it (`stuckSql` in
`src/bitcoin/bitcoin-send.store.ts`):

| Stuck                                                    | What can be prepared                                  | What its fee must be                                                                                                                                                                       |
| -------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| a cancellation                                           | another cancellation (`outgoing/:txid/cancel`)        | the service prices it above the stuck one                                                                                                                                                  |
| a cancellation                                           | a speed-up of the payment (`outgoing/:txid/speed-up`) | above the stuck one; a lower rate answers 422 `FeeRateTooLow` with `min`                                                                                                                   |
| the transaction that takes an OpenCryptoPay payment back | another one (`recover/prepare`)                       | above the stuck one; a lower rate answers 422 `FeeRateOutOfRange` with `min`, because the device accepts no fee above the rate it asked for except what replacing the payment itself costs |

Nobody pays twice and nothing is paid that was cancelled: each of them spends every input of the payment, so of the
payment, the stuck one and the new one at most one can be in a block. Above the stuck one means what a node asks of a
replacement (BIP 125): its fee plus 0.1 sat/vB for the new size, and a higher rate. A node that still holds the stuck one
then takes the new one in its place. The conditions are checked again under the locks of `submit`: once the node took the
stuck one back, or a block has it, the new one is refused (409 `CancelPending`, 409 `OpenCryptoPayNotRecoverable`, or the
code of a payment that ended). The sync service sends only the newest version again. In the account the stuck
cancellation stays `pending` with `cancellable: true`; once a speed-up outbid it, it is `failed`.

An open wallet learns at once that the inputs are free or reserved (`GET /v1/wallet/events`, kind `chain`): the trigger
on the outbox sends the event when `last_error` begins or ends to name one of the two refusals, not at each attempt
(migration `1799562480000-PreparedPaymentNoTimeLimit`), and the address sync sends it when the chain sync sees the
payment in the mempool, in a block, or gone.

Known limit: an imported wallet cannot be deleted while such a payment of it is `broadcast` (409
`ImportedSeedPaymentPending` or `WalletPaymentPending`), although its inputs are free. The delete takes the watched
addresses of the wallet with it, and only through them does the chain sync see whether a block took the payment after
all; without them its status could stay wrong for good, `broadcast` or even `rejected` for a payment that was made. The
way out is a speed-up or a cancellation of it, which spends its coins. Once that is in a block and the old payment has
ended `replaced`, the wallet can be deleted. It can be as well once a block took the old payment.

Two things follow that a customer can see. The account view does not name this state: the payment looks like any other
unconfirmed one, and a payment to somebody else that takes its inputs ends it. And a customer who pays the same recipient
again with other inputs pays twice, as with any unconfirmed payment; that is why it stays `broadcast` and is not called
refused. A speed-up (feature `bitcoinSpeedUp`) sends the same payment with a higher fee, and a cancellation (feature
`bitcoinCancel`) pays the inputs back; both work as before and never take an input twice.

## Unresolved payments

Of the DFX clients only wallet-api broadcasts, except for an OpenCryptoPay payment, which only its provider does (below),
and both only transactions wallet-api received: a payment wallet-api never received is not on chain unless its signed
transaction was sent by other means ("What ends a prepared payment"), and every status but `queued` is known to the
service. While an account has a `queued` payment on a blockchain:

- `POST prepare` answers 409 `PaymentUnresolved` with the queued payment's `prepareId` (and `Retry-After: 5`), and with
  `openCryptoPayId` when it belongs to an OpenCryptoPay payment; the bank sale and the Bitcoin deposit of a swap
  (README.md, "Swap") prepare through the same route.
- `POST submit` of another prepared payment answers the same. A repeat submit of the queued payment itself answers its
  status.
- `POST account` names it in `unresolvedPayment`, and so does `POST /v1/wallet/ultra/:blockchain/account`.

The queued payment may belong to any wallet of the account: the DFX Web Wallet's own wallet, an imported seed or a DFX Ultra account,
whose `prepare` and `submit` (`/v1/wallet/ultra/:blockchain/`) refuse the same way. The refusal is
account-wide on purpose: it is decided before the selected inputs say which wallet a payment spends from, and it can
only refuse too much, never too little. So `unresolvedPayment` is the same in the view of every wallet of the account,
while `outgoing` lists the payments of the wallet the view answers (for a bound device account also the live prepared
ones, `status` `prepared`; they block nothing).

Both checks run under the spend lock of the blockchain, which every submit holds while it queues, so two requests can
never both pass. Once the node accepted the payment, a further payment is a legitimate second payment and is not
refused, unless it is exactly the same transaction ("The same payment prepared again").

Revoking a passkey and signing in with another passkey are not refused while a payment is queued: the outbox row holds
the signed transaction and belongs to the wallet account, not to a session or a passkey, and the broadcaster needs no
key to send it. Revoking a passkey ends the account's sessions (401 `SessionInvalid`), and the payment still goes
out unchanged: the sync service moves it to `broadcast` and on. Today `register/finish` creates one wallet account per
passkey, so signing in with another passkey reaches another account, whose payments neither see nor wait for this
one. Should an account hold several passkeys, a login with another of them is a new session of the same account and
reads the payment in `unresolvedPayment`.

## OpenCryptoPay payments

An OpenCryptoPay payment over Bitcoin (feature `openCryptoPay`, README.md "OpenCryptoPay") is an outbox row with
`handover_until`, 15 seconds before the provider's quote ends. The sync service hands it to the provider, which broadcasts it; the
broadcaster never sends it. The states above mean for it:

- `queued`: not handed over yet, or handed over without a known outcome (`handover_sent_at` set). Its inputs stay reserved.
  It is handed over again only until `handover_until`. The 24 hours of `failed` do not apply to it. It counts as the
  account's unresolved payment for one hour after its last hand-over; then it holds back only its own inputs and every
  payment of the same link.
- `broadcast`: the provider answered with its txid, or the chain sync saw it in the mempool.
- `rejected`: the provider refused it before it sent anything, or never got it before the quote ended. Nothing was sent.
- `replaced`: the transaction that takes the coins back (`recover/prepare`, from one hour after the last hand-over while
  `queued`, from 14 days after it while `broadcast` and neither in the mempool nor in a block) is in a block. Until one of the two is, the payment can still arrive; both spend the same inputs, so never both do.

It can be neither cancelled nor sped up.

Before its submit it is a prepared payment like every other ("What ends a prepared payment"), with two differences:

- It has a time limit, because the provider sets one: after `handover_until` the provider takes no transaction for the
  quote. That time is its `expires_at` and the `expiresAt` of its prepare from the start. Then `submit` answers 410
  `OpenCryptoPayExpired`, and `check` and `confirm/begin` 410 `PrepareExpired` without a `reason`. `renew` gets a new quote.
  That 410 of `submit` is given under its locks too (`BitcoinSendService.refuseQuoteEnded`): an attempt that queued the
  payment meanwhile is answered with its status, and so is a payment whose transaction is out. One that ended with a
  `reason` before its quote did keeps answering 410 `PrepareExpired` with it.
- `check` and `confirm/begin` also refuse it with 409 `OpenCryptoPayUnresolved`, as its submit does, once the same payment
  was paid another way.

The transaction that takes the coins back is a prepared payment without a time limit. The three checks refuse it with 409
`OpenCryptoPayNotRecoverable` once the payment was found or was handed over again, whatever the feature `bitcoinCancel`
says. While one is `queued`, `broadcast` or in a block no other one is prepared, unless the node refuses it only for its
fee ("A cancellation or a recovery below the node's lowest fee").

## Lost answers

A client that still holds the signed transaction submits it again: the same signed transaction is never sent twice,
because the outbox holds one row per prepared payment. A client that lost it (a reload, a new login) submits the
prepare id alone (`{ "prepareId": … }` without `transactionHex` and `psbt`): the answer is the stored outcome
(200 `broadcast`/`confirmed`, 202 `queued`, 422 `BroadcastRejected`, 502 `BroadcastFailed`, 409 `PaymentCancelled` or
`PaymentSpedUp` for a `replaced` payment), or 409 `PaymentNotSubmitted` when wallet-api never received the signed transaction, 410
`PrepareExpired` when it ended before, or 404 `PrepareNotFound`. How long ago the payment was prepared or submitted
changes none of these answers.

This holds for the DFX Web Wallet's own wallet and the imported seeds. `POST /v1/wallet/bitcoin/:blockchain/submit` does not find a
DFX Ultra payment: its prepare id answers 404 `PrepareNotFound` there whether it was sent or not, so a 404 of that
route says nothing about an Ultra payment. The status of an Ultra payment is in `outgoing` (a final one for 7 days)
and `unresolvedPayment` of `POST /v1/wallet/ultra/:blockchain/account`; a client that still holds the complete PSBT submits it again to the Ultra
`submit`, which answers the queued row's status.

With the feature `transactionPasskeyConfirmation` (README.md, "Transaction confirmation") a signed submit that queues
the payment carries the confirmation of exactly this prepared payment. A lost answer needs no second ceremony:
a repeat of a queued payment and a submit by the prepare id alone answer before the confirmation is checked, and a
signed submit that never reached wallet-api is sent again with the same confirmation, which is used up only in the
database transaction that queues the payment. A retry that is sent while the earlier attempt is still running and
finds the confirmation used up by that attempt, which queued the payment meanwhile, is answered like a repeat of the
queued payment, not refused. A payment whose transaction is out although it was never submitted here is answered 200
`broadcast` (202 `queued` while another prepared payment only has it queued, 409 `PaymentSpedUp` or `PaymentCancelled`
once a replacement of it is in a block) without a confirmation, on the Bitcoin and on the Ultra routes. A submit refused for its confirmation (403 `TransactionConfirmationRequired`, 400
`TransactionConfirmationInvalid`) queued nothing.

409 `PaymentNotSubmitted` stays true: a signed submit of the same payment may still be on its way, so the answer is
given under the spend lock and ends the prepared payment (`released`). A signed submit that arrives later
answers 410 `PrepareExpired` and sends nothing, and the payment's inputs are free for the next payment. Had the signed
submit been queued first, the answer is its status instead.

A submit of a payment that is not queued yet waits for the spend lock of its blockchain, which the prepares and submits
of every account share. So that one account cannot ask for that lock without a bound (for example by submitting the id
of an ended prepared payment again and again), `POST submit` has a budget of 30 requests per account and minute in
each running instance; beyond it the answer is 429 `SubmitRateLimited` before any database read, and nothing is
queued. A client sends a few submits per payment, so a person does not reach it. `POST prepare/:prepareId/check` has a
budget of its own of the same size, with the same answer.

## Refusals

The codes these routes raise themselves are in a catalog (`src/common/wallet-error-catalog.ts`). A catalogued code
answers `{ statusCode, code, message, userMessage, retryable }` on every route that raises it: `message` stays the
code (released clients compare it), `userMessage` is a sentence meant for the user, and `retryable` says whether the
same request can succeed when it is sent again (with `Retry-After` where the wait is known). The client shows
`userMessage`, offers a retry only when `retryable` is true, and never shows a code. Codes of every route that the
catalog does not hold (`BadRequest`, `PayloadTooLarge`, `SessionRequired`, `SessionInvalid`, `WalletFamilyDisabled`,
`WalletFeatureDisabled`) answer without `userMessage` and `retryable`; `POST prepare` answers `WalletFeatureDisabled`
for `bip32Derivation: true` while the feature `hardwareWallets` is off. `POST prepare/:prepareId/cancel` answers its codes the same way:
`PrepareNotFound`, and `PrepareAlreadySubmitted` for a payment that was submitted, or whose transaction is out, and is
never released. A refusal with
a `reason` (`PrepareExpired`, `BroadcastRejected`, `PaymentUnresolved`) answers the sentence of that reason as
`userMessage`, or for a cancellation, a speed-up or a recovery that was not sent the one of `REPLACEMENT_NOT_SENT`.

## Receive addresses

`POST account` with `receiveAddresses` (the device's BIP-84 receive addresses from index 0) runs the gap-limit scan
the device ran: the service watches only the addresses up to 5 unused ones after the last used one the account sees,
answers their account, and names `receiveIndex`, `receiveAddress` and `receiveAddressReused`. Addresses beyond that
window are not stored, not watched and not counted, so the sync service watches as many addresses as before; the
service never receives an account key and cannot derive further addresses.
