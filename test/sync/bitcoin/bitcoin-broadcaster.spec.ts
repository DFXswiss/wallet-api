import { BELOW_NODE_MINIMUM } from '../../../src/bitcoin/fee-estimates';
import {
  BELOW_MINIMUM_FEE,
  BitcoinBroadcaster,
  DEFAULT_BROADCAST_SETTINGS,
  MAX_REASON_LENGTH,
  classifyBroadcastError,
} from '../../../src/sync/bitcoin/bitcoin-broadcaster';
import type { ElectrumApi } from '../../../src/sync/bitcoin/bitcoin-chain-sync';
import { ElectrumError } from '../../../src/sync/bitcoin/electrum-client';
import { BroadcastOutcome, ChainFollow, DueTransaction, OutgoingStore } from '../../../src/sync/bitcoin/outgoing-store';
import { SyncMetrics } from '../../../src/sync/metrics';
import { MemoryLogger } from '../support/fakes';

const TXID = 'ab'.repeat(32);

const due = (change: Partial<DueTransaction> = {}): DueTransaction => ({
  id: 'row-1',
  txid: TXID,
  rawHex: '0200',
  status: 'queued',
  attempts: 0,
  ageMs: 1_000,
  ...change,
});

class FakeStore {
  rows: DueTransaction[] = [];
  outcomes: BroadcastOutcome[] = [];
  follow: ChainFollow = {
    confirmed: [],
    seen: [],
    unconfirmed: [],
    dropped: [],
    replaced: [],
    unreplaced: [],
    superseded: [],
  };
  rebroadcastMs: number[] = [];
  /** The ids whose wait for the first attempt ends as their status follows the chain. */
  followed: string[] = [];

  async followChain(rebroadcastMs: number, first: (ids: readonly string[]) => void): Promise<ChainFollow> {
    this.rebroadcastMs.push(rebroadcastMs);
    first(this.followed);
    return this.follow;
  }

  async sendNext(send: (row: DueTransaction) => Promise<BroadcastOutcome>): Promise<DueTransaction | undefined> {
    const row = this.rows.shift();
    if (row) {
      this.outcomes.push(await send(row));
    }
    return row;
  }

  async counts() {
    return { queued: 2, broadcast: 1, oldestQueuedSeconds: 7.5 };
  }
}

function setup(answer: (params: readonly unknown[]) => Promise<unknown>, connected = true) {
  const store = new FakeStore();
  const electrum = {
    connected,
    request: jest.fn(async (_method: string, params: readonly unknown[] = []) => answer(params)),
  } as unknown as ElectrumApi & { request: jest.Mock };
  const metrics = new SyncMetrics();
  const log = new MemoryLogger();
  const triggers: number[] = [];
  const broadcaster = new BitcoinBroadcaster(
    'BitcoinRegtest',
    store as unknown as OutgoingStore,
    () => electrum,
    metrics,
    log,
    () => triggers.push(1),
    { ...DEFAULT_BROADCAST_SETTINGS, batch: 3 },
  );
  return { store, electrum, metrics, log, triggers, broadcaster };
}

const broadcasts = (metrics: SyncMetrics, result: string) =>
  metrics.get('wallet_sync_bitcoin_broadcasts_total', { blockchain: 'BitcoinRegtest', result });

describe('classifyBroadcastError', () => {
  it.each([
    'sendrawtransaction RPC error -27: Transaction already in block chain',
    'txn-already-in-mempool',
    'txn-already-known',
    'Transaction outputs already in utxo set',
    'txn-same-nonwitness-data-in-mempool',
  ])('counts "%s" as already known', (message) => {
    expect(classifyBroadcastError(new ElectrumError(message, 2)).kind).toBe('known');
    expect(classifyBroadcastError(new Error(message)).kind).toBe('known');
  });

  it.each([
    'bad-txns-inputs-missingorspent',
    'missing-inputs',
    'txn-mempool-conflict',
    'insufficient fee, rejecting replacement',
    'min relay fee not met, 100 < 141',
    'mempool min fee not met',
    'non-mandatory-script-verify-flag (Signature must be zero for failed CHECK(MULTI)SIG operation)',
    // The wording of Bitcoin Core 30 and later for a signature that fails.
    'mempool-script-verify-flag-failed (Signature must be zero for failed CHECK(MULTI)SIG operation)',
    'block-script-verify-flag-failed (Script failed an OP_EQUALVERIFY operation)',
    'mandatory-script-verify-flag-failed (Witness program hash mismatch)',
    'dust',
    'non-final',
    'non-BIP68-final',
    'tx-size',
    'bad-witness-nonstandard',
    'scriptsig-not-pushonly',
    'scriptpubkey',
    'absurdly-high-fee',
    'max-fee-exceeded',
    'replacement-adds-unconfirmed',
    'TX decode failed',
    'unexpected-witness',
    // A payment over the mempool's ancestor limits never gets in while its parents wait; it must not block the account.
    'too-long-mempool-chain, too many unconfirmed ancestors [limit: 25]',
  ])('rejects "%s" when the server answered it', (message) => {
    expect(classifyBroadcastError(new ElectrumError(`sendrawtransaction RPC error: ${message}`, 2))).toEqual({
      kind: 'rejected',
      reason: `sendrawtransaction RPC error: ${message}`,
    });
    // The same words without a server answer (a transport error) are tried again.
    expect(classifyBroadcastError(new ElectrumError(message)).kind).toBe('retry');
  });

  it.each([
    new ElectrumError('BitcoinRegtest Electrum not connected'),
    new ElectrumError('Electrum blockchain.transaction.broadcast timed out'),
    new ElectrumError('daemon not available', 2),
    new ElectrumError('txn-mempool-full', 2),
    new Error('bad-txns'),
    'a string',
  ])('tries %p again', (error) => {
    expect(classifyBroadcastError(error).kind).toBe('retry');
  });

  it('keeps a payment for the same words as wallet-api frees its coins for', () => {
    expect(BELOW_MINIMUM_FEE.source).toBe(BELOW_NODE_MINIMUM);
  });

  it('keeps at most the first 500 characters of the reason', () => {
    const { reason } = classifyBroadcastError(new ElectrumError(`bad-txns ${'x'.repeat(1_000)}`, 2));
    expect(reason).toHaveLength(MAX_REASON_LENGTH);
  });
});

describe('BitcoinBroadcaster', () => {
  it('sends a due row over Electrum and records it as broadcast', async () => {
    const { store, electrum, metrics, log, broadcaster, triggers } = setup(async () => TXID);
    store.rows = [due()];
    await expect(broadcaster.run()).resolves.toEqual({ lagSeconds: 7.5 });
    expect(electrum.request).toHaveBeenCalledWith('blockchain.transaction.broadcast', ['0200']);
    expect(store.outcomes).toEqual([{ kind: 'broadcast', nextAttemptMs: DEFAULT_BROADCAST_SETTINGS.rebroadcastMs }]);
    expect(store.rebroadcastMs).toEqual([DEFAULT_BROADCAST_SETTINGS.rebroadcastMs]);
    expect(broadcasts(metrics, 'broadcast')).toBe(1);
    expect(log.entries.find((entry) => entry.message === 'transaction broadcast')?.fields).toEqual({
      blockchain: 'BitcoinRegtest',
      txid: TXID,
      attempts: 1,
      result: 'broadcast',
    });
    expect(metrics.get('wallet_sync_bitcoin_outgoing', { blockchain: 'BitcoinRegtest', status: 'queued' })).toBe(2);
    expect(metrics.get('wallet_sync_bitcoin_outgoing', { blockchain: 'BitcoinRegtest', status: 'broadcast' })).toBe(1);
    expect(triggers).toEqual([]);
  });

  it('counts "already known" as broadcast, rejects what the node refuses, and retries the rest with backoff', async () => {
    const answers = [
      new ElectrumError('txn-already-in-mempool', 2),
      new ElectrumError('bad-txns-inputs-missingorspent', 2),
      new ElectrumError('Electrum connection closed'),
    ];
    const { store, metrics, log, broadcaster, triggers } = setup(async () => {
      throw answers.shift();
    });
    store.rows = [due(), due({ id: 'row-2' }), due({ id: 'row-3', attempts: 2 }), due({ id: 'row-4' })];
    await broadcaster.run();
    expect(store.outcomes).toEqual([
      { kind: 'broadcast', nextAttemptMs: DEFAULT_BROADCAST_SETTINGS.rebroadcastMs },
      { kind: 'rejected', error: 'bad-txns-inputs-missingorspent' },
      { kind: 'retry', error: 'Electrum connection closed', nextAttemptMs: 20_000 },
    ]);
    // The batch was full: the job runs again at once for the rest.
    expect(triggers).toEqual([1]);
    expect(store.rows).toHaveLength(1);
    expect([broadcasts(metrics, 'known'), broadcasts(metrics, 'rejected'), broadcasts(metrics, 'retry')]).toEqual([
      1, 1, 1,
    ]);
    expect(log.entries.find((entry) => entry.fields.result === 'rejected')?.fields.reason).toBe(
      'bad-txns-inputs-missingorspent',
    );
  });

  it('keeps a broadcast payment whose rebroadcast is below the minimum of the node, and rejects a queued one', async () => {
    const reasons = [
      'min relay fee not met, 100 < 141',
      'mempool min fee not met, 282 < 1410',
      // A conflict, and a payment the node never had: rejected as before.
      'insufficient fee, rejecting replacement',
      'mempool min fee not met, 282 < 1410',
    ];
    const answers = reasons.map((reason) => new ElectrumError(reason, 2));
    const { store, broadcaster } = setup(async () => {
      throw answers.shift();
    });
    const sent = { status: 'broadcast', attempts: 1 } as const;
    store.rows = [due(sent), due({ ...sent, attempts: 9 }), due(sent)];
    await broadcaster.run();
    store.rows = [due()];
    await broadcaster.run();
    const { rebroadcastMs } = DEFAULT_BROADCAST_SETTINGS;
    expect(store.outcomes).toEqual([
      { kind: 'retry', error: reasons[0], nextAttemptMs: rebroadcastMs },
      { kind: 'retry', error: reasons[1], nextAttemptMs: rebroadcastMs },
      { kind: 'rejected', error: reasons[2] },
      { kind: 'rejected', error: reasons[3] },
    ]);
  });

  it('retries an answer that is not the txid,with a backoff up to the cap', async () => {
    const { store, broadcaster } = setup(async () => 'cd'.repeat(32));
    store.rows = [due({ attempts: 0 }), due({ attempts: 5 }), due({ attempts: 1_000 })];
    await broadcaster.run();
    expect(store.outcomes).toEqual([
      { kind: 'retry', error: 'unexpected answer to the broadcast', nextAttemptMs: 5_000 },
      { kind: 'retry', error: 'unexpected answer to the broadcast', nextAttemptMs: 160_000 },
      { kind: 'retry', error: 'unexpected answer to the broadcast', nextAttemptMs: 300_000 },
    ]);
  });

  it('gives up on a queued row after 24 hours, but keeps sending a broadcast one', async () => {
    const { store, electrum, metrics, broadcaster } = setup(async () => TXID);
    const old = DEFAULT_BROADCAST_SETTINGS.giveUpAfterMs + 1;
    store.rows = [due({ ageMs: old }), due({ status: 'broadcast', ageMs: old })];
    await broadcaster.run();
    expect(store.outcomes).toEqual([
      { kind: 'failed', error: 'not accepted by the node within 24 hours' },
      { kind: 'broadcast', nextAttemptMs: DEFAULT_BROADCAST_SETTINGS.rebroadcastMs },
    ]);
    expect(electrum.request).toHaveBeenCalledTimes(1);
    expect(broadcasts(metrics, 'failed')).toBe(1);
  });

  it('names the payments whose first attempt it made or the chain made needless, also in a run that fails', async () => {
    const { store, broadcaster } = setup(async () => TXID);
    store.followed = ['in-a-block'];
    store.rows = [due(), due({ id: 'row-2', attempts: 1 }), due({ id: 'row-3', status: 'broadcast' })];
    const first: string[] = [];
    await broadcaster.run((id) => first.push(id));
    expect(first).toEqual(['in-a-block', 'row-1']);
    const offline = setup(async () => TXID, false);
    offline.store.followed = ['in-the-mempool'];
    first.length = 0;
    await expect(offline.broadcaster.run((id) => first.push(id))).rejects.toThrow('not connected');
    expect(first).toEqual(['in-the-mempool']);
  });

  it('lets the status follow the chain, then fails the run without a connection and sends nothing', async () => {
    const { store, electrum, metrics, log, broadcaster } = setup(async () => TXID, false);
    store.rows = [due()];
    store.follow = {
      confirmed: ['a', 'b'],
      seen: ['c'],
      unconfirmed: [],
      dropped: ['d'],
      replaced: ['e'],
      unreplaced: [],
      superseded: ['f'],
    };
    await expect(broadcaster.run()).rejects.toThrow('BitcoinRegtest Electrum not connected');
    expect(electrum.request).not.toHaveBeenCalled();
    expect(store.rows).toHaveLength(1);
    const changes = (change: string) =>
      metrics.get('wallet_sync_bitcoin_outgoing_changes_total', { blockchain: 'BitcoinRegtest', change });
    expect(
      ['confirmed', 'seen', 'unconfirmed', 'dropped', 'replaced', 'unreplaced', 'superseded'].map((change) =>
        changes(change),
      ),
    ).toEqual([2, 1, undefined, 1, 1, undefined, 1]);
    expect(
      log.messages('info').filter((message) => message === 'outgoing transactions followed the chain'),
    ).toHaveLength(5);
    expect(metrics.get('wallet_sync_bitcoin_outgoing', { blockchain: 'BitcoinRegtest', status: 'queued' })).toBe(2);
  });

  it('has the documented defaults', () => {
    expect(DEFAULT_BROADCAST_SETTINGS).toEqual({
      minBackoffMs: 5_000,
      maxBackoffMs: 300_000,
      rebroadcastMs: 600_000,
      giveUpAfterMs: 86_400_000,
      batch: 20,
    });
    const store = new FakeStore();
    expect(
      new BitcoinBroadcaster(
        'Bitcoin',
        store as unknown as OutgoingStore,
        () => ({}) as ElectrumApi,
        new SyncMetrics(),
        new MemoryLogger(),
        () => undefined,
      ).blockchain,
    ).toBe('Bitcoin');
  });
});
