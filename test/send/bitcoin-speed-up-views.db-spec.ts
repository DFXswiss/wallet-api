import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import { DataSource } from 'typeorm';
import type { AuthenticatedRequest } from '../../src/auth/session.guard';
import { AccountLimiter } from '../../src/bitcoin/account-limiter';
import { MAX_LIVE_PREPARES } from '../../src/bitcoin/bitcoin-limits';
import { REGTEST_PARAMS } from '../../src/bitcoin/bitcoin-network';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore } from '../../src/bitcoin/bitcoin-send.store';
import { txidFromSerialization } from '../../src/bitcoin/psbt-builder';
import { parseRawTransaction } from '../../src/bitcoin/raw-transaction';
import { BitcoinController } from '../../src/bitcoin/bitcoin.controller';
import { ChainService } from '../../src/bitcoin/chain/chain.service';
import { ChainStore } from '../../src/bitcoin/chain/chain.store';
import { BitcoinReceiptService } from '../../src/bitcoin/receipt/bitcoin-receipt.service';
import { BitcoinReceiptStore } from '../../src/bitcoin/receipt/bitcoin-receipt.store';
import { buildChainReceipt } from '../../src/bitcoin/receipt/chain-receipt';
import { BusinessReceiptService } from '../../src/business-receipts/business-receipt.service';
import { BusinessReceiptStore } from '../../src/business-receipts/business-receipt.store';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { DfxHistoryService } from '../../src/dfx-history/dfx-history.service';
import { DfxHistoryStore } from '../../src/dfx-history/dfx-history.store';
import { BitcoinStore, TransactionRow } from '../../src/sync/bitcoin/bitcoin-store';
import { OutgoingStore, SUPERSEDED_ERROR } from '../../src/sync/bitcoin/outgoing-store';
import { SyncDatabase } from '../../src/sync/database';
import { matchJob } from '../../src/sync/dfx/dfx-module';
import { HistoryStore } from '../../src/sync/dfx/history-store';
import { bitcoinHoldings, readTips } from '../../src/sync/portfolio/bitcoin-portfolio-source';
import { walletCodeAsync } from '../bitcoin-fixtures';
import { fundingTx, testAccount } from '../sync/support/chain-fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { MemoryLogger } from '../sync/support/fakes';
import { allFamiliesOn } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { allNetworksOn } from '../wallet-networks.fixtures';

// History, balance, portfolio, chain receipts and the CoinTracking export after a speed-up (feature bitcoinSpeedUp,
// README.md "Speed up a transaction"): every state is written the way the sync service writes it (BitcoinStore,
// from what Electrum shows of each watched address; OutgoingStore follows the chain), and read through the services
// of the routes. Each payment is one history entry with the fee really paid; a child is one self-transfer whose only
// cost is its fee.

const ACCOUNT = '00000000-0000-4000-8000-0000000000a7';
const REGTEST = 'BitcoinRegtest';
const NOW = Date.parse('2026-12-15T10:00:00Z');
const wallet = testAccount(Buffer.alloc(32, 0x5a));
const R0 = wallet.address(0, 0);
const R1 = wallet.address(0, 1);
const C0 = wallet.address(1, 0);
const WATCHED: Array<[string, number, number]> = [
  [R0, 0, 0],
  [R1, 0, 1],
  [C0, 1, 0],
];
const KEYS = new Map<string, HDKey>([
  [R0, wallet.key(0, 0)],
  [R1, wallet.key(0, 1)],
  [C0, wallet.key(1, 0)],
]);
const DESTINATION = testAccount(Buffer.alloc(32, 0x6b)).address(0, 0);

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

type Output = { address: string; value: bigint };
type ModelTx = {
  txid: string;
  hex: string;
  vsize: number;
  fee: bigint | null;
  inputs: Array<{ txid: string; vout: number }>;
  outputs: Output[];
  height: number | null;
};

describe('history, balance, portfolio, receipts and export after a speed-up (database)', () => {
  let source: DataSource;
  let api: DataSource;
  let sync: SyncDatabase;
  const config = { get: (key: string) => (key === 'ENVIRONMENT' ? 'loc' : undefined) } as unknown as ConfigService;
  const log = new MemoryLogger();

  /** The transactions Electrum knows, and the ones in the mempool or a block. */
  const txs = new Map<string, ModelTx>();
  const live = new Set<string>();
  let tip = 100;

  beforeAll(async () => {
    source = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    sync = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
  });

  afterAll(async () => {
    await sync?.close();
    await api?.destroy();
    await source?.destroy();
  });

  beforeEach(async () => {
    await source.query(
      'TRUNCATE "wallet_history_entry", "wallet_history_state", "btc_outgoing_transaction", "btc_utxo", ' +
        '"btc_address_transaction", "btc_transaction", "btc_watched_address", "btc_wallet_descriptor", ' +
        '"btc_chain_tip", "btc_fee_estimate", "btc_address_request", "bitcoin_prepared_payment", "wallet_account" CASCADE',
    );
    txs.clear();
    live.clear();
    tip = 100;
    await source.query('INSERT INTO "wallet_account" ("id") VALUES ($1)', [ACCOUNT]);
    const [descriptor] = await source.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key", "scanned_at")
       VALUES ($1, $2, $3, $4, now()) RETURNING "id"`,
      [REGTEST, ACCOUNT, wallet.descriptor, 'ab'.repeat(65)],
    );
    for (const [address, chain, index] of WATCHED) {
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "descriptor_id", "chain",
           "derivation_index", "status", "scripthash")
         VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7)`,
        [REGTEST, address, ACCOUNT, descriptor.id, chain, index, `sh-${address}`],
      );
    }
  });

  // --- the chain as Electrum shows it ---------------------------------------------------------------------------

  const outputOf = (input: { txid: string; vout: number }) => txs.get(input.txid)?.outputs[input.vout];

  function add(tx: btc.Transaction, inputs: Array<{ txid: string; vout: number }>, outputs: Output[]): ModelTx {
    const inputTotal = inputs.reduce((sum, input) => sum + (outputOf(input)?.value ?? 0n), 0n);
    const outputTotal = outputs.reduce((sum, output) => sum + output.value, 0n);
    const known = inputs.every((input) => outputOf(input) !== undefined);
    const model = {
      txid: tx.id,
      hex: tx.hex,
      vsize: tx.vsize,
      fee: known ? inputTotal - outputTotal : null,
      inputs,
      outputs,
      height: null,
    };
    txs.set(model.txid, model);
    return model;
  }

  /** A transaction from an unknown sender paying `outputs` (its fee is not known). */
  function receive(outputs: Output[]): ModelTx {
    const raw = fundingTx(outputs.map((output) => [output.address, output.value]));
    const tx = btc.Transaction.fromRaw(Buffer.from(raw.hex, 'hex'), { allowUnknownInputs: true });
    return add(tx, [{ txid: 'f'.repeat(64), vout: 0 }], outputs);
  }

  /** A transaction of the wallet signalling BIP 125: spends `inputs` (outputs of the wallet), pays `outputs`. */
  function spend(inputs: Array<{ txid: string; vout: number }>, outputs: Output[]): ModelTx {
    const tx = new btc.Transaction();
    for (const input of inputs) {
      const previous = outputOf(input) as Output;
      const key = KEYS.get(previous.address) as HDKey;
      tx.addInput({
        txid: input.txid,
        index: input.vout,
        sequence: 0xfffffffd,
        witnessUtxo: { script: btc.p2wpkh(key.publicKey as Uint8Array, REGTEST_PARAMS).script, amount: previous.value },
      });
    }
    outputs.forEach((output) => tx.addOutputAddress(output.address, output.value, REGTEST_PARAMS));
    inputs.forEach((input, index) =>
      tx.signIdx(KEYS.get((outputOf(input) as Output).address)?.privateKey as Uint8Array, index),
    );
    tx.finalize();
    return add(tx, inputs, outputs);
  }

  /** Into the mempool; every live transaction that spends one of its inputs leaves it (replace-by-fee). */
  function broadcast(tx: ModelTx): void {
    const conflicts = (other: ModelTx) =>
      other.inputs.some((a) => tx.inputs.some((b) => a.txid === b.txid && a.vout === b.vout));
    for (const txid of [...live]) {
      const other = txs.get(txid) as ModelTx;
      if (other.height === null && conflicts(other)) {
        evict(txid);
      }
    }
    live.add(tx.txid);
  }

  /** Out of the mempool with every live transaction that spends its outputs. */
  function evict(txid: string): void {
    live.delete(txid);
    for (const other of [...live]) {
      if ((txs.get(other) as ModelTx).inputs.some((input) => input.txid === txid)) {
        evict(other);
      }
    }
  }

  /** A block with `mined` (each must be live or broadcast now); conflicting mempool transactions leave. */
  function mine(...mined: ModelTx[]): void {
    tip += 1;
    for (const tx of mined) {
      broadcast(tx);
      tx.height = tip;
    }
  }

  const blockTime = (height: number) => new Date(NOW - (110 - height) * 600_000);

  /**
   * One pass of the sync service over every watched address, as BitcoinStore writes it, then the broadcaster's
   * follow of the chain, and a current tip.
   */
  async function syncPass(): Promise<void> {
    const store = new BitcoinStore(sync, REGTEST);
    const liveTxs = [...live].map((txid) => txs.get(txid) as ModelTx);
    const spender = (txid: string, vout: number) =>
      liveTxs.find((tx) => tx.inputs.some((input) => input.txid === txid && input.vout === vout));
    for (const [address, chain, index] of WATCHED) {
      const touching = liveTxs.filter(
        (tx) =>
          tx.outputs.some((output) => output.address === address) ||
          tx.inputs.some((input) => outputOf(input)?.address === address),
      );
      const utxos = liveTxs.flatMap((tx) =>
        tx.outputs.flatMap((output, vout) => {
          const by = spender(tx.txid, vout);
          if (output.address !== address || (by && by.height !== null)) {
            return [];
          }
          return [{ tx, vout, value: output.value, spentBy: by }];
        }),
      );
      const total = utxos.filter((utxo) => !utxo.spentBy).reduce((sum, utxo) => sum + utxo.value, 0n);
      const confirmed = utxos.filter((utxo) => utxo.tx.height !== null).reduce((sum, utxo) => sum + utxo.value, 0n);
      const rows: TransactionRow[] = touching.map((tx) => ({
        txid: tx.txid,
        rawHex: tx.hex,
        blockHeight: tx.height,
        blockHash: tx.height === null ? null : String(tx.height).padStart(64, '0'),
        blockTime: tx.height === null ? null : blockTime(tx.height),
        fee: tx.fee,
        vsize: tx.vsize,
        unconfirmedParents:
          tx.height === null
            ? tx.inputs.some((input) => live.has(input.txid) && txs.get(input.txid)?.height === null)
            : false,
      }));
      await store.saveAddressSync({
        address,
        electrumStatus: `${tip}-${touching.map((tx) => tx.txid).join(',')}`,
        tipHeight: tip,
        confirmedBalance: confirmed,
        unconfirmedBalance: total - confirmed,
        transactions: rows,
        addressTransactions: touching.map((tx) => ({
          txid: tx.txid,
          received: tx.outputs.filter((output) => output.address === address).reduce((sum, o) => sum + o.value, 0n),
          sent: tx.inputs
            .map(outputOf)
            .filter((output): output is Output => output?.address === address)
            .reduce((sum, o) => sum + o.value, 0n),
          blockHeight: tx.height,
          blockTime: tx.height === null ? null : blockTime(tx.height),
        })),
        utxos: utxos.map((utxo) => ({
          txid: utxo.tx.txid,
          vout: utxo.vout,
          value: utxo.value,
          script: wallet.script(chain, index).toString('hex'),
          blockHeight: utxo.tx.height,
          spentByTxid: utxo.spentBy?.txid ?? null,
        })),
      });
    }
    await source.query(
      `INSERT INTO "btc_chain_tip" ("blockchain", "height", "hash", "node_height", "synced_at")
       VALUES ($1, $2, $3, $2, now())
       ON CONFLICT ("blockchain") DO UPDATE SET "height" = $2, "hash" = $3, "node_height" = $2, "synced_at" = now()`,
      [REGTEST, tip, String(tip).padStart(64, '0')],
    );
    await new OutgoingStore(sync, REGTEST).followChain(600_000);
  }

  /** The outbox row wallet-api queues for `tx` (as POST submit writes it), queued now. */
  let queuedAt = 0;
  async function queue(tx: ModelTx, amount: bigint, destination: string, extra: Record<string, string> = {}) {
    const inputs = tx.inputs.map((input) => ({
      ...input,
      value: Number(outputOf(input)?.value),
      address: outputOf(input)?.address,
    }));
    const names = Object.keys(extra);
    queuedAt += 1;
    await source.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
         "fee", "destination", "created_at"${names.map((name) => `, "${name}"`).join('')})
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() - make_interval(secs => 1000 - $9::int)
         ${names.map((_, index) => `, $${index + 10}`).join('')})`,
      [
        REGTEST,
        tx.txid,
        ACCOUNT,
        tx.hex,
        JSON.stringify(inputs),
        amount,
        tx.fee,
        destination,
        queuedAt,
        ...Object.values(extra),
      ],
    );
  }

  // --- the readers of the routes ----------------------------------------------------------------------------------

  const accountAnswer = async (speedUp = true) => {
    const send = new BitcoinSendService(config, new BitcoinSendStore(api), featuresWith({ bitcoinSpeedUp: speedUp }));
    const controller = new BitcoinController(
      new ChainService(config, new ChainStore(api), allFamiliesOn(), featuresWith({})),
      send,
      { take: () => undefined } as unknown as AccountLimiter,
    );
    return controller.account({ walletAccountId: ACCOUNT } as AuthenticatedRequest, REGTEST, {});
  };

  /** What each route answers now: account history and balance, merged history, export, portfolio holding. */
  async function views() {
    const account = await accountAnswer();
    await source.query(`UPDATE "wallet_history_state" SET "due" = true WHERE "wallet_account_id" = $1`, [ACCOUNT]);
    await matchJob(new HistoryStore(sync), log, () => undefined).run();
    const merged = (
      await new DfxHistoryService(new DfxHistoryStore(api), config, allNetworksOn()).page(ACCOUNT, undefined, undefined)
    ).entries;
    const business = new BusinessReceiptService(
      new BusinessReceiptStore(api),
      new BitcoinReceiptService(config, new BitcoinReceiptStore(api)),
      featuresWith({}),
      allFamiliesOn(),
      allNetworksOn(),
    );
    const csv = (await business.cointracking(ACCOUNT, 'all', NOW)).csv.split('\r\n').slice(1).filter(Boolean);
    const [holding] = await bitcoinHoldings(sync, ACCOUNT, await readTips(sync, Date.now()), new Set([REGTEST]));
    return {
      history: account.history.map((entry) => [
        entry.txid,
        entry.netAmount,
        entry.fee,
        entry.direction,
        entry.confirmed,
      ]),
      balance: account.balance.total,
      // Sorted by id: the order of the page (pending first, then by time) is not what is counted here.
      merged: merged.map((entry) => [entry.id, entry.kind, entry.state]).sort(),
      csv,
      // The ledger in amount order (its rows come from a GROUP BY); it must add up to the balance.
      portfolio:
        holding.data === null
          ? null
          : {
              balance: holding.data.balance,
              ledger: holding.data.ledger.map((e) => e.amount).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
              ledgerTotal: holding.data.ledger.reduce((sum, e) => sum + e.amount, 0n),
            },
      account,
    };
  }

  /** The chain receipt of `txid`: null for 404, 'dropped' for 409, else its status, type, fee and txid. */
  async function receipt(txid: string) {
    const rows = await new BitcoinReceiptStore(api).read(REGTEST, ACCOUNT, txid, null, null);
    if (!rows) {
      expect(
        await walletCodeAsync(() =>
          new BitcoinReceiptService(config, new BitcoinReceiptStore(api)).receipt(ACCOUNT, REGTEST, {
            txid,
            currency: 'chf',
            language: 'en',
          }),
        ),
      ).toEqual({ status: 404, code: 'TransactionNotFound' });
      return null;
    }
    if (rows.transaction.status === 'dropped') {
      return 'dropped';
    }
    const document = buildChainReceipt({
      blockchain: REGTEST,
      params: REGTEST_PARAMS,
      testNetwork: true,
      walletAccountId: ACCOUNT,
      importId: null,
      txid,
      transaction: rows.transaction,
      addresses: rows.addresses,
      tipHeight: rows.tipHeight,
      currency: 'chf',
      price: null,
      issuedAt: new Date(NOW),
    });
    const type = document.overview.find((field) => field.label === 'field.type')?.value as { key: string };
    const fee = document.lines.find((line) => line.label === 'line.networkFee')?.amount.units;
    const id = document.references[0].fields.find((field) => field.label === 'field.transactionId')?.value as {
      text: string;
    };
    return { status: document.status, type: type.key, fee: fee === undefined ? null : Number(fee), txid: id.text };
  }

  const entryId = (tx: ModelTx) => `c-${REGTEST}-${tx.txid}`;

  // --- the states ---------------------------------------------------------------------------------------------------

  /** 100,000 sat to R0 in block 100, and a payment of 40,000 sat to DESTINATION with change to C0 at 2 sat/vB. */
  async function paymentSent() {
    const funding = receive([{ address: R0, value: 100_000n }]);
    tip = 99;
    mine(funding);
    const payment = spend(
      [{ txid: funding.txid, vout: 0 }],
      [
        { address: DESTINATION, value: 40_000n },
        { address: C0, value: 59_718n },
      ],
    );
    await queue(payment, 40_000n, DESTINATION);
    broadcast(payment);
    await syncPass();
    return { funding, payment };
  }

  /** A speed-up of the payment's input: the same 40,000 sat to DESTINATION, the change smaller by the extra fee. */
  function speedUpOf(funding: ModelTx, change: bigint) {
    return spend(
      [{ txid: funding.txid, vout: 0 }],
      [
        { address: DESTINATION, value: 40_000n },
        { address: C0, value: change },
      ],
    );
  }

  // README.md "Sales": a payment the wallet named as a DFX sale is a sale in every view from the first second.
  it('shows a payment of a sale as a sale in the account answer and the merged history, unconfirmed and confirmed', async () => {
    const sale = { currency: 'EUR', amount: '10.53', payoutAccount: 'CH…2957' };
    const funding = receive([{ address: R0, value: 100_000n }]);
    tip = 99;
    mine(funding);
    const payment = spend(
      [{ txid: funding.txid, vout: 0 }],
      [
        { address: DESTINATION, value: 40_000n },
        { address: C0, value: 59_718n },
      ],
    );
    await queue(payment, 40_000n, DESTINATION, { sale: JSON.stringify(sale) });
    broadcast(payment);
    await syncPass();
    let now = await views();
    expect(now.account.history.find((entry) => entry.txid === payment.txid)).toMatchObject({ sale });
    expect(now.account.history.find((entry) => entry.txid === funding.txid)).not.toHaveProperty('sale');
    expect(now.account.outgoing.find((row) => row.txid === payment.txid)).toMatchObject({ sale });
    expect(now.merged).toEqual(
      [
        [entryId(payment), 'sell', 'pending'],
        [entryId(funding), 'receive', 'completed'],
      ].sort(),
    );
    // A sale DFX has not processed is not exported yet; the receive is.
    expect(now.csv).toHaveLength(1);

    mine(payment);
    await syncPass();
    now = await views();
    expect(now.merged).toEqual(
      [
        [entryId(payment), 'sell', 'processing'],
        [entryId(funding), 'receive', 'completed'],
      ].sort(),
    );
    expect(now.account.history.find((entry) => entry.txid === payment.txid)).toMatchObject({ sale });
  });

  it('counts a payment sped up once as one entry, unconfirmed and after the speed-up confirmed', async () => {
    const { funding, payment } = await paymentSent();
    let now = await views();
    expect(now.history).toEqual([
      [payment.txid, -40_282, 282, 'outgoing', false],
      [funding.txid, 100_000, 0, 'incoming', true],
    ]);
    expect(now.balance).toBe(59_718);

    const faster = speedUpOf(funding, 58_590n);
    await queue(faster, 40_000n, DESTINATION, { replaces_txid: payment.txid, replacement_kind: 'speedUp' });
    broadcast(faster);
    await syncPass();
    now = await views();
    // Both versions unconfirmed: only the live one is in the history, with its fee.
    expect(now.history).toEqual([
      [faster.txid, -41_410, 1_410, 'outgoing', false],
      [funding.txid, 100_000, 0, 'incoming', true],
    ]);
    expect(now.balance).toBe(58_590);
    expect(now.merged).toEqual(
      [
        [entryId(faster), 'send', 'pending'],
        [entryId(funding), 'receive', 'completed'],
      ].sort(),
    );
    expect(now.portfolio).toEqual({ balance: 58_590n, ledger: [100_000n], ledgerTotal: 100_000n });
    expect(await receipt(payment.txid)).toBeNull();
    expect(await receipt(faster.txid)).toEqual({
      status: 'status.pending',
      type: 'type.outgoing',
      fee: 1_410,
      txid: faster.txid,
    });
    // Pending entries are not exported; the receive is.
    expect(now.csv).toHaveLength(1);
    expect(now.csv[0]).toMatch(/^Deposit,0\.001,/);

    mine(faster);
    await syncPass();
    now = await views();
    expect(now.history).toEqual([
      [faster.txid, -41_410, 1_410, 'outgoing', true],
      [funding.txid, 100_000, 0, 'incoming', true],
    ]);
    expect(now.balance).toBe(58_590);
    expect(now.merged).toEqual(
      [
        [entryId(faster), 'send', 'completed'],
        [entryId(funding), 'receive', 'completed'],
      ].sort(),
    );
    expect(now.portfolio).toEqual({ balance: 58_590n, ledger: [-41_410n, 100_000n], ledgerTotal: 58_590n });
    expect(await receipt(faster.txid)).toEqual({
      status: 'status.confirmed',
      type: 'type.outgoing',
      fee: 1_410,
      txid: faster.txid,
    });
    expect(await receipt(payment.txid)).toBeNull();
    // One withdrawal of 40,000 sat with the fee really paid, under the confirmed txid.
    expect(now.csv).toHaveLength(2);
    expect(now.csv.filter((row) => row.startsWith('Withdrawal'))).toEqual([
      expect.stringMatching(new RegExp(`^Withdrawal,,,0\\.0004141,BTC,0\\.0000141,BTC,.*${faster.txid}`)),
    ]);
    // The receipt of the history entry is the speed-up's; the replaced version has no entry.
    const business = new BusinessReceiptService(
      new BusinessReceiptStore(api),
      new BitcoinReceiptService(config, new BitcoinReceiptStore(api)),
      featuresWith({}),
      allFamiliesOn(),
      allNetworksOn(),
    );
    const file = await business.receipt(ACCOUNT, entryId(faster), { currency: 'chf', language: 'en' }, NOW);
    expect(Buffer.from(file.pdf.slice(0, 5)).toString()).toBe('%PDF-');
    expect(
      (
        await walletCodeAsync(() =>
          business.receipt(ACCOUNT, entryId(payment), { currency: 'chf', language: 'en' }, NOW),
        )
      ).status,
    ).toBe(404);
    // The outbox: the payment replaced by its speed-up, which the account names.
    const outgoing = now.account.outgoing.find((row) => row.txid === payment.txid);
    expect(outgoing).toMatchObject({ status: 'replaced', currentTxid: faster.txid, speedUp: { possible: false } });
  });

  it('counts a payment sped up twice as one entry, unconfirmed and after the newest confirmed', async () => {
    const { funding, payment } = await paymentSent();
    const first = speedUpOf(funding, 58_590n);
    await queue(first, 40_000n, DESTINATION, { replaces_txid: payment.txid, replacement_kind: 'speedUp' });
    broadcast(first);
    await syncPass();
    const second = speedUpOf(funding, 57_180n);
    await queue(second, 40_000n, DESTINATION, { replaces_txid: payment.txid, replacement_kind: 'speedUp' });
    broadcast(second);
    await syncPass();
    let now = await views();
    expect(now.history).toEqual([
      [second.txid, -42_820, 2_820, 'outgoing', false],
      [funding.txid, 100_000, 0, 'incoming', true],
    ]);
    expect(now.balance).toBe(57_180);
    expect(now.merged).toEqual(
      [
        [entryId(second), 'send', 'pending'],
        [entryId(funding), 'receive', 'completed'],
      ].sort(),
    );
    for (const old of [payment, first]) {
      expect(await receipt(old.txid)).toBeNull();
    }

    mine(second);
    await syncPass();
    now = await views();
    expect(now.history).toEqual([
      [second.txid, -42_820, 2_820, 'outgoing', true],
      [funding.txid, 100_000, 0, 'incoming', true],
    ]);
    expect(now.balance).toBe(57_180);
    expect(now.merged.map((entry) => entry[0])).toEqual([entryId(second), entryId(funding)].sort());
    expect(now.portfolio).toEqual({ balance: 57_180n, ledger: [-42_820n, 100_000n], ledgerTotal: 57_180n });
    expect(await receipt(second.txid)).toMatchObject({ status: 'status.confirmed', fee: 2_820 });
    expect(now.csv.filter((row) => row.startsWith('Withdrawal'))).toEqual([
      expect.stringMatching(new RegExp(`^Withdrawal,,,0\\.0004282,BTC,0\\.0000282,BTC,.*${second.txid}`)),
    ]);
    const statuses = await source.query(
      `SELECT "txid", "status" FROM "btc_outgoing_transaction" ORDER BY "created_at"`,
    );
    expect(statuses).toEqual([
      { txid: payment.txid, status: 'replaced' },
      { txid: first.txid, status: 'replaced' },
      { txid: second.txid, status: 'confirmed' },
    ]);
  });

  it('counts the original once when it reached a block although a speed-up was queued', async () => {
    const { funding, payment } = await paymentSent();
    const faster = speedUpOf(funding, 58_590n);
    await queue(faster, 40_000n, DESTINATION, { replaces_txid: payment.txid, replacement_kind: 'speedUp' });
    // A miner takes the payment before the broadcaster sends the speed-up: the sync service ends the speed-up at once,
    // without sending it to the node.
    mine(payment);
    await syncPass();
    expect(
      await source.query(
        `SELECT "status", "last_error", "attempts" FROM "btc_outgoing_transaction" WHERE "txid" = $1`,
        [faster.txid],
      ),
    ).toEqual([{ status: 'rejected', last_error: SUPERSEDED_ERROR, attempts: 0 }]);
    const now = await views();
    expect(now.history).toEqual([
      [payment.txid, -40_282, 282, 'outgoing', true],
      [funding.txid, 100_000, 0, 'incoming', true],
    ]);
    expect(now.balance).toBe(59_718);
    expect(now.merged).toEqual(
      [
        [entryId(payment), 'send', 'completed'],
        [entryId(funding), 'receive', 'completed'],
      ].sort(),
    );
    expect(now.portfolio).toEqual({ balance: 59_718n, ledger: [-40_282n, 100_000n], ledgerTotal: 59_718n });
    expect(await receipt(payment.txid)).toMatchObject({ status: 'status.confirmed', fee: 282, txid: payment.txid });
    expect(await receipt(faster.txid)).toBeNull();
    expect(now.csv.filter((row) => row.startsWith('Withdrawal'))).toEqual([
      expect.stringMatching(new RegExp(`^Withdrawal,,,0\\.00040282,BTC,0\\.00000282,BTC,.*${payment.txid}`)),
    ]);
    expect(now.account.outgoing.find((row) => row.txid === payment.txid)).toMatchObject({
      status: 'confirmed',
      speedUp: { possible: false, reason: 'PaymentAlreadyConfirmed' },
    });
    expect(now.account.outgoing.find((row) => row.txid === faster.txid)).toMatchObject({
      status: 'rejected',
      replacementKind: 'speedUp',
    });
  });

  // A miner takes the older of two speed-ups while the newer one is out.
  it('counts the older speed-up once when a miner takes it while a newer one is out, and says so everywhere', async () => {
    const { funding, payment } = await paymentSent();
    const first = speedUpOf(funding, 58_590n);
    await queue(first, 40_000n, DESTINATION, { replaces_txid: payment.txid, replacement_kind: 'speedUp' });
    broadcast(first);
    await syncPass();
    const second = speedUpOf(funding, 57_180n);
    await queue(second, 40_000n, DESTINATION, { replaces_txid: payment.txid, replacement_kind: 'speedUp' });
    broadcast(second);
    await syncPass();
    await fees();
    const send = sendService();
    // A payment of 20,000 sat prepared on the change of the newer speed-up (an unconfirmed output of the wallet).
    const onChange = await send.prepare(ACCOUNT, REGTEST, {
      addresses: [C0],
      changeAddress: C0,
      destination: DESTINATION,
      amount: '20000',
      feeRateSatPerVb: 2,
      includeUnconfirmed: true,
    });
    expect(onChange.inputs.map((input) => input.txid)).toEqual([second.txid]);

    // A miner that still had the first speed-up takes it; the second can never be in a block. The state of the
    // reviewer: the first `confirmed`, the payment `replaced`, the second still `broadcast` (as a sync service before
    // this change leaves it until the node refuses it, up to the rebroadcast pause later).
    mine(first);
    await syncPass();
    await source.query(
      `UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast', "last_error" = NULL WHERE "txid" = $1`,
      [second.txid],
    );
    const expectations = async () => {
      const now = await views();
      expect(now.history).toEqual([
        [first.txid, -41_410, 1_410, 'outgoing', true],
        [funding.txid, 100_000, 0, 'incoming', true],
      ]);
      expect(now.balance).toBe(58_590);
      expect(now.merged).toEqual(
        [
          [entryId(first), 'send', 'completed'],
          [entryId(funding), 'receive', 'completed'],
        ].sort(),
      );
      expect(now.portfolio).toEqual({ balance: 58_590n, ledger: [-41_410n, 100_000n], ledgerTotal: 58_590n });
      expect(await receipt(first.txid)).toEqual({
        status: 'status.confirmed',
        type: 'type.outgoing',
        fee: 1_410,
        txid: first.txid,
      });
      for (const old of [payment, second]) {
        expect([null, 'dropped']).toContain(await receipt(old.txid));
      }
      expect(now.csv.filter((row) => row.startsWith('Withdrawal'))).toEqual([
        expect.stringMatching(new RegExp(`^Withdrawal,,,0\\.0004141,BTC,0\\.0000141,BTC,.*${first.txid}`)),
      ]);
      // The payment reached its destination as the first speed-up: its row names it, and nothing can be sped up.
      expect(now.account.outgoing.find((row) => row.txid === payment.txid)).toMatchObject({
        status: 'replaced',
        currentTxid: first.txid,
        speedUp: { possible: false, reason: 'PaymentAlreadyConfirmed' },
        cancellable: false,
        cancellation: null,
      });
      expect(
        await walletCodeAsync(() => send.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 30 })),
      ).toEqual({ status: 409, code: 'PaymentAlreadyConfirmed' });
      // The payment on the change of the second speed-up is never queued: its input is gone.
      expect(
        await walletCodeAsync(() =>
          send.submit(ACCOUNT, REGTEST, { prepareId: onChange.prepareId, transactionHex: signedHex(onChange) }),
        ),
      ).toEqual({ status: 410, code: 'PrepareExpired' });
    };
    await expectations();

    // The broadcaster follows the chain: the second speed-up ends rejected at once, and every answer stays the same.
    await syncPass();
    await expectations();
    const statuses = await source.query(
      `SELECT "txid", "status", "last_error" FROM "btc_outgoing_transaction" ORDER BY "created_at"`,
    );
    expect(statuses).toEqual([
      { txid: payment.txid, status: 'replaced', last_error: null },
      { txid: first.txid, status: 'confirmed', last_error: null },
      { txid: second.txid, status: 'rejected', last_error: SUPERSEDED_ERROR },
    ]);
  });

  it('counts a speed-up followed by a cancellation as one self-transfer that cost its fee', async () => {
    const { funding, payment } = await paymentSent();
    const faster = speedUpOf(funding, 58_590n);
    await queue(faster, 40_000n, DESTINATION, { replaces_txid: payment.txid, replacement_kind: 'speedUp' });
    broadcast(faster);
    await syncPass();
    // The cancellation spends the same input back to the change address.
    const cancel = spend([{ txid: funding.txid, vout: 0 }], [{ address: C0, value: 97_000n }]);
    await queue(cancel, 97_000n, C0, { replaces_txid: payment.txid, replacement_kind: 'cancel' });
    broadcast(cancel);
    await syncPass();
    let now = await views();
    expect(now.history).toEqual([
      [cancel.txid, -3_000, 3_000, 'self', false],
      [funding.txid, 100_000, 0, 'incoming', true],
    ]);
    expect(now.balance).toBe(97_000);
    expect(now.merged).toEqual(
      [
        [entryId(cancel), 'self', 'pending'],
        [entryId(funding), 'receive', 'completed'],
      ].sort(),
    );

    mine(cancel);
    await syncPass();
    now = await views();
    expect(now.history).toEqual([
      [cancel.txid, -3_000, 3_000, 'self', true],
      [funding.txid, 100_000, 0, 'incoming', true],
    ]);
    expect(now.balance).toBe(97_000);
    expect(now.merged).toEqual(
      [
        [entryId(cancel), 'self', 'completed'],
        [entryId(funding), 'receive', 'completed'],
      ].sort(),
    );
    expect(now.portfolio).toEqual({ balance: 97_000n, ledger: [-3_000n, 100_000n], ledgerTotal: 97_000n });
    expect(await receipt(cancel.txid)).toEqual({
      status: 'status.confirmed',
      type: 'type.self',
      fee: 3_000,
      txid: cancel.txid,
    });
    for (const old of [payment, faster]) {
      expect(await receipt(old.txid)).toBeNull();
    }
    expect(now.csv).toEqual([
      expect.stringMatching(new RegExp(`^Other Fee,,,0\\.00003,BTC,.*${cancel.txid}`)),
      expect.stringMatching(/^Deposit,0\.001,/),
    ]);
    const statuses = await source.query(
      `SELECT "txid", "status" FROM "btc_outgoing_transaction" ORDER BY "created_at"`,
    );
    expect(statuses).toEqual([
      { txid: payment.txid, status: 'replaced' },
      { txid: faster.txid, status: 'replaced' },
      { txid: cancel.txid, status: 'confirmed' },
    ]);
    expect(now.account.outgoing.find((row) => row.txid === payment.txid)).toMatchObject({
      cancellation: { txid: cancel.txid, state: 'cancelled' },
    });
  });

  it('counts an incoming transaction once and its child as one self-transfer whose only cost is its fee', async () => {
    const incoming = receive([{ address: R1, value: 50_000n }]);
    broadcast(incoming);
    await syncPass();
    const child = spend([{ txid: incoming.txid, vout: 0 }], [{ address: R1, value: 47_000n }]);
    await queue(child, 47_000n, R1, { parent_txid: incoming.txid });
    broadcast(child);
    await syncPass();
    let now = await views();
    expect(now.history).toEqual(
      expect.arrayContaining([
        [incoming.txid, 50_000, 0, 'incoming', false],
        [child.txid, -3_000, 3_000, 'self', false],
      ]),
    );
    expect(now.history).toHaveLength(2);
    expect(now.balance).toBe(47_000);
    expect(now.merged.map((entry) => entry.slice(1)).sort()).toEqual([
      ['receive', 'pending'],
      ['self', 'pending'],
    ]);
    expect(await receipt(child.txid)).toEqual({
      status: 'status.pending',
      type: 'type.self',
      fee: 3_000,
      txid: child.txid,
    });
    expect(now.csv).toEqual([]);
    expect(now.account.outgoing).toEqual([expect.objectContaining({ txid: child.txid, parentTxid: incoming.txid })]);
    // The history row of the parent: its output is spent by the child now.
    expect(now.account.history.find((row) => row.txid === incoming.txid)).toMatchObject({
      speedUp: { possible: false, reason: 'OutputAlreadySpent' },
    });

    mine(incoming, child);
    await syncPass();
    now = await views();
    expect(now.history).toEqual(
      expect.arrayContaining([
        [incoming.txid, 50_000, 0, 'incoming', true],
        [child.txid, -3_000, 3_000, 'self', true],
      ]),
    );
    expect(now.history).toHaveLength(2);
    expect(now.balance).toBe(47_000);
    expect(now.merged.map((entry) => [entry[0], entry[1], entry[2]]).sort()).toEqual(
      [
        [entryId(child), 'self', 'completed'],
        [entryId(incoming), 'receive', 'completed'],
      ].sort(),
    );
    expect(now.portfolio?.balance).toBe(47_000n);
    expect(now.portfolio).toEqual({ balance: 47_000n, ledger: [-3_000n, 50_000n], ledgerTotal: 47_000n });
    expect(await receipt(child.txid)).toEqual({
      status: 'status.confirmed',
      type: 'type.self',
      fee: 3_000,
      txid: child.txid,
    });
    expect(await receipt(incoming.txid)).toMatchObject({
      status: 'status.confirmed',
      type: 'type.incoming',
      fee: null,
    });
    expect(now.csv).toHaveLength(2);
    expect(now.csv.filter((row) => row.startsWith('Deposit'))).toEqual([
      expect.stringMatching(/^Deposit,0\.0005,BTC,/),
    ]);
    expect(now.csv.filter((row) => row.startsWith('Other Fee'))).toEqual([
      expect.stringMatching(new RegExp(`^Other Fee,,,0\\.00003,BTC,.*${child.txid}`)),
    ]);
  });

  it('lets a child pay for a transfer between own addresses that was not sent through this service', async () => {
    const funding = receive([{ address: R0, value: 100_000n }]);
    tip = 99;
    mine(funding);
    // Signed elsewhere with the wallet's key (another app of the same seed), at about 0.9 sat/vB: no outbox row.
    const transfer = spend([{ txid: funding.txid, vout: 0 }], [{ address: R1, value: 99_900n }]);
    broadcast(transfer);
    await syncPass();
    await source.query(`INSERT INTO "btc_fee_estimate" VALUES ($1, '{"1": 3, "6": 2, "144": 1}', now())`, [REGTEST]);
    const now = await views();
    expect(now.history).toEqual([
      [transfer.txid, -100, 100, 'self', false],
      [funding.txid, 100_000, 0, 'incoming', true],
    ]);
    // The history row says the incoming route can speed it up: its output is an unspent unconfirmed one of the wallet.
    expect(now.account.history[0]).toMatchObject({ speedUp: { possible: true }, replacementKind: null });
    const send = new BitcoinSendService(config, new BitcoinSendStore(api), featuresWith({}));
    expect(
      await walletCodeAsync(() => send.prepareSpeedUp(ACCOUNT, REGTEST, transfer.txid, { feeRateSatPerVb: 10 })),
    ).toEqual({ status: 404, code: 'PaymentNotFound' });
    const child = await send.prepareChildPaysForParent(ACCOUNT, REGTEST, transfer.txid, {
      addresses: [R1],
      feeRateSatPerVb: 10,
    });
    expect(child).toMatchObject({
      kind: 'childPaysForParent',
      parentTxid: transfer.txid,
      destination: R1,
      currentFee: 100,
      inputs: [{ txid: transfer.txid, vout: 0, value: 99_900, address: R1 }],
    });
    expect(child.packageFee.fee).toBe(10 * transfer.vsize - 100);
  });

  // --- preparing again at another rate, and transactions of another account --------------------------------------

  /** What the device does: signs every input of a prepared payment with the key of its address. */
  function signedHex(prepared: { psbt: string; inputs: Array<{ address: string }> }): string {
    const tx = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(prepared.psbt, 'base64')));
    prepared.inputs.forEach((input, index) => tx.signIdx(KEYS.get(input.address)?.privateKey as Uint8Array, index));
    tx.finalize();
    return tx.hex;
  }

  /** `count` further live prepared payments of the account (as the owner) that spend nothing. */
  async function livePrepares(count: number): Promise<void> {
    for (let index = 0; index < count; index++) {
      await source.query(
        `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
           "amount", "fee", "fee_rate", "expires_at")
         VALUES ($1, $2, $3, 'p', '[]', '[]', 1, 1, 1, now() + interval '10 minutes')`,
        [ACCOUNT, REGTEST, index.toString(16).padStart(64, 'e')],
      );
    }
  }

  /** How many unsubmitted prepared payments of the account are live. */
  const countLive = async (): Promise<number> =>
    (
      await source.query(
        `SELECT count(*)::int AS "count" FROM "bitcoin_prepared_payment"
         WHERE "wallet_account_id" = $1 AND "submitted_at" IS NULL AND "expires_at" > now()`,
        [ACCOUNT],
      )
    )[0].count;

  const fees = () =>
    source.query(`INSERT INTO "btc_fee_estimate" VALUES ($1, '{"1": 3, "6": 2, "144": 1}', now())`, [REGTEST]);
  /**
   * The service of the routes; no broadcaster runs here. It has no confirmation check, so
   * transactionPasskeyConfirmation is off (on, it would refuse every signed submit; tested in transaction-confirmation).
   */
  const sendService = () =>
    new BitcoinSendService(config, new BitcoinSendStore(api), featuresWith({ transactionPasskeyConfirmation: false }));

  it('prepares a speed-up again at another rate with the coin the one it supersedes added, at the cap', async () => {
    const funding = receive([{ address: R0, value: 100_000n }]);
    const coin = receive([{ address: R1, value: 50_000n }]);
    tip = 99;
    mine(funding, coin);
    // Everything to DESTINATION: without change, a speed-up needs the further coin.
    const payment = spend([{ txid: funding.txid, vout: 0 }], [{ address: DESTINATION, value: 99_718n }]);
    await queue(payment, 99_718n, DESTINATION);
    broadcast(payment);
    await syncPass();
    await fees();
    const send = sendService();
    const speedUp = (feeRateSatPerVb: number) =>
      send.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb, addresses: [R1] });
    const first = await speedUp(10);
    // The new change of a payment that sent everything goes to the address of its first input.
    expect(first).toMatchObject({ addedInputs: 1, changeAddress: R0, amount: 99_718, destination: DESTINATION });
    expect(first.inputs.map((input) => [input.txid, input.vout])).toEqual([
      [funding.txid, 0],
      [coin.txid, 0],
    ]);
    // With the first speed-up the account is at its cap of live prepares.
    await livePrepares(MAX_LIVE_PREPARES - 1);
    const second = await speedUp(14);
    expect(second.inputs).toEqual(first.inputs);
    expect(second.fee).toBeGreaterThan(first.fee);
    expect(await countLive()).toBe(MAX_LIVE_PREPARES);
    expect(
      await walletCodeAsync(() =>
        send.submit(ACCOUNT, REGTEST, { prepareId: first.prepareId, transactionHex: signedHex(first) }),
      ),
    ).toEqual({ status: 410, code: 'PrepareExpired' });
    await expect(
      send.submit(ACCOUNT, REGTEST, { prepareId: second.prepareId, transactionHex: signedHex(second) }),
    ).resolves.toMatchObject({ body: { txid: second.txid } });
  });

  it('prepares a child again at another rate, at the cap, and its parent shows it can be sped up', async () => {
    const incoming = receive([{ address: R1, value: 50_000n }]);
    broadcast(incoming);
    await syncPass();
    await fees();
    const send = sendService();
    const child = (feeRateSatPerVb: number) =>
      send.prepareChildPaysForParent(ACCOUNT, REGTEST, incoming.txid, { addresses: [R1], feeRateSatPerVb });
    // Before the sync service stored the parent's fee, neither the route nor the history row can price the package.
    expect(await walletCodeAsync(() => child(10))).toEqual({ status: 422, code: 'AncestryUnknown' });
    expect((await accountAnswer()).history.find((row) => row.txid === incoming.txid)).toMatchObject({
      speedUp: { possible: false, reason: 'AncestryUnknown' },
    });
    // The sync service stores the parent's fee.
    incoming.fee = 200n;
    await syncPass();
    const first = await child(10);
    // The account's own child does not take the parent's output from the history: the route would supersede it.
    expect((await accountAnswer()).history.find((row) => row.txid === incoming.txid)).toMatchObject({
      speedUp: { possible: true },
    });
    await livePrepares(MAX_LIVE_PREPARES - 1);
    const second = await child(14);
    expect(second.inputs).toEqual(first.inputs);
    expect(second.fee).toBeGreaterThan(first.fee);
    expect(await countLive()).toBe(MAX_LIVE_PREPARES);
    expect(
      await walletCodeAsync(() =>
        send.submit(ACCOUNT, REGTEST, { prepareId: first.prepareId, transactionHex: signedHex(first) }),
      ),
    ).toEqual({ status: 410, code: 'PrepareExpired' });
    await expect(
      send.submit(ACCOUNT, REGTEST, { prepareId: second.prepareId, transactionHex: signedHex(second) }),
    ).resolves.toMatchObject({ body: { txid: second.txid } });
  });

  it('cancels the live version of a sped-up payment and refuses the payment’s own txid (cancel after a speed-up)', async () => {
    const { funding, payment } = await paymentSent();
    const faster = speedUpOf(funding, 58_590n);
    await queue(faster, 40_000n, DESTINATION, { replaces_txid: payment.txid, replacement_kind: 'speedUp' });
    broadcast(faster);
    await syncPass();
    await fees();
    const send = sendService();
    const refusal = await send.prepareCancel(ACCOUNT, REGTEST, payment.txid).then(
      () => null,
      (error: HttpException) => error.getResponse(),
    );
    expect(refusal).toMatchObject({ code: 'PaymentSpedUp', replacedBy: faster.txid });
    const cancel = await send.prepareCancel(ACCOUNT, REGTEST, faster.txid);
    // The device's proof: the live version hashes to `replacesTxid` (the requested txid) and paid `originalFee`.
    expect(cancel).toMatchObject({
      replacesTxid: faster.txid,
      originalTransaction: faster.hex,
      originalFee: 1_410,
      totalInput: 100_000,
    });
    const raw = Buffer.from(cancel.originalTransaction, 'hex');
    const replaced = parseRawTransaction(raw);
    expect(txidFromSerialization(replaced.withoutWitness)).toBe(cancel.replacesTxid);
    // Signed: it carries its witnesses.
    expect(replaced.withoutWitness.length).toBeLessThan(raw.length);
    // Its fee, proven from it: the input it spends (the funding's 100,000 sat) minus its outputs.
    expect(replaced.inputs.map((input) => [input.txid, input.vout])).toEqual([[funding.txid, 0]]);
    expect(100_000n - replaced.outputs.reduce((sum, output) => sum + output.value, 0n)).toBe(
      BigInt(cancel.originalFee),
    );
    expect(cancel.inputs.map((input) => [input.txid, input.vout])).toEqual([[funding.txid, 0]]);
    await expect(
      send.submit(ACCOUNT, REGTEST, { prepareId: cancel.prepareId, transactionHex: signedHex(cancel) }),
    ).resolves.toMatchObject({ body: { txid: cancel.txid } });
    // Recorded against the payment: one payment, its cancellation pending.
    const account = await accountAnswer();
    expect(account.outgoing.find((row) => row.txid === payment.txid)).toMatchObject({
      currentTxid: faster.txid,
      cancellation: { txid: cancel.txid, state: 'pending' },
    });
    expect(account.outgoing.find((row) => row.txid === cancel.txid)).toMatchObject({
      replacesTxid: payment.txid,
      replacementKind: 'cancel',
    });
  });

  it('answers a stored transaction of another account exactly as an unknown txid', async () => {
    await syncPass();
    await fees();
    const send = sendService();
    const child = (txid: string) =>
      walletCodeAsync(() =>
        send.prepareChildPaysForParent(ACCOUNT, REGTEST, txid, { addresses: [R1], feeRateSatPerVb: 10 }),
      );
    const unknown = await child('ab'.repeat(32));
    expect(unknown).toEqual({ status: 404, code: 'ParentNotFound' });
    // Stored by the sync service for another account's address: in the mempool, in a block, left the mempool.
    const foreign = [DESTINATION, DESTINATION, DESTINATION].map((address, index) =>
      receive([{ address, value: BigInt(10_000 + index) }]),
    );
    for (const [tx, status, height] of [
      [foreign[0], 'mempool', null],
      [foreign[1], 'confirmed', 100],
      [foreign[2], 'dropped', null],
    ] as const) {
      await source.query(
        `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "vsize", "status", "synced_at", "block_height")
         VALUES ($1, $2, $3, $4, $5, now(), $6)`,
        [REGTEST, tx.txid, tx.hex, tx.vsize, status, height],
      );
      expect(await child(tx.txid)).toEqual(unknown);
    }
  });

  it('answers the account exactly as before the feature while bitcoinSpeedUp is off', async () => {
    const { funding, payment } = await paymentSent();
    const faster = speedUpOf(funding, 58_590n);
    await queue(faster, 40_000n, DESTINATION, { replaces_txid: payment.txid, replacement_kind: 'speedUp' });
    broadcast(faster);
    await syncPass();
    const on = await accountAnswer(true);
    const off = await accountAnswer(false);
    // The live speed-up's own history row names its kind; the funding's names none.
    expect(on.history[0]).toMatchObject({ txid: faster.txid, speedUp: expect.any(Object), replacementKind: 'speedUp' });
    expect(on.history[1]).toMatchObject({ txid: funding.txid, replacementKind: null });
    expect(on.outgoing[0]).toHaveProperty('currentTxid');
    // Off: the same answer without any field of the feature.
    const strip = (row: object, fields: string[]) =>
      Object.fromEntries(Object.entries(row).filter(([key]) => !fields.includes(key)));
    expect(off).toEqual({
      ...on,
      history: on.history.map((row) => strip(row, ['speedUp', 'replacementKind'])),
      outgoing: on.outgoing.map((row) => strip(row, ['speedUp', 'replacementKind', 'currentTxid', 'parentTxid'])),
      unresolvedPayment: on.unresolvedPayment,
    });
    for (const row of off.history) {
      expect(row).not.toHaveProperty('speedUp');
    }
  });
});
