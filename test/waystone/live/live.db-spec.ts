import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { WAYSTONE_WORK_CHANNEL } from '../../../src/waystone/live/live-config';
import { pollUntil } from '../../support/poll';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { WaystoneRegtest1799240000000 } from '../../../src/migrations/1799240000000-WaystoneRegtest';
import {
  ADDRESS_SCAN_FUNCTIONS,
  ADDRESS_SCAN_TRIGGER_FUNCTIONS,
  SCAN_FRESH_SECONDS,
  SCAN_STATE_ROW,
  WaystoneAddressScan1799561400000,
} from '../../../src/migrations/1799561400000-WaystoneAddressScan';
import { WaystoneScanRights1799578260000 } from '../../../src/migrations/1799578260000-WaystoneScanRights';
import { WaystoneGrantEarlier1799578270000 } from '../../../src/migrations/1799578270000-WaystoneGrantEarlier';
import { fromHex, p2mrAddress, toHex } from '../../../src/waystone/p2mr';
import { parseTransaction, serializeTransaction } from '../../../src/waystone/p2mr-transaction';
import { WAYSTONE_UTXO_STATE } from '../../../src/waystone/live/live-config';
import { TRIPLE_KEY_TYPE, liveOutput, tripleVsize, txidOf } from '../../../src/waystone/live/live-keys';
import {
  FAUCET_PER_ACCOUNT_PER_HOUR,
  FAUCET_TOTAL_PER_HOUR,
  LIVE_GATE_OFF,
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
import { waystoneScanGrants, waystoneWorkerGrants } from '../../sync/support/waystone-worker-grants';
import * as p2mrVerify from '../../../src/waystone/p2mr-verify';
import * as wayscript from '../vectors/wayscript.json';
import { K1_KEY, P521_KEY, TRIPLE_KEY, TRIPLE_KEY_2, TRIPLE_SIG, signedTransaction as signed } from './live.fixtures';

// The storage tests sign with a signature of the right form only: here every witness of that form counts as valid. The
// tests of "the three signatures" below use the real check with the payment of the independent generator.
jest.mock('../../../src/waystone/p2mr-verify', () => {
  const actual = jest.requireActual('../../../src/waystone/p2mr-verify');
  return { ...actual, verifyP2mrInput: jest.fn() };
});
const verifyMock = p2mrVerify.verifyP2mrInput as jest.Mock;
const { verifyP2mrInput } = jest.requireActual<typeof p2mrVerify>('../../../src/waystone/p2mr-verify');

const ACCOUNT = '00000000-0000-4000-8000-00000000b001';
const OTHER = '00000000-0000-4000-8000-00000000b002';
const OWN = liveOutput(fromHex(TRIPLE_KEY));
const SECOND = liveOutput(fromHex(TRIPLE_KEY_2));
const DESTINATION = SECOND.address;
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

const SIG = TRIPLE_SIG;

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
    verifyMock.mockReturnValue({ valid: true });
    await owner.query(
      `TRUNCATE "wallet_account", "waystone_utxo", "waystone_node_state", "waystone_incoming", "sync_job_state",
         "waystone_address_scan" CASCADE`,
    );
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [ACCOUNT, OTHER]);
    // Available, its height not known yet; the tests that need a height, or no node, set it.
    await setNode('ok', null);
  });

  const noNode = () => owner.query(`DELETE FROM "waystone_node_state"`);
  const setNode = (status: string, height: number | null, ageSeconds = 0) =>
    owner.query(
      `INSERT INTO "waystone_node_state" ("id", "status", "height", "checked_at", "rules_checked_at", "rules_version")
       SELECT 1, $1, $2, t."at", t."at", 3 FROM (SELECT now() - make_interval(secs => $3) AS "at") t
       ON CONFLICT ("id") DO UPDATE SET "status" = excluded."status", "height" = excluded."height",
         "checked_at" = excluded."checked_at", "rules_checked_at" = excluded."rules_checked_at", "rules_version" = 3`,
      [status, height, ageSeconds],
    );

  const addUtxo = (txid: string, amount: number, height = 10, coinbase = false, script = SCRIPT, vout = 0) =>
    owner.query(`INSERT INTO "waystone_utxo" VALUES ($1, $2, $3, $4, $5, $6, 3)`, [
      txid,
      vout,
      script,
      amount,
      height,
      coinbase,
    ]);

  const register = (account = ACCOUNT) =>
    service.registerAddress(account, { keyType: TRIPLE_KEY_TYPE, publicKey: TRIPLE_KEY, address: OWN.address });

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
    beforeEach(noNode);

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

    it('is unavailable while the last check was one of an earlier sync service, whose node runs other rules', async () => {
      // Such a service writes the status, the height and the time, and knows neither column of the generation.
      const earlier = () =>
        owner.query(
          `INSERT INTO "waystone_node_state" ("id", "status", "height", "checked_at") VALUES (1, 'ok', 900, now())
           ON CONFLICT ("id") DO UPDATE SET "status" = 'ok', "height" = 900, "checked_at" = now()`,
        );
      await earlier();
      expect(await service.nodeState()).toEqual({ status: 'unavailable', height: null });
      // Also when it runs again after one of this generation.
      await setNode('ok', 120, 5);
      expect((await service.nodeState()).status).toBe('ok');
      await earlier();
      expect((await service.nodeState()).status).toBe('unavailable');
    });
  });

  describe('POST live/address', () => {
    it.each([
      ['an unknown key type', { keyType: 'secp256k1', publicKey: TRIPLE_KEY }],
      ['upper-case hex', { keyType: TRIPLE_KEY_TYPE, publicKey: TRIPLE_KEY.toUpperCase() }],
      ['an odd length', { keyType: TRIPLE_KEY_TYPE, publicKey: TRIPLE_KEY.slice(1) }],
      ['an empty key', { keyType: TRIPLE_KEY_TYPE, publicKey: '' }],
      ['a key without its key type byte', { keyType: TRIPLE_KEY_TYPE, publicKey: TRIPLE_KEY.slice(2) }],
      ['a usable key of another type', { keyType: TRIPLE_KEY_TYPE, publicKey: `03${K1_KEY}${P521_KEY}` }],
      [
        'a secp521r1 key not below p',
        { keyType: TRIPLE_KEY_TYPE, publicKey: TRIPLE_KEY.replace(P521_KEY, `09${'ff'.repeat(65)}`) },
      ],
    ])('refuses %s with 400 WaystonePublicKeyInvalid', async (_case, request) => {
      expect(await failure(service.registerAddress(ACCOUNT, { ...request, address: OWN.address }))).toBe(
        '400 WaystonePublicKeyInvalid',
      );
      expect(await owner.query(`SELECT * FROM "waystone_live_address"`)).toEqual([]);
    });

    it('refuses an address that is not the one of the key with 400 WaystoneAddressMismatch', async () => {
      expect(
        await failure(
          service.registerAddress(ACCOUNT, {
            keyType: TRIPLE_KEY_TYPE,
            publicKey: TRIPLE_KEY,
            address: SECOND.address,
          }),
        ),
      ).toBe('400 WaystoneAddressMismatch');
    });

    it('stores one live address per account and replaces it', async () => {
      expect(
        await service.registerAddress(ACCOUNT, {
          keyType: TRIPLE_KEY_TYPE,
          publicKey: TRIPLE_KEY,
          address: OWN.address.toUpperCase(),
        }),
      ).toEqual({
        rulesVersion: 3,
        address: OWN.address,
        scriptPubKey: SCRIPT,
        keyType: TRIPLE_KEY_TYPE,
        welcomeGrant: null,
      });
      const stored = () =>
        owner.query(
          `SELECT "key_type", "public_key", "address", "script_pubkey", "leaf_script", "control_block", "key_version",
             "rules_version" FROM "waystone_live_address" WHERE "wallet_account_id" = $1`,
          [ACCOUNT],
        );
      const row = (publicKey: string, output: typeof OWN) => ({
        key_type: TRIPLE_KEY_TYPE,
        public_key: publicKey,
        address: output.address,
        script_pubkey: toHex(output.scriptPubKey),
        leaf_script: `4c93${publicKey}ac`,
        control_block: 'c2',
        key_version: 0x43,
        rules_version: 3,
      });
      expect(await stored()).toEqual([row(TRIPLE_KEY, OWN)]);
      expect(
        await service.registerAddress(ACCOUNT, {
          keyType: TRIPLE_KEY_TYPE,
          publicKey: TRIPLE_KEY_2,
          address: SECOND.address,
        }),
      ).toMatchObject({ address: SECOND.address, scriptPubKey: toHex(SECOND.scriptPubKey) });
      // A re-read answers the stored address.
      expect(await service.account(ACCOUNT, null)).toMatchObject({ address: SECOND.address, keyType: TRIPLE_KEY_TYPE });
      expect(await stored()).toEqual([row(TRIPLE_KEY_2, SECOND)]);
      // Within the generation nothing is archived.
      expect(await owner.query(`SELECT * FROM "waystone_retired_address"`)).toEqual([]);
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
      expect(first).toEqual({ rulesVersion: 3, requestId: expect.stringMatching(/^[0-9a-f-]{36}$/), status: 'queued' });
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
      await noNode();
      expect(await service.account(ACCOUNT, 'http://127.0.0.1:3002/')).toEqual({
        rulesVersion: 3,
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
        keyType: TRIPLE_KEY_TYPE,
        publicKey: TRIPLE_KEY_2,
        address: SECOND.address,
      });
      const second = await registration();
      expect(second).not.toBe(first);
      expect(await state()).toEqual([SECOND.address, true, false]);
      // Back to the first address: a new registration, which the proof of the earlier one does not cover.
      await register();
      expect([first, second]).not.toContain(await registration());
      expect(await state()).toEqual([OWN.address, true, false]);
      // The sync service removes the proofs of the registrations that are gone and records the one there is.
      expect(await owner.query(`SELECT "waystone_scan_forget"() AS "gone"`)).toEqual([{ gone: 1 }]);
      expect(await scanned()).toBe(1);
      expect(await state()).toEqual([OWN.address, false, true]);
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_address_scan"`)).toEqual([{ n: 1 }]);
      // A scan that had to leave the address out takes its proof, once: the balance is old again.
      const uncover = () =>
        owner.query(
          `SELECT "waystone_scan_uncovered"(ARRAY(SELECT "script_pubkey" FROM "waystone_live_address")) AS "n"`,
        );
      expect(await uncover()).toEqual([{ n: 1 }]);
      expect(await uncover()).toEqual([{ n: 0 }]);
      expect(await state()).toEqual([OWN.address, true, false]);
      expect(await scanned()).toBe(1);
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
           "height", "created_at", "rules_version")
         VALUES ('00000000-0000-4000-8000-00000000f001', $1, 'x', 'paid', 't', 'h', 101, '2026-01-18T10:00:00Z', 2),
                ('00000000-0000-4000-8000-00000000f002', $1, 'x', 'failed', NULL, NULL, NULL, '2026-01-18T11:00:00Z', 3)`,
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
           "block_hash", "height", "created_at", "rules_version")
         VALUES ($1, $1, $2, 'tx1', '02', 'confirmed', 'h2', 151, '2026-01-18T12:00:00Z', 3)`,
        [prepared, ACCOUNT],
      );
      expect(await service.account(ACCOUNT, null)).toEqual({
        rulesVersion: 3,
        address: OWN.address,
        keyType: TRIPLE_KEY_TYPE,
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
              rulesVersion: 3,
            },
            {
              id: '00000000-0000-4000-8000-00000000f001',
              status: 'paid',
              txid: 't',
              blockHash: 'h',
              height: 101,
              reason: null,
              createdAt: '2026-01-18T10:00:00.000Z',
              rulesVersion: 2,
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
            rulesVersion: 3,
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
    it('prepares nothing while the node is unavailable: 503 WaystoneNodeUnavailable', async () => {
      await register();
      await addUtxo('22'.repeat(32), 50_000);
      for (const [status, age] of [
        ['unavailable', 0],
        ['ok', 61],
      ] as const) {
        await setNode(status, 200, age);
        expect(await failure(service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 1000 }))).toBe(
          '503 WaystoneNodeUnavailable',
        );
      }
      expect(await owner.query(`SELECT * FROM "waystone_prepare"`)).toEqual([]);
    });

    it('judges the node after the wait for the lock of the account', async () => {
      await register();
      await addUtxo('22'.repeat(32), 50_000);
      const prepared = await whileLocked(
        500,
        async () => undefined,
        async () => {
          const waiting = outcome(service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 1000 }));
          await setNode('unavailable', 200);
          return waiting;
        },
      );
      expect(prepared).toBe('503 WaystoneNodeUnavailable');
      expect(await owner.query(`SELECT * FROM "waystone_prepare"`)).toEqual([]);
    });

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
        changeSats: 50_000 - 1000 - tripleVsize(1, 2),
      });
    });

    it('spends the largest UTXOs first with the change back to the own address, and locks them', async () => {
      await register();
      await setNode('ok', 500);
      await addUtxo('11'.repeat(32), 4000);
      await addUtxo('22'.repeat(32), 9000);
      await addUtxo('33'.repeat(32), 6000);
      const databaseTime = async (): Promise<number> =>
        (await owner.query(`SELECT clock_timestamp() AS "now"`))[0].now.getTime();
      const before = await databaseTime();
      const answer = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 10_000 });
      const after = await databaseTime();
      expect(answer).toMatchObject({
        rulesVersion: 3,
        prevouts: [
          { amountSats: 9000, scriptPubKey: SCRIPT },
          { amountSats: 6000, scriptPubKey: SCRIPT },
        ],
        inputs: [
          { index: 0, leafScript: toHex(OWN.leafScript), controlBlock: toHex(OWN.controlBlock) },
          { index: 1, leafScript: toHex(OWN.leafScript), controlBlock: toHex(OWN.controlBlock) },
        ],
        hashType: 1,
        keyVersion: 0x43,
        feeSats: tripleVsize(2, 2),
        changeSats: 5000 - tripleVsize(2, 2),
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
        [10_000n, toHex(SECOND.scriptPubKey)],
        [BigInt(5000 - tripleVsize(2, 2)), SCRIPT],
      ]);
      expect([tx.version, tx.lockTime]).toEqual([2, 0]);

      // The locked UTXOs are not offered again: 4000 sats are not enough, 9000 would be.
      expect(await failure(service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 3000 }))).toBe(
        '409 WaystoneUtxoLocked',
      );
      // Not even all coins would do: no lock to blame.
      expect(await failure(service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 20_000 }))).toBe(
        '422 WaystoneInsufficientFunds',
      );
      // An exact amount has no change output.
      const exact = await service.prepare(ACCOUNT, {
        destination: DESTINATION,
        amountSats: 4000 - tripleVsize(1, 2),
      });
      expect(exact.changeSats).toBe(0);
      expect(parseTransaction(fromHex(exact.unsignedTx)).outputs).toHaveLength(1);
      // After the expiry the UTXOs are free again.
      await owner.query(`UPDATE "waystone_prepare" SET "expires_at" = now() - interval '1 second'`);
      expect(await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 2000 })).toMatchObject({
        changeSats: 9000 - 2000 - tripleVsize(1, 2),
      });
    });

    it('spends at most eight UTXOs', async () => {
      await register();
      for (let n = 1; n <= 9; n++) {
        await addUtxo(String(n).repeat(64), 3000);
      }
      expect(
        await failure(service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 24_001 - tripleVsize(8, 2) })),
      ).toBe('422 WaystoneInsufficientFunds');
      const amountSats = 24_000 - tripleVsize(8, 2);
      expect((await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats })).prevouts).toHaveLength(8);
    });

    it('queues the signed payment once, checks its transaction and witnesses, and keeps its UTXOs locked', async () => {
      await register();
      await addUtxo('22'.repeat(32), 9000);
      await addUtxo('33'.repeat(32), 6000);
      const prepared = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 10_000 });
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
        [`${SIG}01`, leaf, control],
        [SIG, toHex(SECOND.leafScript), control],
        [SIG, leaf, 'c3'],
      ]) {
        expect(
          await failure(submit(signed(prepared.unsignedTx, (index) => (index === 1 ? witness : [SIG, leaf, control])))),
        ).toBe('400 WaystoneWitnessInvalid');
      }
      // The form is judged first: no signature of a witness of another form is checked.
      expect(verifyMock).not.toHaveBeenCalled();
      expect(await owner.query(`SELECT * FROM "waystone_payment"`)).toEqual([]);

      const answer = await submit(good.toUpperCase());
      expect(answer).toEqual({ rulesVersion: 3, paymentId: expect.any(String), txid: txidOf(tx), status: 'queued' });
      expect(
        await owner.query(
          `SELECT "id", "prepare_id", "txid", "signed_tx", "status", "rules_version" FROM "waystone_payment"`,
        ),
      ).toEqual([
        {
          id: answer.paymentId,
          prepare_id: prepared.prepareId,
          txid: answer.txid,
          signed_tx: good,
          status: 'queued',
          rules_version: 3,
        },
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

    describe('the three signatures (docs/waystone-rules.md, "The contract of the live path")', () => {
      const { walletPayment } = wayscript;
      const paying = liveOutput(fromHex(walletPayment.publicKey));

      /** Prepares exactly the payment the independent generator signed. */
      const prepareIt = async () => {
        verifyMock.mockImplementation(verifyP2mrInput);
        await service.registerAddress(ACCOUNT, {
          keyType: TRIPLE_KEY_TYPE,
          publicKey: walletPayment.publicKey,
          address: paying.address,
        });
        for (const utxo of walletPayment.utxos) {
          await addUtxo(utxo.txid, utxo.amountSats, 10, false, toHex(paying.scriptPubKey), utxo.vout);
        }
        const destination = p2mrAddress(fromHex(walletPayment.destinationScriptPubKey).slice(2), 'bcrt');
        const prepared = await service.prepare(ACCOUNT, { destination, amountSats: walletPayment.amountSats });
        expect(prepared).toMatchObject({
          unsignedTx: walletPayment.unsignedTx,
          feeSats: walletPayment.feeSats,
          changeSats: walletPayment.changeSats,
        });
        return prepared.prepareId;
      };

      it('queues a payment whose signatures are all valid', async () => {
        const prepareId = await prepareIt();
        expect(await service.submit(ACCOUNT, { prepareId, signedTx: walletPayment.signedTx })).toMatchObject({
          rulesVersion: 3,
          txid: walletPayment.txid,
          status: 'queued',
        });
      });

      it('refuses it with 400 WaystoneWitnessInvalid when one signature of one input is not valid', async () => {
        const prepareId = await prepareIt();
        const { witnesses } = parseTransaction(fromHex(walletPayment.signedTx));
        for (const [input, offset] of [
          [0, 40], // secp256k1
          [1, 100], // secp521r1
          [1, 1000], // SHRINCS
        ]) {
          const signedTx = signed(walletPayment.unsignedTx, (index) =>
            (witnesses as Uint8Array[][])[index].map((element, position) => {
              const copy = Uint8Array.from(element);
              if (index === input && position === 0) {
                copy[offset] ^= 1;
              }
              return toHex(copy);
            }),
          );
          expect([offset, await failure(service.submit(ACCOUNT, { prepareId, signedTx }))]).toEqual([
            offset,
            '400 WaystoneWitnessInvalid',
          ]);
        }
        expect(await owner.query(`SELECT * FROM "waystone_payment"`)).toEqual([]);
      });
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

    /** A prepare of 1000 sats from one coin, and its signed transaction. */
    async function ready(txid = '22'.repeat(32)): Promise<{ prepareId: string; signedTx: string }> {
      await register();
      await addUtxo(txid, 5000);
      const { prepareId, unsignedTx } = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 1000 });
      return {
        prepareId,
        signedTx: signed(unsignedTx, () => [SIG, toHex(OWN.leafScript), toHex(OWN.controlBlock)]),
      };
    }

    it('judges the node again under the locks of a submit: 503, and the same payment goes through later', async () => {
      const request = await ready();
      const submitted = await whileLocked(
        500,
        async () => undefined,
        async () => {
          const waiting = outcome(service.submit(ACCOUNT, request));
          await setNode('unavailable', 200);
          return waiting;
        },
      );
      expect(submitted).toBe('503 WaystoneNodeUnavailable');
      // A check that grew old counts the same.
      await setNode('ok', 200, 61);
      expect(await failure(service.submit(ACCOUNT, request))).toBe('503 WaystoneNodeUnavailable');
      expect(await owner.query(`SELECT * FROM "waystone_payment"`)).toEqual([]);
      await setNode('ok', 200);
      expect(await service.submit(ACCOUNT, request)).toMatchObject({ status: 'queued' });
    });

    it.each([
      ['removed', `DELETE FROM "waystone_utxo"`],
      ['known at another amount', `UPDATE "waystone_utxo" SET "amount_sats" = 4999`],
      ['one of the earlier chain only', `UPDATE "waystone_utxo" SET "rules_version" = 2`],
    ])('refuses a payment whose coin is %s since the prepare: 409 WaystonePrepareStale', async (_case, change) => {
      const request = await ready();
      await owner.query(change);
      expect(await failure(service.submit(ACCOUNT, request))).toBe('409 WaystonePrepareStale');
      expect(await owner.query(`SELECT * FROM "waystone_payment"`)).toEqual([]);
      // The prepare stays as it was: with its coin back it is queued.
      await owner.query(`DELETE FROM "waystone_utxo"`);
      await addUtxo('22'.repeat(32), 5000);
      expect(await service.submit(ACCOUNT, request)).toMatchObject({ status: 'queued' });
    });

    it('refuses a payment whose coinbase coin a shorter chain made immature: 409, until it is mature again', async () => {
      await register();
      await addUtxo('22'.repeat(32), 5000, 101, true);
      // The 100th confirmation is at height 200.
      await setNode('ok', 200);
      const { prepareId, unsignedTx } = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 1000 });
      const signedTx = signed(unsignedTx, () => [SIG, toHex(OWN.leafScript), toHex(OWN.controlBlock)]);
      await setNode('ok', 199);
      expect(await failure(service.submit(ACCOUNT, { prepareId, signedTx }))).toBe('409 WaystonePrepareStale');
      expect(await owner.query(`SELECT * FROM "waystone_payment"`)).toEqual([]);
      await setNode('ok', 200);
      expect(await service.submit(ACCOUNT, { prepareId, signedTx })).toMatchObject({ status: 'queued' });
    });

    describe('while the sync service commits a shorter chain that brings an immature coinbase coin back', () => {
      const COIN = '22'.repeat(32);

      /**
       * Runs `work` with the node at 300 and no coin; the run of the sync service that brings the chain of 250 blocks with
       * the coinbase coin of block 160 is committed right after the first statement of the service that reads the height.
       * With the old height the coin would have 141 confirmations, with its own it has 91.
       */
      async function whileReorganised<T>(work: () => Promise<T>): Promise<T> {
        await owner.query(`DELETE FROM "waystone_utxo"`);
        await setNode('ok', 300);
        const runner = Object.getPrototypeOf(api.createQueryRunner());
        const query = runner.query;
        let committed = false;
        const spy = jest.spyOn(runner, 'query').mockImplementation(async function (
          this: { connection: DataSource },
          ...args: unknown[]
        ) {
          const rows = await query.apply(this, args);
          if (!committed && this.connection === api && String(args[0]).includes('"waystone_node_state"')) {
            committed = true;
            await owner.query(
              `WITH "node" AS (UPDATE "waystone_node_state" SET "height" = 250)
               INSERT INTO "waystone_utxo" VALUES ($1, 0, $2, 5000, 160, true, 3)`,
              [COIN, SCRIPT],
            );
          }
          return rows;
        } as never);
        try {
          return await work();
        } finally {
          spy.mockRestore();
          expect(committed).toBe(true);
        }
      }

      it('prepares no payment from it', async () => {
        await register();
        const request = { destination: DESTINATION, amountSats: 1000 };
        expect(await whileReorganised(() => failure(service.prepare(ACCOUNT, request)))).toBe(
          '422 WaystoneInsufficientFunds',
        );
        expect(await failure(service.prepare(ACCOUNT, request))).toBe('422 WaystoneInsufficientFunds');
        await setNode('ok', 259);
        expect((await service.prepare(ACCOUNT, request)).prevouts).toHaveLength(1);
      });

      it('queues no payment that spends it', async () => {
        await register();
        await addUtxo(COIN, 5000, 160, true);
        await setNode('ok', 300);
        const { prepareId, unsignedTx } = await service.prepare(ACCOUNT, {
          destination: DESTINATION,
          amountSats: 1000,
        });
        const signedTx = signed(unsignedTx, () => [SIG, toHex(OWN.leafScript), toHex(OWN.controlBlock)]);
        const submit = () => service.submit(ACCOUNT, { prepareId, signedTx });
        expect(await whileReorganised(() => failure(submit()))).toBe('409 WaystonePrepareStale');
        expect(await failure(submit())).toBe('409 WaystonePrepareStale');
        await setNode('ok', 259);
        expect(await submit()).toMatchObject({ status: 'queued' });
      });

      it('shows it only with the height of its own chain', async () => {
        await register();
        expect(await whileReorganised(() => service.account(ACCOUNT, null))).toMatchObject({
          utxos: [],
          node: { status: 'ok', height: 300 },
        });
        expect(await service.account(ACCOUNT, null)).toMatchObject({
          utxos: [{ txid: COIN, height: 160, confirmations: 91 }],
          node: { status: 'ok', height: 250 },
        });
      });
    });

    it('refuses a payment whose coin another queued payment spends, and takes it once that one is rejected', async () => {
      const first = await ready();
      // Another account of the same key: its prepare took the same coin after the first one had expired.
      await register(OTHER);
      await owner.query(`UPDATE "waystone_prepare" SET "expires_at" = now() - interval '1 second'`);
      const second = await service.prepare(OTHER, { destination: DESTINATION, amountSats: 1000 });
      await owner.query(`UPDATE "waystone_prepare" SET "expires_at" = now() + interval '1 hour'`);
      const signedTx = signed(second.unsignedTx, () => [SIG, toHex(OWN.leafScript), toHex(OWN.controlBlock)]);
      await service.submit(OTHER, { prepareId: second.prepareId, signedTx });
      expect(await failure(service.submit(ACCOUNT, first))).toBe('409 WaystonePrepareStale');
      await owner.query(`UPDATE "waystone_payment" SET "status" = 'confirmed'`);
      expect(await failure(service.submit(ACCOUNT, first))).toBe('409 WaystonePrepareStale');
      await owner.query(`UPDATE "waystone_payment" SET "status" = 'rejected'`);
      expect(await service.submit(ACCOUNT, first)).toMatchObject({ status: 'queued' });
    });

    it('stores no address and no faucet request once the node is unavailable: 503, nothing changes', async () => {
      await register();
      await setNode('unavailable', 200);
      const second = { keyType: TRIPLE_KEY_TYPE, publicKey: TRIPLE_KEY_2, address: SECOND.address };
      expect(await failure(service.registerAddress(ACCOUNT, second))).toBe('503 WaystoneNodeUnavailable');
      expect(await failure(service.requestFaucet(ACCOUNT))).toBe('503 WaystoneNodeUnavailable');
      expect(await owner.query(`SELECT "address" FROM "waystone_live_address"`)).toEqual([{ address: OWN.address }]);
      expect(await owner.query(`SELECT * FROM "waystone_faucet_request"`)).toEqual([]);
    });

    it('wakes the sync service in the transaction of every new work, and only then', async () => {
      const listener = new Client({ connectionString: testDatabaseUrl() });
      const woken: string[] = [];
      let marks = 0;
      listener.on('notification', ({ channel, payload }) =>
        channel === 'waystone_test_mark' ? marks++ : woken.push(payload ?? ''),
      );
      await listener.connect();
      try {
        await listener.query(`LISTEN "${WAYSTONE_WORK_CHANNEL}"`);
        await listener.query('LISTEN "waystone_test_mark"');
        /** What `write` announced: notifications arrive in the order of the commits, so a mark ends the list. */
        const wakes = async (write: () => Promise<unknown>) => {
          woken.length = 0;
          const mark = marks + 1;
          await write();
          await listener.query(`SELECT pg_notify('waystone_test_mark', '')`);
          await pollUntil(() => marks >= mark);
          return [...woken];
        };
        const idOf = async (table: string) => (await owner.query(`SELECT "id" FROM "${table}"`))[0].id;
        expect(await wakes(() => register())).toEqual([`address:${SCRIPT}`]);
        expect(await wakes(() => register())).toEqual([]);
        const faucet = await wakes(() => service.requestFaucet(ACCOUNT));
        expect(faucet).toEqual([`faucet request:${await idOf('waystone_faucet_request')}`]);
        const request = await ready();
        const submitted = await wakes(() => service.submit(ACCOUNT, request));
        expect(submitted).toEqual([`payment:${await idOf('waystone_payment')}`]);
        expect(await wakes(() => failure(service.submit(ACCOUNT, request)))).toEqual([]);
      } finally {
        await listener.end();
      }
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
    // The cut of an address of an earlier generation is tested in live-triple.db-spec.ts.
    const SHARED = { stable: true, grant: true };
    // `null`: a request without the field (a default parameter would turn an explicit `undefined` into `true`).
    const stableRegister = (account = ACCOUNT, gate = SHARED, stableAddress: boolean | null = true) =>
      service.registerAddress(
        account,
        {
          keyType: TRIPLE_KEY_TYPE,
          publicKey: TRIPLE_KEY,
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
        rulesVersion: 3,
        address: OWN.address,
        scriptPubKey: SCRIPT,
        keyType: TRIPLE_KEY_TYPE,
        welcomeGrant: {
          status: 'pending',
          amountSats: WELCOME_GRANT_SATS,
          address: OWN.address,
          txid: null,
          height: null,
          confirmations: 0,
          reason: null,
          retired: false,
          rulesVersion: 3,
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
      // No opt-in, or a false one: no address in the shared mode, a disposable one in the isolated mode.
      for (const optIn of [null, false]) {
        expect(await failure(stableRegister(ACCOUNT, SHARED, optIn))).toBe('400 WaystoneStableAddressRequired');
      }
      await stableRegister(ACCOUNT, LIVE_GATE_OFF, null);
      await stableRegister(ACCOUNT, LIVE_GATE_OFF, false);
      // The shared mode without the grant: stable, but no grant (and no welcomeGrant in the answer).
      expect((await stableRegister(OTHER, { stable: true, grant: false })).welcomeGrant).toBeNull();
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
          keyType: TRIPLE_KEY_TYPE,
          publicKey: TRIPLE_KEY_2,
          address: SECOND.address,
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
      expect((await stableRegister(old, { stable: true, grant: false })).welcomeGrant).toBeNull();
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

    it('locks a stable address: no disposable registration and no other key replaces it, in any mode', async () => {
      await stableRegister();
      for (const gate of [SHARED, LIVE_GATE_OFF]) {
        // The shared mode takes no disposable registration at all.
        const refusal = gate.stable ? '400 WaystoneStableAddressRequired' : '409 WaystoneStableAddressLocked';
        expect(await failure(stableRegister(ACCOUNT, gate, null))).toBe(refusal);
        expect(await failure(stableRegister(ACCOUNT, gate, false))).toBe(refusal);
        expect(
          await failure(
            service.registerAddress(
              ACCOUNT,
              {
                keyType: TRIPLE_KEY_TYPE,
                publicKey: TRIPLE_KEY_2,
                address: SECOND.address,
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
           "block_hash", "height", "rules_version") VALUES ($1, $1, $2, 'p1', '02', 'confirmed', 'h2', 205, 3)`,
        [prepared, ACCOUNT],
      );
      await owner.query(
        `INSERT INTO "waystone_incoming" ("txid", "vout", "script_pubkey", "amount_sats", "block_hash", "height",
           "rules_version") VALUES
           ('g1', 0, $1, 10000, 'h', 201, 3), ('p1', 1, $1, 5000, 'h2', 205, 3), ('r1', 3, $1, 7000, 'h3', 207, 3),
           ('x1', 0, '5220', 1, 'h3', 207, 3)`,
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
        rulesVersion: 3,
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
      expect((await service.account(ACCOUNT, null, 'shared', { stable: true, grant: false })).welcomeGrant).toBeNull();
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
        expect(await failure(stableRegister(OTHER, LIVE_GATE_OFF, null))).toBe('409 WaystoneStableAddressLocked');
        expect(await failure(stableRegister(OTHER, LIVE_GATE_OFF, false))).toBe('409 WaystoneStableAddressLocked');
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
        await stableRegister(OTHER, LIVE_GATE_OFF, null);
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
        // So the begin of the confirmation knows it as a target.
        const config = {
          get: (key: string) => ({ WAYSTONE_REGTEST_MODE: 'shared', ENVIRONMENT: 'loc' })[key],
        } as never;
        const targets = new WaystoneConfirmationTargets(api, config, featuresWith({}));
        expect(await targets.find(OTHER, 'BitcoinRegtest', prepared.prepareId)).toMatchObject({
          txid: waystoneTxid(prepared.unsignedTx),
        });
        // B's later disposable registration is refused; the address stays stable.
        expect(await failure(stableRegister(OTHER, LIVE_GATE_OFF, null))).toBe('409 WaystoneStableAddressLocked');
      });

      it('refuses a payment whose address becomes stable between the check of submit and its queueing', async () => {
        await stableRegister(OTHER, LIVE_GATE_OFF, null);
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
        await stableRegister(OTHER, LIVE_GATE_OFF, null);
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
      // The sync service reads no proof, no registration and no account of an address, and needs none of them: the three
      // functions of the scan are all it calls.
      expect(await runAs(SYNC_ROLE, `SELECT * FROM "waystone_address_scan"`)).toContain(denied);
      expect(await runAs(SYNC_ROLE, `SELECT "registration" FROM "waystone_live_address"`)).toContain(denied);
      expect(await runAs(SYNC_ROLE, `SELECT "wallet_account_id" FROM "waystone_live_address"`)).toContain(denied);
      expect(await runAs(SYNC_ROLE, `SELECT "waystone_scan_covered"(ARRAY['${SCRIPT}'])`)).toBe('ok');
      expect(await runAs(SYNC_ROLE, `SELECT "waystone_scan_forget"()`)).toBe('ok');
      expect(await runAs(SYNC_ROLE, `SELECT "waystone_scan_uncovered"(ARRAY['${SCRIPT}'])`)).toBe('ok');
      // No temporary object of a session stands in for one the functions name.
      expect(
        await owner.query(
          `SELECT count(*)::int AS "n" FROM pg_proc WHERE proname LIKE 'waystone\\_scan\\_%'
             AND 'search_path=pg_catalog, public, pg_temp' = ANY(proconfig)`,
        ),
      ).toEqual([{ n: 4 }]);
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
             (SELECT count(*)::int FROM pg_trigger WHERE NOT tgisinternal
               AND tgname IN ('waystone_registration_set', 'waystone_scan_state_changed')) AS "triggers",
             (SELECT count(*)::int FROM pg_proc WHERE proname = ANY($1::text[])) AS "functions"`,
          [[...ADDRESS_SCAN_FUNCTIONS, ...ADDRESS_SCAN_TRIGGER_FUNCTIONS].map((name) => name.split('(')[0])],
        );
        return row;
      };
      const there = { table: 'waystone_address_scan', column: 1, triggers: 2, functions: 5 };
      expect(await objects()).toEqual(there);
      const runner = owner.createQueryRunner();
      try {
        await migration.down(runner);
        expect(await objects()).toEqual({ table: null, column: 0, triggers: 0, functions: 0 });
        expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_live_address"`)).toEqual([{ n: 2 }]);
        await migration.up(runner);
        // New functions are open to every role: the later migration gives them their rights again.
        await new WaystoneScanRights1799578260000().up(runner);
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

  describe('the migration 1799578260000-WaystoneScanRights', () => {
    const migration = new WaystoneScanRights1799578260000();
    const WORKER = 'waystone_scan_worker_test';
    const BYSTANDER = 'waystone_scan_bystander_test';

    const dropRoles = async () => {
      for (const role of [WORKER, BYSTANDER]) {
        const [found] = await owner.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [role]);
        if (found) {
          await owner.query(`DROP OWNED BY "${role}"`);
          await owner.query(`DROP ROLE "${role}"`);
        }
      }
    };

    /** Which of the three functions the role may call. */
    const callable = async (role: string): Promise<string[]> =>
      (
        await owner.query(
          `SELECT f FROM unnest($2::text[]) WITH ORDINALITY u(f, n) WHERE has_function_privilege($1, f, 'EXECUTE') ORDER BY n`,
          [role, ADDRESS_SCAN_FUNCTIONS],
        )
      ).map((row: { f: string }) => row.f);

    const migrate = async (direction: 'up' | 'down') => {
      const runner = owner.createQueryRunner();
      try {
        await migration[direction](runner);
      } finally {
        await runner.release();
      }
    };

    beforeEach(dropRoles);
    afterEach(async () => {
      await migrate('up');
      await dropRoles();
    });

    it('lets the role of the sync service call the three functions, and neither wallet-api nor any other role', async () => {
      await owner.query(`CREATE ROLE "${BYSTANDER}" NOLOGIN`);
      // It sees the schema, so only the right on the function is missing.
      await owner.query(`GRANT USAGE ON SCHEMA public TO "${BYSTANDER}"`);
      expect(await callable(SYNC_ROLE)).toEqual(ADDRESS_SCAN_FUNCTIONS);
      expect(await callable(API_ROLE)).toEqual([]);
      expect(await callable(BYSTANDER)).toEqual([]);
      const runner = owner.createQueryRunner();
      try {
        await runner.startTransaction();
        await runner.query(`SET LOCAL ROLE "${BYSTANDER}"`);
        await expect(runner.query(`SELECT "waystone_scan_forget"()`)).rejects.toThrow(
          'permission denied for function waystone_scan_forget',
        );
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
      }
    });

    it('goes down and up again, and keeps a worker running that has only the rights it had before', async () => {
      await migrate('down');
      await owner.query(`CREATE ROLE "${WORKER}" NOLOGIN`);
      await owner.query(`CREATE ROLE "${BYSTANDER}" NOLOGIN`);
      const named = waystoneScanGrants(WORKER);
      for (const statement of waystoneWorkerGrants(WORKER).filter((grant) => !named.includes(grant))) {
        await owner.query(statement);
      }
      // A right to read the blocks makes no worker.
      await owner.query(`GRANT SELECT ON "waystone_chain_block" TO "${BYSTANDER}"`);
      // Before the migration every role may call them.
      for (const role of [SYNC_ROLE, API_ROLE, WORKER, BYSTANDER]) {
        expect(await callable(role)).toEqual(ADDRESS_SCAN_FUNCTIONS);
      }

      await migrate('up');
      expect(await callable(SYNC_ROLE)).toEqual(ADDRESS_SCAN_FUNCTIONS);
      expect(await callable(WORKER)).toEqual(ADDRESS_SCAN_FUNCTIONS);
      expect(await callable(API_ROLE)).toEqual([]);
      expect(await callable(BYSTANDER)).toEqual([]);

      // A role set up after the migration needs the right from the host.
      for (const statement of waystoneScanGrants(BYSTANDER)) {
        await owner.query(statement);
      }
      expect(await callable(BYSTANDER)).toEqual(ADDRESS_SCAN_FUNCTIONS);

      await migrate('down');
      const grantees = await owner.query(
        `SELECT DISTINCT a.grantee::int AS "grantee" FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
          WHERE p.oid = ANY($1::text[]::regprocedure[]) AND a.grantee <> p.proowner`,
        [ADDRESS_SCAN_FUNCTIONS],
      );
      // PUBLIC alone (0), and no grant by name is left.
      expect(grantees).toEqual([{ grantee: 0 }]);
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
        // The table of a later migration refers to these.
        await new WaystoneGrantEarlier1799578270000().down(runner);
        await new WaystoneWelcomeGrant1799270000000().down(runner);
        expect(await owner.query(`SELECT to_regclass('waystone_grant') AS "t"`)).toEqual([{ t: null }]);
        await new WaystoneWelcomeGrant1799270000000().up(runner);
        expect(await owner.query(`SELECT to_regclass('waystone_grant')::text AS "t"`)).toEqual([
          { t: 'waystone_grant' },
        ]);
        expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_grant_state"`)).toEqual([{ n: 1 }]);
        await new WaystoneGrantEarlier1799578270000().up(runner);
      } finally {
        await runner.release();
      }
    });

    it('keeps the earlier transactions of a grant in a table only the roles of the sync job read and add to', async () => {
      const worker = 'waystone_earlier_worker_test';
      const bystander = 'waystone_earlier_bystander_test';
      const migration = new WaystoneGrantEarlier1799578270000();
      const rights = async (role: string): Promise<string[]> =>
        (
          await owner.query(
            `SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) WITH ORDINALITY u(p, n)
              WHERE has_table_privilege($1, 'waystone_grant_earlier', p) ORDER BY n`,
            [role],
          )
        ).map((row: { p: string }) => row.p);
      const runner = owner.createQueryRunner();
      try {
        await migration.down(runner);
        expect(await owner.query(`SELECT to_regclass('waystone_grant_earlier') AS "t"`)).toEqual([{ t: null }]);
        for (const role of [worker, bystander]) {
          await owner.query(`CREATE ROLE "${role}" NOLOGIN`);
        }
        // The worker as the host set it up before the migration, and a role that only reads the blocks.
        await owner.query(`GRANT SELECT, DELETE ON "waystone_chain_block" TO "${worker}"`);
        await owner.query(`GRANT SELECT ON "waystone_chain_block" TO "${bystander}"`);
        await migration.up(runner);
        expect(await rights(SYNC_ROLE)).toEqual(['SELECT', 'INSERT']);
        expect(await rights(worker)).toEqual(['SELECT', 'INSERT']);
        expect(await rights(API_ROLE)).toEqual([]);
        expect(await rights(bystander)).toEqual([]);
      } finally {
        await runner.release();
        for (const role of [worker, bystander]) {
          await owner.query(`DROP OWNED BY "${role}"`);
          await owner.query(`DROP ROLE "${role}"`);
        }
      }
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
