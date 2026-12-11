import { randomUUID } from 'node:crypto';
import { PREPARE_RETENTION_MS } from '../../src/bitcoin/bitcoin-limits';
import { BitcoinSendService, SubmitTiming } from '../../src/bitcoin/bitcoin-send.service';
import {
  BitcoinSendStore,
  ChainTip,
  NewOutgoing,
  NewPrepared,
  OutgoingRow,
  PreparedRecord,
  PreparedRow,
  ReplacedBy,
  SpendableOutput,
  SpendTransaction,
  StoredFeeEstimates,
  WatchedStatus,
} from '../../src/bitcoin/bitcoin-send.store';
import { compareUtxos } from '../../src/bitcoin/coin-selection';
import type { StoredDerivation } from '../../src/bitcoin/hardware-wallet';
import { WalletFeatures } from '../../src/config/wallet-features';
import { isolatedConfig } from '../bitcoin-fixtures';
import { PREVIOUS_TRANSACTIONS, RECEIVE, spendableUtxo } from '../bitcoin-service.fixtures';

export {
  ACCOUNT,
  CHANGE,
  DESTINATION,
  FOREIGN,
  OTHER_ACCOUNT,
  RECEIVE,
  deviceSign,
  prepareDto,
  previousTransaction,
  signedHex,
} from '../bitcoin-service.fixtures';

/** `multisigDescriptorId`: a DFX Ultra prepared payment (`multisig_descriptor_id`), which a test sets itself. */
type MemoryPrepared = PreparedRow & { psbt: string; feeRate: number; multisigDescriptorId?: string };
/** An output as the sync service stores it; the size of its previous transaction is read with it. */
type StoredOutput = Omit<SpendableOutput, 'previousBytes'>;
type MemoryOutgoing = OutgoingRow & {
  blockchain: string;
  walletAccountId: string;
  rawHex: string;
  inputs: NewOutgoing['inputs'];
};

/**
 * BitcoinSendStore in memory, with the rules of the SQL: live prepares and queued or broadcast outgoing transactions
 * reserve their inputs, an output spent in the mempool is not spendable, the clock is `now`.
 */
export class MemorySendStore {
  now = () => Date.now();
  tip: ChainTip | undefined = { height: 105, nodeHeight: 105, ageMs: 1_000 };
  fees: StoredFeeEstimates | undefined = { estimates: { '1': 3, '6': 2, '144': 1 }, ageMs: 1_000 };
  /** Watched addresses and their status; unknown ones are added as `pending`. */
  readonly watched = new Map<string, WatchedStatus>();
  readonly outputs: Array<StoredOutput & { spentBy?: string }> = [];
  readonly transactions = new Map<string, string>();
  readonly prepared = new Map<string, MemoryPrepared>();
  /** Outgoing rows by an id of their own; several rows may have one txid. */
  readonly outbox = new Map<string, MemoryOutgoing>();
  /** Addresses that belong to a wallet account (by descriptor or a verified submit); others belong to the caller. */
  readonly owners = new Map<string, string>();
  readonly notifications: string[] = [];
  readonly locks: Array<[string, string | null]> = [];
  /** Every release of replaced prepares: account, blockchain, and the addresses of the new prepare. */
  readonly replacedReleases: Array<[string, string, string[]]> = [];
  sweeps = 0;
  /** What the broadcaster does with a row once it is queued (synchronously, or later by the test). */
  onQueue: (row: MemoryOutgoing) => void = (row) => {
    row.status = 'broadcast';
    row.attempts = 1;
  };

  /** Funds `address` with a spendable output whose previous transaction is stored. */
  fund(value: number, byte: string, address = RECEIVE, confirmed = true, vout = 0): StoredOutput {
    const utxo = spendableUtxo(value, byte, address, confirmed, vout);
    const output = { txid: utxo.txid, vout, value, address, blockHeight: confirmed ? 100 : null };
    this.outputs.push(output);
    this.transactions.set(utxo.txid, PREVIOUS_TRANSACTIONS.get(utxo.txid) as string);
    this.watched.set(address, 'synced');
    return output;
  }

  /** Adds an output of a stored previous transaction (hex) and marks its address synced. */
  addOutput(rawHex: string, txid: string, vout: number, value: number, address: string): StoredOutput {
    const output = { txid, vout, value, address, blockHeight: 100 };
    this.outputs.push(output);
    this.transactions.set(txid, rawHex);
    this.watched.set(address, 'synced');
    return output;
  }

  synced(...addresses: string[]): void {
    addresses.forEach((address) => this.watched.set(address, 'synced'));
  }

  async chainTip(): Promise<ChainTip | undefined> {
    return this.tip;
  }

  async feeEstimates(): Promise<StoredFeeEstimates | undefined> {
    return this.fees;
  }

  /** Set by a test: the next watch finds the account at its cap of requested addresses. */
  watchRefused = false;

  async watch(
    _blockchain: string,
    _account: string,
    addresses: readonly string[],
  ): Promise<Map<string, WatchedStatus> | undefined> {
    if (this.watchRefused) {
      return undefined;
    }
    for (const address of addresses) {
      if (!this.watched.has(address)) {
        this.watched.set(address, 'pending');
      }
    }
    return new Map(addresses.map((address) => [address, this.watched.get(address) as WatchedStatus]));
  }

  live(row: MemoryPrepared): boolean {
    return row.expiresAt.getTime() > this.now();
  }

  /** Like the SQL: with `except`, the prepares a new prepare of those addresses replaces are not counted. */
  async countLive(walletAccountId: string, except?: ReplacedBy): Promise<number> {
    return [...this.prepared.values()].filter(
      (row) =>
        row.walletAccountId === walletAccountId &&
        !row.submittedAt &&
        this.live(row) &&
        !(except && this.replaces(row, except.blockchain, except.addresses)),
    ).length;
  }

  /** Whether a new prepare of `addresses` on `blockchain` replaces the (live, unsubmitted) row. */
  replaces(row: MemoryPrepared, blockchain: string, addresses: readonly string[]): boolean {
    return (
      row.blockchain === blockchain &&
      row.multisigDescriptorId === undefined &&
      row.inputs.some((input) => addresses.includes(input.address))
    );
  }

  view(row: MemoryPrepared): PreparedRow {
    return { ...row, live: this.live(row) };
  }

  async findPrepared(id: string, walletAccountId: string, blockchain: string): Promise<PreparedRow | undefined> {
    const row = this.prepared.get(id);
    return row && row.walletAccountId === walletAccountId && row.blockchain === blockchain ? this.view(row) : undefined;
  }

  async underSpendLock<T>(
    blockchain: string,
    walletAccountId: string | null,
    work: (tx: SpendTransaction) => Promise<T>,
  ): Promise<T> {
    this.locks.push([blockchain, walletAccountId]);
    // Like the database transaction: when the work fails, the expiries it moved (a release) roll back.
    const expiries = new Map([...this.prepared].map(([id, row]) => [id, row.expiresAt]));
    try {
      return await work(new MemorySpendTransaction(this, blockchain) as unknown as SpendTransaction);
    } catch (error) {
      for (const [id, expiresAt] of expiries) {
        const row = this.prepared.get(id);
        if (row) {
          row.expiresAt = expiresAt;
        }
      }
      throw error;
    }
  }

  async foreignAddresses(_blockchain: string, walletAccountId: string, addresses: readonly string[]) {
    return addresses.filter((address) => (this.owners.get(address) ?? walletAccountId) !== walletAccountId);
  }

  /** The imported seed an address of the account belongs to (absent: the passkey wallet). */
  readonly imports = new Map<string, string>();

  /** Addresses a registered descriptor derives, by wallet account, as `SpendTransaction.derivations` reads them. */
  readonly derived = new Map<string, StoredDerivation[]>();
  /** The addresses each derivation read asked for. */
  readonly derivationReads: string[][] = [];

  async spansWallets(_blockchain: string, _walletAccountId: string, addresses: readonly string[]) {
    return new Set(addresses.map((address) => this.imports.get(address) ?? '')).size > 1;
  }

  /** The outgoing row of a prepared payment, as the test sees it (not a copy). */
  rowOf(prepareId: string): MemoryOutgoing | undefined {
    return [...this.outbox.values()].find((row) => row.prepareId === prepareId);
  }

  async outgoingOfPrepare(
    blockchain: string,
    prepareId: string,
    walletAccountId: string,
  ): Promise<OutgoingRow | undefined> {
    const row = this.rowOf(prepareId);
    return row && row.blockchain === blockchain && row.walletAccountId === walletAccountId ? { ...row } : undefined;
  }

  async outgoingOfAccount(walletAccountId: string, blockchain: string): Promise<OutgoingRow[]> {
    return [...this.outbox.values()]
      .filter((row) => row.walletAccountId === walletAccountId && row.blockchain === blockchain)
      .reverse();
  }

  /** Like the SQL: the account's oldest `queued` row of the blockchain. */
  async unresolvedOfAccount(walletAccountId: string, blockchain: string): Promise<OutgoingRow | undefined> {
    const row = [...this.outbox.values()].find(
      (entry) =>
        entry.walletAccountId === walletAccountId && entry.blockchain === blockchain && entry.status === 'queued',
    );
    return row && { ...row };
  }
}

class MemorySpendTransaction {
  constructor(
    private readonly store: MemorySendStore,
    readonly blockchain: string,
  ) {}

  private reserved(): Set<string> {
    const keys = new Set<string>();
    for (const row of this.store.prepared.values()) {
      if (row.blockchain === this.blockchain && !row.submittedAt && this.store.live(row)) {
        row.inputs.forEach((input) => keys.add(`${input.txid}:${input.vout}`));
      }
    }
    for (const row of this.store.outbox.values()) {
      if (row.blockchain === this.blockchain && (row.status === 'queued' || row.status === 'broadcast')) {
        row.inputs.forEach((input) => keys.add(`${input.txid}:${input.vout}`));
      }
    }
    return keys;
  }

  async spendableOutputs(
    addresses: readonly string[],
    includeUnconfirmed: boolean,
    limit: number,
  ): Promise<SpendableOutput[]> {
    const reserved = this.reserved();
    return this.store.outputs
      .filter((output) => addresses.includes(output.address) && !output.spentBy)
      .filter((output) => includeUnconfirmed || output.blockHeight !== null)
      .filter((output) => !reserved.has(`${output.txid}:${output.vout}`))
      .map((output) => ({
        txid: output.txid,
        vout: output.vout,
        value: output.value,
        address: output.address,
        blockHeight: output.blockHeight,
        // As octet_length(raw_hex) / 2 of the SQL: 0 when the previous transaction is not stored.
        previousBytes: Math.floor((this.store.transactions.get(output.txid) ?? '').length / 2),
      }))
      .sort((a, b) => compareUtxos({ ...a, confirmed: true }, { ...b, confirmed: true }))
      .slice(0, limit);
  }

  async previousTransactions(txids: readonly string[]): Promise<Map<string, string>> {
    return new Map(
      txids
        .filter((id) => this.store.transactions.has(id))
        .map((id) => [id, this.store.transactions.get(id) as string]),
    );
  }

  countLive(walletAccountId: string): Promise<number> {
    return this.store.countLive(walletAccountId);
  }

  async derivations(walletAccountId: string, addresses: readonly string[]): Promise<StoredDerivation[]> {
    this.store.derivationReads.push([...addresses]);
    return (this.store.derived.get(walletAccountId) ?? []).filter((row) => addresses.includes(row.address));
  }

  unresolved(walletAccountId: string): Promise<OutgoingRow | undefined> {
    return this.store.unresolvedOfAccount(walletAccountId, this.blockchain);
  }

  /** Like the SQL: an address without owner becomes the account's; an owner is never replaced. */
  async claimOwnership(walletAccountId: string, addresses: readonly string[]): Promise<void> {
    for (const address of addresses) {
      if (!this.store.owners.has(address)) {
        this.store.owners.set(address, walletAccountId);
      }
    }
  }

  async sweepExpired(): Promise<void> {
    this.store.sweeps++;
    for (const [id, row] of this.store.prepared) {
      // Like the SQL: a submitted prepared payment stays.
      if (!row.submittedAt && row.expiresAt.getTime() <= this.store.now() - PREPARE_RETENTION_MS) {
        this.store.prepared.delete(id);
      }
    }
  }

  async insertPrepared(payment: NewPrepared): Promise<PreparedRecord> {
    const id = randomUUID();
    const expiresAt = new Date(this.store.now() + payment.ttlMs);
    this.store.prepared.set(id, {
      id,
      walletAccountId: payment.walletAccountId,
      blockchain: payment.blockchain,
      txid: payment.txid,
      psbt: payment.psbt,
      inputs: payment.inputs,
      outputs: payment.outputs,
      amount: String(payment.amount),
      fee: String(payment.fee),
      feeRate: payment.feeRate,
      submittedAt: null,
      expiresAt,
      live: true,
    });
    return { id, expiresAt };
  }

  /** Like the SQL: ends an unsubmitted live prepared payment now. */
  async endPrepared(id: string): Promise<boolean> {
    const row = this.store.prepared.get(id) as MemoryPrepared;
    if (row.submittedAt || !this.store.live(row)) {
      return false;
    }
    row.expiresAt = new Date(this.store.now());
    return true;
  }

  async lockPrepared(id: string, walletAccountId: string): Promise<PreparedRow | undefined> {
    return this.store.findPrepared(id, walletAccountId, this.blockchain);
  }

  /** Like the SQL: the account's unsubmitted prepare expires now; an expired one keeps its expiry. */
  async releasePrepared(id: string, walletAccountId: string): Promise<'released' | 'submitted' | 'missing'> {
    const row = this.store.prepared.get(id);
    if (!row || row.walletAccountId !== walletAccountId || row.blockchain !== this.blockchain) {
      return 'missing';
    }
    if (row.submittedAt) {
      return 'submitted';
    }
    if (this.store.live(row)) {
      row.expiresAt = new Date(this.store.now());
    }
    return 'released';
  }

  /**
   * Like the SQL: the account's unsubmitted live single-key prepares of this blockchain with an input of `addresses`
   * expire now. Records each call in `replacedReleases`.
   */
  async releaseReplacedPrepares(walletAccountId: string, addresses: readonly string[]): Promise<number> {
    this.store.replacedReleases.push([walletAccountId, this.blockchain, [...addresses]]);
    let released = 0;
    for (const row of this.store.prepared.values()) {
      if (
        row.walletAccountId === walletAccountId &&
        !row.submittedAt &&
        this.store.live(row) &&
        this.store.replaces(row, this.blockchain, addresses)
      ) {
        row.expiresAt = new Date(this.store.now());
        released++;
      }
    }
    return released;
  }

  async queue(outgoing: NewOutgoing): Promise<boolean> {
    // Like the SQL: one row per prepared payment; another payment's row with the same txid does not count.
    if (this.store.rowOf(outgoing.prepareId)) {
      return false;
    }
    const prepared = this.store.prepared.get(outgoing.prepareId) as MemoryPrepared;
    prepared.submittedAt = new Date(this.store.now());
    this.store.notifications.push(outgoing.blockchain);
    const row: MemoryOutgoing = {
      blockchain: outgoing.blockchain,
      walletAccountId: outgoing.walletAccountId,
      rawHex: outgoing.rawHex,
      inputs: outgoing.inputs,
      txid: outgoing.txid,
      prepareId: outgoing.prepareId,
      status: 'queued',
      attempts: 0,
      lastError: null,
      amount: String(outgoing.amount),
      fee: String(outgoing.fee),
      destination: outgoing.destination,
      createdAt: new Date(this.store.now()),
      broadcastAt: null,
      confirmedAt: null,
      blockHeight: null,
    };
    this.store.outbox.set(randomUUID(), row);
    this.store.onQueue(row);
    return true;
  }
}

export type SendSetup = { environment?: string; timing?: SubmitTiming; features?: WalletFeatures };

/**
 * A BitcoinSendService over the memory store; the configuration never comes from process.env. Without `features` the
 * service has none, so every feature is off.
 */
export function sendSetup(options: SendSetup = {}) {
  const store = new MemorySendStore();
  const config = isolatedConfig({ ENVIRONMENT: options.environment ?? 'stg' });
  const service = new BitcoinSendService(
    config,
    store as unknown as BitcoinSendStore,
    options.timing ?? { waitMs: 200, pollMs: 10 },
    options.features,
  );
  return { service, store };
}
