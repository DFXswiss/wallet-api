import { HttpException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomInt } from 'node:crypto';
import { walletError } from '../../common/wallet-error';
import { DataSource } from 'typeorm';
import { WalletLifetimes } from '../../config/wallet-lifetimes';
import { readSnapshot } from '../../database/read-snapshot';
import type { BitcoinPreparedInput, BitcoinPreparedOutput } from '../../entities/bitcoin-prepared-payment.entity';
import { DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT } from '../account-view';
import { MAX_LIVE_PREPARES } from '../bitcoin-limits';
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
  selectWithinPreviousBytes,
  storedEstimates,
} from '../bitcoin-send.service';
import { BitcoinSendStore, KeySetAddress, SpendTransaction } from '../bitcoin-send.store';
import { buildChainAccountView } from '../chain/chain-account';
import { chainNetwork } from '../chain/chain-networks';
import { ChainStore } from '../chain/chain.store';
import { keyProofMessage } from '../chain/device-account';
import {
  DerivedMultisigAddress,
  MultisigDescriptor,
  RepeatedFingerprintError,
  canonicalMultisigDescriptor,
  deriveMultisigAddress,
  multisigAccountKey,
  multisigKeyId,
  normalizedMultisigDescriptor,
  parseMultisigDescriptor,
  storedMultisigAddress,
} from '../chain/multisig-descriptor';
import { CoinSelection, CoinSelectionRequest, MAX_MULTISIG_INPUTS, compareUtxos } from '../coin-selection';
import { FEE_RATE_CHOICES, FeeRateChoice, feeRatesFromEstimates, isValidFeeRate } from '../fee-estimates';
import { PsbtOutput, RBF_SEQUENCE } from '../psbt-builder';
import { MAX_PREVIOUS_TRANSACTION_BYTES, ParsedTransaction, parseRawTransaction } from '../raw-transaction';
import { verifySignedMessage } from '../signed-message';
import { keySetReceive } from './key-set-receive';
import {
  UltraAccountRequestDto,
  UltraAccountResponseDto,
  UltraCombineRequestDto,
  UltraCombineResponseDto,
  UltraDescriptorChallengeDto,
  UltraDescriptorRequestDto,
  UltraDescriptorResponseDto,
  UltraPrepareRequestDto,
  UltraPrepareResponseDto,
  UltraSubmitRequestDto,
} from './ultra.dto';
import {
  P2WSH_MULTISIG_SPEND,
  buildUnsignedMultisigPayment,
  combineMultisigPsbts,
  finalizeMultisigPayment,
} from './ultra-psbt';
import { KeySet, UltraPreparedRow, UltraStore } from './ultra.store';

/** Key sets one wallet account may register per blockchain. */
export const MAX_ULTRA_ACCOUNTS = 5;

/** Longest descriptor text accepted (three BIP-48 keys with origins: about 480 characters). */
export const MAX_ULTRA_DESCRIPTOR_LENGTH = 1_000;

/** Proofs one registration takes: one per key. */
const MAX_PROOFS = 3;

/**
 * Unspent outputs of a key set the account view lists: unconfirmed ones before confirmed ones, of each the largest, in
 * the order of every account view. Anyone can send to its addresses, so their number has no bound; the balance and
 * `spendable` count all of them.
 */
export const MAX_KEY_SET_OUTPUTS_IN_VIEW = 1_000;

/** PSBTs one combine takes: one per key. */
export const MAX_COMBINE_PSBTS = 3;

/**
 * Bytes of the previous transactions one Ultra prepare puts into the PSBT (`nonWitnessUtxo`). Lower than the single-key
 * bound: a signed multisig input carries its witness script, three derivations and two signatures, so the signed PSBT
 * stays within the `psbt` limit of combine and submit (`MAX_PSBT_BASE64_LENGTH`).
 */
export const ULTRA_MAX_PREVIOUS_TRANSACTIONS_BYTES = 450_000;

/**
 * The largest outputs one payment of a key set is selected from: three times its inputs, so outputs with a large previous
 * transaction can be left out for others.
 */
const MAX_KEY_SET_OUTPUTS_READ = 3 * MAX_MULTISIG_INPUTS;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuidOrNull(raw: unknown): string | null {
  return typeof raw === 'string' && UUID_PATTERN.test(raw) ? raw.toLowerCase() : null;
}

/**
 * The key sets (README, "DFX Ultra"): a 2-of-3 multisig `wsh(sortedmulti(2,K1,K2,K3))` of three BIP-48 keys the customer
 * holds, on hardware devices or in the wallet's own seed. Only public keys reach this service; it never signs. The sync
 * service derives and watches the addresses of a key set like those of every registered descriptor; `account` reads them
 * from the database, and once proofs of its keys bound the key set to the account, `prepare` builds the unsigned PSBT
 * from the synced outputs, `combine` merges and verifies the signatures, and `submit` finalizes the transaction and
 * queues it in the outbox for the broadcaster of the sync service. Nothing here reaches anything but the database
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
    private readonly lifetimes: WalletLifetimes,
  ) {}

  private get environment(): string | undefined {
    return this.config.get<string>('ENVIRONMENT');
  }

  /**
   * A challenge for proofs of the keys of the key set `raw`: single-use, for this account, blockchain and key set. 400
   * `DescriptorInvalid`, `KeyFingerprintRepeated`, 429 `ProofRateLimited` with `retryAfter` while the account has as many
   * open ones as it may.
   */
  async challenge(walletAccountId: string, blockchain: string, raw: unknown): Promise<UltraDescriptorChallengeDto> {
    const { keySet } = this.keySetOf(blockchain, raw);
    const seconds = this.lifetimes.seconds('keyProofChallengeSeconds');
    const challenge = await this.store.createChallenge(walletAccountId, blockchain, keySet, seconds);
    if ('retryAfter' in challenge) {
      throw walletError(429, 'ProofRateLimited', { retryAfter: challenge.retryAfter });
    }
    return {
      challengeId: challenge.id,
      message: keyProofMessage(keySet.canonical, challenge.nonce),
      expiresAt: challenge.expiresAt.toISOString(),
    };
  }

  /**
   * Registers a key set. Without `proofs` it is stored watch-only, not bound. With valid ones of the keys of an open
   * challenge it is bound to the account: one binds a key set no account has bound, also one another account stored
   * without a proof, two of different keys move a bound one to this account. The same key set again, in any order and
   * spelling, answers the stored registration.
   *
   * 400 `DescriptorInvalid`, `KeyFingerprintRepeated`, `ProofInvalid` (one proof is wrong or its challenge is unknown,
   * expired or used), 409 `DescriptorRegisteredElsewhere` (without proofs, another account holds it), 409
   * `SecondProofRequired` (another account has bound it, and one proof was given; the challenge stays usable), 409
   * `TooManyDescriptors`, 503 `SpendLockBusy`.
   */
  async registerDescriptor(
    walletAccountId: string,
    blockchain: string,
    dto: UltraDescriptorRequestDto,
  ): Promise<UltraDescriptorResponseDto> {
    const { parsed, keySet } = this.keySetOf(blockchain, dto.descriptor);
    const row =
      dto.proofs === undefined || dto.proofs === null
        ? await this.store.registerDescriptor(blockchain, walletAccountId, keySet, MAX_ULTRA_ACCOUNTS)
        : await this.store.bindDescriptor(
            blockchain,
            walletAccountId,
            keySet,
            await this.verifiedProofs(walletAccountId, blockchain, parsed, keySet, dto),
            MAX_ULTRA_ACCOUNTS,
          );
    switch (row) {
      case 'too-many':
        throw walletError(409, 'TooManyDescriptors');
      case 'elsewhere':
        throw walletError(409, 'DescriptorRegisteredElsewhere');
      case 'second-proof':
        throw walletError(409, 'SecondProofRequired');
      case 'challenge-invalid':
        throw walletError(400, 'ProofInvalid');
      default:
        return {
          id: row.id,
          descriptor: row.descriptor,
          firstAddress: deriveMultisigAddress(parsed, 0, 0).address,
          bound: row.bound,
        };
    }
  }

  /**
   * Removes a key set of the account with its binding and its addresses. 404 `DescriptorNotRegistered`, 409
   * `WalletPaymentPending` while a payment of it is prepared and can still be submitted, or is queued, 503
   * `SpendLockBusy`.
   */
  async removeDescriptor(walletAccountId: string, blockchain: string, rawId: unknown): Promise<void> {
    chainNetwork(this.environment, blockchain);
    const id = uuidOrNull(rawId);
    const removed = id === null ? 'not-found' : await this.store.remove(blockchain, walletAccountId, id);
    if (removed === 'not-found') {
      throw walletError(404, 'DescriptorNotRegistered');
    }
    if (removed === 'payment-pending') {
      throw walletError(409, 'WalletPaymentPending');
    }
  }

  /** The key set of a request; 400 `KeyFingerprintRepeated` or `DescriptorInvalid`. */
  private keySetOf(blockchain: string, raw: unknown): { parsed: MultisigDescriptor; keySet: KeySet } {
    const network = chainNetwork(this.environment, blockchain);
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_ULTRA_DESCRIPTOR_LENGTH) {
      throw walletError(400, 'DescriptorInvalid');
    }
    let parsed: MultisigDescriptor;
    try {
      parsed = parseMultisigDescriptor(raw, network, { distinctFingerprints: true });
    } catch (error) {
      throw walletError(
        400,
        error instanceof RepeatedFingerprintError ? 'KeyFingerprintRepeated' : 'DescriptorInvalid',
      );
    }
    return {
      parsed,
      keySet: {
        descriptor: normalizedMultisigDescriptor(parsed),
        canonical: canonicalMultisigDescriptor(parsed),
        accountKey: multisigAccountKey(parsed),
        keyId: multisigKeyId(parsed),
      },
    };
  }

  /**
   * Checks the proofs of a registration: each a Bitcoin signed message over the challenge by the P2WPKH key at
   * `<account path>/0/0` of the key with that master fingerprint, each of another key. All of them must be valid.
   */
  private async verifiedProofs(
    walletAccountId: string,
    blockchain: string,
    parsed: MultisigDescriptor,
    keySet: KeySet,
    dto: UltraDescriptorRequestDto,
  ): Promise<{ challengeId: string; keys: number }> {
    const challengeId = uuidOrNull(dto.challengeId);
    const proofs = Array.isArray(dto.proofs) ? dto.proofs : [];
    const keys = proofs.map((proof) => {
      const fingerprint = typeof proof?.fingerprint === 'string' ? proof.fingerprint.toLowerCase() : undefined;
      return parsed.keys.find((key) => key.fingerprint === fingerprint);
    });
    const distinct = new Set(keys).size === keys.length && !keys.includes(undefined);
    if (challengeId === null || proofs.length === 0 || proofs.length > MAX_PROOFS || !distinct) {
      throw walletError(400, 'ProofInvalid');
    }
    const nonce = await this.store.challengeNonce(walletAccountId, blockchain, keySet, challengeId);
    const valid = (message: string) =>
      proofs.every((proof, position) => {
        const publicKey = keys[position].key.deriveChild(0).deriveChild(0).publicKey as Uint8Array;
        return verifySignedMessage(publicKey, message, proof.signature);
      });
    if (nonce === undefined || !valid(keyProofMessage(keySet.canonical, nonce))) {
      throw walletError(400, 'ProofInvalid');
    }
    return { challengeId, keys: keys.length };
  }

  /**
   * The account's key sets (or the one of `id`) from the database, each with its addresses, balance, outputs, history,
   * receive address and payments, all read on one snapshot; none for an account without one. 404
   * `DescriptorNotRegistered` for an `id` the account does not hold.
   */
  async account(
    walletAccountId: string,
    blockchain: string,
    dto: UltraAccountRequestDto,
    now: number = Date.now(),
  ): Promise<UltraAccountResponseDto> {
    const network = chainNetwork(this.environment, blockchain);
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
      if (hasId && descriptors.length === 0) {
        throw walletError(404, 'DescriptorNotRegistered');
      }
      const chain = new ChainStore(db);
      const tip = await chain.tip(blockchain);
      const wallets = [];
      for (const descriptor of descriptors) {
        const parsed = parseMultisigDescriptor(descriptor.descriptor, network);
        const keyId = multisigKeyId(parsed);
        const rows = await this.store.addresses(db, descriptor.id);
        const utxos = await chain.keySetUtxos(blockchain, keyId, descriptor.id, MAX_KEY_SET_OUTPUTS_IN_VIEW + 1);
        const view = buildChainAccountView({
          blockchain,
          addresses: rows.map((row) => row.address),
          tip,
          rows,
          utxos: utxos.slice(0, MAX_KEY_SET_OUTPUTS_IN_VIEW),
          history: await chain.keySetHistory(blockchain, keyId, historyLimit + 1),
          historyLimit,
          now,
        });
        const prepared = await this.store.prepared(db, walletAccountId, descriptor.id);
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
          bound: descriptor.bound,
          ...keySetReceive(parsed, rows, descriptor.firstScannedAt !== null),
          ...view,
          addresses: view.addresses.map((address, position) => ({
            ...address,
            chain: rows[position].chain,
            index: rows[position].index,
          })),
          utxosComplete: utxos.length <= MAX_KEY_SET_OUTPUTS_IN_VIEW,
          spendable: descriptor.bound
            ? await chain.keySetSpendable(blockchain, keyId, walletAccountId, descriptor.id)
            : 0,
          prepared: prepared.map((row) => ({
            preparedId: row.preparedId,
            expiresAt: row.expiresAt.toISOString(),
            destination: (row.outputs.find((output) => output.kind === 'destination') as BitcoinPreparedOutput).address,
            amount: Number(row.amount),
            fee: Number(row.fee),
          })),
          // DFX Ultra payments are never cancelled here (`cancellable` false): the route reads single-key wallets only.
          outgoing: outgoing.map((row) => outgoingView(row)),
        });
      }
      return {
        ownKeys: true,
        wallets,
        unresolvedPayment: await this.sendService.unresolved(walletAccountId, blockchain, db),
      };
    });
  }

  /**
   * The unsigned PSBT of a payment from the key set `id`: its synced confirmed outputs, largest first, a change output on
   * its first change address (chain 1) no transaction and no payment uses. 404 `DescriptorNotRegistered`, 409
   * `ProofRequired` while no proof bound the key set, 409 `AccountSyncPending` while the sync service has not scanned it or
   * an address is not synced, 503 `ChainSyncStale`, `FeeEstimatesStale`, and the answers of the coin selection (422);
   * `TooManyInputs` names as `max` the highest amount one payment can send.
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
    if ((await this.send.countLive(walletAccountId)) >= MAX_LIVE_PREPARES) {
      throw walletError(429, 'PrepareRateLimited');
    }
    const feeRate = await this.resolveFeeRate(network, dto.feeRate);
    await this.assertChainSynced(blockchain);
    const [descriptorRow] = await this.store.descriptors(this.dataSource, blockchain, walletAccountId, id);
    if (!descriptorRow) {
      throw walletError(404, 'DescriptorNotRegistered');
    }
    if (!descriptorRow.bound) {
      throw walletError(409, 'ProofRequired');
    }
    const { waiting, own } = await this.store.sendState(id, blockchain, destination.address);
    if (descriptorRow.scannedAt === null || waiting) {
      throw walletError(409, 'AccountSyncPending');
    }
    if (own) {
      throw walletError(422, 'DestinationIsOwnAddress');
    }
    const descriptor = parseMultisigDescriptor(descriptorRow.descriptor, network);
    const keyId = multisigKeyId(descriptor);
    // The keys are stored with the address, so nothing is derived per input. Keys that are not those of the address are
    // of a row the sync service is about to write.
    const scriptsOf = (row: KeySetAddress): DerivedMultisigAddress => {
      const scripts = storedMultisigAddress(descriptor, row);
      if (!scripts) {
        throw walletError(409, 'AccountSyncPending');
      }
      return scripts;
    };

    const { unsigned, ...answer } = await this.send.underSpendLock(blockchain, walletAccountId, async (tx) => {
      // The account-wide refusal of the Bitcoin routes: no payment while another one of the account is queued.
      const unresolved = await tx.unresolved(walletAccountId);
      if (unresolved) {
        throw paymentUnresolved(unresolved);
      }
      const change = await tx.keySetChange(walletAccountId, id);
      if (change === 'unbound') {
        throw walletError(409, 'ProofRequired');
      }
      if (change === null) {
        throw walletError(409, 'AccountSyncPending');
      }
      const byAddress = new Map<string, KeySetAddress>();
      const read = async (limit: number): Promise<BudgetedUtxo[]> =>
        (await tx.keySetOutputs(walletAccountId, id, keyId, limit)).map((coin) => {
          byAddress.set(coin.address, coin);
          const { txid, vout, value, address, previousBytes } = coin;
          return { txid, vout, value, address, confirmed: true, previousBytes };
        });
      const request = {
        amount,
        feeRate,
        destinationScriptLength: destination.script.length,
        destinationDust: DUST_THRESHOLD[destination.type],
        spend: P2WSH_MULTISIG_SPEND,
        maxInputs: MAX_MULTISIG_INPUTS,
      };
      // Most payments need no more than the largest outputs. Each one read costs its row, its address and its previous
      // transaction, so more are read only for a payment those do not decide.
      const largest = await read(MAX_MULTISIG_INPUTS + 1);
      let selection = selectFromLargest(largest, request);
      if (!selection) {
        const coins = largest.length > MAX_MULTISIG_INPUTS ? await read(MAX_KEY_SET_OUTPUTS_READ) : largest;
        selection = selectForKeySet(coins, request);
      }
      const spent = selection.inputs.map((input) => ({
        ...input,
        scripts: scriptsOf(byAddress.get(input.address) as KeySetAddress),
      }));
      const previous = await readPreviousTransactions(
        tx,
        spent.map((input) => ({ ...input, script: input.scripts.script })),
      );

      const outputs: Array<BitcoinPreparedOutput & PsbtOutput> = [
        { address: destination.address, value: selection.amount, kind: 'destination', script: destination.script },
      ];
      if (selection.change > 0) {
        const { script, witnessScript, derivations } = scriptsOf(change);
        const changeOutput = {
          address: change.address,
          value: selection.change,
          kind: 'change' as const,
          script,
          witnessScript,
          derivations,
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
          script: input.scripts.script,
          previousTransaction: (previous.get(input.txid) as ParsedTransaction).withoutWitness,
          witnessScript: input.scripts.witnessScript,
          derivations: input.scripts.derivations,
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
      await tx.sweepExpired();
      if ((await tx.countLive(walletAccountId)) >= MAX_LIVE_PREPARES) {
        throw walletError(429, 'PrepareRateLimited');
      }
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
          ttlMs: this.lifetimes.seconds('keySetPaymentSeconds') * 1000,
        },
        id,
      );
      return {
        unsigned,
        preparedId: record.id,
        txid: unsigned.txid,
        expiresAt: record.expiresAt.toISOString(),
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
    // Every previous transaction is written out here, after the spend lock is free.
    return { ...answer, psbt: unsigned.psbt };
  }

  /**
   * Combines partially signed PSBTs of the prepared payment `preparedId` and verifies every signature. 404
   * `PrepareNotFound`, 400 `PsbtCountInvalid`, 410 `PrepareExpired` (expired or cancelled, not submitted), 400
   * `TransactionInvalid`, 422 `TransactionMismatch` (a PSBT of another transaction), 422 `SignatureInvalid`.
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
    // Expired, or released by `POST /v1/wallet/bitcoin/:blockchain/prepare/:prepareId/cancel`: its inputs are free
    // again, so its signatures are of no use (submit answers the same).
    if (!record.live && !record.submittedAt) {
      throw walletError(410, 'PrepareExpired');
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
    chainNetwork(this.environment, blockchain);
    const record = await this.findPrepared(walletAccountId, blockchain, dto.preparedId);
    const combined = combineMultisigPsbts(record.psbt, record.txid, [dto.psbt]);
    if (!combined.complete) {
      throw walletError(400, 'TransactionNotSigned');
    }
    const raw = finalizeMultisigPayment(record.psbt, combined);
    const prepared = { ...record, blockchain, amount: '0', fee: '0', expiresAt: new Date(0) };
    if (await this.send.outgoingOfPrepare(blockchain, record.id, walletAccountId)) {
      return this.sendService.answer(blockchain, prepared, true);
    }
    // Feature `transactionPasskeyConfirmation`, as on the submit of the Bitcoin routes: checked after the answer of an
    // already queued payment, used up below in the transaction that queues it; a retry whose earlier attempt queued it
    // meanwhile is answered like a repeat.
    const checked = await this.sendService.confirmationOrQueued(
      walletAccountId,
      sessionKey,
      { blockchain, prepareId: record.id, txid: record.txid },
      dto.confirmation,
    );
    // `=== true`: without strictNullChecks a truthiness test does not narrow the union.
    if (checked.queued === true) {
      return this.sendService.answer(blockchain, prepared, true);
    }
    const confirmed = checked.confirmed;
    // Expiry is checked under the locks only, as on the submit of the Bitcoin routes: a parallel submit of the same
    // payment that is still queuing it must be answered with its row, never with 410.
    const queued = await this.send.underSpendLock(blockchain, walletAccountId, async (spend) => {
      const locked = await spend.lockPrepared(record.id, walletAccountId);
      if (!locked) {
        // Swept while this request waited for the lock: it had expired more than a day ago, and nothing was queued.
        throw walletError(404, 'PrepareNotFound');
      }
      if (locked.submittedAt) {
        // A parallel submit of the same payment was first; its row is answered below.
        return false;
      }
      if (!locked.live) {
        throw walletError(410, 'PrepareExpired');
      }
      // Another queued payment of the account (of any of its wallets): its outcome is not known yet, as on the
      // submit of the Bitcoin routes (docs/payment-lifecycle.md, "Unresolved payments").
      const unresolved = await spend.unresolved(walletAccountId);
      if (unresolved && unresolved.prepareId !== locked.id) {
        throw paymentUnresolved(unresolved);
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
    });
    return this.sendService.answer(blockchain, prepared, !queued);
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
 * The selection from the largest outputs of a key set when it is the one from all of them: it succeeds, and none was left
 * out for its previous transaction. Undefined otherwise.
 */
export function selectFromLargest(
  coins: readonly BudgetedUtxo[],
  request: Omit<CoinSelectionRequest, 'utxos'>,
): CoinSelection | undefined {
  try {
    const { selection, oversized } = selectWithinPreviousBytes(coins, request, ULTRA_MAX_PREVIOUS_TRANSACTIONS_BYTES);
    return oversized === 0 ? selection : undefined;
  } catch (error) {
    if (error instanceof HttpException) {
      return undefined;
    }
    throw error;
  }
}

/**
 * The selection of a payment of a key set. An amount no payment can send, for its inputs or for the bytes of their
 * previous transactions, is 422 `TooManyInputs` and names as `max` the highest amount one payment can send at this fee
 * rate: everything of the largest outputs that fit, or of those with the smallest previous transactions when a fixed
 * amount of the first ones does not pass the selection. When no payment passes, the refusal of the selection stands.
 */
export function selectForKeySet(
  coins: readonly BudgetedUtxo[],
  request: Omit<CoinSelectionRequest, 'utxos'>,
): CoinSelection {
  const select = (utxos: readonly BudgetedUtxo[], amount: number | 'max') =>
    selectWithinPreviousBytes(utxos, { ...request, amount }, ULTRA_MAX_PREVIOUS_TRANSACTIONS_BYTES).selection;
  try {
    return select(coins, request.amount);
  } catch (error) {
    const code = error instanceof HttpException && (error.getResponse() as { code?: string }).code;
    if (code !== 'TooManyInputs' && code !== 'PsbtTooLarge') {
      throw error;
    }
    const largest = [...coins].sort(compareUtxos);
    const lightest = [...coins].sort((a, b) => a.previousBytes - b.previousBytes || compareUtxos(a, b));
    const amounts = [largest, lightest].flatMap((ordered) => {
      try {
        const { amount } = select(fitting(ordered, request.maxInputs as number), 'max');
        // Named only when a payment of exactly this amount goes through.
        return [select(coins, amount).amount];
      } catch {
        return [];
      }
    });
    if (amounts.length === 0) {
      throw error;
    }
    throw walletError(422, 'TooManyInputs', { max: Math.max(...amounts) });
  }
}

/** The first outputs of `ordered`, at most `count`, whose previous transactions fit the bytes of one payment. */
function fitting(ordered: readonly BudgetedUtxo[], count: number): BudgetedUtxo[] {
  let bytes = 0;
  const taken: BudgetedUtxo[] = [];
  for (const utxo of ordered) {
    if (taken.length < count && bytes + utxo.previousBytes <= ULTRA_MAX_PREVIOUS_TRANSACTIONS_BYTES) {
      bytes += utxo.previousBytes;
      taken.push(utxo);
    }
  }
  return taken;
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
