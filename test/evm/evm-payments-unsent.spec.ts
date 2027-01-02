import { HttpException } from '@nestjs/common';
import { walletError } from '../../src/common/wallet-error';
import type { EvmFunds } from '../../src/evm/evm-payment';
import type { EvmPaymentKind, EvmVersion } from '../../src/evm/evm-payment-states';
import type { EvmPaymentRow } from '../../src/evm/evm-payment.store';
import { EvmPayments } from '../../src/evm/evm-payments';
import { TestKey, recipientOf } from './support/evm.fixtures';

// What is answered of a version that was not sent, on every way it can come to that: the answer follows the whole
// payment (docs/evm-foundation.md, section 9, "States and transitions").

const ID = '11111111-2222-4333-8444-555555555555';
const KEY = new TestKey(7);
const TO = recipientOf('aaaaaa');

const version = (rest: Partial<EvmVersion>): EvmPaymentRow['versions'][number] => ({
  version: 0,
  kind: 'payment',
  status: 'broadcast',
  height: null,
  maxFee: '10',
  priorityFee: '1',
  raw: null,
  ...rest,
});

const row = (rest: Partial<EvmPaymentRow>): EvmPaymentRow => ({
  id: ID,
  from: KEY.address,
  kind: 'cancel',
  replacesId: '99999999-2222-4333-8444-555555555555',
  nonce: '3',
  version: 1,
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
  expiresAt: new Date(0),
  submitted: false,
  live: true,
  overdue: false,
  status: null,
  hash: null,
  confirmations: 0,
  versions: [version({})],
  same: [],
  ...rest,
});

/** An address with plenty of the coin, or with these balances; a null one is not known. */
const fundsWith = (balances: Record<string, bigint | null> = { 'Base:ETH': 10n ** 18n }): EvmFunds => ({
  nativeAssetId: 'Base:ETH',
  balances: new Map(Object.entries(balances).map(([id, amount]) => [id, amount ?? 0n])),
  unread: new Set(Object.keys(balances).filter((id) => balances[id] === null)),
  open: [],
});

/**
 * The service with one stored payment; `isTaken`, `check`, `queue` and `funds` are what the database and the confirmation
 * say.
 */
function paymentsWith(
  stored: EvmPaymentRow | null,
  {
    isTaken = false,
    check = async () => null as null,
    queue = async () => undefined,
    funds = async () => fundsWith(),
  }: {
    isTaken?: boolean;
    check?: () => Promise<null>;
    queue?: () => Promise<void>;
    funds?: (exceptNonce: string) => Promise<EvmFunds>;
  } = {},
) {
  const payment = async () => stored;
  const inside = {
    payment,
    unresolved: async () => null as null,
    isNonceTaken: async () => isTaken,
    end: async () => undefined as void,
    queue,
    funds,
  };
  const store = {
    payment,
    underLock: (_network: string, _address: string, work: (tx: object) => unknown) => work(inside),
  };
  return new EvmPayments(store as never, {} as never, { check } as never, { get: () => 'dev' } as never);
}

const signed = (key: TestKey, { callTo, callValue, callData, gasLimit, maxFee, priorityFee, nonce }: EvmPaymentRow) =>
  key.sign('Base', {
    to: callTo,
    value: BigInt(callValue),
    data: callData,
    gasLimit: BigInt(gasLimit),
    maxFee: BigInt(maxFee),
    priorityFee: BigInt(priorityFee),
    nonce: Number(nonce),
  });
const failing = (code: string) => async () => {
  throw walletError(code === 'TransactionConfirmationRequired' ? 403 : 400, code);
};

type Way = [
  name: string,
  code: string,
  rest: Partial<EvmPaymentRow>,
  work: (stored: EvmPaymentRow) => Promise<unknown>,
];
const submit = (payments: EvmPayments, transaction?: string) =>
  payments.submit('account', 'Base', { prepareId: ID, transaction } as never, 'session');
const target = (stored: EvmPaymentRow) => paymentsWith(stored).confirmationTarget('account', 'Base', ID);

const WAYS: Way[] = [
  ['the begin of its confirmation after it expired', 'PrepareExpired', { live: false }, target],
  ['the begin of its confirmation before its estimate', 'PrepareNotFound', { state: 'estimating' }, target],
  ['a submit after it expired', 'PrepareExpired', { live: false }, (of) => submit(paymentsWith(of), signed(KEY, of))],
  ['the question for its outcome', 'PaymentNotSubmitted', {}, (of) => submit(paymentsWith(of))],
  ['the question after it expired', 'PrepareExpired', { live: false }, (of) => submit(paymentsWith(of))],
  [
    'a submit once its nonce is used',
    'NonceTaken',
    {},
    (of) => submit(paymentsWith(of, { isTaken: true }), signed(KEY, of)),
  ],
  ['a submit of something else', 'TransactionMismatch', {}, (of) => submit(paymentsWith(of), '0x00')],
  [
    'a submit signed by another key',
    'SignatureInvalid',
    {},
    (of) => submit(paymentsWith(of), signed(new TestKey(8), of)),
  ],
  [
    'a submit without its confirmation',
    'TransactionConfirmationRequired',
    {},
    (of) => submit(paymentsWith(of, { check: failing('TransactionConfirmationRequired') }), signed(KEY, of)),
  ],
  [
    'a submit whose confirmation was used up',
    'TransactionConfirmationInvalid',
    {},
    (of) => submit(paymentsWith(of, { queue: failing('TransactionConfirmationInvalid') }), signed(KEY, of)),
  ],
  [
    'a submit its funds do not cover anymore',
    'InsufficientFundsForFee',
    {},
    (of) => submit(paymentsWith(of, { funds: async () => fundsWith({ 'Base:ETH': 9n }) }), signed(KEY, of)),
  ],
  [
    'a submit while its funds are not known',
    'AccountSyncPending',
    {},
    (of) => submit(paymentsWith(of, { funds: async () => fundsWith({ 'Base:ETH': null }) }), signed(KEY, of)),
  ],
  [
    'a submit again after the network refused it',
    'BroadcastRejected',
    { submitted: true, status: 'rejected' },
    (of) => submit(paymentsWith(of), signed(KEY, of)),
  ],
];

const bodyOf = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error) => {
      if (!(error instanceof HttpException)) {
        throw error;
      }
      return error.getResponse() as { code: string; reason?: string; userMessage: string };
    },
  );

describe.each(WAYS)('%s', (_name, plain, rest, work) => {
  const answer = (kind: EvmPaymentKind, versions: EvmPaymentRow['versions']) =>
    bodyOf(work(row({ ...rest, kind, versions })));
  const NOTHING = /nothing (left|was sent)/i;

  it.each(['speedUp', 'cancel'] as const)('says of a %s that its payment is still on its way', async (kind) => {
    const body = await answer(kind, [version({})]);
    expect(body).toMatchObject({
      code: plain,
      reason: plain === 'BroadcastRejected' ? 'evmReplacementRejected' : 'evmPaymentInProgress',
    });
    expect(body.userMessage).toMatch(/do not send it again/);
    expect(body.userMessage).not.toMatch(NOTHING);
  });

  // The numbers are the rows of the two tables "The states of a payment" of the document; the last column is what the
  // sentence says of paying again.
  it.each<[string, EvmPaymentRow['versions'], string, string, RegExp]>([
    [
      'is being checked (7)',
      [version({ nonceUsed: true })],
      'PaymentBeingChecked',
      'PaymentBeingChecked',
      /^Your payment is being checked\. Please do not send it again\.$/,
    ],
    [
      'is in a block (8)',
      [version({ height: 7 })],
      'PaymentInBlock',
      'PaymentInBlock',
      /Please do not send it again\.$/,
    ],
    [
      'is being cancelled in a block (9)',
      [version({}), version({ version: 1, kind: 'cancel', height: 7 })],
      'CancellationInBlock',
      'CancellationInBlock',
      /Please wait until it is final\.$/,
    ],
    [
      'is confirmed (11)',
      [version({ status: 'confirmed', height: 7 })],
      'PaymentAlreadyConfirmed',
      'PaymentConfirmed',
      /^This payment is already confirmed/,
    ],
    [
      'failed (12)',
      [version({ status: 'reverted', height: 7 })],
      'PaymentReverted',
      'PaymentReverted',
      /check your balance before you send it again\.$/,
    ],
    [
      'was cancelled (13)',
      [version({ status: 'replaced' }), version({ version: 1, kind: 'cancel', status: 'confirmed', height: 7 })],
      'PaymentCancelled',
      'PaymentCancelled',
      /did not reach its destination/,
    ],
  ])('says that its payment %s', async (_state, versions, speedUp, cancel, advice) => {
    for (const [kind, code] of [
      ['speedUp', speedUp],
      ['cancel', cancel],
    ] as const) {
      const body = await answer(kind, versions);
      expect(body.code).toBe(code);
      expect(body.userMessage).not.toMatch(NOTHING);
      expect(body.userMessage).toMatch(advice);
    }
  });

  it.each(['speedUp', 'cancel'] as const)(
    'says of a %s that the nonce of its payment was used without it (14)',
    async (kind) => {
      const body = await answer(kind, [version({ status: 'replaced' })]);
      // A used nonce is what a submit finds before it looks at the funds and at the confirmation once more.
      const isLater = ['TransactionConfirmationInvalid', 'InsufficientFundsForFee', 'AccountSyncPending'];
      const code = isLater.includes(plain) ? 'NonceTaken' : plain;
      expect(body).toMatchObject({ code, reason: 'evmPaymentOvertaken' });
      expect(body.userMessage).toMatch(/check your balance before you send it again/);
    },
  );
});

describe('the plain answer', () => {
  it.each(WAYS)('stays for a payment without another version: %s', async (_name, plain, rest, work) => {
    const body = await bodyOf(work(row({ ...rest, kind: 'payment', replacesId: null, version: 0, versions: [] })));
    expect(body).toMatchObject({ code: plain });
    expect(body.reason).toBe(plain === 'BroadcastRejected' ? 'evmBroadcastRejected' : undefined);
    // Rows 1 and 2: what ended may be paid again.
    if (['PrepareExpired', 'BroadcastRejected', 'NonceTaken'].includes(plain)) {
      expect(body.userMessage).toMatch(/Please start a new payment\.$/);
    }
  });

  // Row 16: the same signed bytes, or the same transaction signed once more, were accepted under another `prepareId`.
  it.each(WAYS)(
    'is not given while another payment sent the very same transaction: %s',
    async (_n, plain, rest, work) => {
      const answerWith = (same: EvmVersion) =>
        bodyOf(work(row({ ...rest, kind: 'payment', replacesId: null, version: 0, versions: [], same: [same] })));
      const open = await answerWith(version({}));
      expect(open).toMatchObject({ code: plain, reason: 'evmPaymentInProgress' });
      expect(open.userMessage).toMatch(/do not send it again/);
      expect((await answerWith(version({ height: 7 }))).code).toBe('PaymentInBlock');
      expect((await answerWith(version({ status: 'confirmed', height: 7 }))).code).toBe('PaymentAlreadyConfirmed');
    },
  );

  it.each(['speedUp', 'cancel'] as const)(
    'of a refused %s names the one that took its place under another `prepareId`, not only the payment before',
    async (kind) => {
      const both = [version({}), version({ version: 1, kind })];
      const refused = row({ kind, submitted: true, status: 'rejected', versions: both, same: both });
      const body = await bodyOf(submit(paymentsWith(refused), signed(KEY, refused)));
      expect(body).toMatchObject({ code: 'BroadcastRejected', reason: 'evmPaymentInProgress' });
    },
  );

  it('says nothing of the payment for an id nobody knows, which can have been that of a replacement', async () => {
    const body = await bodyOf(paymentsWith(null).payment('account', 'Base', ID));
    expect(body).toMatchObject({ code: 'PrepareNotFound', reason: 'evmPrepareNotFound' });
    expect(body.userMessage).not.toMatch(/nothing/i);
  });
});

describe('the state of a payment whose transaction another one sent', () => {
  it.each<[string, Partial<EvmPaymentRow>, string, string]>([
    ['refused', { submitted: true, status: 'rejected' }, 'rejected', 'replaced'],
    ['expired', { live: false }, 'expired', 'replaced'],
    ['still to be signed', {}, 'prepared', 'prepared'],
  ])('%s', async (_name, rest, alone, beside) => {
    const stateWith = async (same: EvmVersion[]) => {
      const stored = row({ ...rest, kind: 'payment', replacesId: null, version: 0, versions: [], same });
      return (await paymentsWith(stored).payment('account', 'Base', ID)).state;
    };
    expect([await stateWith([]), await stateWith([version({})])]).toEqual([alone, beside]);
  });
});

describe('a replacement of a replacement', () => {
  const FIRST = '99999999-2222-4333-8444-555555555555';
  const NEXT = '77777777-2222-4333-8444-555555555555';

  const refused = { state: 'refused', refusal: { code: 'WouldRevert' } as EvmPaymentRow['refusal'] } as const;
  const everything = (assetId: string): Partial<EvmPaymentRow> => ({
    params: { assetId, recipient: TO, amount: null },
    result: { assetId, recipient: TO, amount: '5' },
  });

  it.each<[string, Partial<EvmPaymentRow>, Partial<EvmPaymentRow>, string, string | null]>([
    ['of an amount, not estimated yet,', {}, { state: 'estimating' }, 'Base:ETH', '5'],
    ['of an amount, refused by its estimate,', {}, refused, 'Base:ETH', '5'],
    ['of the whole token', everything('Base:USDC'), refused, 'Base:USDC', '5'],
    // The higher fee has to come from the amount, which only the estimate knows.
    ['of the whole coin', everything('Base:ETH'), refused, 'Base:ETH', null],
  ])('%s has the action of the payment that was sent', async (_name, sent, rest, assetId, faster) => {
    const first = row({
      id: FIRST,
      kind: 'payment',
      replacesId: null,
      version: 0,
      submitted: true,
      status: 'broadcast',
      ...sent,
    });
    const named = row({ kind: 'speedUp', params: first.result, result: null, ...rest });
    const rows = new Map([first, named].map((each) => [each.id, each]));
    const inside = {
      payment: async (_account: string, id: string) => rows.get(id) ?? null,
      release: async () => undefined as void,
      prepare: async (_account: string, { kind, replacesId, params }: EvmPaymentRow) => {
        // As the database does it: what is there is the request, and no result before the estimate.
        rows.set(NEXT, row({ id: NEXT, kind, replacesId, params, state: 'estimating', result: null }));
        return NEXT;
      },
    };
    const store = {
      payment: async (_account: string, _network: string, id: string) => rows.get(id) ?? null,
      underLock: (_network: string, _address: string, work: (tx: object) => unknown) => work(inside),
    };
    const payments = new EvmPayments(store as never, {} as never, {} as never, { get: () => 'dev' } as never);
    const fees = { baseFee: 1n, slow: 1n, normal: 1n, fast: 1n, transferL1Fee: 0n, syncedAt: new Date(0) };
    jest.spyOn(payments as never as { spending(): Promise<object> }, 'spending').mockResolvedValue({ fees });
    for (const kind of ['speedUp', 'cancel'] as const) {
      expect(await payments.replace('account', 'Base', ID, kind, 'normal')).toMatchObject({
        prepareId: NEXT,
        state: 'estimating',
        kind,
        replaces: FIRST,
        action: { type: 'transfer', assetId, amount: kind === 'speedUp' ? faster : '5' },
      });
    }
  });
});

describe('the funds at a submit', () => {
  const USDC = { assetId: 'Base:USDC', recipient: TO, amount: '500' };
  const payment = (rest: Partial<EvmPaymentRow> = {}) =>
    row({ kind: 'payment', replacesId: null, version: 0, versions: [], result: USDC, callValue: '0', ...rest });
  const FEE = 21_000n * 20n;

  /** Submits with these balances at the moment of the lock; answers the error and whether it was queued. */
  async function submitted(stored: EvmPaymentRow, balances: Record<string, bigint | null>) {
    const queue = jest.fn(async () => undefined);
    const funds = jest.fn(async (_exceptNonce: string) => fundsWith(balances));
    const payments = paymentsWith(stored, { queue, funds });
    return { body: await bodyOf(submit(payments, signed(KEY, stored))), queue, funds };
  }

  it('are looked at again: what an allowance moved after the estimate is not paid with', async () => {
    const before = await submitted(payment(), { 'Base:ETH': FEE, 'Base:USDC': 500n });
    expect(before.queue).toHaveBeenCalledTimes(1);
    const { body, queue } = await submitted(payment(), { 'Base:ETH': FEE, 'Base:USDC': 499n });
    expect(body).toMatchObject({
      code: 'InsufficientFunds',
      assetId: 'Base:USDC',
      required: '500',
      available: '499',
      missing: '1',
    });
    expect(queue).not.toHaveBeenCalled();
  });

  it('have to cover the whole fee ceiling, and to be known', async () => {
    const poor = await submitted(payment(), { 'Base:ETH': FEE - 1n, 'Base:USDC': 500n });
    expect(poor.body).toMatchObject({
      code: 'InsufficientFundsForFee',
      missing: '1',
      userMessage: 'Your balance is not enough for the network fee.',
    });
    const unread = await submitted(payment(), { 'Base:ETH': FEE, 'Base:USDC': null });
    expect(unread.body).toMatchObject({ code: 'AccountSyncPending' });
    expect([poor.queue, unread.queue].map(({ mock }) => mock.calls.length)).toEqual([0, 0]);
  });

  it('of a replacement are those without the payment it replaces, and a cancellation needs only its fee', async () => {
    const cancel = row({ result: USDC, callValue: '0' });
    const { queue, funds } = await submitted(cancel, { 'Base:ETH': FEE, 'Base:USDC': 0n });
    expect(queue).toHaveBeenCalledTimes(1);
    expect(funds).toHaveBeenCalledWith('3');
    const { body } = await submitted(row({ kind: 'speedUp', result: USDC, callValue: '0' }), {
      'Base:ETH': FEE,
      'Base:USDC': 0n,
    });
    // The amounts stay beside the reason: the payment before is still on its way.
    expect(body).toMatchObject({ code: 'InsufficientFunds', missing: '500', reason: 'evmPaymentInProgress' });
  });
});
