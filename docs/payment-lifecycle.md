# Payment life cycle

wallet-api owns the life cycle of a DFX Web Wallet payment: it stores every prepared, signed and submitted payment
with its status, and that status is the single source of truth for whether a payment of a wallet is unresolved. The
client shows what this service returns and keeps no payment state of its own.

## States

```text
prepare ──> prepared ──submit──> queued ──node takes it──> broadcast ──block──> confirmed
               │                   │  │                       │  ^                 │
               │ 10 min, cancel,   │  │ 24 h without          │  └──── reorg ──────┘
               │ PaymentNotSubmitted v the node              v rebroadcast refused
               v                   │ failed                rejected
            expired                │
               │ 24 h              v
               v               rejected
           deleted (404)

broadcast ──its cancelling replacement in a block──> replaced ──reorg takes that block──> broadcast
```

- `prepared`: `POST prepare` stored the payment (`bitcoin_prepared_payment`) and reserved its inputs for 10 minutes.
- `expired`: it was not submitted within 10 minutes, or a submit by its prepare id alone answered 409
  `PaymentNotSubmitted` and ended it (see "Lost answers"), or it was cancelled (`POST prepare/:prepareId/cancel`), or
  a new prepare of the account from one of its input addresses replaced it (a single-key payment only, whichever
  coins that prepare selects; README, `POST prepare`), or its imported seed was deleted, or another wallet account
  proved the key of one of its input addresses (README, "Hardware wallets"). Its inputs are free again. A
  submit answers 410 `PrepareExpired` for 24 hours, then the row is deleted and a submit answers 404
  `PrepareNotFound`. Nothing was sent.
- `queued`: `POST submit` stored the signed transaction in the outbox (`btc_outgoing_transaction`); the broadcaster of
  the sync service has not had it accepted by the node yet. This is the **unresolved** payment. Submit answers it at once
  (202) and does not wait for the broadcaster; the client follows the status in `outgoing` of `POST account`, whose
  change the live account events announce.
- `broadcast`: the node accepted it. `confirmed`: it is in a block (back to `broadcast` after a reorg).
- `rejected`: the node refused it (for example because its inputs were spent elsewhere). `failed`: the node did not
  accept it within 24 hours. Both free its inputs; nothing was sent. Should the chain sync still see the transaction,
  the status follows the chain (`broadcast`, `confirmed`).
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
  payment that spends one (410 `PrepareExpired`), whatever the switches say; a speed-up is refused while a payment of
  the account prepared on an output of the payment waits for its submit (409 `PaymentSpentOnward`). A new speed-up or
  cancellation ends every replacement of the payment prepared before and not submitted (its submit answers 410
  `PrepareExpired`), and the ended one no longer counts toward the cap of live prepares; this holds for a cancellation
  prepared again whatever `bitcoinSpeedUp` says.

`prepared` and `expired` come from the prepare row; every later status is the outbox row's `status`, moved only by
the sync service from what the node and the chain show. A submitted prepare is never deleted, so its outbox row keeps
its `prepare_id` and its outcome can be read by the prepare id at any time (for a DFX Ultra payment through the Ultra
routes, see "Lost answers").

## Unresolved payments

Only wallet-api broadcasts, except for an OpenCryptoPay payment, which only its provider does (below), and both only
transactions wallet-api received: a payment wallet-api never received cannot be on chain, and every status but `queued`
is known to the service. While an account has a `queued` payment on a blockchain:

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
refused.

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

An OpenCryptoPay payment on an EVM network is a version of the EVM outbox (`evm_outgoing_transaction`) with
`handover_until`, and follows the states of [evm-foundation.md](evm-foundation.md): `queued` until the provider answers
(nonce and funds reserved), `accepted` once it answered with a transaction id, `rejected` after a refusal that proves
that nothing was sent or, at the end of the quote, when it was never handed over before. Until a block has a version
of its nonce it is the account's unresolved payment of that network, also once it is `accepted`: nothing is queued
behind a nonce this service cannot fill itself. The EVM broadcaster never sends it. It cannot be sped up; the existing
cancellation at the same nonce (`POST /v1/wallet/evm/:network/payments/:prepareId/cancel`) takes the nonce back, from
one hour after the last hand-over while the outcome is unknown, from one hour after the sync service first found an
accepted transaction at no node and in no block (and has found it so since), and from 14 days after the hand-over of
an accepted one a node shows. Either the payment or the cancellation is mined, never both.

## Lost answers

A client that still holds the signed transaction submits it again: the same signed transaction is never sent twice,
because the outbox holds one row per prepared payment. A client that lost it (a reload, a new login) submits the
prepare id alone (`{ "prepareId": … }` without `transactionHex` and `psbt`): the answer is the stored outcome
(200 `broadcast`/`confirmed`, 202 `queued`, 422 `BroadcastRejected`, 502 `BroadcastFailed`, 409 `PaymentCancelled`
for a `replaced` payment), or 409 `PaymentNotSubmitted` when wallet-api never received the signed transaction, 410
`PrepareExpired`, or 404 `PrepareNotFound`.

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
queued payment, not refused. A submit refused for its confirmation (403 `TransactionConfirmationRequired`, 400
`TransactionConfirmationInvalid`) queued nothing.

409 `PaymentNotSubmitted` stays true: a signed submit of the same payment may still be on its way, so the answer is
given under the spend lock and ends the prepared payment (`expires_at` = now). A signed submit that arrives later
answers 410 `PrepareExpired` and sends nothing, and the payment's inputs are free for the next payment. Had the signed
submit been queued first, the answer is its status instead.

A submit of a payment that is not queued yet waits for the spend lock of its blockchain, which the prepares and submits
of every account share. So that one account cannot ask for that lock without a bound (for example by submitting the id
of an expired prepared payment again and again), `POST submit` has a budget of 30 requests per account and minute in
each running instance; beyond it the answer is 429 `SubmitRateLimited` before any database read, and nothing is
queued. A client sends a few submits per payment, so a person does not reach it.

## Refusals

The codes these routes raise themselves are in a catalog (`src/common/wallet-error-catalog.ts`). A catalogued code
answers `{ statusCode, code, message, userMessage, retryable }` on every route that raises it: `message` stays the
code (released clients compare it), `userMessage` is a sentence meant for the user, and `retryable` says whether the
same request can succeed when it is sent again (with `Retry-After` where the wait is known). The client shows
`userMessage`, offers a retry only when `retryable` is true, and never shows a code. Codes of every route that the
catalog does not hold (`BadRequest`, `PayloadTooLarge`, `SessionRequired`, `SessionInvalid`, `WalletFamilyDisabled`,
`WalletFeatureDisabled`) answer without `userMessage` and `retryable`; `POST prepare` answers `WalletFeatureDisabled`
for `bip32Derivation: true` while the feature `hardwareWallets` is off. `POST prepare/:prepareId/cancel` answers its codes the same way:
`PrepareNotFound`, and `PrepareAlreadySubmitted` for a payment that was submitted and is never released.

## Receive addresses

`POST account` with `receiveAddresses` (the device's BIP-84 receive addresses from index 0) runs the gap-limit scan
the device ran: the service watches only the addresses up to 5 unused ones after the last used one the account sees,
answers their account, and names `receiveIndex`, `receiveAddress` and `receiveAddressReused`. Addresses beyond that
window are not stored, not watched and not counted, so the sync service watches as many addresses as before; the
service never receives an account key and cannot derive further addresses.
