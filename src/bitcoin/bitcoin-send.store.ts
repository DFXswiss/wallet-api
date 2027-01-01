import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { DataSource, EntityManager, QueryFailedError } from 'typeorm';
import { walletError } from '../common/wallet-error';
import { UsableConfirmation, useTransactionConfirmation } from '../passkey/transaction-confirmation-use';
import { readSnapshot } from '../database/read-snapshot';
import {
  BitcoinPreparedInput,
  BitcoinPreparedOutput,
  PrepareEndReason,
} from '../entities/bitcoin-prepared-payment.entity';
import { PaymentSwap, storedSwap } from '../swap/payment-swap';
import { BitcoinSale, storedSale } from './bitcoin-sale';
import {
  MAX_ENDED_PREPARES_PER_TRANSACTION,
  MAX_LIVE_PREPARES,
  MAX_PAYMENT_VERSIONS,
  PREPARE_EXPIRES_AT,
  PREPARE_RETENTION_MS,
  PREPARE_SWEEP_BATCH,
  PREPARE_SWEEP_INTERVAL_MS,
  RELAY_FEE_VALID_MS,
  RELAY_FEE_WAIT_MS,
  SPEND_LOCK_TIMEOUT_MS,
} from './bitcoin-limits';
import { requestWatchedAddresses } from './chain/chain.store';
import { BELOW_NODE_MINIMUM } from './fee-estimates';
import type { StoredDerivation } from './hardware-wallet';
import { inFlightSql, reservedInFlightSql } from './in-flight';
import {
  OpenCryptoPayKey,
  handoverPays,
  lockOpenCryptoPay,
  sparkSendPays,
} from '../open-crypto-pay/open-crypto-pay-guard';
import type { MempoolAncestor } from './package-fee';
import { forgottenPrepare, forgottenPrepareSql, nextOfKinSql, sameKinSql } from './prepare-kin';
import { inputTxidsOf, MAX_PREVIOUS_TRANSACTION_BYTES, parseRawTransaction } from './raw-transaction';
import { RelayFeeAnswers } from './relay-fee-answers';
import { ASK_RELAY_FEE, READ_RELAY_FEE, RELAY_FEE_REQUEST_CHANNEL } from './relay-fee-request';

/** SQLSTATE of a lock wait that ran past `lock_timeout`. */
const LOCK_NOT_AVAILABLE = '55P03';

/** Whether a statement failed because a lock was not free within the time of {@link setLockTimeout}. */
const isLockTimeout = (error: unknown): boolean =>
  error instanceof QueryFailedError && (error.driverError as { code?: string }).code === LOCK_NOT_AVAILABLE;

/** Lets every later statement of the transaction of `manager` wait at most `waitMs` for each lock. */
async function setLockTimeout(manager: EntityManager, waitMs: number): Promise<void> {
  await manager.query(`SELECT set_config('lock_timeout', $1, true)`, [`${waitMs}ms`]);
}

/** Advisory lock of the prepared payments of one wallet account (what ends them, and the cap of live prepares). */
export const BITCOIN_PREPARE_ADVISORY_LOCK = 481201003;

/** Advisory lock of the spendable outputs of one blockchain: prepare reserves and submit queues under it. */
export const BITCOIN_SPEND_ADVISORY_LOCK = 481201006;

/** The channel the broadcaster of the sync service listens on; the payload is the blockchain. */
export const OUTGOING_CHANNEL = 'btc_outgoing';

/**
 * `replaced`: a cancelling replacement of the payment (feature `bitcoinCancel`), or a newer speed-up of it (feature
 * `bitcoinSpeedUp`), is in a block.
 */
export type OutgoingStatus = 'queued' | 'broadcast' | 'rejected' | 'failed' | 'confirmed' | 'replaced';

/** The kind of a replacement (`replaces_txid` set): a cancellation, or a speed-up of the payment. */
export type ReplacementKind = 'cancel' | 'speedUp';

/** The chain tip the sync service keeps, with its age by the database clock. */
export type ChainTip = { height: number; nodeHeight: number | null; ageMs: number };

/** The fee estimates of the sync service (target blocks to sat/vB), with their age by the database clock. */
export type StoredFeeEstimates = { estimates: Record<string, number>; ageMs: number };

/**
 * The lowest fee rate the node relays (sat/vB), read from it for one request ({@link BitcoinSendStore.relayFeeNow}).
 * `judges`: whether it still does, {@link RELAY_FEE_VALID_MS} after the question at most.
 */
export type RelayFee = { rate: number; judges: () => boolean };

export type WatchedStatus = 'pending' | 'synced' | 'error';

/**
 * An output of a watched address that no live prepare of the account and no queued or broadcast transaction spends.
 */
export type SpendableOutput = {
  txid: string;
  vout: number;
  value: number;
  address: string;
  blockHeight: number | null;
  /** Bytes of the stored previous transaction (without witness); 0 when it is not stored. */
  previousBytes: number;
};

export type PreparedRow = {
  id: string;
  walletAccountId: string;
  blockchain: string;
  txid: string;
  inputs: BitcoinPreparedInput[];
  outputs: BitcoinPreparedOutput[];
  amount: string;
  fee: string;
  submittedAt: Date | null;
  /**
   * False once the payment ended (`expires_at` is then the time of its end); never because time passed, but for one with
   * `handoverUntil`.
   */
  live: boolean;
  /** Why it ended; null while it is live or when no cause was recorded. */
  endReason: PrepareEndReason | null;
  /** Whether it is a payment of a DFX Ultra account (`multisig_descriptor_id`). */
  multisig: boolean;
  /** The payment a prepared replacement cancels (feature `bitcoinCancel`); null for an ordinary payment. */
  replacesTxid?: string | null;
  /** With `replacesTxid`: whether it cancels the payment or speeds it up (feature `bitcoinSpeedUp`). */
  replacementKind?: ReplacementKind | null;
  /** The unconfirmed incoming transaction a prepared child pays for (feature `bitcoinSpeedUp`); null otherwise. */
  parentTxid?: string | null;
  /** The OpenCryptoPay payment it pays or takes back (feature `openCryptoPay`); null otherwise. */
  openCryptoPayId?: string | null;
  /** Set when the provider broadcasts it, never this service: the time until which it may be handed over. */
  handoverUntil?: Date | null;
  /** Its own row was deleted; read from another prepared payment of the same transaction (`prepare-kin.ts`). */
  forgotten?: true;
};

export type NewPrepared = {
  walletAccountId: string;
  blockchain: string;
  txid: string;
  psbt: string;
  inputs: BitcoinPreparedInput[];
  outputs: BitcoinPreparedOutput[];
  amount: number;
  fee: number;
  feeRate: number;
  /** The txid of the account's payment this prepared replacement cancels; absent for an ordinary payment. */
  replacesTxid?: string;
  /** With `replacesTxid`: `speedUp` for a speed-up; absent for a cancellation. */
  replacementKind?: ReplacementKind;
  /** The unconfirmed incoming transaction this prepared child pays for; absent otherwise. */
  parentTxid?: string;
  /** The DFX sale this payment pays (README.md "Sales"); absent for an ordinary payment. */
  sale?: BitcoinSale;
  /** The swap through DFX whose deposit this payment pays (README.md "Swap"); absent for every other payment. */
  swap?: PaymentSwap;
  /** The OpenCryptoPay payment it pays or takes back; absent otherwise. */
  openCryptoPayId?: string;
  /**
   * With `openCryptoPayId`: the provider broadcasts it and may get it until then, which is when it ends; absent for one
   * that takes it back.
   */
  handoverUntil?: Date;
};

export type PreparedRecord = { id: string };

export type NewOutgoing = {
  blockchain: string;
  txid: string;
  prepareId: string;
  walletAccountId: string;
  rawHex: string;
  inputs: BitcoinPreparedInput[];
  amount: number;
  fee: number;
  destination: string;
};

export type OutgoingRow = {
  txid: string;
  prepareId: string | null;
  status: OutgoingStatus;
  attempts: number;
  lastError: string | null;
  amount: string;
  fee: string;
  destination: string;
  createdAt: Date;
  broadcastAt: Date | null;
  confirmedAt: Date | null;
  blockHeight: number | null;
  /** The payment this row cancels (a replacement), or null. Absent when the query does not read it (DFX Ultra). */
  replacesTxid?: string | null;
  /** The newest cancelling replacement of this payment: its txid, status, fee, refund, and node reason, or nulls. */
  cancelTxid?: string | null;
  cancelStatus?: OutgoingStatus | null;
  cancelFee?: string | null;
  cancelAmount?: string | null;
  cancelError?: string | null;
  /** That replacement is stuck ({@link stuckSql}), or a newer speed-up outbid it: then it does not stand in the way. */
  cancelStuck?: boolean;
  cancelOutdated?: boolean;
  /**
   * Another queued or broadcast payment of the blockchain spends an output of this one (or of its live speed-up,
   * `currentTxid`).
   */
  hasDescendant?: boolean;
  /**
   * A mempool transaction the sync service stored spends an output of its live version ({@link spentOnwardSql}; feature
   * `bitcoinSpeedUp`): read by `outgoingOfAccount` with `speedUp`, true only for a broadcast payment (not a
   * replacement); absent otherwise.
   */
  spentOnward?: boolean;
  /** With `replacesTxid`: `cancel` or `speedUp`; null for a payment (feature `bitcoinSpeedUp`). */
  replacementKind?: ReplacementKind | null;
  /** A child that pays for this unconfirmed incoming transaction (feature `bitcoinSpeedUp`), or null. */
  parentTxid?: string | null;
  /**
   * The live version ({@link LIVE_SPEED_UP_JOIN}): its speed-up in a block; else, while no version is in a block, its
   * newest speed-up that is queued or broadcast; else this row itself.
   */
  currentTxid?: string;
  currentStatus?: OutgoingStatus;
  /** A newer version of the same payment that is in a block (what made this row `replaced`), with its kind. */
  replacedByTxid?: string | null;
  replacedByKind?: ReplacementKind | null;
  /** The signed transaction of a broadcast payment (not of a replacement), to read whether it signals BIP 125. */
  signalHex?: string | null;
  /**
   * A broadcast payment (not a replacement) only: its versions a speed-up builds on ({@link versionCountSql}; feature
   * `bitcoinSpeedUp`), at most {@link MAX_PAYMENT_VERSIONS} + 1; null otherwise.
   */
  versionCount?: number | null;
  /** The stored `sale` of the row (README.md "Sales"), read with {@link storedSale}; absent where not read (Ultra). */
  sale?: unknown;
  /** The stored `swap` of the row (README.md "Swap"), read with {@link storedSwap}; absent where not read (Ultra). */
  swap?: unknown;
  /** The provider of an OpenCryptoPay payment broadcasts it, not this service; absent where not read (Ultra). */
  handover?: boolean;
  /** The OpenCryptoPay payment it pays or whose coins it takes back, or null; absent where not read (Ultra). */
  openCryptoPayId?: string | null;
};

/**
 * How long an OpenCryptoPay payment whose hand-over stayed without a known outcome blocks: from its last hand-over on,
 * no other payment of the account is taken for this long, and only then the wallet may take the coins back.
 */
export const HANDOVER_SETTLE_SQL = `interval '1 hour'`;

/**
 * How long after its last hand-over a payment the provider accepted, or that was in the mempool, may be taken back once
 * neither the mempool nor a block of the chain sync has it any more. The merchant counts on it, so an hour the chain sync
 * does not see it says little; 336 hours is how long a node keeps a transaction in its mempool by default (Bitcoin
 * Core). The provider is not asked, as its API has no public read of a quote's outcome (README.md, "OpenCryptoPay"), so
 * this proves no drop there; without an end the coins would stay reserved for good.
 */
export const HANDOVER_ACCEPTED_SETTLE_SQL = `interval '14 days'`;

/** An OpenCryptoPay payment handed to the provider, read before its coins are taken back. */
export type HandedOver = {
  txid: string;
  rawHex: string;
  inputs: BitcoinPreparedInput[];
  amount: string;
  fee: string;
  /** From when on the coins may be taken back; null while they may not be ({@link recoverableAtSql}). */
  recoverableAt: Date | null;
  /** {@link recoverableAt} has passed by the database clock. */
  recoverable: boolean;
  /**
   * The fee and the signed transaction of the newest one that takes the coins back while that is stuck
   * ({@link stuckSql}): the next one must outbid it. Null without one.
   */
  stuckFee: string | null;
  stuckRawHex: string | null;
};

/**
 * A payment of the account read for its cancellation or speed-up, with its live version ({@link LIVE_SPEED_UP_JOIN}:
 * its speed-up in a block, else its newest speed-up that is queued or broadcast, else the payment): `rawHex`, `inputs`,
 * `fee` and `changeAddress` are the live version's, the other fields the payment's.
 */
export type CancelCandidate = {
  txid: string;
  status: OutgoingStatus;
  rawHex: string;
  inputs: BitcoinPreparedInput[];
  amount: string;
  fee: string;
  replacesTxid: string | null;
  cancelStatus: OutgoingStatus | null;
  /** As of {@link OutgoingRow}. */
  cancelStuck: boolean;
  cancelOutdated: boolean;
  /**
   * The fee and the signed transaction of its cancellation while that is stuck and no newer speed-up outbid it: the next
   * version must outbid it. Null otherwise.
   */
  stuckFee: string | null;
  stuckRawHex: string | null;
  hasDescendant: boolean;
  /**
   * A mempool transaction the sync service stored spends an output of its live version ({@link spentOnwardSql}): a
   * speed-up would evict it. Read by `lockOutgoing` with `speedUp`, absent otherwise.
   */
  spentOnward?: boolean;
  /** A live, unsubmitted prepared replacement of it exists (other than the one named to `lockOutgoing`). */
  cancelPrepared: boolean;
  /** The change address of its prepared payment, when it had change. */
  changeAddress: string | null;
  /** The prepared payment of the payment (null for a row older than the kept prepared payments). */
  prepareId?: string | null;
  destination?: string;
  /** The signed payment itself (not its live version): whether it signals BIP 125. */
  paymentRawHex?: string;
  replacementKind?: ReplacementKind | null;
  currentTxid?: string;
  currentStatus?: OutgoingStatus;
  /** The provider of an OpenCryptoPay payment broadcasts it: only its own routes take it back. */
  handover?: boolean;
};

/** A stored transaction a child would pay for (feature `bitcoinSpeedUp`). */
export type ParentTransaction = {
  status: 'mempool' | 'confirmed' | 'dropped';
  blockHeight: number | null;
  /** Without witness, as the sync service stores it. */
  rawHex: string;
};

/** An output of a parent at one of the wallet's addresses; `taken` when it is spent or reserved by a payment. */
export type ParentOutput = {
  txid: string;
  vout: number;
  value: number;
  address: string;
  taken: boolean;
};

/**
 * SQL: the wallet of the account `account` an address spends from, as text ('' for the passkey wallet; `blockchain`,
 * `account`, and `address` are SQL expressions). An address the account's own descriptor derives belongs to that
 * descriptor's wallet: the passkey wallet or the imported seed. Otherwise a fixed address of a private-key wallet of
 * the account (`account_wallet_address`, README "Wallets") belongs to that wallet (its id, which is the id of its
 * encrypted secret). Any other address spends for the passkey wallet, as before: also one another account's descriptor
 * derives, and one of a watch-only wallet, which has no key here and so never blocks a payment of the wallet that holds
 * the key. The subqueries' aliases (`sw_*`) are used nowhere else.
 */
export const spendWallet = (blockchain: string, account: string, address: string) => `COALESCE(
  (SELECT COALESCE(sw_d."encrypted_secret_id"::text, '')
   FROM "btc_watched_address" sw_w JOIN "btc_wallet_descriptor" sw_d ON sw_d."id" = sw_w."descriptor_id"
   WHERE sw_w."blockchain" = ${blockchain} AND sw_w."address" = ${address} AND sw_d."wallet_account_id" = ${account}::uuid),
  (SELECT sw_a."id"::text
   FROM "account_wallet_address" sw_f JOIN "account_wallet" sw_a ON sw_a."id" = sw_f."wallet_id"
   WHERE sw_f."blockchain" = ${blockchain} AND sw_f."address" = ${address}
     AND sw_f."wallet_account_id" = ${account}::uuid AND sw_a."kind" = 'private-key'),
  '')`;

/**
 * SQL: whether another queued or broadcast payment of the blockchain spends an output of the outbox row `alias` or of
 * its live speed-up `s` (a replacement of it would evict that payment too). A speed-up spends the payment's inputs, not
 * its outputs, so it is no such payment.
 */
const hasDescendantSql = (alias: string) => `EXISTS (
  SELECT 1 FROM "btc_outgoing_transaction" d, jsonb_array_elements(d."inputs") di
  WHERE d."blockchain" = ${alias}."blockchain" AND d."status" IN ('queued', 'broadcast')
    AND di->>'txid' IN (${alias}."txid", s."txid"))`;

/**
 * The most unconfirmed transactions all statements of {@link SpendTransaction.mempoolAncestorsOfEach} read together
 * for the history of `account` (feature `bitcoinSpeedUp`), shared by all its rows, served row by row at each level.
 * Confirmed and unknown inputs do not count. A row whose walk needs one that does not fit is not finished: it says
 * `AncestryUnknown` when no earlier refusal applies (`ParentReplaced` and `OutputAlreadySpent` come first), or
 * `TooManyUnconfirmedAncestors` when what it found already exceeds the limits.
 */
export const MAX_WALK_UNCONFIRMED = 250;

/**
 * The most hex characters of unconfirmed transactions all statements of {@link SpendTransaction.mempoolAncestorsOfEach}
 * read together for `account` (125 kB of transactions), shared by all its rows, served row by row at each level. A row
 * whose walk needs one that does not fit is not finished: it says `AncestryUnknown` when no earlier refusal applies
 * (`ParentReplaced` and `OutputAlreadySpent` come first), or `TooManyUnconfirmedAncestors` when what it found already
 * exceeds the limits.
 */
export const MAX_WALK_HEX_CHARS = 250_000;

/**
 * The most txids all statements of {@link SpendTransaction.mempoolAncestorsOfEach} look up together for `account`,
 * confirmed and unknown inputs included (one primary-key lookup each), shared by all its rows in row order: 100 rows of
 * up to 14 confirmed or unknown inputs each. A row whose walk needs more is not finished: it says `AncestryUnknown`
 * when no earlier refusal applies (`ParentReplaced` and `OutputAlreadySpent` come first), or
 * `TooManyUnconfirmedAncestors` when what it found already exceeds the limits.
 */
export const MAX_WALK_LOOKUPS = 1_500;

/**
 * SQL: whether an output of the live version of the outbox row `alias` (its live speed-up `s`, else the row itself)
 * that the sync service stores (`btc_utxo`) has `spent_by_txid`: a stored mempool transaction spends it, also one sent
 * outside this service, which {@link hasDescendantSql} does not see. A speed-up would evict that transaction (feature
 * `bitcoinSpeedUp`).
 */
const spentOnwardSql = (alias: string) => `EXISTS (
  SELECT 1 FROM "btc_utxo" su
  WHERE su."blockchain" = ${alias}."blockchain" AND su."txid" = COALESCE(s."txid", ${alias}."txid")
    AND su."spent_by_txid" IS NOT NULL)`;

/**
 * SQL: whether the transaction `txid` of the blockchain `blockchain` (SQL expressions) is an out-of-date version of a
 * payment of the outbox: `replaced`; older than a version of the same payment that is queued, broadcast or confirmed
 * (a cancellation or speed-up of the payment, or a newer speed-up; the order of REPLACED_BY_JOIN); or any other version
 * of the same payment is confirmed (the payment itself or an older speed-up in a block: a newer version conflicts with
 * it and can never be in a block). Its outputs are gone once that version is in the mempool or a block, so a payment
 * that spends one would be refused by the node. A version in a block (its outbox row `confirmed`, or its stored
 * transaction in a block), the live version, and a transaction that is no version of a payment are never out of date.
 * This guards every payment, also while the switches `bitcoinCancel` and `bitcoinSpeedUp` are off: a replacement queued
 * while one was on has the same effect.
 */
const staleVersionSql = (blockchain: string, txid: string) => `(EXISTS (
    SELECT 1 FROM "btc_outgoing_transaction" sv
    WHERE sv."blockchain" = ${blockchain} AND sv."txid" = ${txid}
      AND (sv."status" = 'replaced' OR EXISTS (
        SELECT 1 FROM "btc_outgoing_transaction" sn
        WHERE sn."blockchain" = sv."blockchain" AND sn."wallet_account_id" = sv."wallet_account_id"
          AND sn."replaces_txid" = COALESCE(sv."replaces_txid", sv."txid") AND sn."txid" <> sv."txid"
          AND sn."status" IN ('queued', 'broadcast', 'confirmed')
          AND (sv."replaces_txid" IS NULL OR (sn."created_at", sn."id") > (sv."created_at", sv."id"))) OR EXISTS (
        SELECT 1 FROM "btc_outgoing_transaction" sk
        WHERE sk."blockchain" = sv."blockchain" AND sk."wallet_account_id" = sv."wallet_account_id"
          AND sk."status" = 'confirmed'
          AND (sk."replaces_txid" = COALESCE(sv."replaces_txid", sv."txid") OR sk."txid" = sv."replaces_txid"))))
  AND NOT EXISTS (
    SELECT 1 FROM "btc_outgoing_transaction" sc
    WHERE sc."blockchain" = ${blockchain} AND sc."txid" = ${txid} AND sc."status" = 'confirmed')
  AND NOT EXISTS (
    SELECT 1 FROM "btc_transaction" st
    WHERE st."blockchain" = ${blockchain} AND st."txid" = ${txid} AND st."block_height" IS NOT NULL))`;

/**
 * SQL: the number of versions of the payment `alias` a speed-up builds on, as the outgoing speed-up reads them
 * (`paymentSpeedUps`, then `versionChain`): the payment plus its speed-ups ({@link speedUpVersionRows}), a txid stored
 * twice counted once, read up to {@link MAX_PAYMENT_VERSIONS} speed-ups. Above {@link MAX_PAYMENT_VERSIONS} versions
 * the route refuses (feature `bitcoinSpeedUp`). Read through the index of `replaces_txid`.
 */
const versionCountSql = (alias: string) => `(1 + (
  SELECT count(*)::int FROM (
    SELECT DISTINCT v."txid" FROM "btc_outgoing_transaction" v
    WHERE ${speedUpVersionRows('v', `${alias}."blockchain"`, `${alias}."wallet_account_id"`, `${alias}."txid"`)}
    LIMIT ${MAX_PAYMENT_VERSIONS}) vc))`;

/**
 * SQL condition: the outbox row `alias` is a speed-up of the account `account` of the payment `payment` on `blockchain`
 * (SQL expressions) that is or was a version of it in the mempool or a block: queued, broadcast, confirmed or
 * `replaced`, never one the node refused or that failed, never a cancellation, never a DFX Ultra row.
 */
function speedUpVersionRows(alias: string, blockchain: string, account: string, payment: string): string {
  return `${alias}."blockchain" = ${blockchain} AND ${alias}."wallet_account_id" = ${account}
    AND ${alias}."replaces_txid" = ${payment} AND ${alias}."replacement_kind" = 'speedUp'
    AND ${alias}."multisig_descriptor_id" IS NULL
    AND ${alias}."status" IN ('queued', 'broadcast', 'confirmed', 'replaced')`;
}

/**
 * SQL: whether the replacement `alias` of `blockchain` (an SQL expression) is stuck: it is `broadcast`, the node refuses
 * it only for its fee (`last_error`, {@link BELOW_NODE_MINIMUM}), and the chain sync has it in neither the mempool nor a
 * block, the conditions under which `inFlightSql` frees the coins of a payment. It can only be outbid, by another
 * transaction of the same coins, so that at most one of them is in a block. Not while a queued or broadcast payment
 * spends its output: outbidding it would end that payment; once the node refuses that one for its missing input, it no
 * longer counts. Never null. The transactions are counted, as the planner could turn an EXISTS into a scan of them all.
 */
const stuckSql = (alias: string, blockchain: string) => `CASE
  WHEN ${alias}."status" = 'broadcast' AND COALESCE(${alias}."last_error" ~* '${BELOW_NODE_MINIMUM}', false)
  THEN (SELECT count(*) FROM "btc_transaction" kt
      WHERE kt."blockchain" = ${blockchain} AND kt."txid" = ${alias}."txid" AND kt."status" IN ('mempool', 'confirmed')) = 0
    AND NOT EXISTS (SELECT 1 FROM "btc_outgoing_transaction" kd, jsonb_array_elements(kd."inputs") ki
      WHERE kd."blockchain" = ${blockchain} AND kd."status" IN ('queued', 'broadcast')
        AND ki->>'txid' = ${alias}."txid")
  ELSE false END`;

/**
 * SQL: `columns` of the transaction (`kr`) that takes the coins of the OpenCryptoPay payment `alias` back and decides
 * whether another one may: the one in a block, else the newest that is queued or broadcast (the sync service sends only
 * that one again). No row without one.
 */
const takenBackSql = (alias: string, columns: string) => `(SELECT ${columns} FROM "btc_outgoing_transaction" kr
  WHERE kr."blockchain" = ${alias}."blockchain" AND kr."replaces_txid" = ${alias}."txid"
    AND kr."status" IN ('queued', 'broadcast', 'confirmed')
  ORDER BY (kr."status" = 'confirmed') DESC, kr."created_at" DESC, kr."id" DESC LIMIT 1)`;

/**
 * SQL: from when on the coins of the OpenCryptoPay payment of the outbox row `alias` may be taken back, null while they
 * may not be: it was handed over, neither the mempool nor a block has it as far as the chain sync knows, and no
 * transaction that takes them back is queued, broadcast or in a block, unless it is stuck ({@link stuckSql}): then the
 * coins can be taken back again at a higher fee. {@link HANDOVER_SETTLE_SQL} after the last hand-over while its outcome is
 * not known, {@link HANDOVER_ACCEPTED_SETTLE_SQL} once it was accepted. One that was never handed over needs none: it ends
 * `rejected` and frees its coins.
 */
export const recoverableAtSql = (alias: string) => `CASE
  WHEN ${alias}."handover_sent_at" IS NOT NULL AND ${alias}."status" IN ('queued', 'broadcast')
    AND NOT EXISTS (SELECT 1 FROM "btc_transaction" rt
      WHERE rt."blockchain" = ${alias}."blockchain" AND rt."txid" = ${alias}."txid" AND rt."status" IN ('mempool', 'confirmed'))
    AND COALESCE(${takenBackSql(alias, stuckSql('kr', `${alias}."blockchain"`))}, true)
  THEN ${alias}."handover_sent_at" + CASE ${alias}."status"
    WHEN 'queued' THEN ${HANDOVER_SETTLE_SQL} ELSE ${HANDOVER_ACCEPTED_SETTLE_SQL} END END`;

/** SQL: the kind of the replacement `alias`; a replacement without a stored kind is a cancellation. */
const replacementKindSql = (alias: string) =>
  `CASE WHEN ${alias}."replaces_txid" IS NOT NULL THEN COALESCE(${alias}."replacement_kind", 'cancel') END`;

/**
 * SQL: the cancelling replacement (`c`) of the outbox row `o` that decides its state, of the same account: the one in a
 * block, else the newest one that is queued or broadcast (a further one is queued only after a stuck one,
 * {@link stuckSql}, and outbids it), else the newest one (refused or failed). A speed-up (`replacement_kind` `speedUp`)
 * is none.
 */
const NEWEST_CANCEL_JOIN = `LEFT JOIN LATERAL (
  SELECT r."txid", r."status", r."fee", r."amount", r."last_error", r."raw_hex", r."created_at", r."id"
  FROM "btc_outgoing_transaction" r
  WHERE r."blockchain" = o."blockchain" AND r."replaces_txid" = o."txid" AND r."wallet_account_id" = o."wallet_account_id"
    AND COALESCE(r."replacement_kind", 'cancel') = 'cancel'
  ORDER BY (r."status" = 'confirmed') DESC, (r."status" IN ('queued', 'broadcast')) DESC, r."created_at" DESC,
    r."id" DESC LIMIT 1) c ON true`;

/**
 * SQL: the live speed-up (`s`) of the outbox row `o` (feature `bitcoinSpeedUp`): a version of the payment in a block
 * decides. Its speed-up of the same account that is confirmed, else, while no version of the payment is in a block
 * (the row itself `confirmed`, or a cancellation or speed-up of it `confirmed`), its newest speed-up that is queued or
 * broadcast. Without one, the row itself is the live version of the payment. A newer speed-up than the one in a block,
 * or any speed-up of a payment that is itself in a block or was cancelled, can never be in a block: it conflicts with
 * the version that is, and stays `broadcast` only until the sync service ends it (`rejected`).
 */
const LIVE_SPEED_UP_JOIN = `LEFT JOIN LATERAL (
  SELECT r."txid", r."status", r."prepare_id", r."raw_hex", r."inputs", r."fee", r."created_at", r."id"
  FROM "btc_outgoing_transaction" r
  WHERE r."blockchain" = o."blockchain" AND r."replaces_txid" = o."txid" AND r."wallet_account_id" = o."wallet_account_id"
    AND r."replacement_kind" = 'speedUp' AND r."status" IN ('queued', 'broadcast', 'confirmed')
    AND (r."status" = 'confirmed' OR (o."status" <> 'confirmed' AND NOT EXISTS (
      SELECT 1 FROM "btc_outgoing_transaction" rk
      WHERE rk."blockchain" = o."blockchain" AND rk."replaces_txid" = o."txid"
        AND rk."wallet_account_id" = o."wallet_account_id" AND rk."status" = 'confirmed')))
  ORDER BY r."created_at" DESC, r."id" DESC LIMIT 1) s ON true`;

/**
 * SQL: the newest version (`b`) of the same payment as `o` that is newer than `o` and in a block, with its kind: the
 * replacement that made `o` `replaced` (every version of a payment is the payment or a row whose `replaces_txid` is
 * the payment; the sync service applies the same rule, src/sync/bitcoin/outgoing-store.ts).
 */
const REPLACED_BY_JOIN = `LEFT JOIN LATERAL (
  SELECT r."txid", COALESCE(r."replacement_kind", 'cancel') AS "kind" FROM "btc_outgoing_transaction" r
  WHERE r."blockchain" = o."blockchain" AND r."wallet_account_id" = o."wallet_account_id" AND r."status" = 'confirmed'
    AND r."replaces_txid" = COALESCE(o."replaces_txid", o."txid") AND r."txid" <> o."txid"
    AND (o."replaces_txid" IS NULL OR (r."created_at", r."id") > (o."created_at", o."id"))
  ORDER BY r."created_at" DESC, r."id" DESC LIMIT 1) b ON true`;

/**
 * The outbox (`o`) with the newest cancelling replacement of each row (`c`), its live speed-up (`s`), and the newer
 * version that replaced it (`b`).
 */
const OUTGOING_FROM = `"btc_outgoing_transaction" o ${NEWEST_CANCEL_JOIN} ${LIVE_SPEED_UP_JOIN} ${REPLACED_BY_JOIN}`;

/** SQL: whether the cancellation `c` is stuck, and whether the live speed-up `s` is newer, so that it outbid `c`. */
const CANCEL_STUCK = stuckSql('c', 'o."blockchain"');
const CANCEL_OUTDATED = `COALESCE(c."status" = 'broadcast' AND (s."created_at", s."id") > (c."created_at", c."id"), false)`;

const OUTGOING_COLUMNS = `o."txid", o."prepare_id" AS "prepareId", o."status", o."attempts", o."last_error" AS "lastError",
  o."amount", o."fee", o."destination", o."created_at" AS "createdAt", o."broadcast_at" AS "broadcastAt",
  o."confirmed_at" AS "confirmedAt", o."block_height" AS "blockHeight", o."replaces_txid" AS "replacesTxid",
  c."txid" AS "cancelTxid", c."status" AS "cancelStatus", c."fee" AS "cancelFee", c."amount" AS "cancelAmount",
  c."last_error" AS "cancelError", ${CANCEL_STUCK} AS "cancelStuck", ${CANCEL_OUTDATED} AS "cancelOutdated",
  ${hasDescendantSql('o')} AS "hasDescendant",
  ${replacementKindSql('o')} AS "replacementKind", o."parent_txid" AS "parentTxid",
  COALESCE(s."txid", o."txid") AS "currentTxid", COALESCE(s."status", o."status") AS "currentStatus",
  b."txid" AS "replacedByTxid", b."kind" AS "replacedByKind",
  CASE WHEN o."replaces_txid" IS NULL AND o."status" = 'broadcast' THEN o."raw_hex" END AS "signalHex",
  CASE WHEN o."replaces_txid" IS NULL AND o."status" = 'broadcast' THEN ${versionCountSql('o')} END AS "versionCount",
  o."sale", o."swap", o."handover_until" IS NOT NULL AS "handover", o."open_crypto_pay_id" AS "openCryptoPayId"`;

/**
 * Feature `bitcoinSpeedUp`: the column `spentOnward` ({@link spentOnwardSql}) for the rows where `condition` holds
 * (false for the others), added to a read only with `speedUp`; without it the read is the one without the column.
 */
const spentOnwardColumn = (speedUp: boolean, condition: string) =>
  speedUp ? `, CASE WHEN ${condition} THEN ${spentOnwardSql('o')} ELSE false END AS "spentOnward"` : '';

/**
 * SQL: the moment of the statement, by which every statement decides whether a prepared payment is live, and which it
 * writes as the end of one. Never `now()`: that is the start of the transaction, before it waited for its locks, so a
 * payment another transaction ended meanwhile would still count as live, be ended a second time with another reason, and
 * take a place of the cap. As a subquery it is read once per statement and the partial index on `expires_at` serves it.
 */
const STATEMENT_TIME = '(SELECT clock_timestamp())';

/**
 * SQL: what ends the prepared payments a statement finds (`alias` with its dot), and the condition of each of them. One
 * that has a reason keeps its first one, also when a statement waited for the row of it: the condition is read again on
 * the row as it is then.
 */
const endNow = (reason: string) => `"expires_at" = ${STATEMENT_TIME}, "end_reason" = ${reason}`;
const canEnd = (alias = '') =>
  `${alias}"submitted_at" IS NULL AND ${alias}"end_reason" IS NULL AND ${alias}"expires_at" > ${STATEMENT_TIME}`;

// `expires_at` is the end marker: the far future (`PREPARE_EXPIRES_AT`) while the payment is live, else the time it
// ended; for a payment the provider of OpenCryptoPay broadcasts it is the end of the hand-over from the start. `live` is
// read at the moment of the read: a submit whose transaction began before another one ended the prepare (`endPrepared`, a
// delete of its import) and that gets the lock after it must see the prepare as ended.
const PREPARED_COLUMNS = `"id", "wallet_account_id" AS "walletAccountId", "blockchain", "txid", "inputs", "outputs",
  "amount", "fee", "submitted_at" AS "submittedAt", "expires_at" > clock_timestamp() AS "live",
  "end_reason" AS "endReason", "multisig_descriptor_id" IS NOT NULL AS "multisig", "replaces_txid" AS "replacesTxid",
  CASE WHEN "replaces_txid" IS NOT NULL THEN COALESCE("replacement_kind", 'cancel') END AS "replacementKind",
  "parent_txid" AS "parentTxid", "open_crypto_pay_id" AS "openCryptoPayId", "handover_until" AS "handoverUntil"`;

/** SQL of `queue`: the purpose `column` of the prepared payment `$3`, or for a speed-up that of the payment it speeds up. */
const purposeSql = (
  column: 'sale' | 'swap',
) => `(SELECT COALESCE(p."${column}", CASE WHEN p."replacement_kind" = 'speedUp' THEN (
            SELECT r."${column}" FROM "btc_outgoing_transaction" r
            WHERE r."blockchain" = p."blockchain" AND r."wallet_account_id" = p."wallet_account_id"
              AND r."txid" = p."replaces_txid"
            ORDER BY r."created_at" LIMIT 1) END)
          FROM "bitcoin_prepared_payment" p WHERE p."id" = $3)`;

/** Anything that runs SQL: the data source or the manager of one transaction. */
type Runner = Pick<EntityManager, 'query'>;

/**
 * The account's prepared payment `id` whose row was deleted, from another row of the same transaction (`prepare-kin.ts`):
 * ended, without a recorded cause. Undefined when a row has the id (of another account or blockchain, or of a kind the
 * caller does not answer), or none of its kin is left.
 */
async function forgottenPrepareOn(
  runner: Runner,
  id: string,
  walletAccountId: string,
  blockchain: string,
): Promise<PreparedRow | undefined> {
  const [kin]: PreparedRow[] = await runner.query(
    `SELECT ${PREPARED_COLUMNS} FROM "bitcoin_prepared_payment"
     WHERE ${forgottenPrepareSql} AND "wallet_account_id" = $2 AND "blockchain" = $3 LIMIT 1`,
    [id, walletAccountId, blockchain],
  );
  return forgottenPrepare(id, kin);
}

/**
 * SQL: how far the transaction `txid` of `blockchain` (two SQL expressions) got through any prepared payment of any
 * account, or outside of this service. The one rule for every answer that would invite a client to pay again (410, 404,
 * a release) and for every delete of a prepared payment:
 *
 * - `confirmed`: the chain sync has it in a block, or an outbox row of it is `confirmed`; also when no outbox row says
 *   anything and a prepared payment of it is marked submitted without one (sent before the outbox existed, or marked by
 *   {@link sweepEndedPrepares} once it was in a block);
 * - `broadcast`: it is in the mempool, or an outbox row of it is `broadcast`;
 * - `queued`: an outbox row has it, the node has not taken it yet;
 * - `replaced`: a speed-up or cancellation of it is in a block;
 * - `rejected`: the node took it once and refused it later. Other nodes may still hold it;
 * - null: it is nowhere, as far as this database knows. An outbox row the node refused at once or never took (`rejected`
 *   without `broadcast_at`, `failed`) does not count: nothing was sent, and the same transaction may be queued again.
 *
 * One lookup by txid in each table, as aggregates or a first match with `LIMIT`: the planner could turn an EXISTS in a
 * statement over many rows into a scan of all transactions.
 */
const transactionStateSql = (blockchain: string, txid: string) => `(SELECT CASE
    WHEN c."confirmed" OR o."confirmed" THEN 'confirmed'
    WHEN c."mempool" OR o."broadcast" THEN 'broadcast'
    WHEN o."queued" THEN 'queued'
    WHEN o."replaced" THEN 'replaced'
    WHEN o."rejected" THEN 'rejected'
    WHEN (SELECT true FROM "bitcoin_prepared_payment" cp
          WHERE cp."blockchain" = ${blockchain} AND cp."txid" = ${txid} AND cp."submitted_at" IS NOT NULL
            AND (SELECT count(*) FROM "btc_outgoing_transaction" co WHERE co."prepare_id" = cp."id") = 0 LIMIT 1)
      THEN 'confirmed'
    END
  FROM (SELECT bool_or(ct."status" = 'confirmed') AS "confirmed", bool_or(ct."status" = 'mempool') AS "mempool"
        FROM "btc_transaction" ct WHERE ct."blockchain" = ${blockchain} AND ct."txid" = ${txid}) c,
       (SELECT bool_or(co."status" = 'confirmed') AS "confirmed", bool_or(co."status" = 'broadcast') AS "broadcast",
          bool_or(co."status" = 'queued') AS "queued", bool_or(co."status" = 'replaced') AS "replaced",
          bool_or(co."status" = 'rejected' AND co."broadcast_at" IS NOT NULL) AS "rejected"
        FROM "btc_outgoing_transaction" co WHERE co."blockchain" = ${blockchain} AND co."txid" = ${txid}) o)`;

/** SQL, the first part of a `WITH`: a prepared payment the account `$1` has of the transaction `$3` on `$2`, if any. */
const KIN_CTE = `"kin" AS (
  SELECT k."id" FROM "bitcoin_prepared_payment" k
  WHERE k."blockchain" = $2::text AND k."txid" = $3::text AND k."wallet_account_id" = $1::uuid LIMIT 1)`;

/** SQL: the id of the prepared payment that is stored now, of that kin (`prepare-kin.ts`). */
const NEW_PREPARE_ID = nextOfKinSql('(SELECT "id" FROM "kin")');

/**
 * Decides the {@link PREPARE_SWEEP_BATCH} unsubmitted prepared payments of the blockchain (of any account) that wait
 * longest since they ended {@link PREPARE_RETENTION_MS} ago or earlier, and answers how many it read: a full batch means
 * that more may wait. A live one stays however old it is. A submitted one stays: its outbox row keeps pointing at it
 * (`prepare_id`), so a submit by its `prepareId` answers its outcome at any time. Of the ended ones, by the first that
 * holds:
 *
 * - `delete`: another prepared payment of its kin (`prepare-kin.ts`) is live or was submitted. That row stays at least as
 *   long as the transaction can be sent through it, and answers for the deleted id;
 * - `mark`: how far the transaction got ({@link transactionStateSql}) is final: it, or a replacement of it, is in a block,
 *   or the node refused it after it had taken it. The payment is marked submitted: it is answered with that outcome for
 *   good and leaves the partial indexes, so no sweep reads it again;
 * - `keep`: the transaction waits for the node or a block, or another prepared payment of the account for it that is not
 *   of its kin (prepared before the ids had one) is live or was submitted. 404 `PrepareNotFound` would invite its client to
 *   pay again. It waits another {@link PREPARE_RETENTION_MS}: `expires_at` becomes a minute before this look, so the next
 *   sweeps do not read it, and its reason stays;
 * - `delete` otherwise: nothing was sent, and nobody can send it.
 *
 * So every row it reads leaves the front of the index it reads them from. For each one it reads the live prepared
 * payments of the account, {@link MAX_LIVE_PREPARES} at most, and first matches on the index of the transaction, never
 * the other ended ones.
 *
 * Call it under the spend lock of the blockchain only: every submit and every prepare holds that lock until it commits,
 * so one that commits at this moment is either seen here, or finds the row this sweep kept or deleted.
 */
async function sweepEndedPrepares(runner: Runner, blockchain: string): Promise<number> {
  const submitted = (kin: string) => `COALESCE((SELECT true FROM "bitcoin_prepared_payment" s
    WHERE s."blockchain" = p."blockchain" AND s."txid" = p."txid" AND s."submitted_at" IS NOT NULL
      AND s."wallet_account_id" = p."wallet_account_id"${kin} LIMIT 1), false)`;
  const [row] = await runner.query(
    `WITH "past" AS MATERIALIZED (
       SELECT e."id", e."wallet_account_id", e."blockchain", e."txid" FROM "bitcoin_prepared_payment" e
       WHERE e."blockchain" = $2 AND e."submitted_at" IS NULL
         AND e."expires_at" <= ${STATEMENT_TIME} - make_interval(secs => $1::double precision / 1000)
       ORDER BY e."expires_at" LIMIT $3 FOR UPDATE SKIP LOCKED
     ), "decided" AS MATERIALIZED (
       SELECT p."id", CASE
         WHEN l."kin" OR ${submitted(` AND ${sameKinSql('s."id"', 'p."id"')}`)} THEN 'delete'
         ELSE CASE ${transactionStateSql('p."blockchain"', 'p."txid"')}
           WHEN 'confirmed' THEN 'mark' WHEN 'replaced' THEN 'mark' WHEN 'rejected' THEN 'mark'
           WHEN 'broadcast' THEN 'keep' WHEN 'queued' THEN 'keep'
           ELSE CASE WHEN l."any" OR ${submitted('')} THEN 'keep' ELSE 'delete' END END
         END AS "fate"
       FROM "past" p CROSS JOIN LATERAL (
         SELECT count(*) > 0 AS "any", COALESCE(bool_or(${sameKinSql('a."id"', 'p."id"')}), false) AS "kin"
         FROM (SELECT v."id", v."blockchain", v."txid" FROM "bitcoin_prepared_payment" v
               WHERE v."wallet_account_id" = p."wallet_account_id" AND v."submitted_at" IS NULL
                 AND v."expires_at" > ${STATEMENT_TIME}
               ORDER BY v."expires_at" DESC LIMIT ${MAX_LIVE_PREPARES}) a
         WHERE a."blockchain" = p."blockchain" AND a."txid" = p."txid") l
     ), "marked" AS (
       UPDATE "bitcoin_prepared_payment" SET "submitted_at" = now()
       WHERE "id" IN (SELECT "id" FROM "decided" WHERE "fate" = 'mark')
     ), "kept" AS (
       UPDATE "bitcoin_prepared_payment" SET "expires_at" = ${STATEMENT_TIME} - interval '1 minute'
       WHERE "id" IN (SELECT "id" FROM "decided" WHERE "fate" = 'keep')
     ), "deleted" AS (
       DELETE FROM "bitcoin_prepared_payment"
       WHERE "id" IN (SELECT "id" FROM "decided" WHERE "fate" = 'delete')
     )
     SELECT count(*)::int AS "read" FROM "past"`,
    [PREPARE_RETENTION_MS, blockchain, PREPARE_SWEEP_BATCH],
  );
  return row.read;
}

/**
 * The account's oldest `queued` outbox row of the blockchain, the payment that is unresolved: wallet-api holds its
 * signed transaction and the node has not accepted it yet. An OpenCryptoPay payment without a known outcome counts only
 * for {@link HANDOVER_SETTLE_SQL} after its last hand-over, so it never blocks the account for good; its coins stay
 * reserved and its link blocked (`handoverPays`) beyond that.
 */
async function oldestQueued(
  runner: Runner,
  walletAccountId: string,
  blockchain: string,
): Promise<OutgoingRow | undefined> {
  const [row] = await runner.query(
    `SELECT ${OUTGOING_COLUMNS} FROM ${OUTGOING_FROM}
     WHERE o."wallet_account_id" = $1 AND o."blockchain" = $2 AND o."status" = 'queued'
       AND (o."handover_until" IS NULL
            OR COALESCE(o."handover_sent_at", o."created_at") + ${HANDOVER_SETTLE_SQL} > ${STATEMENT_TIME})
     ORDER BY o."created_at", o."id" LIMIT 1`,
    [walletAccountId, blockchain],
  );
  return row;
}

/**
 * The addresses of `addresses` the wallet account may not spend from, read on `runner`. An address with an owner
 * (`btc_address_owner`, backed by a validly signed spend it submitted) belongs to that account only, whatever descriptor derives it: a
 * descriptor proves no control of its keys. An address without owner that a registered descriptor derives belongs to
 * the account of that descriptor only. An address with neither belongs to no account yet: an account that asked the
 * sync service to watch it (`btc_address_request`) may prepare from it, and its first submit with a valid signature of
 * an input of the address makes it the owner ({@link SpendTransaction.claimOwnership}). An address nobody asked for and
 * nobody owns belongs to none. Ownership is durable: it survives the sync service's expiry of the watch row.
 */
async function foreignAddressesOn(
  runner: Runner,
  blockchain: string,
  walletAccountId: string,
  addresses: readonly string[],
): Promise<string[]> {
  const rows: { address: string }[] = await runner.query(
    `SELECT a."address" FROM unnest($2::text[]) AS a("address")
     LEFT JOIN "btc_watched_address" w ON w."blockchain" = $1 AND w."address" = a."address"
     LEFT JOIN "btc_wallet_descriptor" d ON d."id" = w."descriptor_id"
     LEFT JOIN "btc_address_owner" o ON o."blockchain" = $1 AND o."address" = a."address"
     WHERE NOT COALESCE(
       CASE
         WHEN o."wallet_account_id" IS NOT NULL THEN o."wallet_account_id" = $3::uuid
         WHEN w."descriptor_id" IS NOT NULL THEN d."wallet_account_id" = $3::uuid
         ELSE EXISTS (
           SELECT 1 FROM "btc_address_request" r
           WHERE r."blockchain" = $1 AND r."wallet_account_id" = $3::uuid AND r."address" = a."address")
       END,
       false)
     ORDER BY a."address"`,
    [blockchain, addresses, walletAccountId],
  );
  return rows.map((row) => row.address);
}

/**
 * How far a transaction got whose prepared payment was never submitted itself ({@link SpendTransaction.outState}).
 * `replaced`: it was submitted through another prepared payment, and a speed-up or cancellation of it is in a block.
 * `rejected`: submitted likewise, taken by the node and refused later, so other nodes may still hold it.
 * {@link BitcoinSendStore.endedOutgoing} reads the row of both.
 */
export type OutState = 'queued' | 'broadcast' | 'replaced' | 'rejected';

/**
 * The chain tip of the blockchain on `runner`; undefined while the sync service stored none. Its age is counted to the
 * moment of the read (`clock_timestamp()`): `now()` is the start of the transaction, before a submit waited for its locks.
 */
async function chainTipOn(runner: Runner, blockchain: string): Promise<ChainTip | undefined> {
  const [row] = await runner.query(
    `SELECT "height", "node_height" AS "nodeHeight",
       (extract(epoch FROM clock_timestamp() - "synced_at") * 1000)::double precision AS "ageMs"
     FROM "btc_chain_tip" WHERE "blockchain" = $1`,
    [blockchain],
  );
  return row;
}

/** The work done under the spend lock of a blockchain, in one database transaction. */
export class SpendTransaction {
  constructor(
    private readonly runner: Runner,
    readonly blockchain: string,
  ) {}

  /**
   * Unspent outputs of the addresses, at most `limit`, confirmed ones first and within them largest value first (the
   * order of `compareUtxos`): outputs a mempool transaction spends (`spent_by_txid`), inputs of a live prepare of the
   * account or of a queued or broadcast outgoing transaction of any account that reserves them ({@link inFlightSql}),
   * unconfirmed outputs of an out-of-date version of a payment ({@link staleVersionSql}: they vanish with it, until the
   * chain sync removes them), and, unless
   * `includeUnconfirmed`, unconfirmed outputs are left out. Each carries the size of its stored previous transaction (0
   * when none is stored), read from the column's length without reading the transaction.
   *
   * A live prepare of another account reserves nothing: it has no time limit, so an unsigned payment of a stranger from
   * an address nobody has spent from yet would block the coins of the address for good. Of two such payments only one
   * is queued: every submit reads {@link inputsState} under the spend lock.
   */
  async spendableOutputs(
    walletAccountId: string,
    addresses: readonly string[],
    includeUnconfirmed: boolean,
    limit: number,
  ): Promise<SpendableOutput[]> {
    const rows = await this.runner.query(
      `WITH "reserved" AS (
         SELECT i->>'txid' AS "txid", (i->>'vout')::int AS "vout"
         FROM "bitcoin_prepared_payment" p, jsonb_array_elements(p."inputs") i
         WHERE p."wallet_account_id" = $5 AND p."blockchain" = $1 AND p."submitted_at" IS NULL
           AND p."expires_at" > ${STATEMENT_TIME}
         UNION ${reservedInFlightSql('$1')}
       )
       SELECT u."txid", u."vout", u."value", u."address", u."block_height" AS "blockHeight",
         COALESCE(octet_length(t."raw_hex") / 2, 0) AS "previousBytes"
       FROM "btc_utxo" u
       LEFT JOIN "btc_transaction" t ON t."blockchain" = u."blockchain" AND t."txid" = u."txid"
       WHERE u."blockchain" = $1 AND u."address" = ANY($2::text[]) AND u."spent_by_txid" IS NULL
         AND ($3::boolean OR u."block_height" IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM "reserved" r WHERE r."txid" = u."txid" AND r."vout" = u."vout")
         AND (u."block_height" IS NOT NULL OR NOT ${staleVersionSql('u."blockchain"', 'u."txid"')})
       ORDER BY (u."block_height" IS NULL), u."value" DESC, u."txid", u."vout"
       LIMIT $4`,
      [this.blockchain, addresses, includeUnconfirmed, limit, walletAccountId],
    );
    return rows.map((row: SpendableOutput & { value: string }) => ({
      ...row,
      value: Number(row.value),
      previousBytes: Number(row.previousBytes),
    }));
  }

  /**
   * The txids of `txids` that are out-of-date versions of a payment ({@link staleVersionSql}), in txid order: a payment
   * with an input of one of them would be refused by the node, so submit never queues it.
   */
  async staleInputs(txids: readonly string[]): Promise<string[]> {
    const rows: { txid: string }[] = await this.runner.query(
      `SELECT t."txid" FROM unnest($2::text[]) AS t("txid")
       WHERE ${staleVersionSql('$1', 't."txid"')}
       ORDER BY t."txid"`,
      [this.blockchain, [...new Set(txids)]],
    );
    return rows.map((row) => row.txid);
  }

  /**
   * What this database knows of the coins a prepared payment spends.
   *
   * - `spent`: one is spent or gone. A mempool transaction spends it (`spent_by_txid`, also one sent outside of this
   *   service), a queued or broadcast payment of any account reserves it ({@link inFlightSql}), or it is missing at an
   *   address the sync service has in step (`synced`), where every unspent output is stored. The payment's own transaction never counts, nor do the
   *   versions of the payment it replaces (`replacesTxid`): a replacement spends their coins by its nature.
   * - `unsynced`: none is known to be spent, but the address of one is not in step (its watch expired, or it is read
   *   again), so nothing proves that it is unspent, whether its output is stored or not. A coin that the payment itself or
   *   a version of the payment it replaces has while it is queued or broadcast needs no such proof.
   * - `unspent`: every coin is unspent.
   */
  async inputsState(
    payment: Pick<PreparedRow, 'walletAccountId' | 'txid' | 'inputs' | 'replacesTxid'>,
  ): Promise<'spent' | 'unsynced' | 'unspent'> {
    const [row] = await this.runner.query(
      `WITH "own" AS (
         SELECT $3::text AS "txid"
         UNION SELECT $4::text WHERE $4::text IS NOT NULL
         UNION SELECT v."txid" FROM "btc_outgoing_transaction" v
           WHERE v."blockchain" = $1 AND v."wallet_account_id" = $5 AND v."replaces_txid" = $4::text
       ), "input" AS (
         SELECT i->>'txid' AS "txid", (i->>'vout')::int AS "vout", i->>'address' AS "address"
         FROM jsonb_array_elements($2::jsonb) i
       ), "synced" AS MATERIALIZED (
         SELECT w."address" FROM "btc_watched_address" w
         WHERE w."blockchain" = $1 AND w."address" = ANY($7::text[]) AND w."status" = 'synced'
       ), "out" AS MATERIALIZED (
         -- Each coin is looked up in the list, not joined with it: the work is the payments out plus the inputs, never
         -- their product. Read whole (MATERIALIZED) and once: for a first match the planner would rather scan the whole
         -- outbox than read the payments out on their index.
         SELECT o."coin_txid" || ':' || o."coin_vout" AS "coin", o."txid" IN (SELECT "txid" FROM "own") AS "own", o."freed"
         FROM ${inFlightSql('$1')} o
         WHERE o."coin_txid" || ':' || o."coin_vout" = ANY($6::text[])
       )
       SELECT CASE
         WHEN EXISTS (SELECT 1 FROM "out" WHERE NOT "own" AND NOT "freed") OR EXISTS (
           SELECT 1 FROM "input" i
           LEFT JOIN "btc_utxo" u ON u."blockchain" = $1 AND u."txid" = i."txid" AND u."vout" = i."vout"
           WHERE u."spent_by_txid" NOT IN (SELECT "txid" FROM "own")
             OR (u."txid" IS NULL AND i."address" IN (SELECT "address" FROM "synced"))
         ) THEN 'spent'
         WHEN EXISTS (
           SELECT 1 FROM "input" i
           WHERE i."address" NOT IN (SELECT "address" FROM "synced")
             AND i."txid" || ':' || i."vout" NOT IN (SELECT "coin" FROM "out" WHERE "own")
         ) THEN 'unsynced'
         ELSE 'unspent' END AS "state"`,
      [
        this.blockchain,
        JSON.stringify(payment.inputs),
        payment.txid,
        payment.replacesTxid ?? null,
        payment.walletAccountId,
        payment.inputs.map((input) => `${input.txid}:${input.vout}`),
        [...new Set(payment.inputs.map((input) => input.address))],
      ],
    );
    return row.state;
  }

  /**
   * Whether the transaction `txid` is out as far as this database knows, or on its way, through any prepared payment or
   * outside of this service ({@link transactionStateSql}; one in a block is `broadcast` here); else null. Read before a
   * prepared payment is refused with 410 `PrepareExpired` or 404 `PrepareNotFound`, or released, never when it can be
   * sent. A null is binding only under the spend lock: a submit that has not committed is not seen without it.
   */
  async outState(txid: string): Promise<OutState | null> {
    const [row] = await this.runner.query(`SELECT ${transactionStateSql('$1::text', '$2::text')} AS "state"`, [
      this.blockchain,
      txid,
    ]);
    return row.state === 'confirmed' ? 'broadcast' : row.state;
  }

  /**
   * The account's newest outbox row of the transaction `txid` that is queued, out, in a block or replaced, for the
   * refusal of a prepare that built the same transaction again; undefined when another account sent it, or nobody here.
   */
  async sentAs(
    txid: string,
    walletAccountId: string,
  ): Promise<Pick<OutgoingRow, 'prepareId' | 'openCryptoPayId'> | undefined> {
    const [row] = await this.runner.query(
      `SELECT "prepare_id" AS "prepareId", "open_crypto_pay_id" AS "openCryptoPayId" FROM "btc_outgoing_transaction"
       WHERE "blockchain" = $1 AND "txid" = $2 AND "wallet_account_id" = $3
         AND "status" IN ('queued', 'broadcast', 'confirmed', 'replaced')
       ORDER BY "created_at" DESC, "id" DESC LIMIT 1`,
      [this.blockchain, txid, walletAccountId],
    );
    return row;
  }

  /** {@link BitcoinSendStore.chainTip} on the snapshot or in the transaction of the check that uses it. */
  chainTip(): Promise<ChainTip | undefined> {
    return chainTipOn(this.runner, this.blockchain);
  }

  /**
   * The unconfirmed transactions the transactions `txids` depend on, themselves included when they are unconfirmed:
   * every stored transaction without a block reached from them through the inputs, with its fee (the one the sync
   * service stored, else the outbox's for a payment of this wallet; null when neither knows it) and vsize. An input
   * whose transaction is in a block ends the walk there. An input whose transaction is not stored ends it too; then
   * the transaction is `unknownParents` unless the sync service stored that Electrum named it without unconfirmed
   * parents (`unconfirmed_parents` false): its chain may go on beyond what is stored. Stops once more than `limit` are
   * found (the caller refuses such a payment anyway).
   */
  async mempoolAncestors(txids: readonly string[], limit: number): Promise<Map<string, MempoolAncestor>> {
    const found = new Map<string, MempoolAncestor>();
    const inputsOf = new Map<string, { inputs: string[]; noUnconfirmedParents: boolean }>();
    const seen = new Set<string>();
    const missing = new Set<string>();
    let next = [...new Set(txids)];
    while (next.length > 0 && found.size <= limit) {
      next.forEach((txid) => seen.add(txid));
      const rows: {
        txid: string;
        rawHex: string;
        fee: string | null;
        vsize: number;
        blockHeight: number | null;
        unconfirmedParents: boolean | null;
      }[] = await this.runner.query(
        `SELECT t."txid", t."raw_hex" AS "rawHex", t."vsize", t."block_height" AS "blockHeight",
           t."unconfirmed_parents" AS "unconfirmedParents",
           COALESCE(t."fee", (SELECT o."fee" FROM "btc_outgoing_transaction" o
             WHERE o."blockchain" = t."blockchain" AND o."txid" = t."txid" ORDER BY o."created_at" DESC LIMIT 1)) AS "fee"
         FROM "btc_transaction" t
         WHERE t."blockchain" = $1 AND t."txid" = ANY($2::text[])`,
        [this.blockchain, next],
      );
      const stored = new Set(rows.map((row) => row.txid));
      next.filter((txid) => !stored.has(txid)).forEach((txid) => missing.add(txid));
      const parents = new Set<string>();
      for (const row of rows.filter((each) => each.blockHeight === null)) {
        const tx = parseRawTransaction(Buffer.from(row.rawHex, 'hex'), MAX_PREVIOUS_TRANSACTION_BYTES);
        const inputs = [...new Set(tx.inputs.map((input) => input.txid))];
        found.set(row.txid, {
          txid: row.txid,
          fee: row.fee === null ? null : Number(row.fee),
          vsize: Number(row.vsize),
          parents: inputs,
        });
        inputsOf.set(row.txid, { inputs, noUnconfirmedParents: row.unconfirmedParents === false });
        inputs.filter((txid) => !seen.has(txid)).forEach((txid) => parents.add(txid));
      }
      next = [...parents];
    }
    for (const ancestor of found.values()) {
      const { inputs, noUnconfirmedParents } = inputsOf.get(ancestor.txid) as {
        inputs: string[];
        noUnconfirmedParents: boolean;
      };
      // Only unconfirmed transactions that were found are parents: a confirmed or unknown input ends the walk.
      ancestor.parents = inputs.filter((txid) => found.has(txid));
      ancestor.unknownParents = !noUnconfirmedParents && inputs.some((txid) => missing.has(txid));
    }
    return found;
  }

  /**
   * Feature `bitcoinSpeedUp`: the walk of {@link mempoolAncestors} for each tip of `tips` alone, with `limit`, all walks
   * at once. They advance level by level together, and each level reads every stored transaction the walks still ask
   * for in one statement (a transaction read for one walk serves every other), so the statements do not grow with the
   * tips: as many as the levels of the longest walk, at most `limit` + 1. Each walk is the map
   * `mempoolAncestors([tip], limit)` answers on the same rows, under the tip in `walks` (tips in txid order).
   *
   * Three bounds, shared by all walks, keep the work of a call small whatever the rows hold. Two count unconfirmed
   * transactions only (what is read and parsed), never a confirmed or unknown one: all statements together read at most
   * `maxUnconfirmed` of them and at most `maxHexChars` of their hex. The third counts every txid looked up (one
   * primary-key lookup each, without the transaction of a confirmed one): all statements together look up at most
   * `maxLookups`. Each level serves the walks in tip order. A walk takes its lookups (the txids it asks for that were not
   * looked up before) when all of them fit what is left of that bound; a walk that needs more stops, and a later walk
   * that needs fewer still takes its own. The statement then reads the unconfirmed transactions it was asked for, in that
   * order, up to the first one that does not fit what is left of the two other bounds (the window sums run over every
   * unconfirmed transaction asked for): that one and every later one of the level are answered without their bytes,
   * also one that would fit, and none of them is asked for again at a later level. A walk that needs a transaction it
   * cannot have is not finished: it stops there and is named in `cutOff`, with what it found so far. Every level
   * serves every walk still going, so a deep walk of many tips can use a bound up for all of them (100 tips of 24
   * unconfirmed transactions each with `maxUnconfirmed` 250: none finishes). Serving a walk to its end before the next
   * one would need statements per walk, and holding budget back for the first walks would cut walks that need little.
   */
  async mempoolAncestorsOfEach(
    tips: readonly string[],
    limit: number,
    maxUnconfirmed: number,
    maxHexChars: number,
    maxLookups: number,
  ): Promise<{ walks: Map<string, Map<string, MempoolAncestor>>; cutOff: string[] }> {
    type Walk = {
      found: Map<string, MempoolAncestor>;
      inputsOf: Map<string, { inputs: string[]; noUnconfirmedParents: boolean }>;
      seen: Set<string>;
      missing: Set<string>;
      next: string[];
    };
    // What a statement answered of a txid: null when it is not stored, 'confirmed' for one in a block, 'unread' for
    // one without a block that did not fit into the bounds.
    type Read = { fee: number | null; vsize: number; inputs: string[]; noParents: boolean };
    const read = new Map<string, Read | null | 'confirmed' | 'unread'>();
    let hexCharsLeft = maxHexChars;
    let unconfirmedLeft = maxUnconfirmed;
    const walks = new Map<string, Walk>(
      [...new Set(tips)]
        .sort()
        .map((tip) => [
          tip,
          { found: new Map(), inputsOf: new Map(), seen: new Set(), missing: new Set(), next: [tip] },
        ]),
    );
    const cutOff: string[] = [];
    let lookupsLeft = maxLookups;
    for (;;) {
      // The txids to look up, walk by walk in tip order: each walk whose new txids all fit into what is left of
      // `maxLookups` takes them; one whose do not stops, and a later one may still take its own.
      const asked = new Set<string>();
      const advancing: [string, Walk][] = [];
      for (const [tip, walk] of walks) {
        if (walk.next.length === 0 || walk.found.size > limit) {
          continue;
        }
        const unread = walk.next.filter((txid) => !read.has(txid) && !asked.has(txid));
        if (asked.size + unread.length > lookupsLeft) {
          cutOff.push(tip);
          walk.next = [];
          continue;
        }
        unread.forEach((txid) => asked.add(txid));
        advancing.push([tip, walk]);
      }
      if (advancing.length === 0) {
        break;
      }
      lookupsLeft -= asked.size;
      if (asked.size > 0) {
        // Of a confirmed transaction only that it is in a block; of an unconfirmed one the transaction, while the
        // number of unconfirmed ones and the sum of their sizes (read from the column's length without reading it), in
        // the order the walks asked for them (`rank`), fit into what is left of `maxUnconfirmed` and `maxHexChars`. One
        // primary-key lookup per txid: `LIMIT 1` keeps the planner from scanning the table for a long list.
        const rows: {
          txid: string;
          rawHex: string | null;
          fee: string | null;
          vsize: number | null;
          confirmed: boolean;
          unconfirmedParents: boolean | null;
        }[] = await this.runner.query(
          `SELECT t."txid", t."block_height" IS NOT NULL AS "confirmed",
             CASE WHEN t."block_height" IS NULL
               AND count(*) FILTER (WHERE t."block_height" IS NULL) OVER (ORDER BY a."rank") <= $3
               AND sum(octet_length(t."raw_hex")) FILTER (WHERE t."block_height" IS NULL) OVER (ORDER BY a."rank") <= $4
               THEN t."raw_hex" END AS "rawHex",
             CASE WHEN t."block_height" IS NULL THEN t."vsize" END AS "vsize",
             t."unconfirmed_parents" AS "unconfirmedParents",
             CASE WHEN t."block_height" IS NULL THEN COALESCE(t."fee", (SELECT o."fee" FROM "btc_outgoing_transaction" o
               WHERE o."blockchain" = t."blockchain" AND o."txid" = t."txid" ORDER BY o."created_at" DESC LIMIT 1)) END
               AS "fee"
           FROM unnest($2::text[]) WITH ORDINALITY AS a("txid", "rank"),
             LATERAL (SELECT * FROM "btc_transaction" s WHERE s."blockchain" = $1 AND s."txid" = a."txid" LIMIT 1) t`,
          [this.blockchain, [...asked], unconfirmedLeft, hexCharsLeft],
        );
        for (const row of rows) {
          if (row.confirmed) {
            read.set(row.txid, 'confirmed');
            continue;
          }
          if (row.rawHex === null) {
            read.set(row.txid, 'unread');
            continue;
          }
          hexCharsLeft -= row.rawHex.length;
          unconfirmedLeft -= 1;
          read.set(row.txid, {
            fee: row.fee === null ? null : Number(row.fee),
            vsize: Number(row.vsize),
            // Only the inputs, read in place (the same txids and the same refusal as `parseRawTransaction`): the walk
            // needs nothing else of a transaction, and building the rest for every transaction read was most of what
            // its requests allocated.
            inputs: [...new Set(inputTxidsOf(Buffer.from(row.rawHex, 'hex'), MAX_PREVIOUS_TRANSACTION_BYTES))],
            noParents: row.unconfirmedParents === false,
          });
        }
        asked.forEach((txid) => read.has(txid) || read.set(txid, null));
      }
      for (const [tip, walk] of advancing) {
        if (walk.next.some((txid) => read.get(txid) === 'unread')) {
          cutOff.push(tip);
          walk.next = [];
          continue;
        }
        walk.next.forEach((txid) => walk.seen.add(txid));
        const parents = new Set<string>();
        for (const txid of walk.next) {
          const stored = read.get(txid) as Read | null | 'confirmed';
          if (stored === null) {
            walk.missing.add(txid);
            continue;
          }
          if (stored === 'confirmed') {
            continue;
          }
          walk.found.set(txid, { txid, fee: stored.fee, vsize: stored.vsize, parents: stored.inputs });
          walk.inputsOf.set(txid, { inputs: stored.inputs, noUnconfirmedParents: stored.noParents });
          stored.inputs.filter((parent) => !walk.seen.has(parent)).forEach((parent) => parents.add(parent));
        }
        walk.next = [...parents];
      }
    }
    // As at the end of `mempoolAncestors`, for each walk.
    for (const walk of walks.values()) {
      for (const ancestor of walk.found.values()) {
        const { inputs, noUnconfirmedParents } = walk.inputsOf.get(ancestor.txid) as {
          inputs: string[];
          noUnconfirmedParents: boolean;
        };
        ancestor.parents = inputs.filter((txid) => walk.found.has(txid));
        ancestor.unknownParents = !noUnconfirmedParents && inputs.some((txid) => walk.missing.has(txid));
      }
    }
    return { walks: new Map([...walks].map(([tip, walk]) => [tip, walk.found])), cutOff: cutOff.sort() };
  }

  /** The stored previous transactions (hex, without witness) by txid; missing ones are absent. */
  async previousTransactions(txids: readonly string[]): Promise<Map<string, string>> {
    const rows: { txid: string; rawHex: string }[] = await this.runner.query(
      `SELECT "txid", "raw_hex" AS "rawHex" FROM "btc_transaction" WHERE "blockchain" = $1 AND "txid" = ANY($2::text[])`,
      [this.blockchain, txids],
    );
    return new Map(rows.map((row) => [row.txid, row.rawHex]));
  }

  /**
   * The addresses of `addresses` that the sync service derived from a registered descriptor of the wallet account, with
   * that descriptor and the address's `chain` and index: what a hardware wallet needs to find the key (README,
   * "Hardware wallets"). An address another account owns (`btc_address_owner`) is left out, whatever descriptor
   * derives it, as for prepare's spending check; so is an address without stored derivation.
   */
  async derivations(walletAccountId: string, addresses: readonly string[]): Promise<StoredDerivation[]> {
    // `chain` (smallint) and `derivation_index` (integer) arrive as numbers.
    return this.runner.query(
      `SELECT w."address", d."id" AS "descriptorId", d."descriptor", w."chain", w."derivation_index" AS "index"
       FROM "btc_watched_address" w
       JOIN "btc_wallet_descriptor" d ON d."id" = w."descriptor_id" AND d."wallet_account_id" = $2::uuid
       LEFT JOIN "btc_address_owner" o ON o."blockchain" = w."blockchain" AND o."address" = w."address"
       WHERE w."blockchain" = $1 AND w."address" = ANY($3::text[])
         AND w."chain" IS NOT NULL AND w."derivation_index" IS NOT NULL
         AND (o."wallet_account_id" IS NULL OR o."wallet_account_id" = $2::uuid)
       ORDER BY w."address"`,
      [this.blockchain, walletAccountId, [...new Set(addresses)]],
    );
  }

  /**
   * Makes room for one more live prepared payment of the account: ends its oldest live, unsubmitted ones, of every
   * blockchain and kind, until {@link MAX_LIVE_PREPARES} less one are left. So the cap bounds the rows of an account
   * and never refuses a payment. Called right before the new one is stored, after what it replaces ended. It reads the
   * live rows alone (`IDX_bitcoin_prepared_payment_unsubmitted_account`), at most {@link MAX_LIVE_PREPARES}: its work
   * does not grow with what the account submitted or ended before.
   */
  async endOldestPrepares(walletAccountId: string): Promise<void> {
    await this.runner.query(
      `UPDATE "bitcoin_prepared_payment" SET ${endNow(`'superseded'`)}
       WHERE ${canEnd()} AND "id" IN (
         SELECT "id" FROM "bitcoin_prepared_payment"
         WHERE "wallet_account_id" = $1 AND "submitted_at" IS NULL AND "expires_at" > ${STATEMENT_TIME}
         ORDER BY "created_at" DESC, "id" DESC OFFSET $2)`,
      [walletAccountId, MAX_LIVE_PREPARES - 1],
    );
  }

  /**
   * Decides one batch of the prepared payments of this blockchain past their retention and answers how many it read
   * ({@link sweepEndedPrepares}). For the background sweep only: no request does its work.
   */
  sweepEnded(): Promise<number> {
    return sweepEndedPrepares(this.runner, this.blockchain);
  }

  /**
   * Deletes the ended, unsubmitted prepared payments of the account that are of the kin of `id`, the one just stored of
   * the transaction `txid`, but for the newest {@link MAX_ENDED_PREPARES_PER_TRANSACTION}: a client that prepares the same
   * payment again and again stores no more rows of it than that. The deleted ids are answered from the rows that are
   * left ({@link readPrepared}). It reads the unsubmitted rows of the kin alone, one more than it leaves.
   */
  private async deleteEarlierKin(id: string, txid: string, walletAccountId: string): Promise<void> {
    await this.runner.query(
      `DELETE FROM "bitcoin_prepared_payment" WHERE "id" IN (
         SELECT k."id" FROM "bitcoin_prepared_payment" k
         WHERE k."blockchain" = $2 AND k."txid" = $3 AND k."submitted_at" IS NULL AND k."wallet_account_id" = $4
           AND ${sameKinSql('k."id"', '$1::uuid')} AND k."expires_at" <= ${STATEMENT_TIME}
         ORDER BY k."expires_at" DESC, k."created_at" DESC, k."id" OFFSET $5)`,
      [id, this.blockchain, txid, walletAccountId, MAX_ENDED_PREPARES_PER_TRANSACTION],
    );
  }

  /** The account's unresolved payment of this blockchain (its oldest `queued` outbox row), read under the lock. */
  unresolved(walletAccountId: string): Promise<OutgoingRow | undefined> {
    return oldestQueued(this.runner, walletAccountId, this.blockchain);
  }

  /**
   * Makes the wallet account the owner of the addresses that have none (`btc_address_owner`), in address order; an
   * owner is never replaced. Submit calls it for the input addresses of a payment whose signatures it verified, in the
   * transaction that queues the payment: the account presented a transaction validly signed by the key of each input
   * address, and only that claims an address. It does not prove that the account holds the key: a copy of a
   * transaction the key holder signed outside this service passes as well when prepare builds the same txid (README,
   * `POST prepare`, "What remains").
   */
  async claimOwnership(walletAccountId: string, addresses: readonly string[]): Promise<void> {
    await this.runner.query(
      `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id")
       SELECT $1, address, $2 FROM unnest($3::text[]) AS address ORDER BY address
       ON CONFLICT ("blockchain", "address") DO NOTHING`,
      [this.blockchain, walletAccountId, [...new Set(addresses)].sort()],
    );
  }

  /**
   * Stores a prepared payment, with an id of the kin of the account's other ones of the same transaction
   * (`prepare-kin.ts`), and deletes the earliest of those that ended ({@link deleteEarlierKin}).
   */
  async insertPrepared(payment: NewPrepared): Promise<PreparedRecord> {
    // The wallet the payment spends from is decided here, once, from the selected inputs and in the spend transaction
    // ({@link spendWallet}): the imported seed whose descriptor of this account derived them, the private-key wallet of
    // the account that holds their address, or null for the passkey wallet (also for an address another account's
    // descriptor derives: that descriptor never makes the payment another account's). Inputs of two wallets store
    // nothing and answer 400 `AddressesOfSeveralWallets` (also when the sync service linked an address or a wallet was
    // added meanwhile).
    const [row] = await this.runner.query(
      `WITH "wallets" AS (
         SELECT DISTINCT ${spendWallet('$2', '$1', `"input"->>'address'`)} AS "id"
         FROM jsonb_array_elements($5::jsonb) AS "input"), ${KIN_CTE}
       INSERT INTO "bitcoin_prepared_payment" ("id", "wallet_account_id", "blockchain", "txid", "psbt", "inputs",
         "outputs", "amount", "fee", "fee_rate", "expires_at", "encrypted_secret_id", "replaces_txid",
         "replacement_kind", "parent_txid", "sale", "swap", "open_crypto_pay_id", "handover_until")
       SELECT ${NEW_PREPARE_ID}, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz,
         (SELECT NULLIF("id", '')::uuid FROM "wallets" LIMIT 1), $11, $12, $13, $14::jsonb, $15::jsonb, $16::uuid,
         $17::timestamptz
       WHERE (SELECT count(*) FROM "wallets") <= 1
       RETURNING "id"`,
      [
        payment.walletAccountId,
        payment.blockchain,
        payment.txid,
        payment.psbt,
        JSON.stringify(payment.inputs),
        JSON.stringify(payment.outputs),
        payment.amount,
        payment.fee,
        payment.feeRate,
        payment.handoverUntil ?? PREPARE_EXPIRES_AT,
        payment.replacesTxid ?? null,
        payment.replacementKind ?? null,
        payment.parentTxid ?? null,
        payment.sale ? JSON.stringify(payment.sale) : null,
        payment.swap ? JSON.stringify(payment.swap) : null,
        payment.openCryptoPayId ?? null,
        payment.handoverUntil ?? null,
      ],
    );
    if (!row) {
      throw walletError(400, 'AddressesOfSeveralWallets');
    }
    await this.deleteEarlierKin(row.id, payment.txid, payment.walletAccountId);
    return row;
  }

  /**
   * Stores a prepared payment of a DFX Ultra account (`multisig_descriptor_id`), as {@link insertPrepared}: it spends only
   * that account's addresses, so no other wallet is decided from its inputs.
   */
  async insertMultisigPrepared(payment: NewPrepared, multisigDescriptorId: string): Promise<PreparedRecord> {
    const [row] = await this.runner.query(
      `WITH ${KIN_CTE}
       INSERT INTO "bitcoin_prepared_payment" ("id", "wallet_account_id", "blockchain", "txid", "psbt", "inputs",
         "outputs", "amount", "fee", "fee_rate", "expires_at", "multisig_descriptor_id")
       VALUES (${NEW_PREPARE_ID}, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz, $11)
       RETURNING "id"`,
      [
        payment.walletAccountId,
        payment.blockchain,
        payment.txid,
        payment.psbt,
        JSON.stringify(payment.inputs),
        JSON.stringify(payment.outputs),
        payment.amount,
        payment.fee,
        payment.feeRate,
        PREPARE_EXPIRES_AT,
        multisigDescriptorId,
      ],
    );
    await this.deleteEarlierKin(row.id, payment.txid, payment.walletAccountId);
    return row;
  }

  /**
   * Ends an unsubmitted prepared payment now for `reason` (`expires_at` = {@link STATEMENT_TIME}): its inputs are free again and a submit of it answers 410 `PrepareExpired` with that reason, also one whose
   * transaction began earlier (`live` of {@link lockPrepared} uses the same clock). Call it under the spend lock, which
   * every submit holds. Answers false, and changes nothing, when the payment is submitted or no longer live.
   */
  async endPrepared(id: string, reason: PrepareEndReason): Promise<boolean> {
    // Counted in a SELECT: the driver answers an UPDATE with its rows and the affected count, not with the rows alone.
    const [row] = await this.runner.query(
      `WITH "ended" AS (
         UPDATE "bitcoin_prepared_payment" SET ${endNow('$2')} WHERE "id" = $1 AND ${canEnd()} RETURNING "id"
       )
       SELECT count(*)::int AS "count" FROM "ended"`,
      [id, reason],
    );
    return row.count > 0;
  }

  /**
   * The account's payment of a single-key wallet with this txid, read for its cancellation or speed-up under the spend
   * lock, with the signed transaction, inputs, fee and change address of its live version ({@link LIVE_SPEED_UP_JOIN}:
   * a version in a block decides), its newest cancelling replacement, and whether another
   * payment spends its outputs. Undefined when the account has no such payment. The outbox row is not locked
   * (wallet-api may not update the outbox): every queue of the blockchain holds the spend lock, so no replacement or
   * payment is queued meanwhile, and the caller locks the payment's prepared row ({@link lockPrepared}); the sync
   * service may confirm the payment meanwhile, which is the race a replacement always runs (the node refuses it, and
   * the account shows `confirmedFirst`). With `speedUp` (feature `bitcoinSpeedUp`) it also reads `spentOnward`.
   */
  async lockOutgoing(
    txid: string,
    walletAccountId: string,
    exceptPrepareId: string | null = null,
    speedUp = false,
  ): Promise<CancelCandidate | undefined> {
    const [row] = await this.runner.query(
      `SELECT l.*, CASE WHEN l."cancelStuck" AND NOT l."cancelOutdated" THEN l."cancelFee" END AS "stuckFee",
         CASE WHEN l."cancelStuck" AND NOT l."cancelOutdated" THEN l."cancelRawHex" END AS "stuckRawHex"
       FROM (
       SELECT o."txid", o."status", COALESCE(s."raw_hex", o."raw_hex") AS "rawHex",
         COALESCE(s."inputs", o."inputs") AS "inputs", o."amount", COALESCE(s."fee", o."fee") AS "fee",
         o."replaces_txid" AS "replacesTxid", ${replacementKindSql('o')} AS "replacementKind",
         o."prepare_id" AS "prepareId", o."destination", o."raw_hex" AS "paymentRawHex",
         COALESCE(s."txid", o."txid") AS "currentTxid", COALESCE(s."status", o."status") AS "currentStatus",
         c."status" AS "cancelStatus", ${CANCEL_STUCK} AS "cancelStuck", ${CANCEL_OUTDATED} AS "cancelOutdated",
         c."fee" AS "cancelFee", c."raw_hex" AS "cancelRawHex", ${hasDescendantSql('o')} AS "hasDescendant",
         o."handover_until" IS NOT NULL AS "handover",
         EXISTS (SELECT 1 FROM "bitcoin_prepared_payment" lp
                 WHERE lp."blockchain" = o."blockchain" AND lp."wallet_account_id" = o."wallet_account_id"
                   AND lp."replaces_txid" = o."txid" AND lp."submitted_at" IS NULL
                   AND lp."expires_at" > clock_timestamp() AND lp."id" IS DISTINCT FROM $4::uuid) AS "cancelPrepared",
         (SELECT po->>'address' FROM "bitcoin_prepared_payment" p, jsonb_array_elements(p."outputs") po
          WHERE p."id" = COALESCE(s."prepare_id", o."prepare_id") AND po->>'kind' = 'change' LIMIT 1) AS "changeAddress"${spentOnwardColumn(speedUp, 'true')}
       FROM ${OUTGOING_FROM}
       WHERE o."blockchain" = $1 AND o."txid" = $2 AND o."wallet_account_id" = $3
         AND o."multisig_descriptor_id" IS NULL
       -- One txid can have several rows of the account (a failed attempt and the same payment prepared again): the
       -- broadcast one decides, else the newest.
       ORDER BY (o."status" = 'broadcast') DESC, o."created_at" DESC, o."id" DESC LIMIT 1) l`,
      [this.blockchain, txid, walletAccountId, exceptPrepareId],
    );
    return row;
  }

  /**
   * The transaction of the account's OpenCryptoPay payment that was handed to the provider, read under the spend lock to
   * take its coins back; undefined when none was submitted. The newest one, as the payment shows it.
   */
  async handedOver(openCryptoPayId: string, walletAccountId: string): Promise<HandedOver | undefined> {
    const [row] = await this.runner.query(
      // While the coins may be taken back, one that takes them back already is stuck (`recoverableAtSql`).
      `SELECT h.*, COALESCE(h."recoverableAt" <= ${STATEMENT_TIME}, false) AS "recoverable" FROM (
         SELECT o."txid", o."raw_hex" AS "rawHex", o."inputs", o."amount", o."fee", ${recoverableAtSql('o')} AS "recoverableAt",
           ${takenBackSql('o', 'kr."fee"')} AS "stuckFee", ${takenBackSql('o', 'kr."raw_hex"')} AS "stuckRawHex"
         FROM "btc_outgoing_transaction" o
         WHERE o."blockchain" = $1 AND o."open_crypto_pay_id" = $2 AND o."wallet_account_id" = $3
           AND o."handover_until" IS NOT NULL
         ORDER BY o."created_at" DESC, o."id" DESC LIMIT 1) h`,
      [this.blockchain, openCryptoPayId, walletAccountId],
    );
    return row;
  }

  /**
   * Whether paying the OpenCryptoPay payment `key` now could pay it twice: another Bitcoin payment handed over for it, or
   * a Spark send of it, stands ({@link handoverPays}, {@link sparkSendPays}). Under the lock both ways of paying take, so
   * of two that run at the same time the second sees the first.
   */
  async openCryptoPayUnresolved(walletAccountId: string, key: OpenCryptoPayKey): Promise<boolean> {
    await lockOpenCryptoPay(this.runner, walletAccountId);
    return this.openCryptoPayStands(walletAccountId, key);
  }

  /**
   * {@link openCryptoPayUnresolved} for a prepared payment that is only looked at: without the lock, with the key read
   * from the OpenCryptoPay payment `openCryptoPayId` it pays. A prepared payment names one only while it is stored, and
   * its offer was read before.
   */
  async openCryptoPayPaid(walletAccountId: string, openCryptoPayId: string): Promise<boolean> {
    const [key]: OpenCryptoPayKey[] = await this.runner.query(
      `SELECT "link", "offer"->>'paymentId' AS "paymentId" FROM "open_crypto_pay_payment" WHERE "id" = $1`,
      [openCryptoPayId],
    );
    return this.openCryptoPayStands(walletAccountId, key);
  }

  private async openCryptoPayStands(walletAccountId: string, key: OpenCryptoPayKey): Promise<boolean> {
    return (
      (await handoverPays(this.runner, walletAccountId, key)) ||
      (await sparkSendPays(this.runner, walletAccountId, key))
    );
  }

  /**
   * The speed-ups of the account's payment `txid` (feature `bitcoinSpeedUp`) that are or were a version of it in the
   * mempool or a block: queued, broadcast, confirmed or `replaced`, never one the node refused or that failed, with
   * their signed transactions, oldest first (the order of the versions, as {@link REPLACED_BY_JOIN} reads it), at most
   * `limit` versions ({@link speedUpVersionRows}). A cancellation is none. Read under the spend lock, so no speed-up of the payment is queued meanwhile.
   */
  async paymentSpeedUps(
    txid: string,
    walletAccountId: string,
    limit: number,
  ): Promise<Array<{ txid: string; rawHex: string }>> {
    // A txid stored twice (the same transaction queued again) is one version: at the place of its first row, with the
    // transaction of its newest row; `limit` counts versions, as {@link versionCountSql} does.
    return this.runner.query(
      `SELECT v."txid", v."rawHex" FROM (
         SELECT DISTINCT ON (o."txid") o."txid", o."raw_hex" AS "rawHex",
           min(o."created_at") OVER (PARTITION BY o."txid") AS "firstAt"
         FROM "btc_outgoing_transaction" o
         WHERE ${speedUpVersionRows('o', '$1', '$2', '$3')}
         ORDER BY o."txid", o."created_at" DESC, o."id" DESC) v
       ORDER BY v."firstAt", v."txid" LIMIT $4`,
      [this.blockchain, walletAccountId, txid, limit],
    );
  }

  /**
   * Ends every live, unsubmitted prepared replacement of the account's payment `txid` (a cancellation or a speed-up):
   * a new cancellation or speed-up supersedes one the client prepared and lost or left (a reload, another device, another
   * fee rate), and a late submit of the older one answers 410 `PrepareExpired`. Its `expires_at` becomes
   * {@link STATEMENT_TIME}, as at every end, so every later read of the same transaction agrees: its inputs are free
   * for {@link spendableOutputs} (a coin the older speed-up added can be added again) and it no longer counts as live
   * ({@link endOldestPrepares}). Call it under the account's lock, in the transaction that stores the new replacement:
   * when that is refused, the older one stays as it was. Answers how many it ended.
   */
  async endPreparedReplacements(txid: string, walletAccountId: string): Promise<number> {
    const [row] = await this.runner.query(
      `WITH "ended" AS (
         UPDATE "bitcoin_prepared_payment" SET ${endNow(`'superseded'`)}
         WHERE "blockchain" = $1 AND "wallet_account_id" = $2 AND "replaces_txid" = $3 AND ${canEnd()}
         RETURNING "id"
       )
       SELECT count(*)::int AS "count" FROM "ended"`,
      [this.blockchain, walletAccountId, txid],
    );
    return row.count;
  }

  /**
   * Ends every live, unsubmitted prepared child of the account that pays for the parent `parentTxid` (feature
   * `bitcoinSpeedUp`), as {@link endPreparedReplacements} ends replacements: a new child of the same parent (another fee
   * rate, a reload) supersedes it, its outputs of the parent are free for {@link parentOutputs} in the same transaction,
   * and a late submit of it answers 410 `PrepareExpired`. Answers how many it ended.
   */
  async endPreparedChildren(parentTxid: string, walletAccountId: string): Promise<number> {
    const [row] = await this.runner.query(
      `WITH "ended" AS (
         UPDATE "bitcoin_prepared_payment" SET ${endNow(`'superseded'`)}
         WHERE "blockchain" = $1 AND "wallet_account_id" = $2 AND "parent_txid" = $3 AND ${canEnd()}
         RETURNING "id"
       )
       SELECT count(*)::int AS "count" FROM "ended"`,
      [this.blockchain, walletAccountId, parentTxid],
    );
    return row.count;
  }

  /** The stored transaction `txid` of the blockchain (feature `bitcoinSpeedUp`: the parent of a child), or undefined. */
  async parentTransaction(txid: string): Promise<ParentTransaction | undefined> {
    const [row] = await this.runner.query(
      `SELECT "status", "block_height" AS "blockHeight", "raw_hex" AS "rawHex" FROM "btc_transaction"
       WHERE "blockchain" = $1 AND "txid" = $2`,
      [this.blockchain, txid],
    );
    return row;
  }

  /** Whether the account has an outbox row with this txid: a payment (or replacement) the account sent itself. */
  async isOutgoingOf(txid: string, walletAccountId: string): Promise<boolean> {
    const [row] = await this.runner.query(
      `SELECT EXISTS (SELECT 1 FROM "btc_outgoing_transaction"
                      WHERE "blockchain" = $1 AND "txid" = $2 AND "wallet_account_id" = $3) AS "exists"`,
      [this.blockchain, txid, walletAccountId],
    );
    return row.exists;
  }

  /**
   * The unspent outputs of the transaction `txid` at `addresses`, in output order, each `taken` when a mempool
   * transaction spends it (`spent_by_txid`) or it is an input of a live prepared payment of the account or of a queued
   * or broadcast outgoing transaction (the reservations of {@link spendableOutputs}).
   */
  async parentOutputs(walletAccountId: string, txid: string, addresses: readonly string[]): Promise<ParentOutput[]> {
    const rows = await this.runner.query(
      `WITH "reserved" AS MATERIALIZED (${reservedInFlightSql('$1')})
       SELECT u."txid", u."vout", u."value", u."address",
         (u."spent_by_txid" IS NOT NULL
          OR EXISTS (SELECT 1 FROM "bitcoin_prepared_payment" p, jsonb_array_elements(p."inputs") i
                     WHERE p."wallet_account_id" = $4 AND p."blockchain" = u."blockchain"
                       AND p."submitted_at" IS NULL AND p."expires_at" > ${STATEMENT_TIME}
                       AND i->>'txid' = u."txid" AND (i->>'vout')::int = u."vout")
          OR EXISTS (SELECT 1 FROM "reserved" r WHERE r."txid" = u."txid" AND r."vout" = u."vout")) AS "taken"
       FROM "btc_utxo" u
       WHERE u."blockchain" = $1 AND u."txid" = $2 AND u."address" = ANY($3::text[])
       ORDER BY u."vout"`,
      [this.blockchain, txid, addresses, walletAccountId],
    );
    return rows.map((row: ParentOutput & { value: string }) => ({ ...row, value: Number(row.value) }));
  }

  /**
   * The account's prepared payment of either kind, single-key (a payment, a replacement or a child) or DFX Ultra, read
   * without a lock on its row. One whose row was deleted while another of its kin is left is answered as ended
   * ({@link forgottenPrepareOn}).
   */
  async readPrepared(id: string, walletAccountId: string): Promise<PreparedRow | undefined> {
    const [row] = await this.runner.query(
      `SELECT ${PREPARED_COLUMNS} FROM "bitcoin_prepared_payment"
       WHERE "id" = $1 AND "wallet_account_id" = $2 AND "blockchain" = $3`,
      [id, walletAccountId, this.blockchain],
    );
    return row ?? forgottenPrepareOn(this.runner, id, walletAccountId, this.blockchain);
  }

  /** The account's prepared payment, locked for the submit; one whose row was deleted as {@link readPrepared} answers it. */
  async lockPrepared(id: string, walletAccountId: string): Promise<PreparedRow | undefined> {
    const [row] = await this.runner.query(
      `SELECT ${PREPARED_COLUMNS} FROM "bitcoin_prepared_payment"
       WHERE "id" = $1 AND "wallet_account_id" = $2 AND "blockchain" = $3 FOR UPDATE`,
      [id, walletAccountId, this.blockchain],
    );
    return row ?? forgottenPrepareOn(this.runner, id, walletAccountId, this.blockchain);
  }

  /**
   * Releases the account's prepared payment that was never submitted: its `expires_at` becomes
   * {@link STATEMENT_TIME}, so its inputs are no longer reserved ({@link spendableOutputs}), it no longer counts as live
   * ({@link endOldestPrepares}) and a submit of it answers 410 `PrepareExpired`. An ended one stays as it is. Answers
   * `missing` when the account has no such prepared payment on this blockchain, `submitted` when it was submitted or its
   * transaction is out through another prepared payment or outside of this service ({@link outState}; it stays as it is:
   * `released` would say that nothing was sent), and `released` otherwise. Call it under the spend lock.
   */
  async releasePrepared(id: string, walletAccountId: string): Promise<'released' | 'submitted' | 'missing'> {
    const locked = await this.lockPrepared(id, walletAccountId);
    if (!locked) {
      return 'missing';
    }
    if (locked.submittedAt || (await this.outState(locked.txid)) !== null) {
      return 'submitted';
    }
    await this.runner.query(
      `UPDATE "bitcoin_prepared_payment" SET ${endNow(`'released'`)} WHERE "id" = $1 AND ${canEnd()}`,
      [id],
    );
    return 'released';
  }

  /**
   * Releases the account's earlier prepared payments of this blockchain that a new prepare of `addresses` replaces:
   * those never submitted, still live, and spending an output of one of `addresses`, whichever coins the new prepare
   * then selects. Each one's `expires_at` becomes {@link STATEMENT_TIME}, as {@link releasePrepared} does, so
   * its inputs are free for the selection of the same transaction ({@link spendableOutputs}), it no longer counts as
   * live, and a later submit of it answers 410 `PrepareExpired` (submit reads `live` under the same locks). A DFX Ultra
   * payment (`multisig_descriptor_id`) is left as it is: it spends no address of a single-key prepare
   * ({@link endMultisigPrepares}). Call it under the account's lock ({@link BitcoinSendStore.underSpendLock} with
   * the account), in the transaction that stores the new prepare: when that prepare is refused, the transaction rolls
   * back and the earlier ones stay as they were. Answers how many it released.
   */
  async releaseReplacedPrepares(walletAccountId: string, addresses: readonly string[]): Promise<number> {
    // Counted in a SELECT: the driver answers an UPDATE with its rows and the affected count, not with the rows alone.
    const [row] = await this.runner.query(
      `WITH "released" AS (
         UPDATE "bitcoin_prepared_payment" p SET ${endNow(`'superseded'`)}
         WHERE p."wallet_account_id" = $1 AND p."blockchain" = $2 AND ${canEnd('p.')}
           AND p."multisig_descriptor_id" IS NULL
           AND EXISTS (
             SELECT 1 FROM jsonb_array_elements(p."inputs") AS i WHERE i->>'address' = ANY($3::text[]))
         RETURNING p."id"
       )
       SELECT count(*)::int AS "count" FROM "released"`,
      [walletAccountId, this.blockchain, [...new Set(addresses)]],
    );
    return row.count;
  }

  /**
   * Ends the live, unsubmitted prepared payments of the account's DFX Ultra account `multisigDescriptorId`, as
   * {@link releaseReplacedPrepares} ends the single-key ones: a new payment of the Ultra account supersedes a review that
   * was left, and its coins count for the new selection. Signatures collected for the older one are of no use then
   * (`combine` and submit answer 410 `PrepareExpired`).
   */
  async endMultisigPrepares(walletAccountId: string, multisigDescriptorId: string): Promise<void> {
    await this.runner.query(
      `UPDATE "bitcoin_prepared_payment" SET ${endNow(`'superseded'`)}
       WHERE "wallet_account_id" = $1 AND "blockchain" = $2 AND "multisig_descriptor_id" = $3 AND ${canEnd()}`,
      [walletAccountId, this.blockchain, multisigDescriptorId],
    );
  }

  /**
   * Uses up a checked transaction confirmation (feature `transactionPasskeyConfirmation`, `TransactionConfirmations`)
   * in this transaction, right before {@link queue}: deletes its `confirm` challenge of the same account and session
   * while it is unused and unexpired by the database clock and the passkey that answered it is still an active passkey
   * of the account (not revoked), as `verifyConfirmation` demanded before the spend lock. The passkey's row is read
   * `FOR SHARE`: a revocation holds it `FOR UPDATE`, so a passkey revoked between the check and this statement queues
   * nothing, and one revoked later is revoked after the payment was queued. 400 `TransactionConfirmationInvalid` when
   * no such row is left (a parallel submit used it, it expired meanwhile, or its passkey was revoked); the error rolls
   * the transaction back, so nothing is queued. Null (the feature is off) changes nothing.
   *
   * The confirmation of an e-mail account (`use`) is used up by its provider in this same transaction (this runner),
   * and only while the account still has no passkey credential at all, so it never stands in for a passkey.
   */
  async useConfirmation(confirmation: UsableConfirmation | null): Promise<void> {
    return useTransactionConfirmation(this.runner, confirmation);
  }

  /**
   * Queues the signed transaction, marks the prepared payment submitted, and wakes the broadcaster: the notification
   * is delivered when this transaction commits. A row of another prepared payment with the same txid does not stop it:
   * the caller asked {@link outState} before, so such a row ended without the transaction being out. Answers false, and changes nothing, when the prepared payment has a row already.
   */
  async queue(outgoing: NewOutgoing): Promise<boolean> {
    // The wallet it spends from is the one decided when it was prepared (`insertPrepared`); it stays when the import
    // is deleted later.
    const inserted = await this.runner.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "prepare_id", "wallet_account_id", "raw_hex",
         "inputs", "amount", "fee", "destination", "encrypted_secret_id", "multisig_descriptor_id", "replaces_txid",
         "replacement_kind", "parent_txid", "sale", "swap", "open_crypto_pay_id", "handover_until")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
         (SELECT "encrypted_secret_id" FROM "bitcoin_prepared_payment" WHERE "id" = $3),
         (SELECT "multisig_descriptor_id" FROM "bitcoin_prepared_payment" WHERE "id" = $3),
         (SELECT "replaces_txid" FROM "bitcoin_prepared_payment" WHERE "id" = $3),
         (SELECT "replacement_kind" FROM "bitcoin_prepared_payment" WHERE "id" = $3),
         (SELECT "parent_txid" FROM "bitcoin_prepared_payment" WHERE "id" = $3),
         -- The sale of the payment (README.md "Sales"): its own, or for a speed-up the sale of the payment it speeds up
         -- (every version of a payment names the payment as \`replaces_txid\`). A cancellation is no sale. The same for
         -- its swap (README.md "Swap").
         ${purposeSql('sale')},
         ${purposeSql('swap')},
         -- The payment of OpenCryptoPay, and for the one its provider broadcasts the time it may be handed over until: the
         -- broadcaster leaves such a row alone.
         (SELECT "open_crypto_pay_id" FROM "bitcoin_prepared_payment" WHERE "id" = $3),
         (SELECT "handover_until" FROM "bitcoin_prepared_payment" WHERE "id" = $3))
       ON CONFLICT DO NOTHING RETURNING "id"`,
      [
        outgoing.blockchain,
        outgoing.txid,
        outgoing.prepareId,
        outgoing.walletAccountId,
        outgoing.rawHex,
        JSON.stringify(outgoing.inputs),
        outgoing.amount,
        outgoing.fee,
        outgoing.destination,
      ],
    );
    if (inserted.length === 0) {
      return false;
    }
    await this.runner.query(
      `UPDATE "bitcoin_prepared_payment" SET "submitted_at" = now() WHERE "id" = $1 AND "submitted_at" IS NULL`,
      [outgoing.prepareId],
    );
    await this.runner.query('SELECT pg_notify($1, $2)', [OUTGOING_CHANNEL, outgoing.blockchain]);
    return true;
  }
}

/**
 * The database side of sending (docs/sync-migration-plan.md, 1.5): what the sync service synced (tip, fees, watched
 * addresses, outputs, previous transactions), the prepared payments, and the outbox `btc_outgoing_transaction`.
 * Nothing here reaches anything but the database.
 */
@Injectable()
export class BitcoinSendStore implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BitcoinSendStore.name);
  private sweepTimer?: NodeJS.Timeout;

  constructor(
    private readonly dataSource: DataSource,
    // Required by the application (BitcoinModule provides the one its listener feeds); a store built without it waits
    // {@link relayFeeWaitMs} for every answer.
    @Optional() private readonly relayFees: RelayFeeAnswers = new RelayFeeAnswers(),
  ) {}

  /** Deletes prepared payments past their retention every {@link PREPARE_SWEEP_INTERVAL_MS} in each instance. */
  onModuleInit(): void {
    this.sweepTimer = setInterval(() => {
      this.sweepEnded().catch(() => this.logger.warn('Sweeping ended prepared payments failed'));
    }, PREPARE_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
  }

  /**
   * {@link SpendTransaction.sweepEnded} of every blockchain that has a prepared payment past its retention, batch by batch
   * until none waits, each batch in a transaction of its own: the prepares and submits that wait for the spend lock of
   * the blockchain get it between two batches. A blockchain whose lock is not free in time is left to the next sweep.
   */
  async sweepEnded(): Promise<void> {
    const rows: { blockchain: string }[] = await this.dataSource.query(
      `SELECT DISTINCT "blockchain" FROM "bitcoin_prepared_payment"
       WHERE "submitted_at" IS NULL AND "expires_at" <= now() - make_interval(secs => $1::double precision / 1000)
       ORDER BY "blockchain"`,
      [PREPARE_RETENTION_MS],
    );
    for (const { blockchain } of rows) {
      try {
        let read: number;
        do {
          read = await this.lockedTransaction(blockchain, null, (tx) => tx.sweepEnded(), this.lockTimeoutMs);
        } while (read === PREPARE_SWEEP_BATCH);
      } catch (error) {
        if (!isLockTimeout(error)) {
          throw error;
        }
      }
    }
  }

  async chainTip(blockchain: string): Promise<ChainTip | undefined> {
    return chainTipOn(this.dataSource, blockchain);
  }

  async feeEstimates(blockchain: string): Promise<StoredFeeEstimates | undefined> {
    const [row] = await this.dataSource.query(
      `SELECT "estimates", (extract(epoch FROM now() - "synced_at") * 1000)::double precision AS "ageMs"
       FROM "btc_fee_estimate" WHERE "blockchain" = $1`,
      [blockchain],
    );
    return row;
  }

  /** How long {@link relayFeeNow} waits for the answer; tests shorten it. */
  relayFeeWaitMs = RELAY_FEE_WAIT_MS;

  /**
   * The lowest fee rate the node relays now: asks the sync service to read it from the node and waits for that answer,
   * {@link relayFeeWaitMs} at most. Undefined when none came in time, or when the node gives no rate; an answer to an
   * earlier question is never taken. Call it without a transaction and before any lock: the question leaves with its own
   * commit, and nobody waits behind a request that waits for the node.
   */
  async relayFeeNow(blockchain: string): Promise<RelayFee | undefined> {
    const askedAt = performance.now();
    const [{ id }]: { id: string }[] = await this.dataSource.query(ASK_RELAY_FEE, [
      RELAY_FEE_REQUEST_CHANNEL,
      blockchain,
    ]);
    await this.relayFees.until(blockchain, id, this.relayFeeWaitMs);
    const [answer]: { rate: number | null }[] = await this.dataSource.query(READ_RELAY_FEE, [blockchain, id]);
    if (!answer || answer.rate === null) {
      return undefined;
    }
    return { rate: answer.rate, judges: () => performance.now() - askedAt <= RELAY_FEE_VALID_MS };
  }

  /**
   * Asks the sync service to watch the addresses (a new row, or `last_requested_at` of a known one) and records the
   * wallet account's request of each, then answers the sync status of each as the account sees it: `pending` until
   * the sync service synced the address after the account first asked for it. Answers `undefined` and writes nothing
   * when the addresses the account has not asked for yet would take it over `cap` requested addresses of the
   * blockchain, or beyond the waiting-request cap (`MAX_WAITING_REQUESTS`), under the same lock and counts as the read
   * routes (`requestWatchedAddresses`, also used by `ChainStore.requestAddresses`). The rows are written
   * in address order, so overlapping requests cannot deadlock.
   */
  async watch(
    blockchain: string,
    walletAccountId: string,
    addresses: readonly string[],
    cap: number,
  ): Promise<Map<string, WatchedStatus> | undefined> {
    const rows = await this.dataSource.transaction((manager) =>
      requestWatchedAddresses(manager, blockchain, walletAccountId, addresses, cap),
    );
    return rows && new Map(rows.map((row) => [row.address, row.status]));
  }

  /**
   * {@link watch} for a request that is refused whatever comes of it (a check or submit of a payment whose address is not
   * synced): each lock is awaited for `waitMs` at most, so another request of the account, or the sync service's expiry
   * of its requests, never holds the refusal up. `busy`: a lock was not free in time and nothing was written; the next
   * call asks again. `refused`: the caps of {@link watch}.
   */
  async watchAgain(
    blockchain: string,
    walletAccountId: string,
    addresses: readonly string[],
    cap: number,
    waitMs: number,
  ): Promise<'asked' | 'busy' | 'refused'> {
    try {
      const rows = await this.dataSource.transaction(async (manager) => {
        await setLockTimeout(manager, waitMs);
        return requestWatchedAddresses(manager, blockchain, walletAccountId, addresses, cap);
      });
      return rows ? 'asked' : 'refused';
    } catch (error) {
      if (isLockTimeout(error)) {
        return 'busy';
      }
      throw error;
    }
  }

  /**
   * The account's prepared payment of a single-key wallet, for the submit of the Bitcoin routes. A DFX Ultra payment
   * (`multisig_descriptor_id`) is not found: only the Ultra routes submit it (and `cancel` releases it). One of an
   * OpenCryptoPay payment is found only with that payment (`openCryptoPayId`): only the routes of the payment submit it.
   */
  async findPrepared(
    id: string,
    walletAccountId: string,
    blockchain: string,
    openCryptoPayId: string | null = null,
  ): Promise<PreparedRow | undefined> {
    // `handover_until` stays when the payment is purged: a transaction of the provider never becomes an ordinary one.
    const [row] = await this.dataSource.query(
      `SELECT ${PREPARED_COLUMNS} FROM "bitcoin_prepared_payment"
       WHERE "id" = $1 AND "wallet_account_id" = $2 AND "blockchain" = $3 AND "multisig_descriptor_id" IS NULL
         AND "open_crypto_pay_id" IS NOT DISTINCT FROM $4::uuid AND ($4::uuid IS NOT NULL OR "handover_until" IS NULL)`,
      [id, walletAccountId, blockchain, openCryptoPayId],
    );
    if (row) {
      return row;
    }
    // Of a deleted row nothing says any more which payment of OpenCryptoPay it was of: its transaction answers.
    const forgotten = await forgottenPrepareOn(this.dataSource, id, walletAccountId, blockchain);
    return forgotten?.multisig ? undefined : forgotten;
  }

  /**
   * Runs `read` with the reads of a spend transaction on one read-only snapshot, without the spend lock: the checks of a
   * submit for a payment that is only looked at. A write inside `read` fails.
   */
  underReadSnapshot<T>(blockchain: string, read: (tx: SpendTransaction) => Promise<T>): Promise<T> {
    return readSnapshot(this.dataSource, (db) => read(new SpendTransaction(db, blockchain)));
  }

  /** How long the transaction of {@link underSpendLock} waits for a lock; tests shorten it. */
  lockTimeoutMs = SPEND_LOCK_TIMEOUT_MS;

  /**
   * Runs `work` in one database transaction under the spend lock of the blockchain, and first under the lock of the
   * account when one is named. Prepares and submits of a blockchain see each other's reservations this way. A lock
   * that is not free within {@link lockTimeoutMs}, or within `waitMs` when that is shorter (a caller that only reads),
   * answers 503 `SpendLockBusy`, and nothing is written.
   */
  async underSpendLock<T>(
    blockchain: string,
    walletAccountId: string | null,
    work: (tx: SpendTransaction) => Promise<T>,
    waitMs = this.lockTimeoutMs,
  ): Promise<T> {
    try {
      return await this.lockedTransaction(blockchain, walletAccountId, work, Math.min(waitMs, this.lockTimeoutMs));
    } catch (error) {
      if (isLockTimeout(error)) {
        throw walletError(503, 'SpendLockBusy');
      }
      throw error;
    }
  }

  private lockedTransaction<T>(
    blockchain: string,
    walletAccountId: string | null,
    work: (tx: SpendTransaction) => Promise<T>,
    waitMs: number,
  ): Promise<T> {
    return this.dataSource.transaction(async (manager) => {
      await setLockTimeout(manager, waitMs);
      if (walletAccountId !== null) {
        await manager.query('SELECT pg_advisory_xact_lock($1::integer, hashtext($2))', [
          BITCOIN_PREPARE_ADVISORY_LOCK,
          walletAccountId,
        ]);
      }
      await manager.query('SELECT pg_advisory_xact_lock($1::integer, hashtext($2))', [
        BITCOIN_SPEND_ADVISORY_LOCK,
        blockchain,
      ]);
      return work(new SpendTransaction(manager, blockchain));
    });
  }

  /** The addresses of `addresses` the wallet account may not spend from ({@link foreignAddressesOn}). */
  foreignAddresses(blockchain: string, walletAccountId: string, addresses: readonly string[]): Promise<string[]> {
    return foreignAddressesOn(this.dataSource, blockchain, walletAccountId, addresses);
  }

  /** The outgoing transaction of the account's prepared payment. */
  async outgoingOfPrepare(
    blockchain: string,
    prepareId: string,
    walletAccountId: string,
  ): Promise<OutgoingRow | undefined> {
    const [row] = await this.dataSource.query(
      `SELECT ${OUTGOING_COLUMNS} FROM ${OUTGOING_FROM}
       WHERE o."blockchain" = $1 AND o."prepare_id" = $2 AND o."wallet_account_id" = $3`,
      [blockchain, prepareId, walletAccountId],
    );
    return row;
  }

  /**
   * The outgoing transaction `txid` that ended without getting into a block, of whichever prepared payment it was
   * submitted through: the outcome of every other prepared payment of the same transaction. `replaced` (with the version
   * that replaced it), else `rejected` after the node had taken it (the states of {@link SpendTransaction.outState}).
   */
  async endedOutgoing(blockchain: string, txid: string): Promise<OutgoingRow | undefined> {
    const [row] = await this.dataSource.query(
      `SELECT ${OUTGOING_COLUMNS} FROM ${OUTGOING_FROM}
       WHERE o."blockchain" = $1 AND o."txid" = $2
         AND (o."status" = 'replaced' OR (o."status" = 'rejected' AND o."broadcast_at" IS NOT NULL))
       ORDER BY (o."status" = 'replaced') DESC, o."created_at" DESC, o."id" DESC LIMIT 1`,
      [blockchain, txid],
    );
    return row;
  }

  /**
   * Feature `bitcoinSpeedUp`: what the incoming route reads of the unconfirmed transactions `txids` (parents a child may
   * pay for), for `speedUp` of the history: those that are out-of-date versions of a payment (`stale`, as
   * {@link SpendTransaction.staleInputs}), and the unconfirmed ancestors of each, itself included (`ancestors`, as
   * {@link SpendTransaction.mempoolAncestors} with `limit`, all in one walk, {@link SpendTransaction.mempoolAncestorsOfEach},
   * of at most `limit` + 1 statements whatever the number of txids). `cutOff`, only when not empty: the txids whose walk
   * was not finished because what it needs did not fit into the bounds all walks share (unconfirmed transactions:
   * `maxUnconfirmed` and `maxHexChars` in all; lookups: `maxLookups` in all; each level serving the rows in row order);
   * their `ancestors` are what the walk found so far. Read on `runner` when given (the read snapshot of `account`).
   */
  async speedUpParents(
    blockchain: string,
    txids: readonly string[],
    limit: number,
    runner: Runner = this.dataSource,
    maxUnconfirmed: number = MAX_WALK_UNCONFIRMED,
    maxHexChars: number = MAX_WALK_HEX_CHARS,
    maxLookups: number = MAX_WALK_LOOKUPS,
  ): Promise<{ stale: string[]; ancestors: Map<string, Map<string, MempoolAncestor>>; cutOff?: string[] }> {
    const distinct = [...new Set(txids)].sort();
    if (distinct.length === 0) {
      return { stale: [], ancestors: new Map() };
    }
    const read = new SpendTransaction(runner, blockchain);
    const { walks, cutOff } = await read.mempoolAncestorsOfEach(
      distinct,
      limit,
      maxUnconfirmed,
      maxHexChars,
      maxLookups,
    );
    return { stale: await read.staleInputs(distinct), ancestors: walks, ...(cutOff.length > 0 ? { cutOff } : {}) };
  }

  /** The account's unresolved payment of the blockchain (its oldest `queued` outbox row), read on `runner` when given. */
  unresolvedOfAccount(
    walletAccountId: string,
    blockchain: string,
    runner: Runner = this.dataSource,
  ): Promise<OutgoingRow | undefined> {
    return oldestQueued(runner, walletAccountId, blockchain);
  }

  /**
   * The outgoing transactions of one wallet of the account (`importId` null: the passkey wallet, as recorded when each
   * was queued) that are not final yet, and those that became final within `recentMs`, newest first. Read on `runner`
   * when given (the read snapshot of `account`).
   */
  async outgoingOfAccount(
    walletAccountId: string,
    blockchain: string,
    recentMs: number,
    limit: number,
    importId: string | null,
    runner: Runner = this.dataSource,
    speedUp = false,
  ): Promise<OutgoingRow[]> {
    const spentOnward = spentOnwardColumn(speedUp, `o."replaces_txid" IS NULL AND o."status" = 'broadcast'`);
    return runner.query(
      `SELECT ${OUTGOING_COLUMNS}${spentOnward} FROM ${OUTGOING_FROM}
       WHERE o."wallet_account_id" = $1 AND o."blockchain" = $2
         AND (o."status" IN ('queued', 'broadcast')
              OR o."updated_at" > now() - make_interval(secs => $3::double precision / 1000))
         AND o."encrypted_secret_id" IS NOT DISTINCT FROM $5::uuid AND o."multisig_descriptor_id" IS NULL
       ORDER BY o."created_at" DESC, o."txid" LIMIT $4`,
      [walletAccountId, blockchain, recentMs, limit, importId],
    );
  }

  /**
   * The sales of the account's sent transactions of the blockchain (README.md "Sales"), by txid: every outbox row with a
   * `sale` (a payment of a sale and its speed-ups), newest first, at most `limit`. A row whose stored sale does not read
   * back ({@link storedSale}) is left out.
   */
  async salesOfAccount(
    walletAccountId: string,
    blockchain: string,
    limit: number,
    runner: Runner = this.dataSource,
  ): Promise<Map<string, BitcoinSale>> {
    const rows: { txid: string; sale: unknown }[] = await runner.query(
      `SELECT o."txid", o."sale" FROM "btc_outgoing_transaction" o
       WHERE o."wallet_account_id" = $1 AND o."blockchain" = $2 AND o."sale" IS NOT NULL
       ORDER BY o."created_at" DESC, o."txid" LIMIT $3`,
      [walletAccountId, blockchain, limit],
    );
    const sales = new Map<string, BitcoinSale>();
    for (const row of rows) {
      const sale = storedSale(row.sale);
      if (sale) {
        sales.set(row.txid, sale);
      }
    }
    return sales;
  }

  /** The swaps of the account's sent transactions of the blockchain (README.md "Swap"), as {@link salesOfAccount}. */
  async swapsOfAccount(
    walletAccountId: string,
    blockchain: string,
    limit: number,
    runner: Runner = this.dataSource,
  ): Promise<Map<string, PaymentSwap>> {
    const rows: { txid: string; swap: unknown }[] = await runner.query(
      `SELECT o."txid", o."swap" FROM "btc_outgoing_transaction" o
       WHERE o."wallet_account_id" = $1 AND o."blockchain" = $2 AND o."swap" IS NOT NULL
       ORDER BY o."created_at" DESC, o."txid" LIMIT $3`,
      [walletAccountId, blockchain, limit],
    );
    const swaps = new Map<string, PaymentSwap>();
    for (const row of rows) {
      const swap = storedSwap(row.swap);
      if (swap) {
        swaps.set(row.txid, swap);
      }
    }
    return swaps;
  }

  /**
   * Whether `addresses` belong to more than one wallet of the account ({@link spendWallet}; a descriptor of another
   * account counts for nothing, so the answer tells nothing about it). A payment spends from one wallet only.
   */
  async spansWallets(blockchain: string, walletAccountId: string, addresses: readonly string[]): Promise<boolean> {
    const [row]: { wallets: number }[] = await this.dataSource.query(
      `SELECT count(DISTINCT ${spendWallet('$1', '$3', '"a"."address"')})::int AS "wallets"
       FROM unnest($2::text[]) AS "a"("address")`,
      [blockchain, addresses, walletAccountId],
    );
    return row.wallets > 1;
  }
}
