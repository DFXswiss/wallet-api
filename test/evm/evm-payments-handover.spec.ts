import { HttpException } from '@nestjs/common';
import { EvmStoredFees, paymentPrice } from '../../src/evm/evm-fees';
import { EVM_NETWORKS } from '../../src/evm/evm-networks';
import type { EvmFunds } from '../../src/evm/evm-payment';
import { EvmPaymentRow, EvmPaymentStore, evmRecoverableAtSql } from '../../src/evm/evm-payment.store';
import { EvmHandoverPrepare, EvmPayments, MAX_HANDOVER_PRICE_FACTOR, handoverPrice } from '../../src/evm/evm-payments';
import { TestKey, recipientOf } from './support/evm.fixtures';

// The payment of an OpenCryptoPay link on an EVM network (README.md, "OpenCryptoPay"): what it is prepared with, which
// submit takes it, and that a link is not paid twice. With the store in memory; on a database: evm-payments.db-spec.ts.

const ID = '11111111-2222-4333-8444-555555555555';
const PAYMENT = '00000000-0000-4000-8000-00000000d001';
const ACCOUNT = 'account';
const KEY = new TestKey(7);
const TO = recipientOf('aaaaaa');
const UNTIL = new Date('2027-01-01T12:00:00.000Z');
const LINK_KEY = { link: 'https://api.dfx.swiss/v1/lnurlp/pl_1', paymentId: 'plp_1' };
const FEES: EvmStoredFees = {
  slow: 1_000_000n,
  normal: 2_000_000n,
  fast: 3_000_000n,
  baseFee: 50_000_000n,
  transferL1Fee: 0n,
  syncedAt: new Date(0),
};

const handover = (rest: Partial<EvmHandoverPrepare> = {}): EvmHandoverPrepare => ({
  openCryptoPayId: PAYMENT,
  key: LINK_KEY,
  assetId: 'Base:ETH',
  recipient: TO,
  amount: '5',
  fee: 'normal',
  until: UNTIL,
  minGasPrice: 0n,
  ...rest,
});

/** A prepared payment of an OpenCryptoPay link that waits for its signature; nothing of it was sent. */
const row = (rest: Partial<EvmPaymentRow> = {}): EvmPaymentRow => ({
  id: ID,
  from: KEY.address,
  kind: 'payment',
  replacesId: null,
  nonce: '3',
  version: 0,
  action: 'transfer',
  params: { assetId: 'Base:ETH', recipient: TO, amount: '5' },
  type: 'eip1559',
  maxFee: '20',
  priorityFee: '2',
  state: 'prepared',
  refusal: null,
  result: { assetId: 'Base:ETH', recipient: TO, amount: '5' },
  callTo: TO,
  callValue: '5',
  callData: '0x',
  gasLimit: '21000',
  l1Fee: '0',
  signingHash: `0x${'11'.repeat(32)}`,
  expiresAt: UNTIL,
  submitted: false,
  live: true,
  overdue: false,
  status: null,
  hash: null,
  confirmations: 0,
  versions: [],
  same: [],
  openCryptoPayId: PAYMENT,
  handoverUntil: UNTIL,
  handover: null,
  ...rest,
});

const funds = (): EvmFunds => ({
  nativeAssetId: 'Base:ETH',
  balances: new Map([['Base:ETH', 10n ** 18n]]),
  unread: new Set(),
  open: [],
});

/** The service over a store in memory: `stored` is the payment it reads, `options` what the database says beside it. */
function paymentsWith(
  stored: EvmPaymentRow | null,
  options: { isListed?: boolean; standing?: boolean; unresolved?: string | null; fees?: EvmStoredFees } = {},
) {
  const payment = jest.fn(async () => stored);
  const inside = {
    payment,
    funds: async () => funds(),
    openCryptoPayUnresolved: jest.fn(async () => options.standing ?? false),
    unresolved: async () => options.unresolved ?? null,
    isNonceTaken: async () => false,
    release: jest.fn(async () => undefined),
    freeNonce: async () => '3',
    prepare: jest.fn(async (_accountId: string, _payment: Record<string, unknown>) => ID),
    queue: jest.fn(async () => undefined),
    end: jest.fn(async () => undefined),
  };
  const store = {
    payment,
    context: jest.fn(async () => ({
      address: KEY.address,
      headAgeSeconds: 1,
      feeAgeSeconds: 1,
      chainNonce: '3',
      isListed: options.isListed ?? true,
    })),
    underLock: (_network: string, _address: string, work: (tx: object) => unknown) => work(inside),
  };
  const reads = { fees: async () => options.fees ?? FEES };
  const check = jest.fn(async () => null as null);
  const payments = new EvmPayments(store as never, reads as never, { check } as never, { get: () => 'dev' } as never);
  return { payments, store, inside, check };
}

const signed = ({ callTo, callValue, callData, gasLimit, maxFee, priorityFee, nonce }: EvmPaymentRow) =>
  KEY.sign('Base', {
    to: callTo,
    value: BigInt(callValue),
    data: callData,
    gasLimit: BigInt(gasLimit),
    maxFee: BigInt(maxFee),
    priorityFee: BigInt(priorityFee),
    nonce: Number(nonce),
  });

const codeOf = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error) => {
      if (!(error instanceof HttpException)) {
        throw error;
      }
      return { status: error.getStatus(), code: (error.getResponse() as { code: string }).code };
    },
  );

describe('the price per gas of a payment its provider broadcasts', () => {
  const base = EVM_NETWORKS.Base;
  const normal = paymentPrice(base, FEES, 'normal');
  const fast = paymentPrice(base, FEES, 'fast');

  it('is the one of the choice while the provider takes it', () => {
    for (const minGasPrice of [0n, 1n, normal.maxFee]) {
      expect(handoverPrice(base, FEES, 'normal', minGasPrice)).toEqual(normal);
    }
  });

  it('has its highest price raised to the lowest one the provider takes, and the tip kept', () => {
    for (const minGasPrice of [normal.maxFee + 1n, fast.maxFee, MAX_HANDOVER_PRICE_FACTOR * fast.maxFee]) {
      expect(handoverPrice(base, FEES, 'normal', minGasPrice)).toEqual({
        maxFee: minGasPrice,
        priorityFee: normal.priorityFee,
      });
    }
    expect(handoverPrice(base, FEES, 'slow', fast.maxFee)?.priorityFee).toBe(
      paymentPrice(base, FEES, 'slow').priorityFee,
    );
  });

  it('is none once the provider asks for more than twice the price of fast', () => {
    expect(MAX_HANDOVER_PRICE_FACTOR).toBe(2n);
    for (const choice of ['slow', 'normal', 'fast'] as const) {
      expect(handoverPrice(base, FEES, choice, 2n * fast.maxFee + 1n)).toBeNull();
      expect(handoverPrice(base, FEES, choice, 10n ** 15n)).toBeNull();
    }
  });

  it('is a gas price on a legacy network', () => {
    const legacy = EVM_NETWORKS.BinanceSmartChain;
    expect(legacy.transactionType).toBe('legacy');
    expect(handoverPrice(legacy, FEES, 'normal', 0n)).toEqual({ maxFee: FEES.normal, priorityFee: null });
    expect(handoverPrice(legacy, FEES, 'normal', FEES.normal + 7n)).toEqual({
      maxFee: FEES.normal + 7n,
      priorityFee: null,
    });
    expect(handoverPrice(legacy, FEES, 'normal', 2n * FEES.fast + 1n)).toBeNull();
  });
});

describe('preparing the payment of an OpenCryptoPay link on an EVM network', () => {
  it('stores a transfer of exactly what the payment asks for, bound to it and to the end of its quote', async () => {
    const minGasPrice = paymentPrice(EVM_NETWORKS.Base, FEES, 'normal').maxFee + 5n;
    const { payments, store, inside } = paymentsWith(row({ state: 'estimating' }));
    const answer = await payments.prepareHandover(ACCOUNT, 'Base', handover({ minGasPrice }));
    expect(answer).toMatchObject({ prepareId: ID });
    expect(store.context).toHaveBeenCalledWith(ACCOUNT, 'Base', 'Base:ETH');
    expect(inside.openCryptoPayUnresolved).toHaveBeenCalledWith(ACCOUNT, LINK_KEY);
    expect(inside.prepare).toHaveBeenCalledTimes(1);
    expect(inside.prepare.mock.calls[0]).toEqual([
      ACCOUNT,
      {
        kind: 'payment',
        replacesId: null,
        nonce: '3',
        version: 0,
        action: 'transfer',
        params: { assetId: 'Base:ETH', recipient: TO, amount: '5' },
        type: 'eip1559',
        price: { maxFee: minGasPrice, priorityFee: paymentPrice(EVM_NETWORKS.Base, FEES, 'normal').priorityFee },
        handover: { openCryptoPayId: PAYMENT, until: UNTIL },
      },
    ]);
  });

  it('is refused while the registry does not send the asset, or the provider asks for a price the wallet never pays', async () => {
    for (const [options, request] of [
      [{ isListed: false }, handover()],
      [{}, handover({ minGasPrice: 10n ** 15n })],
    ] as const) {
      const { payments, inside } = paymentsWith(row(), options);
      expect(await codeOf(payments.prepareHandover(ACCOUNT, 'Base', request))).toEqual({
        status: 409,
        code: 'OpenCryptoPayMethodUnavailable',
      });
      expect(inside.prepare).not.toHaveBeenCalled();
    }
  });

  // Paying twice: another payment of the same link or payment stands, on whatever way it was paid.
  it('is refused while another payment of the same link stands, and while another payment of the account is open', async () => {
    const twice = paymentsWith(row(), { standing: true });
    expect(await codeOf(twice.payments.prepareHandover(ACCOUNT, 'Base', handover()))).toEqual({
      status: 409,
      code: 'OpenCryptoPayUnresolved',
    });
    expect(twice.inside.prepare).not.toHaveBeenCalled();
    expect(twice.inside.release).not.toHaveBeenCalled();

    const busy = paymentsWith(row(), { unresolved: ID });
    expect(await codeOf(busy.payments.prepareHandover(ACCOUNT, 'Base', handover()))).toEqual({
      status: 409,
      code: 'PaymentUnresolved',
    });
    expect(busy.inside.prepare).not.toHaveBeenCalled();
  });
});

describe('submitting the payment of an OpenCryptoPay link on an EVM network', () => {
  const asked = { openCryptoPayId: PAYMENT, key: LINK_KEY, assetId: 'Base:ETH', recipient: TO, amount: '5' };
  const notFound = { status: 404, code: 'PrepareNotFound' };

  it('queues the signed payment for its provider through the route of its link', async () => {
    const stored = row();
    const { payments, inside, check } = paymentsWith(stored);
    const dto = { prepareId: ID, transaction: signed(stored) };
    await payments.submit(ACCOUNT, 'Base', dto as never, 'session', asked);
    expect(check).toHaveBeenCalledTimes(1);
    expect(inside.openCryptoPayUnresolved).toHaveBeenCalledWith(ACCOUNT, LINK_KEY);
    expect(inside.queue).toHaveBeenCalledTimes(1);
  });

  it('is not found on the route of the family, so this service never broadcasts it', async () => {
    const stored = row();
    const { payments, inside, check } = paymentsWith(stored);
    for (const transaction of [signed(stored), undefined]) {
      const dto = { prepareId: ID, transaction };
      expect(await codeOf(payments.submit(ACCOUNT, 'Base', dto as never, 'session'))).toEqual(notFound);
    }
    expect(check).not.toHaveBeenCalled();
    expect(inside.queue).not.toHaveBeenCalled();
    // Nor is it ended by the question for its outcome there.
    expect(inside.end).not.toHaveBeenCalled();
  });

  it('takes no other payment of the account on the route of a link', async () => {
    const plain = row({ openCryptoPayId: null, handoverUntil: null });
    const { payments, inside } = paymentsWith(plain);
    const dto = { prepareId: ID, transaction: signed(plain) };
    expect(await codeOf(payments.submit(ACCOUNT, 'Base', dto as never, 'session', asked))).toEqual(notFound);
    expect(inside.queue).not.toHaveBeenCalled();
  });

  // After a reload the device finds the payment of a link again through the account, as on Bitcoin.
  it('names the OpenCryptoPay payment on the payment and on its cancellation, and on no other payment', async () => {
    const answerOf = async (stored: EvmPaymentRow) =>
      paymentsWith(stored).payments.payment(ACCOUNT, 'Base', ID) as Promise<Record<string, unknown>>;
    expect((await answerOf(row({ openCryptoPayOf: PAYMENT }))).openCryptoPayId).toBe(PAYMENT);
    const cancel = row({ kind: 'cancel', replacesId: ID, openCryptoPayId: null, handoverUntil: null });
    expect((await answerOf({ ...cancel, openCryptoPayOf: PAYMENT })).openCryptoPayId).toBe(PAYMENT);
    for (const none of [null, undefined]) {
      const plain = row({ openCryptoPayId: null, handoverUntil: null, openCryptoPayOf: none });
      expect(await answerOf(plain)).not.toHaveProperty('openCryptoPayId');
    }
  });

  it('reads that payment with the payment: its own, else the one of the payment it replaces', () => {
    const db = { query: jest.fn(async (_sql: string) => []) };
    void new EvmPaymentStore(db as never).outgoing(ACCOUNT, 'Base');
    expect(db.query.mock.calls[0][0].replace(/\s+/g, ' ')).toContain(
      'coalesce(p."open_crypto_pay_id", (SELECT r."open_crypto_pay_id" FROM "evm_prepared_payment" r ' +
        'WHERE r."id" = p."replaces_id")) AS "openCryptoPayOf"',
    );
  });

  it('takes only the payment that pays exactly what the link asks for now', async () => {
    const stored = row();
    const dto = { prepareId: ID, transaction: signed(stored) };
    for (const other of [
      { openCryptoPayId: '00000000-0000-4000-8000-00000000d002' },
      { assetId: 'Base:USDC' },
      { recipient: recipientOf('bbbbbb') },
      { amount: '6' },
    ]) {
      const { payments, inside } = paymentsWith(stored);
      expect([
        other,
        await codeOf(payments.submit(ACCOUNT, 'Base', dto as never, 'session', { ...asked, ...other })),
      ]).toEqual([other, notFound]);
      expect(inside.queue).not.toHaveBeenCalled();
    }
  });

  // Paying twice: of two submits for one link the second sees the first under the lock.
  it('queues nothing while another payment of the same link stands', async () => {
    const stored = row();
    const { payments, inside } = paymentsWith(stored, { standing: true });
    const dto = { prepareId: ID, transaction: signed(stored) };
    expect(await codeOf(payments.submit(ACCOUNT, 'Base', dto as never, 'session', asked))).toEqual({
      status: 409,
      code: 'OpenCryptoPayUnresolved',
    });
    expect(inside.queue).not.toHaveBeenCalled();
  });

  it('answers a payment that ran out with the quote as expired', async () => {
    const stored = row({ live: false });
    const { payments, inside } = paymentsWith(stored);
    const dto = { prepareId: ID, transaction: signed(stored) };
    expect(await codeOf(payments.submit(ACCOUNT, 'Base', dto as never, 'session', asked))).toEqual({
      status: 410,
      code: 'PrepareExpired',
    });
    expect(inside.queue).not.toHaveBeenCalled();
  });
});

// On a database, with the follower and a cancellation that is mined: test/sync/open-crypto-pay/open-crypto-pay-evm.db-spec.ts.
describe('a payment the provider accepted and no node shows', () => {
  const squeezed = (sql: string) => sql.replace(/\s+/g, ' ');

  it('may be taken back an hour after the follower first found it nowhere, and 14 days after its hand-over at the latest', () => {
    const sql = squeezed(evmRecoverableAtSql('o'));
    // Never one in a block, one whose nonce the chain counts, or one another version stands for.
    expect(sql).toContain(
      `o."handover_sent_at" IS NOT NULL AND o."status" IN ('queued', 'broadcast') AND o."height" IS NULL ` +
        `AND o."nonce_height" IS NULL AND NOT EXISTS`,
    );
    expect(sql).toContain(
      `THEN CASE o."status" WHEN 'queued' THEN o."handover_sent_at" + interval '1 hour' ` +
        `ELSE least(o."handover_sent_at" + interval '14 days', o."handover_unseen_since" + interval '1 hour') END END`,
    );
  });

  it('keeps every other payment of the account from the next nonce until a block has one of its versions', async () => {
    const calls: { sql: string; params: unknown[] }[] = [];
    const answers: unknown[][] = [[{ prepare_id: ID }], []];
    const db = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql: squeezed(sql), params });
        return answers.shift() ?? [];
      },
    };
    const store = new EvmPaymentStore(db as never);
    expect([await store.unresolved(ACCOUNT, 'Base'), await store.unresolved(ACCOUNT, 'Base')]).toEqual([true, false]);
    expect(calls[0].params).toEqual([ACCOUNT, 'Base']);
    expect(calls[0].sql).toContain(
      `AND (o."status" = 'queued' OR (o."status" = 'broadcast' AND o."handover_until" IS NOT NULL)) AND NOT EXISTS (`,
    );
    expect(calls[0].sql).toContain(
      `AND m."status" <> 'rejected' AND (m."height" IS NOT NULL OR m."status" IN ('confirmed', 'reverted'))`,
    );
  });
});
