import { HttpException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomInt } from 'node:crypto';
import { walletError } from '../../common/wallet-error';
import { DataSource } from 'typeorm';
import { readSnapshot } from '../../database/read-snapshot';
import type { BitcoinPreparedInput, BitcoinPreparedOutput } from '../../entities/bitcoin-prepared-payment.entity';
import { DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT } from '../account-view';
import { MAX_SPENDABLE_OUTPUTS_READ, PREPARE_EXPIRES_AT } from '../bitcoin-limits';
import { BitcoinNetwork, DUST_THRESHOLD, decodeDestination } from '../bitcoin-network';
import {
  BudgetedUtxo,
  MAX_FEE_AGE_MS,
  MAX_INDEX_LAG_BLOCKS,
  MAX_OUTGOING_IN_VIEW,
  MAX_TIP_AGE_MS,
  OUTGOING_RECENT_MS,
  BitcoinSendService,
  SubmitResult,
  outgoingView,
  parseAmount,
  paymentUnresolved,
  prepareEnded,
  refuseSentAgain,
  selectWithinPreviousBytes,
  sentState,
  storedEstimates,
} from '../bitcoin-send.service';
import { vsizeOf } from '../bitcoin-cancel';
import { BitcoinSendStore, OutState, SpendTransaction } from '../bitcoin-send.store';
import { buildChainAccountView } from '../chain/chain-account';
import { chainNetwork } from '../chain/chain-networks';
import { ChainStore } from '../chain/chain.store';
import {
  MultisigDescriptor,
  deriveMultisigAddress,
  multisigAccountKey,
  normalizedMultisigDescriptor,
  parseMultisigDescriptor,
} from '../chain/multisig-descriptor';
import { FEE_RATE_CHOICES, FeeRateChoice, feeRatesFromEstimates, isValidFeeRate } from '../fee-estimates';
import { RBF_SEQUENCE } from '../psbt-builder';
import { MAX_PREVIOUS_TRANSACTION_BYTES, ParsedTransaction, parseRawTransaction } from '../raw-transaction';
import {
  UltraAccountRequestDto,
  UltraAccountResponseDto,
  UltraCombineRequestDto,
  UltraCombineResponseDto,
  UltraDescriptorResponseDto,
  UltraPrepareRequestDto,
  UltraPrepareResponseDto,
  UltraSubmitRequestDto,
} from './ultra.dto';
import {
  MultisigPsbtOutput,
  P2WSH_MULTISIG_SPEND,
  buildUnsignedMultisigPayment,
  combineMultisigPsbts,
  finalizeMultisigPayment,
} from './ultra-psbt';
import { UltraAddressRow, UltraPreparedRow, UltraStore } from './ultra.store';

/** Ultra accounts one wallet account may register per blockchain. */
export const MAX_ULTRA_ACCOUNTS = 5;

/** Longest descriptor text accepted (three BIP-48 keys with origins: about 480 characters). */
export const MAX_ULTRA_DESCRIPTOR_LENGTH = 1_000;

/** PSBTs one combine takes: one per key. */
export const MAX_COMBINE_PSBTS = 3;

/**
 * Bytes of the previous transactions one Ultra prepare puts into the PSBT (`nonWitnessUtxo`). Lower than the single-key
 * bound: a signed multisig input carries its witness script, three derivations and two signatures, so the signed PSBT
 * of 200 inputs stays within the `psbt` limit of combine and submit (`MAX_PSBT_BASE64_LENGTH`).
 */
export const ULTRA_MAX_PREVIOUS_TRANSACTIONS_BYTES = 450_000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuidOrNull(raw: unknown): string | null {
  return typeof raw === 'string' && UUID_PATTERN.test(raw) ? raw.toLowerCase() : null;
}

/**
 * The DFX Ultra account (README, "DFX Ultra"): a watch-only 2-of-3 multisig `wsh(sortedmulti(2,K1,K2,K3))` of three
 * BIP-48 keys, two on hardware devices of the customer and one of the DFX co-signer. Only public keys reach this
 * service; it never signs. The sync service derives and watches the account's addresses like every registered
 * descriptor; `account` reads them from the database, `prepare` builds the unsigned PSBT from the synced outputs,
 * `combine` merges and verifies the devices' signatures, and `submit` finalizes the transaction and queues it in the
 * outbox for the broadcaster of the sync service. Nothing here reaches anything but the database
 * (docs/architecture-rule.md).
 */
@Injectable()
export class UltraService {
  constructor(
    private readonly config: ConfigService,
    private readonly dataSource: DataSource,
    private readonly store: UltraStore,
    private readonly send: BitcoinSendStore,
    private readonly sendService: BitcoinSendService,
  ) {}

  private get environment(): string | undefined {
    return this.config.get<string>('ENVIRONMENT');
  }

  /**
   * Registers the account's Ultra descriptor; 400 `DescriptorInvalid`, 409 `DescriptorRegisteredElsewhere` (the key
   * set belongs to another wallet account), 409 `TooManyDescriptors`. The same key set again, in any order and spelling,
   * answers the stored registration.
   */
  async registerDescriptor(
    walletAccountId: string,
    blockchain: string,
    raw: unknown,
  ): Promise<UltraDescriptorResponseDto> {
    const network = chainNetwork(this.environment, blockchain);
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_ULTRA_DESCRIPTOR_LENGTH) {
      throw walletError(400, 'DescriptorInvalid');
    }
    let parsed: MultisigDescriptor;
    try {
      parsed = parseMultisigDescriptor(raw, network);
    } catch {
      throw walletError(400, 'DescriptorInvalid');
    }
    const row = await this.store.registerDescriptor(
      blockchain,
      walletAccountId,
      normalizedMultisigDescriptor(raw),
      multisigAccountKey(parsed),
      MAX_ULTRA_ACCOUNTS,
    );
    if (!row) {
      throw walletError(409, 'TooManyDescriptors');
    }
    if (row.walletAccountId !== walletAccountId) {
      throw walletError(409, 'DescriptorRegisteredElsewhere');
    }
    return {
      id: row.id,
      descriptor: row.descriptor,
      firstAddress: deriveMultisigAddress(parseMultisigDescriptor(row.descriptor, network), 0, 0).address,
    };
  }

  /**
   * The account's Ultra accounts (or the one of `id`) from the database, each with its addresses, balance, outputs,
   * history and outbox rows, all read on one snapshot. 404 `DescriptorNotRegistered` without one.
   */
  async account(
    walletAccountId: string,
    blockchain: string,
    dto: UltraAccountRequestDto,
    now: number = Date.now(),
  ): Promise<UltraAccountResponseDto> {
    chainNetwork(this.environment, blockchain);
    const historyLimit = dto.historyLimit ?? DEFAULT_HISTORY_LIMIT;
    if (!Number.isInteger(historyLimit) || historyLimit < 1 || historyLimit > MAX_HISTORY_LIMIT) {
      throw walletError(400, 'HistoryLimitInvalid');
    }
    const hasId = dto.id !== undefined && dto.id !== null;
    const id = uuidOrNull(dto.id);
    if (hasId && id === null) {
      throw walletError(404, 'DescriptorNotRegistered');
    }
    return readSnapshot(this.dataSource, async (db) => {
      const descriptors = await this.store.descriptors(db, blockchain, walletAccountId, id);
      if (descriptors.length === 0) {
        throw walletError(404, 'DescriptorNotRegistered');
      }
      const chain = new ChainStore(db);
      const tip = await chain.tip(blockchain);
      const wallets = [];
      for (const descriptor of descriptors) {
        const addresses = (await this.store.addresses(db, blockchain, walletAccountId, descriptor.id)).map(
          (row) => row.address,
        );
        const view = buildChainAccountView({
          blockchain,
          addresses,
          tip,
          rows: await chain.addresses(blockchain, addresses),
          utxos: await chain.utxos(blockchain, addresses),
          history: await chain.history(blockchain, addresses, historyLimit + 1),
          historyLimit,
          now,
        });
        const outgoing = await this.store.outgoing(
          db,
          walletAccountId,
          blockchain,
          descriptor.id,
          OUTGOING_RECENT_MS,
          MAX_OUTGOING_IN_VIEW,
        );
        wallets.push({
          id: descriptor.id,
          descriptor: descriptor.descriptor,
          scannedAt: descriptor.scannedAt ? descriptor.scannedAt.toISOString() : null,
          ...view,
          // DFX Ultra payments are never cancelled here (`cancellable` false): the route reads single-key wallets only.
          outgoing: outgoing.map((row) => outgoingView(row)),
        });
      }
      return { wallets, unresolvedPayment: await this.sendService.unresolved(walletAccountId, blockchain, db) };
    });
  }

  /**
   * The unsigned PSBT of a payment from the Ultra account `id`: the synced outputs of its addresses, largest first, a
   * change output on its first unused change address (chain 1). 404 `DescriptorNotRegistered`, 409
   * `AccountSyncPending` while the sync service has not scanned the account or an address is not synced, 503
   * `ChainSyncStale`, `FeeEstimatesStale`, and the answers of the coin selection (422).
   */
  async prepare(
    walletAccountId: string,
    blockchain: string,
    dto: UltraPrepareRequestDto,
  ): Promise<UltraPrepareResponseDto> {
    const network = chainNetwork(this.environment, blockchain);
    const id = uuidOrNull(dto.id);
    if (id === null) {
      throw walletError(404, 'DescriptorNotRegistered');
    }
    const destination = decodeDestination(network, dto.destination);
    const amount = this.amountOf(dto);
    const feeRate = await this.resolveFeeRate(network, dto.feeRate);
    await this.assertChainSynced(blockchain);
    const [descriptorRow] = await this.store.descriptors(this.dataSource, blockchain, walletAccountId, id);
    if (!descriptorRow) {
      throw walletError(404, 'DescriptorNotRegistered');
    }
    const descriptor = parseMultisigDescriptor(descriptorRow.descriptor, network);
    const addresses = await this.store.addresses(this.dataSource, blockchain, walletAccountId, id);
    const change = addresses.find((row) => row.chain === 1 && row.txCount === 0);
    if (descriptorRow.scannedAt === null || !change || addresses.some((row) => row.status !== 'synced')) {
      throw walletError(409, 'AccountSyncPending');
    }
    if (addresses.some((row) => row.address === destination.address)) {
      throw walletError(422, 'DestinationIsOwnAddress');
    }
    const byAddress = new Map<string, UltraAddressRow>(addresses.map((row) => [row.address, row]));
    const derive = (row: UltraAddressRow) => deriveMultisigAddress(descriptor, row.chain, row.index);

    return this.send.underSpendLock(blockchain, walletAccountId, async (tx) => {
      // The account-wide refusal of the Bitcoin routes: no payment while another one of the account is queued.
      const unresolved = await tx.unresolved(walletAccountId);
      if (unresolved) {
        throw paymentUnresolved(unresolved);
      }
      // A new payment supersedes the unsubmitted ones of this Ultra account (a review that was left, another device), as
      // on the Bitcoin routes: their coins count for this selection. In this transaction, so a refused prepare leaves
      // them as they were.
      await tx.endMultisigPrepares(walletAccountId, id);
      const utxos = (
        await tx.spendableOutputs(walletAccountId, [...byAddress.keys()], false, MAX_SPENDABLE_OUTPUTS_READ)
      ).map((output): BudgetedUtxo => ({
        txid: output.txid,
        vout: output.vout,
        value: output.value,
        address: output.address,
        confirmed: output.blockHeight !== null,
        previousBytes: output.previousBytes,
      }));
      const { selection } = selectWithinPreviousBytes(
        utxos,
        {
          amount,
          feeRate,
          destinationScriptLength: destination.script.length,
          destinationDust: DUST_THRESHOLD[destination.type],
          spend: P2WSH_MULTISIG_SPEND,
        },
        ULTRA_MAX_PREVIOUS_TRANSACTIONS_BYTES,
      );
      const spent = selection.inputs.map((input) => ({
        ...input,
        derived: derive(byAddress.get(input.address) as UltraAddressRow),
      }));
      const previous = await readPreviousTransactions(
        tx,
        spent.map((input) => ({ ...input, script: input.derived.script })),
      );

      const changeDerived = derive(change);
      const outputs: Array<BitcoinPreparedOutput & MultisigPsbtOutput> = [
        { address: destination.address, value: selection.amount, kind: 'destination', script: destination.script },
      ];
      if (selection.change > 0) {
        const changeOutput = {
          address: change.address,
          value: selection.change,
          kind: 'change' as const,
          script: changeDerived.script,
          witnessScript: changeDerived.witnessScript,
          derivations: changeDerived.derivations,
        };
        // The change position is random so that it does not mark which output is the payment.
        if (randomInt(2) === 0) {
          outputs.unshift(changeOutput);
        } else {
          outputs.push(changeOutput);
        }
      }
      const unsigned = buildUnsignedMultisigPayment(
        spent.map((input) => ({
          txid: input.txid,
          vout: input.vout,
          value: input.value,
          script: input.derived.script,
          previousTransaction: (previous.get(input.txid) as ParsedTransaction).withoutWitness,
          witnessScript: input.derived.witnessScript,
          derivations: input.derived.derivations,
        })),
        outputs,
        RBF_SEQUENCE,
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
      // Exactly a payment that is out: that one, as on the Bitcoin routes.
      await refuseSentAgain(tx, walletAccountId, unsigned.txid);
      await tx.endOldestPrepares(walletAccountId);
      const record = await tx.insertMultisigPrepared(
        {
          walletAccountId,
          blockchain,
          txid: unsigned.txid,
          psbt: unsigned.storedPsbt,
          inputs,
          outputs: storedOutputs,
          amount: selection.amount,
          fee: selection.fee,
          feeRate,
        },
        id,
      );
      return {
        preparedId: record.id,
        psbt: unsigned.psbt,
        txid: unsigned.txid,
        expiresAt: PREPARE_EXPIRES_AT,
        destination: destination.address,
        amount: selection.amount,
        fee: selection.fee,
        feeRate,
        change: selection.change,
        changeAddress: selection.change > 0 ? change.address : null,
        vsize: selection.vsize,
        inputs,
        outputs: storedOutputs,
      };
    });
  }

  /**
   * Combines partially signed PSBTs of the prepared payment `preparedId` and verifies every signature. 404
   * `PrepareNotFound`, 400 `PsbtCountInvalid`, 410 `PrepareExpired` with its reason (ended, not submitted;
   * `BitcoinSendService.refuseEnded`, which can also answer 503 `SpendLockBusy`), 400 `TransactionInvalid`, 422
   * `TransactionMismatch` (a PSBT of another transaction), 422 `SignatureInvalid`.
   */
  async combine(
    walletAccountId: string,
    blockchain: string,
    dto: UltraCombineRequestDto,
  ): Promise<UltraCombineResponseDto> {
    chainNetwork(this.environment, blockchain);
    const record = await this.findPrepared(walletAccountId, blockchain, dto.preparedId);
    if (!Array.isArray(dto.psbts) || dto.psbts.length === 0 || dto.psbts.length > MAX_COMBINE_PSBTS) {
      throw walletError(400, 'PsbtCountInvalid');
    }
    // Superseded by a newer payment, or released by `POST /v1/wallet/bitcoin/:blockchain/prepare/:prepareId/cancel`: its
    // inputs are free again, so its signatures are of no use (submit answers the same).
    // Unless its transaction is out all the same: submit answers it as broadcast then, so combining is not refused. The
    // refusal is given under the locks of submit, as at `check`.
    if (!record.live && !record.submittedAt) {
      await this.sendService.refuseEnded(walletAccountId, blockchain, record.id, record.txid);
    }
    const { psbt, signatures, complete } = combineMultisigPsbts(record.psbt, record.txid, dto.psbts);
    return { psbt, signatures, complete };
  }

  /**
   * Finalizes a PSBT of the prepared payment with two valid signatures on every input (400 `TransactionNotSigned`
   * otherwise) and queues the transaction in the outbox for the broadcaster of the sync service; answers like
   * `POST /v1/wallet/bitcoin/:blockchain/submit`.
   */
  async submit(
    walletAccountId: string,
    blockchain: string,
    dto: UltraSubmitRequestDto,
    sessionKey?: string,
  ): Promise<SubmitResult> {
    const network = chainNetwork(this.environment, blockchain);
    const record = await this.findPrepared(walletAccountId, blockchain, dto.preparedId);
    const combined = combineMultisigPsbts(record.psbt, record.txid, [dto.psbt]);
    if (!combined.complete) {
      throw walletError(400, 'TransactionNotSigned');
    }
    const raw = finalizeMultisigPayment(record.psbt, combined);
    const prepared = { ...record, blockchain, amount: '0', fee: '0', multisig: true };
    // Queued by an earlier submit, or marked submitted without a row because its transaction is in a block
    // (`sweepEndedPrepares`): answered as sent.
    if ((await this.send.outgoingOfPrepare(blockchain, record.id, walletAccountId)) || record.submittedAt) {
      return this.sendService.answer(blockchain, prepared, true);
    }
    // Feature `transactionPasskeyConfirmation`, as on the submit of the Bitcoin routes: checked after the answer of an
    // already submitted payment, used up below in the transaction that queues it; a retry whose earlier attempt queued it
    // meanwhile, and a payment whose transaction is out, are answered like a repeat.
    const checked = await this.sendService.confirmationOrQueued(
      walletAccountId,
      sessionKey,
      { blockchain, prepareId: record.id, txid: record.txid },
      dto.confirmation,
    );
    // `=== true`: without strictNullChecks a truthiness test does not narrow the union.
    if (checked.queued === true) {
      return this.sendService.answer(blockchain, prepared, true, checked.out);
    }
    const confirmed = checked.confirmed;
    // How far the payment's transaction got when it is out without a row of this payment; nothing is queued then.
    let out: OutState | undefined;
    // The refusal that ended the payment: thrown below, once its end is committed.
    let ended: HttpException | undefined;
    const signedVsize = vsizeOf(raw.length, parseRawTransaction(raw).withoutWitness.length);
    // Before the locks, as on the submit of the Bitcoin routes.
    const relayFee = await this.send.relayFeeNow(blockchain);
    // Whether it ended is checked under the locks only, as on the submit of the Bitcoin routes: a parallel submit of the
    // same payment that is still queuing it must be answered with its row, never with 410.
    const queue = async (spend: SpendTransaction) => {
      const locked = await spend.lockPrepared(record.id, walletAccountId);
      if (!locked) {
        // Swept while this request waited for the lock: it had ended more than a day ago, and nothing was queued, unless
        // another prepared payment sent the same transaction meanwhile.
        out = await this.sendService.refuseUnlessOut(spend, record.txid, walletError(404, 'PrepareNotFound'));
        return false;
      }
      if (locked.submittedAt) {
        // A parallel submit of the same payment was first; its row is answered below.
        return false;
      }
      const sent = await sentState(spend, locked.txid);
      if (sent !== null) {
        // The same transaction is queued or out through another prepared payment, as on the submit of the Bitcoin routes.
        out = sent;
        return false;
      }
      if (!locked.live) {
        // Its transaction is out although it was never queued for this payment: answered with its status below.
        out = await this.sendService.refuseUnlessOut(spend, record.txid, prepareEnded(locked.endReason));
        return false;
      }
      // Another queued payment of the account (of any of its wallets): its outcome is not known yet, as on the
      // submit of the Bitcoin routes (docs/payment-lifecycle.md, "Unresolved payments").
      const unresolved = await spend.unresolved(walletAccountId);
      if (unresolved && unresolved.prepareId !== locked.id) {
        throw paymentUnresolved(unresolved);
      }
      // The checks of the Bitcoin routes (coins still unspent, fee still relayed), binding under this lock.
      const refusal = await this.sendService.unsendable(spend, network, locked, relayFee, signedVsize);
      if (refusal) {
        const refused = await this.sendService.endRefused(spend, locked, refusal);
        if (refused instanceof HttpException) {
          ended = refused;
        } else {
          out = refused;
        }
        return false;
      }
      // Two keys of the account signed every input: the addresses without owner become the account's.
      await spend.claimOwnership(
        walletAccountId,
        locked.inputs.map((input) => input.address),
      );
      await spend.useConfirmation(confirmed);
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
    };
    const queued = await this.sendService.askingForSync(
      walletAccountId,
      blockchain,
      () => record.inputs,
      () => this.send.underSpendLock(blockchain, walletAccountId, queue),
    );
    if (ended) {
      throw ended;
    }
    return this.sendService.answer(blockchain, prepared, !queued, out);
  }

  /** The account's prepared payment of an Ultra account; 404 `PrepareNotFound`. */
  private async findPrepared(walletAccountId: string, blockchain: string, raw: unknown): Promise<UltraPreparedRow> {
    const id = uuidOrNull(raw);
    const record = id === null ? undefined : await this.store.findPrepared(id, walletAccountId, blockchain);
    if (!record) {
      throw walletError(404, 'PrepareNotFound');
    }
    return record;
  }

  /** Exactly one of `amount` (integer sats) and `sendAll: true`; 400 `AmountInvalid` otherwise. */
  private amountOf(dto: UltraPrepareRequestDto): number | 'max' {
    const hasAmount = dto.amount !== undefined && dto.amount !== null;
    const sendAll = dto.sendAll === true;
    if (hasAmount === sendAll) {
      throw walletError(400, 'AmountInvalid');
    }
    if (sendAll) {
      return 'max';
    }
    const amount = parseAmount(dto.amount);
    if (amount === 'max') {
      throw walletError(400, 'AmountInvalid');
    }
    return amount;
  }

  /**
   * `fast`, `normal` (the default), `slow`, or sat/vB in steps of 0.1 from 0.1 to 1000
   * ({@link isValidFeeRate}); 400 `FeeRateChoiceInvalid` otherwise.
   */
  private async resolveFeeRate(network: BitcoinNetwork, raw: unknown): Promise<number> {
    if (typeof raw === 'number') {
      if (!isValidFeeRate(raw)) {
        throw walletError(400, 'FeeRateChoiceInvalid');
      }
      return raw;
    }
    const choice = raw ?? 'normal';
    if (!FEE_RATE_CHOICES.includes(choice as FeeRateChoice)) {
      throw walletError(400, 'FeeRateChoiceInvalid');
    }
    const stored = await this.send.feeEstimates(network.blockchain);
    if (!stored || stored.ageMs > MAX_FEE_AGE_MS) {
      throw walletError(503, 'FeeEstimatesStale');
    }
    const rates = feeRatesFromEstimates(storedEstimates(stored.estimates));
    if (rates) {
      return rates[choice as FeeRateChoice];
    }
    // The fallback rates of a test network, in every environment alike (as `GET fees` and `prepare`).
    if (network.feeFallback) {
      return network.feeFallback[choice as FeeRateChoice];
    }
    throw walletError(503, 'FeeEstimatesUnavailable');
  }

  /** 503 `ChainSyncStale` while the sync service has no current tip or its index lags behind its node. */
  private async assertChainSynced(blockchain: string): Promise<void> {
    const tip = await this.send.chainTip(blockchain);
    if (
      !tip ||
      tip.ageMs > MAX_TIP_AGE_MS ||
      (tip.nodeHeight !== null && tip.nodeHeight - tip.height > MAX_INDEX_LAG_BLOCKS)
    ) {
      throw walletError(503, 'ChainSyncStale');
    }
  }
}

/**
 * Reads the previous transactions of the selected inputs from `btc_transaction`, each once; each must parse with its
 * txid and pay exactly the input's value to the input's script, else the sync service is in the middle of an update:
 * 409 `AccountSyncPending`. The rule of the single-key prepare.
 */
async function readPreviousTransactions(
  tx: SpendTransaction,
  inputs: readonly { txid: string; vout: number; value: number; script: Uint8Array }[],
): Promise<Map<string, ParsedTransaction>> {
  const previous = new Map<string, ParsedTransaction>();
  const txids = [...new Set(inputs.map((input) => input.txid))];
  const stored = await tx.previousTransactions(txids);
  for (const txid of txids) {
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
  return previous;
}
