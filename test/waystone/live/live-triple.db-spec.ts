import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { TransactionConfirmations } from '../../../src/bitcoin/transaction-confirmations';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { WaystoneTripleKey1799280000000 } from '../../../src/migrations/1799280000000-WaystoneTripleKey';
import {
  ADDRESS_SCAN_FUNCTIONS,
  ADDRESS_SCAN_TRIGGER_FUNCTIONS,
} from '../../../src/migrations/1799561400000-WaystoneAddressScan';
import {
  WAYSTONE_EVENT_FUNCTIONS,
  WAYSTONE_EVENT_TRIGGERS,
  WaystoneRulesVersion1799561961000,
} from '../../../src/migrations/1799561961000-WaystoneRulesVersion';
import { WaystonePortfolio1799581500000 } from '../../../src/migrations/1799581500000-WaystonePortfolio';
import type { Queryable } from '../../../src/sync/database';
import { storeUtxos } from '../../../src/sync/waystone/waystone-store';
import { WAYSTONE_WORK_CHANNEL, workPayload } from '../../../src/waystone/live/live-config';
import { WaystoneConfirmationTargets, waystoneTxid } from '../../../src/waystone/live/live-confirmation';
import { TRIPLE_KEY_TYPE, liveOutput, tripleVsize } from '../../../src/waystone/live/live-keys';
import { LIVE_GATE_OFF, LiveGate, WaystoneLiveService } from '../../../src/waystone/live/live.service';
import { fromHex, toHex } from '../../../src/waystone/p2mr';
import { freshSchema, testDatabaseUrl } from '../../sync/support/database';
import { pollUntil } from '../../support/poll';
import { featuresWith } from '../../wallet-features.fixtures';
import {
  EARLIER_HYBRID,
  EARLIER_P521,
  EARLIER_TRIPLE,
  TRIPLE_KEY,
  TRIPLE_KEY_2,
  TRIPLE_SIG,
  insertEarlierAddress,
  signedTransaction as signed,
} from './live.fixtures';

/**
 * The key and the rules generations of the live path on Postgres (README.md, "The key" and "Rules generations"): the
 * registration, the one-time replacement of an address of an earlier generation, the welcome grant once per generation,
 * the account answer without the coins of the earlier chain, prepare with the fee of the exact size, stale prepares,
 * concurrency, and the migrations on active data of the earlier generations.
 */

// The signatures are checked with the real verification in live.db-spec.ts; here the form decides.
jest.mock('../../../src/waystone/p2mr-verify', () => ({
  ...jest.requireActual('../../../src/waystone/p2mr-verify'),
  verifyP2mrInput: () => ({ valid: true }),
}));

const ACCOUNT = '00000000-0000-4000-8000-00000000d001';
const OTHER = '00000000-0000-4000-8000-00000000d002';
const TRIPLE = liveOutput(fromHex(TRIPLE_KEY));
const TRIPLE_2 = liveOutput(fromHex(TRIPLE_KEY_2));
const DESTINATION = TRIPLE_2.address;
const TRIPLE_SCRIPT = toHex(TRIPLE.scriptPubKey);
const LEAF = `4c93${TRIPLE_KEY}ac`;
const ENDED = 'ended with the earlier generation of the DFX test network before its block was read';

/** The shared mode as the controller hands it over (dev or loc, grant switch on). */
const SHARED: LiveGate = { stable: true, grant: true };

function roleUrl(role: string, options = ''): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role} ${options}`.trim());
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

const tripleWitness = (prepared: { inputs: { leafScript: string; controlBlock: string }[] }) => (index: number) => [
  TRIPLE_SIG,
  prepared.inputs[index].leafScript,
  prepared.inputs[index].controlBlock,
];

describe('the key and the rules generations of the live path in the database', () => {
  let owner: DataSource;
  let api: DataSource;
  /** The confirmation passes (null: the feature off), so the tests reach the checks after it. */
  let service: WaystoneLiveService;

  beforeAll(async () => {
    owner = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    service = new WaystoneLiveService(api, {
      required: false,
      check: async () => null,
    } as unknown as TransactionConfirmations);
  });

  afterAll(async () => {
    await api?.destroy();
    await owner?.destroy();
  });

  /** A node of this generation, checked just now. */
  const insertNode = () =>
    owner.query(
      `INSERT INTO "waystone_node_state" ("id", "status", "height", "checked_at", "rules_checked_at", "rules_version")
       SELECT 1, 'ok', 300, t."at", t."at", 3 FROM (SELECT now() AS "at") t`,
    );

  beforeEach(async () => {
    await owner.query(
      `TRUNCATE "wallet_account", "waystone_utxo", "waystone_node_state", "waystone_incoming", "waystone_grant",
         "waystone_chain_block" CASCADE`,
    );
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [ACCOUNT, OTHER]);
    await insertNode();
  });

  const registerTriple = (account = ACCOUNT, key = TRIPLE_KEY, out = TRIPLE, extra: object = {}, gate = SHARED) =>
    service.registerAddress(
      account,
      { keyType: TRIPLE_KEY_TYPE, publicKey: key, address: out.address, stableAddress: true, ...extra },
      gate,
    );
  const addUtxo = (txid: string, amount: number, script = TRIPLE_SCRIPT, height = 100, rules = 3) =>
    owner.query(`INSERT INTO "waystone_utxo" VALUES ($1, 0, $2, $3, $4, false, $5)`, [
      txid,
      script,
      amount,
      height,
      rules,
    ]);
  /** A grant of the earlier generation as the migration to generation 3 left it. */
  const earlierGrant = (status = 'confirmed', account = ACCOUNT, script = EARLIER_TRIPLE.script) =>
    owner.query(
      `INSERT INTO "waystone_grant" ("id", "wallet_account_id", "address", "script_pubkey", "status", "txid", "signed_tx",
         "height") VALUES (gen_random_uuid(), $1, $2, $3, $4, 'g1', '02', 250)`,
      [account, EARLIER_TRIPLE.address, script, status],
    );
  const grants = () =>
    owner.query(
      `SELECT "wallet_account_id" AS "account", "script_pubkey" AS "script", "status", "rules_version" AS "rules"
         FROM "waystone_grant" ORDER BY "rules_version", "created_at", "id"`,
    );
  const retired = () =>
    owner.query(
      `SELECT "wallet_account_id" AS "account", "key_type", "script_pubkey" AS "script", "stable", "funded",
         "rules_version" AS "rules" FROM "waystone_retired_address" ORDER BY "retired_at"`,
    );

  describe('POST live/address', () => {
    it('stores the triple key as the stable address with its leaf, control block and key version', async () => {
      const answer = await registerTriple();
      expect(answer).toMatchObject({
        rulesVersion: 3,
        address: TRIPLE.address,
        scriptPubKey: TRIPLE_SCRIPT,
        keyType: TRIPLE_KEY_TYPE,
      });
      expect(
        await owner.query(
          `SELECT "key_type", "public_key", "leaf_script", "control_block", "key_version", "stable", "rules_version"
             FROM "waystone_live_address"`,
        ),
      ).toEqual([
        {
          key_type: TRIPLE_KEY_TYPE,
          public_key: TRIPLE_KEY,
          leaf_script: LEAF,
          control_block: 'c2',
          key_version: 0x43,
          stable: true,
          rules_version: 3,
        },
      ]);
      // The same key again (another unlock, another device): unchanged.
      await registerTriple();
      expect(await retired()).toEqual([]);
    });

    it.each([
      ['secp521r1', 'the shared mode', SHARED],
      ['secp256k1+secp521r1', 'the shared mode', SHARED],
      ['secp521r1', 'the isolated mode', LIVE_GATE_OFF],
      ['secp256k1+secp521r1', 'the isolated mode', LIVE_GATE_OFF],
    ])('refuses the retired key type %s in %s with 400 WaystoneKeyTypeRetired', async (keyType, _mode, gate) => {
      await insertEarlierAddress(owner, ACCOUNT, EARLIER_P521);
      const { publicKey, address } = EARLIER_P521;
      expect(
        await failure(service.registerAddress(ACCOUNT, { keyType, publicKey, address, stableAddress: true }, gate)),
      ).toBe('400 WaystoneKeyTypeRetired');
      // Nothing is replaced or archived by a refusal.
      expect(await owner.query(`SELECT "script_pubkey" FROM "waystone_live_address"`)).toEqual([
        { script_pubkey: EARLIER_P521.script },
      ]);
      expect(await retired()).toEqual([]);
    });

    it('refuses a disposable registration in the shared mode with 400 WaystoneStableAddressRequired', async () => {
      for (const stableAddress of [false, undefined]) {
        expect(await failure(registerTriple(ACCOUNT, TRIPLE_KEY, TRIPLE, { stableAddress }))).toBe(
          '400 WaystoneStableAddressRequired',
        );
      }
      expect(await owner.query(`SELECT * FROM "waystone_live_address"`)).toEqual([]);
    });

    it('never replaces a stable address of this generation by another key', async () => {
      await registerTriple();
      for (const gate of [SHARED, LIVE_GATE_OFF]) {
        expect(await failure(registerTriple(ACCOUNT, TRIPLE_KEY_2, TRIPLE_2, {}, gate))).toBe(
          '409 WaystoneStableAddressLocked',
        );
      }
      expect(await owner.query(`SELECT "script_pubkey" FROM "waystone_live_address"`)).toEqual([
        { script_pubkey: TRIPLE_SCRIPT },
      ]);
    });
  });

  describe('the replacement of an address of an earlier generation', () => {
    it('replaces the stable address once, archives it, and leaves its coins and its grant behind', async () => {
      await insertEarlierAddress(owner, ACCOUNT);
      await earlierGrant();
      await addUtxo('11'.repeat(32), 10_000, EARLIER_TRIPLE.script, 250, 2);
      await owner.query(`INSERT INTO "waystone_incoming" VALUES ('g1', 0, $1, 10000, 'h', 250)`, [
        EARLIER_TRIPLE.script,
      ]);
      // Before the replacement: no live address, its coins are not counted, and its grant is history.
      const before = await service.account(ACCOUNT, null, 'shared', SHARED);
      expect(before).toMatchObject({
        rulesVersion: 3,
        address: null,
        keyType: null,
        balanceSats: 0,
        utxos: [],
        incoming: [],
      });
      expect(before.welcomeGrant).toMatchObject({
        status: 'confirmed',
        address: EARLIER_TRIPLE.address,
        confirmations: 0,
        retired: true,
        rulesVersion: 2,
      });
      expect(await failure(service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 1000 }))).toBe(
        '409 WaystoneAddressMissing',
      );
      expect(await failure(service.requestFaucet(ACCOUNT))).toBe('409 WaystoneAddressMissing');

      const answer = await registerTriple();
      expect(answer.address).toBe(TRIPLE.address);
      // The account gets the welcome grant of the new generation; the earlier one stays as it was.
      expect(answer.welcomeGrant).toMatchObject({
        status: 'pending',
        address: TRIPLE.address,
        retired: false,
        rulesVersion: 3,
      });
      expect(await grants()).toEqual([
        { account: ACCOUNT, script: EARLIER_TRIPLE.script, status: 'confirmed', rules: 2 },
        { account: ACCOUNT, script: TRIPLE_SCRIPT, status: 'pending', rules: 3 },
      ]);
      const archived = {
        account: ACCOUNT,
        key_type: TRIPLE_KEY_TYPE,
        script: EARLIER_TRIPLE.script,
        stable: true,
        funded: true,
        rules: 2,
      };
      expect(await retired()).toEqual([archived]);
      expect(await service.account(ACCOUNT, null, 'shared', SHARED)).toMatchObject({
        address: TRIPLE.address,
        balanceSats: 0,
        incoming: [],
      });
      // Again: unchanged, no second grant; another key: refused, the replacement happened once.
      await registerTriple();
      expect(await failure(registerTriple(ACCOUNT, TRIPLE_KEY_2, TRIPLE_2))).toBe('409 WaystoneStableAddressLocked');
      expect(await retired()).toEqual([archived]);
      expect(await grants()).toHaveLength(2);
      // The rows of the earlier chain stay as they were.
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_utxo"`)).toEqual([{ n: 1 }]);
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_incoming"`)).toEqual([{ n: 1 }]);
    });

    it.each([
      ['a stable address in the isolated mode', EARLIER_TRIPLE, true, LIVE_GATE_OFF, false],
      ['a disposable address in the isolated mode', EARLIER_P521, false, LIVE_GATE_OFF, false],
      ['a disposable address in the shared mode', EARLIER_HYBRID, false, SHARED, true],
    ])('replaces and archives %s as well', async (_case, output, stable, gate, stableAfter) => {
      await insertEarlierAddress(owner, ACCOUNT, output, stable);
      await registerTriple(ACCOUNT, TRIPLE_KEY, TRIPLE, {}, gate);
      expect(await retired()).toEqual([
        { account: ACCOUNT, key_type: output.keyType, script: output.script, stable, funded: false, rules: 2 },
      ]);
      expect(await owner.query(`SELECT "script_pubkey", "stable" FROM "waystone_live_address"`)).toEqual([
        { script_pubkey: TRIPLE_SCRIPT, stable: stableAfter },
      ]);
    });

    it('replaces exactly once among concurrent registrations of two keys', async () => {
      await insertEarlierAddress(owner, ACCOUNT);
      const outcome = (promise: Promise<unknown>) =>
        promise.then(
          () => 'ok',
          (error) => `${error.getStatus()} ${error.getResponse().code}`,
        );
      const answers = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          outcome(index % 2 ? registerTriple() : registerTriple(ACCOUNT, TRIPLE_KEY_2, TRIPLE_2)),
        ),
      );
      const [{ script_pubkey: winner }] = await owner.query(`SELECT "script_pubkey" FROM "waystone_live_address"`);
      const winnerIndexParity = winner === TRIPLE_SCRIPT ? 1 : 0;
      expect(answers).toEqual(
        answers.map((_, index) => (index % 2 === winnerIndexParity ? 'ok' : '409 WaystoneStableAddressLocked')),
      );
      expect(await retired()).toHaveLength(1);
      expect(await grants()).toHaveLength(1);
    });

    it('keeps an earlier image from writing its key over an address of this generation', async () => {
      await registerTriple();
      await expect(
        owner.query(
          `UPDATE "waystone_live_address" SET "key_version" = 167, "leaf_script" = 'x', "updated_at" = now()`,
        ),
      ).rejects.toThrow('CHK_waystone_live_address_rules');
      await expect(owner.query(`UPDATE "waystone_live_address" SET "key_type" = 'secp521r1'`)).rejects.toThrow(
        'CHK_waystone_live_address_rules',
      );
    });
  });

  describe('the welcome grant within the generation', () => {
    it('grants an account once to its address', async () => {
      const answer = await registerTriple();
      expect(answer.welcomeGrant).toMatchObject({ status: 'pending', address: TRIPLE.address, retired: false });
      await Promise.all(Array.from({ length: 6 }, () => registerTriple()));
      expect(await grants()).toEqual([{ account: ACCOUNT, script: TRIPLE_SCRIPT, status: 'pending', rules: 3 }]);
    });

    it('wakes the sync service once per address and grant it creates, and never otherwise', async () => {
      // Nobody listens yet (the sync service is away): the registration succeeds, the grant waits as pending.
      expect((await registerTriple(OTHER, TRIPLE_KEY_2, TRIPLE_2)).welcomeGrant).toMatchObject({ status: 'pending' });
      const listener = new Client({ connectionString: testDatabaseUrl() });
      const heard: string[] = [];
      listener.on('notification', (message) => heard.push(message.payload || message.channel));
      await listener.connect();
      try {
        await listener.query(`LISTEN ${WAYSTONE_WORK_CHANNEL}`);
        await listener.query('LISTEN live_triple_spec_end');
        await registerTriple();
        // The same address again and a refused registration create nothing; an account without the grant only an address.
        await Promise.all(Array.from({ length: 6 }, () => registerTriple()));
        expect(await failure(registerTriple(ACCOUNT, TRIPLE_KEY_2, TRIPLE_2))).toBe('409 WaystoneStableAddressLocked');
        const without = '00000000-0000-4000-8000-00000000d00e';
        await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [without]);
        await registerTriple(without, TRIPLE_KEY, TRIPLE, {}, { stable: true, grant: false });
        // Notifications arrive in the order of the commits, so none of the calls above can follow this one.
        await owner.query(`SELECT pg_notify('live_triple_spec_end', '')`);
        await pollUntil(() => heard.includes('live_triple_spec_end'));
        const [{ id }] = await owner.query(`SELECT "id" FROM "waystone_grant" WHERE "wallet_account_id" = $1`, [
          ACCOUNT,
        ]);
        expect(heard).toEqual([
          workPayload('address', TRIPLE_SCRIPT),
          workPayload('grant', id),
          workPayload('address', TRIPLE_SCRIPT),
          'live_triple_spec_end',
        ]);
      } finally {
        await listener.end();
      }
      expect(await grants()).toHaveLength(2);
    });

    it.each(['failed', 'confirmed'])('grants an account whose earlier grant ended as %s, once', async (status) => {
      await insertEarlierAddress(owner, ACCOUNT);
      await earlierGrant(status);
      await registerTriple();
      await owner.query(
        `UPDATE "waystone_grant" SET "status" = 'confirmed', "txid" = 'g2', "signed_tx" = '02', "height" = 290
          WHERE "rules_version" = 3`,
      );
      expect((await registerTriple()).welcomeGrant).toMatchObject({ status: 'confirmed', confirmations: 11 });
      expect(await grants()).toEqual([
        { account: ACCOUNT, script: EARLIER_TRIPLE.script, status, rules: 2 },
        { account: ACCOUNT, script: TRIPLE_SCRIPT, status: 'confirmed', rules: 3 },
      ]);
    });

    it('makes one grant per address: two accounts of one seed are one wallet', async () => {
      expect((await registerTriple(ACCOUNT)).welcomeGrant).toMatchObject({ status: 'pending' });
      expect((await registerTriple(OTHER)).welcomeGrant).toBeNull();
      expect(await grants()).toHaveLength(1);
    });

    it('grants an account older than the grant once, at its first registration of the triple address', async () => {
      const old = '00000000-0000-4000-8000-00000000d00f';
      await owner.query(
        `INSERT INTO "wallet_account" ("id", "created_at") SELECT $1, "accounts_since" - interval '1 year'
           FROM "waystone_grant_state"`,
        [old],
      );
      expect((await registerTriple(old)).welcomeGrant).toMatchObject({ status: 'pending', address: TRIPLE.address });
      await Promise.all(Array.from({ length: 4 }, () => registerTriple(old)));
      expect(await grants()).toEqual([{ account: old, script: TRIPLE_SCRIPT, status: 'pending', rules: 3 }]);
    });

    it('answers a grant that waits as pending and then queued, with no reason, at every registration and reload', async () => {
      const answers = async () => [
        (await registerTriple()).welcomeGrant,
        (await service.account(ACCOUNT, null, 'shared', SHARED)).welcomeGrant,
      ];
      const waiting = {
        status: 'pending',
        amountSats: 10_000,
        address: TRIPLE.address,
        txid: null,
        height: null,
        confirmations: 0,
        reason: null,
        retired: false,
        rulesVersion: 3,
      };
      // However long it waits for its turn: the reserve, the hourly limit and the blocks change nothing here.
      expect(await answers()).toEqual([waiting, waiting]);
      await owner.query(`UPDATE "waystone_grant" SET "created_at" = now() - interval '7 days'`);
      expect(await answers()).toEqual([waiting, waiting]);
      const txid = 'ab'.repeat(32);
      await owner.query(`UPDATE "waystone_grant" SET "status" = 'queued', "txid" = $1, "signed_tx" = '02'`, [txid]);
      const queued = { ...waiting, status: 'queued', txid };
      expect(await answers()).toEqual([queued, queued]);
      // Its coins count only once a block holds them.
      expect(await service.account(ACCOUNT, null, 'shared', SHARED)).toMatchObject({ balanceSats: 0, incoming: [] });
      expect(await grants()).toHaveLength(1);
    });

    it('answers a registration at once while a run of the sync service holds the changed grant', async () => {
      await registerTriple();
      const sync = owner.createQueryRunner();
      await sync.connect();
      await sync.startTransaction();
      // The database itself ends a statement that waits for a lock of the run, so a registration that waits fails here.
      const impatient = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE, '-c lock_timeout=100') });
      try {
        await impatient.initialize();
        await sync.query(`UPDATE "waystone_grant" SET "status" = 'queued', "txid" = 'g7', "signed_tx" = '02'`);
        const registering = new WaystoneLiveService(impatient, {
          required: false,
          check: async () => null,
        } as unknown as TransactionConfirmations);
        const request = {
          keyType: TRIPLE_KEY_TYPE,
          publicKey: TRIPLE_KEY,
          address: TRIPLE.address,
          stableAddress: true,
        } as const;
        // The run is not committed yet, so the answer still says pending.
        expect(await registering.registerAddress(ACCOUNT, request, SHARED)).toMatchObject({
          welcomeGrant: { status: 'pending', address: TRIPLE.address },
        });
        // The bound works: a statement that does wait for the run is ended by it.
        await expect(
          impatient.query(
            `INSERT INTO "waystone_grant" ("id", "wallet_account_id", "address", "script_pubkey", "rules_version")
             VALUES (gen_random_uuid(), $1, $2, $3, 3) ON CONFLICT DO NOTHING`,
            [ACCOUNT, TRIPLE.address, TRIPLE_SCRIPT],
          ),
        ).rejects.toThrow(/lock timeout/);
      } finally {
        await sync.rollbackTransaction();
        await sync.release();
        await impatient.destroy();
      }
      expect(await grants()).toHaveLength(1);
    });
  });

  describe('POST live/prepare and live/submit', () => {
    it('prepares with its key version, control block and the fee of the exact size, and queues the exact witness', async () => {
      await registerTriple();
      await addUtxo('22'.repeat(32), 50_000);
      const prepared = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 10_000 });
      expect(prepared).toMatchObject({
        rulesVersion: 3,
        keyVersion: 0x43,
        hashType: 1,
        feeSats: tripleVsize(1, 2),
        changeSats: 50_000 - 10_000 - 1670,
        inputs: [{ index: 0, leafScript: LEAF, controlBlock: 'c2' }],
        prevouts: [{ amountSats: 50_000, scriptPubKey: TRIPLE_SCRIPT }],
      });
      const signedTx = signed(prepared.unsignedTx, tripleWitness(prepared));
      expect(await service.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx }, 'k', SHARED)).toMatchObject({
        status: 'queued',
        txid: waystoneTxid(prepared.unsignedTx),
      });
      expect(
        await owner.query(`SELECT "fee_sats", "rules_version" FROM "waystone_prepare" WHERE "id" = $1`, [
          prepared.prepareId,
        ]),
      ).toEqual([{ fee_sats: '1670', rules_version: 3 }]);
    });

    it('never offers an output of the earlier chain, also at the same outpoint and script', async () => {
      await registerTriple();
      await addUtxo('22'.repeat(32), 50_000, TRIPLE_SCRIPT, 100, 2);
      await addUtxo('22'.repeat(32), 4000, TRIPLE_SCRIPT, 100, 3);
      expect((await service.account(ACCOUNT, null)).balanceSats).toBe(4000);
      expect(await failure(service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 10_000 }))).toBe(
        '422 WaystoneInsufficientFunds',
      );
    });

    it('spends at most eight inputs with the fee of eight full witnesses and takes the full-size payment', async () => {
      await registerTriple();
      for (let n = 0; n < 9; n++) {
        await addUtxo(`${n}${n}`.repeat(32), 3000);
      }
      const prepared = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 10_000 });
      expect(prepared.inputs).toHaveLength(8);
      expect(prepared.feeSats).toBe(12_685);
      expect(prepared.changeSats).toBe(24_000 - 10_000 - 12_685);
      const signedTx = signed(prepared.unsignedTx, tripleWitness(prepared));
      expect(signedTx.length / 2).toBeLessThan(100_000);
      expect(await service.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx }, 'k', SHARED)).toMatchObject({
        status: 'queued',
      });
      // Eight inputs at most: more coins of 3000 sats cannot pay more than their fee allows.
      await owner.query(`TRUNCATE "waystone_prepare" CASCADE`);
      expect(await failure(service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 12_000 }))).toBe(
        '422 WaystoneInsufficientFunds',
      );
    });

    it('answers 409 when a held coin alone would pay, with the fee of the inputs actually needed', async () => {
      await registerTriple();
      await addUtxo('70'.repeat(32), 12_000);
      for (let n = 1; n <= 7; n++) {
        await addUtxo(`7${n}`.repeat(32), 500);
      }
      // The first payment holds the coin of 12000 (10000 + 1670 fit).
      const first = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 10_000 });
      expect(first.inputs).toHaveLength(1);
      // The seven free coins cannot pay; the held coin alone could, with the fee of one input (not of eight).
      expect(await failure(service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 10_000 }))).toBe(
        '409 WaystoneUtxoLocked',
      );
    });

    it('refuses a witness of another form in the isolated mode too', async () => {
      await registerTriple(ACCOUNT, TRIPLE_KEY, TRIPLE, { stableAddress: false }, LIVE_GATE_OFF);
      await addUtxo('22'.repeat(32), 50_000);
      const prepared = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 10_000 });
      for (const witness of [
        ['ab'.repeat(133), LEAF, 'c2'],
        [TRIPLE_SIG, LEAF, 'c3'],
        [TRIPLE_SIG, `4c93${TRIPLE_KEY_2}ac`, 'c2'],
        [TRIPLE_SIG, LEAF],
        [TRIPLE_SIG, LEAF, 'c2', '50'],
      ]) {
        const signedTx = signed(prepared.unsignedTx, () => witness);
        expect(await failure(service.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx }))).toBe(
          '400 WaystoneWitnessInvalid',
        );
      }
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_payment"`)).toEqual([{ n: 0 }]);
    });
  });

  describe('stale prepares', () => {
    // `null` leaves the environment unset.
    const config = (mode: string, environment: string | null = 'loc') =>
      ({
        get: (key: string) => ({ WAYSTONE_REGTEST_MODE: mode, ENVIRONMENT: environment ?? undefined })[key],
      }) as never;

    it('never lets a prepare of the earlier generation reach the queue or the confirmation, in any mode', async () => {
      const targets = new WaystoneConfirmationTargets(api, config('shared'), featuresWith({}));
      await registerTriple();
      await addUtxo('33'.repeat(32), 50_000);
      await addUtxo('34'.repeat(32), 50_000);
      // Two open prepares; both are then rows of the earlier generation, the second one with its payment.
      const open = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 10_000 });
      const used = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 10_000 });
      const submit = (prepared: typeof open, gate: LiveGate) =>
        service.submit(
          ACCOUNT,
          { prepareId: prepared.prepareId, signedTx: signed(prepared.unsignedTx, tripleWitness(prepared)) },
          'k',
          gate,
        );
      await submit(used, SHARED);
      await owner.query(`UPDATE "waystone_prepare" SET "rules_version" = 2`);
      await owner.query(
        `UPDATE "waystone_payment" SET "rules_version" = 2, "status" = 'confirmed', "block_hash" = 'h', "height" = 299`,
      );
      for (const gate of [SHARED, LIVE_GATE_OFF]) {
        expect(await failure(submit(open, gate))).toBe('409 WaystonePrepareStale');
        // The one with a payment is a repeat, as always.
        expect(await failure(submit(used, gate))).toBe('409 WaystonePrepareUsed');
      }
      expect(await targets.find(ACCOUNT, 'BitcoinRegtest', open.prepareId)).toBeNull();
      expect(await failure(targets.find(ACCOUNT, 'BitcoinRegtest', used.prepareId))).toBe(
        '409 PrepareAlreadySubmitted',
      );
      // The earlier payment stays in the history: its height is one of another chain, so it has no confirmations.
      expect((await service.account(ACCOUNT, null, 'shared', SHARED)).payments).toEqual([
        expect.objectContaining({
          status: 'confirmed',
          txid: waystoneTxid(used.unsignedTx),
          height: 299,
          confirmations: 0,
          rulesVersion: 2,
        }),
      ]);
    });

    it('refuses a prepare that becomes stale between the first check and the locks of submit', async () => {
      await registerTriple();
      await addUtxo('22'.repeat(32), 50_000);
      const prepared = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 10_000 });
      const signedTx = signed(prepared.unsignedTx, tripleWitness(prepared));
      const internal = service as unknown as { stableConfirmation: (...args: unknown[]) => Promise<unknown> };
      const original = internal.stableConfirmation.bind(service);
      const spy = jest.spyOn(internal, 'stableConfirmation').mockImplementationOnce(async (...args: unknown[]) => {
        const result = await original(...args);
        await owner.query(`UPDATE "waystone_live_address" SET "leaf_script" = 'changed'`);
        return result;
      });
      try {
        expect(await failure(service.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx }, 'k', SHARED))).toBe(
          '409 WaystonePrepareStale',
        );
      } finally {
        spy.mockRestore();
      }
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_payment"`)).toEqual([{ n: 0 }]);
    });

    it('finds the confirmation target only for a stable prepare of the account in the shared mode', async () => {
      const targets = new WaystoneConfirmationTargets(api, config('shared'), featuresWith({}));
      await registerTriple();
      await addUtxo('22'.repeat(32), 50_000);
      const prepared = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 10_000 });
      const txid = waystoneTxid(prepared.unsignedTx);
      expect(await targets.find(ACCOUNT, 'BitcoinRegtest', prepared.prepareId)).toEqual({
        blockchain: 'BitcoinRegtest',
        prepareId: prepared.prepareId,
        txid,
      });
      // Another label, another account, no UUID, an unknown id: no target.
      expect(await targets.find(ACCOUNT, 'BitcoinTestnet4', prepared.prepareId)).toBeNull();
      expect(await targets.find(OTHER, 'BitcoinRegtest', prepared.prepareId)).toBeNull();
      expect(await targets.find(ACCOUNT, 'BitcoinRegtest', 'p')).toBeNull();
      expect(await targets.find(ACCOUNT, 'BitcoinRegtest', '00000000-0000-4000-8000-00000000eeee')).toBeNull();
      // The shared mode runs on Staging and Production too: the same target there.
      for (const environment of ['stg', 'prd']) {
        const there = new WaystoneConfirmationTargets(api, config('shared', environment), featuresWith({}));
        expect(await there.find(ACCOUNT, 'BitcoinRegtest', prepared.prepareId)).toMatchObject({ txid });
      }
      // An unset or unknown environment is none of the shared mode: never a target.
      for (const environment of [null, '', 'test']) {
        const nowhere = new WaystoneConfirmationTargets(api, config('shared', environment), featuresWith({}));
        expect(await nowhere.find(ACCOUNT, 'BitcoinRegtest', prepared.prepareId)).toBeNull();
      }
      // Outside the shared mode, or with the switch off: never a target.
      for (const off of [
        new WaystoneConfirmationTargets(api, config('isolated'), featuresWith({})),
        new WaystoneConfirmationTargets(api, config('shared'), featuresWith({ waystoneRegtest: false })),
      ]) {
        expect(await off.find(ACCOUNT, 'BitcoinRegtest', prepared.prepareId)).toBeNull();
      }
      // A prepare that spends an address some account holds as stable now is a target; one that spends none is not.
      await owner.query(`UPDATE "waystone_prepare" SET "stable" = false`);
      expect(await targets.find(ACCOUNT, 'BitcoinRegtest', prepared.prepareId)).toMatchObject({ txid });
      await owner.query(`UPDATE "waystone_live_address" SET "stable" = false`);
      expect(await targets.find(ACCOUNT, 'BitcoinRegtest', prepared.prepareId)).toBeNull();
      // A stable address of the same script from an earlier generation is one of another chain: it makes no target.
      await insertEarlierAddress(owner, OTHER, { ...EARLIER_TRIPLE, script: TRIPLE_SCRIPT });
      expect(await targets.find(ACCOUNT, 'BitcoinRegtest', prepared.prepareId)).toBeNull();
    });

    it('judges the stable address with its generation: an earlier one of the same script blocks and marks nothing', async () => {
      await insertEarlierAddress(owner, OTHER, { ...EARLIER_TRIPLE, script: TRIPLE_SCRIPT });
      const disposable = () => registerTriple(ACCOUNT, TRIPLE_KEY, TRIPLE, { stableAddress: false }, LIVE_GATE_OFF);
      expect(await disposable()).toMatchObject({ address: TRIPLE.address });
      await addUtxo('22'.repeat(32), 50_000);
      await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 10_000 });
      expect(await owner.query(`SELECT "stable" FROM "waystone_prepare"`)).toEqual([{ stable: false }]);
      // One of this generation does.
      await registerTriple(OTHER);
      expect(await failure(disposable())).toBe('409 WaystoneStableAddressLocked');
    });
  });

  describe('the account answer of the shared mode', () => {
    it('answers no address for an account without one', async () => {
      expect(await service.account(ACCOUNT, null, 'shared', SHARED)).toMatchObject({
        address: null,
        balanceSats: 0,
        welcomeGrant: null,
      });
    });

    it('counts only the coins of the address on this chain and marks the grant kind only for its own script', async () => {
      await registerTriple();
      await owner.query(
        `UPDATE "waystone_grant" SET "status" = 'confirmed', "txid" = 'g3', "signed_tx" = '02', "height" = 290`,
      );
      await addUtxo('44'.repeat(32), 10_000);
      await addUtxo('45'.repeat(32), 7_000, TRIPLE_SCRIPT, 100, 2);
      await owner.query(
        `INSERT INTO "waystone_incoming" VALUES ('g3', 0, $1, 10000, 'h', 290, 3), ('g3', 1, $2, 7000, 'h', 290, 3),
           ('g3', 0, $1, 7000, 'h', 295, 2)`,
        [TRIPLE_SCRIPT, EARLIER_TRIPLE.script],
      );
      const answer = await service.account(ACCOUNT, null, 'shared', SHARED);
      expect(answer.balanceSats).toBe(10_000);
      expect(answer.incoming).toEqual([
        expect.objectContaining({ txid: 'g3', vout: 0, amountSats: 10_000, kind: 'welcomeGrant' }),
      ]);
      expect(answer.welcomeGrant).toMatchObject({ status: 'confirmed', retired: false, confirmations: 11 });
    });
  });

  /** The functions of the migration 1799561400000-WaystoneAddressScan, two of which are its triggers as well. */
  const ADDRESS_SCAN_NAMES = [...ADDRESS_SCAN_FUNCTIONS, ...ADDRESS_SCAN_TRIGGER_FUNCTIONS].map(
    (name) => name.split('(')[0],
  );

  /** The triggers and functions of the live account events of migration 1799561961000 that exist now (none of a later one). */
  const events = async () => ({
    triggers: (
      await owner.query(
        `SELECT c.relname AS "table", t.tgname AS "name" FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
          WHERE t.tgname LIKE 'waystone%' AND t.tgname NOT LIKE 'waystone\\_portfolio\\_%' AND t.tgname <> ALL($1::text[])`,
        [ADDRESS_SCAN_NAMES],
      )
    )
      .map((row: { table: string; name: string }) => `${row.table} ${row.name}`)
      .sort(),
    functions: (
      await owner.query(
        `SELECT p.proname AS "name", p.prosecdef AS "definer", has_function_privilege('${SYNC_ROLE}', p.oid, 'EXECUTE') AS "open"
           FROM pg_proc p WHERE p.proname LIKE 'waystone%' AND p.proname NOT LIKE 'waystone\\_portfolio\\_%'
             AND p.proname <> ALL($1::text[]) ORDER BY p.proname`,
        [ADDRESS_SCAN_NAMES],
      )
    ).map((row: { name: string; definer: boolean; open: boolean }) => [row.name, row.definer, row.open]),
  });

  describe('the live account events (README, "Live events")', () => {
    let sync: DataSource;
    let listener: Client;
    let received: string[] = [];
    let marks = 0;

    beforeAll(async () => {
      sync = new DataSource({ type: 'postgres', url: roleUrl(SYNC_ROLE) });
      await sync.initialize();
      listener = new Client({ connectionString: testDatabaseUrl() });
      await listener.connect();
      listener.on('notification', ({ channel, payload }) =>
        channel === 'waystone_test_mark' ? marks++ : received.push(payload ?? ''),
      );
      await listener.query('LISTEN "wallet_account_changed"');
      await listener.query('LISTEN "waystone_test_mark"');
    });

    afterAll(async () => {
      await listener?.end();
      await sync?.destroy();
    });

    /** Until everything committed so far has arrived: notifications come in the order of the commits. */
    async function settle(): Promise<void> {
      const mark = marks + 1;
      await listener.query(`SELECT pg_notify('waystone_test_mark', '')`);
      await pollUntil(() => marks >= mark);
    }

    /** The events of `write`, sorted. */
    async function told(write: () => Promise<unknown>): Promise<string[]> {
      await settle();
      received = [];
      await write();
      await settle();
      return [...received].sort();
    }

    const own = [`${ACCOUNT}:chain`];

    it('has its triggers and functions, none of which a role may call', async () => {
      expect(await events()).toEqual({
        triggers: WAYSTONE_EVENT_TRIGGERS.map((pair) => pair.join(' ')).sort(),
        functions: [...WAYSTONE_EVENT_FUNCTIONS]
          .sort()
          .map((name) => [name, name !== 'waystone_account_row_changed', false]),
      });
    });

    it('tells the account of a new address, its grant, a faucet request and a payment', async () => {
      // One transaction with the same payload is one event.
      expect(await told(() => registerTriple())).toEqual(own);
      expect(await told(() => registerTriple())).toEqual([]);
      expect(await told(() => service.requestFaucet(ACCOUNT))).toEqual(own);
      await addUtxo('aa'.repeat(32), 50_000);
      const prepared = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 10_000 });
      const signedTx = signed(prepared.unsignedTx, tripleWitness(prepared));
      expect(
        await told(() => service.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx }, 'k', SHARED)),
      ).toEqual(own);
      // What the sync service records of them, as its role: a change the wallet shows, never the bookkeeping.
      for (const [table, shown, hidden] of [
        [
          'waystone_payment',
          `"status" = 'confirmed', "block_hash" = 'h', "height" = 301`,
          `"submitted_at" = now(), "queue_checked_at" = now()`,
        ],
        ['waystone_grant', `"status" = 'failed', "reason" = 'no'`, `"queue_checked_at" = now()`],
        ['waystone_faucet_request', `"status" = 'failed', "reason" = 'no'`, `"attempt_height" = 300`],
      ]) {
        expect([table, await told(() => sync.query(`UPDATE "${table}" SET ${hidden}, "updated_at" = now()`))]).toEqual([
          table,
          [],
        ]);
        expect([table, await told(() => sync.query(`UPDATE "${table}" SET ${shown}`))]).toEqual([table, own]);
      }
    });

    it('tells every account of an address about its outputs, written by a role that may not read whose it is', async () => {
      await registerTriple();
      await registerTriple(OTHER);
      const both = [`${ACCOUNT}:chain`, `${OTHER}:chain`];
      await expect(sync.query(`SELECT "wallet_account_id" FROM "waystone_live_address"`)).rejects.toThrow(
        'permission denied',
      );
      const scan = (amountSats: number, scriptPubKey = TRIPLE_SCRIPT) =>
        sync.transaction((tx) =>
          storeUtxos(tx as unknown as Queryable, [
            { txid: 'aa'.repeat(32), vout: 0, scriptPubKey, amountSats, height: 300, coinbase: false },
          ]),
        );
      expect(await told(() => scan(50_000))).toEqual(both);
      // The same scan again writes nothing.
      expect(await told(() => scan(50_000))).toEqual([]);
      expect(await told(() => scan(60_000))).toEqual(both);
      expect(await owner.query(`SELECT "amount_sats" FROM "waystone_utxo"`)).toEqual([{ amount_sats: '60000' }]);
      expect(await told(() => sync.transaction((tx) => storeUtxos(tx as unknown as Queryable, [])))).toEqual(both);
      expect(await told(() => scan(50_000, `5220${'00'.repeat(32)}`))).toEqual([]);
      expect(
        await told(() =>
          sync.query(`INSERT INTO "waystone_incoming" VALUES ('i', 0, '${TRIPLE_SCRIPT}', 1, 'h', 300, 3)`),
        ),
      ).toEqual(both);
      // An output of the earlier chain at the same script is none of the address.
      expect(
        await told(() =>
          sync.query(`INSERT INTO "waystone_incoming" VALUES ('i', 0, '${TRIPLE_SCRIPT}', 1, 'h', 300, 2)`),
        ),
      ).toEqual([]);
    });

    const every = ['*:chain'];
    const state = (set: string) => sync.query(`UPDATE "waystone_node_state" SET ${set}`);
    const checked = `"checked_at" = now(), "rules_checked_at" = now()`;

    it('tells the accounts with an address about the height, and every stream when the node goes or returns', async () => {
      await registerTriple();
      expect(await told(() => state(checked))).toEqual([]);
      expect(await told(() => state(`"height" = 301, ${checked}`))).toEqual(own);
      expect(await told(() => state(`"status" = 'unavailable', ${checked}`))).toEqual(every);
      expect(await told(() => state(`"height" = 302, ${checked}`))).toEqual(own);
      expect(await told(() => state(checked))).toEqual([]);
      expect(await told(() => state(`"status" = 'ok', ${checked}`))).toEqual(every);
      // Without a check for more than a minute every write was refused; the first check ends that.
      const old = `now() - interval '61 seconds'`;
      await owner.query(`UPDATE "waystone_node_state" SET "checked_at" = ${old}, "rules_checked_at" = ${old}`);
      expect(await told(() => state(checked))).toEqual(every);
      // A check of an earlier sync service is none of this generation.
      expect(await told(() => state(`"checked_at" = now()`))).toEqual(every);
      expect(await told(() => state(checked))).toEqual(every);
      await owner.query(`DELETE FROM "waystone_node_state"`);
      expect(await told(insertNode)).toEqual(every);
    });

    it('tells every stream of every outage and every return, however many follow each other', async () => {
      await registerTriple();
      for (let outage = 0; outage < 4; outage++) {
        for (const status of ['unavailable', 'ok']) {
          expect(await told(() => state(`"status" = '${status}', ${checked}`))).toEqual(every);
          expect(await told(() => state(checked))).toEqual([]);
        }
      }
    });

    it.each([
      ['a new wallet', async () => undefined],
      ['a wallet with an address of the earlier generation', () => insertEarlierAddress(owner, ACCOUNT)],
    ])('tells %s that the node is back, whose registration it refused meanwhile', async (_case, before) => {
      await before();
      await state(`"status" = 'unavailable', ${checked}`);
      expect(await failure(registerTriple())).toBe('503 WaystoneNodeUnavailable');
      // Without an address of this generation nothing but the return of the node reaches it.
      expect(await told(() => state(`"height" = 301, ${checked}`))).toEqual([]);
      expect(await told(() => state(`"status" = 'ok', ${checked}`))).toEqual(every);
      expect(await registerTriple()).toMatchObject({ address: TRIPLE.address });
    });

    it('sends nothing for a write that rolls back', async () => {
      await registerTriple();
      const aborted = () =>
        sync
          .transaction(async (tx) => {
            await tx.query(`UPDATE "waystone_node_state" SET "height" = 999`);
            throw new Error('abort');
          })
          .catch(() => undefined);
      expect(await told(aborted)).toEqual([]);
    });
  });

  /** Runs a test on the schema before migration 1799561961000 and brings the schema back afterwards. */
  async function beforeRules(test: (up: () => Promise<void>) => Promise<void>): Promise<void> {
    const rules = new WaystoneRulesVersion1799561961000();
    // A later migration on the same tables goes down first and comes back last.
    const portfolio = new WaystonePortfolio1799581500000();
    const runner = owner.createQueryRunner();
    let down = false;
    const up = async () => {
      await rules.up(runner);
      down = false;
    };
    try {
      await owner.query(`DELETE FROM "waystone_node_state"`);
      // In a transaction, as the runner of the migrations has it: both ways lock its tables.
      await runner.startTransaction();
      await portfolio.down(runner);
      await runner.commitTransaction();
      await rules.down(runner);
      down = true;
      await test(up);
      if (down) {
        await up();
      }
      await runner.startTransaction();
      await portfolio.up(runner);
      await runner.commitTransaction();
    } finally {
      await runner.release();
    }
  }

  describe('the migration 1799561961000-WaystoneRulesVersion on active data of the earlier generation', () => {
    const PREPARES = ['00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000a2'];

    /** What the earlier generation left behind: one row or more in every table, open and settled ones. */
    async function earlierData(): Promise<void> {
      await insertEarlierAddress(owner, ACCOUNT);
      await insertEarlierAddress(owner, OTHER, EARLIER_HYBRID);
      for (const id of PREPARES) {
        await owner.query(
          `INSERT INTO "waystone_prepare" ("id", "wallet_account_id", "unsigned_tx", "leaf_script", "control_block",
             "amount_sats", "fee_sats", "change_sats", "expires_at") VALUES ($1, $2, '00', 'l', 'c3', 1, 1, 0, now())`,
          [id, ACCOUNT],
        );
      }
      await owner.query(
        `INSERT INTO "waystone_payment" ("id", "prepare_id", "wallet_account_id", "txid", "signed_tx", "status",
           "block_hash", "height")
         VALUES ($1, $1, $3, 'p1', '02', 'queued', NULL, NULL), ($2, $2, $3, 'p2', '02', 'confirmed', 'h9', 9)`,
        [...PREPARES, ACCOUNT],
      );
      await owner.query(
        `INSERT INTO "waystone_grant" ("id", "wallet_account_id", "address", "script_pubkey", "status", "txid",
           "signed_tx", "block_hash", "height")
         VALUES (gen_random_uuid(), $1, 'a1', 's1', 'pending', NULL, NULL, NULL, NULL),
                (gen_random_uuid(), $2, 'a2', 's2', 'queued', 'q1', '02', NULL, NULL),
                (gen_random_uuid(), NULL, 'a3', 's3', 'confirmed', 'q2', '02', 'h9', 9)`,
        [ACCOUNT, OTHER],
      );
      await owner.query(
        `INSERT INTO "waystone_faucet_request" ("id", "wallet_account_id", "address", "status", "txid", "block_hash",
           "height")
         VALUES (gen_random_uuid(), $1, 'q', 'queued', NULL, NULL, NULL),
                (gen_random_uuid(), $1, 'p', 'paid', 't', 'h9', 9)`,
        [ACCOUNT],
      );
      await owner.query(`INSERT INTO "waystone_chain_block" ("height", "hash") VALUES (9, 'h9')`);
      await owner.query(`INSERT INTO "waystone_utxo" VALUES ('p2', 0, 's', 1, 9, false)`);
      await owner.query(`INSERT INTO "waystone_incoming" VALUES ('p2', 0, 's', 1, 'h9', 9)`);
      await owner.query(`INSERT INTO "waystone_node_state" ("id", "status", "height") VALUES (1, 'ok', 9)`);
    }

    const TABLES = [
      'waystone_live_address',
      'waystone_faucet_request',
      'waystone_prepare',
      'waystone_payment',
      'waystone_grant',
      'waystone_chain_block',
      'waystone_utxo',
      'waystone_incoming',
      'waystone_node_state',
    ];

    it('keeps every row as one of generation 2 and ends the open payments, grants and faucet requests', async () => {
      await beforeRules(async (up) => {
        await earlierData();
        const count = async (extra = '') =>
          Promise.all(
            TABLES.map(async (table) => [
              table,
              (await owner.query(`SELECT count(*)::int AS "n" FROM "${table}" ${extra}`))[0].n,
            ]),
          );
        const before = await count();
        await up();
        expect(await count()).toEqual(before);
        expect(await count(`WHERE "rules_version" = 2`)).toEqual(before);
        expect(
          await owner.query(`SELECT "txid", "status", "reason", "height" FROM "waystone_payment" ORDER BY "txid"`),
        ).toEqual([
          { txid: 'p1', status: 'rejected', reason: ENDED, height: null },
          { txid: 'p2', status: 'confirmed', reason: null, height: 9 },
        ]);
        expect(
          await owner.query(`SELECT "address", "status", "reason", "txid" FROM "waystone_grant" ORDER BY "address"`),
        ).toEqual([
          { address: 'a1', status: 'failed', reason: ENDED, txid: null },
          { address: 'a2', status: 'failed', reason: ENDED, txid: 'q1' },
          { address: 'a3', status: 'confirmed', reason: null, txid: 'q2' },
        ]);
        expect(
          await owner.query(`SELECT "address", "status", "reason" FROM "waystone_faucet_request" ORDER BY "address"`),
        ).toEqual([
          { address: 'p', status: 'paid', reason: null },
          { address: 'q', status: 'failed', reason: ENDED },
        ]);
        // The check of the earlier sync service counts no more until the new one has checked its node.
        expect(await service.nodeState()).toMatchObject({ status: 'unavailable' });
        // A row an earlier image still writes is one of the earlier generation.
        await owner.query(
          `INSERT INTO "waystone_faucet_request" ("id", "wallet_account_id", "address") VALUES (gen_random_uuid(), $1, 'z')`,
          [ACCOUNT],
        );
        expect(
          await owner.query(`SELECT "rules_version" FROM "waystone_faucet_request" WHERE "address" = 'z'`),
        ).toEqual([{ rules_version: 2 }]);
      });
    });

    it('keeps heights and outpoints unique within a generation only', async () => {
      await beforeRules(async (up) => {
        await earlierData();
        await up();
        await owner.query(`INSERT INTO "waystone_chain_block" ("height", "hash", "rules_version") VALUES (9, 'n9', 3)`);
        await owner.query(`INSERT INTO "waystone_utxo" VALUES ('p2', 0, 's', 1, 9, false, 3)`);
        await owner.query(`INSERT INTO "waystone_incoming" VALUES ('p2', 0, 's', 1, 'n9', 9, 3)`);
        for (const [table, values] of [
          ['waystone_chain_block', `("height", "hash", "rules_version") VALUES (9, 'x', 3)`],
          ['waystone_utxo', `VALUES ('p2', 0, 's', 1, 9, false, 3)`],
          ['waystone_incoming', `VALUES ('p2', 0, 's', 1, 'n9', 9, 3)`],
        ]) {
          await expect(owner.query(`INSERT INTO "${table}" ${values}`)).rejects.toThrow(`PK_${table}`);
        }
        // The block of a payout belongs to one faucet request of this generation; the earlier rows stay as they are.
        const paid = (rules: number) =>
          owner.query(
            `INSERT INTO "waystone_faucet_request" ("id", "wallet_account_id", "address", "status", "block_hash",
               "rules_version") VALUES (gen_random_uuid(), $1, 'p', 'paid', 'h9', $2)`,
            [ACCOUNT, rules],
          );
        await paid(2);
        await paid(3);
        await expect(paid(3)).rejects.toThrow('UQ_waystone_faucet_request_block');
      });
    });

    it('goes down while only rows of the earlier generation exist, keeps what it ended, and goes up again', async () => {
      await beforeRules(async (up) => {
        await earlierData();
        await up();
        const runner = owner.createQueryRunner();
        try {
          await new WaystoneRulesVersion1799561961000().down(runner);
          expect(await events()).toEqual({ triggers: [], functions: [] });
          expect(await owner.query(`SELECT "status" FROM "waystone_payment" ORDER BY "txid"`)).toEqual([
            { status: 'rejected' },
            { status: 'confirmed' },
          ]);
          expect(
            await owner.query(
              `SELECT count(*)::int AS "n" FROM information_schema.columns
                WHERE "table_name" LIKE 'waystone%' AND "column_name" IN
                  ('rules_version', 'rules_checked_at', 'attempt_hash', 'linked_hash', 'linked_height')`,
            ),
          ).toEqual([{ n: 0 }]);
        } finally {
          await runner.release();
        }
        await up();
      });
    });

    it('goes down after a check of the node, whose state an earlier image then finds unavailable', async () => {
      await beforeRules(async (up) => {
        await up();
        await insertNode();
        const runner = owner.createQueryRunner();
        try {
          await new WaystoneRulesVersion1799561961000().down(runner);
        } finally {
          await runner.release();
        }
        expect(await owner.query(`SELECT "id", "status", "height", "reason" FROM "waystone_node_state"`)).toEqual([
          {
            id: 1,
            status: 'unavailable',
            height: null,
            reason: 'not checked since the return to the earlier rules generation',
          },
        ]);
        await up();
      });
    });

    it.each([
      ['waystone_live_address', () => registerTriple(ACCOUNT, TRIPLE_KEY, TRIPLE, {}, LIVE_GATE_OFF)],
      [
        'waystone_chain_block',
        () => owner.query(`INSERT INTO "waystone_chain_block" ("height", "hash", "rules_version") VALUES (1, 'h1', 3)`),
      ],
    ])('refuses to go down while %s has a row of generation 3, before it changes anything', async (table, fill) => {
      await fill();
      const runner = owner.createQueryRunner();
      try {
        await expect(new WaystoneRulesVersion1799561961000().down(runner)).rejects.toThrow(
          `${table}: a row of rules generation 3 exists`,
        );
      } finally {
        await runner.release();
      }
      // The state of the node is reset only once nothing refuses any more.
      expect(await service.nodeState()).toEqual({ status: 'ok', height: 300 });
      // Its own tables keep the column. So do the two of the later migration of the portfolio, which this one neither
      // checks nor changes: that migration goes down before it and drops them (`beforeRules`).
      const tables = await owner.query(
        `SELECT "table_name" AS "name" FROM information_schema.columns
          WHERE "table_name" LIKE 'waystone%' AND "column_name" = 'rules_version'`,
      );
      expect(tables.map(({ name }: { name: string }) => name).sort()).toEqual([
        'waystone_address_read',
        'waystone_balance_change',
        'waystone_chain_block',
        'waystone_faucet_request',
        'waystone_grant',
        'waystone_incoming',
        'waystone_live_address',
        'waystone_node_state',
        'waystone_payment',
        'waystone_prepare',
        'waystone_retired_address',
        'waystone_utxo',
      ]);
      expect(
        await owner.query(`SELECT count(*)::int AS "n" FROM pg_constraint WHERE conname = $1`, [
          'CHK_waystone_live_address_rules',
        ]),
      ).toEqual([{ n: 1 }]);
    });
  });

  describe('the migration 1799280000000-WaystoneTripleKey on active data of the older key types', () => {
    const migration = new WaystoneTripleKey1799280000000();
    const insertGrant = (account: string, output: typeof EARLIER_P521, status = 'pending') =>
      owner.query(
        `INSERT INTO "waystone_grant" ("id", "wallet_account_id", "address", "script_pubkey", "status", "txid", "signed_tx")
         VALUES (gen_random_uuid(), $1, $2, $3, $4::varchar, CASE WHEN $4 = 'queued' THEN 'q1' END,
           CASE WHEN $4 = 'queued' THEN '02' END)`,
        [account, output.address, output.script, status],
      );

    /** Runs a test on the schema before the triple key and brings both migrations back. */
    const beforeTriple = (test: (runner: ReturnType<DataSource['createQueryRunner']>) => Promise<void>) =>
      beforeRules(async () => {
        const runner = owner.createQueryRunner();
        try {
          await migration.down(runner);
          await test(runner);
        } finally {
          await runner.release();
        }
      });

    it('fails only the unsigned grants, keeps every other row, and widens the key types', async () => {
      await beforeTriple(async (runner) => {
        await insertEarlierAddress(owner, ACCOUNT, EARLIER_P521);
        await insertEarlierAddress(owner, OTHER, EARLIER_HYBRID);
        await insertGrant(ACCOUNT, EARLIER_P521);
        await insertGrant(OTHER, EARLIER_HYBRID, 'queued');
        await owner.query(`INSERT INTO "waystone_utxo" VALUES ('u1', 0, $1, 50000, 100, false)`, [EARLIER_P521.script]);
        // The triple key does not fit before the migration.
        const widen = () =>
          owner.query(`UPDATE "waystone_live_address" SET "key_type" = $1 WHERE "wallet_account_id" = $2`, [
            TRIPLE_KEY_TYPE,
            OTHER,
          ]);
        await expect(widen()).rejects.toThrow('CHK_waystone_live_address_key_type');

        await migration.up(runner);

        expect(
          await owner.query(
            `SELECT "wallet_account_id" AS "account", "status", "superseded", "reason", "txid" FROM "waystone_grant"
              ORDER BY "wallet_account_id"`,
          ),
        ).toEqual([
          {
            account: ACCOUNT,
            status: 'failed',
            superseded: true,
            reason: 'superseded by the triple key of the DFX test network v2 before it was signed',
            txid: null,
          },
          { account: OTHER, status: 'queued', superseded: false, reason: null, txid: 'q1' },
        ]);
        expect(
          await owner.query(
            `SELECT (SELECT count(*) FROM "waystone_live_address")::int AS "addresses",
                    (SELECT count(*) FROM "waystone_utxo")::int AS "utxos"`,
          ),
        ).toEqual([{ addresses: 2, utxos: 1 }]);
        await widen();
        // The database keeps a superseded grant unsigned and failed.
        await expect(
          owner.query(`UPDATE "waystone_grant" SET "superseded" = true WHERE "status" = 'queued'`),
        ).rejects.toThrow('CHK_waystone_grant_superseded');
      });
    });

    it.each([
      ['an account holds a triple key', 'CHK_waystone_live_address_key_type'],
      ['an account has a second grant', 'UQ_waystone_grant_account'],
    ])('refuses to go down while %s, before it changes anything', async (_case, constraint) => {
      await beforeRules(async () => {
        if (constraint === 'CHK_waystone_live_address_key_type') {
          await insertEarlierAddress(owner, ACCOUNT, EARLIER_TRIPLE);
        } else {
          // A superseded grant and a second one of the same account, without a triple key.
          await insertGrant(ACCOUNT, EARLIER_P521);
          await owner.query(`UPDATE "waystone_grant" SET "status" = 'failed', "superseded" = true`);
          await insertGrant(ACCOUNT, EARLIER_HYBRID);
        }
        // Without a wrapping transaction: the refusal of the check comes first, so nothing is changed even statement by
        // statement (a later DDL statement would fail with the same constraint name, after the earlier ones ran).
        const runner = owner.createQueryRunner();
        try {
          await expect(migration.down(runner)).rejects.toThrow(`${constraint}: `);
          await expect(migration.down(runner)).rejects.toThrow('down would refuse it');
        } finally {
          await runner.release();
        }
        expect(
          await owner.query(`SELECT "indexdef" FROM pg_indexes WHERE "indexname" = 'UQ_waystone_grant_account'`),
        ).toEqual([{ indexdef: expect.stringContaining('WHERE (NOT superseded)') }]);
        expect(await owner.query(`SELECT to_regclass('waystone_retired_address')::text AS "t"`)).toEqual([
          { t: 'waystone_retired_address' },
        ]);
      });
    });

    it('keeps a superseded grant superseded through down and up again', async () => {
      await beforeTriple(async (runner) => {
        await insertEarlierAddress(owner, ACCOUNT, EARLIER_P521);
        await insertGrant(ACCOUNT, EARLIER_P521);
        await migration.up(runner);
        await migration.down(runner);
        expect(await owner.query(`SELECT "status" FROM "waystone_grant"`)).toEqual([{ status: 'failed' }]);
        await migration.up(runner);
        expect(await owner.query(`SELECT "status", "superseded" FROM "waystone_grant"`)).toEqual([
          { status: 'failed', superseded: true },
        ]);
      });
      // So the account still gets its grant to its key of this generation, once a node was checked again.
      await insertNode();
      expect((await registerTriple()).welcomeGrant).toMatchObject({ status: 'pending', retired: false });
    });

    it('keeps the archive and the superseded mark to their sides', async () => {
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
      const insert = `INSERT INTO "waystone_retired_address" ("wallet_account_id", "key_type", "public_key", "address",
        "script_pubkey", "stable", "funded", "bound_at") VALUES ('${ACCOUNT}', 'secp521r1', 'k', 'a', 's', true, false,
        now())`;
      expect(await runAs(API_ROLE, insert)).toBe('ok');
      expect(await runAs(API_ROLE, `UPDATE "waystone_retired_address" SET "stable" = false`)).toContain(
        'permission denied',
      );
      expect(await runAs(API_ROLE, `DELETE FROM "waystone_retired_address"`)).toContain('permission denied');
      expect(await runAs(API_ROLE, `UPDATE "waystone_grant" SET "superseded" = true`)).toContain('permission denied');
      expect(await runAs(SYNC_ROLE, `SELECT * FROM "waystone_retired_address"`)).toContain('permission denied');
      expect(await runAs(SYNC_ROLE, `UPDATE "waystone_grant" SET "superseded" = true`)).toContain('permission denied');
      await expect(owner.query(insert.replace("'secp521r1'", `'secp256k1'`))).rejects.toThrow(
        'CHK_waystone_retired_address_key_type',
      );
    });
  });
});
