import { randomUUID } from 'node:crypto';
import { MAX_PAYMENT_VERSIONS, PREPARE_RETENTION_MS } from '../../src/bitcoin/bitcoin-limits';
import type { BitcoinSale } from '../../src/bitcoin/bitcoin-sale';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import {
  BitcoinSendStore,
  CancelCandidate,
  ChainTip,
  HandedOver,
  NewOutgoing,
  NewPrepared,
  OutgoingRow,
  PreparedOutgoingRow,
  ParentOutput,
  ParentTransaction,
  PaymentDerivationRow,
  PreparedRecord,
  PreparedRow,
  ReplacedBy,
  SpendableOutput,
  SpendTransaction,
  StoredFeeEstimates,
  WatchedStatus,
} from '../../src/bitcoin/bitcoin-send.store';
import { compareUtxos } from '../../src/bitcoin/coin-selection';
import type { TransactionConfirmations } from '../../src/bitcoin/transaction-confirmations';
import { walletError } from '../../src/common/wallet-error';
import type { StoredDerivation } from '../../src/bitcoin/hardware-wallet';
import type { MempoolAncestor } from '../../src/bitcoin/package-fee';
import { WalletFeatures } from '../../src/config/wallet-features';
import { PriceValueService } from '../../src/prices/price-value.service';
import type { PaymentSwap } from '../../src/swap/payment-swap';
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
type MemoryPrepared = PreparedRow & {
  psbt: string;
  feeRate: number;
  replacesTxid?: string | null;
  multisigDescriptorId?: string;
  /** The DFX sale it pays (README.md "Sales"), or null. */
  sale?: BitcoinSale | null;
  /** The swap whose deposit it pays (README.md "Swap"), or null. */
  swap?: PaymentSwap | null;
};
/** The live speed-up (`s` of the SQL) of an outbox row, or undefined. */
type LiveSpeedUp = MemoryOutgoing | undefined;
/** An output as the sync service stores it; the size of its previous transaction is read with it. */
type StoredOutput = Omit<SpendableOutput, 'previousBytes'>;
type MemoryOutgoing = OutgoingRow & {
  blockchain: string;
  walletAccountId: string;
  rawHex: string;
  inputs: NewOutgoing['inputs'];
  sale?: BitcoinSale | null;
  swap?: PaymentSwap | null;
  /** The OpenCryptoPay payment it pays or takes back, and for one the provider broadcasts its hand-over. */
  openCryptoPayId?: string | null;
  handoverUntil?: Date | null;
  handoverSentAt?: Date | null;
};

/** `HANDOVER_SETTLE_SQL` and `HANDOVER_ACCEPTED_SETTLE_SQL` of the store. */
const HANDOVER_SETTLE_MS = 60 * 60_000;
const HANDOVER_ACCEPTED_SETTLE_MS = 14 * 24 * 60 * 60_000;

/**
 * BitcoinSendStore in memory, with the rules of the SQL: live prepares and queued or broadcast outgoing transactions
 * reserve their inputs, an output spent in the mempool is not spendable, the clock is `now`.
 */
/** A runner as the spend transaction hands it to the provider of an e-mail confirmation. */
export type MemorySpendRunner = { query(sql: string, parameters?: unknown[]): Promise<unknown> };

export class MemorySendStore {
  now = () => Date.now();
  tip: ChainTip | undefined = { height: 105, nodeHeight: 105, ageMs: 1_000 };
  fees: StoredFeeEstimates | undefined = { estimates: { '1': 3, '6': 2, '144': 1 }, ageMs: 1_000 };
  /** Watched addresses and their status; unknown ones are added as `pending`. */
  readonly watched = new Map<string, WatchedStatus>();
  readonly outputs: Array<StoredOutput & { spentBy?: string }> = [];
  readonly transactions = new Map<string, string>();
  /** Unconfirmed transactions as `btc_transaction` rows without a block: fee, vsize and unconfirmed parents. */
  readonly mempool = new Map<string, MempoolAncestor>();
  /** The txids of every `mempoolAncestors` read. */
  readonly ancestorReads: string[][] = [];
  /** The payment and the limit of every `paymentSpeedUps` read. */
  readonly versionReads: Array<[string, number]> = [];
  readonly prepared = new Map<string, MemoryPrepared>();
  /** `btc_transaction` rows a child may pay for (feature bitcoinSpeedUp), by txid. */
  readonly parents = new Map<string, ParentTransaction>();
  /** Outgoing rows by an id of their own; several rows may have one txid. */
  readonly outbox = new Map<string, MemoryOutgoing>();
  /** Addresses that belong to a wallet account (by descriptor or a verified submit); others belong to the caller. */
  readonly owners = new Map<string, string>();
  readonly notifications: string[] = [];
  readonly locks: Array<[string, string | null]> = [];
  /** The ids of every prepared payment locked (`FOR UPDATE` in the SQL), in order. */
  readonly preparedLocks: string[] = [];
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

  /**
   * Like the SQL: with `except`, the prepares a new prepare ends are not counted (those of its addresses, the
   * replacements of `replacesTxid`, the children of `parentTxid`).
   */
  async countLive(walletAccountId: string, except?: ReplacedBy): Promise<number> {
    const ended = (row: MemoryPrepared) =>
      except !== undefined &&
      row.blockchain === except.blockchain &&
      (this.replaces(row, except.blockchain, except.addresses ?? []) ||
        (except.replacesTxid !== undefined && row.replacesTxid === except.replacesTxid) ||
        (except.parentTxid !== undefined && row.parentTxid === except.parentTxid));
    return [...this.prepared.values()].filter(
      (row) => row.walletAccountId === walletAccountId && !row.submittedAt && this.live(row) && !ended(row),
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

  /** Like the SQL: the payment a speed-up of the account replaces, else the txid itself. */
  async paymentOfVersion(blockchain: string, txid: string, walletAccountId: string): Promise<string> {
    const speedUp = [...this.outbox.values()].find(
      (entry) =>
        entry.blockchain === blockchain &&
        entry.txid === txid &&
        entry.walletAccountId === walletAccountId &&
        entry.replacementKind === 'speedUp',
    );
    return speedUp?.replacesTxid ?? txid;
  }

  /** Like the SQL: one of an OpenCryptoPay payment is found only with that payment. */
  async findPrepared(
    id: string,
    walletAccountId: string,
    blockchain: string,
    openCryptoPayId: string | null = null,
  ): Promise<PreparedRow | undefined> {
    const row = this.preparedOf(id, walletAccountId, blockchain);
    return row && (row.openCryptoPayId ?? null) === openCryptoPayId && (openCryptoPayId !== null || !row.handoverUntil)
      ? row
      : undefined;
  }

  preparedOf(id: string, walletAccountId: string, blockchain: string): PreparedRow | undefined {
    const row = this.prepared.get(id);
    return row && row.walletAccountId === walletAccountId && row.blockchain === blockchain ? this.view(row) : undefined;
  }

  /** Set by a test: another payment of the same OpenCryptoPay link or payment stands (the SQL of the guard). */
  openCryptoPayStands = false;
  /** The account and key of every read of it. */
  readonly openCryptoPayReads: unknown[] = [];

  /** Live `confirm` challenges (feature `transactionPasskeyConfirmation`) by id, as `passkey_challenge` holds them. */
  readonly confirmations = new Map<
    string,
    { challenge: string; walletAccountId: string; sessionKey: string; expiresAt: number }
  >();

  /** The runner of the spend transaction, as the provider of an e-mail confirmation gets it to use it up. */
  readonly spendRunner: MemorySpendRunner = { query: async () => [] };

  /**
   * Whether `credentialId` is an active passkey of the account, as `passkey_credential` answers the use of a
   * confirmation (null: whether the account has no passkey at all); every passkey is active unless a test names them.
   */
  passkeyActive: (walletAccountId: string, credentialId: string | null) => boolean = () => true;

  /** Like the SQL: any prepared payment of the account on the blockchain, single-key or Ultra. */
  async findConfirmable(id: string, walletAccountId: string, blockchain: string) {
    const row = this.prepared.get(id);
    return row && row.walletAccountId === walletAccountId && row.blockchain === blockchain
      ? { id: row.id, txid: row.txid, submittedAt: row.submittedAt, live: this.live(row) }
      : undefined;
  }

  async underSpendLock<T>(
    blockchain: string,
    walletAccountId: string | null,
    work: (tx: SpendTransaction) => Promise<T>,
  ): Promise<T> {
    this.locks.push([blockchain, walletAccountId]);
    // Like the database transaction: when the work fails, the expiries it moved (a release) and the confirmations it
    // used roll back.
    const expiries = new Map([...this.prepared].map(([id, row]) => [id, row.expiresAt]));
    const confirmations = new Map(this.confirmations);
    try {
      return await work(new MemorySpendTransaction(this, blockchain) as unknown as SpendTransaction);
    } catch (error) {
      for (const [id, expiresAt] of expiries) {
        const row = this.prepared.get(id);
        if (row) {
          row.expiresAt = expiresAt;
        }
      }
      this.confirmations.clear();
      confirmations.forEach((value, key) => this.confirmations.set(key, value));
      throw error;
    }
  }

  async foreignAddresses(_blockchain: string, walletAccountId: string, addresses: readonly string[]) {
    return addresses.filter((address) => (this.owners.get(address) ?? walletAccountId) !== walletAccountId);
  }

  /** The imported seed an address of the account belongs to (absent: the passkey wallet). */
  readonly imports = new Map<string, string>();

  /** Addresses a registered descriptor derives, by wallet account, as `SpendTransaction.derivations` reads them. */
  readonly derived = new Map<string, (StoredDerivation & { keyMissing?: boolean })[]>();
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
    // Like the SQL: with the facts of OUTGOING_COLUMNS (among them the version that replaced it).
    return row && row.blockchain === blockchain && row.walletAccountId === walletAccountId
      ? this.withCancel(row)
      : undefined;
  }

  /** Like the SQL: the sales of the account's outbox rows of the blockchain by txid, newest first, at most `limit`. */
  async salesOfAccount(walletAccountId: string, blockchain: string, limit: number): Promise<Map<string, BitcoinSale>> {
    const rows = [...this.outbox.values()]
      .filter((row) => row.walletAccountId === walletAccountId && row.blockchain === blockchain && row.sale)
      .reverse()
      .slice(0, limit);
    return new Map(rows.map((row) => [row.txid, row.sale as BitcoinSale]));
  }

  /** Like the SQL: the swaps of the account's outbox rows of the blockchain by txid, newest first, at most `limit`. */
  async swapsOfAccount(walletAccountId: string, blockchain: string, limit: number): Promise<Map<string, PaymentSwap>> {
    const rows = [...this.outbox.values()]
      .filter((row) => row.walletAccountId === walletAccountId && row.blockchain === blockchain && row.swap)
      .reverse()
      .slice(0, limit);
    return new Map(rows.map((row) => [row.txid, row.swap as PaymentSwap]));
  }

  async outgoingOfAccount(
    walletAccountId: string,
    blockchain: string,
    _recentMs?: number,
    _limit?: number,
    _importId?: string | null,
    _runner?: unknown,
    speedUp = false,
  ): Promise<OutgoingRow[]> {
    return [...this.outbox.values()]
      .filter((row) => row.walletAccountId === walletAccountId && row.blockchain === blockchain)
      .reverse()
      .map((row) => this.withCancel(row, speedUp));
  }

  /** No wallet of the memory store is a bound device account. */
  async preparedOfDevice(): Promise<PreparedOutgoingRow[]> {
    return [];
  }

  /**
   * Like the SQL of `OUTGOING_COLUMNS`: the newest replacement of the row and whether a payment spends its outputs;
   * with `withSpentOnward` also `spentOnward`, as `outgoingOfAccount` with `speedUp` reads it.
   */
  withCancel(row: MemoryOutgoing, withSpentOnward = false): MemoryOutgoing {
    const rows = [...this.outbox.values()];
    const kindOf = (entry: MemoryOutgoing) => (entry.replacesTxid ? (entry.replacementKind ?? 'cancel') : null);
    // Like the SQL: the replacements of the row of the same account, oldest first (the insertion order).
    const replacements = rows.filter(
      (entry) =>
        entry.replacesTxid === row.txid &&
        entry.blockchain === row.blockchain &&
        entry.walletAccountId === row.walletAccountId,
    );
    const active = (entry: MemoryOutgoing) => ['queued', 'broadcast', 'confirmed'].includes(entry.status);
    // The newest queued, broadcast or confirmed cancellation, else the newest one.
    const cancels = replacements.filter((entry) => kindOf(entry) === 'cancel');
    const cancel = cancels.filter(active).pop() ?? cancels.pop();
    // Feature bitcoinSpeedUp: the live speed-up (a version in a block decides: its confirmed speed-up, else, while
    // neither the row nor a replacement of it is confirmed, its newest queued or broadcast one), and the newer version
    // of the same payment that is in a block.
    const inBlock = row.status === 'confirmed' || replacements.some((entry) => entry.status === 'confirmed');
    const speedUp: LiveSpeedUp = replacements
      .filter((entry) => kindOf(entry) === 'speedUp' && active(entry) && (entry.status === 'confirmed' || !inBlock))
      .pop();
    const payment = row.replacesTxid ?? row.txid;
    const versions = rows.filter(
      (entry) =>
        entry.replacesTxid === payment &&
        entry.blockchain === row.blockchain &&
        entry.walletAccountId === row.walletAccountId,
    );
    const newer = row.replacesTxid ? versions.slice(versions.indexOf(row) + 1) : versions;
    const replacedBy = newer.filter((entry) => entry.status === 'confirmed' && entry.txid !== row.txid).pop();
    const hasDescendant = rows.some(
      (entry) =>
        entry.blockchain === row.blockchain &&
        (entry.status === 'queued' || entry.status === 'broadcast') &&
        entry.inputs.some((input) => input.txid === row.txid || input.txid === speedUp?.txid),
    );
    return {
      ...row,
      replacesTxid: row.replacesTxid ?? null,
      cancelTxid: cancel?.txid ?? null,
      cancelStatus: cancel?.status ?? null,
      cancelFee: cancel?.fee ?? null,
      cancelAmount: cancel?.amount ?? null,
      cancelError: cancel?.lastError ?? null,
      hasDescendant,
      replacementKind: kindOf(row),
      parentTxid: row.parentTxid ?? null,
      currentTxid: speedUp?.txid ?? row.txid,
      currentStatus: speedUp?.status ?? row.status,
      // Like the SQL: read for a broadcast payment only.
      preparedDescendant: !row.replacesTxid && row.status === 'broadcast' && this.preparedDescendant(row),
      ...(withSpentOnward
        ? {
            spentOnward: !row.replacesTxid && row.status === 'broadcast' && this.spentOnward(speedUp?.txid ?? row.txid),
          }
        : {}),
      replacedByTxid: replacedBy?.txid ?? null,
      replacedByKind: replacedBy ? kindOf(replacedBy) : null,
      signalHex: !row.replacesTxid && row.status === 'broadcast' ? row.rawHex : null,
      // Like `versionCountSql`: the payment and its distinct speed-up txids, read up to MAX_PAYMENT_VERSIONS of them.
      versionCount:
        !row.replacesTxid && row.status === 'broadcast'
          ? 1 +
            Math.min(
              MAX_PAYMENT_VERSIONS,
              new Set(
                replacements
                  .filter(
                    (entry) =>
                      kindOf(entry) === 'speedUp' &&
                      ['queued', 'broadcast', 'confirmed', 'replaced'].includes(entry.status),
                  )
                  .map((entry) => entry.txid),
              ).size,
            )
          : null,
    };
  }

  /** Like `spentOnwardSql`: a stored mempool transaction spends an output of the live version `txid`. */
  spentOnward(txid: string): boolean {
    return this.outputs.some((output) => output.txid === txid && output.spentBy !== undefined);
  }

  /**
   * Like the SQL of `speedUpParents`: of `txids`, the out-of-date versions of a payment, and the unconfirmed ancestors
   * of each, itself included.
   */
  async speedUpParents(
    blockchain: string,
    txids: readonly string[],
    limit: number,
  ): Promise<{ stale: string[]; ancestors: Map<string, Map<string, MempoolAncestor>> }> {
    const read = new MemorySpendTransaction(this, blockchain);
    const distinct = [...new Set(txids)].sort();
    const ancestors = new Map<string, Map<string, MempoolAncestor>>();
    for (const txid of distinct) {
      ancestors.set(txid, await read.mempoolAncestors([txid], limit));
    }
    return { stale: await read.staleInputs(distinct), ancestors };
  }

  /**
   * Like `preparedDescendantSql`: a live, unsubmitted prepared payment of the row's account spends an output of the row
   * or of a replacement of it.
   */
  preparedDescendant(row: MemoryOutgoing): boolean {
    const versions = new Set([
      row.txid,
      ...[...this.outbox.values()]
        .filter(
          (entry) =>
            entry.blockchain === row.blockchain &&
            entry.walletAccountId === row.walletAccountId &&
            entry.replacesTxid === row.txid,
        )
        .map((entry) => entry.txid),
    ]);
    return [...this.prepared.values()].some(
      (prepared) =>
        prepared.blockchain === row.blockchain &&
        prepared.walletAccountId === row.walletAccountId &&
        !prepared.submittedAt &&
        this.live(prepared) &&
        prepared.inputs.some((input) => versions.has(input.txid)),
    );
  }

  /**
   * Like `staleVersionSql`: the transaction is a version of a payment that was replaced, older than a version of the
   * same payment that is queued, broadcast or confirmed, or another version of its payment is confirmed; never one in a
   * block (a confirmed row, or a parent in a block).
   */
  stale(blockchain: string, txid: string): boolean {
    const all = [...this.outbox.values()];
    const rows = all.filter((entry) => entry.blockchain === blockchain && entry.txid === txid);
    if (rows.some((entry) => entry.status === 'confirmed') || (this.parents.get(txid)?.blockHeight ?? null) !== null) {
      return false;
    }
    return rows.some((version) => {
      if (version.status === 'replaced') {
        return true;
      }
      const payment = version.replacesTxid ?? version.txid;
      const versions = all.filter(
        (entry) =>
          entry.blockchain === version.blockchain &&
          entry.walletAccountId === version.walletAccountId &&
          entry.replacesTxid === payment,
      );
      const newer = version.replacesTxid ? versions.slice(versions.indexOf(version) + 1) : versions;
      const confirmedVersion = all.some(
        (entry) =>
          entry.blockchain === version.blockchain &&
          entry.walletAccountId === version.walletAccountId &&
          entry.status === 'confirmed' &&
          (entry.replacesTxid === payment || entry.txid === version.replacesTxid),
      );
      return (
        confirmedVersion ||
        newer.some(
          (entry) => entry.txid !== version.txid && ['queued', 'broadcast', 'confirmed'].includes(entry.status),
        )
      );
    });
  }

  /**
   * Like the SQL: the unconfirmed outputs a live, unsubmitted prepared payment of the blockchain spends, except those of
   * the parent a prepared child of the account pays for.
   */
  async reservedUnconfirmedOutpoints(blockchain: string, walletAccountId: string): Promise<string[]> {
    const keys = new Set<string>();
    for (const row of this.prepared.values()) {
      if (row.blockchain !== blockchain || row.submittedAt || !this.live(row)) {
        continue;
      }
      for (const input of row.inputs) {
        if (row.walletAccountId === walletAccountId && row.parentTxid === input.txid) {
          continue;
        }
        if (this.outputs.some((o) => o.txid === input.txid && o.vout === input.vout && o.blockHeight === null)) {
          keys.add(`${input.txid}:${input.vout}`);
        }
      }
    }
    return [...keys].sort();
  }

  /** Like the SQL of `lockOutgoing`: the live speed-up of the row. */
  liveSpeedUp(row: MemoryOutgoing): LiveSpeedUp {
    const txid = this.withCancel(row).currentTxid;
    return txid === row.txid
      ? undefined
      : [...this.outbox.values()].filter((entry) => entry.txid === txid && entry.replacesTxid === row.txid).pop();
  }

  /** The change address of a prepared payment, as `lockOutgoing` reads it. */
  changeOf(prepareId: string | null): string | null {
    const prepared = prepareId === null ? undefined : this.prepared.get(prepareId);
    return prepared?.outputs.find((output) => output.kind === 'change')?.address ?? null;
  }

  /** Like the SQL: the account's oldest `queued` row of the blockchain; a hand-over counts for an hour only. */
  async unresolvedOfAccount(walletAccountId: string, blockchain: string): Promise<OutgoingRow | undefined> {
    const row = [...this.outbox.values()].find(
      (entry) =>
        entry.walletAccountId === walletAccountId &&
        entry.blockchain === blockchain &&
        entry.status === 'queued' &&
        (!entry.handoverUntil || (entry.handoverSentAt ?? entry.createdAt).getTime() + HANDOVER_SETTLE_MS > this.now()),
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
    return (
      this.store.outputs
        .filter((output) => addresses.includes(output.address) && !output.spentBy)
        .filter((output) => includeUnconfirmed || output.blockHeight !== null)
        .filter((output) => !reserved.has(`${output.txid}:${output.vout}`))
        // Like the SQL: an unconfirmed output of an out-of-date version of a payment is gone with it.
        .filter((output) => output.blockHeight !== null || !this.store.stale(this.blockchain, output.txid))
        .map((output) => ({
          txid: output.txid,
          vout: output.vout,
          value: output.value,
          address: output.address,
          blockHeight: output.blockHeight,
          // As octet_length(raw_hex) / 2 of the SQL: 0 when the previous transaction is not stored.
          previousBytes: Math.floor((this.store.transactions.get(output.txid) ?? '').length / 2),
        }))
        // Like the SQL: confirmed first, then largest value first.
        .sort((a, b) =>
          compareUtxos({ ...a, confirmed: a.blockHeight !== null }, { ...b, confirmed: b.blockHeight !== null }),
        )
        .slice(0, limit)
    );
  }

  /** Like the SQL: the txids that are out-of-date versions of a payment, in txid order. */
  async staleInputs(txids: readonly string[]): Promise<string[]> {
    return [...new Set(txids)].filter((txid) => this.store.stale(this.blockchain, txid)).sort();
  }

  /** Like the SQL: the unconfirmed transactions reached from `txids` through the inputs, themselves included. */
  async mempoolAncestors(txids: readonly string[], limit: number): Promise<Map<string, MempoolAncestor>> {
    this.store.ancestorReads.push([...txids]);
    const found = new Map<string, MempoolAncestor>();
    const queue = [...txids];
    while (queue.length > 0 && found.size <= limit) {
      const txid = queue.shift() as string;
      const entry = this.store.mempool.get(txid);
      if (!entry || found.has(txid)) {
        continue;
      }
      found.set(txid, { ...entry, parents: [...entry.parents] });
      queue.push(...entry.parents);
    }
    for (const entry of found.values()) {
      entry.parents = entry.parents.filter((txid) => found.has(txid));
    }
    return found;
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

  async derivations(walletAccountId: string, addresses: readonly string[]): Promise<PaymentDerivationRow[]> {
    this.store.derivationReads.push([...addresses]);
    return (this.store.derived.get(walletAccountId) ?? [])
      .filter((row) => addresses.includes(row.address))
      .map((row) => ({ keyMissing: false, ...row }));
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
      replacesTxid: payment.replacesTxid ?? null,
      // Like PREPARED_COLUMNS: a replacement without a stored kind reads as a cancellation.
      replacementKind: payment.replacesTxid ? (payment.replacementKind ?? 'cancel') : null,
      parentTxid: payment.parentTxid ?? null,
      sale: payment.sale ?? null,
      swap: payment.swap ?? null,
      openCryptoPayId: payment.openCryptoPayId ?? null,
      handoverUntil: payment.handoverUntil ?? null,
    });
    return { id, expiresAt };
  }

  async openCryptoPayUnresolved(walletAccountId: string, key: unknown): Promise<boolean> {
    this.store.openCryptoPayReads.push([walletAccountId, key]);
    return this.store.openCryptoPayStands;
  }

  /** Like the SQL, as far as the outbox knows (a test keeps no `btc_transaction` rows of a hand-over here). */
  async handedOver(openCryptoPayId: string, walletAccountId: string): Promise<HandedOver | undefined> {
    const rows = [...this.store.outbox.values()].filter((entry) => entry.blockchain === this.blockchain);
    const row = rows
      .filter((entry) => entry.openCryptoPayId === openCryptoPayId && entry.walletAccountId === walletAccountId)
      .filter((entry) => entry.handoverUntil)
      .pop();
    if (!row) {
      return undefined;
    }
    const takenBack = rows.some(
      (entry) => entry.replacesTxid === row.txid && ['queued', 'broadcast', 'confirmed'].includes(entry.status),
    );
    const settleMs = row.status === 'queued' ? HANDOVER_SETTLE_MS : HANDOVER_ACCEPTED_SETTLE_MS;
    const recoverableAt =
      row.handoverSentAt && ['queued', 'broadcast'].includes(row.status) && !takenBack
        ? new Date(row.handoverSentAt.getTime() + settleMs)
        : null;
    return {
      txid: row.txid,
      rawHex: row.rawHex,
      inputs: row.inputs,
      amount: row.amount,
      fee: row.fee,
      recoverableAt,
      recoverable: recoverableAt !== null && recoverableAt.getTime() <= this.store.now(),
    };
  }

  /** Like the SQL: ends the account's live, unsubmitted prepared replacements of the payment now. */
  async endPreparedReplacements(txid: string, walletAccountId: string): Promise<number> {
    let ended = 0;
    for (const prepared of this.store.prepared.values()) {
      if (
        prepared.replacesTxid === txid &&
        prepared.walletAccountId === walletAccountId &&
        prepared.blockchain === this.blockchain &&
        !prepared.submittedAt &&
        this.store.live(prepared)
      ) {
        prepared.expiresAt = new Date(this.store.now());
        ended++;
      }
    }
    return ended;
  }

  /**
   * Like the SQL: the account's speed-ups of the payment that are queued, broadcast, confirmed or replaced, oldest first
   * (the insertion order), at most `limit`. Records each read in `versionReads`.
   */
  async paymentSpeedUps(
    txid: string,
    walletAccountId: string,
    limit: number,
  ): Promise<Array<{ txid: string; rawHex: string }>> {
    this.store.versionReads.push([txid, limit]);
    // Like the SQL: a txid stored twice is one version, at its first place, with its newest row's transaction.
    const versions = new Map<string, string>();
    for (const row of this.store.outbox.values()) {
      if (
        row.blockchain === this.blockchain &&
        row.walletAccountId === walletAccountId &&
        row.replacesTxid === txid &&
        row.replacementKind === 'speedUp' &&
        ['queued', 'broadcast', 'confirmed', 'replaced'].includes(row.status)
      ) {
        versions.set(row.txid, row.rawHex);
      }
    }
    return [...versions].slice(0, limit).map(([version, rawHex]) => ({ txid: version, rawHex }));
  }

  /** Like the SQL: ends the account's live, unsubmitted prepared children of the parent now. */
  async endPreparedChildren(parentTxid: string, walletAccountId: string): Promise<number> {
    let ended = 0;
    for (const prepared of this.store.prepared.values()) {
      if (
        prepared.parentTxid === parentTxid &&
        prepared.walletAccountId === walletAccountId &&
        prepared.blockchain === this.blockchain &&
        !prepared.submittedAt &&
        this.store.live(prepared)
      ) {
        prepared.expiresAt = new Date(this.store.now());
        ended++;
      }
    }
    return ended;
  }

  /** Like the SQL: the account's outbox row with this txid (no DFX Ultra row here), with its cancellation facts. */
  async lockOutgoing(
    txid: string,
    walletAccountId: string,
    exceptPrepareId: string | null = null,
    speedUp = false,
  ): Promise<CancelCandidate | undefined> {
    // Like the SQL: the broadcast row of the txid decides, else the newest.
    const rows = [...this.store.outbox.values()].filter(
      (entry) =>
        entry.txid === txid && entry.walletAccountId === walletAccountId && entry.blockchain === this.blockchain,
    );
    const row = rows.find((entry) => entry.status === 'broadcast') ?? rows.pop();
    if (!row) {
      return undefined;
    }
    const facts = this.store.withCancel(row);
    // Feature bitcoinSpeedUp: signed transaction, inputs, fee and change address of the live version.
    const live = this.store.liveSpeedUp(row) ?? row;
    return {
      txid: row.txid,
      status: row.status,
      rawHex: live.rawHex,
      inputs: live.inputs,
      amount: row.amount,
      fee: live.fee,
      prepareId: row.prepareId,
      destination: row.destination,
      paymentRawHex: row.rawHex,
      replacementKind: facts.replacementKind,
      currentTxid: facts.currentTxid,
      currentStatus: facts.currentStatus,
      replacesTxid: facts.replacesTxid as string | null,
      cancelStatus: facts.cancelStatus as CancelCandidate['cancelStatus'],
      hasDescendant: facts.hasDescendant as boolean,
      // Like the SQL of `lockOutgoing`: whatever the row's status.
      preparedDescendant: this.store.preparedDescendant(row),
      // Like the SQL: read for a speed-up only.
      ...(speedUp ? { spentOnward: this.store.spentOnward(live.txid) } : {}),
      cancelPrepared: [...this.store.prepared.values()].some(
        (prepared) =>
          prepared.replacesTxid === txid &&
          prepared.walletAccountId === walletAccountId &&
          prepared.blockchain === this.blockchain &&
          !prepared.submittedAt &&
          this.store.live(prepared) &&
          prepared.id !== exceptPrepareId,
      ),
      changeAddress: this.store.changeOf(live.prepareId),
    };
  }

  /** Like the SQL: the stored transaction a child would pay for. */
  async parentTransaction(txid: string): Promise<ParentTransaction | undefined> {
    return this.store.parents.get(txid);
  }

  /** Like the SQL: whether the account has an outbox row with this txid on this blockchain. */
  async isOutgoingOf(txid: string, walletAccountId: string): Promise<boolean> {
    return [...this.store.outbox.values()].some(
      (row) => row.txid === txid && row.walletAccountId === walletAccountId && row.blockchain === this.blockchain,
    );
  }

  /** Like the SQL: the unspent outputs of `txid` at `addresses`, `taken` when spent in the mempool or reserved. */
  async parentOutputs(txid: string, addresses: readonly string[]): Promise<ParentOutput[]> {
    const reserved = this.reserved();
    return this.store.outputs
      .filter((output) => output.txid === txid && addresses.includes(output.address))
      .sort((a, b) => a.vout - b.vout)
      .map((output) => ({
        txid: output.txid,
        vout: output.vout,
        value: output.value,
        address: output.address,
        taken: output.spentBy !== undefined || reserved.has(`${output.txid}:${output.vout}`),
      }));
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
    this.store.preparedLocks.push(id);
    const openCryptoPayId = this.store.prepared.get(id)?.openCryptoPayId ?? null;
    return this.store.findPrepared(id, walletAccountId, this.blockchain, openCryptoPayId);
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

  /**
   * Like the SQL: deletes the unused, unexpired `confirm` challenge of the same account and session while the passkey
   * that answered it is an active passkey of the account (`passkeyActive`), or refuses. The lock against a revocation
   * in progress is tested on Postgres (`bitcoin-send.store.db-spec.ts`). The confirmation of an e-mail account is used up
   * by its provider with the runner of this transaction (`store.spendRunner`), only while the account has no passkey.
   */
  async useConfirmation(
    confirmation:
      | {
          challengeId: string;
          challenge: string;
          walletAccountId: string;
          sessionKey: string;
          credentialId: string;
        }
      | { kind: 'password'; walletAccountId: string; use(runner: MemorySpendRunner): Promise<void> }
      | null,
  ): Promise<void> {
    if (confirmation === null) {
      return;
    }
    if ('use' in confirmation) {
      if (!this.store.passkeyActive(confirmation.walletAccountId, null)) {
        throw walletError(400, 'TransactionConfirmationInvalid');
      }
      await confirmation.use(this.store.spendRunner);
      return;
    }
    const row = this.store.confirmations.get(confirmation.challengeId);
    if (
      !row ||
      row.challenge !== confirmation.challenge ||
      row.walletAccountId !== confirmation.walletAccountId ||
      row.sessionKey !== confirmation.sessionKey ||
      row.expiresAt <= this.store.now() ||
      !this.store.passkeyActive(confirmation.walletAccountId, confirmation.credentialId)
    ) {
      throw walletError(400, 'TransactionConfirmationInvalid');
    }
    this.store.confirmations.delete(confirmation.challengeId);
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
      replacesTxid: prepared.replacesTxid ?? null,
      replacementKind: prepared.replacementKind ?? null,
      parentTxid: prepared.parentTxid ?? null,
      openCryptoPayId: prepared.openCryptoPayId ?? null,
      handoverUntil: prepared.handoverUntil ?? null,
      handoverSentAt: null,
      handover: Boolean(prepared.handoverUntil),
      // Like the SQL: its own sale, or for a speed-up the sale of the payment it speeds up; a cancellation has none.
      sale:
        prepared.sale ??
        (prepared.replacementKind === 'speedUp'
          ? ([...this.store.outbox.values()].find(
              (entry) =>
                entry.txid === prepared.replacesTxid &&
                entry.blockchain === prepared.blockchain &&
                entry.walletAccountId === prepared.walletAccountId,
            )?.sale ?? null)
          : null),
      swap:
        prepared.swap ??
        (prepared.replacementKind === 'speedUp'
          ? ([...this.store.outbox.values()].find(
              (entry) =>
                entry.txid === prepared.replacesTxid &&
                entry.blockchain === prepared.blockchain &&
                entry.walletAccountId === prepared.walletAccountId,
            )?.swap ?? null)
          : null),
    };
    this.store.outbox.set(randomUUID(), row);
    this.store.onQueue(row);
    return true;
  }
}

export type SendSetup = {
  environment?: string;
  features?: WalletFeatures;
  prices?: PriceValueService;
  confirmations?: TransactionConfirmations;
};

/**
 * A BitcoinSendService over the memory store; the configuration never comes from process.env. Without `features` the
 * service has none, so every feature is off; without `prices` it has no stored prices.
 */
export function sendSetup(options: SendSetup = {}) {
  const store = new MemorySendStore();
  // The targets DFX offers for a swap (GET /v1/wallet/swap/assets), with the decimals of each asset.
  const swapTargets = new Map([
    ['Spark:BTC', 8],
    ['Ethereum:ETH', 18],
  ]);
  const config = isolatedConfig({ ENVIRONMENT: options.environment ?? 'loc' });
  const service = new BitcoinSendService(
    config,
    store as unknown as BitcoinSendStore,
    options.features,
    options.prices,
    options.confirmations,
    { targetDecimals: async (assetId) => swapTargets.get(assetId) },
  );
  return { service, store, swapTargets };
}
