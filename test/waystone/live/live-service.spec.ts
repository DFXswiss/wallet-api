import { DataSource } from 'typeorm';
import { WAYSTONE_WORK_KINDS, workOf, workPayload } from '../../../src/waystone/live/live-config';
import { WaystoneLiveService } from '../../../src/waystone/live/live.service';
import { fromHex, p2mrAddress, toHex } from '../../../src/waystone/p2mr';
import { parseTransaction } from '../../../src/waystone/p2mr-transaction';
import * as p2mrVerify from '../../../src/waystone/p2mr-verify';
import * as wayscript from '../vectors/wayscript.json';
import { liveOutput } from '../../../src/waystone/live/live-keys';
import { TRIPLE_KEY, signedTransaction } from './live.fixtures';

/**
 * What the live path does between its statements, without a database: when the signatures of a submit are checked, and
 * what `prepare` answers for the state of the node. The statements themselves run in live.db-spec.ts.
 */
const { largestPayment } = wayscript;
const ACCOUNT = '00000000-0000-4000-8000-0000000000f1';
const PREPARE = '00000000-0000-4000-8000-0000000000f2';
const LEAF = `4c93${largestPayment.publicKey}ac`;
const NOTIFY = 'SELECT pg_notify($1, $2)';

type Answer = [part: string, rows: (params: unknown[]) => unknown[]];

/** A data source that answers each statement by the first part it contains and records the order of everything. */
function database(answers: Answer[]) {
  const log: string[] = [];
  /** The parameters of every notification. */
  const notified: unknown[][] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    log.push(sql.replace(/\s+/g, ' ').trim());
    if (sql.includes('pg_notify')) {
      notified.push(params);
    }
    const answer = answers.find(([part]) => sql.includes(part));
    if (!answer) {
      throw new Error(`Unexpected statement: ${sql}`);
    }
    return answer[1](params);
  };
  const manager = { query };
  const source = {
    manager,
    transaction: async (work: (entityManager: unknown) => Promise<unknown>) => {
      log.push('BEGIN');
      return work(manager);
    },
  } as unknown as DataSource;
  return { source, log, notified };
}

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (typeof (error as any).getStatus !== 'function') {
      throw error;
    }
    return `${(error as any).getStatus()} ${(error as any).getResponse().code}`;
  }
  throw new Error('Expected a refusal');
}

describe('the payload that names stored work', () => {
  const SCRIPT = `5220${'ab'.repeat(32)}`;

  it.each(WAYSTONE_WORK_KINDS)('is read back as it was written (%s)', (kind) => {
    const id = kind === 'address' ? SCRIPT : ACCOUNT;
    expect(workOf(workPayload(kind, id))).toEqual({ kind, id });
  });

  const nameless = [
    '',
    ' ',
    'payment',
    'payment:',
    `:${ACCOUNT}`,
    `block:${ACCOUNT}`,
    `payment:${ACCOUNT}:b`,
    `Payment:${ACCOUNT}`,
    `toString:${ACCOUNT}`,
    // An id that has not the form of its kind.
    'payment:a',
    `payment:${ACCOUNT.toUpperCase()}`,
    `payment:${ACCOUNT}\n`,
    `payment: ${ACCOUNT}`,
    `payment:${SCRIPT}`,
    `grant:${SCRIPT}`,
    `faucet request:${SCRIPT}`,
    `address:${ACCOUNT}`,
    `address:0014${'ab'.repeat(20)}`,
    `address:${SCRIPT}00`,
    `address:${SCRIPT.toUpperCase()}`,
  ];

  it.each(nameless)('names no work when it is %j', (payload) => {
    expect(workOf(payload)).toBeUndefined();
  });
});

describe('submit of the live path', () => {
  const submitAnswers: Answer[] = [
    ['FROM "waystone_node_state"', () => [{ status: 'ok', height: 7, fresh: true }]],
    ['AS "gone"', () => [{ gone: false }]],
    ['pg_notify', () => []],
    ['AS "stale"', () => [{ stale: false }]],
    ['AS "used"', () => []],
    [
      'SELECT p."unsigned_tx", p."leaf_script"',
      () => [{ unsigned_tx: largestPayment.unsignedTx, leaf_script: LEAF, control_block: 'c2' }],
    ],
    [
      'SELECT "amount_sats", "script_pubkey"',
      () =>
        largestPayment.utxos.map((utxo) => ({
          amount_sats: String(utxo.amountSats),
          script_pubkey: largestPayment.scriptPubKey,
        })),
    ],
    ['pg_advisory_xact_lock', () => []],
    ['FOR UPDATE', () => []],
    ['SELECT DISTINCT i."script_pubkey"', () => [{ script_pubkey: largestPayment.scriptPubKey }]],
    ['AS "expired"', () => [{ expired: false }]],
    ['SELECT 1 FROM "waystone_payment"', () => []],
    ['INSERT INTO "waystone_payment"', () => []],
  ];
  const request = { prepareId: PREPARE, signedTx: largestPayment.signedTx };

  afterEach(() => jest.restoreAllMocks());

  it('checks the largest payment before its transaction, one input per turn of the event loop', async () => {
    const { source, log, notified } = database(submitAnswers);
    const real = p2mrVerify.verifyP2mrInput;
    let turnsBetween = -1;
    const turns: number[] = [];
    jest.spyOn(p2mrVerify, 'verifyP2mrInput').mockImplementation((...args) => {
      log.push('verify');
      turns.push(turnsBetween);
      // Another request that is ready while this input is checked gets its turn before the next one is.
      setImmediate(() => (turnsBetween = turns.length));
      return real(...args);
    });
    const answer = await new WaystoneLiveService(source).submit(ACCOUNT, request);
    expect(answer).toMatchObject({
      rulesVersion: 3,
      txid: largestPayment.txid,
      status: 'queued',
    });
    expect(turns).toEqual([-1, 1, 2, 3, 4, 5, 6, 7]);
    expect(log.lastIndexOf('verify')).toBeLessThan(log.indexOf('BEGIN'));
    expect(log.filter((entry) => entry === 'verify')).toHaveLength(8);
    // The sync service is woken in the transaction, right after the payment is stored.
    expect(log.slice(-2)).toEqual([expect.stringContaining('INSERT INTO "waystone_payment"'), NOTIFY]);
    expect(notified).toEqual([['waystone_work', `payment:${answer.paymentId}`]]);
  });

  it.each([
    [
      'the node became unavailable',
      'FROM "waystone_node_state"',
      { status: 'unavailable', height: 7, fresh: true },
      '503 WaystoneNodeUnavailable',
    ],
    [
      'the last check of the node grew old',
      'FROM "waystone_node_state"',
      { status: 'ok', height: 7, fresh: false },
      '503 WaystoneNodeUnavailable',
    ],
    ['a coin of the payment was spent', 'AS "gone"', { gone: true }, '409 WaystonePrepareStale'],
  ])('uses no confirmation and stores nothing when %s during the check of the signatures', async (...row) => {
    const [, statement, late, answer] = row;
    jest.spyOn(p2mrVerify, 'verifyP2mrInput').mockReturnValue({ valid: true } as never);
    const { source, log } = database([
      ['AS "used"', () => [{ unsigned_tx: largestPayment.unsignedTx, used: false }]],
      [statement, () => [late]],
      ...submitAnswers,
    ]);
    const confirmations = { required: true, check: jest.fn(async () => ({ id: 'confirmation' })) };
    const service = new WaystoneLiveService(source, confirmations as never);
    expect(await failure(service.submit(ACCOUNT, { ...request, confirmation: {} }, 'session'))).toBe(answer);
    expect(confirmations.check).toHaveBeenCalledTimes(1);
    // Judged under the locks, and nothing after it.
    expect(log.at(-1)).toContain(statement);
    expect(log.filter((entry) => /^(INSERT|UPDATE|DELETE)|pg_notify/.test(entry))).toEqual([]);
  });

  it('judges the maturity of the coins with the height the node has under the locks, before the confirmation', async () => {
    jest.spyOn(p2mrVerify, 'verifyP2mrInput').mockReturnValue({ valid: true } as never);
    // A coinbase coin at height 101: mature at height 200, immature again on a chain of 199 blocks.
    const submitAt = async (height: number) => {
      const { source, log } = database([
        ['AS "used"', () => [{ unsigned_tx: largestPayment.unsignedTx, used: false }]],
        ['FROM "waystone_node_state"', () => [{ status: 'ok', height, fresh: true }]],
        [
          'AS "gone"',
          ([prepareId, rules, tip, maturity]) => {
            expect([prepareId, rules]).toEqual([PREPARE, 3]);
            return [{ gone: (tip as number) - 101 + 1 < (maturity as number) }];
          },
        ],
        ...submitAnswers,
      ]);
      const confirmations = { required: true, check: jest.fn(async () => null) };
      const service = new WaystoneLiveService(source, confirmations as never);
      const answer = await service.submit(ACCOUNT, { ...request, confirmation: {} }, 'session').then(
        ({ status }) => status,
        (error) => error.getResponse().code,
      );
      return [answer, log.filter((entry) => entry.startsWith('INSERT')).length];
    };
    expect(await submitAt(199)).toEqual(['WaystonePrepareStale', 0]);
    expect(await submitAt(200)).toEqual(['queued', 1]);
  });

  it('opens no transaction for a payment with one signature that does not hold', async () => {
    const { source, log } = database(submitAnswers);
    const { witnesses } = parseTransaction(fromHex(largestPayment.signedTx));
    const signedTx = signedTransaction(largestPayment.unsignedTx, (index) =>
      (witnesses as Uint8Array[][])[index].map((element, position) => {
        const copy = Uint8Array.from(element);
        if (index === 7 && position === 0) {
          copy[40] ^= 1;
        }
        return toHex(copy);
      }),
    );
    expect(await failure(new WaystoneLiveService(source).submit(ACCOUNT, { ...request, signedTx }))).toBe(
      '400 WaystoneWitnessInvalid',
    );
    expect(log).not.toContain('BEGIN');
  });

  it('refuses the payment beyond the bound of waiting signatures with 429 and stores nothing for it', async () => {
    const { source, log } = database(submitAnswers);
    jest.spyOn(p2mrVerify, 'verifyP2mrInput').mockReturnValue({ valid: true } as never);
    const service = new WaystoneLiveService(source);
    const results = await Promise.allSettled(Array.from({ length: 3 }, () => service.submit(ACCOUNT, request)));
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled', 'rejected']);
    expect(await failure(Promise.reject((results[2] as PromiseRejectedResult).reason))).toBe('429 WaystoneRateLimited');
    expect(log.filter((entry) => entry.startsWith('INSERT'))).toHaveLength(2);
    // Sent again it goes through: its prepare is still open.
    expect(await service.submit(ACCOUNT, request)).toMatchObject({ status: 'queued' });
  });

  it('never queues a payment whose signatures were not checked', async () => {
    // The first read finds the prepare expired; whatever the transaction reads then, nothing is stored.
    const { source, log } = database(
      submitAnswers.map(([part, rows]): Answer => [part, part.startsWith('SELECT p."unsigned_tx"') ? () => [] : rows]),
    );
    expect(await failure(new WaystoneLiveService(source).submit(ACCOUNT, request))).toBe('410 WaystonePrepareExpired');
    expect(log.some((entry) => entry.startsWith('INSERT'))).toBe(false);
  });
});

describe('the address and the faucet of the live path', () => {
  const output = liveOutput(fromHex(TRIPLE_KEY));
  const request = { keyType: 'secp256k1+secp521r1+shrincs', publicKey: TRIPLE_KEY, address: output.address };
  const answers = (status: string, stored: unknown[] = []): Answer[] => [
    ['pg_advisory_xact_lock', () => []],
    ['AS "stable"', () => [{ stable: false }]],
    ['INSERT INTO "waystone_live_address"', () => []],
    ['FROM "waystone_live_address"', () => stored],
    ['FROM "waystone_node_state"', () => [{ status, height: 7, fresh: true }]],
    ['pg_notify', () => []],
  ];

  it('wakes the sync service for a new address, not for the same one again', async () => {
    const first = database(answers('ok'));
    await new WaystoneLiveService(first.source).registerAddress(ACCOUNT, request);
    expect(first.log.slice(-2)).toEqual([expect.stringContaining('INSERT INTO "waystone_live_address"'), NOTIFY]);
    expect(first.notified).toEqual([['waystone_work', `address:${toHex(output.scriptPubKey)}`]]);
    const again = database(
      answers('ok', [{ rules_version: 3, stable: false, script_pubkey: toHex(output.scriptPubKey) }]),
    );
    await new WaystoneLiveService(again.source).registerAddress(ACCOUNT, request);
    expect(again.log.at(-1)).toContain('INSERT INTO "waystone_live_address"');
  });

  it('wakes the sync service for a new grant by its id, not when none was created', async () => {
    const GRANT = '00000000-0000-4000-8000-0000000000f3';
    for (const created of [[{ id: GRANT }], []]) {
      const { source, log, notified } = database([
        ['INSERT INTO "waystone_grant"', () => created],
        ['FROM "waystone_grant"', () => []],
        ...answers('ok', [
          { rules_version: 3, stable: true, script_pubkey: toHex(output.scriptPubKey), address: output.address },
        ]),
      ]);
      await new WaystoneLiveService(source).registerAddress(
        ACCOUNT,
        { ...request, stableAddress: true },
        { stable: true, grant: true },
      );
      expect(notified).toEqual(created.map(({ id }) => ['waystone_work', `grant:${id}`]));
      const stored = log.findIndex((entry) => entry.startsWith('INSERT INTO "waystone_grant"'));
      expect(log.indexOf(NOTIFY)).toBe(created.length ? stored + 1 : -1);
    }
  });

  it.each([
    ['address', (service: WaystoneLiveService) => service.registerAddress(ACCOUNT, request)],
    ['faucet request', (service: WaystoneLiveService) => service.requestFaucet(ACCOUNT)],
  ])('stores no %s when the node became unavailable before the locks were taken', async (_case, write) => {
    const { source, log } = database(answers('unavailable'));
    expect(await failure(write(new WaystoneLiveService(source)))).toBe('503 WaystoneNodeUnavailable');
    expect(log.at(-1)).toContain('FROM "waystone_node_state"');
    expect(log.some((entry) => entry.startsWith('INSERT'))).toBe(false);
  });
});

describe('prepare of the live path while the node is not available', () => {
  const destination = p2mrAddress(fromHex(largestPayment.destinationScriptPubKey).slice(2), 'bcrt');

  it.each([
    ['said to be unavailable', [{ status: 'unavailable', height: 7, fresh: true }]],
    ['checked too long ago', [{ status: 'ok', height: 7, fresh: false }]],
    ['never checked for this generation', []],
  ])('answers 503 WaystoneNodeUnavailable and stores nothing for a node %s', async (_case, state) => {
    const { source, log } = database([
      [
        'FROM "waystone_live_address"',
        () => [{ rules_version: 3, stable: false, script_pubkey: largestPayment.scriptPubKey, leaf_script: LEAF }],
      ],
      ['FROM "waystone_node_state"', () => state],
    ]);
    expect(await failure(new WaystoneLiveService(source).prepare(ACCOUNT, { destination, amountSats: 11_000 }))).toBe(
      '503 WaystoneNodeUnavailable',
    );
    // The lock of the account first, then the state of the node, then nothing.
    expect(log).toEqual([
      'BEGIN',
      expect.stringContaining('FOR UPDATE'),
      expect.stringContaining('FROM "waystone_node_state"'),
    ]);
  });
});
