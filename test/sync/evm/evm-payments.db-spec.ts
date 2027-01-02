import { HttpException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { DataSource, QueryRunner } from 'typeorm';
import { PROFILES } from '../../../simulators/evm/profiles';
import { decodeTransaction } from '../../../simulators/evm/transaction';
import { WALLET_ERROR_REASONS } from '../../../src/common/wallet-error-catalog';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import type { EvmPayment } from '../../../src/evm/evm-api.types';
import { l1FeeCeiling } from '../../../src/evm/evm-fees';
import type { Hex } from '../../../src/evm/evm-hex';
import { EVM_NETWORKS, EvmNetworkId } from '../../../src/evm/evm-networks';
import { fundsText } from '../../../src/evm/evm-open-versions';
import {
  ESTIMATE_SECONDS,
  EVM_OUTGOING_CHANNEL,
  EVM_PREPARE_CHANNEL,
  EvmBalanceUnread,
  availableOf,
} from '../../../src/evm/evm-payment';
import { EvmPaymentStore, EvmPaymentTransaction } from '../../../src/evm/evm-payment.store';
import { LIVE_EVENTS_CHANNEL } from '../../../src/live-events/live-events.channel';
import {
  EVM_PAYMENT_FUNCTION,
  EVM_PAYMENT_TABLES,
  EvmPayments1799580060000,
} from '../../../src/migrations/1799580060000-EvmPayments';
import { EvmSend1799580120000 } from '../../../src/migrations/1799580120000-EvmSend';
import {
  EVM_ROLL_BACK_TABLE,
  EvmPaymentRollBack1799580180000,
} from '../../../src/migrations/1799580180000-EvmPaymentRollBack';
import type { SyncDatabase } from '../../../src/sync/database';
import { LOOK_AGAIN_MS, MIN_BACKOFF_MS, SENDS_AT_ONCE } from '../../../src/sync/evm/evm-broadcast.job';
import { ESTIMATE_AGAIN_MS } from '../../../src/sync/evm/evm-estimates.job';
import { EvmHeadJob } from '../../../src/sync/evm/evm-head.job';
import { EvmPaymentSyncStore } from '../../../src/sync/evm/evm-payment-store';
import { rollBackAccounts } from '../../../src/sync/evm/evm-ledger-store';
import { PAYMENT_BLOCK_COLUMNS, markRollBack } from '../../../src/sync/evm/evm-payment-versions';
import {
  EvmBroadcastAnswer,
  EvmBudgetUsedUp,
  EvmProvider,
  EvmProviderUnavailable,
  EvmReceipt,
  EvmTransactionState,
} from '../../../src/sync/evm/evm-provider';
import { EvmStore } from '../../../src/sync/evm/evm-store';
import { TestKey, recipientOf, startSimulator } from '../../evm/support/evm.fixtures';
import { pollUntil } from '../../support/poll';
import { freshSchema, syncDatabase, testDatabaseUrl } from '../support/database';
import { insertAccount, nativeAsset } from './support/accounts.fixtures';
import { codeOf, patiently, paymentNetwork, paymentsOf, signPayment } from './support/payments.fixtures';

const COIN = 10n ** 18n;
const TABLES = `"evm_account_address", "evm_address", "evm_balance", "evm_transaction", "evm_transfer", "evm_chain_head",
  "evm_block", "evm_fee", "evm_prepared_payment", "evm_outgoing_transaction", "${EVM_ROLL_BACK_TABLE}"`;
const TO = recipientOf('aaaaaa');
const POSSIBLE = { possible: true };
const no = (reason: string) => ({ possible: false, reason });

describe('the payments of an EVM network', () => {
  let source: DataSource;
  let db: SyncDatabase;
  let started: Awaited<ReturnType<typeof startSimulator>>;
  let seed = 40;

  beforeAll(async () => {
    source = await freshSchema();
    db = syncDatabase();
  });

  beforeEach(async () => {
    await source.query(`TRUNCATE ${TABLES}`);
    started = await startSimulator();
  });

  afterEach(() => started.simulator.close());

  afterAll(async () => {
    await db?.close();
    await source?.destroy();
  });

  /** An account whose address holds the start balance of the simulator and is read. */
  async function wallet(id: EvmNetworkId = 'Base') {
    const key = new TestKey((seed += 1));
    const account = await insertAccount(source, key.address);
    const net = paymentNetwork(id, started, db);
    net.chain.mine(2);
    await net.round();
    net.chain.mine(1);
    await net.round();
    const payments = paymentsOf(source);
    const native = nativeAsset(id);
    const read = (prepareId: string) => payments.payment(account, id, prepareId);
    return {
      ...net,
      key,
      account,
      payments,
      native,
      read,
      ask: (rest: object = {}) =>
        payments.prepareTransfer(account, id, {
          assetId: native,
          recipient: TO,
          amount: '1000',
          fee: 'normal',
          ...rest,
        }),
      async prepared(rest: object = {}): Promise<EvmPayment> {
        const { prepareId } = await this.ask(rest);
        await net.estimates.run();
        return read(prepareId);
      },
      async replacement(payment: EvmPayment, kind: 'speedUp' | 'cancel', of = account): Promise<EvmPayment> {
        const { prepareId } = await payments.replace(of, id, payment.prepareId, kind, 'normal');
        await net.estimates.run();
        return payments.payment(of, id, prepareId);
      },
      submit: (payment: EvmPayment, transaction: Hex | undefined = signPayment(key, payment), of = account) =>
        payments.submit(of, id, { prepareId: payment.prepareId, transaction }, 'session'),
      /** Prepared, signed, queued and handed to a node. */
      async sent(rest: object = {}): Promise<EvmPayment> {
        const payment = await this.prepared(rest);
        await this.submit(payment);
        await net.broadcast.run();
        return read(payment.prepareId);
      },
      /** Writes what a reorg left of the payments, as the follower does after the head of it. */
      async takeBack() {
        let count = 0;
        while ((count = await net.store.takeBack(id)) > 0) {
          expect(count).toBeLessThanOrEqual(20);
        }
      },
      states: async () =>
        (await payments.outgoing(account, id)).map(({ prepareId, state }) => [prepareId, state] as const),
      row: async ({ prepareId }: EvmPayment) =>
        (await source.query(`SELECT * FROM "evm_outgoing_transaction" WHERE "prepare_id" = $1`, [prepareId]))[0],
      /** Sets what became of a version, as if the sync service had found it out. */
      end: ({ prepareId }: EvmPayment, set: string) =>
        source.query(`UPDATE "evm_outgoing_transaction" SET ${set} WHERE "prepare_id" = $1`, [prepareId]),
      /**
       * Whether the next look is exactly `ms` after a moment of `run`. Both ends are read from the clock of the
       * database, which also sets the next look, so it does not matter how long anything takes.
       * `next_attempt_at` is when its bytes are handed out again.
       */
      async waits(
        { prepareId }: EvmPayment,
        ms: number,
        run: () => Promise<unknown>,
        time: 'next_look_at' | 'next_attempt_at' = 'next_look_at',
      ): Promise<boolean> {
        const since = await clock();
        await run();
        const [{ isSet }] = await source.query(
          `SELECT "${time}" - $2::float * interval '1 millisecond'
             BETWEEN $3::timestamptz AND clock_timestamp() AS "isSet"
           FROM "evm_outgoing_transaction" WHERE "prepare_id" = $1`,
          [prepareId, ms, since],
        );
        return isSet;
      },
    };
  }

  /** Now, as the database says it, to the microsecond. */
  const clock = async (): Promise<string> => (await source.query(`SELECT clock_timestamp()::text AS "now"`))[0].now;
  /** As if the time until the next attempt and the next look had passed, where there is one. */
  const makeDue = () =>
    source.query(
      `UPDATE "evm_outgoing_transaction" SET
         "next_attempt_at" = CASE WHEN "next_attempt_at" IS NOT NULL THEN now() - interval '1 second' END,
         "next_look_at" = CASE WHEN "next_look_at" IS NOT NULL THEN now() - interval '1 second' END`,
    );
  const unavailable = async () => Promise.reject(new EvmProviderUnavailable('Base eth: no answer'));
  const noBudget = async () => Promise.reject(new EvmBudgetUsedUp('Base eth: no budget'));
  /** A node that gives this answer to what it is handed, once the store allows it, as the deployed client asks. */
  const answering =
    (answer: (raw: Hex) => Promise<EvmBroadcastAnswer>): EvmProvider['broadcast'] =>
    async (raw, mayGo) =>
      (await mayGo()) ? answer(raw) : 'withheld';
  /** As `answering`, but each answer waits until the test gives it: `held` has them in the order the bytes came. */
  function holding() {
    const sent: Hex[] = [];
    const held: ((answer: EvmBroadcastAnswer) => void)[] = [];
    const broadcast = answering((raw) => {
      sent.push(raw);
      return new Promise((resolve) => held.push(resolve));
    });
    return { sent, held, broadcast };
  }

  /** Until as many connections of this database wait for a lock another one holds. */
  const blocked = (count: number) =>
    pollUntil(async () => {
      const [row] = await source.query(
        `SELECT count(*)::integer AS "count" FROM pg_stat_activity
         WHERE "datname" = current_database() AND cardinality(pg_blocking_pids("pid")) > 0`,
      );
      return row.count === count;
    });

  /** What the open payments of the address take of its native balance. */
  async function reservedOf({ key }: Awaited<ReturnType<typeof wallet>>): Promise<bigint> {
    const available = availableOf(await new EvmPaymentTransaction(source, 'Base', key.address).funds());
    const [{ amount }] = await source.query(
      `SELECT "amount" FROM "evm_balance" WHERE "address" = $1 AND "asset_id" = 'Base:ETH'`,
      [key.address],
    );
    return BigInt(amount) - available('Base:ETH');
  }

  /**
   * A payment whose nonce delegated code of its address used by creating a contract: no transaction has that nonce, and no
   * node keeps the payment anymore. The head has just given that block the confirmed depth, and the next look is planned
   * for much later: only the head can start what comes.
   */
  async function passed() {
    const own = await wallet();
    const payment = await own.sent({ recipient: recipientOf('c0de01') });
    own.chain.createContract(own.key.address);
    own.chain.mine(1);
    own.chain.forget(payment.hash);
    const height = String(own.chain.height());
    await own.round();
    // The read of the address tells the payment, although nothing explains what used the nonce.
    expect(await own.row(payment)).toMatchObject({ status: 'broadcast', nonce_height: height });
    await source.query(`UPDATE "evm_outgoing_transaction" SET "next_look_at" = now() + interval '1 hour'`);
    own.chain.mine(EVM_NETWORKS.Base.confirmations);
    await own.head.run();
    return { ...own, payment, height };
  }

  describe('from the prepare to the confirmed block', () => {
    it.each(['Ethereum', 'BinanceSmartChain', 'Polygon', 'Arbitrum', 'Base'] as const)(
      'sends the coin and a token on %s',
      async (id) => {
        const own = await wallet(id);
        const [token] = PROFILES[id].tokens;
        const { confirmations, simulatedChainId, transactionType } = EVM_NETWORKS[id];
        const expected = [
          { assetId: own.native, to: TO, value: '1000', nonce: 0 },
          { assetId: `${id}:${token.symbol}`, to: token.contract, value: '0', nonce: 1 },
        ];
        for (const { assetId, to, value, nonce } of expected) {
          const asked = await own.ask({ assetId });
          expect(asked).toMatchObject({
            network: id,
            state: 'estimating',
            kind: 'payment',
            replaces: null,
            versionTransactions: [],
            action: { type: 'transfer', assetId, amount: '1000' },
            signing: null,
            fee: null,
            refusal: null,
            hash: null,
            confirmations: 0,
            speedUp: no('PaymentNotBroadcast'),
            cancel: no('PaymentNotBroadcast'),
          });
          await own.estimates.run();
          const prepared = await own.read(asked.prepareId);
          const { transaction, signingHash } = prepared.signing;
          expect(prepared.state).toBe('prepared');
          expect(prepared.from.toLowerCase()).toBe(own.key.address);
          expect(transaction).toMatchObject({ type: transactionType, chainId: Number(simulatedChainId), nonce, value });
          expect(transaction.to.toLowerCase()).toBe(to);
          expect(signingHash).toMatch(/^0x[0-9a-f]{64}$/);

          const raw = signPayment(own.key, prepared);
          const { hash } = decodeTransaction(raw);
          const queued = await own.submit(prepared, raw);
          expect(queued).toMatchObject({ httpStatus: 202, body: { state: 'queued', hash, signing: null } });
          expect(own.chain.pending(hash)).toBeUndefined();
          await own.broadcast.run();
          expect(own.chain.pending(hash)).toBeDefined();
          expect(await own.read(asked.prepareId)).toMatchObject({
            state: 'broadcast',
            confirmations: 0,
            speedUp: POSSIBLE,
            cancel: POSSIBLE,
          });
          own.chain.mine(1);
          await own.round();
          expect(await own.read(asked.prepareId)).toMatchObject({
            state: 'broadcast',
            confirmations: 1,
            speedUp: no('PaymentInBlock'),
            cancel: no('PaymentInBlock'),
          });
          // Nothing is decided one block before the confirmed depth.
          await own.mine(confirmations - 2);
          expect(await own.read(asked.prepareId)).toMatchObject({ state: 'broadcast' });
          await own.mine(1);
          const done = await own.read(asked.prepareId);
          expect(done).toMatchObject({
            state: 'confirmed',
            confirmations,
            speedUp: no('PaymentAlreadyConfirmed'),
            cancel: no('PaymentConfirmed'),
          });
          // The fee ceiling held, with the L1 data fee where there is one.
          expect((await own.real.receipt(hash)).fee).toBeLessThanOrEqual(BigInt(done.fee.ceiling));
          expect(await own.submit(prepared, raw)).toMatchObject({
            httpStatus: 200,
            body: { state: 'confirmed', hash },
          });
          await own.round();
        }
        expect(own.count('confirmed')).toBe(2);
        expect((await own.states()).map(([, state]) => state)).toEqual(['confirmed', 'confirmed']);
        expect(own.log.messages('warn').filter((message) => message.startsWith('evm payment'))).toEqual([]);
      },
    );

    it('pays everything there is, less the fee ceiling with the L1 data fee', async () => {
      const own = await wallet('Base');
      const balance = own.chain.balance(own.key.address, null);
      const payment = await own.prepared({ amount: undefined, max: true });
      const { ceiling, l1DataFee, assetId } = payment.fee;
      const { transaction } = payment.signing;
      expect(assetId).toBe('Base:ETH');
      expect(BigInt(l1DataFee)).toBeGreaterThan(0n);
      const execution =
        transaction.type === 'eip1559' ? BigInt(transaction.maxFeePerGas) * BigInt(transaction.gasLimit) : 0n;
      expect(BigInt(ceiling)).toBe(execution + l1FeeCeiling(BigInt(l1DataFee)));
      expect(payment.action.amount).toBe((balance - BigInt(ceiling)).toString());
      await own.submit(payment);
      await own.broadcast.run();
      await own.mine(1);
      expect(own.chain.nonce(own.key.address)).toBe(1);
    });

    it('has the L1 share of Arbitrum in the fee a customer sees and in the check of the balance', async () => {
      const own = await wallet('Arbitrum');
      // The simulator knows no L1 share; the nodes answer it as gas of the transaction.
      own.fake.estimateGas = async () => ({ gas: 21_000n + 300_000n });
      const shown = await own.prepared();
      expect(shown.signing.transaction.gasLimit).toBe('385200');
      const ceiling = BigInt(shown.fee.ceiling);
      const price = shown.signing.transaction;
      expect(ceiling).toBe(385_200n * BigInt(price.type === 'eip1559' ? price.maxFeePerGas : 0));
      const balance = own.chain.balance(own.key.address, null);
      expect(await own.prepared({ amount: (balance - ceiling).toString() })).toMatchObject({ state: 'prepared' });
      const refused = await own.prepared({ amount: (balance - ceiling + 1n).toString() });
      expect(refused).toMatchObject({
        state: 'refused',
        signing: null,
        fee: { ceiling: ceiling.toString() },
        refusal: {
          code: 'InsufficientFundsForFee',
          assetId: 'Arbitrum:ETH',
          required: (balance + 1n).toString(),
          available: balance.toString(),
          missing: '1',
        },
      });
    });
  });

  describe('a prepare', () => {
    it('refuses what cannot be paid, each with its code', async () => {
      const own = await wallet();
      const [usdc] = PROFILES.Base.tokens;
      const cases: [object, string][] = [
        [{ recipient: 'nobody' }, 'DestinationInvalid'],
        [{ recipient: usdc.contract }, 'DestinationInvalid'],
        [{ amount: '0' }, 'AmountInvalid'],
        [{ amount: '1.5' }, 'AmountInvalid'],
        [{ amount: undefined }, 'AmountInvalid'],
        [{ max: true }, 'AmountInvalid'],
        // `send` is off for it, and the third is an asset of another network.
        [{ assetId: 'Base:ZCHF' }, 'AssetUnsupported'],
        [{ assetId: 'Base:NONE' }, 'AssetUnsupported'],
        [{ assetId: 'Ethereum:ETH' }, 'AssetUnsupported'],
        [{ recipient: own.key.address }, 'DestinationIsOwnAddress'],
        [{ recipient: own.key.address, allowOwnDestination: true }, 'ok'],
        [{ amount: (3n * COIN).toString() }, 'InsufficientFunds'],
      ];
      for (const [rest, code] of cases) {
        expect([rest, await codeOf(own.ask(rest))]).toEqual([rest, code]);
      }
      const error: HttpException = await own.ask({ assetId: 'Base:USDC', amount: '250000001' }).then(null, (e) => e);
      expect(error.getStatus()).toBe(422);
      expect(error.getResponse()).toMatchObject({
        assetId: 'Base:USDC',
        required: '250000001',
        available: '250000000',
        missing: '1',
      });
    });

    it('needs a registered address that was read, a head and fees of the last minute', async () => {
      const own = await wallet();
      const nobody = randomUUID();
      await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [nobody]);
      const dto = { assetId: 'Base:ETH', recipient: TO, amount: '1', fee: 'slow' as const };
      expect(await codeOf(own.payments.prepareTransfer(nobody, 'Base', dto))).toBe('AddressNotRegistered');
      const steps: [string, string][] = [
        [`UPDATE "evm_address" SET "synced_at" = NULL`, 'AccountSyncPending'],
        [`UPDATE "evm_fee" SET "synced_at" = now() - interval '61 seconds'`, 'FeeEstimatesStale'],
        [`DELETE FROM "evm_fee"`, 'FeeEstimatesStale'],
        [`UPDATE "evm_chain_head" SET "synced_at" = now() - interval '61 seconds'`, 'ChainSyncStale'],
        [`DELETE FROM "evm_chain_head"`, 'ChainSyncStale'],
      ];
      for (const [sql, code] of steps) {
        await source.query(sql);
        expect([sql, await codeOf(own.ask())]).toEqual([sql, code]);
      }
    });

    it('releases the payment before, and deletes what ended a day ago', async () => {
      const own = await wallet();
      const first = await own.prepared();
      const second = await own.prepared();
      expect(second.signing.transaction.nonce).toBe(first.signing.transaction.nonce);
      expect(await own.read(first.prepareId)).toMatchObject({ state: 'expired', signing: null });
      await source.query(
        `UPDATE "evm_prepared_payment" SET "expires_at" = now() - interval '25 hours' WHERE "id" = $1`,
        [first.prepareId],
      );
      await own.ask();
      expect(await codeOf(own.read(first.prepareId))).toBe('PrepareNotFound');
      expect(await codeOf(own.read(second.prepareId))).toBe('ok');
    });

    it('waits for the outcome of a queued payment, and counts what a sent one takes', async () => {
      const own = await wallet();
      const first = await own.prepared({ assetId: 'Base:USDC', amount: '200000000' });
      await own.submit(first);
      const error: HttpException = await own.ask().then(null, (e) => e);
      expect(error.getResponse()).toMatchObject({ code: 'PaymentUnresolved', prepareId: first.prepareId });
      await own.broadcast.run();
      // Not in a block yet: the balance still shows 250.
      expect(await codeOf(own.ask({ assetId: 'Base:USDC', amount: '50000001' }))).toBe('InsufficientFunds');
      const next = await own.prepared({ assetId: 'Base:USDC', amount: '50000000' });
      expect(next).toMatchObject({ state: 'prepared', signing: { transaction: { nonce: 1 } } });
      own.chain.mine(1);
      await own.round();
      // The balance has it now, and it is not counted twice.
      expect(await codeOf(own.ask({ assetId: 'Base:USDC', amount: '50000000' }))).toBe('ok');
    });

    it('counts what a payment took until the address was read at its block, also once it is confirmed', async () => {
      const own = await wallet();
      const first = await own.sent({ assetId: 'Base:USDC', amount: '200000000' });
      own.chain.mine(1);
      await own.head.run();
      await makeDue();
      await own.broadcast.run();
      // The address is not read all the time, while the receipt confirms the payment.
      await own.mine(EVM_NETWORKS.Base.confirmations);
      expect(await own.read(first.prepareId)).toMatchObject({ state: 'confirmed' });
      const ask = (amount: string) => codeOf(own.ask({ assetId: 'Base:USDC', amount }));
      expect(await ask('50000001')).toBe('InsufficientFunds');
      expect(await own.prepared({ assetId: 'Base:USDC', amount: '50000000' })).toMatchObject({ state: 'prepared' });
      own.chain.mine(1);
      await own.round();
      // The balance has it now, and it is not counted twice.
      expect(await ask('50000001')).toBe('InsufficientFunds');
      expect(await ask('50000000')).toBe('ok');
    });

    it.each(['wallet-api', 'the sync service'])(
      'reads the balances and the open payments of one moment in %s',
      async (service) => {
        const own = await wallet();
        await own.sent({ assetId: 'Base:USDC', amount: '200000000' });
        // The payment gets into its block, and the address is read, right after the first statement.
        let statements = 0;
        const meanwhile = async <T>(rows: Promise<T>): Promise<T> => {
          const result = await rows;
          statements += 1;
          if (statements === 1) {
            own.chain.mine(1);
            await own.round();
          }
          return result;
        };
        const query = (sql: string, params: unknown[]) =>
          meanwhile<unknown>(service === 'wallet-api' ? source.query(sql, params) : db.query(sql, params));
        const funds = await (service === 'wallet-api'
          ? new EvmPaymentTransaction({ query } as never, 'Base', own.key.address).funds()
          : new EvmPaymentSyncStore({ query } as never).funds('Base', own.key.address, '1'));
        expect(availableOf(funds)('Base:USDC')).toBe(50_000_000n);
      },
    );

    /** What both services say of the funds of the address now; `unread` for an asset without evidence. */
    async function fundsOf(own: Awaited<ReturnType<typeof wallet>>): Promise<Record<string, string | bigint>[]> {
      const both = [
        await new EvmPaymentTransaction(source, 'Base', own.key.address).funds(),
        await new EvmPaymentSyncStore(db).funds('Base', own.key.address, '999'),
      ];
      return both.map((funds) => {
        const available = availableOf(funds);
        const said = (assetId: string) => {
          try {
            return available(assetId);
          } catch (error) {
            if (!(error instanceof EvmBalanceUnread)) {
              throw error;
            }
            return 'unread';
          }
        };
        return { coin: said(own.native), token: said('Base:USDC') };
      });
    }

    it('takes no balance of a token that did not answer for what the address still has', async () => {
      const own = await wallet();
      await own.sent({ assetId: 'Base:USDC', amount: '200000000' });
      const contract = PROFILES.Base.tokens.find(({ symbol }) => symbol === 'USDC').contract;
      // In its block, and the address is read at it, but for the token: its old balance still has the 200.
      own.silence(contract);
      own.chain.mine(1);
      await own.round();
      const [{ height, amount }] = await source.query(
        `SELECT "height", "amount" FROM "evm_balance" WHERE "address" = $1 AND "asset_id" = 'Base:USDC'`,
        [own.key.address],
      );
      expect([height, amount]).toEqual(['0', '250000000']);
      expect(await fundsOf(own)).toEqual(Array(2).fill({ coin: expect.any(BigInt), token: 'unread' }));
      expect(await codeOf(own.ask({ assetId: 'Base:USDC', amount: '60000000' }))).toBe('AccountSyncPending');
      // The coin was read, so it can be paid with meanwhile.
      expect(await own.prepared()).toMatchObject({ state: 'prepared' });
      own.silence(null);
      await source.query(`UPDATE "evm_address" SET "due_at" = now()`);
      own.chain.mine(1);
      await own.round();
      expect(await codeOf(own.ask({ assetId: 'Base:USDC', amount: '60000000' }))).toBe('InsufficientFunds');
      expect(await codeOf(own.ask({ assetId: 'Base:USDC', amount: '50000000' }))).toBe('ok');
    });

    it('takes no balance from above the fork of a reorg for what the address has', async () => {
      const own = await wallet();
      await own.sent({ assetId: 'Base:USDC', amount: '200000000' });
      own.chain.mine(1);
      await own.round();
      expect(await fundsOf(own)).toEqual(Array(2).fill({ coin: expect.any(BigInt), token: 50_000_000n }));
      // The same height again on the other chain, and only the head is stored yet.
      own.chain.reorg(1);
      await own.head.run();
      expect(await fundsOf(own)).toEqual(Array(2).fill({ coin: 'unread', token: 'unread' }));
      expect(await codeOf(own.ask())).toBe('AccountSyncPending');
      await own.round();
      expect(await codeOf(own.ask())).toBe('ok');
    });

    it('estimates again what was estimated with funds another payment took meanwhile', async () => {
      const own = await wallet();
      const { prepareId } = await own.ask({ assetId: 'Base:USDC', amount: '200000000' });
      const estimating = await own.store.estimating('Base', 1);
      const { from, nonce } = estimating[0];
      const funds = await own.store.funds('Base', from, nonce);
      const estimate = { refusal: { code: 'WouldRevert' as const }, gasLimit: null as null, l1Fee: null as null };
      await source.query(`UPDATE "evm_balance" SET "amount" = "amount" - 1 WHERE "address" = $1`, [from]);
      expect(await own.store.saveEstimate('Base', estimating[0], estimate, funds)).toBe('changed');
      expect(await own.read(prepareId)).toMatchObject({ state: 'estimating' });
      const now = await own.store.funds('Base', from, nonce);
      expect(await own.store.saveEstimate('Base', estimating[0], estimate, now)).toBe('stored');
      expect(await own.read(prepareId)).toMatchObject({ state: 'refused' });
    });

    it('are asked for in the order of their age, those that were tried after all others, and a held one not', async () => {
      const own = await wallet();
      const ids: string[] = [];
      for (let count = 0; count < 4; count += 1) {
        // One account has one unsubmitted payment, so each is of an account of its own.
        const account = await insertAccount(source, own.key.address);
        const dto = { assetId: 'Base:ETH', recipient: TO, amount: '7', fee: 'fast' as const };
        ids.push((await own.payments.prepareTransfer(account, 'Base', dto)).prepareId);
      }
      const order = async (limit: number, held: string[] = [], tried: string[] = []) =>
        (await own.store.estimating('Base', limit, held, tried)).map(({ id }) => ids.indexOf(id));
      expect(await order(9)).toEqual([0, 1, 2, 3]);
      expect(await order(9, [ids[1]], [ids[2], ids[0], ids[1]])).toEqual([3, 2, 0]);
      expect(await order(2, [], [ids[1], ids[0]])).toEqual([2, 3]);
    });

    it('stores no estimate that was begun in time and comes too late, after 503 was answered', async () => {
      const own = await wallet();
      const { prepareId } = await own.ask();
      const [begun] = await own.store.estimating('Base', 1);
      const funds = await own.store.funds('Base', begun.from, begun.nonce);
      await source.query(
        `UPDATE "evm_prepared_payment" SET "created_at" = now() - make_interval(secs => ${ESTIMATE_SECONDS + 1})`,
      );
      expect(await codeOf(own.read(prepareId))).toBe('ChainSyncStale');
      const late = { refusal: { code: 'WouldRevert' as const }, gasLimit: null as null, l1Fee: null as null };
      expect(await own.store.saveEstimate('Base', begun, late, funds)).toBe('ended');
      expect(await codeOf(own.read(prepareId))).toBe('ChainSyncStale');
    });

    it('answers 503 for an estimate that did not come in time, which nobody makes anymore', async () => {
      const own = await wallet();
      const { prepareId } = await own.ask();
      expect(await codeOf(own.read(prepareId))).toBe('ok');
      await source.query(
        `UPDATE "evm_prepared_payment" SET "created_at" = now() - make_interval(secs => ${ESTIMATE_SECONDS + 1})`,
      );
      expect(await codeOf(own.read(prepareId))).toBe('ChainSyncStale');
      await own.estimates.run();
      expect(await codeOf(own.read(prepareId))).toBe('ChainSyncStale');
      await own.payments.release(own.account, 'Base', prepareId);
      expect(await own.read(prepareId)).toMatchObject({ state: 'expired' });
    });
  });

  it('answers the codes whose sentence names Bitcoin with a reason and a sentence of its own', async () => {
    const own = await wallet();
    const refusal = (work: Promise<unknown>) =>
      work.then(
        () => null,
        (error: HttpException) => error.getResponse(),
      );
    const expected = (code: string, reason: keyof typeof WALLET_ERROR_REASONS) => ({
      code,
      reason,
      ...WALLET_ERROR_REASONS[reason],
    });
    expect(await refusal(own.ask({ amount: '0' }))).toMatchObject(expected('AmountInvalid', 'evmAmountInvalid'));
    const { prepareId } = await own.prepared();
    const speedUp = own.payments.replace(own.account, 'Base', prepareId, 'speedUp', 'fast');
    expect(await refusal(speedUp)).toMatchObject(expected('PaymentNotBroadcast', 'evmPaymentNotBroadcast'));
    const refused = await own.sent({ recipient: recipientOf('c0de03') });
    const outcome = own.payments.submit(own.account, 'Base', { prepareId: refused.prepareId }, 'session');
    expect(await refusal(outcome)).toMatchObject(expected('BroadcastRejected', 'evmBroadcastRejected'));
    const stale = expected('ChainSyncStale', 'evmChainSyncStale');
    const waiting = await own.ask();
    await source.query(
      `UPDATE "evm_prepared_payment" SET "created_at" = now() - make_interval(secs => ${ESTIMATE_SECONDS + 1})`,
    );
    expect(await refusal(own.read(waiting.prepareId))).toMatchObject(stale);
    await source.query(`DELETE FROM "evm_chain_head"`);
    expect(await refusal(own.ask())).toMatchObject(stale);
  });

  describe('the nonce', () => {
    it('is given to one of two payments that are submitted at the same time', async () => {
      const own = await wallet();
      // The same address in two accounts, for example of a seed that was imported.
      const other = await insertAccount(source, own.key.address);
      const mine = await own.prepared();
      const dto = { assetId: 'Base:ETH', recipient: TO, amount: '7', fee: 'fast' as const };
      const { prepareId } = await own.payments.prepareTransfer(other, 'Base', dto);
      await own.estimates.run();
      const theirs = await own.payments.payment(other, 'Base', prepareId);
      expect([mine, theirs].map(({ signing }) => signing.transaction.nonce)).toEqual([0, 0]);
      const codes = await Promise.all([
        codeOf(patiently(() => own.submit(mine))),
        codeOf(patiently(() => own.submit(theirs, signPayment(own.key, theirs), other))),
      ]);
      expect(codes.sort()).toEqual(['NonceTaken', 'ok']);
      const [{ count }] = await source.query(`SELECT count(*)::integer AS "count" FROM "evm_outgoing_transaction"`);
      expect(count).toBe(1);
    });

    it('is queued once, however often and at once the same payment is submitted', async () => {
      const own = await wallet();
      const payment = await own.prepared();
      const answers = await Promise.all(Array.from({ length: 5 }, () => patiently(() => own.submit(payment))));
      expect(new Set(answers.map(({ httpStatus, body }) => `${httpStatus} ${body.state} ${body.hash}`)).size).toBe(1);
      expect(await own.states()).toEqual([[payment.prepareId, 'queued']]);
    });

    it('is the lowest one that is free, also below a payment that waits for it', async () => {
      const own = await wallet();
      const [first, second] = [await own.sent(), await own.sent()];
      expect((await own.prepared()).signing.transaction.nonce).toBe(2);
      // The first one was refused after all, so its nonce is free and the second one waits for it.
      await source.query(
        `UPDATE "evm_outgoing_transaction" SET "status" = 'rejected', "ended_at" = now() WHERE "prepare_id" = $1`,
        [first.prepareId],
      );
      const filling = await own.prepared();
      expect(filling.signing.transaction.nonce).toBe(0);
      expect(await own.read(second.prepareId)).toMatchObject({ state: 'broadcast' });
    });

    it('goes on after a confirmed payment although the address was not read since', async () => {
      const own = await wallet();
      await own.sent();
      own.chain.mine(1);
      await own.round();
      await own.mine(EVM_NETWORKS.Base.confirmations);
      await source.query(`UPDATE "evm_address" SET "nonce" = 0`);
      expect((await own.prepared()).signing.transaction.nonce).toBe(1);
    });

    it('is refused when the chain has used it meanwhile', async () => {
      const own = await wallet();
      const payment = await own.prepared();
      await source.query(`UPDATE "evm_address" SET "nonce" = 1`);
      expect(await codeOf(own.submit(payment))).toBe('NonceTaken');
    });

    it('is never one the chain counts, also while nothing explains what used it', async () => {
      const own = await wallet();
      await source.query(`UPDATE "evm_address" SET "chain_nonce" = 3`);
      const payment = await own.prepared();
      expect(payment.signing.transaction.nonce).toBe(3);
      await source.query(`UPDATE "evm_address" SET "chain_nonce" = 4`);
      expect(await codeOf(own.submit(payment))).toBe('NonceTaken');
      expect((await own.prepared()).signing.transaction.nonce).toBe(4);
    });
  });

  describe('a submit', () => {
    it('takes only the prepared transaction, signed by the address of the account', async () => {
      const own = await wallet();
      const payment = await own.prepared();
      const { transaction } = payment.signing;
      const other = { ...payment, signing: { ...payment.signing, transaction: { ...transaction, value: '1001' } } };
      const cases: [Hex, string][] = [
        ['0x02', 'TransactionMismatch'],
        [signPayment(own.key, other), 'TransactionMismatch'],
        [signPayment(new TestKey(9), payment), 'SignatureInvalid'],
      ];
      for (const [raw, code] of cases) {
        expect(await codeOf(own.submit(payment, raw))).toBe(code);
      }
      const raw = signPayment(own.key, payment);
      expect(await codeOf(own.submit({ ...payment, prepareId: randomUUID() }, raw))).toBe('PrepareNotFound');
      expect(await codeOf(own.submit({ ...payment, prepareId: 'none' }, raw))).toBe('PrepareNotFound');
      const stranger = await insertAccount(source, new TestKey(8).address);
      expect(await codeOf(own.submit(payment, raw, stranger))).toBe('PrepareNotFound');
      const dto = { prepareId: payment.prepareId, transaction: raw };
      expect(await codeOf(own.payments.submit(own.account, 'Ethereum', dto, 'session'))).toBe('PrepareNotFound');
      expect(await own.states()).toEqual([]);
      // Hex is hex in any case.
      expect(await codeOf(own.submit(payment, `0x${raw.slice(2).toUpperCase()}`))).toBe('ok');
      // Once queued, a transaction that is another one is still refused.
      expect(await codeOf(own.submit(payment, signPayment(own.key, other)))).toBe('TransactionMismatch');
    });

    it('takes none that is not estimated, and none that has ended', async () => {
      const own = await wallet();
      const payment = await own.prepared();
      const raw = signPayment(own.key, payment);
      const estimating = await own.ask();
      expect(await codeOf(own.submit(estimating, raw))).toBe('TransactionMismatch');
      expect(await codeOf(own.submit(payment, raw))).toBe('PrepareExpired');
    });

    it('without a transaction answers the outcome, and ends a payment that was not submitted', async () => {
      const own = await wallet();
      const payment = await own.prepared();
      const ask = () => own.payments.submit(own.account, 'Base', { prepareId: payment.prepareId }, 'session');
      expect(await codeOf(ask())).toBe('PaymentNotSubmitted');
      expect(await codeOf(ask())).toBe('PrepareExpired');
      expect(await codeOf(own.submit(payment))).toBe('PrepareExpired');
      const next = await own.prepared();
      await own.submit(next);
      const outcome = own.payments.submit(
        own.account,
        'Base',
        { prepareId: next.prepareId, transaction: null },
        'session',
      );
      expect(await outcome).toMatchObject({ httpStatus: 202, body: { state: 'queued' } });
    });

    it('asks for the confirmation of exactly this payment, and answers a repeat whose confirmation is used up', async () => {
      const own = await wallet();
      const payment = await own.prepared();
      const transaction = signPayment(own.key, payment);
      const dto = { prepareId: payment.prepareId, transaction, confirmation: { challengeId: 'c' } as never };
      const refuse = () => Promise.reject(new HttpException({ code: 'TransactionConfirmationInvalid' }, 400));
      const check = jest.fn(refuse);
      const payments = paymentsOf(source, check);
      expect(await codeOf(payments.submit(own.account, 'Base', dto, 'session'))).toBe('TransactionConfirmationInvalid');
      const target = {
        kind: 'evm-payment',
        network: 'Base',
        prepareId: payment.prepareId,
        signingHash: payment.signing.signingHash,
      };
      expect(check.mock.calls).toEqual([[own.account, 'session', target, { challengeId: 'c' }]]);
      expect(await payments.confirmationTarget(own.account, 'Base', payment.prepareId)).toEqual(target);
      // Anything else that fails stays what it is.
      check.mockRejectedValueOnce(new Error('down') as never);
      await expect(payments.submit(own.account, 'Base', dto, 'session')).rejects.toThrow('down');
      // The attempt before queues the payment while this one checks.
      const queueFirst = async () => void (await own.submit(payment, transaction));
      check.mockImplementationOnce(async () => queueFirst().then(refuse));
      expect(await payments.submit(own.account, 'Base', dto, 'session')).toMatchObject({ body: { state: 'queued' } });
      expect(await codeOf(payments.confirmationTarget(own.account, 'Base', payment.prepareId))).toBe(
        'PrepareAlreadySubmitted',
      );
    });

    it('looks at the payment again once it has the lock', async () => {
      const own = await wallet();
      const payment = await own.prepared();
      const transaction = signPayment(own.key, payment);
      const during = (work: () => Promise<unknown>) =>
        paymentsOf(source, async () => {
          await work();
          return null;
        }).submit(own.account, 'Base', { prepareId: payment.prepareId, transaction }, 'session');
      const release = () => own.payments.release(own.account, 'Base', payment.prepareId);
      expect(await codeOf(during(release))).toBe('PrepareExpired');
      const next = await own.prepared();
      const raw = signPayment(own.key, next);
      const twice = paymentsOf(source, async () => {
        await own.submit(next, raw);
        return null;
      });
      const dto = { prepareId: next.prepareId, transaction: raw };
      expect(await twice.submit(own.account, 'Base', dto, 'session')).toMatchObject({ httpStatus: 202 });
      expect(await own.states()).toHaveLength(1);
    });

    it('of an account with a queued payment is refused with that payment', async () => {
      const own = await wallet();
      const first = await own.prepared();
      await own.submit(first);
      // A second one that is still open, as no prepare of today leaves it.
      const [{ id }] = await source.query(
        `INSERT INTO "evm_prepared_payment" ("wallet_account_id", "network_id", "from", "kind", "nonce", "version", "action",
           "params", "type", "max_fee", "priority_fee", "expires_at", "state", "result", "call_to", "call_value", "call_data",
           "gas_limit", "l1_fee", "signing_hash")
         SELECT "wallet_account_id", "network_id", "from", "kind", 1, "version", "action", "params", "type", "max_fee",
           "priority_fee", "expires_at", "state", "result", "call_to", "call_value", "call_data", "gas_limit", "l1_fee",
           "signing_hash" FROM "evm_prepared_payment" RETURNING "id"`,
      );
      const error: HttpException = await own.submit(await own.read(id)).then(null, (e) => e);
      expect(error.getResponse()).toMatchObject({ code: 'PaymentUnresolved', prepareId: first.prepareId });
    });
  });

  describe('the funds at a submit', () => {
    it('are looked at again: a token an allowance moved after the estimate is not paid with', async () => {
      const own = await wallet();
      const payment = await own.prepared({ assetId: 'Base:USDC', amount: '200000000' });
      // Somebody with an allowance takes some of it: no nonce of the address is used.
      const hold = (amount: string) =>
        source.query(`UPDATE "evm_balance" SET "amount" = $2 WHERE "address" = $1 AND "asset_id" = 'Base:USDC'`, [
          own.key.address,
          amount,
        ]);
      await hold('199999999');
      const error: HttpException = await own.submit(payment).then(null, (e) => e);
      expect(error.getResponse()).toMatchObject({
        code: 'InsufficientFunds',
        assetId: 'Base:USDC',
        required: '200000000',
        available: '199999999',
        missing: '1',
      });
      expect(await own.states()).toEqual([]);
      await hold('200000000');
      expect(await codeOf(own.submit(payment))).toBe('ok');
    });

    it('have to cover the fee ceiling, and are those without the payment that is replaced', async () => {
      const own = await wallet();
      const first = await own.sent({ recipient: recipientOf('c0de01') });
      const faster = await own.replacement(first, 'speedUp');
      const hold = (amount: bigint) =>
        source.query(`UPDATE "evm_balance" SET "amount" = $2 WHERE "address" = $1 AND "asset_id" = 'Base:ETH'`, [
          own.key.address,
          amount.toString(),
        ]);
      const needed = BigInt(faster.fee.ceiling) + 1_000n;
      await hold(needed - 1n);
      const error: HttpException = await own.submit(faster).then(null, (e) => e);
      expect(error.getResponse()).toMatchObject({
        code: 'InsufficientFundsForFee',
        missing: '1',
        reason: 'evmPaymentInProgress',
      });
      await hold(needed);
      expect(await codeOf(own.submit(faster))).toBe('ok');
    });
  });

  it('asks the chain about the final amount of everything there is, whose receiver looks at it', async () => {
    const own = await wallet();
    const balance = own.chain.balance(own.key.address, null);
    const values: bigint[] = [];
    own.fake.estimateGas = async ({ value }) => {
      values.push(value);
      // What no payment can send: the receiver would refuse it.
      return value === balance ? { refused: 'reverted' } : { gas: 60_000n };
    };
    const payment = await own.prepared({ amount: undefined, max: true });
    expect(payment).toMatchObject({ state: 'prepared', signing: { transaction: { gasLimit: '72000' } } });
    expect(values).not.toContain(balance);
    expect(values.at(-1)).toBe(BigInt(payment.signing.transaction.value));
    const [first] = values;
    own.fake.estimateGas = async ({ value }) => (value === first ? { gas: 30_000n } : { refused: 'reverted' });
    expect(await own.prepared({ amount: undefined, max: true })).toMatchObject({
      state: 'refused',
      refusal: { code: 'WouldRevert' },
      signing: null,
    });
  });

  describe('a release', () => {
    it('ends a payment that was not submitted, also twice, and no other', async () => {
      const own = await wallet();
      const payment = await own.prepared();
      const release = ({ prepareId }: EvmPayment) => codeOf(own.payments.release(own.account, 'Base', prepareId));
      const target = ({ prepareId }: EvmPayment) =>
        codeOf(own.payments.confirmationTarget(own.account, 'Base', prepareId));
      expect(await target(payment)).toBe('ok');
      expect(await release(payment)).toBe('ok');
      expect(await release(payment)).toBe('ok');
      expect(await target(payment)).toBe('PrepareExpired');
      const open = await own.ask();
      expect(await target(open)).toBe('PrepareNotFound');
      await own.estimates.run();
      await own.submit(await own.read(open.prepareId));
      expect(await release(open)).toBe('PrepareAlreadySubmitted');
    });
  });

  describe('a speed-up and a cancellation', () => {
    it('sends the same payment again with a higher fee, and ends the version before with it', async () => {
      const own = await wallet();
      const first = await own.sent({ recipient: recipientOf('c0de01') });
      await own.mine(3);
      expect(await own.read(first.prepareId)).toMatchObject({ state: 'broadcast', speedUp: POSSIBLE });
      const faster = await own.replacement(first, 'speedUp');
      const [{ raw, max_fee }] = await source.query(
        `SELECT o."raw", p."max_fee" FROM "evm_outgoing_transaction" o JOIN "evm_prepared_payment" p
         ON p."id" = o."prepare_id"`,
      );
      expect(faster).toMatchObject({
        state: 'prepared',
        kind: 'speedUp',
        replaces: first.prepareId,
        versionTransactions: [raw],
        action: first.action,
        signing: { transaction: { nonce: 0, to: expect.stringMatching(/c0de01$/i), value: '1000' } },
      });
      const price = faster.signing.transaction;
      expect(BigInt(price.type === 'eip1559' ? price.maxFeePerGas : 0) * 1_000n).toBeGreaterThanOrEqual(
        BigInt(max_fee) * 1_125n,
      );
      await own.submit(faster);
      expect(await own.read(first.prepareId)).toMatchObject({ speedUp: no('PaymentNotBroadcast') });
      await own.broadcast.run();
      // Of both versions either can be mined, so the newest is what can be replaced next, whichever is named.
      const again = await own.replacement(faster, 'speedUp');
      expect(again).toMatchObject({ replaces: first.prepareId, versionTransactions: [raw, expect.any(String)] });
      own.chain.mine(1);
      await own.round();
      expect(await codeOf(own.submit(again))).toBe('PaymentInBlock');
      await own.mine(EVM_NETWORKS.Base.confirmations);
      expect(await own.states()).toEqual(
        expect.arrayContaining([
          [faster.prepareId, 'confirmed'],
          [first.prepareId, 'replaced'],
        ]),
      );
      expect(await codeOf(own.replacement(first, 'speedUp'))).toBe('PaymentAlreadyConfirmed');
      expect(await codeOf(own.replacement(first, 'cancel'))).toBe('PaymentConfirmed');
    });

    it('speeds a payment of the whole coin up with less of it, and cancels it, however often', async () => {
      const own = await wallet();
      const balance = own.chain.balance(own.key.address, null);
      const first = await own.sent({ amount: undefined, max: true, recipient: recipientOf('c0de01') });
      const { prepareId } = await own.payments.replace(own.account, 'Base', first.prepareId, 'speedUp', 'normal');
      expect(await own.read(prepareId)).toMatchObject({
        state: 'estimating',
        action: { ...first.action, amount: null },
      });
      const sent = [first];
      for (let versions = 1; versions < 3; versions += 1) {
        const before = sent.at(-1);
        const faster = await own.replacement(before, 'speedUp');
        expect(faster).toMatchObject({ state: 'prepared', kind: 'speedUp', replaces: first.prepareId });
        // The higher fee is paid from the amount, to the last unit, and the signed call is that of the action.
        expect(BigInt(faster.action.amount) + BigInt(faster.fee.ceiling)).toBe(balance);
        expect(BigInt(faster.action.amount)).toBeLessThan(BigInt(before.action.amount));
        expect(faster.signing.transaction.value).toBe(faster.action.amount);
        expect(await codeOf(own.submit(faster))).toBe('ok');
        await own.broadcast.run();
        sent.push(faster);
      }
      const cancel = await own.replacement(first, 'cancel');
      expect(cancel).toMatchObject({ state: 'prepared', action: first.action });
      expect(cancel.signing.transaction.value).toBe('0');
      await own.round();
      own.chain.mine(1);
      await own.round();
      await own.mine(EVM_NETWORKS.Base.confirmations);
      expect(await own.read(sent[2].prepareId)).toMatchObject({ state: 'confirmed' });
    });

    it('replaces one without an estimate and a refused one, each with the action of the payment', async () => {
      const own = await wallet();
      const first = await own.sent({ recipient: recipientOf('c0de01') });
      const faster = (id: string) => own.payments.replace(own.account, 'Base', id, 'speedUp', 'normal');
      const estimating = await faster(first.prepareId);
      expect(estimating).toMatchObject({ state: 'estimating', action: first.action });
      const second = await faster(estimating.prepareId);
      expect(second).toMatchObject({ state: 'estimating', replaces: first.prepareId, action: first.action });
      await source.query(
        `UPDATE "evm_prepared_payment" SET "state" = 'refused', "refusal" = '{"code":"WouldRevert"}' WHERE "id" = $1`,
        [second.prepareId],
      );
      const cancel = await own.replacement(second, 'cancel');
      expect(cancel).toMatchObject({ state: 'prepared', replaces: first.prepareId, action: first.action });
    });

    it('cancels with a payment of nothing to the own address', async () => {
      const own = await wallet();
      const first = await own.sent({ assetId: 'Base:USDC', amount: '5', recipient: recipientOf('c0de01') });
      const cancel = await own.replacement(first, 'cancel');
      expect(cancel).toMatchObject({
        state: 'prepared',
        kind: 'cancel',
        action: first.action,
        signing: { transaction: { nonce: 0, to: cancel.from, value: '0', data: '0x' } },
      });
      await own.submit(cancel);
      await own.broadcast.run();
      expect(await own.read(first.prepareId)).toMatchObject({ speedUp: no('CancelPending'), cancel: POSSIBLE });
      expect(await codeOf(own.replacement(first, 'speedUp'))).toBe('CancelPending');
      own.chain.mine(1);
      await own.round();
      expect(await own.read(first.prepareId)).toMatchObject({
        speedUp: no('CancellationInBlock'),
        cancel: no('CancellationInBlock'),
      });
      await own.mine(EVM_NETWORKS.Base.confirmations);
      expect(await own.read(cancel.prepareId)).toMatchObject({ state: 'confirmed' });
      expect(await own.read(first.prepareId)).toMatchObject({
        state: 'replaced',
        speedUp: no('PaymentCancelled'),
        cancel: no('PaymentCancelled'),
      });
      expect(own.chain.balance(own.key.address, PROFILES.Base.tokens[0].contract)).toBe(250_000_000n);
    });

    it('needs a sent payment of the account, and a nonce the chain has not used', async () => {
      const own = await wallet();
      const replace = (id: string, of = own.account) => codeOf(own.payments.replace(of, 'Base', id, 'speedUp', 'fast'));
      expect(await replace('none')).toBe('PaymentNotFound');
      expect(await replace(randomUUID())).toBe('PaymentNotFound');
      expect(await replace((await own.prepared()).prepareId)).toBe('PaymentNotBroadcast');
      const first = await own.sent({ recipient: recipientOf('c0de01') });
      expect(await replace(first.prepareId, await insertAccount(source, new TestKey(7).address))).toBe(
        'PaymentNotFound',
      );
      const faster = await own.replacement(first, 'speedUp');
      await source.query(`UPDATE "evm_address" SET "nonce" = 1`);
      // The payment itself can be what used the nonce, so nobody may be told that nothing was sent.
      const refusal: HttpException = await own.submit(faster).then(null, (error) => error);
      expect(refusal.getResponse()).toMatchObject({
        code: 'NonceTaken',
        reason: 'evmPaymentInProgress',
        ...WALLET_ERROR_REASONS.evmPaymentInProgress,
      });
    });

    it('never sends the dropped payment once its cancellation was queued during the wait for the budget', async () => {
      const own = await wallet();
      const first = await own.sent({ recipient: recipientOf('c0de02') });
      await own.mine(1);
      const cancel = await own.replacement(first, 'cancel');
      const sent: Hex[] = [];
      own.fake.broadcast = async (raw, mayGo) => {
        // The wait: everything was decided before it, and the customer cancels now.
        await own.submit(cancel);
        if (!(await mayGo())) {
          return 'withheld';
        }
        sent.push(raw);
        return 'accepted';
      };
      await makeDue();
      await own.broadcast.run();
      // Only the cancellation went out.
      expect(sent).toEqual([(await own.row(cancel)).raw]);
      expect(own.count('sentAgain')).toBe(0);
      expect(await own.row(cancel)).toMatchObject({ status: 'broadcast' });
      expect(await own.row(first)).toMatchObject({ status: 'broadcast', sends: 1 });
    });

    it('never sends the dropped payment again once its cancellation is queued or sent', async () => {
      const own = await wallet();
      const first = await own.sent({ recipient: recipientOf('c0de02') });
      await own.mine(1);
      expect(own.chain.pending(first.hash)).toBeUndefined();
      const cancel = await own.replacement(first, 'cancel');
      const raw = signPayment(own.key, cancel);
      await own.submit(cancel, raw);
      const sent: Hex[] = [];
      const answers = (answer: () => Promise<'accepted'>) => {
        own.fake.broadcast = answering((bytes) => {
          sent.push(bytes);
          return answer();
        });
      };
      // Queued: no node answers, and the payment before it is due to be looked for as well.
      answers(unavailable);
      for (const attempts of [1, 2]) {
        await makeDue();
        await own.broadcast.run();
        expect(await own.row(cancel)).toMatchObject({ status: 'queued', attempts });
      }
      // Sent, and dropped too: only the cancellation is sent again. Its next attempt comes before its next look, which
      // would find it lost in the same run.
      answers(async () => 'accepted');
      const attemptDue = () => own.end(cancel, `"next_attempt_at" = now() - interval '1 second'`);
      for (const [sentAgain, due] of [attemptDue, makeDue].entries()) {
        await due();
        await own.broadcast.run();
        expect(await own.row(cancel)).toMatchObject({ status: 'broadcast' });
        expect(own.count('sentAgain')).toBe(sentAgain);
      }
      expect(sent).toEqual([raw, raw, raw, raw]);
      expect(await own.row(first)).toMatchObject({ status: 'broadcast', height: null });
    });

    it('sends a cancellation only after the payment that is on its way to a node again has arrived', async () => {
      const own = await wallet();
      const first = await own.sent({ recipient: recipientOf('c0de02') });
      await own.mine(1);
      const cancel = await own.replacement(first, 'cancel');
      const { sent, held, broadcast } = holding();
      own.fake.broadcast = broadcast;
      await makeDue();
      const again = own.broadcast.run();
      await pollUntil(() => held.length === 1);
      // The bytes of the payment have left and no node has answered, and the customer cancels.
      await own.submit(cancel);
      const since = await clock();
      await own.service().run();
      expect(sent).toHaveLength(1);
      // What is left of that start is read and then added to the clock, both during this run: so it is due at the end of
      // that start, and later by no more than the run took.
      const [{ isDueThen }] = await source.query(
        `SELECT c."next_attempt_at" BETWEEN p."sending_until" AND p."sending_until" + (clock_timestamp() - $3::timestamptz)
           AS "isDueThen"
         FROM "evm_outgoing_transaction" c, "evm_outgoing_transaction" p
         WHERE c."prepare_id" = $1 AND p."prepare_id" = $2`,
        [cancel.prepareId, first.prepareId, since],
      );
      expect(isDueThen).toBe(true);
      expect(await own.row(cancel)).toMatchObject({ status: 'queued', attempts: 0, sends: 0 });
      held[0]('accepted');
      // It is due at once then, so the service that sent the payment goes on with it.
      await pollUntil(() => held.length === 2);
      expect(await own.row(first)).toMatchObject({ status: 'broadcast', sends: 2, sending_until: null });
      held[1]('accepted');
      await again;
      expect(sent).toEqual([(await own.row(first)).raw, (await own.row(cancel)).raw]);
      expect(await own.row(cancel)).toMatchObject({ status: 'broadcast' });
    });

    it('sends a cancellation after the time of a request nobody answered has passed', async () => {
      const own = await wallet();
      const first = await own.sent({ recipient: recipientOf('c0de02') });
      await own.mine(1);
      const cancel = await own.replacement(first, 'cancel');
      own.fake.broadcast = answering(unavailable);
      await makeDue();
      await own.broadcast.run();
      delete own.fake.broadcast;
      await own.submit(cancel);
      await own.broadcast.run();
      expect(await own.row(cancel)).toMatchObject({ status: 'queued', sends: 0 });
      await own.end(first, `"sending_until" = now() - interval '1 millisecond'`);
      await makeDue();
      await own.broadcast.run();
      expect(await own.row(cancel)).toMatchObject({ status: 'broadcast', sends: 1 });
    });

    it.each([
      ['cancel', 'PaymentConfirmed'],
      ['speedUp', 'PaymentAlreadyConfirmed'],
    ] as const)('that is refused answers what became of the payment: %s', async (kind, confirmed) => {
      const own = await wallet();
      const first = await own.sent({ recipient: recipientOf('c0de01') });
      const replacement = await own.replacement(first, kind);
      own.fake.broadcast = answering(async () => ({ refused: 'underpriced' }));
      await own.submit(replacement);
      await own.broadcast.run();
      expect(await own.row(replacement)).toMatchObject({ status: 'rejected' });
      const outcome = () =>
        own.payments.submit(own.account, 'Base', { prepareId: replacement.prepareId }, 'session').then(
          () => null,
          (error: HttpException) => error.getResponse(),
        );
      // The payment is on its way, so nobody may be told that nothing left the wallet.
      expect(await outcome()).toMatchObject({
        code: 'BroadcastRejected',
        reason: 'evmReplacementRejected',
        ...WALLET_ERROR_REASONS.evmReplacementRejected,
      });
      expect(await own.read(first.prepareId)).toMatchObject({ state: 'broadcast', cancel: POSSIBLE });
      await own.end(first, `"height" = 5`);
      // A block that can still be reorganised, a transfer that failed, and one that is final are three answers.
      expect(await outcome()).toMatchObject({ code: 'PaymentInBlock' });
      await own.end(first, `"status" = 'reverted', "ended_at" = now()`);
      expect(await outcome()).toMatchObject({ code: 'PaymentReverted' });
      await own.end(first, `"status" = 'confirmed'`);
      expect(await outcome()).toMatchObject({ code: confirmed });
      await own.end(first, `"status" = 'replaced', "height" = NULL`);
      expect(await outcome()).toMatchObject({ code: 'BroadcastRejected', reason: 'evmPaymentOvertaken' });
    });

    // The rows of the second table "The states of a payment" of docs/evm-foundation.md by their numbers: the payment and
    // the version that replaces it, and which of them are reserved: both (what takes most), the second, or none.
    const QUEUED = `"status" = 'queued'`;
    const SENT = `"status" = 'broadcast'`;
    /**
     * A block the address was not read at yet, and one below its last read. The height of the simulated chain follows
     * the clock, 43,200 blocks a day on Base since 2024, so the first is one it does not reach.
     */
    const LATER = '1000000000000';
    const READ = '1';
    const ended = (status: string, height = LATER) =>
      `"status" = '${status}', "ended_at" = now(), "ended_height" = ${height}` +
      (status === 'replaced' ? '' : `, "height" = ${height}`);
    it.each<[string, 'speedUp' | 'cancel', string, string, 'both' | 'second' | 'none']>([
      ['3, queued', 'speedUp', SENT, QUEUED, 'both'],
      ['4, sent', 'speedUp', SENT, SENT, 'both'],
      ['5, being cancelled', 'cancel', SENT, SENT, 'both'],
      ['8, in a block', 'speedUp', SENT, `${SENT}, "height" = ${LATER}`, 'both'],
      ['9, cancelled in a block', 'cancel', SENT, `${SENT}, "height" = ${LATER}`, 'both'],
      ['11, confirmed', 'speedUp', ended('replaced'), ended('confirmed'), 'second'],
      ['11, confirmed and read', 'speedUp', ended('replaced', READ), ended('confirmed', READ), 'none'],
      ['12, reverted', 'speedUp', ended('replaced'), ended('reverted'), 'second'],
      ['13, cancelled', 'cancel', ended('replaced'), ended('confirmed'), 'second'],
      ['14, overtaken', 'speedUp', ended('replaced'), ended('replaced'), 'none'],
    ])('reserves what its state says: row %s', async (_row, kind, before, after, reserved) => {
      const own = await wallet();
      const first = await own.sent({ assetId: 'Base:USDC', amount: '200', recipient: recipientOf('c0de01') });
      const second = await own.replacement(first, kind);
      await own.submit(second);
      const held = (await source.query(`SELECT "asset_id", "amount" FROM "evm_balance" WHERE "address" = $1`, [
        own.key.address,
      ])) as { asset_id: string; amount: string }[];
      const balance = (id: string) => BigInt(held.find(({ asset_id }) => asset_id === id).amount);
      await own.end(first, before);
      await own.end(second, after);
      const [one, two] = [first, second].map(({ fee }) => BigInt(fee.ceiling));
      const fee = { both: one > two ? one : two, second: two, none: 0n }[reserved];
      // The amount of a token also for its cancellation, which moves none: too much until the next read, never too little.
      const token = reserved === 'none' ? 0n : 200n;
      for (const funds of [
        await new EvmPaymentTransaction(source, 'Base', own.key.address).funds(),
        await new EvmPaymentSyncStore(db).funds('Base', own.key.address, '999'),
      ]) {
        const available = availableOf(funds);
        expect(balance('Base:USDC') - available('Base:USDC')).toBe(token);
        expect(balance(own.native) - available(own.native)).toBe(fee);
      }
      // A queued payment keeps the next one waiting.
      if (after === QUEUED) {
        expect(await codeOf(own.ask())).toBe('PaymentUnresolved');
        return;
      }
      const { prepareId } = await own.ask();
      const [next] = await source.query(`SELECT "nonce" FROM "evm_prepared_payment" WHERE "id" = $1`, [prepareId]);
      expect(next.nonce).toBe('1');
    });

    it('that came while the payment ended ends with it, and is not sent', async () => {
      const own = await wallet();
      const first = await own.sent({ recipient: recipientOf('c0de01') });
      const cancel = await own.replacement(first, 'cancel');
      await own.submit(cancel);
      own.fake.broadcast = jest.fn();
      // In a block: the account can pay again, and the cancellation waits for what becomes of that block.
      await own.end(first, `"height" = 5`);
      await own.broadcast.run();
      expect(await own.row(cancel)).toMatchObject({ status: 'queued', attempts: 0 });
      expect(await codeOf(own.ask())).toBe('ok');
      await own.end(
        first,
        `"status" = 'confirmed', "ended_at" = now(), "ended_height" = 5, "next_attempt_at" = NULL, "next_look_at" = NULL`,
      );
      await makeDue();
      await own.broadcast.run();
      expect(await own.row(cancel)).toMatchObject({ status: 'replaced', ended_height: '5', next_attempt_at: null });
      expect(own.fake.broadcast).not.toHaveBeenCalled();
      // The same for one that a node had taken already.
      await own.end(cancel, `"status" = 'broadcast', "ended_at" = NULL, "ended_height" = NULL, "next_look_at" = now()`);
      await own.broadcast.run();
      expect(await own.row(cancel)).toMatchObject({ status: 'replaced', ended_height: '5', next_look_at: null });
    });

    it('works on a network with one gas price', async () => {
      const own = await wallet('BinanceSmartChain');
      const first = await own.sent({ recipient: recipientOf('c0de01') });
      const faster = await own.replacement(first, 'speedUp');
      expect(faster.signing.transaction).toMatchObject({ type: 'legacy', gasPrice: expect.any(String) });
      await own.submit(faster);
      await own.broadcast.run();
      expect(await own.read(faster.prepareId)).toMatchObject({ state: 'broadcast' });
    });
  });

  describe('what the network does with a payment', () => {
    it('refuses it at once: the payment is rejected, and its nonce and its bytes are free again', async () => {
      const own = await wallet();
      const payment = await own.sent({ recipient: recipientOf('c0de03') });
      expect(payment).toMatchObject({
        state: 'rejected',
        speedUp: no('SpeedUpNotPossible'),
        cancel: no('PaymentNotCancellable'),
      });
      expect(await codeOf(own.submit({ ...(await own.prepared()), prepareId: payment.prepareId }, '0x02'))).toBe(
        'TransactionMismatch',
      );
      const outcome = own.payments.submit(own.account, 'Base', { prepareId: payment.prepareId }, 'session');
      expect(await codeOf(outcome)).toBe('BroadcastRejected');
      const again = await own.sent({ recipient: recipientOf('c0de03') });
      expect(again.hash).toBe(payment.hash);
      expect(own.count('rejected')).toBe(2);
    });

    it('refuses it and takes the same bytes under another `prepareId`: the first one tells of the second', async () => {
      const own = await wallet();
      own.fake.broadcast = answering(async () => ({ refused: 'invalid' }));
      const refused = await own.sent();
      const outcome = async () => {
        const answer = own.payments.submit(own.account, 'Base', { prepareId: refused.prepareId }, 'session');
        const { code, reason } = (await answer.then(null, (e: HttpException) => e.getResponse())) as Record<
          string,
          string
        >;
        return [code, reason];
      };
      expect(await outcome()).toEqual(['BroadcastRejected', 'evmBroadcastRejected']);
      expect(await own.read(refused.prepareId)).toMatchObject({ state: 'rejected' });
      const again = await own.prepared();
      await own.submit(again);
      // From the moment the same bytes are queued nobody may be told that nothing left the wallet.
      expect(await outcome()).toEqual(['BroadcastRejected', 'evmPaymentInProgress']);
      delete own.fake.broadcast;
      await own.broadcast.run();
      expect((await own.read(again.prepareId)).hash).toBe(refused.hash);
      expect(await own.states()).toEqual(
        expect.arrayContaining([
          [again.prepareId, 'broadcast'],
          [refused.prepareId, 'replaced'],
        ]),
      );
      own.chain.mine(1);
      await own.round();
      expect((await outcome())[0]).toBe('PaymentInBlock');
      await own.mine(EVM_NETWORKS.Base.confirmations);
      expect((await outcome())[0]).toBe('PaymentAlreadyConfirmed');
    });

    it.each([
      ['while the answer that accepted the second one is on its way', [0, 1]],
      ['after that answer is stored', [1, 0]],
    ])('refuses the first of two sends late, %s: the payment is followed', async (_name, order) => {
      const own = await wallet();
      const payment = await own.prepared({ recipient: recipientOf('c0de01') });
      await own.submit(payment);
      const { held, broadcast } = holding();
      own.fake.broadcast = broadcast;
      // The node that took the second one knows the payment from then on, and the one that refused the first one does not.
      let looks = 0;
      const waiting = {
        from: own.key.address,
        to: recipientOf('c0de01'),
        nonce: 0,
        value: 1_000n,
        height: null as null,
      };
      own.fake.transaction = async (hash): Promise<EvmTransactionState | null> =>
        (looks += 1) === 1 ? null : { hash, ...waiting };
      const runs: Promise<unknown>[] = [];
      for (const count of [1, 2]) {
        await makeDue();
        runs.push(own.service().run());
        await pollUntil(() => held.length === count);
      }
      const answers: EvmBroadcastAnswer[] = [{ refused: 'invalid' }, 'accepted'];
      for (const at of order) {
        held[at](answers[at]);
        await runs[at];
        expect(await own.row(payment)).toMatchObject({ status: 'broadcast', sends: 2, ended_at: null });
      }
      // What the later start noted stays, and the payment counts as on its way for everybody.
      expect(await own.row(payment)).toMatchObject({ last_error: null, next_look_at: expect.any(Date) });
      expect(await own.read(payment.prepareId)).toMatchObject({ state: 'broadcast', cancel: POSSIBLE });
      expect(own.count('rejected')).toBe(0);
    });

    it('would revert it: nothing is signed', async () => {
      const own = await wallet();
      expect(await own.prepared({ recipient: recipientOf('c0de08') })).toMatchObject({
        state: 'refused',
        refusal: { code: 'WouldRevert' },
        signing: null,
        fee: null,
      });
      expect(own.metrics.get('wallet_sync_evm_estimates_total', { network: 'Base', result: 'WouldRevert' })).toBe(1);
    });

    it.each([
      ['reverts it', 'c0de04', []],
      ['moves no token although it succeeds', 'c0de06', ['evm token payment without its transfer']],
    ])('%s: the payment is reverted', async (_name, ending, logs) => {
      const own = await wallet();
      const payment = await own.sent({ assetId: 'Base:USDC', recipient: recipientOf(ending) });
      own.chain.mine(1);
      await own.round();
      await own.mine(EVM_NETWORKS.Base.confirmations);
      expect(await own.read(payment.prepareId)).toMatchObject({ state: 'reverted' });
      expect(own.log.messages('warn').filter((message) => message.startsWith('evm token'))).toEqual(logs);
    });

    it('takes it and loses the answer, and shows it: it is sent, and can be sped up and cancelled', async () => {
      const own = await wallet();
      const payment = await own.prepared({ recipient: recipientOf('c0de07') });
      await own.submit(payment);
      expect(await own.waits(payment, LOOK_AGAIN_MS, () => own.broadcast.run())).toBe(true);
      expect(own.count('unanswered')).toBe(1);
      expect(await own.read(payment.prepareId)).toMatchObject({
        state: 'broadcast',
        speedUp: POSSIBLE,
        cancel: POSSIBLE,
      });
      // The start without an answer keeps its time: its bytes can still be on their way.
      expect(await own.row(payment)).toMatchObject({ sends: 1, sending_until: expect.any(Date) });
      await makeDue();
      await own.broadcast.run();
      expect(await own.row(payment)).toMatchObject({ status: 'broadcast', sends: 1 });
      // So the cancellation waits for it, and is sent when that is over.
      const cancel = await own.replacement(payment, 'cancel');
      await own.submit(cancel);
      await own.broadcast.run();
      expect(await own.row(cancel)).toMatchObject({ status: 'queued', sends: 0 });
      await source.query(`UPDATE "evm_outgoing_transaction" SET "sending_until" = NULL`);
      await makeDue();
      await own.broadcast.run();
      expect(await own.row(cancel)).toMatchObject({ status: 'broadcast', sends: 1 });
    });

    it('takes it, loses the answer and does not show it: the payment stays queued and is sent again after a pause', async () => {
      const own = await wallet();
      own.fake.transaction = async () => null;
      const payment = await own.prepared({ recipient: recipientOf('c0de07') });
      await own.submit(payment);
      const since = await clock();
      expect(await own.waits(payment, MIN_BACKOFF_MS, () => own.broadcast.run(), 'next_attempt_at')).toBe(true);
      expect(await own.read(payment.prepareId)).toMatchObject({ state: 'queued' });
      expect(own.count('unanswered')).toBe(1);
      // The job asked to be woken at that moment: what was left of the pause at some time between two reads of the clock.
      const [{ isWoken }] = await source.query(
        `SELECT $2::float BETWEEN extract(epoch FROM "next_attempt_at" - clock_timestamp()) * 1000
           AND extract(epoch FROM "next_attempt_at" - $3::timestamptz) * 1000 AS "isWoken"
         FROM "evm_outgoing_transaction" WHERE "prepare_id" = $1`,
        [payment.prepareId, own.wakes.broadcast.at(-1), since],
      );
      expect(isWoken).toBe(true);
      // A run before that leaves it alone.
      await source.query(`UPDATE "evm_outgoing_transaction" SET "next_attempt_at" = now() + interval '1 hour'`);
      await own.broadcast.run();
      expect(await own.row(payment)).toMatchObject({ attempts: 1, status: 'queued' });
      await makeDue();
      await own.broadcast.run();
      expect(await own.row(payment)).toMatchObject({ attempts: 2, status: 'broadcast', last_error: null });
    });

    it('takes it and loses the answer, and mines it: the block is enough', async () => {
      const own = await wallet();
      const payment = await own.sent({ recipient: recipientOf('c0de07') });
      own.chain.mine(1);
      await own.round();
      expect(await own.read(payment.prepareId)).toMatchObject({ state: 'broadcast', confirmations: 1 });
      expect(own.count('mined')).toBe(1);
    });

    it('drops it: the same bytes are sent again', async () => {
      const own = await wallet();
      const payment = await own.sent({ recipient: recipientOf('c0de02') });
      await own.mine(1);
      expect(own.chain.pending(payment.hash)).toBeUndefined();
      expect(own.count('sentAgain')).toBe(0);
      await makeDue();
      expect(await own.waits(payment, LOOK_AGAIN_MS, () => own.broadcast.run())).toBe(true);
      expect(own.count('sentAgain')).toBe(1);
      expect(own.chain.pending(payment.hash)).toBeDefined();
      own.chain.mine(1);
      await own.round();
      expect(await own.read(payment.prepareId)).toMatchObject({ confirmations: 1 });
    });

    it('lets it wait: it is looked for and not sent again', async () => {
      const own = await wallet();
      await own.sent({ recipient: recipientOf('c0de01') });
      await makeDue();
      await own.broadcast.run();
      expect(own.count('sentAgain')).toBe(0);
    });

    it('replaces its block: it is followed to the new one', async () => {
      const own = await wallet();
      const payment = await own.sent({ recipient: recipientOf('c0de05') });
      own.chain.mine(1);
      await own.round();
      expect(await own.read(payment.prepareId)).toMatchObject({ confirmations: 1 });
      own.chain.mine(2);
      await own.head.run();
      await own.takeBack();
      expect(await own.row(payment)).toMatchObject({ status: 'broadcast', height: null });
      await own.broadcast.run();
      own.chain.mine(1);
      await own.round();
      await own.mine(EVM_NETWORKS.Base.confirmations);
      expect(await own.read(payment.prepareId)).toMatchObject({ state: 'confirmed' });
    });

    it('takes back a block of confirmed depth: a payment that had ended is open again', async () => {
      const own = await wallet();
      const payment = await own.sent();
      own.chain.mine(1);
      await own.round();
      const { confirmations } = EVM_NETWORKS.Base;
      await own.mine(confirmations);
      expect(await own.read(payment.prepareId)).toMatchObject({ state: 'confirmed' });
      own.chain.reorg(confirmations + 2);
      own.chain.mine(1);
      await own.head.run();
      await own.takeBack();
      expect(await own.row(payment)).toMatchObject({ status: 'broadcast', height: null, ended_at: null });
    });

    it('takes back a block of confirmed depth with a cancellation: every version is open again', async () => {
      const own = await wallet();
      const first = await own.sent({ recipient: recipientOf('c0de01') });
      const cancel = await own.replacement(first, 'cancel');
      await own.submit(cancel);
      await own.broadcast.run();
      own.chain.mine(1);
      await own.round();
      const { confirmations } = EVM_NETWORKS.Base;
      await own.mine(confirmations);
      expect(await own.row(cancel)).toMatchObject({ status: 'confirmed' });
      expect(await own.row(first)).toMatchObject({
        ...{ status: 'replaced', height: null },
        ...{ next_attempt_at: null, next_look_at: null },
      });
      own.chain.reorg(confirmations + 2);
      own.chain.mine(1);
      await own.head.run();
      await own.takeBack();
      const open = { status: 'broadcast', height: null as null, ended_height: null as null, ended_at: null as null };
      for (const version of [first, cancel]) {
        expect(await own.row(version)).toMatchObject({ ...open, next_look_at: expect.any(Date) });
      }
      // Whichever of them is mined now is found and decides, and until then the customer can cancel again.
      expect(await own.read(first.prepareId)).toMatchObject({ state: 'broadcast', cancel: POSSIBLE });
    });
  });

  describe('a payment a reorg took something of, until its versions are written', () => {
    /** A payment that a cancellation has replaced at the confirmed depth, and the reorg of that block: only the head. */
    async function reorganised() {
      const own = await wallet();
      const first = await own.sent({ recipient: recipientOf('c0de01') });
      const cancel = await own.replacement(first, 'cancel');
      await own.submit(cancel);
      await own.broadcast.run();
      own.chain.mine(1);
      await own.round();
      await own.mine(EVM_NETWORKS.Base.confirmations);
      expect(await own.row(cancel)).toMatchObject({ status: 'confirmed' });
      own.chain.reorg(EVM_NETWORKS.Base.confirmations + 2, { drop: true });
      own.chain.mine(1);
      await own.head.run();
      const marks = () => source.query(`SELECT "nonce" FROM "${EVM_ROLL_BACK_TABLE}"`);
      expect(await marks()).toHaveLength(1);
      // Nothing of the versions is written yet.
      expect(await own.row(first)).toMatchObject({ status: 'replaced' });
      return { ...own, first, cancel, marks };
    }

    it('is answered from the head on as it is after the roll-back, with its nonce and its funds held', async () => {
      const own = await reorganised();
      const funds = () => new EvmPaymentTransaction(source, 'Base', own.key.address).funds();
      const answers = async () => ({
        outgoing: await own.payments.outgoing(own.account, 'Base'),
        each: [await own.read(own.first.prepareId), await own.read(own.cancel.prepareId)],
        funds: fundsText(await funds()),
      });
      const waiting = await answers();
      expect(waiting.each).toMatchObject([
        { state: 'broadcast', cancel: POSSIBLE },
        { state: 'broadcast', cancel: no('AlreadyCancelling') },
      ]);
      // Both versions are held, and the balance, which was read in a block that is gone, is none until the next read.
      const { open, unread } = await funds();
      expect([open.map(({ nonce }) => nonce), unread.has('Base:ETH')]).toEqual([[0n, 0n], true]);
      await own.takeBack();
      expect(await own.marks()).toEqual([]);
      expect(await answers()).toEqual(waiting);
    });

    it('is neither sent nor ended by what its rows say, and is taken back by whoever writes it first', async () => {
      const own = await reorganised();
      const head = await own.real.block(own.chain.height());
      const { id, nonce, from, hash } = await own.row(own.cancel);
      const version = { id, nonce, from, hash } as Parameters<typeof own.store.startSend>[1];
      expect(await own.store.nextStep('Base', version)).toBe('follow');
      expect(await own.store.startSend('Base', version)).toBeNull();
      expect(await own.store.followBlocks('Base', head, head.height)).toBe(false);
      await source.query(`UPDATE "evm_outgoing_transaction" SET "next_look_at" = now() - interval '1 second'`);
      expect(await own.store.takeDue('Base', head, head.height, 0, 10)).toEqual([]);
      expect(await own.store.pendingLooks('Base', head.height)).toMatchObject({ nextMs: null });
      // Its block on the new chain: what a part writes afterwards does not take it back.
      const block = { height: head.height, hash: head.hash, provenBelow: head.hash };
      expect(await own.store.saveHeight('Base', head, version, { hash, block })).toBeGreaterThan(0);
      expect(await own.marks()).toEqual([]);
      await own.takeBack();
      expect(await own.row(own.cancel)).toMatchObject({ status: 'broadcast', height: String(head.height) });
      expect(await own.row(own.first)).toMatchObject({ status: 'broadcast', ended_height: null });
    });

    it('is taken back by the next service when this one stops right after the head', async () => {
      const own = await reorganised();
      await own.service().run();
      expect(await own.marks()).toEqual([]);
      // Nobody has it on the new chain: the newest version is sent again, and the one it replaces is not.
      expect(own.chain.pending((await own.row(own.cancel)).hash)).toBeDefined();
      expect(await own.row(own.first)).toMatchObject({ status: 'broadcast', height: null, ended_at: null });
    });

    it('is open and told before the head is stored, and once more after what the old head still brought', async () => {
      const own = await wallet();
      const payment = await own.sent({ recipient: recipientOf('c0de01') });
      const fork = await own.real.block(own.chain.height());
      own.chain.mine(1);
      await own.head.run();
      const head = await own.real.block(own.chain.height());
      const { id, nonce, from, hash } = await own.row(payment);
      const version = { id, nonce, from, hash } as Parameters<typeof own.store.saveHeight>[2];
      const block = { height: head.height, hash: head.hash, provenBelow: head.hash };
      const save = () => own.store.saveHeight('Base', head, version, { hash, block });
      await save();
      expect(await own.read(payment.prepareId)).toMatchObject({ cancel: no('PaymentInBlock') });
      const { address } = own.key;
      await source.query(`UPDATE "evm_address" SET "synced_height" = $1`, [head.height]);
      const runner = source.createQueryRunner();
      await runner.startTransaction();
      await runner.query(`SELECT 1 FROM "evm_address" WHERE "address" = $1 FOR UPDATE`, [address]);
      let isStored = false;
      try {
        // Between the two transactions of the head the old one brings the block again, and the payment is taken back for it.
        const store = new EvmStore({
          query: (sql, params) => db.query(sql, params),
          transaction: async (work) => {
            const answer = await db.transaction(work);
            if (!isStored) {
              isStored = true;
              expect(await own.read(payment.prepareId)).toMatchObject({ state: 'broadcast', cancel: POSSIBLE });
              await save();
              expect(await own.read(payment.prepareId)).toMatchObject({ cancel: no('PaymentInBlock') });
            }
            return answer;
          },
        });
        const reorg = store.saveHead('Base', 1n, fork, { forkHeight: fork.height, anchor: null });
        await blocked(1);
        await runner.commitTransaction();
        await reorg;
      } finally {
        await runner.release();
      }
      expect(await own.read(payment.prepareId)).toMatchObject({ state: 'broadcast', cancel: POSSIBLE });
      await own.takeBack();
      expect(await own.row(payment)).toMatchObject({ status: 'broadcast', height: null });
    });

    it('keeps the lowest block when a second reorg comes before the first one is written', async () => {
      await reorganised();
      const before = await source.query(`SELECT "fork_height"::integer AS "fork" FROM "${EVM_ROLL_BACK_TABLE}"`);
      await db.transaction((tx) => markRollBack(tx, 'Base', before[0].fork + 1));
      expect(await source.query(`SELECT "fork_height"::integer AS "fork" FROM "${EVM_ROLL_BACK_TABLE}"`)).toEqual(
        before,
      );
      await db.transaction((tx) => markRollBack(tx, 'Base', before[0].fork - 1));
      expect(await source.query(`SELECT "fork_height"::integer AS "fork" FROM "${EVM_ROLL_BACK_TABLE}"`)).toEqual([
        { fork: before[0].fork - 1 },
      ]);
    });
  });

  describe('a payment whose nonce another transaction used', () => {
    /** A payment that waits, and one of another device of the same seed that replaces it. */
    async function overtaken() {
      const own = await wallet();
      const payment = await own.sent({ recipient: recipientOf('c0de01') });
      const foreign = own.key.sign('Base', { to: TO, value: 1n, nonce: 0 });
      own.chain.submit(foreign);
      own.chain.mine(1);
      await own.round();
      await makeDue();
      return { ...own, payment };
    }

    /** A payment in a block of confirmed depth the node has the nonce of, but neither the receipt nor the transaction. */
    async function hidden() {
      const own = await wallet();
      const payment = await own.sent();
      own.chain.lagReceipts(1_000);
      own.fake.transaction = async () => null;
      // Nobody has followed it yet: the nonce of these blocks alone would give it its block.
      own.chain.mine(EVM_NETWORKS.Base.confirmations + 1);
      await own.head.run();
      await makeDue();
      return { ...own, payment, height: String(own.chain.mined(payment.hash).height) };
    }

    it('is replaced once that transaction is proven at the confirmed depth, and not looked for anymore', async () => {
      const own = await overtaken();
      await own.broadcast.run();
      // A reorg can still turn it around. The used nonce says that nothing has to be sent again.
      expect(await own.read(own.payment.prepareId)).toMatchObject({
        state: 'broadcast',
        speedUp: no('PaymentBeingChecked'),
        cancel: no('PaymentBeingChecked'),
      });
      expect(own.count('sentAgain')).toBe(0);
      // Its next look is a minute away: the head that gives the used nonce the confirmed depth starts the check.
      own.chain.mine(EVM_NETWORKS.Base.confirmations);
      await own.head.run();
      await own.broadcast.run();
      expect(await own.read(own.payment.prepareId)).toMatchObject({
        state: 'replaced',
        speedUp: no('SpeedUpNotPossible'),
        cancel: no('PaymentNotCancellable'),
      });
      expect(own.count('replaced')).toBe(1);
      expect(await own.row(own.payment)).toMatchObject({
        ended_height: expect.any(String),
        next_attempt_at: null,
        next_look_at: null,
      });
    });

    it('stays live and reserved for as long as nobody proves what used the nonce, and ends with that proof', async () => {
      const own = await overtaken();
      const reserved = await reservedOf(own);
      expect(reserved).toBeGreaterThan(0n);
      // The chain counts the nonce far below the confirmed depth and has no receipt; the node does not show the block.
      own.fake.nonceUser = async () => null;
      own.chain.mine(EVM_NETWORKS.Base.confirmations + 5);
      await own.head.run();
      await source.query(`UPDATE "evm_outgoing_transaction" SET "created_at" = now() - interval '30 days'`);
      for (let look = 0; look < 3; look += 1) {
        await makeDue();
        await own.broadcast.run();
        expect(await own.row(own.payment)).toMatchObject({ status: 'broadcast', ended_at: null, ended_height: null });
      }
      expect(await reservedOf(own)).toBe(reserved);
      expect(await own.read(own.payment.prepareId)).toMatchObject({
        state: 'broadcast',
        speedUp: no('PaymentBeingChecked'),
        cancel: no('PaymentBeingChecked'),
      });
      expect(['replaced', 'sentAgain'].map(own.count)).toEqual([0, 0]);
      delete own.fake.nonceUser;
      await makeDue();
      await own.broadcast.run();
      expect(await own.row(own.payment)).toMatchObject({ status: 'replaced', ended_height: expect.any(String) });
    });

    it('gets no block from the history alone, whose row no head proves', async () => {
      const own = await wallet();
      const payment = await own.sent({ recipient: recipientOf('c0de01') });
      const height = own.chain.height();
      const { hash } = await own.real.block(height);
      // The history names the payment in a block that is a checkpoint of the head, and no node has a receipt of it there.
      await source.query(
        `INSERT INTO "evm_block" ("network_id", "height", "hash") VALUES ('Base', $1, $2) ON CONFLICT DO NOTHING`,
        [height, hash],
      );
      await source.query(
        `INSERT INTO "evm_transaction" ("network_id", "hash", "height", "block_time", "from", "to", "success", "fee", "l1_fee")
         VALUES ('Base', $1, $2, now(), $3, $4, true, 1, 0)`,
        [payment.hash, height, own.key.address, recipientOf('c0de01')],
      );
      await own.mine(1);
      expect(await own.row(payment)).toMatchObject({ status: 'broadcast', height: null });
      await own.mine(EVM_NETWORKS.Base.confirmations);
      await makeDue();
      await own.broadcast.run();
      expect(await own.row(payment)).toMatchObject({ status: 'broadcast', height: null, ended_at: null });
      expect(['mined', 'confirmed', 'replaced'].map(own.count)).toEqual([0, 0, 0]);
    });

    it('is replaced too while no node answers what it is sent: the account can pay again', async () => {
      const own = await wallet();
      own.fake.broadcast = answering(unavailable);
      const payment = await own.sent({ recipient: recipientOf('c0de01') });
      expect(payment).toMatchObject({ state: 'queued' });
      own.chain.submit(own.key.sign('Base', { to: TO, value: 1n, nonce: 0 }));
      own.chain.mine(1);
      await own.round();
      await makeDue();
      await own.broadcast.run();
      // Its nonce is used, but a reorg can still turn it around.
      expect(await own.row(payment)).toMatchObject({ status: 'queued' });
      expect(await codeOf(own.ask())).toBe('PaymentUnresolved');
      // Its next attempt is seconds away: the head that gives the used nonce the confirmed depth starts it.
      own.chain.mine(EVM_NETWORKS.Base.confirmations);
      await own.head.run();
      await own.broadcast.run();
      expect(await own.row(payment)).toMatchObject({ status: 'replaced', ended_height: expect.any(String) });
      expect(own.count('replaced')).toBe(1);
      await own.round();
      expect(await codeOf(own.ask())).toBe('ok');
    });

    it('is itself what used it, and is never given up while its receipt is missing', async () => {
      const own = await hidden();
      // First not even its block is there, then the block that has it, and last its receipt.
      own.fake.nonceUser = async () => null;
      await own.broadcast.run();
      expect(await own.row(own.payment)).toMatchObject({ status: 'broadcast', height: null, ended_at: null });
      delete own.fake.nonceUser;
      await makeDue();
      await own.broadcast.run();
      expect(await own.row(own.payment)).toMatchObject({ status: 'broadcast', height: own.height, ended_at: null });
      own.chain.lagReceipts(0);
      await makeDue();
      await own.broadcast.run();
      expect(await own.read(own.payment.prepareId)).toMatchObject({ state: 'confirmed' });
      expect(['mined', 'confirmed', 'replaced'].map(own.count)).toEqual([1, 1, 0]);
    });

    it('is not replaced while a version of it has a receipt', async () => {
      const own = await hidden();
      own.chain.lagReceipts(0);
      let asked = 0;
      // The node has the nonce first and the receipt a moment later.
      own.fake.receipt = async (hash) => ((asked += 1) === 1 ? null : own.real.receipt(hash));
      await own.broadcast.run();
      expect(own.count('replaced')).toBe(0);
      expect(await own.row(own.payment)).toMatchObject({ status: 'confirmed', height: own.height });
    });

    it('is not replaced by a receipt of a block the head has not reached', async () => {
      const own = await hidden();
      own.chain.lagReceipts(0);
      let asked = 0;
      own.fake.receipt = async (hash) => {
        asked += 1;
        return asked === 1 ? null : { ...(await own.real.receipt(hash)), height: own.chain.height() + 1 };
      };
      expect(await own.waits(own.payment, MIN_BACKOFF_MS, () => own.broadcast.run())).toBe(true);
      expect(own.count('replaced')).toBe(0);
      await makeDue();
      expect(await own.waits(own.payment, MIN_BACKOFF_MS, () => own.broadcast.run())).toBe(true);
      expect(await own.row(own.payment)).toMatchObject({ status: 'broadcast', height: null });
    });

    it('is open again after a reorg took the block that decided it', async () => {
      const own = await overtaken();
      const { confirmations } = EVM_NETWORKS.Base;
      own.chain.mine(confirmations);
      await own.head.run();
      await own.broadcast.run();
      expect(await own.row(own.payment)).toMatchObject({ status: 'replaced', ended_height: expect.any(String) });
      own.chain.reorg(confirmations + 2);
      own.chain.mine(1);
      await own.head.run();
      await own.takeBack();
      expect(await own.row(own.payment)).toMatchObject({ status: 'broadcast', ended_height: null, ended_at: null });
    });

    it('is replaced when the nonce passed in a block that no version of it is in, and releases what it took', async () => {
      const own = await passed();
      expect(await reservedOf(own)).toBeGreaterThan(0n);
      expect(await own.read(own.payment.prepareId)).toMatchObject({
        state: 'broadcast',
        speedUp: no('PaymentBeingChecked'),
        cancel: no('PaymentBeingChecked'),
      });
      await own.broadcast.run();
      expect(await own.row(own.payment)).toMatchObject({ status: 'replaced', height: null, ended_height: own.height });
      expect(await own.read(own.payment.prepareId)).toMatchObject({
        state: 'replaced',
        speedUp: no('SpeedUpNotPossible'),
        cancel: no('PaymentNotCancellable'),
      });
      expect(await reservedOf(own)).toBe(0n);
      expect(own.count('replaced')).toBe(1);
      await own.round();
      expect(await codeOf(own.ask())).toBe('ok');
    });

    it('is replaced too when it waited behind an earlier nonce and both passed in one block', async () => {
      const own = await wallet();
      const payments = [await own.sent({ recipient: recipientOf('c0de01') }), await own.sent()];
      expect([(await own.row(payments[0])).nonce, (await own.row(payments[1])).nonce]).toEqual(['0', '1']);
      // Two contract creations by delegated code: below the block the nonce is that of the first payment alone.
      own.chain.createContract(own.key.address);
      own.chain.createContract(own.key.address);
      own.chain.mine(1);
      payments.forEach(({ hash }) => own.chain.forget(hash));
      const height = String(own.chain.height());
      await own.round();
      own.chain.mine(EVM_NETWORKS.Base.confirmations);
      await own.head.run();
      await own.broadcast.run();
      for (const payment of payments) {
        expect(await own.row(payment)).toMatchObject({ status: 'replaced', ended_height: height });
      }
      expect(await reservedOf(own)).toBe(0n);
    });

    it('stays reserved while that block is read in part, and ends with the rest of it', async () => {
      const own = await passed();
      const reserved = await reservedOf(own);
      own.fake.nonceUser = async (height, address, nonce, skip = 0) => ({
        ...(await own.real.nonceUser(height, address, nonce, skip)),
        next: skip + 1,
      });
      for (let look = 0; look < 3; look += 1) {
        await makeDue();
        await own.broadcast.run();
        expect(await own.row(own.payment)).toMatchObject({ status: 'broadcast', ended_at: null, ended_height: null });
        expect(await own.read(own.payment.prepareId)).toMatchObject({ cancel: no('PaymentBeingChecked') });
      }
      expect(own.count('sentAgain')).toBe(0);
      expect(await reservedOf(own)).toBe(reserved);
      delete own.fake.nonceUser;
      await makeDue();
      await own.broadcast.run();
      expect(await own.row(own.payment)).toMatchObject({ status: 'replaced', ended_height: own.height });
    });

    it('is mined and not replaced when that block holds it, also where nothing says that it used the nonce', async () => {
      const own = await hidden();
      own.fake.nonceUser = async (...query) => ({ ...(await own.real.nonceUser(...query)), user: null });
      await own.broadcast.run();
      expect(await own.row(own.payment)).toMatchObject({ status: 'broadcast', height: own.height, ended_at: null });
      expect(['mined', 'replaced'].map(own.count)).toEqual([1, 0]);
    });

    it('is open and reserved again after a reorg took the block in which the nonce passed', async () => {
      const own = await passed();
      const reserved = await reservedOf(own);
      await own.broadcast.run();
      expect(await own.row(own.payment)).toMatchObject({ status: 'replaced' });
      own.chain.reorg(EVM_NETWORKS.Base.confirmations + 2, { drop: true });
      own.chain.mine(1);
      await own.head.run();
      await own.takeBack();
      const open = { status: 'broadcast', ended_height: null as null, ended_at: null as null };
      expect(await own.row(own.payment)).toMatchObject({ ...open, next_look_at: expect.any(Date) });
      // The balances count as unread until the address is read again.
      await own.round();
      // That read takes the note of the used nonce back too.
      expect(await own.row(own.payment)).toMatchObject({ ...open, nonce_height: null });
      expect(await reservedOf(own)).toBe(reserved);
    });
  });

  // Every wake-up of the follower in docs/sync-service.md, with the next look a moment and nearly a minute away: the
  // payment it is about is taken up in the very run it starts, whatever time was planned.
  describe.each([4_000, 50_000])('news of a payment whose next look is %i ms away', (planned) => {
    const plan = () =>
      source.query(
        `UPDATE "evm_outgoing_transaction" SET "next_look_at" = clock_timestamp() + $1::float * interval '1 millisecond'
         WHERE "next_look_at" IS NOT NULL`,
        [planned],
      );
    /** The history names the payment in this block, as a look at the index and a batch of the history store it. */
    const name = (hash: string, height: number, from: Hex) =>
      source.query(
        `INSERT INTO "evm_transaction" ("network_id", "hash", "height", "block_time", "from", "to", "success", "fee", "l1_fee")
         VALUES ('Base', $1, $2, now(), $3, $4, true, 1, 0)`,
        [hash, height, from, TO],
      );
    const minedAt = (own: Awaited<ReturnType<typeof wallet>>, { hash }: EvmPayment) =>
      String(own.chain.mined(hash).height);

    it('is taken up with the read of its address, and told of', async () => {
      const own = await wallet();
      const payment = await own.sent();
      own.chain.mine(1);
      await plan();
      await own.round();
      expect(await own.row(payment)).toMatchObject({ height: minedAt(own, payment) });
      expect(await own.read(payment.prepareId)).toMatchObject({ state: 'broadcast', confirmations: 1 });
    });

    it('is taken up with a row of the index or of the history', async () => {
      const own = await wallet();
      const payment = await own.sent();
      own.chain.mine(1);
      await own.head.run();
      await plan();
      await name(payment.hash, own.chain.height(), own.key.address);
      await own.broadcast.follow();
      expect(await own.row(payment)).toMatchObject({ height: minedAt(own, payment) });
    });

    it('is taken up with the head that reaches the block a node named for it', async () => {
      const own = await wallet();
      const payment = await own.sent();
      own.chain.mine(1);
      // The node is a block ahead of the head.
      await makeDue();
      await own.broadcast.follow();
      expect(await own.row(payment)).toMatchObject({ height: null, ahead_height: minedAt(own, payment) });
      await plan();
      await own.head.run();
      await own.broadcast.follow();
      expect(await own.row(payment)).toMatchObject({ height: minedAt(own, payment) });
    });

    it('is taken up with the head that gives its used nonce the confirmed depth', async () => {
      const own = await wallet();
      const payment = await own.sent({ recipient: recipientOf('c0de01') });
      own.chain.submit(own.key.sign('Base', { to: TO, value: 1n, nonce: 0 }));
      own.chain.mine(1);
      await own.round();
      own.chain.mine(EVM_NETWORKS.Base.confirmations);
      await plan();
      await own.head.run();
      await own.broadcast.follow();
      expect(await own.row(payment)).toMatchObject({ status: 'replaced' });
    });

    it('is taken up with the head that gives the depth to a nonce that passed without a transaction', async () => {
      const own = await wallet();
      const payment = await own.sent({ recipient: recipientOf('c0de01') });
      own.chain.createContract(own.key.address);
      own.chain.mine(1);
      own.chain.forget(payment.hash);
      const height = own.chain.height();
      await own.round();
      expect(await own.row(payment)).toMatchObject({ status: 'broadcast', nonce_height: String(height) });
      // One block before the confirmed depth nothing is decided, and with it the head alone decides.
      for (const [blocks, status] of [
        [EVM_NETWORKS.Base.confirmations - 2, 'broadcast'],
        [1, 'replaced'],
      ] as const) {
        own.chain.mine(blocks);
        await plan();
        await own.head.run();
        await own.broadcast.follow();
        expect(await own.row(payment)).toMatchObject({ status });
      }
      expect(await own.row(payment)).toMatchObject({ ended_height: String(height) });
    });

    it('is taken up with the head alone where no read of the address has news of its nonce', async () => {
      const own = await wallet();
      const payment = await own.sent({ recipient: recipientOf('c0de01') });
      // Delegated code created a contract; the address is not read, as when nothing of it moves.
      own.chain.createContract(own.key.address);
      own.chain.mine(1);
      own.chain.forget(payment.hash);
      const height = String(own.chain.height());
      await plan();
      await own.head.run();
      await own.broadcast.follow();
      expect(await own.row(payment)).toMatchObject({ status: 'broadcast', nonce_height: height });
      expect(await own.read(payment.prepareId)).toMatchObject({ cancel: no('PaymentBeingChecked') });
      for (const [blocks, status] of [
        [EVM_NETWORKS.Base.confirmations - 2, 'broadcast'],
        [1, 'replaced'],
      ] as const) {
        own.chain.mine(blocks);
        await plan();
        await own.head.run();
        await own.broadcast.follow();
        expect(await own.row(payment)).toMatchObject({ status });
      }
      expect(await own.row(payment)).toMatchObject({ ended_height: height });
      // The heads told of it, not the safety net.
      expect(own.metrics.get('wallet_sync_evm_payment_event_gaps_total', { network: 'Base' })).toBeUndefined();
    });

    it('is taken up with the reorg that took its block', async () => {
      const own = await wallet();
      const payment = await own.sent();
      own.chain.mine(1);
      await own.round();
      const before = minedAt(own, payment);
      await plan();
      own.chain.reorg(1);
      own.chain.mine(1);
      await own.head.run();
      await own.broadcast.follow();
      const after = minedAt(own, payment);
      expect(after).not.toBe(before);
      expect(await own.row(payment)).toMatchObject({ height: after });
    });

    it('is taken up with its nonce on the new chain when a reorg put it in the place of what had used that', async () => {
      const own = await wallet();
      const payment = await own.sent();
      own.chain.forget(payment.hash);
      own.chain.submit(own.key.sign('Base', { to: TO, value: 1n, nonce: 0 }));
      own.chain.mine(1);
      await own.round();
      // The other transaction explains the nonce, which cannot decide the payment yet.
      expect(await own.row(payment)).toMatchObject({ height: null, nonce_height: String(own.chain.height()) });
      own.chain.reorg(1, { drop: true });
      await own.head.run();
      await own.takeBack();
      expect(await own.row(payment)).toMatchObject({ nonce_height: null, is_told: true });
      // Nobody has it on the new chain, so it is sent again; the address is not read from here on.
      await own.broadcast.run();
      expect(own.chain.pending(payment.hash)).toBeDefined();
      own.chain.mine(1);
      await plan();
      await own.head.run();
      await own.broadcast.follow();
      expect(await own.row(payment)).toMatchObject({ height: minedAt(own, payment) });
      expect(own.metrics.get('wallet_sync_evm_payment_event_gaps_total', { network: 'Base' })).toBeUndefined();
    });

    it('is taken up when the history names it again at the same height after a reorg, and only once each time', async () => {
      const own = await wallet();
      const payment = await own.sent();
      const head = await own.real.block(own.chain.height());
      /** Whether its look was moved up, however long anything here takes. */
      const isDue = async () => {
        await plan();
        const before = (await own.row(payment)).next_look_at;
        await own.store.followBlocks('Base', head, head.height - 10);
        return (await own.row(payment)).next_look_at < before;
      };
      expect(await isDue()).toBe(false);
      await name(payment.hash, head.height, own.key.address);
      expect(await isDue()).toBe(true);
      // While the node has no receipt of it, it keeps its pause.
      expect(await isDue()).toBe(false);
      await db.transaction((tx) => markRollBack(tx, 'Base', head.height - 1));
      await own.takeBack();
      expect(await isDue()).toBe(true);
      expect(await isDue()).toBe(false);
    });

    it('is taken up with the send a node did not answer', async () => {
      const own = await wallet();
      own.fake.broadcast = answering(unavailable);
      const payment = await own.sent();
      expect(await own.row(payment)).toMatchObject({ status: 'queued', next_look_at: expect.any(Date) });
      delete own.fake.broadcast;
      await plan();
      await own.end(payment, `"next_attempt_at" = now() - interval '1 second'`);
      // The node takes the bytes, and the answer is lost.
      own.chain.choose(payment.hash, 'answerLost');
      await own.broadcast.run();
      expect(await own.row(payment)).toMatchObject({ status: 'broadcast', sends: 2 });
      expect(own.count('unanswered')).toBe(2);
    });
  });

  describe('a provider that answers badly', () => {
    it('keeps a payment alive after an attempt without an answer, whatever the next one says', async () => {
      const own = await wallet();
      own.fake.broadcast = answering(unavailable);
      const payment = await own.sent();
      for (const pause of [10_000, 20_000]) {
        await makeDue();
        expect(await own.waits(payment, pause, () => own.broadcast.run(), 'next_attempt_at')).toBe(true);
      }
      own.fake.broadcast = answering(async () => ({ refused: 'invalid' }));
      await makeDue();
      await own.broadcast.run();
      // A node can have taken one of the attempts nobody answered. So it is looked for in the same run, and as no node
      // knows it, sent once more: a fifth start, which is no attempt. The reason of that refusal is kept too.
      expect(await own.row(payment)).toMatchObject({
        status: 'broadcast',
        last_error: 'invalid',
        attempts: 4,
        sends: 5,
      });
      expect(own.count('sentAgain')).toBe(1);
    });

    it('keeps a payment whose nonce was used already at the first attempt: it can be this very one', async () => {
      const own = await wallet();
      own.fake.broadcast = answering(async () => ({ refused: 'nonceTooLow' }));
      expect(await own.sent()).toMatchObject({ state: 'broadcast' });
    });

    it('counts no attempt without budget, ends the run and comes back after a pause', async () => {
      const own = await wallet();
      own.fake.broadcast = noBudget;
      const payment = await own.prepared();
      await own.submit(payment);
      expect(await own.waits(payment, MIN_BACKOFF_MS, () => own.broadcast.run(), 'next_attempt_at')).toBe(true);
      expect(await own.row(payment)).toMatchObject({ status: 'queued', attempts: 0, sends: 0 });
      expect(own.metrics.get('wallet_sync_evm_budget_stops_total', { network: 'Base' })).toBe(1);
      expect(own.wakes.broadcast.at(-1)).toBeGreaterThan(0);
      delete own.fake.broadcast;
      await makeDue();
      own.fake.receipt = noBudget;
      await own.broadcast.run();
      expect(await own.read(payment.prepareId)).toMatchObject({ state: 'broadcast' });
      await makeDue();
      await own.broadcast.run();
      expect(own.metrics.get('wallet_sync_evm_budget_stops_total', { network: 'Base' })).toBe(2);
    });

    it('asks again when it does not answer a look, and fails on a defect', async () => {
      const own = await wallet();
      const payment = await own.sent();
      own.fake.receipt = unavailable;
      await makeDue();
      expect(await own.waits(payment, MIN_BACKOFF_MS, () => own.broadcast.run())).toBe(true);
      expect(own.log.messages('warn')).toContain('evm payment not looked for');
      const defect = async () => Promise.reject(new Error('a defect'));
      own.fake.receipt = defect;
      await makeDue();
      await expect(own.broadcast.run()).rejects.toThrow('a defect');
      delete own.fake.receipt;
      own.fake.broadcast = defect;
      await own.submit(await own.prepared());
      await expect(own.broadcast.run()).rejects.toThrow('a defect');
    });

    it('waits for a receipt that lags behind, before and at the confirmed depth', async () => {
      const own = await wallet();
      const payment = await own.sent();
      own.chain.lagReceipts(1_000);
      await own.mine(1);
      await makeDue();
      await own.broadcast.run();
      // The block itself shows the payment; what became of it only the receipt says.
      const { height } = own.chain.mined(payment.hash);
      expect(await own.row(payment)).toMatchObject({ status: 'broadcast', height: String(height) });
      expect(own.count('sentAgain')).toBe(0);
      await makeDue();
      await own.mine(EVM_NETWORKS.Base.confirmations);
      expect(own.log.messages('warn')).toContain('evm receipt of a payment not read');
      own.fake.receipt = unavailable;
      await makeDue();
      await own.broadcast.run();
      expect(await own.read(payment.prepareId)).toMatchObject({ state: 'broadcast' });
      // The receipt names a later block than the one that was stored: that one counts.
      own.chain.lagReceipts(0);
      const receipt = await own.real.receipt(payment.hash);
      const later = await own.real.block(own.chain.height());
      own.fake.receipt = async () => ({ ...receipt, height: later.height, blockHash: later.hash });
      await makeDue();
      await own.broadcast.run();
      expect(await own.row(payment)).toMatchObject({ status: 'broadcast', height: String(later.height) });
      own.fake.receipt = async () => Promise.reject(new Error('a defect'));
      await source.query(`UPDATE "evm_outgoing_transaction" SET "height" = $1`, [height]);
      await makeDue();
      await expect(own.broadcast.run()).rejects.toThrow('a defect');
      delete own.fake.receipt;
      // A reorg took the head while it was decided: it is decided later.
      jest.spyOn(own.store, 'end').mockResolvedValueOnce(false);
      await makeDue();
      await own.broadcast.run();
      expect(own.count('confirmed')).toBe(0);
      await makeDue();
      await own.broadcast.run();
      expect(own.count('confirmed')).toBe(1);
    });

    it.each<[string, (receipt: EvmReceipt) => EvmReceipt]>([
      ['of another transaction', (receipt) => ({ ...receipt, hash: `0x${'cd'.repeat(32)}` })],
      ['of another sender', (receipt) => ({ ...receipt, from: `0x${'cd'.repeat(20)}` })],
      ['with another target', (receipt) => ({ ...receipt, to: `0x${'cd'.repeat(20)}` })],
      ['without a target', (receipt) => ({ ...receipt, to: null })],
      ['in a block that is not on the chain', (receipt) => ({ ...receipt, blockHash: `0x${'cd'.repeat(32)}` })],
    ])('decides nothing by a receipt %s', async (_name, wrong) => {
      const own = await wallet();
      const payment = await own.sent();
      const notes = () => own.log.messages('warn').filter((message) => message === 'evm payment not looked for').length;
      own.fake.receipt = async (hash) => wrong(await own.real.receipt(hash));
      // While it is looked for, which the used nonce starts: neither its block nor, although that is used, its replacement.
      await own.mine(EVM_NETWORKS.Base.confirmations);
      expect(await own.row(payment)).toMatchObject({ status: 'broadcast', height: null });
      expect(notes()).toBe(1);
      // At the confirmed depth: no end.
      await own.end(payment, `"height" = ${own.chain.mined(payment.hash).height}`);
      await makeDue();
      await own.broadcast.run();
      expect(await own.row(payment)).toMatchObject({ status: 'broadcast', ended_at: null });
      expect(notes()).toBe(2);
      delete own.fake.receipt;
      await makeDue();
      await own.broadcast.run();
      expect(await own.row(payment)).toMatchObject({ status: 'confirmed' });
      expect(['confirmed', 'reverted', 'replaced'].map(own.count)).toEqual([1, 0, 0]);
    });

    it('decides nothing by a receipt and a block of a fork at a height no head had', async () => {
      const own = await wallet();
      const payment = await own.sent();
      // Nobody has followed it yet: the nonce of these blocks would have its true receipt asked for.
      own.chain.mine(EVM_NETWORKS.Base.confirmations + 1);
      await own.head.run();
      const { height } = own.chain.mined(payment.hash);
      const fork: Hex = `0x${'cd'.repeat(32)}`;
      const run = async () => {
        // No checkpoint contradicts the two answers, which agree with each other.
        await source.query(`DELETE FROM "evm_block" WHERE "height" = $1`, [height]);
        await makeDue();
        await own.broadcast.run();
      };
      own.fake.receipt = async (hash) => ({ ...(await own.real.receipt(hash)), blockHash: fork });
      own.fake.header = async (at) => {
        const header = await own.real.header(at);
        return at === height ? { ...header, hash: fork } : header;
      };
      await run();
      expect(await own.row(payment)).toMatchObject({ status: 'broadcast', height: null });
      await own.end(payment, `"height" = ${height}`);
      await run();
      expect(await own.row(payment)).toMatchObject({ status: 'broadcast', ended_at: null });
      delete own.fake.receipt;
      delete own.fake.header;
      await run();
      expect(await own.row(payment)).toMatchObject({ status: 'confirmed' });
    });

    it('decides five payments while twenty that came before them still wait for a receipt', async () => {
      const own = await wallet();
      await own.prepared();
      await source.query(
        `INSERT INTO "evm_prepared_payment" ("wallet_account_id", "network_id", "from", "kind", "nonce", "version", "action",
           "params", "type", "max_fee", "priority_fee", "expires_at", "state", "result", "call_to", "call_value", "call_data",
           "gas_limit", "l1_fee", "signing_hash")
         SELECT "wallet_account_id", "network_id", "from", "kind", n, "version", "action", "params", "type", "max_fee",
           "priority_fee", "expires_at", "state", "result", "call_to", "call_value", "call_data", "gas_limit", "l1_fee",
           "signing_hash" FROM "evm_prepared_payment", generate_series(1, 24) n`,
      );
      const block = await own.real.block(own.chain.height());
      await source.query(
        `INSERT INTO "evm_outgoing_transaction" ("prepare_id", "wallet_account_id", "network_id", "from", "nonce", "version",
           "action", "result", "call_to", "call_value", "hash", "raw", "fee_ceiling", "status", "height", "next_attempt_at", "next_look_at")
         SELECT "id", "wallet_account_id", "network_id", "from", "nonce", "version", "action", "result", "call_to",
           "call_value", '0x' || lpad(to_hex("nonce"), 64, '0'), '0x02', 1, 'broadcast', $1, NULL,
           now() - (100 - "nonce") * interval '1 second'
         FROM "evm_prepared_payment"`,
        [block.height],
      );
      // The provider does not answer for the twenty that wait for the longest time.
      const gates: (() => void)[] = [];
      own.fake.receipt = async (hash) => {
        if (BigInt(hash) < 20n) {
          await new Promise<void>((resolve) => gates.push(resolve));
          return unavailable();
        }
        const answer = {
          hash,
          height: block.height,
          blockHash: block.hash,
          from: own.key.address,
          to: TO,
          success: true,
        };
        return answer as EvmReceipt;
      };
      own.chain.mine(EVM_NETWORKS.Base.confirmations);
      await own.head.run();
      await own.broadcast.follower.run();
      await pollUntil(() => own.count('confirmed') === 5 && gates.length === 20);
      gates.forEach((open) => open());
      await own.broadcast.follower.flights.landed();
      expect(own.count('confirmed')).toBe(5);
    });

    it('follows a payment to its end and sends a new one while a node does not answer the one before', async () => {
      const [own, other] = [await wallet(), await wallet()];
      const mined = await own.sent();
      own.chain.mine(1);
      await own.round();
      const slow = await own.prepared();
      await own.submit(slow);
      const { sent, held, broadcast } = holding();
      own.fake.broadcast = broadcast;
      await own.broadcast.sender.run();
      await pollUntil(() => held.length === 1);
      // The block of the first payment gets the confirmed depth while that request hangs.
      own.chain.mine(EVM_NETWORKS.Base.confirmations);
      await own.head.run();
      await own.broadcast.follow();
      expect(await own.row(mined)).toMatchObject({ status: 'confirmed' });
      // And so does the notification of another payment, which the same service sends.
      const next = await other.prepared();
      await other.submit(next);
      await own.broadcast.sender.run();
      await pollUntil(() => held.length === 2);
      held[1]('accepted');
      await pollUntil(() => own.broadcast.sender.flights.ids.length === 1);
      expect(await other.row(next)).toMatchObject({ status: 'broadcast' });
      expect(await own.row(slow)).toMatchObject({ status: 'queued', sends: 1 });
      held[0]('accepted');
      await own.broadcast.sender.flights.landed();
      expect(await own.row(slow)).toMatchObject({ status: 'broadcast', sends: 1 });
      expect(sent).toEqual([(await own.row(slow)).raw, (await other.row(next)).raw]);
    });

    it('decides and sends nothing while it cannot say whether the nonce is used', async () => {
      const own = await wallet();
      const payment = await own.sent();
      own.chain.forget(payment.hash);
      own.fake.header = async () => null;
      own.fake.broadcast = answering(async () => ({ refused: 'underpriced' }));
      await makeDue();
      expect(await own.waits(payment, MIN_BACKOFF_MS, () => own.broadcast.run())).toBe(true);
      expect(await own.row(payment)).toMatchObject({ status: 'broadcast', sends: 1 });
      delete own.fake.header;
      await makeDue();
      await own.broadcast.run();
      expect(own.log.entries.at(-1)).toMatchObject({
        message: 'evm payment sent again',
        fields: { answer: 'underpriced' },
      });
      expect(await own.row(payment)).toMatchObject({ status: 'broadcast' });
    });

    it('asks for an estimate again in a second, and fails on a defect', async () => {
      const own = await wallet();
      own.fake.estimateGas = unavailable;
      expect(await own.prepared()).toMatchObject({ state: 'estimating' });
      expect(own.wakes.estimates).toEqual([0, ESTIMATE_AGAIN_MS]);
      expect(own.log.messages('warn')).toContain('evm payment not estimated');
      own.fake.estimateGas = async () => Promise.reject(new Error('a defect'));
      // Not before its time.
      await own.estimates.run();
      own.estimates.time.ms += ESTIMATE_AGAIN_MS;
      await expect(own.estimates.run()).rejects.toThrow('a defect');
      own.estimates.time.ms += ESTIMATE_AGAIN_MS;
      await source.query(
        `UPDATE "evm_prepared_payment" SET "params" = jsonb_set("params", '{assetId}', '"Base:GONE"')`,
      );
      await expect(own.estimates.run()).rejects.toThrow('the registry has no asset of a prepared payment');
    });
  });

  describe('the events', () => {
    it('does nothing before the chain is confirmed, and sends before there is a head', async () => {
      const own = await wallet();
      const payment = await own.prepared();
      await own.submit(payment);
      own.state.confirmed = false;
      await own.broadcast.run();
      await own.estimates.run();
      expect(await own.read(payment.prepareId)).toMatchObject({ state: 'queued' });
      own.state.confirmed = true;
      await source.query(`DELETE FROM "evm_chain_head"`);
      await own.broadcast.run();
      expect(await own.read(payment.prepareId)).toMatchObject({ state: 'broadcast', confirmations: 0 });
    });

    it('logs a payment the safety net found, and none that nobody could be told of', async () => {
      const own = await wallet();
      const gaps = () => own.log.messages('warn').filter((message) => message.endsWith('event gap'));
      const age = (table: string) => source.query(`UPDATE "${table}" SET "created_at" = now() - interval '10 seconds'`);
      const queueOld = async () => {
        await own.submit(await own.prepared());
        await age('evm_outgoing_transaction');
      };
      // The first run of a start can find anything.
      await own.estimates.run();
      await own.ask();
      await age('evm_prepared_payment');
      await own.estimates.run();
      expect(gaps()).toEqual(['evm prepare event gap']);
      await own.ask();
      await age('evm_prepared_payment');
      own.estimates.listening();
      await own.estimates.run();
      await queueOld();
      await own.broadcast.run();
      expect(gaps()).toEqual(['evm prepare event gap', 'evm outgoing event gap']);
      await queueOld();
      own.broadcast.sender.listening();
      await own.broadcast.run();
      expect(gaps()).toHaveLength(2);
      // A block of the payment the address data did not tell of.
      own.fake.transaction = unavailable;
      own.chain.mine(1);
      await own.head.run();
      await source.query(`UPDATE "evm_address" SET "synced_height" = $1`, [own.chain.height()]);
      await makeDue();
      await own.broadcast.run();
      expect(gaps().slice(2)).toEqual(['evm payment event gap', 'evm payment event gap']);
      expect(own.metrics.get('wallet_sync_evm_payment_event_gaps_total', { network: 'Base' })).toBe(2);
    });

    it('logs a mined payment only the timer finds, and none the nonce at a head tells of', async () => {
      const own = await wallet();
      const gaps = () => own.metrics.get('wallet_sync_evm_payment_event_gaps_total', { network: 'Base' });
      const later = () =>
        source.query(`UPDATE "evm_outgoing_transaction" SET "next_look_at" = now() + interval '1 hour'`);
      const first = await own.sent();
      // The nonce is not answered at the head, and the address is not read.
      own.fake.nonce = unavailable;
      own.chain.mine(1);
      await own.head.run();
      await later();
      await own.broadcast.follow();
      expect(await own.row(first)).toMatchObject({ height: null });
      await makeDue();
      await own.broadcast.follow();
      expect(await own.row(first)).toMatchObject({ height: String(own.chain.height()), is_told: true });
      expect(gaps()).toBe(1);
      expect(own.log.messages('warn')).toContain('evm payment event gap');
      delete own.fake.nonce;
      // Its end is brought by the head that gives its block the depth.
      await own.mine(EVM_NETWORKS.Base.confirmations);
      expect(await own.row(first)).toMatchObject({ status: 'confirmed' });
      const second = await own.sent();
      own.chain.mine(1);
      await own.head.run();
      await later();
      await own.broadcast.follow();
      expect(await own.row(second)).toMatchObject({ height: String(own.chain.height()) });
      expect(gaps()).toBe(1);
    });

    it('goes on with what a run had to leave', async () => {
      const own = await wallet();
      await own.ask();
      await source.query(
        `INSERT INTO "evm_prepared_payment" ("wallet_account_id", "network_id", "from", "kind", "nonce", "version", "action",
           "params", "type", "max_fee", "priority_fee", "expires_at")
         SELECT "wallet_account_id", "network_id", "from", "kind", n, "version", "action", "params", "type", "max_fee",
           "priority_fee", "expires_at" FROM "evm_prepared_payment", generate_series(1, 20) n`,
      );
      await own.estimates.run();
      const open = `SELECT count(*)::integer AS "count" FROM "evm_prepared_payment" WHERE "state" = 'estimating'`;
      expect(await source.query(open)).toEqual([{ count: 0 }]);
      await source.query(
        `INSERT INTO "evm_outgoing_transaction" ("prepare_id", "wallet_account_id", "network_id", "from", "nonce", "version",
           "action", "result", "call_to", "call_value", "hash", "raw", "fee_ceiling")
         SELECT "id", "wallet_account_id", "network_id", "from", "nonce", "version", "action", "result", "call_to",
           "call_value", "signing_hash", '0x02', 1 FROM "evm_prepared_payment"`,
      );
      const sent: Hex[] = [];
      // No node answers before the run is over, so none of its places is free again while it takes payments.
      let answer: () => void;
      const isOver = new Promise<void>((resolve) => (answer = resolve));
      own.fake.broadcast = answering(async (raw) => {
        sent.push(raw);
        await isOver;
        return 'accepted';
      });
      const { sender } = own.broadcast;
      await sender.run();
      answer();
      await sender.flights.landed();
      expect(sent).toHaveLength(SENDS_AT_ONCE);
      expect(own.wakes.broadcast.at(-1)).toBe(0);
      await own.broadcast.run();
      expect(sent).toHaveLength(21);
      expect(own.metrics.get('wallet_sync_evm_outgoing', { network: 'Base', status: 'broadcast' })).toBe(21);
    });

    /** A connection that hears every notification of the payments and of the live events. */
    async function listening() {
      const listen = new Client({ connectionString: testDatabaseUrl() });
      await listen.connect();
      const received: string[] = [];
      listen.on('notification', ({ channel, payload }) => void received.push(`${channel} ${payload}`));
      for (const channel of [EVM_PREPARE_CHANNEL, EVM_OUTGOING_CHANNEL, LIVE_EVENTS_CHANNEL]) {
        await listen.query(`LISTEN "${channel}"`);
      }
      /** A query of this connection returns after the notifications before it. */
      const arrived = async () => {
        await listen.query('SELECT 1');
        await new Promise((resolve) => setImmediate(resolve));
      };
      /** What came of one step, and nothing of what was written before it. */
      const of = async (work: () => Promise<unknown>) => {
        await arrived();
        received.length = 0;
        await work();
        await arrived();
        return [...new Set(received)].sort();
      };
      return { listen, of };
    }

    it('tells every account with the address what the payment of one of them changes for the others', async () => {
      const own = await wallet();
      own.fake.broadcast = answering(async () => ({ refused: 'invalid' }));
      const refused = await own.sent();
      expect(refused).toMatchObject({ state: 'rejected' });
      delete own.fake.broadcast;
      const other = await insertAccount(source, own.key.address);
      const { prepareId } = await own.payments.prepareTransfer(other, 'Base', {
        assetId: own.native,
        recipient: TO,
        amount: '1000',
        fee: 'normal',
      });
      const { listen, of } = await listening();
      const both = [own.account, other].map((account) => `${LIVE_EVENTS_CHANNEL} ${account}:chain`);
      const state = async () => (await own.read(refused.prepareId)).state;
      try {
        // An estimate changes nothing for anybody else.
        expect(await of(() => own.estimates.run())).toEqual([both[1]]);
        const payment = await own.payments.payment(other, 'Base', prepareId);
        expect(await state()).toBe('rejected');
        // The same bytes are queued by the other account: from now on the first one must not say that it can be paid again.
        expect(await of(() => own.submit(payment, undefined, other))).toEqual(
          [`${EVM_OUTGOING_CHANNEL} Base`, ...both].sort(),
        );
        expect(await state()).toBe('replaced');
        expect(await of(() => own.broadcast.run())).toEqual([...both].sort());
        expect((await own.payments.payment(other, 'Base', prepareId)).hash).toBe(refused.hash);
        // In a block, decided, and taken back: the address itself is not read in between, so only the payment tells it.
        own.chain.mine(1);
        await own.head.run();
        await makeDue();
        expect(await of(() => own.broadcast.run())).toEqual([...both].sort());
        own.chain.mine(EVM_NETWORKS.Base.confirmations);
        await own.head.run();
        expect(await of(() => own.broadcast.run())).toEqual([...both].sort());
        expect(await own.payments.payment(other, 'Base', prepareId)).toMatchObject({ state: 'confirmed' });
        own.chain.reorg(EVM_NETWORKS.Base.confirmations + 2);
        own.chain.mine(1);
        expect(await of(() => own.head.run())).toEqual(expect.arrayContaining(both));
      } finally {
        await listen.end();
      }
    });

    it('tells the account when a payment ends because its nonce passed without it', async () => {
      const own = await passed();
      const { listen, of } = await listening();
      try {
        // The end of the check and of the payment are one change; what is noted before tells the same.
        expect(await of(() => own.broadcast.run())).toEqual([`${LIVE_EVENTS_CHANNEL} ${own.account}:chain`]);
        expect(await own.row(own.payment)).toMatchObject({ status: 'replaced' });
      } finally {
        await listen.end();
      }
    });

    it('tells the sync service of each payment, and the account of each change', async () => {
      const own = await wallet();
      const { listen, of } = await listening();
      const told = `${LIVE_EVENTS_CHANNEL} ${own.account}:chain`;
      try {
        let payment: EvmPayment;
        expect(await of(async () => (payment = await own.ask()))).toEqual([`${EVM_PREPARE_CHANNEL} Base`]);
        expect(await of(() => own.estimates.run())).toEqual([told]);
        payment = await own.read(payment.prepareId);
        expect(await of(() => own.submit(payment))).toEqual([`${EVM_OUTGOING_CHANNEL} Base`, told].sort());
        expect(await of(() => own.broadcast.run())).toEqual([told]);
        // Looked for, and nothing new.
        await makeDue();
        expect(await of(() => own.broadcast.run())).toEqual([]);
        expect(
          await of(() => own.ask().then(({ prepareId }) => own.payments.release(own.account, 'Base', prepareId))),
        ).toEqual([`${EVM_PREPARE_CHANNEL} Base`, told].sort());
        // Every way to end a payment before its time tells the other devices of the account, and only once.
        const replaced = await own.ask();
        const open = { prepareId: '' };
        expect(await of(async () => Object.assign(open, await own.ask()))).toEqual(
          [`${EVM_PREPARE_CHANNEL} Base`, told].sort(),
        );
        expect(await own.read(replaced.prepareId)).toMatchObject({ state: 'expired' });
        const outcome = () =>
          codeOf(own.payments.submit(own.account, 'Base', { prepareId: open.prepareId }, 'session'));
        expect(await of(outcome)).toEqual([told]);
        expect(await of(outcome)).toEqual([]);
        expect(await of(() => own.payments.release(own.account, 'Base', open.prepareId))).toEqual([]);
      } finally {
        await listen.end();
      }
    });
  });

  describe('the store', () => {
    it('names each address whose nonce a payment waits for, until it is read at the head, and forgets it in a reorg', async () => {
      const own = await wallet();
      const { address } = own.key;
      const unread = (height: number, without: Hex[] = []) => own.store.unreadNonces('Base', height, 10, without);
      const counted = async () => {
        const [row] = await source.query(`SELECT "chain_nonce", "chain_nonce_height" FROM "evm_address"`);
        return [row.chain_nonce, row.chain_nonce_height];
      };
      const first = await own.real.block(own.chain.height());
      // Nobody waits for it without a payment.
      expect(await unread(first.height + 1)).toEqual([]);
      const payment = await own.sent();
      expect(await unread(first.height + 1)).toEqual([address]);
      expect(await unread(first.height + 1, [address])).toEqual([]);
      // The address is read at this height already.
      expect(await unread(first.height)).toEqual([]);
      own.chain.forget(payment.hash);
      own.chain.mine(1);
      await own.head.run();
      const head = await own.real.block(own.chain.height());
      await own.store.saveNonce('Base', { ...head, hash: `0x${'cd'.repeat(32)}` }, address, 9);
      expect(await counted()).toEqual(['0', String(first.height)]);
      await own.store.saveNonce('Base', head, address, 1);
      await own.store.saveNonce('Base', first, address, 0);
      expect(await counted()).toEqual(['1', String(head.height)]);
      expect(await unread(head.height)).toEqual([]);
      // Once it is noted as used nothing waits for the nonce anymore.
      await own.store.followBlocks('Base', head, head.height - 10);
      expect(await own.row(payment)).toMatchObject({ nonce_height: String(head.height) });
      expect(await unread(head.height + 1)).toEqual([]);
      own.chain.reorg(1, { drop: true });
      await own.head.run();
      expect(await counted()).toEqual([null, null]);
      expect(await unread(head.height)).toEqual([address]);
    });

    it.each([
      ['the tip', 1],
      // Then only the checkpoint of confirmed depth below the first head is on the chain, and the pruning is due for it.
      ['every block after the oldest checkpoint', 2],
    ])('opens a payment again after a gap of 1,300 blocks when a reorg took %s', async (_name, depth) => {
      const own = await wallet();
      const payment = await own.sent();
      own.chain.mine(1);
      await own.round();
      // A node that is behind still names it.
      const tip = await own.real.block(own.chain.height());
      expect(await own.row(payment)).toMatchObject({ height: String(tip.height) });
      if (depth > 1) {
        const at = `(SELECT min("height") FROM "evm_block")`;
        await source.query(`DELETE FROM "evm_block" WHERE "height" > ${at} AND "height" < $1`, [tip.height - 1]);
        await source.query(`UPDATE "evm_block" SET "created_at" = date_trunc('minute', now() - interval '20 minutes')`);
        expect(await source.query(`SELECT 1 FROM "evm_block"`)).toHaveLength(3);
      }
      own.chain.reorg(depth, { drop: true });
      own.chain.mine(1_300);
      const behind: EvmProvider = Object.assign(Object.create(own.real), {
        block: async (at: 'latest' | number) => (at === tip.height ? tip : own.real.block(at)),
      });
      const store = new EvmStore(db);
      const head = new EvmHeadJob({
        network: EVM_NETWORKS.Base,
        chainId: EVM_NETWORKS.Base.simulatedChainId,
        provider: behind,
        store,
        confirmChain: async () => undefined,
        metrics: own.metrics,
        log: own.log,
      });
      // The word of that node keeps the tip at first, and no receipt tells what became of the payment.
      await head.run();
      await own.broadcast.follow();
      expect(await own.row(payment)).toMatchObject({ status: 'broadcast', height: String(tip.height) });
      for (let run = 0; run < 20 && (await store.unlinkedHeight('Base')) !== null; run += 1) {
        own.chain.mine(1);
        await head.run();
      }
      expect(await store.unlinkedHeight('Base')).toBeNull();
      expect((await store.checkpoints('Base')).map(({ hash }) => hash)).not.toContain(tip.hash);
      await own.takeBack();
      expect(await own.row(payment)).toMatchObject({ status: 'broadcast', height: null });
      // Nobody has it anymore: once its nonce was read on the new chain, the next look has it sent again.
      await own.broadcast.follow();
      await makeDue();
      await own.broadcast.run();
      expect(own.chain.pending(payment.hash)).toBeDefined();
    });

    it('writes nothing for a head a reorg took', async () => {
      const own = await wallet();
      const payment = await own.sent();
      const head = { height: own.chain.height(), hash: `0x${'ab'.repeat(32)}` as Hex, time: new Date() };
      const { id, nonce, from, hash } = await own.row(payment);
      const row: Parameters<typeof own.store.end>[2] = { id, nonce, from, hash };
      const winner: Hex = `0x${'cd'.repeat(32)}`;
      // Nor for a block that is proven below another head, although the head is right and the block is its checkpoint.
      const now = await own.real.block(own.chain.height());
      const before = await own.row(payment);
      await own.store.followBlocks('Base', head, head.height);
      for (const [top, block] of [
        [head, { height: 5, hash: head.hash, provenBelow: head.hash }],
        [now, { height: now.height, hash: now.hash, provenBelow: head.hash }],
      ] as const) {
        expect(await own.store.end('Base', top, row, 'confirmed', { hash, block })).toBe(false);
        expect(await own.store.saveHeight('Base', top, row, { hash, block })).toBe(false);
        expect(await own.store.replace('Base', top, row, { hash: winner, block })).toBe(false);
      }
      // Nor for a proven block of another transaction, nor is a payment replaced by itself.
      const block = { height: now.height, hash: now.hash, provenBelow: now.hash };
      expect(await own.store.end('Base', now, row, 'confirmed', { hash: winner, block })).toBe(false);
      expect(await own.store.saveHeight('Base', now, row, { hash: winner, block })).toBe(false);
      expect(await own.store.replace('Base', now, row, { hash, block })).toBe(false);
      // Nor by a block that was not searched for it, as for a version queued while the block was read.
      expect(await own.store.replace('Base', now, row, { absent: [winner], block })).toBe(false);
      expect(await own.row(payment)).toEqual(before);
      expect(await own.store.replace('Base', now, row, { absent: [winner, hash], block })).toBe(1);
    });

    it('takes over no block above the head it holds, which a reorg takes back before it is written', async () => {
      const own = await wallet();
      const payment = await own.sent();
      const head = await own.real.block(own.chain.height());
      const above = head.height + 1;
      // The address was read at the next block already, which has the payment; this run began with the head before it.
      await source.query(`INSERT INTO "evm_block" ("network_id", "height", "hash") VALUES ('Base', $1, $2)`, [
        above,
        `0x${'ab'.repeat(32)}`,
      ]);
      await source.query(
        `INSERT INTO "evm_transaction" ("network_id", "hash", "height", "block_time", "from", "to", "success", "fee", "l1_fee")
         VALUES ('Base', $1, $2, now(), $3, $4, true, 1, 0)`,
        [payment.hash, above, own.key.address, TO],
      );
      await source.query(
        `UPDATE "evm_address" SET "synced_height" = $1, "chain_nonce" = 1, "chain_nonce_height" = $1`,
        [above],
      );
      /** The reorg comes after the blocks of the payments are read and before anything is written of them. */
      let isTakenBack = false;
      const interrupted = new EvmPaymentSyncStore({
        query: (sql, params) => db.query(sql, params),
        transaction: (work) =>
          db.transaction((tx) =>
            work({
              query: async (sql, params) => {
                const rows = await tx.query<never>(sql, params);
                if (sql.includes('JOIN "evm_transaction"')) {
                  await new EvmStore(db).saveHead('Base', 1n, head, { forkHeight: head.height, anchor: null });
                  isTakenBack = true;
                }
                return rows;
              },
            }),
          ),
      });
      const before = await own.row(payment);
      await interrupted.followBlocks('Base', head, head.height - 10);
      expect(isTakenBack).toBe(true);
      expect(await own.row(payment)).toEqual(before);
      await own.takeBack();
      // Only the reorg has written: it looks for the payment at once, as its nonce was read above the fork.
      const times = { next_look_at: expect.any(Date), updated_at: expect.any(Date) };
      expect(await own.row(payment)).toEqual({ ...before, ...times, is_told: true });
      expect(before).toMatchObject({ status: 'broadcast', height: null, nonce_height: null, named_height: null });
    });

    it.each([...Object.values(PAYMENT_BLOCK_COLUMNS).flat(), 'chain_nonce_height'])(
      'takes back %s of a block a reorg took, and no other, and has the payment looked for at once',
      async (column) => {
        const own = await wallet();
        const payment = await own.sent({ recipient: recipientOf('c0de01') });
        const fork = own.chain.height();
        const ofAddress = column === 'chain_nonce_height';
        for (const [height, isGone] of [
          [fork, false],
          [fork + 1, true],
        ] as const) {
          await source.query(`UPDATE "evm_address" SET "chain_nonce" = 1, "chain_nonce_height" = $1`, [
            ofAddress ? height : fork,
          ]);
          await own.end(
            payment,
            `"is_told" = false, "next_look_at" = now() + interval '1 hour'${ofAddress ? '' : `, "${column}" = ${height}`}`,
          );
          const before = await own.row(payment);
          await db.transaction((tx) => rollBackAccounts(tx, 'Base', fork));
          await own.takeBack();
          const after = await own.row(payment);
          const [address] = await source.query(`SELECT "chain_nonce", "chain_nonce_height" FROM "evm_address"`);
          expect((ofAddress ? address : after)[column]).toBe(isGone ? null : String(height));
          expect(address.chain_nonce).toBe(ofAddress && isGone ? null : '1');
          expect([after.is_told, after.next_look_at < before.next_look_at]).toEqual([isGone, isGone]);
        }
      },
    );

    /** Another transaction beside the store: each of its locks fails where it would have to wait. Commits at the end. */
    async function besides(work: (lock: (table: string, where: string) => Promise<unknown>) => Promise<void>) {
      const runner = source.createQueryRunner();
      await runner.startTransaction();
      try {
        await work((table, where) => runner.query(`SELECT 1 FROM "${table}" WHERE ${where} FOR UPDATE NOWAIT`));
        await runner.commitTransaction();
      } finally {
        if (runner.isTransactionActive) {
          await runner.rollbackTransaction();
        }
        await runner.release();
      }
    }

    it('leaves a version due at once when a reorg comes between the decision to follow and the pause', async () => {
      const own = await wallet();
      const first = await own.sent({ recipient: recipientOf('c0de01') });
      const cancel = await own.replacement(first, 'cancel');
      await own.submit(cancel);
      const top = own.chain.height();
      await own.end(first, `"height" = ${top}`);
      const wait = own.store.wait.bind(own.store);
      let left: { next_attempt_at: Date; attempts: number } | undefined;
      jest.spyOn(own.store, 'wait').mockImplementationOnce(async (...args) => {
        // The payment was in a block when this was decided. The reorg takes the block before the pause is written.
        const below = await own.real.block(top - 1);
        await new EvmStore(db).saveHead('Base', 1n, below, { forkHeight: below.height, anchor: null });
        await wait(...args);
        left = await own.row(cancel);
      });
      await own.broadcast.run();
      expect(left.attempts).toBe(0);
      // The same run goes on with it, where a pause of a minute would have kept it back.
      expect(await own.row(first)).toMatchObject({ status: 'broadcast', height: null });
      expect(await own.row(cancel)).toMatchObject({ status: 'broadcast', sends: 1 });
    });

    it('decides a payment and takes it back again when the reorg waits for that decision', async () => {
      const own = await wallet();
      const payment = await own.sent();
      await own.mine(3);
      const { height } = own.chain.mined(payment.hash);
      const head = await own.real.block(own.chain.height());
      const { hash } = await own.real.block(height);
      const fork = await own.real.block(height - 1);
      const { id, nonce, from } = await own.row(payment);
      let reorg: Promise<void> | undefined;
      const deciding = new EvmPaymentSyncStore({
        query: (sql, params) => db.query(sql, params),
        transaction: (work) =>
          db.transaction((tx) =>
            work({
              query: async (sql, params) => {
                const rows = await tx.query<never>(sql, params);
                if (sql.includes('FOR SHARE')) {
                  // The head is held. The reorg removes the block of the payment and everything above it, and waits.
                  reorg = new EvmStore(db).saveHead('Base', 1n, fork, { forkHeight: fork.height, anchor: null });
                  await blocked(1);
                }
                return rows;
              },
            }),
          ),
      });
      const row = { id, nonce, from, hash: payment.hash };
      const proven = { hash: payment.hash, block: { height, hash, provenBelow: head.hash } };
      expect(await deciding.end('Base', head, row, 'confirmed', proven)).toBe(true);
      await reorg;
      await own.takeBack();
      // It saw the decision, so nothing of the gone block stays.
      expect(await own.row(payment)).toMatchObject({
        status: 'broadcast',
        height: null,
        ended_height: null,
        ended_at: null,
      });
      expect(await own.store.end('Base', head, row, 'confirmed', proven)).toBe(false);
    });

    it('locks the versions by their ids when it notes used nonces, as a roll-back does', async () => {
      const own = await wallet();
      const payments = [
        await own.sent({ recipient: recipientOf('c0de01') }),
        await own.sent({ recipient: recipientOf('c0de01') }),
      ];
      const [first, second] = [(await own.row(payments[0])).id, (await own.row(payments[1])).id];
      // Written last, so a scan of the table comes to it after the second one.
      await source.query(`UPDATE "evm_outgoing_transaction" SET "updated_at" = "updated_at" WHERE "id" = $1`, [first]);
      const head = await own.real.block(own.chain.height());
      await source.query(`UPDATE "evm_address" SET "chain_nonce" = 2, "chain_nonce_height" = $1`, [head.height]);
      let followed: Promise<boolean> | undefined;
      await besides(async (lock) => {
        await lock('evm_outgoing_transaction', `"id" = ${first}`);
        followed = own.store.followBlocks('Base', head, head.height - 10);
        await blocked(1);
        // It waits for the first one and holds nothing this transaction still needs.
        await lock('evm_outgoing_transaction', `"id" = ${second}`);
      });
      expect(await followed).toBe(false);
      for (const payment of payments) {
        expect(await own.row(payment)).toMatchObject({ nonce_height: String(head.height) });
      }
    });

    it('locks the versions of a payment by their ids as numbers, also where one has a digit more', async () => {
      const own = await wallet();
      await source.query(`SELECT setval(pg_get_serial_sequence('evm_outgoing_transaction', 'id'), 9, false)`);
      const first = await own.sent({ recipient: recipientOf('c0de01') });
      const cancel = await own.replacement(first, 'cancel');
      await own.submit(cancel);
      const [one, other] = [(await own.row(first)).id, (await own.row(cancel)).id];
      expect([one, other]).toEqual(['9', '10']);
      const taken = await own.store.takeQueued('Base', 5_000, 5_000);
      expect(taken.id).toBe(other);
      let started: ReturnType<typeof own.store.startSend> | undefined;
      await besides(async (lock) => {
        // As a roll-back does, from the lower id to the higher one.
        await lock('evm_outgoing_transaction', `"id" = ${one}`);
        started = own.store.startSend('Base', taken);
        await blocked(1);
        await lock('evm_outgoing_transaction', `"id" = ${other}`);
      });
      expect(await started).toEqual({ number: 1, isAlone: true });
    });

    it('locks the addresses by their names in a roll-back too, whichever height finds them', async () => {
      const own = [await wallet(), await wallet()].sort((a, b) => (a.key.address < b.key.address ? -1 : 1));
      const [one, other] = own.map(({ key }) => key.address);
      // The later one is found by what was read of it, the earlier one only by its nonce.
      await source.query(
        `UPDATE "evm_address" SET "synced_height" = CASE WHEN "address" = $1 THEN 1 ELSE 9 END,
           "chain_nonce" = CASE WHEN "address" = $1 THEN 1 END,
           "chain_nonce_height" = CASE WHEN "address" = $1 THEN 9 END`,
        [one],
      );
      let taken: Promise<void> | undefined;
      await besides(async (lock) => {
        await lock('evm_address', `"address" = '${one}'`);
        taken = db.transaction((tx) => rollBackAccounts(tx, 'Base', 5));
        await blocked(1);
        // It holds nothing the other writer comes to later.
        await lock('evm_address', `"address" = '${other}'`);
      });
      await taken;
      expect(
        await source.query(
          `SELECT "synced_height"::integer AS "synced", "chain_nonce" FROM "evm_address" ORDER BY "address"`,
        ),
      ).toEqual([
        { synced: 1, chain_nonce: null },
        { synced: 5, chain_nonce: null },
      ]);
    });

    it('takes nothing, and does not wait, while a reorg is taking the head', async () => {
      const own = await wallet();
      const payment = await own.sent({ recipient: recipientOf('c0de01') });
      const head = await own.real.block(own.chain.height());
      await source.query(`UPDATE "evm_address" SET "chain_nonce" = 1, "chain_nonce_height" = $1`, [head.height]);
      await makeDue();
      const before = await own.row(payment);
      const take = () => own.store.takeDue('Base', head, head.height, MIN_BACKOFF_MS, 10);
      await besides(async (lock) => {
        await lock('evm_block', `"network_id" = 'Base' AND "height" = ${head.height}`);
        // Both end while the other transaction still holds the head.
        expect(await own.store.followBlocks('Base', head, head.height - 10)).toBe(true);
        expect(await take()).toEqual([]);
        expect(await own.row(payment)).toEqual(before);
      });
      expect(await own.store.followBlocks('Base', head, head.height - 10)).toBe(false);
      expect(await take()).toMatchObject([{ id: before.id }]);
    });

    it.each([
      ['longer than', 0],
      ['less than', MIN_BACKOFF_MS],
    ])('leaves a payment due that news made due during a look that took %s its pause', async (_name, pauseMs) => {
      const own = await wallet();
      const payment = await own.sent();
      const head = await own.real.block(own.chain.height());
      const take = async () => (await own.store.takeDue('Base', head, head.height, pauseMs, 10))[0];
      await makeDue();
      const taken = await take();
      // Its nonce is used by a block of the confirmed depth, which is found out while it is looked for.
      await source.query(`UPDATE "evm_address" SET "chain_nonce" = 1, "chain_nonce_height" = $1`, [head.height]);
      await own.store.followBlocks('Base', head, head.height);
      const before = await own.row(payment);
      await own.store.saveUnseen(taken, LOOK_AGAIN_MS);
      expect(await own.row(payment)).toEqual(before);
      const again = await take();
      expect(again.id).toBe(taken.id);
      expect(await own.waits(payment, LOOK_AGAIN_MS, () => own.store.saveUnseen(again, LOOK_AGAIN_MS))).toBe(true);
    });

    it('takes none for a look at a head a reorg took, so the look at the new chain comes at once', async () => {
      const own = await wallet();
      const payment = await own.sent({ recipient: recipientOf('c0de01') });
      const old = await own.real.block(own.chain.height());
      const fork = await own.real.block(old.height - 1);
      // The run has read its head. The reorg comes before it takes what is due.
      await new EvmStore(db).saveHead('Base', 1n, fork, { forkHeight: fork.height, anchor: null });
      await own.takeBack();
      await makeDue();
      const before = await own.row(payment);
      expect(await own.store.takeDue('Base', old, old.height, MIN_BACKOFF_MS, 10)).toEqual([]);
      expect(await own.row(payment)).toEqual(before);
      expect(await own.store.takeDue('Base', fork, fork.height, MIN_BACKOFF_MS, 10)).toMatchObject([{ id: before.id }]);
    });

    it('lets only the latest start write, and takes back one of which nothing went out', async () => {
      const own = await wallet();
      const payment = await own.prepared();
      await own.submit(payment);
      const taken = await own.store.takeQueued('Base', 5_000, 5_000);
      const first = await own.store.startSend('Base', taken);
      const second = await own.store.startSend('Base', taken);
      expect([first, second]).toEqual([
        { number: 1, isAlone: true },
        { number: 2, isAlone: false },
      ]);
      const before = await own.row(payment);
      // Neither the first one nor one that never started changes what the second one waits for.
      await own.store.saveUnsent(taken, first, { nextMs: 0, error: 'late' });
      await own.store.saveUnsent(taken, null, { nextMs: 0, error: 'late' });
      await own.store.endSend('Base', taken, first, false);
      expect(await own.row(payment)).toEqual({ ...before, updated_at: expect.any(Date) });
      await own.store.endSend('Base', taken, second, false);
      // The first one can still be on its way, so its time stays.
      expect(await own.row(payment)).toMatchObject({ sends: 1, sending_until: before.sending_until });
      expect(await own.store.saveSent('Base', taken, first, { answer: { refused: 'invalid' }, nextMs: 0 })).toBe(
        'refused',
      );
      expect(await own.row(payment)).toMatchObject({
        status: 'rejected',
        last_error: 'invalid',
        next_attempt_at: null,
      });
      expect(await own.store.startSend('Base', taken)).toBeNull();
    });

    it('replaces no version while another one is in a block', async () => {
      const own = await wallet();
      const first = await own.sent({ recipient: recipientOf('c0de01') });
      const faster = await own.replacement(first, 'speedUp');
      await own.submit(faster);
      await own.broadcast.run();
      const head = await own.real.block(own.chain.height());
      await own.end(faster, `"height" = ${head.height}`);
      const { nonce, from } = await own.row(first);
      const block = { height: head.height, hash: head.hash, provenBelow: head.hash };
      const other = { hash: `0x${'cd'.repeat(32)}` as Hex, block };
      const before = await own.row(first);
      expect(await own.store.replace('Base', head, { nonce, from }, other)).toBe(0);
      expect(await own.row(first)).toEqual(before);
      expect(before).toMatchObject({ status: 'broadcast', height: null });
    });

    it('knows the payment nobody knows the outcome of behind more than fifty newer ones', async () => {
      const own = await wallet();
      const { prepareId } = await own.prepared();
      await source.query(
        `INSERT INTO "evm_prepared_payment" ("wallet_account_id", "network_id", "from", "kind", "nonce", "version", "action",
           "params", "type", "max_fee", "priority_fee", "expires_at", "state", "result", "call_to", "call_value", "call_data",
           "gas_limit", "l1_fee", "signing_hash")
         SELECT "wallet_account_id", "network_id", "from", "kind", n, "version", "action", "params", "type", "max_fee",
           "priority_fee", "expires_at", "state", "result", "call_to", "call_value", "call_data", "gas_limit", "l1_fee",
           "signing_hash" FROM "evm_prepared_payment", generate_series(1, 60) n`,
      );
      await source.query(
        `INSERT INTO "evm_outgoing_transaction" ("prepare_id", "wallet_account_id", "network_id", "from", "nonce", "version",
           "action", "result", "call_to", "call_value", "hash", "raw", "fee_ceiling", "status", "created_at")
         SELECT "id", "wallet_account_id", "network_id", "from", "nonce", "version", "action", "result", "call_to",
           "call_value", '0x' || lpad(to_hex("nonce"), 64, '0'), '0x02', 1,
           CASE WHEN "nonce" = 0 THEN 'queued' ELSE 'broadcast' END, now() - (100 - "nonce") * interval '1 second'
         FROM "evm_prepared_payment"`,
      );
      expect((await own.payments.outgoing(own.account, 'Base')).map((payment) => payment.prepareId)).not.toContain(
        prepareId,
      );
      expect(await own.payments.unresolved(own.account, 'Base')).toBe(true);
      const error: HttpException = await own.ask().then(null, (e) => e);
      expect(error.getResponse()).toMatchObject({ code: 'PaymentUnresolved', prepareId });
      await source.query(`UPDATE "evm_outgoing_transaction" SET "height" = 1 WHERE "prepare_id" = $1`, [prepareId]);
      expect(await own.payments.unresolved(own.account, 'Base')).toBe(false);
      expect(await codeOf(own.ask())).toBe('ok');
    });

    it('refuses a payment whose address is locked for too long, and passes every other failure on', async () => {
      const own = await wallet();
      const { prepareId } = await own.ask();
      const release = () => own.payments.release(own.account, 'Base', prepareId);
      const runner = source.createQueryRunner();
      await runner.startTransaction();
      try {
        await runner.query(`SELECT pg_advisory_xact_lock(481201013, hashtext($1))`, [`Base:${own.key.address}`]);
        expect(await codeOf(release())).toBe('SpendLockBusy');
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
      }
      expect(await codeOf(release())).toBe('ok');
      const store = new EvmPaymentStore(source);
      await expect(store.underLock('Base', own.key.address, (tx) => tx.end('none'))).rejects.toThrow('uuid');
      await expect(
        store.underLock('Base', own.key.address, () => Promise.reject(new Error('a defect'))),
      ).rejects.toThrow('a defect');
    });

    it('answers the open payments first and those that ended for a week', async () => {
      const own = await wallet();
      const [first, second, third] = [await own.sent(), await own.sent(), await own.sent()];
      const end = (payment: EvmPayment, ago: string) =>
        source.query(
          `UPDATE "evm_outgoing_transaction" SET "status" = 'confirmed', "ended_at" = now() - $2::interval
           WHERE "prepare_id" = $1`,
          [payment.prepareId, ago],
        );
      await end(third, '1 minute');
      const ids = async () => (await own.states()).map(([id]) => id);
      expect(await ids()).toEqual([second, first, third].map(({ prepareId }) => prepareId));
      await end(third, '8 days');
      expect(await ids()).toEqual([second, first].map(({ prepareId }) => prepareId));
      expect(await own.payments.outgoing(own.account, 'Ethereum')).toEqual([]);
    });
  });

  describe('the migrations', () => {
    async function asRole(role: string, sql: string): Promise<string> {
      const runner = source.createQueryRunner();
      await runner.startTransaction();
      try {
        await runner.query(`SET LOCAL ROLE "${role}"`);
        await runner.query(sql);
        return 'ok';
      } catch (error) {
        return (error as Error).message;
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
      }
    }

    it('let each service write only its own part', async () => {
      const denied = expect.stringContaining('permission denied');
      const cases: [string, unknown, unknown][] = [
        ...EVM_PAYMENT_TABLES.map((table): [string, unknown, unknown] => [`SELECT * FROM "${table}"`, 'ok', 'ok']),
        [`DELETE FROM "evm_prepared_payment"`, 'ok', denied],
        [`DELETE FROM "evm_outgoing_transaction"`, denied, denied],
        [`UPDATE "evm_prepared_payment" SET "expires_at" = now(), "submitted_at" = NULL`, 'ok', denied],
        [`UPDATE "evm_prepared_payment" SET "state" = 'estimating', "signing_hash" = NULL`, denied, 'ok'],
        [`UPDATE "evm_prepared_payment" SET "params" = '{}'`, denied, denied],
        [`UPDATE "evm_outgoing_transaction" SET "status" = 'broadcast', "ended_height" = 1`, denied, 'ok'],
        [`UPDATE "evm_outgoing_transaction" SET "nonce_height" = 1, "next_look_at" = now()`, denied, 'ok'],
        [
          `UPDATE "evm_outgoing_transaction" SET "named_height" = 1, "ahead_height" = 1, "is_told" = true`,
          denied,
          'ok',
        ],
        [`UPDATE "evm_outgoing_transaction" SET "sends" = 1, "sending_until" = now()`, denied, 'ok'],
        [`UPDATE "evm_outgoing_transaction" SET "raw" = '0x'`, denied, denied],
        [`SELECT nextval('evm_outgoing_transaction_id_seq')`, 'ok', denied],
        [`SELECT "${EVM_PAYMENT_FUNCTION}"()`, denied, denied],
        [`SELECT * FROM "${EVM_ROLL_BACK_TABLE}"`, 'ok', 'ok'],
        [`DELETE FROM "${EVM_ROLL_BACK_TABLE}"`, denied, 'ok'],
        [`UPDATE "${EVM_ROLL_BACK_TABLE}" SET "fork_height" = 1`, denied, 'ok'],
        [`UPDATE "${EVM_ROLL_BACK_TABLE}" SET "nonce" = 1`, denied, denied],
        [`INSERT INTO "${EVM_ROLL_BACK_TABLE}" VALUES ('Base', '0x${'ab'.repeat(20)}', 0, 1)`, denied, 'ok'],
      ];
      for (const [sql, api, sync] of cases) {
        expect([sql, await asRole(API_ROLE, sql), await asRole(SYNC_ROLE, sql)]).toEqual([sql, api, sync]);
      }
    });

    it('can be undone and run again, and leave `send` off where `receive` is', async () => {
      const runner: QueryRunner = source.createQueryRunner();
      const sends = async () =>
        source.query(
          `SELECT count(*) FILTER (WHERE "send")::integer AS "on", count(*) FILTER (WHERE "send" <> "receive")::integer AS "differs"
           FROM "wallet_asset" WHERE "network_id" = ANY($1)`,
          [Object.keys(EVM_NETWORKS)],
        );
      const tables = () =>
        source.query(
          `SELECT count(*)::integer AS "count", (
             SELECT count(*)::integer FROM pg_attribute
             WHERE ("attrelid" = 'evm_address'::regclass AND "attname" LIKE 'chain\\_nonce%')
               OR ("attrelid" = 'evm_chain_head'::regclass AND "attname" = 'unlinked_height')
           ) AS "columns" FROM pg_class WHERE "relname" = ANY($1)`,
          [[...EVM_PAYMENT_TABLES, EVM_ROLL_BACK_TABLE]],
        );
      try {
        expect(await sends()).toEqual([{ on: 89, differs: 0 }]);
        await new EvmPaymentRollBack1799580180000().down(runner);
        await new EvmSend1799580120000().down(runner);
        expect(await sends()).toMatchObject([{ on: 0 }]);
        await new EvmPayments1799580060000().down(runner);
        expect(await tables()).toEqual([{ count: 0, columns: 0 }]);
        await new EvmPayments1799580060000().up(runner);
        await new EvmSend1799580120000().up(runner);
        await new EvmPaymentRollBack1799580180000().up(runner);
        expect(await tables()).toEqual([{ count: 3, columns: 3 }]);
        expect(await sends()).toEqual([{ on: 89, differs: 0 }]);
      } finally {
        await runner.release();
      }
    });
  });
});
