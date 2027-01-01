import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { WaystoneRegtest1799240000000 } from '../../../src/migrations/1799240000000-WaystoneRegtest';
import {
  ADDRESS_SCAN_FUNCTIONS,
  ADDRESS_SCAN_TRIGGER_FUNCTIONS,
  SCAN_FRESH_SECONDS,
  SCAN_STATE_ROW,
  WaystoneAddressScan1799561400000,
} from '../../../src/migrations/1799561400000-WaystoneAddressScan';
import { compactSize, concatBytes, fromHex, toHex } from '../../../src/waystone/p2mr';
import { parseTransaction, serializeTransaction } from '../../../src/waystone/p2mr-transaction';
import { WAYSTONE_UTXO_STATE } from '../../../src/waystone/live/live-config';
import { liveOutput, txidOf } from '../../../src/waystone/live/live-keys';
import {
  FAUCET_PER_ACCOUNT_PER_HOUR,
  FAUCET_TOTAL_PER_HOUR,
  LIVE_FEE_SATS,
  LIVE_GATE_OFF,
  MAX_LIVE_SIGNATURE_BYTES,
  NODE_STATE_MAX_AGE_SECONDS,
  WELCOME_GRANT_SATS,
  WaystoneLiveService,
} from '../../../src/waystone/live/live.service';
import { TransactionConfirmations } from '../../../src/bitcoin/transaction-confirmations';
import { walletError } from '../../../src/common/wallet-error';
import { WaystoneWelcomeGrant1799270000000 } from '../../../src/migrations/1799270000000-WaystoneWelcomeGrant';
import { WaystoneConfirmationTargets, waystoneTxid } from '../../../src/waystone/live/live-confirmation';
import { featuresWith } from '../../wallet-features.fixtures';
import { freshSchema, testDatabaseUrl } from '../../sync/support/database';
import { K1_KEY, P521_KEY } from './live.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-00000000b001';
const OTHER = '00000000-0000-4000-8000-00000000b002';
const OWN = liveOutput('secp521r1', fromHex(P521_KEY));
const HYBRID = liveOutput('secp256k1+secp521r1', fromHex(`${K1_KEY}${P521_KEY}`));
const DESTINATION = HYBRID.address;
const SCRIPT = toHex(OWN.scriptPubKey);

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return `${(error as any).getStatus()} ${(error as any).getResponse().code}`;
  }
  throw new Error('Expected a refusal');
}

/** The prepared transaction with a witness per input, serialized with the segwit marker. */
function signed(unsignedTx: string, witness: (index: number) => string[]): string {
  const raw = fromHex(unsignedTx);
  const tx = parseTransaction(raw);
  const witnesses = tx.inputs.map((_, index) => {
    const items = witness(index).map(fromHex);
    return concatBytes(compactSize(items.length), ...items.flatMap((item) => [compactSize(item.length), item]));
  });
  return toHex(
    concatBytes(raw.slice(0, 4), new Uint8Array([0x00, 0x01]), raw.slice(4, -4), ...witnesses, raw.slice(-4)),
  );
}

const SIG = 'ab'.repeat(133);

describe('the live regtest path of wallet-api in the database (README, "Live regtest path")', () => {
  let owner: DataSource;
  let api: DataSource;
  let service: WaystoneLiveService;

  beforeAll(async () => {
    owner = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    service = new WaystoneLiveService(api);
  });

  afterAll(async () => {
    await api?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    await owner.query(
      `TRUNCATE "wallet_account", "waystone_utxo", "waystone_node_state", "waystone_incoming", "sync_job_state",
         "waystone_address_scan" CASCADE`,
    );
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [ACCOUNT, OTHER]);
  });

  const setNode = (status: string, height: number | null, ageSeconds = 0) =>
    owner.query(
      `INSERT INTO "waystone_node_state" ("id", "status", "height", "checked_at")
       VALUES (1, $1, $2, now() - make_interval(secs => $3))
       ON CONFLICT ("id") DO UPDATE SET "status" = $1, "height" = $2, "checked_at" = now() - make_interval(secs => $3)`,
      [status, height, ageSeconds],
    );

  const addUtxo = (txid: string, amount: number, height = 10, coinbase = false, script = SCRIPT) =>
    owner.query(`INSERT INTO "waystone_utxo" VALUES ($1, 0, $2, $3, $4, $5)`, [txid, script, amount, height, coinbase]);

  const register = (account = ACCOUNT) =>
    service.registerAddress(account, { keyType: 'secp521r1', publicKey: P521_KEY, address: OWN.address });

  /** A scan of the sync service read the live address of the account; answers how many proofs it wrote. */
  const scanned = async (account = ACCOUNT): Promise<number> => {
    const [row] = await owner.query(
      `SELECT "waystone_scan_covered"(ARRAY(
         SELECT "script_pubkey" FROM "waystone_live_address" WHERE "wallet_account_id" = $1)) AS "covered"`,
      [account],
    );
    return row.covered;
  };

  describe('the node', () => {
    it('is unavailable without a check, with a stale check, and when the sync service said so', async () => {
      expect(await service.nodeState()).toEqual({ status: 'unavailable', height: null });
      await setNode('ok', 120);
      expect(await service.nodeState()).toEqual({ status: 'ok', height: 120 });
      await setNode('ok', 120, 61);
      expect(await service.nodeState()).toEqual({ status: 'unavailable', height: 120 });
      await setNode('unavailable', 121);
      expect(await service.nodeState()).toEqual({ status: 'unavailable', height: 121 });
    });

    it('takes a check in the future of the database clock for none', async () => {
      // The clock was set back after the check: without this the node would look checked for 30 s more than a minute.
      await setNode('ok', 120, -30);
      expect(await service.nodeState()).toEqual({ status: 'unavailable', height: 120 });
    });
  });

  describe('POST live/address', () => {
    it.each([
      ['an unknown key type', { keyType: 'secp256k1', publicKey: P521_KEY }],
      ['upper-case hex', { keyType: 'secp521r1', publicKey: `01${'ab'.repeat(65)}`.toUpperCase() }],
      ['an odd length', { keyType: 'secp521r1', publicKey: P521_KEY.slice(1) }],
      ['an empty key', { keyType: 'secp521r1', publicKey: '' }],
      ['a hybrid key for secp521r1', { keyType: 'secp521r1', publicKey: `${K1_KEY}${P521_KEY}` }],
      ['a coordinate not below p', { keyType: 'secp521r1', publicKey: `01${'ff'.repeat(65)}` }],
    ])('refuses %s with 400 WaystonePublicKeyInvalid', async (_case, request) => {
      expect(await failure(service.registerAddress(ACCOUNT, { ...request, address: OWN.address }))).toBe(
        '400 WaystonePublicKeyInvalid',
      );
      expect(await owner.query(`SELECT * FROM "waystone_live_address"`)).toEqual([]);
    });

    it('refuses an address that is not the one of the key with 400 WaystoneAddressMismatch', async () => {
      expect(
        await failure(
          service.registerAddress(ACCOUNT, { keyType: 'secp521r1', publicKey: P521_KEY, address: HYBRID.address }),
        ),
      ).toBe('400 WaystoneAddressMismatch');
    });

    it('stores one live address per account and replaces it', async () => {
      expect(
        await service.registerAddress(ACCOUNT, {
          keyType: 'secp521r1',
          publicKey: P521_KEY,
          address: OWN.address.toUpperCase(),
        }),
      ).toEqual({ address: OWN.address, scriptPubKey: SCRIPT, keyType: 'secp521r1', welcomeGrant: null });
      const stored = () =>
        owner.query(
          `SELECT "key_type", "public_key", "address", "script_pubkey", "leaf_script", "control_block", "key_version"
             FROM "waystone_live_address" WHERE "wallet_account_id" = $1`,
          [ACCOUNT],
        );
      expect(await stored()).toEqual([
        {
          key_type: 'secp521r1',
          public_key: P521_KEY,
          address: OWN.address,
          script_pubkey: SCRIPT,
          leaf_script: toHex(OWN.leafScript),
          control_block: toHex(OWN.controlBlock),
          key_version: 0xa1,
        },
      ]);
      expect(
        await service.registerAddress(ACCOUNT, {
          keyType: 'secp256k1+secp521r1',
          publicKey: `${K1_KEY}${P521_KEY}`,
          address: HYBRID.address,
        }),
      ).toEqual({
        address: HYBRID.address,
        scriptPubKey: toHex(HYBRID.scriptPubKey),
        keyType: 'secp256k1+secp521r1',
        welcomeGrant: null,
      });
      // A re-read answers the key type of the stored address.
      expect(await service.account(ACCOUNT, null)).toMatchObject({
        address: HYBRID.address,
        keyType: 'secp256k1+secp521r1',
      });
      expect(await stored()).toEqual([
        {
          key_type: 'secp256k1+secp521r1',
          public_key: `${K1_KEY}${P521_KEY}`,
          address: HYBRID.address,
          script_pubkey: toHex(HYBRID.scriptPubKey),
          leaf_script: toHex(HYBRID.leafScript),
          control_block: toHex(HYBRID.controlBlock),
          key_version: 0xa3,
        },
      ]);
    });
  });

  describe('POST live/faucet', () => {
    it('needs a registered address: 409 WaystoneAddressMissing', async () => {
      expect(await failure(service.requestFaucet(ACCOUNT))).toBe('409 WaystoneAddressMissing');
    });

    it('queues two requests per account and hour, then answers 429 WaystoneFaucetLimited with retryAfter', async () => {
      await register();
      await register(OTHER);
      // A request older than an hour does not count.
      await owner.query(
        `INSERT INTO "waystone_faucet_request" ("id", "wallet_account_id", "address", "created_at")
         VALUES ('00000000-0000-4000-8000-00000000f000', $1, 'x', now() - interval '2 hours')`,
        [ACCOUNT],
      );
      const first = await service.requestFaucet(ACCOUNT);
      expect(first).toEqual({ requestId: expect.stringMatching(/^[0-9a-f-]{36}$/), status: 'queued' });
      expect((await service.account(ACCOUNT, null)).faucet).toMatchObject({ remaining: 1, nextAt: null });
      await service.requestFaucet(ACCOUNT);
      let retryAfter = 0;
      const before = Date.now();
      try {
        await service.requestFaucet(ACCOUNT);
        throw new Error('Expected a refusal');
      } catch (error) {
        const body = (error as any).getResponse();
        expect([(error as any).getStatus(), body.code]).toEqual([429, 'WaystoneFaucetLimited']);
        retryAfter = body.retryAfter;
      }
      const after = Date.now();
      const [{ created }] = await owner.query(
        `SELECT min("created_at") AS "created" FROM "waystone_faucet_request" WHERE "created_at" > now() - interval '1 hour'`,
      );
      // The seconds until the oldest request is an hour old, at a moment between the two clock reads.
      const secondsLeft = (at: number) => Math.ceil((created.getTime() + 3_600_000 - at) / 1000);
      expect(retryAfter).toBeGreaterThanOrEqual(secondsLeft(after));
      expect(retryAfter).toBeLessThanOrEqual(secondsLeft(before));
      const faucet = (await service.account(ACCOUNT, null)).faucet;
      expect([faucet.remaining, faucet.nextAt]).toEqual([0, new Date(created.getTime() + 3_600_000).toISOString()]);
      expect(faucet.requests.map((request) => request.status)).toEqual(['queued', 'queued', 'queued']);
      expect(
        await owner.query(`SELECT "address" FROM "waystone_faucet_request" WHERE "id" = $1`, [first.requestId]),
      ).toEqual([{ address: OWN.address }]);
      // The other account has its own budget.
      expect(await service.requestFaucet(OTHER)).toMatchObject({ status: 'queued' });
    });

    it(`queues at most ${FAUCET_TOTAL_PER_HOUR} requests of all accounts per hour`, async () => {
      await register();
      const others = Array.from(
        { length: FAUCET_TOTAL_PER_HOUR / FAUCET_PER_ACCOUNT_PER_HOUR },
        (_, index) => `00000000-0000-4000-8000-0000000c${String(index).padStart(4, '0')}`,
      );
      for (const [index, other] of others.entries()) {
        await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [other]);
        for (const request of [0, 1]) {
          await owner.query(
            `INSERT INTO "waystone_faucet_request" ("id", "wallet_account_id", "address", "created_at")
             VALUES (gen_random_uuid(), $1, 'x', now() - make_interval(secs => $2))`,
            [other, 1800 - index * 10 - request],
          );
        }
      }
      expect(await failure(service.requestFaucet(ACCOUNT))).toBe('429 WaystoneFaucetLimited');
      const [{ oldest }] = await owner.query(`SELECT min("created_at") AS "oldest" FROM "waystone_faucet_request"`);
      expect((await service.account(ACCOUNT, null)).faucet).toMatchObject({
        remaining: 0,
        nextAt: new Date(oldest.getTime() + 3_600_000).toISOString(),
      });
    });

    it('names the later time when both budgets are used up', async () => {
      await register();
      await owner.query(
        `INSERT INTO "waystone_faucet_request" ("id", "wallet_account_id", "address", "created_at")
         SELECT gen_random_uuid(), $1, 'x', now() - make_interval(secs => 100 + n) FROM generate_series(1, 2) n`,
        [ACCOUNT],
      );
      await owner.query(
        `INSERT INTO "waystone_faucet_request" ("id", "wallet_account_id", "address", "created_at")
         SELECT gen_random_uuid(), $1, 'x', now() - make_interval(secs => 3000 + n) FROM generate_series(1, 18) n`,
        [OTHER],
      );
      const [{ own }] = await owner.query(
        `SELECT min("created_at") AS "own" FROM "waystone_faucet_request" WHERE "wallet_account_id" = $1`,
        [ACCOUNT],
      );
      expect((await service.account(ACCOUNT, null)).faucet).toMatchObject({
        remaining: 0,
        nextAt: new Date(own.getTime() + 3_600_000).toISOString(),
      });
    });
  });

  describe('GET live/account', () => {
    it('answers an account without an address and an unknown node', async () => {
      expect(await service.account(ACCOUNT, 'http://127.0.0.1:3002/')).toEqual({
        address: null,
        keyType: null,
        balanceSats: 0,
        balanceStale: false,
        balanceSyncedAt: null,
        utxos: [],
        faucet: { available: true, remaining: 2, nextAt: null, requests: [] },
        payments: [],
        incoming: [],
        welcomeGrant: null,
        node: { status: 'unavailable', height: null },
        explorerUrl: 'http://127.0.0.1:3002/',
        mode: 'isolated',
      });
    });

    it('marks the balance as stale unless a scan of the last minute got through and none was missed since', async () => {
      await register();
      await addUtxo('aa'.repeat(32), 5000);
      const balance = async () => {
        const answer = await service.account(ACCOUNT, null, 'shared');
        return [answer.balanceSats, answer.balanceStale, answer.balanceSyncedAt !== null, answer.node.status];
      };
      const setScan = (ageSeconds: number | null, error: string | null = null) =>
        owner.query(
          `INSERT INTO "sync_job_state" ("job", "last_success_at", "last_error")
           VALUES ($1, now() - make_interval(secs => $2), $3)
           ON CONFLICT ("job") DO UPDATE SET "last_success_at" = EXCLUDED."last_success_at", "last_error" = $3`,
          [WAYSTONE_UTXO_STATE, ageSeconds, error],
        );
      await setNode('ok', 120);
      expect(await balance()).toEqual([5000, true, false, 'ok']);
      // A scan of all addresses got through, but none has read this one: it says nothing about its coins.
      await setScan(0);
      expect(await balance()).toEqual([5000, true, false, 'ok']);
      expect(await scanned()).toBe(1);
      expect(await balance()).toEqual([5000, false, true, 'ok']);
      // The proof is written once.
      expect(await scanned()).toBe(0);
      // The age at which the state of the node is old as well.
      await setScan(NODE_STATE_MAX_AGE_SECONDS + 1);
      expect(await balance()).toEqual([5000, true, true, 'ok']);
      // A scan in the future of the database clock (the clock was set back) is no current one.
      await setScan(-30);
      expect(await balance()).toEqual([5000, true, true, 'ok']);
      // A missed scan counts at once, however young the last one is.
      await setScan(5, 'Scan already in progress');
      expect(await balance()).toEqual([5000, true, true, 'ok']);
      await setScan(null, 'Scan already in progress');
      expect(await balance()).toEqual([5000, true, false, 'ok']);
      await setScan(0);
      await setNode('unavailable', 120);
      expect(await balance()).toEqual([5000, true, true, 'unavailable']);
    });

    it('takes the proof of a scan for the registration it read: another address of the account has none', async () => {
      await register();
      await setNode('ok', 120);
      await owner.query(
        `INSERT INTO "sync_job_state" ("job", "last_success_at") VALUES ($1, now())
         ON CONFLICT ("job") DO UPDATE SET "last_success_at" = now(), "last_error" = NULL`,
        [WAYSTONE_UTXO_STATE],
      );
      const state = async () => {
        const answer = await service.account(ACCOUNT, null);
        return [answer.address, answer.balanceStale, answer.balanceSyncedAt !== null];
      };
      const registration = async (): Promise<string> => {
        const [row] = await owner.query(
          `SELECT "registration" FROM "waystone_live_address" WHERE "wallet_account_id" = $1`,
          [ACCOUNT],
        );
        return row.registration;
      };
      await scanned();
      expect(await state()).toEqual([OWN.address, false, true]);
      // The same address again is the same registration and keeps its proof.
      const first = await registration();
      await register();
      expect(await registration()).toBe(first);
      expect(await state()).toEqual([OWN.address, false, true]);
      // Another address replaces it: no scan has read that one.
      await service.registerAddress(ACCOUNT, {
        keyType: 'secp256k1+secp521r1',
        publicKey: `${K1_KEY}${P521_KEY}`,
        address: HYBRID.address,
      });
      const second = await registration();
      expect(second).not.toBe(first);
      expect(await state()).toEqual([HYBRID.address, true, false]);
      // Back to the first address: a new registration, which the proof of the earlier one does not cover.
      await register();
      expect([first, second]).not.toContain(await registration());
      expect(await state()).toEqual([OWN.address, true, false]);
      // The sync service removes the proofs of the registrations that are gone and records the one there is.
      expect(await owner.query(`SELECT "waystone_scan_forget"() AS "gone"`)).toEqual([{ gone: 1 }]);
      expect(await scanned()).toBe(1);
      expect(await state()).toEqual([OWN.address, false, true]);
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_address_scan"`)).toEqual([{ n: 1 }]);
      // Nobody sets a registration by hand: the row keeps the one it has.
      await owner.query(`UPDATE "waystone_live_address" SET "registration" = gen_random_uuid()`);
      expect(await state()).toEqual([OWN.address, false, true]);
    });

    it('answers no faucet in the shared mode, with the payments and the shared explorer', async () => {
      await register();
      await owner.query(
        `INSERT INTO "waystone_faucet_request" ("id", "wallet_account_id", "address", "status", "reason", "created_at")
         VALUES ('00000000-0000-4000-8000-00000000f001', $1, 'x', 'failed', 'the shared network has no faucet', now())`,
        [ACCOUNT],
      );
      const answer = await service.account(ACCOUNT, 'https://waystone.info/', 'shared');
      expect(answer).toMatchObject({
        address: OWN.address,
        mode: 'shared',
        explorerUrl: 'https://waystone.info/',
        faucet: { available: false, remaining: 0, nextAt: null },
      });
      expect(answer.faucet.requests.map((request) => request.reason)).toEqual(['the shared network has no faucet']);
    });

    it('answers the UTXOs with their confirmations, the faucet requests and the payments, newest first', async () => {
      await register();
      await setNode('ok', 150);
      await addUtxo('aa'.repeat(32), 5000, 101, true);
      await addUtxo('bb'.repeat(32), 7000, 150);
      await addUtxo('cc'.repeat(32), 9999, 150, false, `5220${'00'.repeat(32)}`);
      await owner.query(
        `INSERT INTO "waystone_faucet_request" ("id", "wallet_account_id", "address", "status", "txid", "block_hash",
           "height", "created_at")
         VALUES ('00000000-0000-4000-8000-00000000f001', $1, 'x', 'paid', 't', 'h', 101, '2026-01-18T10:00:00Z'),
                ('00000000-0000-4000-8000-00000000f002', $1, 'x', 'failed', NULL, NULL, NULL, '2026-01-18T11:00:00Z')`,
        [ACCOUNT],
      );
      await owner.query(`UPDATE "waystone_faucet_request" SET "reason" = 'no' WHERE "status" = 'failed'`);
      const prepared = '00000000-0000-4000-8000-00000000e001';
      await owner.query(
        `INSERT INTO "waystone_prepare" ("id", "wallet_account_id", "unsigned_tx", "leaf_script", "control_block",
           "amount_sats", "fee_sats", "change_sats", "expires_at") VALUES ($1, $2, '00', 'l', 'c', 1, 1, 0, now())`,
        [prepared, ACCOUNT],
      );
      await owner.query(
        `INSERT INTO "waystone_payment" ("id", "prepare_id", "wallet_account_id", "txid", "signed_tx", "status",
           "block_hash", "height", "created_at") VALUES ($1, $1, $2, 'tx1', '02', 'confirmed', 'h2', 151, '2026-01-18T12:00:00Z')`,
        [prepared, ACCOUNT],
      );
      expect(await service.account(ACCOUNT, null)).toEqual({
        address: OWN.address,
        keyType: 'secp521r1',
        balanceSats: 12_000,
        // No scan is recorded yet.
        balanceStale: true,
        balanceSyncedAt: null,
        utxos: [
          { txid: 'bb'.repeat(32), vout: 0, amountSats: 7000, height: 150, confirmations: 1 },
          { txid: 'aa'.repeat(32), vout: 0, amountSats: 5000, height: 101, confirmations: 50 },
        ],
        faucet: {
          available: true,
          remaining: 2,
          nextAt: null,
          requests: [
            {
              id: '00000000-0000-4000-8000-00000000f002',
              status: 'failed',
              txid: null,
              blockHash: null,
              height: null,
              reason: 'no',
              createdAt: '2026-01-18T11:00:00.000Z',
            },
            {
              id: '00000000-0000-4000-8000-00000000f001',
              status: 'paid',
              txid: 't',
              blockHash: 'h',
              height: 101,
              reason: null,
              createdAt: '2026-01-18T10:00:00.000Z',
            },
          ],
        },
        payments: [
          {
            id: prepared,
            txid: 'tx1',
            status: 'confirmed',
            amountSats: 1,
            feeSats: 1,
            blockHash: 'h2',
            height: 151,
            confirmations: 0,
            reason: null,
            createdAt: '2026-01-18T12:00:00.000Z',
          },
        ],
        incoming: [],
        welcomeGrant: null,
        node: { status: 'ok', height: 150 },
        explorerUrl: null,
        mode: 'isolated',
      });
      // Without a known height of the node, no UTXO has a confirmation count.
      await owner.query(`DELETE FROM "waystone_node_state"`);
      expect((await service.account(ACCOUNT, null)).utxos.map((utxo) => utxo.confirmations)).toEqual([0, 0]);
    });
  });

  describe('POST live/prepare and live/submit', () => {
    it.each([
      ['a bc1z address', { destination: 'bc1zexample', amountSats: 1000 }, '400 WaystoneDestinationInvalid'],
      ['a P2TR address', { destination: 'bcrt1pexample', amountSats: 1000 }, '400 WaystoneDestinationInvalid'],
      ['an amount below 1000 sats', { destination: DESTINATION, amountSats: 999 }, '400 WaystoneAmountInvalid'],
      ['a fractional amount', { destination: DESTINATION, amountSats: 1000.5 }, '400 WaystoneAmountInvalid'],
      [
        'an amount over 21 million BTC',
        { destination: DESTINATION, amountSats: 2_100_000_000_000_001 },
        '400 WaystoneAmountInvalid',
      ],
    ])('refuses %s', async (_case, request, answer) => {
      await register();
      expect(await failure(service.prepare(ACCOUNT, request))).toBe(answer);
    });

    it('needs a registered address and enough confirmed, mature coins', async () => {
      expect(await failure(service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 1000 }))).toBe(
        '409 WaystoneAddressMissing',
      );
      await register();
      expect(await failure(service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 1000 }))).toBe(
        '422 WaystoneInsufficientFunds',
      );
      // A coinbase output needs 100 confirmations; without a known height none has any.
      await addUtxo('aa'.repeat(32), 50_000, 250, true);
      expect(await failure(service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 1000 }))).toBe(
        '422 WaystoneInsufficientFunds',
      );
      await setNode('ok', 348);
      expect(await failure(service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 1000 }))).toBe(
        '422 WaystoneInsufficientFunds',
      );
      await setNode('ok', 349);
      expect(await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 1000 })).toMatchObject({
        changeSats: 48_000,
      });
    });

    it('spends the largest UTXOs first with the change back to the own address, and locks them', async () => {
      await register();
      await setNode('ok', 500);
      await addUtxo('11'.repeat(32), 2000);
      await addUtxo('22'.repeat(32), 5000);
      await addUtxo('33'.repeat(32), 3000);
      const databaseTime = async (): Promise<number> =>
        (await owner.query(`SELECT clock_timestamp() AS "now"`))[0].now.getTime();
      const before = await databaseTime();
      const answer = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 6000 });
      const after = await databaseTime();
      expect(answer).toMatchObject({
        prevouts: [
          { amountSats: 5000, scriptPubKey: SCRIPT },
          { amountSats: 3000, scriptPubKey: SCRIPT },
        ],
        inputs: [
          { index: 0, leafScript: toHex(OWN.leafScript), controlBlock: toHex(OWN.controlBlock) },
          { index: 1, leafScript: toHex(OWN.leafScript), controlBlock: toHex(OWN.controlBlock) },
        ],
        hashType: 1,
        keyVersion: 0xa1,
        feeSats: LIVE_FEE_SATS,
        changeSats: 1000,
      });
      // Ten minutes from a moment between the two reads of the database's clock.
      const expiresAt = new Date(answer.expiresAt).getTime();
      expect(expiresAt).toBeGreaterThanOrEqual(before + 600_000);
      expect(expiresAt).toBeLessThanOrEqual(after + 600_000);
      const tx = parseTransaction(fromHex(answer.unsignedTx));
      expect(
        tx.inputs.map((input) => [toHex(Uint8Array.from(input.txid).reverse()), input.vout, input.sequence]),
      ).toEqual([
        ['22'.repeat(32), 0, 0xfffffffd],
        ['33'.repeat(32), 0, 0xfffffffd],
      ]);
      expect(tx.outputs.map((output) => [output.amount, toHex(output.script)])).toEqual([
        [6000n, toHex(HYBRID.scriptPubKey)],
        [1000n, SCRIPT],
      ]);
      expect([tx.version, tx.lockTime]).toEqual([2, 0]);

      // The locked UTXOs are not offered again: 2000 sats are not enough, 5000 + 3000 would be.
      expect(await failure(service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 2000 }))).toBe(
        '409 WaystoneUtxoLocked',
      );
      // Not even all coins would do: no lock to blame.
      expect(await failure(service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 20_000 }))).toBe(
        '422 WaystoneInsufficientFunds',
      );
      // An exact amount has no change output.
      const exact = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 1000 });
      expect(exact.changeSats).toBe(0);
      expect(parseTransaction(fromHex(exact.unsignedTx)).outputs).toHaveLength(1);
      // After the expiry the UTXOs are free again.
      await owner.query(`UPDATE "waystone_prepare" SET "expires_at" = now() - interval '1 second'`);
      expect(await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 2000 })).toMatchObject({
        changeSats: 2000,
      });
    });

    it('spends at most eight UTXOs', async () => {
      await register();
      for (let n = 1; n <= 9; n++) {
        await addUtxo(String(n).repeat(64), 1000);
      }
      expect(await failure(service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 7500 }))).toBe(
        '422 WaystoneInsufficientFunds',
      );
      expect((await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 7000 })).prevouts).toHaveLength(8);
    });

    it('queues the signed payment once, checks its transaction and witnesses, and keeps its UTXOs locked', async () => {
      await register();
      await addUtxo('22'.repeat(32), 5000);
      await addUtxo('33'.repeat(32), 3000);
      const prepared = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 6000 });
      const leaf = toHex(OWN.leafScript);
      const control = toHex(OWN.controlBlock);
      const good = signed(prepared.unsignedTx, () => [SIG, leaf, control]);
      const submit = (signedTx: string, prepareId = prepared.prepareId, account = ACCOUNT) =>
        service.submit(account, { prepareId, signedTx });

      expect(await failure(submit(good, 'not-a-uuid'))).toBe('404 WaystonePrepareNotFound');
      expect(await failure(submit(good, '00000000-0000-4000-8000-00000000eeee'))).toBe('404 WaystonePrepareNotFound');
      expect(await failure(submit(good, prepared.prepareId, OTHER))).toBe('404 WaystonePrepareNotFound');
      expect(await failure(submit('zz'))).toBe('400 WaystoneRequestInvalid');
      expect(await failure(submit('00'.repeat(100_001)))).toBe('400 WaystoneRequestInvalid');
      expect(await failure(submit(good.slice(0, -2)))).toBe('400 WaystoneRequestInvalid');
      expect(await failure(submit(prepared.unsignedTx))).toBe('400 WaystoneTransactionMismatch');
      const tx = parseTransaction(fromHex(prepared.unsignedTx));
      const other = toHex(serializeTransaction({ ...tx, lockTime: 1 }));
      expect(await failure(submit(signed(other, () => [SIG, leaf, control])))).toBe('400 WaystoneTransactionMismatch');
      for (const witness of [
        [SIG, leaf],
        [SIG, leaf, control, '00'],
        ['', leaf, control],
        ['ab'.repeat(MAX_LIVE_SIGNATURE_BYTES + 1), leaf, control],
        [SIG, toHex(HYBRID.leafScript), control],
        [SIG, leaf, toHex(HYBRID.controlBlock)],
      ]) {
        expect(
          await failure(submit(signed(prepared.unsignedTx, (index) => (index === 1 ? witness : [SIG, leaf, control])))),
        ).toBe('400 WaystoneWitnessInvalid');
      }
      expect(await owner.query(`SELECT * FROM "waystone_payment"`)).toEqual([]);

      const answer = await submit(good.toUpperCase());
      expect(answer).toEqual({ paymentId: expect.any(String), txid: txidOf(tx), status: 'queued' });
      expect(
        await owner.query(`SELECT "id", "prepare_id", "txid", "signed_tx", "status" FROM "waystone_payment"`),
      ).toEqual([
        { id: answer.paymentId, prepare_id: prepared.prepareId, txid: answer.txid, signed_tx: good, status: 'queued' },
      ]);
      // A replay, also after the expiry, is refused.
      expect(await failure(submit(good))).toBe('409 WaystonePrepareUsed');
      await owner.query(`UPDATE "waystone_prepare" SET "expires_at" = now() - interval '1 second'`);
      expect(await failure(submit(good))).toBe('409 WaystonePrepareUsed');
      // The queued payment holds its UTXOs past the expiry of its prepare; a rejected one frees them.
      expect(await failure(service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 1000 }))).toBe(
        '409 WaystoneUtxoLocked',
      );
      await owner.query(`UPDATE "waystone_payment" SET "status" = 'rejected', "reason" = 'bad signature'`);
      expect((await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 1000 })).prevouts).toHaveLength(1);
    });

    it('queues one of two concurrent submits of a prepare and refuses the other as a replay', async () => {
      await register();
      await addUtxo('22'.repeat(32), 5000);
      const prepared = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 1000 });
      const good = signed(prepared.unsignedTx, () => [SIG, toHex(OWN.leafScript), toHex(OWN.controlBlock)]);
      const results = await Promise.allSettled([
        service.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx: good }),
        service.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx: good }),
      ]);
      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      const refused = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
      expect(await failure(Promise.reject(refused.reason))).toBe('409 WaystonePrepareUsed');
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_payment"`)).toEqual([{ n: 1 }]);
    });

    /** Runs `work` while another transaction holds the account's lock, released after `holdMs`. */
    async function whileLocked<T>(holdMs: number, before: () => Promise<void>, work: () => Promise<T>): Promise<T> {
      const holder = owner.createQueryRunner();
      await holder.startTransaction();
      try {
        await holder.query(`SELECT 1 FROM "waystone_live_address" WHERE "wallet_account_id" = $1 FOR UPDATE`, [
          ACCOUNT,
        ]);
        await before();
        const running = work();
        await new Promise((resolve) => setTimeout(resolve, holdMs));
        await holder.rollbackTransaction();
        return await running;
      } finally {
        await holder.release();
      }
    }

    const outcome = (promise: Promise<unknown>) =>
      promise.then(
        () => 'ok',
        (error) => `${error.getStatus()} ${error.getResponse().code}`,
      );

    it('decides a submit that waits past the expiry and a prepare of its UTXO in one order: the submit expires', async () => {
      await register();
      await addUtxo('22'.repeat(32), 5000);
      const prepared = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 1000 });
      const good = signed(prepared.unsignedTx, () => [SIG, toHex(OWN.leafScript), toHex(OWN.controlBlock)]);
      const [submitted, again] = await whileLocked(
        1500,
        async () => {
          await owner.query(`UPDATE "waystone_prepare" SET "expires_at" = clock_timestamp() + interval '1 second'`);
        },
        () =>
          Promise.all([
            outcome(service.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx: good })),
            outcome(service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 1000 })),
          ]),
      );
      expect([submitted, again]).toEqual(['410 WaystonePrepareExpired', 'ok']);
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_payment"`)).toEqual([{ n: 0 }]);
    });

    it('decides a submit before the expiry and a prepare of its UTXO in one order: the prepare finds it held', async () => {
      await register();
      await addUtxo('22'.repeat(32), 5000);
      const prepared = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 1000 });
      const good = signed(prepared.unsignedTx, () => [SIG, toHex(OWN.leafScript), toHex(OWN.controlBlock)]);
      const [submitted, again] = await whileLocked(
        200,
        async () => undefined,
        () =>
          Promise.all([
            outcome(service.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx: good })),
            outcome(service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 1000 })),
          ]),
      );
      expect([submitted, again]).toEqual(['ok', '409 WaystoneUtxoLocked']);
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_payment"`)).toEqual([{ n: 1 }]);
    });

    it('never gives the same UTXO to two concurrent prepares of an account', async () => {
      await register();
      await addUtxo('22'.repeat(32), 5000);
      await addUtxo('33'.repeat(32), 5000);
      const answers = await Promise.all([
        service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 3000 }),
        service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 3000 }),
      ]);
      const inputs = answers.map((answer) => toHex(parseTransaction(fromHex(answer.unsignedTx)).inputs[0].txid));
      expect(new Set(inputs).size).toBe(2);
    });

    it('refuses an expired prepare that was never submitted with 410 WaystonePrepareExpired', async () => {
      await register();
      await addUtxo('22'.repeat(32), 5000);
      const prepared = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 1000 });
      await owner.query(`UPDATE "waystone_prepare" SET "expires_at" = now() - interval '1 second'`);
      const good = signed(prepared.unsignedTx, () => [SIG, toHex(OWN.leafScript), toHex(OWN.controlBlock)]);
      expect(await failure(service.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx: good }))).toBe(
        '410 WaystonePrepareExpired',
      );
    });
  });

  describe('the stable address and the welcome grant (README, "Welcome grant")', () => {
    // The stable address and the grant of the older key types, as before the triple key: `tripleOnly` off (the triple
    // key and the hard cut are tested in live-triple.db-spec.ts).
    const SHARED = { stable: true, grant: true, tripleOnly: false };
    // `null`: a request without the field (a default parameter would turn an explicit `undefined` into `true`).
    const stableRegister = (account = ACCOUNT, gate = SHARED, stableAddress: boolean | null = true) =>
      service.registerAddress(
        account,
        {
          keyType: 'secp521r1',
          publicKey: P521_KEY,
          address: OWN.address,
          ...(stableAddress === null ? {} : { stableAddress }),
        },
        gate,
      );
    const grants = () =>
      owner.query(
        `SELECT "wallet_account_id", "address", "script_pubkey", "amount_sats", "status" FROM "waystone_grant"
          ORDER BY "wallet_account_id"`,
      );

    it('creates the grant of a new account once, on its first stable registration, with exactly 10000 sats', async () => {
      await setNode('ok', 50);
      const answer = await stableRegister();
      expect(answer).toEqual({
        address: OWN.address,
        scriptPubKey: SCRIPT,
        keyType: 'secp521r1',
        welcomeGrant: {
          status: 'pending',
          amountSats: WELCOME_GRANT_SATS,
          address: OWN.address,
          txid: null,
          height: null,
          confirmations: 0,
          reason: null,
          retired: false,
        },
      });
      // Opened again, unlocked again: the same grant, never a second one.
      await stableRegister();
      await stableRegister();
      expect(await grants()).toEqual([
        {
          wallet_account_id: ACCOUNT,
          address: OWN.address,
          script_pubkey: SCRIPT,
          amount_sats: '10000',
          status: 'pending',
        },
      ]);
      expect(await owner.query(`SELECT "stable" FROM "waystone_live_address"`)).toEqual([{ stable: true }]);
    });

    it('makes no grant without the opt-in, without the grant switch, or outside the shared mode', async () => {
      // No opt-in, or a false one: a disposable address.
      await stableRegister(ACCOUNT, SHARED, null);
      await stableRegister(ACCOUNT, SHARED, false);
      // The shared mode without the grant: stable, but no grant (and no welcomeGrant in the answer).
      expect((await stableRegister(OTHER, { stable: true, grant: false, tripleOnly: false })).welcomeGrant).toBeNull();
      expect(await owner.query(`SELECT "stable" FROM "waystone_live_address" ORDER BY "wallet_account_id"`)).toEqual([
        { stable: false },
        { stable: true },
      ]);
      // Outside the shared mode the opt-in is ignored: the address stays disposable. (A key of its own: OWN is now stable
      // for OTHER, and no account may register an address another holds as stable as disposable.)
      const third = '00000000-0000-4000-8000-00000000b003';
      await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [third]);
      const thirdAnswer = await service.registerAddress(
        third,
        {
          keyType: 'secp256k1+secp521r1',
          publicKey: `${K1_KEY}${P521_KEY}`,
          address: HYBRID.address,
          stableAddress: true,
        },
        LIVE_GATE_OFF,
      );
      expect(thirdAnswer.welcomeGrant).toBeNull();
      expect(
        await owner.query(`SELECT "stable" FROM "waystone_live_address" WHERE "wallet_account_id" = $1`, [third]),
      ).toEqual([{ stable: false }]);
      expect(await grants()).toEqual([]);
    });

    it('creates the grant of an account older than the grant and stable before it was on, once', async () => {
      const old = '00000000-0000-4000-8000-00000000b004';
      await owner.query(
        `INSERT INTO "wallet_account" ("id", "created_at")
         SELECT $1, "accounts_since" - interval '1 year' FROM "waystone_grant_state"`,
        [old],
      );
      // While the grant is off: stable, no grant.
      expect((await stableRegister(old, { stable: true, grant: false, tripleOnly: false })).welcomeGrant).toBeNull();
      expect(await grants()).toEqual([]);
      // The next opening of the wallet with the grant on creates it; later ones make no second.
      expect((await stableRegister(old)).welcomeGrant).toMatchObject({ status: 'pending', address: OWN.address });
      await Promise.all(Array.from({ length: 4 }, () => stableRegister(old)));
      expect(await grants()).toMatchObject([{ wallet_account_id: old, amount_sats: '10000', status: 'pending' }]);
    });

    it('makes one grant per stable address: a second account of the same seed is the same wallet', async () => {
      const [first, second] = await Promise.all([stableRegister(ACCOUNT), stableRegister(OTHER)]);
      expect(await grants()).toHaveLength(1);
      // The account that got the grant answers it; the other one answers none, its registration still succeeds.
      expect([first.welcomeGrant, second.welcomeGrant].filter((grant) => grant !== null)).toHaveLength(1);
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_live_address" WHERE "stable"`)).toEqual([
        { n: 2 },
      ]);
    });

    it('makes exactly one grant of many concurrent stable registrations of an account', async () => {
      const answers = await Promise.all(Array.from({ length: 8 }, () => stableRegister()));
      expect(answers.every((answer) => answer.welcomeGrant?.status === 'pending')).toBe(true);
      expect(await grants()).toHaveLength(1);
    });

    it('locks a stable address: no legacy registration and no other key replaces it, in any mode', async () => {
      await stableRegister();
      for (const gate of [SHARED, LIVE_GATE_OFF]) {
        expect(await failure(stableRegister(ACCOUNT, gate, null))).toBe('409 WaystoneStableAddressLocked');
        expect(await failure(stableRegister(ACCOUNT, gate, false))).toBe('409 WaystoneStableAddressLocked');
        expect(
          await failure(
            service.registerAddress(
              ACCOUNT,
              {
                keyType: 'secp256k1+secp521r1',
                publicKey: `${K1_KEY}${P521_KEY}`,
                address: HYBRID.address,
                stableAddress: true,
              },
              gate,
            ),
          ),
        ).toBe('409 WaystoneStableAddressLocked');
      }
      // The same stable address again, also outside the shared mode, stays stable.
      await stableRegister(ACCOUNT, LIVE_GATE_OFF);
      expect(await owner.query(`SELECT "address", "stable" FROM "waystone_live_address"`)).toEqual([
        { address: OWN.address, stable: true },
      ]);
    });

    it('keeps a grant whose account is deleted, without the account', async () => {
      await stableRegister();
      await owner.query(`DELETE FROM "wallet_account" WHERE "id" = $1`, [ACCOUNT]);
      expect(await grants()).toEqual([
        {
          wallet_account_id: null,
          address: OWN.address,
          script_pubkey: SCRIPT,
          amount_sats: '10000',
          status: 'pending',
        },
      ]);
    });

    it('answers the grant, the incoming outputs and the amounts, fees and confirmations of the payments', async () => {
      await stableRegister();
      await setNode('ok', 210);
      await owner.query(
        `UPDATE "waystone_grant" SET "status" = 'confirmed', "txid" = 'g1', "signed_tx" = '02', "block_hash" = 'h',
           "height" = 201`,
      );
      const prepared = '00000000-0000-4000-8000-00000000e001';
      await owner.query(
        `INSERT INTO "waystone_prepare" ("id", "wallet_account_id", "unsigned_tx", "leaf_script", "control_block",
           "amount_sats", "fee_sats", "change_sats", "expires_at") VALUES ($1, $2, '00', 'l', 'c', 4000, 1000, 5000, now())`,
        [prepared, ACCOUNT],
      );
      await owner.query(
        `INSERT INTO "waystone_payment" ("id", "prepare_id", "wallet_account_id", "txid", "signed_tx", "status",
           "block_hash", "height") VALUES ($1, $1, $2, 'p1', '02', 'confirmed', 'h2', 205)`,
        [prepared, ACCOUNT],
      );
      await owner.query(
        `INSERT INTO "waystone_incoming" ("txid", "vout", "script_pubkey", "amount_sats", "block_hash", "height") VALUES
           ('g1', 0, $1, 10000, 'h', 201), ('p1', 1, $1, 5000, 'h2', 205), ('r1', 3, $1, 7000, 'h3', 207),
           ('x1', 0, '5220', 1, 'h3', 207)`,
        [SCRIPT],
      );
      const answer = await service.account(ACCOUNT, 'https://waystone.info/', 'shared', SHARED);
      expect(answer.welcomeGrant).toEqual({
        status: 'confirmed',
        amountSats: 10_000,
        address: OWN.address,
        txid: 'g1',
        height: 201,
        confirmations: 10,
        reason: null,
        retired: false,
      });
      expect(answer.incoming).toEqual([
        { txid: 'r1', vout: 3, amountSats: 7000, height: 207, confirmations: 4, kind: 'received' },
        { txid: 'p1', vout: 1, amountSats: 5000, height: 205, confirmations: 6, kind: 'change' },
        { txid: 'g1', vout: 0, amountSats: 10_000, height: 201, confirmations: 10, kind: 'welcomeGrant' },
      ]);
      expect(answer.payments).toEqual([
        expect.objectContaining({ txid: 'p1', amountSats: 4000, feeSats: 1000, height: 205, confirmations: 6 }),
      ]);
      // A payment that is not confirmed (here one taken out of its block again) has no confirmations.
      await owner.query(`UPDATE "waystone_payment" SET "status" = 'queued'`);
      expect((await service.account(ACCOUNT, null, 'shared', SHARED)).payments).toEqual([
        expect.objectContaining({ txid: 'p1', status: 'queued', confirmations: 0 }),
      ]);
      // Without the grant switch the account answers no grant.
      expect(
        (await service.account(ACCOUNT, null, 'shared', { stable: true, grant: false, tripleOnly: false }))
          .welcomeGrant,
      ).toBeNull();
    });

    describe('the transaction confirmation of a stable payment (service level)', () => {
      const prepareStable = async (svc: WaystoneLiveService) => {
        await stableRegister();
        await setNode('ok', 200);
        await addUtxo('aa'.repeat(32), 50_000, 100);
        const prepared = await svc.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 10_000 });
        return {
          prepared,
          signedTx: signed(prepared.unsignedTx, () => [
            SIG,
            prepared.inputs[0].leafScript,
            prepared.inputs[0].controlBlock,
          ]),
        };
      };

      it('needs the confirmation for every spend of a stable address, also by another account of the same key', async () => {
        // Account A holds the address as stable; account B (the same key) can no longer register it as disposable.
        await stableRegister(ACCOUNT);
        expect(await failure(stableRegister(OTHER, SHARED, null))).toBe('409 WaystoneStableAddressLocked');
        expect(await failure(stableRegister(OTHER, SHARED, false))).toBe('409 WaystoneStableAddressLocked');
        expect(await failure(stableRegister(OTHER, LIVE_GATE_OFF))).toBe('409 WaystoneStableAddressLocked');
        // As stable it may (the same wallet), and its prepares need the confirmation like A's.
        await stableRegister(OTHER);
        await setNode('ok', 200);
        await addUtxo('aa'.repeat(32), 50_000, 100);
        const prepared = await service.prepare(OTHER, { destination: DESTINATION, amountSats: 10_000 });
        const signedTx = signed(prepared.unsignedTx, () => [
          SIG,
          prepared.inputs[0].leafScript,
          prepared.inputs[0].controlBlock,
        ]);
        expect(await failure(service.submit(OTHER, { prepareId: prepared.prepareId, signedTx }, 'key'))).toBe(
          '403 TransactionConfirmationRequired',
        );
      });

      it('needs the confirmation for a prepare made while the address was still disposable', async () => {
        // Account B registered the key as disposable first and prepared a payment; then A makes the address stable.
        await stableRegister(OTHER, SHARED, null);
        await setNode('ok', 200);
        await addUtxo('aa'.repeat(32), 50_000, 100);
        const prepared = await service.prepare(OTHER, { destination: DESTINATION, amountSats: 10_000 });
        expect(await owner.query(`SELECT "stable" FROM "waystone_prepare"`)).toEqual([{ stable: false }]);
        await stableRegister(ACCOUNT);
        const signedTx = signed(prepared.unsignedTx, () => [
          SIG,
          prepared.inputs[0].leafScript,
          prepared.inputs[0].controlBlock,
        ]);
        expect(await failure(service.submit(OTHER, { prepareId: prepared.prepareId, signedTx }, 'key'))).toBe(
          '403 TransactionConfirmationRequired',
        );
        // The begin of the confirmation of the shared mode, which runs only the triple key, takes no prepare of an
        // older key type (README.md, "Triple key"): no target; the triple key's targets are in live-triple.db-spec.ts.
        const config = {
          get: (key: string) => ({ WAYSTONE_REGTEST_MODE: 'shared', ENVIRONMENT: 'loc' })[key],
        } as never;
        const targets = new WaystoneConfirmationTargets(api, config, featuresWith({}));
        expect(await targets.find(OTHER, 'BitcoinRegtest', prepared.prepareId)).toBeNull();
        // B's later disposable registration is refused; the address stays stable.
        expect(await failure(stableRegister(OTHER, SHARED, null))).toBe('409 WaystoneStableAddressLocked');
      });

      it('refuses a payment whose address becomes stable between the check of submit and its queueing', async () => {
        await stableRegister(OTHER, SHARED, null);
        await setNode('ok', 200);
        await addUtxo('aa'.repeat(32), 50_000, 100);
        const prepared = await service.prepare(OTHER, { destination: DESTINATION, amountSats: 10_000 });
        const signedTx = signed(prepared.unsignedTx, () => [
          SIG,
          prepared.inputs[0].leafScript,
          prepared.inputs[0].controlBlock,
        ]);
        // The check of submit finds no stable address; right after it, account A makes the address stable.
        const internal = service as unknown as { stableConfirmation: (...args: unknown[]) => Promise<unknown> };
        const original = internal.stableConfirmation.bind(service);
        const spy = jest.spyOn(internal, 'stableConfirmation').mockImplementationOnce(async (...args: unknown[]) => {
          const result = await original(...args);
          await stableRegister(ACCOUNT);
          return result;
        });
        try {
          expect(await failure(service.submit(OTHER, { prepareId: prepared.prepareId, signedTx }, 'key'))).toBe(
            '403 TransactionConfirmationRequired',
          );
        } finally {
          spy.mockRestore();
        }
        expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_payment"`)).toEqual([{ n: 0 }]);
      });

      it('queues a payment whose address becomes stable in that window while the confirmation is off', async () => {
        const off = new WaystoneLiveService(api, {
          required: false,
          check: async () => null,
        } as unknown as TransactionConfirmations);
        await stableRegister(OTHER, SHARED, null);
        await setNode('ok', 200);
        await addUtxo('aa'.repeat(32), 50_000, 100);
        const prepared = await off.prepare(OTHER, { destination: DESTINATION, amountSats: 10_000 });
        const signedTx = signed(prepared.unsignedTx, () => [
          SIG,
          prepared.inputs[0].leafScript,
          prepared.inputs[0].controlBlock,
        ]);
        const internal = off as unknown as { stableConfirmation: (...args: unknown[]) => Promise<unknown> };
        const original = internal.stableConfirmation.bind(off);
        const spy = jest.spyOn(internal, 'stableConfirmation').mockImplementationOnce(async (...args: unknown[]) => {
          const result = await original(...args);
          await stableRegister(ACCOUNT);
          return result;
        });
        try {
          expect(await off.submit(OTHER, { prepareId: prepared.prepareId, signedTx }, 'key')).toMatchObject({
            status: 'queued',
          });
        } finally {
          spy.mockRestore();
        }
      });

      it('refuses a stable payment without the confirmation service (fail closed)', async () => {
        const { prepared, signedTx } = await prepareStable(service);
        expect(await failure(service.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx }, 'key'))).toBe(
          '403 TransactionConfirmationRequired',
        );
      });

      it('checks exactly the target of the payment and queues it while the feature is off (check answers null)', async () => {
        const check = jest.fn(async () => null);
        const withCheck = new WaystoneLiveService(api, { check } as unknown as TransactionConfirmations);
        const { prepared, signedTx } = await prepareStable(withCheck);
        const answer = await withCheck.submit(
          ACCOUNT,
          { prepareId: prepared.prepareId, signedTx, confirmation: { any: 1 } },
          'session-key',
        );
        expect(answer).toMatchObject({ status: 'queued', txid: waystoneTxid(prepared.unsignedTx) });
        expect(check).toHaveBeenCalledWith(
          ACCOUNT,
          'session-key',
          { blockchain: 'BitcoinRegtest', prepareId: prepared.prepareId, txid: waystoneTxid(prepared.unsignedTx) },
          { any: 1 },
        );
        // A repeat is answered before the check.
        expect(
          await failure(withCheck.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx }, 'session-key')),
        ).toBe('409 WaystonePrepareUsed');
        expect(check).toHaveBeenCalledTimes(1);
      });

      it('answers a refused check as a repeat when an earlier attempt queued the payment meanwhile', async () => {
        const passing = new WaystoneLiveService(api, {
          check: async () => null,
        } as unknown as TransactionConfirmations);
        const { prepared, signedTx } = await prepareStable(passing);
        const racing = new WaystoneLiveService(api, {
          check: async () => {
            await passing.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx }, 'k');
            throw walletError(400, 'TransactionConfirmationInvalid');
          },
        } as unknown as TransactionConfirmations);
        expect(await failure(racing.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx }, 'k'))).toBe(
          '409 WaystonePrepareUsed',
        );
        // Without such a payment the refusal stands, and other errors pass unchanged.
        await owner.query(`TRUNCATE "waystone_payment"`);
        for (const [error, answer] of [
          [walletError(403, 'TransactionConfirmationRequired'), '403 TransactionConfirmationRequired'],
          [walletError(429, 'EmailLoginRateLimited'), '429 EmailLoginRateLimited'],
        ] as const) {
          const refusing = new WaystoneLiveService(api, {
            check: async () => {
              throw error;
            },
          } as unknown as TransactionConfirmations);
          expect(await failure(refusing.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx }, 'k'))).toBe(
            answer,
          );
        }
        await expect(
          new WaystoneLiveService(api, {
            check: async () => {
              throw new Error('broken');
            },
          } as unknown as TransactionConfirmations).submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx }, 'k'),
        ).rejects.toThrow('broken');
        expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_payment"`)).toEqual([{ n: 0 }]);
      });
    });
  });

  describe('the grants of the welcome grant migration', () => {
    it('keeps the grants of the welcome grant to their sides, and the amount to exactly 10000 sats', async () => {
      const denied = 'permission denied';
      const insertGrant = (amount = '') =>
        `INSERT INTO "waystone_grant" ("id", "wallet_account_id", "address", "script_pubkey"${amount ? ', "amount_sats"' : ''})
         VALUES (gen_random_uuid(), '${ACCOUNT}', 'a', 's'${amount ? `, ${amount}` : ''})`;
      const runAs = async (role: string, sql: string) => {
        const runner = owner.createQueryRunner();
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
      };
      expect(await runAs(API_ROLE, insertGrant())).toBe('ok');
      expect(await runAs(API_ROLE, insertGrant('10000'))).toContain(denied);
      expect(await runAs(API_ROLE, `UPDATE "waystone_grant" SET "status" = 'confirmed'`)).toContain(denied);
      expect(await runAs(API_ROLE, `UPDATE "waystone_grant" SET "address" = 'b'`)).toContain(denied);
      expect(await runAs(API_ROLE, `UPDATE "waystone_prepare" SET "stable" = false`)).toContain(denied);
      expect(
        await runAs(API_ROLE, `INSERT INTO "waystone_grant_input" VALUES (gen_random_uuid(), 't', 0, 1)`),
      ).toContain(denied);
      expect(await runAs(API_ROLE, `DELETE FROM "waystone_incoming"`)).toContain(denied);
      expect(await runAs(SYNC_ROLE, insertGrant())).toContain(denied);
      expect(await runAs(SYNC_ROLE, `UPDATE "waystone_grant" SET "address" = 'b'`)).toContain(denied);
      expect(await runAs(SYNC_ROLE, `SELECT * FROM "waystone_grant_state"`)).toContain(denied);
      expect(await runAs(SYNC_ROLE, `DELETE FROM "waystone_incoming"`)).toBe('ok');
      // The database allows no other amount and no signed row without its transaction.
      await expect(owner.query(insertGrant('9999'))).rejects.toThrow('CHK_waystone_grant_amount');
      await expect(
        owner.query(
          `INSERT INTO "waystone_grant" ("id", "wallet_account_id", "address", "script_pubkey", "status")
           VALUES (gen_random_uuid(), '${ACCOUNT}', 'a', 's', 'queued')`,
        ),
      ).rejects.toThrow('CHK_waystone_grant_signed');
    });

    it('drops the tables of the welcome grant on the way down and creates them again', async () => {
      const runner = owner.createQueryRunner();
      try {
        await new WaystoneWelcomeGrant1799270000000().down(runner);
        expect(await owner.query(`SELECT to_regclass('waystone_grant') AS "t"`)).toEqual([{ t: null }]);
        await new WaystoneWelcomeGrant1799270000000().up(runner);
        expect(await owner.query(`SELECT to_regclass('waystone_grant')::text AS "t"`)).toEqual([
          { t: 'waystone_grant' },
        ]);
        expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_grant_state"`)).toEqual([{ n: 1 }]);
      } finally {
        await runner.release();
      }
    });
  });

  describe('the migration 1799561400000-WaystoneAddressScan', () => {
    const migration = new WaystoneAddressScan1799561400000();
    const runAs = async (role: string, sql: string) => {
      const runner = owner.createQueryRunner();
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
    };

    it('tests a scan and the node as wallet-api does, on the row wallet-api reads', () => {
      expect(SCAN_FRESH_SECONDS).toBe(NODE_STATE_MAX_AGE_SECONDS);
      expect(SCAN_STATE_ROW).toBe(WAYSTONE_UTXO_STATE);
    });

    it('lets wallet-api read the proofs and no role write them or call a trigger function', async () => {
      const denied = 'permission denied';
      await register();
      expect(await runAs(API_ROLE, `SELECT * FROM "waystone_address_scan"`)).toBe('ok');
      for (const role of [API_ROLE, SYNC_ROLE]) {
        expect(
          await runAs(role, `INSERT INTO "waystone_address_scan" ("registration") VALUES (gen_random_uuid())`),
        ).toContain(denied);
        expect(await runAs(role, `DELETE FROM "waystone_address_scan"`)).toContain(denied);
        expect(await runAs(role, `UPDATE "waystone_address_scan" SET "scanned_at" = now()`)).toContain(denied);
      }
      // The sync service reads no proof, no registration and no account of an address, and needs none of them: the two
      // functions of the scan are all it calls.
      expect(await runAs(SYNC_ROLE, `SELECT * FROM "waystone_address_scan"`)).toContain(denied);
      expect(await runAs(SYNC_ROLE, `SELECT "registration" FROM "waystone_live_address"`)).toContain(denied);
      expect(await runAs(SYNC_ROLE, `SELECT "wallet_account_id" FROM "waystone_live_address"`)).toContain(denied);
      expect(await runAs(SYNC_ROLE, `SELECT "waystone_scan_covered"(ARRAY['${SCRIPT}'])`)).toBe('ok');
      expect(await runAs(SYNC_ROLE, `SELECT "waystone_scan_forget"()`)).toBe('ok');
    });

    it('goes down and up again over registered addresses, which then have no proof', async () => {
      await register();
      await register(OTHER);
      // One script in two accounts: a scan of it reads both registrations.
      expect(await scanned()).toBe(2);
      const objects = async () => {
        const [row] = await owner.query(
          `SELECT to_regclass('waystone_address_scan')::text AS "table",
             (SELECT count(*)::int FROM information_schema.columns
               WHERE table_name = 'waystone_live_address' AND column_name = 'registration') AS "column",
             (SELECT count(*)::int FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE 'waystone\\_%') AS "triggers",
             (SELECT count(*)::int FROM pg_proc WHERE proname = ANY($1::text[])) AS "functions"`,
          [[...ADDRESS_SCAN_FUNCTIONS, ...ADDRESS_SCAN_TRIGGER_FUNCTIONS].map((name) => name.split('(')[0])],
        );
        return row;
      };
      const there = { table: 'waystone_address_scan', column: 1, triggers: 3, functions: 5 };
      expect(await objects()).toEqual(there);
      const runner = owner.createQueryRunner();
      try {
        await migration.down(runner);
        expect(await objects()).toEqual({ table: null, column: 0, triggers: 0, functions: 0 });
        expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_live_address"`)).toEqual([{ n: 2 }]);
        await migration.up(runner);
      } finally {
        await runner.release();
      }
      expect(await objects()).toEqual(there);
      // Each row has a registration of its own and no proof: current only after the first scan that reads it.
      expect(
        await owner.query(
          `SELECT count(DISTINCT a."registration")::int AS "registrations",
             (SELECT count(*)::int FROM "waystone_address_scan") AS "proofs" FROM "waystone_live_address" a`,
        ),
      ).toEqual([{ registrations: 2, proofs: 0 }]);
      expect((await service.account(ACCOUNT, null)).balanceStale).toBe(true);
    });
  });

  describe('the grants of the migration', () => {
    async function asRole(role: string, sql: string): Promise<string> {
      const runner = owner.createQueryRunner();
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

    it('lets wallet-api write the requests and the sync service only what the node answered', async () => {
      const denied = 'permission denied';
      expect(await asRole(API_ROLE, `INSERT INTO "waystone_utxo" VALUES ('a', 0, 's', 1, 1, false)`)).toContain(denied);
      expect(await asRole(API_ROLE, `INSERT INTO "waystone_node_state" ("status") VALUES ('ok')`)).toContain(denied);
      expect(await asRole(API_ROLE, `UPDATE "waystone_faucet_request" SET "status" = 'paid'`)).toContain(denied);
      expect(await asRole(API_ROLE, `UPDATE "waystone_payment" SET "status" = 'confirmed'`)).toContain(denied);
      expect(
        await asRole(
          API_ROLE,
          `INSERT INTO "waystone_faucet_request" ("id", "wallet_account_id", "address", "status")
           VALUES (gen_random_uuid(), '${ACCOUNT}', 'x', 'paid')`,
        ),
      ).toContain(denied);
      expect(await asRole(API_ROLE, `DELETE FROM "waystone_live_address"`)).toContain(denied);
      expect(await asRole(SYNC_ROLE, `SELECT "public_key" FROM "waystone_live_address"`)).toContain(denied);
      expect(await asRole(SYNC_ROLE, `SELECT "script_pubkey" FROM "waystone_live_address"`)).toBe('ok');
      expect(await asRole(SYNC_ROLE, `SELECT * FROM "waystone_prepare"`)).toContain(denied);
      expect(await asRole(SYNC_ROLE, `SELECT "wallet_account_id" FROM "waystone_payment"`)).toContain(denied);
      expect(
        await asRole(
          SYNC_ROLE,
          `INSERT INTO "waystone_faucet_request" ("id", "wallet_account_id", "address")
        VALUES (gen_random_uuid(), '${ACCOUNT}', 'x')`,
        ),
      ).toContain(denied);
      expect(await asRole(SYNC_ROLE, `DELETE FROM "waystone_utxo"`)).toBe('ok');
    });

    it('drops its tables on the way down and creates them again', async () => {
      const runner = owner.createQueryRunner();
      try {
        await new WaystoneRegtest1799240000000().down(runner);
        expect(await owner.query(`SELECT to_regclass('waystone_payment') AS "t"`)).toEqual([{ t: null }]);
        await new WaystoneRegtest1799240000000().up(runner);
        expect(await owner.query(`SELECT to_regclass('waystone_payment') AS "t"`)).toEqual([{ t: 'waystone_payment' }]);
      } finally {
        await runner.release();
      }
    });
  });
});
