import { HttpException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomInt } from 'node:crypto';
import { walletError } from '../common/wallet-error';
import { BitcoinPreparedInput, BitcoinPreparedOutput } from '../entities/bitcoin-prepared-payment.entity';
import { ProxyService } from '../proxy/proxy.service';
import {
  AccountView,
  AddressData,
  DEFAULT_HISTORY_LIMIT,
  MAX_HISTORY_LIMIT,
  buildAccountView,
  parseAddressStats,
  parseTipHeight,
  parseTransactions,
  parseUtxos,
} from './account-view';
import { BitcoinAccountRequestDto } from './bitcoin-account.dto';
import { BitcoinFeesResponseDto } from './bitcoin-fees.dto';
import {
  ESPLORA_CONCURRENCY,
  MAX_LIVE_PREPARES,
  MAX_PREVIOUS_TRANSACTIONS_BYTES,
  MAX_PREVIOUS_TRANSACTIONS_READ_BYTES,
  PREPARE_TTL_MS,
} from './bitcoin-limits';
import {
  BitcoinNetwork,
  DUST_THRESHOLD,
  DecodedAddress,
  decodeDestination,
  decodeWalletAddress,
} from './bitcoin-network';
import { BitcoinPaymentStore } from './bitcoin-payment.store';
import {
  decodeWalletAddresses,
  esploraText,
  esploraJson as readEsploraJson,
  resolveBitcoinNetwork,
} from './bitcoin-request';
import { AMOUNT_PATTERN, BitcoinPrepareRequestDto, BitcoinPrepareResponseDto } from './bitcoin-prepare.dto';
import { BitcoinSubmitRequestDto, BitcoinSubmitResponseDto } from './bitcoin-submit.dto';
import { CoinSelection, CoinSelectionRequest, MAX_MONEY_SATS, SelectableUtxo, selectCoins } from './coin-selection';
import {
  FEE_RATE_CHOICES,
  FeeRates,
  MAX_FEE_RATE_SAT_PER_VB,
  feeRatesFromEstimates,
  parseFeeEstimates,
} from './fee-estimates';
import { FINAL_SEQUENCE, RBF_SEQUENCE, buildUnsignedPayment } from './psbt-builder';
import {
  MAX_PREVIOUS_TRANSACTION_BYTES,
  ParsedTransaction,
  extractFromPsbt,
  isSignedP2wpkh,
  outpointKey,
  parseRawTransaction,
  parseTransactionHex,
} from './raw-transaction';

/** Node answers for a transaction it already has, in the mempool or in a block. */
const ALREADY_KNOWN =
  /txn-already-in-mempool|txn-already-known|already in (the )?block ?chain|outputs already in utxo set/i;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A selected input with the script of its wallet address. */
type SpentInput = { txid: string; vout: number; value: number; script: Uint8Array };

/** Previous transactions read for one prepare, by txid. */
type PreviousTransactions = Map<string, ParsedTransaction>;

export async function mapLimit<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await run(items[index]);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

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

@Injectable()
export class BitcoinService {
  constructor(
    private readonly config: ConfigService,
    private readonly proxy: ProxyService,
    private readonly store: BitcoinPaymentStore,
  ) {}

  async account(blockchain: string, dto: BitcoinAccountRequestDto): Promise<AccountView> {
    const network = this.network(blockchain);
    const addresses = this.walletAddresses(network, dto.addresses).map((decoded) => decoded.address);
    const historyLimit = dto.historyLimit ?? DEFAULT_HISTORY_LIMIT;
    if (!Number.isInteger(historyLimit) || historyLimit < 1 || historyLimit > MAX_HISTORY_LIMIT) {
      throw walletError(400, 'HistoryLimitInvalid');
    }
    const tipHeight = parseTipHeight(await this.esploraJson(blockchain, 'blocks/tip/height'));
    const data = await mapLimit(addresses, ESPLORA_CONCURRENCY, async (address): Promise<AddressData> => {
      const stats = parseAddressStats(await this.esploraJson(blockchain, `address/${address}`));
      if (stats.chainTxCount + stats.mempoolTxCount === 0) {
        return { address, stats, utxos: [], transactions: [] };
      }
      const utxos = parseUtxos(await this.esploraJson(blockchain, `address/${address}/utxo`));
      const transactions = parseTransactions(await this.esploraJson(blockchain, `address/${address}/txs`));
      return { address, stats, utxos, transactions };
    });
    return buildAccountView(blockchain, tipHeight, data, historyLimit);
  }

  async fees(blockchain: string): Promise<BitcoinFeesResponseDto> {
    const network = this.network(blockchain);
    const { rates, source } = await this.feeRates(network);
    return { blockchain, source, unit: 'sat/vB', rates };
  }

  async prepare(
    walletAccountId: string,
    blockchain: string,
    dto: BitcoinPrepareRequestDto,
  ): Promise<BitcoinPrepareResponseDto> {
    const network = this.network(blockchain);
    const wallet = this.walletAddresses(network, dto.addresses);
    const change = decodeWalletAddress(network, dto.changeAddress);
    const destination = decodeDestination(network, dto.destination);
    const own = new Set([...wallet.map((decoded) => decoded.address), change.address]);
    if (own.has(destination.address) && dto.allowOwnDestination !== true) {
      throw walletError(422, 'DestinationIsOwnAddress');
    }
    const amount = parseAmount(dto.amount);
    // A cheap, unlocked look before any Esplora read; the locked count in store.create stays the binding check.
    if ((await this.store.countLive(walletAccountId, new Date())) >= MAX_LIVE_PREPARES) {
      throw walletError(429, 'PrepareRateLimited');
    }
    const feeRate = await this.resolveFeeRate(network, dto);
    const rbf = dto.rbf !== false;
    const includeUnconfirmed = dto.includeUnconfirmed === true;

    const scripts = new Map(wallet.map((decoded) => [decoded.address, decoded.script]));
    const lists = await mapLimit(wallet, ESPLORA_CONCURRENCY, async ({ address }) =>
      parseUtxos(await this.esploraJson(blockchain, `address/${address}/utxo`)).map((utxo): SelectableUtxo => ({
        txid: utxo.txid,
        vout: utxo.vout,
        value: utxo.value,
        address,
        confirmed: utxo.confirmed,
      })),
    );
    const unique = new Map<string, SelectableUtxo>();
    lists.flat().forEach((utxo) => unique.set(`${utxo.txid}:${utxo.vout}`, utxo));
    const utxos = [...unique.values()].filter((utxo) => includeUnconfirmed || utxo.confirmed);

    const { selection, spent, previous, oversized } = await this.selectWithinPsbtBound(blockchain, utxos, scripts, {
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
    const now = new Date();
    const expiresAt = new Date(now.getTime() + PREPARE_TTL_MS);
    const record = await this.store.create(
      {
        walletAccountId,
        blockchain,
        txid: unsigned.txid,
        psbt: unsigned.storedPsbt,
        inputs,
        outputs: storedOutputs,
        amount: String(selection.amount),
        fee: String(selection.fee),
        feeRate,
        expiresAt,
      },
      now,
    );

    return {
      prepareId: record.id,
      expiresAt: expiresAt.toISOString(),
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
  }

  async submit(
    walletAccountId: string,
    blockchain: string,
    dto: BitcoinSubmitRequestDto,
  ): Promise<BitcoinSubmitResponseDto> {
    const network = this.network(blockchain);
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
    await this.sweepExpired();
    const record = await this.store.find(dto.prepareId, walletAccountId, blockchain);
    if (!record) {
      throw walletError(404, 'PrepareNotFound');
    }
    if (tx.txid !== record.txid) {
      throw walletError(422, 'TransactionMismatch');
    }
    // The txid commits to no witness data, so an unsigned or badly signed body has the prepared txid too. The
    // signature shape is checked before the idempotent answer: only a fully signed spend of the prepared inputs is
    // ever confirmed as submitted.
    const prevoutScripts = new Map(
      record.inputs.map((input) => [
        outpointKey(input.txid, input.vout),
        decodeWalletAddress(network, input.address).script,
      ]),
    );
    if (!isSignedP2wpkh(tx, prevoutScripts)) {
      throw walletError(400, 'TransactionNotSigned');
    }
    if (record.submittedAt) {
      return { txid: record.txid, prepareId: record.id, alreadySubmitted: true };
    }
    if (record.expiresAt.getTime() <= Date.now()) {
      throw walletError(410, 'PrepareExpired');
    }
    const alreadyKnown = await this.broadcast(blockchain, raw, record.txid);
    await this.store.markSubmitted(record.id, walletAccountId, new Date());
    return { txid: record.txid, prepareId: record.id, alreadySubmitted: alreadyKnown };
  }

  /**
   * Selects the inputs and reads their previous transactions for the PSBT's `nonWitnessUtxo`. Inputs are left out and
   * the selection runs again, `oversized` counting them, in two cases:
   * - Their previous transaction could not be read within {@link MAX_PREVIOUS_TRANSACTIONS_READ_BYTES} (see
   *   {@link readPreviousTransactions}).
   * - The PSBT holds a copy of a previous transaction (without witness) for every input that spends it, and these copies
   *   may add up to {@link MAX_PREVIOUS_TRANSACTIONS_BYTES}. While they add up to more, the input with the largest
   *   previous transaction is left out.
   * When the remaining UTXOs cannot pay the request, the prepare answers 422 `PsbtTooLarge` instead of the selection's
   * own answer.
   */
  private async selectWithinPsbtBound(
    blockchain: string,
    utxos: SelectableUtxo[],
    scripts: Map<string, Uint8Array>,
    request: Omit<CoinSelectionRequest, 'utxos'>,
  ): Promise<{ selection: CoinSelection; spent: SpentInput[]; previous: PreviousTransactions; oversized: number }> {
    const previous: PreviousTransactions = new Map();
    const unreadable = new Set<string>();
    const read = { bytes: 0 };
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
      await this.readPreviousTransactions(blockchain, spent, previous, unreadable, read);
      const blocked = spent.filter((input) => unreadable.has(input.txid));
      if (blocked.length > 0) {
        blocked.forEach((input) => excluded.add(outpointKey(input.txid, input.vout)));
        continue;
      }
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
   * Reads from Esplora (`tx/:txid/hex`) every previous transaction of `inputs` that is neither in `previous` nor in
   * `unreadable` yet, and checks every input against its read previous transaction. Per txid, in this order:
   * 1. When `read` already reached {@link MAX_PREVIOUS_TRANSACTIONS_READ_BYTES}, the txid is not read and goes to
   *    `unreadable`. Otherwise the bytes of the answer (with witness) are added to `read` once it arrived; when that
   *    passes the bound, the txid goes to `unreadable` as well.
   * 2. The answer must be one transaction with the requested txid; else 502 `OutboundRequestFailed`.
   * Then for every input of a read previous transaction, output `vout` must pay exactly the UTXO's value to the wallet
   * address's script; else 502 `OutboundRequestFailed`.
   */
  private async readPreviousTransactions(
    blockchain: string,
    inputs: SpentInput[],
    previous: PreviousTransactions,
    unreadable: Set<string>,
    read: { bytes: number },
  ): Promise<void> {
    const missing = [...new Set(inputs.map((input) => input.txid))].filter(
      (txid) => !previous.has(txid) && !unreadable.has(txid),
    );
    await mapLimit(missing, ESPLORA_CONCURRENCY, async (txid) => {
      if (read.bytes >= MAX_PREVIOUS_TRANSACTIONS_READ_BYTES) {
        unreadable.add(txid);
        return;
      }
      const hex = (await esploraText(this.proxy, blockchain, `tx/${txid}/hex`)).trim();
      read.bytes += hex.length / 2;
      if (read.bytes > MAX_PREVIOUS_TRANSACTIONS_READ_BYTES) {
        unreadable.add(txid);
        return;
      }
      if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) {
        throw walletError(502, 'OutboundRequestFailed');
      }
      let parsed: ParsedTransaction;
      try {
        parsed = parseRawTransaction(Buffer.from(hex, 'hex'), MAX_PREVIOUS_TRANSACTION_BYTES);
      } catch {
        throw walletError(502, 'OutboundRequestFailed');
      }
      if (parsed.txid !== txid) {
        throw walletError(502, 'OutboundRequestFailed');
      }
      previous.set(txid, parsed);
    });
    for (const input of inputs.filter((spent) => previous.has(spent.txid))) {
      const output = (previous.get(input.txid) as ParsedTransaction).outputs[input.vout];
      if (!output || output.value !== BigInt(input.value) || !output.script.equals(Buffer.from(input.script))) {
        throw walletError(502, 'OutboundRequestFailed');
      }
    }
  }

  /**
   * Deletes prepared payments past their retention before a submit looks one up. Best effort: the store's hourly
   * sweep retries, and a failed delete must not block a payment.
   */
  private async sweepExpired(): Promise<void> {
    try {
      await this.store.sweepExpired(new Date());
    } catch {
      // Ignored on purpose, see above.
    }
  }

  /**
   * Returns true when the node already had the transaction. A 2xx answer counts as broadcast only when its body is
   * exactly the expected txid; any other 2xx body (empty, HTML, JSON, another txid) answers 502
   * `OutboundRequestFailed`, and the prepared payment stays submittable.
   */
  private async broadcast(blockchain: string, raw: Buffer, txid: string): Promise<boolean> {
    const response = await this.proxy.esploraPostTransaction(blockchain, Buffer.from(raw.toString('hex'), 'utf8'));
    const text = Buffer.from(response.body).toString('utf8').trim();
    if (response.status >= 200 && response.status < 300) {
      if (!/^[0-9a-f]{64}$/.test(text) || text !== txid) {
        throw walletError(502, 'OutboundRequestFailed');
      }
      return false;
    }
    if (ALREADY_KNOWN.test(text)) {
      return true;
    }
    if (response.status >= 400 && response.status < 500) {
      throw walletError(422, 'BroadcastRejected');
    }
    throw walletError(502, 'OutboundRequestFailed');
  }

  private get environment(): string | undefined {
    return this.config.get<string>('ENVIRONMENT');
  }

  /** Unknown ids and ids without an Esplora upstream (always `BitcoinRegtest` on prd) answer 404. */
  private network(blockchain: string): BitcoinNetwork {
    return resolveBitcoinNetwork(this.proxy, blockchain);
  }

  private walletAddresses(network: BitcoinNetwork, raw: unknown): DecodedAddress[] {
    return decodeWalletAddresses(network, raw);
  }

  private async feeRates(network: BitcoinNetwork): Promise<{ rates: FeeRates; source: 'esplora' | 'fallback' }> {
    const estimates = parseFeeEstimates(await this.esploraJson(network.blockchain, 'fee-estimates'));
    const rates = feeRatesFromEstimates(estimates);
    if (rates) {
      return { rates, source: 'esplora' };
    }
    if (network.feeFallback && this.environment !== undefined && this.environment !== 'prd') {
      return { rates: { ...network.feeFallback }, source: 'fallback' };
    }
    throw walletError(503, 'FeeEstimatesUnavailable');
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
    const { rates } = await this.feeRates(network);
    return rates[dto.feeRate];
  }

  private esploraJson(blockchain: string, path: string): Promise<unknown> {
    return readEsploraJson(this.proxy, blockchain, path);
  }
}
