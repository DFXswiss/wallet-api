import { HttpException, Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomInt } from 'node:crypto';
import { walletError } from '../common/wallet-error';
import { Queryable } from '../database/read-snapshot';
import { BitcoinPreparedInput, BitcoinPreparedOutput } from '../entities/bitcoin-prepared-payment.entity';
import {
  MAX_LIVE_PREPARES,
  MAX_PREVIOUS_TRANSACTIONS_BYTES,
  MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
  PREPARE_TTL_MS,
} from './bitcoin-limits';
import {
  BitcoinNetwork,
  DUST_THRESHOLD,
  decodeDestination,
  decodeWalletAddress,
  decodeWalletAddresses,
} from './bitcoin-network';
import { AMOUNT_PATTERN, BitcoinPrepareRequestDto, BitcoinPrepareResponseDto } from './bitcoin-prepare.dto';
import { BitcoinSendStore, OutgoingRow, PreparedRow, SpendTransaction, WatchedStatus } from './bitcoin-send.store';
import { BitcoinOutgoingDto, BitcoinSubmitRequestDto, BitcoinSubmitResponseDto } from './bitcoin-submit.dto';
import { CoinSelection, CoinSelectionRequest, MAX_MONEY_SATS, SelectableUtxo, selectCoins } from './coin-selection';
import { FEE_RATE_CHOICES, FeeRates, MAX_FEE_RATE_SAT_PER_VB, feeRatesFromEstimates } from './fee-estimates';
import { MAX_INDEX_LAG_BLOCKS, MAX_TIP_AGE_MS } from './chain/chain-account';
import { chainNetwork } from './chain/chain-networks';
import { FINAL_SEQUENCE, RBF_SEQUENCE, buildUnsignedPayment } from './psbt-builder';
import {
  MAX_PREVIOUS_TRANSACTION_BYTES,
  ParsedTransaction,
  PreparedPrevout,
  extractFromPsbt,
  hasValidP2wpkhSignatures,
  isSignedP2wpkh,
  outpointKey,
  parseRawTransaction,
  parseTransactionHex,
} from './raw-transaction';

// The tip row must be at most MAX_TIP_AGE_MS old and the index at most MAX_INDEX_LAG_BLOCKS behind its node; more,
// and its outputs may already be spent. The read routes use the same limits for `complete`.
export { MAX_INDEX_LAG_BLOCKS, MAX_TIP_AGE_MS };

/** Fee estimates must be at most this old (docs/sync-migration-plan.md, 1.4). */
export const MAX_FEE_AGE_MS = 2 * 60_000;

/** `Retry-After` of the answers that wait for the sync service, in seconds. */
export const SYNC_RETRY_AFTER_SECONDS = 5;

/** The answers after which the client tries again later; they carry `Retry-After`. */
export const RETRY_LATER_CODES: ReadonlySet<string> = new Set([
  'AccountSyncPending',
  'ChainSyncStale',
  'FeeEstimatesStale',
]);

/** Outgoing transactions that became final within this time stay in the account view. */
export const OUTGOING_RECENT_MS = 7 * 24 * 60 * 60 * 1000;

/** Outgoing transactions in one account view. */
export const MAX_OUTGOING_IN_VIEW = 50;

/** How long submit waits on the database for the broadcaster's first result, and how often it looks. */
export type SubmitTiming = { waitMs: number; pollMs: number };
export const SUBMIT_TIMING = Symbol('SUBMIT_TIMING');
export const DEFAULT_SUBMIT_TIMING: SubmitTiming = { waitMs: 5_000, pollMs: 100 };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A selected input with the script of its wallet address. */
type SpentInput = { txid: string; vout: number; value: number; script: Uint8Array };

/** Previous transactions read for one prepare, by txid. */
type PreviousTransactions = Map<string, ParsedTransaction>;

export type SubmitResult = { httpStatus: 200 | 202; body: BitcoinSubmitResponseDto };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `max`, or an integer number of sats from 1 to 21 million BTC. Throws 400 `AmountInvalid`. */
export function parseAmount(raw: unknown): number | 'max' {
  if (typeof raw !== 'string' || !AMOUNT_PATTERN.test(raw)) {
    throw walletError(400, 'AmountInvalid');
  }
  if (raw === 'max') {
    return 'max';
  }
  const amount = Number(raw);
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > MAX_MONEY_SATS) {
    throw walletError(400, 'AmountInvalid');
  }
  return amount;
}

// The network of a sending route follows the rule of the database read routes (`chainNetwork` of step 3): a known
// Bitcoin network, `BitcoinRegtest` only on stg, dev, and loc, otherwise 404 `EsploraNotConfigured`. A known network
// the sync service does not sync has no tip row and answers 503 `ChainSyncStale`. The spending addresses are decoded
// like the wallet addresses of `account` (`decodeWalletAddresses`).

/** Stored estimates (target blocks to sat/vB); entries that are no positive target with a positive rate are ignored. */
export function storedEstimates(estimates: unknown): Map<number, number> {
  const parsed = new Map<number, number>();
  if (!estimates || typeof estimates !== 'object' || Array.isArray(estimates)) {
    return parsed;
  }
  for (const [key, value] of Object.entries(estimates as Record<string, unknown>)) {
    if (/^[1-9][0-9]{0,4}$/.test(key) && typeof value === 'number' && Number.isFinite(value) && value > 0) {
      parsed.set(Number(key), value);
    }
  }
  return parsed;
}

function iso(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

/** The account view of one outgoing transaction. */
export function outgoingView(row: OutgoingRow): BitcoinOutgoingDto {
  return {
    txid: row.txid,
    prepareId: row.prepareId,
    status: row.status,
    amount: Number(row.amount),
    fee: Number(row.fee),
    destination: row.destination,
    createdAt: row.createdAt.toISOString(),
    broadcastAt: iso(row.broadcastAt),
    confirmedAt: iso(row.confirmedAt),
    blockHeight: row.blockHeight,
    attempts: row.attempts,
    reason: row.status === 'rejected' || row.status === 'failed' ? row.lastError : null,
  };
}

/**
 * Sending through the database (docs/sync-migration-plan.md, 1.5, step 6). `prepare` builds the PSBT from the outputs
 * and previous transactions the sync service stored, reserving its inputs; `submit` checks the signed transaction
 * against the prepared payment and queues it in `btc_outgoing_transaction`; the broadcaster of the sync service sends
 * it over Electrum. Nothing here reaches anything but the database (docs/architecture-rule.md).
 */
@Injectable()
export class BitcoinSendService {
  private readonly timing: SubmitTiming;

  constructor(
    private readonly config: ConfigService,
    private readonly store: BitcoinSendStore,
    @Optional() @Inject(SUBMIT_TIMING) timing?: SubmitTiming,
  ) {
    this.timing = timing ?? DEFAULT_SUBMIT_TIMING;
  }

  private get environment(): string | undefined {
    return this.config.get<string>('ENVIRONMENT');
  }

  async prepare(
    walletAccountId: string,
    blockchain: string,
    dto: BitcoinPrepareRequestDto,
  ): Promise<BitcoinPrepareResponseDto> {
    const network = chainNetwork(this.environment, blockchain);
    const wallet = decodeWalletAddresses(network, dto.addresses);
    const change = decodeWalletAddress(network, dto.changeAddress);
    const destination = decodeDestination(network, dto.destination);
    const own = new Set([...wallet.map((decoded) => decoded.address), change.address]);
    if (own.has(destination.address) && dto.allowOwnDestination !== true) {
      throw walletError(422, 'DestinationIsOwnAddress');
    }
    const amount = parseAmount(dto.amount);
    // A cheap, unlocked look first; the locked count below stays the binding check.
    if ((await this.store.countLive(walletAccountId)) >= MAX_LIVE_PREPARES) {
      throw walletError(429, 'PrepareRateLimited');
    }
    const feeRate = await this.resolveFeeRate(network, dto);
    const rbf = dto.rbf !== false;
    const includeUnconfirmed = dto.includeUnconfirmed === true;
    await this.assertChainSynced(blockchain);
    await this.assertAddressesSynced(
      blockchain,
      walletAccountId,
      wallet.map((decoded) => decoded.address),
      change.address,
    );

    const scripts = new Map(wallet.map((decoded) => [decoded.address, decoded.script]));
    return this.store.underSpendLock(blockchain, walletAccountId, async (tx) => {
      const utxos = (await tx.spendableOutputs([...scripts.keys()]))
        .map((output): SelectableUtxo => ({
          txid: output.txid,
          vout: output.vout,
          value: output.value,
          address: output.address,
          confirmed: output.blockHeight !== null,
        }))
        .filter((utxo) => includeUnconfirmed || utxo.confirmed);

      const { selection, spent, previous, oversized } = await this.selectWithinPsbtBound(tx, utxos, scripts, {
        amount,
        feeRate,
        destinationScriptLength: destination.script.length,
        destinationDust: DUST_THRESHOLD[destination.type],
      });

      const outputs: Array<BitcoinPreparedOutput & { script: Uint8Array }> = [
        { address: destination.address, value: selection.amount, kind: 'destination', script: destination.script },
      ];
      if (selection.change > 0) {
        const changeOutput = {
          address: change.address,
          value: selection.change,
          kind: 'change' as const,
          script: change.script,
        };
        // The change position is random so that it does not mark which output is the payment.
        if (randomInt(2) === 0) {
          outputs.unshift(changeOutput);
        } else {
          outputs.push(changeOutput);
        }
      }
      const sequence = rbf ? RBF_SEQUENCE : FINAL_SEQUENCE;
      const unsigned = buildUnsignedPayment(
        spent.map((input) => ({
          ...input,
          previousTransaction: (previous.get(input.txid) as ParsedTransaction).withoutWitness,
        })),
        outputs.map((output) => ({ value: output.value, script: output.script })),
        sequence,
      );

      const inputs: BitcoinPreparedInput[] = selection.inputs.map(({ txid, vout, value, address }) => ({
        txid,
        vout,
        value,
        address,
      }));
      const storedOutputs: BitcoinPreparedOutput[] = outputs.map(({ address, value, kind }) => ({
        address,
        value,
        kind,
      }));
      await tx.sweepExpired();
      if ((await tx.countLive(walletAccountId)) >= MAX_LIVE_PREPARES) {
        throw walletError(429, 'PrepareRateLimited');
      }
      const record = await tx.insertPrepared({
        walletAccountId,
        blockchain,
        txid: unsigned.txid,
        psbt: unsigned.storedPsbt,
        inputs,
        outputs: storedOutputs,
        amount: selection.amount,
        fee: selection.fee,
        feeRate,
        ttlMs: PREPARE_TTL_MS,
      });

      return {
        prepareId: record.id,
        expiresAt: record.expiresAt.toISOString(),
        blockchain,
        psbt: unsigned.psbt,
        txid: unsigned.txid,
        destination: destination.address,
        amount: selection.amount,
        fee: selection.fee,
        feeRate,
        change: selection.change,
        changeAddress: selection.change > 0 ? change.address : null,
        changeAddedToFee: selection.changeAddedToFee,
        vsize: selection.vsize,
        rbf,
        totalInput: selection.totalInput,
        uneconomicalUtxos: selection.uneconomicalUtxos,
        oversizedUtxos: oversized,
        inputs,
        outputs: storedOutputs,
      };
    });
  }

  /**
   * Checks the signed transaction against the prepared payment and queues it for the broadcaster (one database
   * transaction, under the spend lock). Then waits up to {@link DEFAULT_SUBMIT_TIMING} on the database for the
   * broadcaster's first result: 200 `broadcast` (or `confirmed`), 202 `queued`, 422 `BroadcastRejected`, 502
   * `BroadcastFailed`. A repeated submit of the same payment answers the status of the queued row.
   */
  async submit(walletAccountId: string, blockchain: string, dto: BitcoinSubmitRequestDto): Promise<SubmitResult> {
    const network = chainNetwork(this.environment, blockchain);
    // A prepareId that is not a UUID can never name a prepared payment.
    if (typeof dto.prepareId !== 'string' || !UUID_PATTERN.test(dto.prepareId)) {
      throw walletError(404, 'PrepareNotFound');
    }
    const hasHex = dto.transactionHex !== undefined && dto.transactionHex !== null;
    const hasPsbt = dto.psbt !== undefined && dto.psbt !== null;
    if (hasHex === hasPsbt) {
      throw walletError(400, 'SubmitPayloadInvalid');
    }
    const raw = hasHex ? parseTransactionHex(dto.transactionHex) : extractFromPsbt(dto.psbt);
    const tx = parseRawTransaction(raw);
    const record = await this.store.findPrepared(dto.prepareId, walletAccountId, blockchain);
    if (!record) {
      throw walletError(404, 'PrepareNotFound');
    }
    if (tx.txid !== record.txid) {
      throw walletError(422, 'TransactionMismatch');
    }
    // The txid commits to no witness data, so an unsigned or badly signed body has the prepared txid too. The
    // signature shape is checked before the idempotent answer: only a fully signed spend of the prepared inputs is
    // ever queued or confirmed as submitted.
    const prevouts = new Map<string, PreparedPrevout>(
      record.inputs.map((input) => [
        outpointKey(input.txid, input.vout),
        { script: decodeWalletAddress(network, input.address).script, value: input.value },
      ]),
    );
    const prevoutScripts = new Map([...prevouts].map(([key, prevout]) => [key, prevout.script]));
    if (!isSignedP2wpkh(tx, prevoutScripts)) {
      throw walletError(400, 'TransactionNotSigned');
    }
    // A signature the node would refuse must not be queued: the row would keep the inputs reserved while the
    // broadcaster tries it again for a day.
    if (!hasValidP2wpkhSignatures(tx, prevouts)) {
      throw walletError(422, 'SignatureInvalid');
    }
    // Only this prepared payment's own row answers: a row of another payment (another account's, or a final one of
    // the same transaction) neither answers this submit nor keeps it from being queued.
    const known = await this.store.outgoingOfPrepare(blockchain, record.id, walletAccountId);
    if (known) {
      return this.answer(blockchain, record, true);
    }
    if (record.submittedAt) {
      // Sent before the outbox existed; there is no row to follow.
      return {
        httpStatus: 200,
        body: { txid: record.txid, prepareId: record.id, status: 'broadcast', alreadySubmitted: true },
      };
    }
    if (!record.live) {
      throw walletError(410, 'PrepareExpired');
    }
    const queued = await this.store.underSpendLock(blockchain, null, async (spend) => {
      const locked = await spend.lockPrepared(record.id, walletAccountId);
      if (!locked || locked.submittedAt) {
        // A parallel submit of the same payment was first; its row is answered below.
        return false;
      }
      if (!locked.live) {
        throw walletError(410, 'PrepareExpired');
      }
      const destination = locked.outputs.find((output) => output.kind === 'destination') as BitcoinPreparedOutput;
      return spend.queue({
        blockchain,
        txid: locked.txid,
        prepareId: locked.id,
        walletAccountId,
        rawHex: raw.toString('hex'),
        inputs: locked.inputs,
        amount: Number(locked.amount),
        fee: Number(locked.fee),
        destination: destination.address,
      });
    });
    return this.answer(blockchain, record, !queued);
  }

  /**
   * The account's outgoing transactions that are not final yet or became final recently, newest first. `account`
   * reads them on its read snapshot (`db`), so they agree with its outputs.
   */
  async outgoing(walletAccountId: string, blockchain: string, db?: Queryable): Promise<BitcoinOutgoingDto[]> {
    const rows = await this.store.outgoingOfAccount(
      walletAccountId,
      blockchain,
      OUTGOING_RECENT_MS,
      MAX_OUTGOING_IN_VIEW,
      db,
    );
    return rows.map(outgoingView);
  }

  /** Waits for the broadcaster's first result, then maps the row to the answer of submit. */
  private async answer(blockchain: string, record: PreparedRow, alreadySubmitted: boolean): Promise<SubmitResult> {
    const row = await this.waitForResult(blockchain, record);
    const status = row?.status ?? 'queued';
    if (status === 'rejected') {
      throw walletError(422, 'BroadcastRejected');
    }
    if (status === 'failed') {
      throw walletError(502, 'BroadcastFailed');
    }
    return {
      httpStatus: status === 'queued' ? 202 : 200,
      body: { txid: record.txid, prepareId: record.id, status, alreadySubmitted },
    };
  }

  /**
   * Reads the prepared payment's outgoing row until the broadcaster has tried it once (or it is final), at most for
   * the wait time. The row of a transaction that is still queued after that is answered as it is.
   */
  private async waitForResult(blockchain: string, record: PreparedRow): Promise<OutgoingRow | undefined> {
    const deadline = Date.now() + this.timing.waitMs;
    for (;;) {
      const row = await this.store.outgoingOfPrepare(blockchain, record.id, record.walletAccountId);
      if (!row || row.status !== 'queued' || row.attempts > 0 || Date.now() >= deadline) {
        return row;
      }
      await sleep(Math.min(this.timing.pollMs, Math.max(0, deadline - Date.now())));
    }
  }

  /** 503 `ChainSyncStale` while the sync service has no current tip or its index lags behind its node. */
  private async assertChainSynced(blockchain: string): Promise<void> {
    const tip = await this.store.chainTip(blockchain);
    if (
      !tip ||
      tip.ageMs > MAX_TIP_AGE_MS ||
      (tip.nodeHeight !== null && tip.nodeHeight - tip.height > MAX_INDEX_LAG_BLOCKS)
    ) {
      throw walletError(503, 'ChainSyncStale');
    }
  }

  /**
   * Asks the sync service to watch the spending addresses and the change address, answers 403 `AddressNotOwned` when
   * a spending address belongs to another wallet account (`BitcoinSendStore.foreignAddresses`), and 409
   * `AccountSyncPending` while a spending address is not synced (new, rolled back, or failed last time). The ownership
   * is checked after the watch request, so an address no account asked for before becomes this account's and is
   * answered as pending, like before.
   */
  private async assertAddressesSynced(
    blockchain: string,
    walletAccountId: string,
    addresses: readonly string[],
    changeAddress: string,
  ): Promise<void> {
    const statuses = await this.store.watch(
      blockchain,
      walletAccountId,
      [...new Set([...addresses, changeAddress])],
      MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
    );
    if (!statuses) {
      throw walletError(409, 'TooManyAddresses');
    }
    if ((await this.store.foreignAddresses(blockchain, walletAccountId, addresses)).length > 0) {
      throw walletError(403, 'AddressNotOwned');
    }
    const synced = (address: string) => (statuses.get(address) as WatchedStatus) === 'synced';
    if (!addresses.every(synced)) {
      throw walletError(409, 'AccountSyncPending');
    }
  }

  /**
   * Selects the inputs and reads their previous transactions (stored by the sync service, without witness) for the
   * PSBT's `nonWitnessUtxo`. The PSBT holds a copy of a previous transaction for every input that spends it, and these
   * copies may add up to {@link MAX_PREVIOUS_TRANSACTIONS_BYTES}; while they add up to more, the input with the largest
   * previous transaction is left out (`oversized`) and the selection runs again. When the remaining outputs cannot pay
   * the request, the prepare answers 422 `PsbtTooLarge` instead of the selection's own answer.
   */
  private async selectWithinPsbtBound(
    tx: SpendTransaction,
    utxos: SelectableUtxo[],
    scripts: Map<string, Uint8Array>,
    request: Omit<CoinSelectionRequest, 'utxos'>,
  ): Promise<{ selection: CoinSelection; spent: SpentInput[]; previous: PreviousTransactions; oversized: number }> {
    const previous: PreviousTransactions = new Map();
    const excluded = new Set<string>();
    for (;;) {
      let selection: CoinSelection;
      try {
        selection = selectCoins({
          ...request,
          utxos: utxos.filter((utxo) => !excluded.has(outpointKey(utxo.txid, utxo.vout))),
        });
      } catch (error) {
        if (excluded.size > 0 && error instanceof HttpException && error.getStatus() === 422) {
          throw walletError(422, 'PsbtTooLarge');
        }
        throw error;
      }
      const spent = selection.inputs.map(({ txid, vout, value, address }) => ({
        txid,
        vout,
        value,
        script: scripts.get(address) as Uint8Array,
      }));
      await this.readPreviousTransactions(tx, spent, previous);
      const size = (input: SpentInput) => (previous.get(input.txid) as ParsedTransaction).withoutWitness.length;
      const embedded = spent.reduce((sum, input) => sum + size(input), 0);
      if (embedded <= MAX_PREVIOUS_TRANSACTIONS_BYTES) {
        return { selection, spent, previous, oversized: excluded.size };
      }
      const heaviest = spent.reduce((largest, input) => (size(input) > size(largest) ? input : largest));
      excluded.add(outpointKey(heaviest.txid, heaviest.vout));
    }
  }

  /**
   * Reads every previous transaction of `inputs` that is not in `previous` yet from `btc_transaction`. Each must be
   * stored, parse with the requested txid, and pay exactly the output's value to the wallet address's script at
   * `vout`. Anything else means the sync service is in the middle of an update (a reorg, a replaced transaction): 409
   * `AccountSyncPending`, and the client tries again.
   */
  private async readPreviousTransactions(
    tx: SpendTransaction,
    inputs: SpentInput[],
    previous: PreviousTransactions,
  ): Promise<void> {
    const missing = [...new Set(inputs.map((input) => input.txid))].filter((txid) => !previous.has(txid));
    const stored = missing.length > 0 ? await tx.previousTransactions(missing) : new Map<string, string>();
    for (const txid of missing) {
      const hex = stored.get(txid);
      let parsed: ParsedTransaction | undefined;
      try {
        parsed =
          hex === undefined ? undefined : parseRawTransaction(Buffer.from(hex, 'hex'), MAX_PREVIOUS_TRANSACTION_BYTES);
      } catch {
        parsed = undefined;
      }
      if (!parsed || parsed.txid !== txid) {
        throw walletError(409, 'AccountSyncPending');
      }
      previous.set(txid, parsed);
    }
    for (const input of inputs) {
      const output = (previous.get(input.txid) as ParsedTransaction).outputs[input.vout];
      if (!output || output.value !== BigInt(input.value) || !output.script.equals(Buffer.from(input.script))) {
        throw walletError(409, 'AccountSyncPending');
      }
    }
  }

  private async resolveFeeRate(network: BitcoinNetwork, dto: BitcoinPrepareRequestDto): Promise<number> {
    const hasChoice = dto.feeRate !== undefined && dto.feeRate !== null;
    const hasExplicit = dto.feeRateSatPerVb !== undefined && dto.feeRateSatPerVb !== null;
    if (hasChoice === hasExplicit) {
      throw walletError(400, 'FeeRateChoiceInvalid');
    }
    if (hasExplicit) {
      const rate = dto.feeRateSatPerVb;
      if (!Number.isSafeInteger(rate) || rate < 1 || rate > MAX_FEE_RATE_SAT_PER_VB) {
        throw walletError(400, 'FeeRateChoiceInvalid');
      }
      return rate;
    }
    if (!FEE_RATE_CHOICES.includes(dto.feeRate)) {
      throw walletError(400, 'FeeRateChoiceInvalid');
    }
    return (await this.feeRates(network))[dto.feeRate];
  }

  /**
   * The fee rates from `btc_fee_estimate`: 503 `FeeEstimatesStale` when the row is missing or older than
   * {@link MAX_FEE_AGE_MS}; without any estimate the fallback rates of regtest and testnet4 outside `prd`, else 503
   * `FeeEstimatesUnavailable`.
   */
  private async feeRates(network: BitcoinNetwork): Promise<FeeRates> {
    const stored = await this.store.feeEstimates(network.blockchain);
    if (!stored || stored.ageMs > MAX_FEE_AGE_MS) {
      throw walletError(503, 'FeeEstimatesStale');
    }
    const rates = feeRatesFromEstimates(storedEstimates(stored.estimates));
    if (rates) {
      return rates;
    }
    if (network.feeFallback && this.environment !== undefined && this.environment !== 'prd') {
      return { ...network.feeFallback };
    }
    throw walletError(503, 'FeeEstimatesUnavailable');
  }
}
