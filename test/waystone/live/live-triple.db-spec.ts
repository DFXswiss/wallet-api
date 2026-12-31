import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { TransactionConfirmations } from '../../../src/bitcoin/transaction-confirmations';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { WaystoneTripleKey1799280000000 } from '../../../src/migrations/1799280000000-WaystoneTripleKey';
import { WAYSTONE_WORK_CHANNEL } from '../../../src/waystone/live/live-config';
import { WaystoneConfirmationTargets, waystoneTxid } from '../../../src/waystone/live/live-confirmation';
import { TRIPLE_KEY_TYPE, liveOutput, tripleVsize } from '../../../src/waystone/live/live-keys';
import { LIVE_GATE_OFF, LiveGate, WaystoneLiveService } from '../../../src/waystone/live/live.service';
import { compactSize, concatBytes, fromHex, toHex } from '../../../src/waystone/p2mr';
import { parseTransaction } from '../../../src/waystone/p2mr-transaction';
import { pollUntil } from '../../support/poll';
import { freshSchema, testDatabaseUrl } from '../../sync/support/database';
import { featuresWith } from '../../wallet-features.fixtures';
import { K1_KEY, P521_KEY, TRIPLE_KEY, TRIPLE_KEY_2, TRIPLE_SIG } from './live.fixtures';

/**
 * The triple key and the hard cut of the shared mode on Postgres (README.md, "Triple key"):
 * registration, the one-time replacement of a legacy stable address, the welcome grant once per account, the account
 * answer without legacy coins, prepare with the fee of the exact size, the exact witness, stale prepares, concurrency,
 * and the migration from active data of the older key types.
 */

const ACCOUNT = '00000000-0000-4000-8000-00000000d001';
const OTHER = '00000000-0000-4000-8000-00000000d002';
const LEGACY = liveOutput('secp521r1', fromHex(P521_KEY));
const HYBRID = liveOutput('secp256k1+secp521r1', fromHex(`${K1_KEY}${P521_KEY}`));
const TRIPLE = liveOutput(TRIPLE_KEY_TYPE, fromHex(TRIPLE_KEY));
const TRIPLE_2 = liveOutput(TRIPLE_KEY_TYPE, fromHex(TRIPLE_KEY_2));
const LEGACY_SCRIPT = toHex(LEGACY.scriptPubKey);
const TRIPLE_SCRIPT = toHex(TRIPLE.scriptPubKey);
const LEGACY_SIG = 'ab'.repeat(133);

/** The shared mode as the controller hands it over (dev or loc, grant switch on). */
const SHARED: LiveGate = { stable: true, grant: true, tripleOnly: true };
/** The shared mode before the triple key (the older key types' registrations, to build the data of the cut). */
const BEFORE: LiveGate = { stable: true, grant: true, tripleOnly: false };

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

const tripleWitness = (prepared: { inputs: { leafScript: string; controlBlock: string }[] }) => (index: number) => [
  TRIPLE_SIG,
  prepared.inputs[index].leafScript,
  prepared.inputs[index].controlBlock,
];

describe('the triple key and the hard cut of the shared mode in the database (README, "Triple key")', () => {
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

  beforeEach(async () => {
    await owner.query(
      `TRUNCATE "wallet_account", "waystone_utxo", "waystone_node_state", "waystone_incoming", "waystone_grant" CASCADE`,
    );
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [ACCOUNT, OTHER]);
    await owner.query(`INSERT INTO "waystone_node_state" ("id", "status", "height") VALUES (1, 'ok', 300)`);
  });

  const registerTriple = (account = ACCOUNT, key = TRIPLE_KEY, out = TRIPLE, extra: object = {}, gate = SHARED) =>
    service.registerAddress(
      account,
      { keyType: TRIPLE_KEY_TYPE, publicKey: key, address: out.address, stableAddress: true, ...extra },
      gate,
    );
  const registerLegacy = (account = ACCOUNT, gate = BEFORE, stableAddress = true) =>
    service.registerAddress(
      account,
      { keyType: 'secp521r1', publicKey: P521_KEY, address: LEGACY.address, stableAddress },
      gate,
    );
  const addUtxo = (txid: string, amount: number, script = TRIPLE_SCRIPT, height = 100) =>
    owner.query(`INSERT INTO "waystone_utxo" VALUES ($1, 0, $2, $3, $4, false)`, [txid, script, amount, height]);
  const grants = () =>
    owner.query(
      `SELECT "wallet_account_id" AS "account", "script_pubkey" AS "script", "status", "superseded" FROM "waystone_grant"
        ORDER BY "created_at", "id"`,
    );
  const retired = () =>
    owner.query(
      `SELECT "wallet_account_id" AS "account", "key_type", "script_pubkey" AS "script", "stable"
         FROM "waystone_retired_address" ORDER BY "retired_at"`,
    );

  describe('POST live/address', () => {
    it('stores the triple key as the stable address with its leaf, control block and key version', async () => {
      const answer = await registerTriple();
      expect(answer).toMatchObject({ address: TRIPLE.address, scriptPubKey: TRIPLE_SCRIPT, keyType: TRIPLE_KEY_TYPE });
      expect(
        await owner.query(
          `SELECT "key_type", "public_key", "leaf_script", "control_block", "key_version", "stable"
             FROM "waystone_live_address"`,
        ),
      ).toEqual([
        {
          key_type: TRIPLE_KEY_TYPE,
          public_key: TRIPLE_KEY,
          leaf_script: `4c93a7${TRIPLE_KEY}ac`,
          control_block: 'c3',
          key_version: 0xa7,
          stable: true,
        },
      ]);
      // The same key again (another unlock, another device): unchanged.
      await registerTriple();
      expect(await retired()).toEqual([]);
    });

    it.each([
      ['secp521r1', P521_KEY, LEGACY.address],
      ['secp256k1+secp521r1', `${K1_KEY}${P521_KEY}`, HYBRID.address],
    ])('refuses the older key type %s with 400 WaystoneKeyTypeRetired', async (keyType, publicKey, address) => {
      expect(
        await failure(service.registerAddress(ACCOUNT, { keyType, publicKey, address, stableAddress: true }, SHARED)),
      ).toBe('400 WaystoneKeyTypeRetired');
      expect(await owner.query(`SELECT * FROM "waystone_live_address"`)).toEqual([]);
    });

    it('refuses an unknown type and a key that is no triple key with 400 WaystonePublicKeyInvalid', async () => {
      expect(
        await failure(
          service.registerAddress(
            ACCOUNT,
            { keyType: 'shrincs', publicKey: TRIPLE_KEY, address: TRIPLE.address, stableAddress: true },
            SHARED,
          ),
        ),
      ).toBe('400 WaystonePublicKeyInvalid');
      expect(await failure(registerTriple(ACCOUNT, `${K1_KEY}${P521_KEY}${'00'.repeat(48)}`))).toBe(
        '400 WaystonePublicKeyInvalid',
      );
      expect(await failure(registerTriple(ACCOUNT, TRIPLE_KEY, TRIPLE_2))).toBe('400 WaystoneAddressMismatch');
    });

    it('refuses a disposable registration of the triple key with 400 WaystoneStableAddressRequired', async () => {
      expect(await failure(registerTriple(ACCOUNT, TRIPLE_KEY, TRIPLE, { stableAddress: false }))).toBe(
        '400 WaystoneStableAddressRequired',
      );
      expect(
        await failure(
          service.registerAddress(
            ACCOUNT,
            { keyType: TRIPLE_KEY_TYPE, publicKey: TRIPLE_KEY, address: TRIPLE.address },
            SHARED,
          ),
        ),
      ).toBe('400 WaystoneStableAddressRequired');
      expect(await owner.query(`SELECT * FROM "waystone_live_address"`)).toEqual([]);
    });

    it('never replaces a triple stable address, by another triple key or in another mode', async () => {
      await registerTriple();
      expect(await failure(registerTriple(ACCOUNT, TRIPLE_KEY_2, TRIPLE_2))).toBe('409 WaystoneStableAddressLocked');
      expect(await failure(registerLegacy(ACCOUNT, LIVE_GATE_OFF))).toBe('409 WaystoneStableAddressLocked');
      expect(await owner.query(`SELECT "script_pubkey" FROM "waystone_live_address"`)).toEqual([
        { script_pubkey: TRIPLE_SCRIPT },
      ]);
    });

    it('replaces a disposable address of an older key type without archiving it', async () => {
      await registerLegacy(ACCOUNT, BEFORE, false);
      await registerTriple();
      expect(await retired()).toEqual([]);
      expect(await owner.query(`SELECT "key_type", "stable" FROM "waystone_live_address"`)).toEqual([
        { key_type: TRIPLE_KEY_TYPE, stable: true },
      ]);
    });
  });

  describe('the hard cut of a legacy stable address', () => {
    it('replaces it once by the triple key, archives it, and leaves its coins and its grant behind', async () => {
      await registerLegacy();
      await owner.query(
        `UPDATE "waystone_grant" SET "status" = 'confirmed', "txid" = 'g1', "signed_tx" = '02', "height" = 250`,
      );
      await addUtxo('11'.repeat(32), 10_000, LEGACY_SCRIPT);
      await owner.query(`INSERT INTO "waystone_incoming" VALUES ('g1', 0, $1, 10000, 'h', 250)`, [LEGACY_SCRIPT]);
      // Before the cut, the shared mode shows no live address: the legacy one is none, its coins are not counted, and
      // the grant is marked retired.
      const before = await service.account(ACCOUNT, null, 'shared', SHARED);
      expect(before).toMatchObject({ address: null, keyType: null, balanceSats: 0, utxos: [], incoming: [] });
      expect(before.welcomeGrant).toMatchObject({ status: 'confirmed', address: LEGACY.address, retired: true });
      expect(await failure(service.prepare(ACCOUNT, { destination: TRIPLE.address, amountSats: 1000 }, SHARED))).toBe(
        '409 WaystoneAddressMissing',
      );

      const answer = await registerTriple();
      expect(answer.address).toBe(TRIPLE.address);
      // The consumed grant stays the account's one grant, is no receipt of the triple address, and no second one comes.
      expect(answer.welcomeGrant).toMatchObject({ status: 'confirmed', address: LEGACY.address, retired: true });
      expect(await grants()).toEqual([
        { account: ACCOUNT, script: LEGACY_SCRIPT, status: 'confirmed', superseded: false },
      ]);
      expect(await retired()).toEqual([
        { account: ACCOUNT, key_type: 'secp521r1', script: LEGACY_SCRIPT, stable: true },
      ]);
      const after = await service.account(ACCOUNT, null, 'shared', SHARED);
      expect(after).toMatchObject({ address: TRIPLE.address, keyType: TRIPLE_KEY_TYPE, balanceSats: 0, incoming: [] });
      // Again: unchanged; another triple key or a legacy key: refused, the cut happened once.
      await registerTriple();
      expect(await failure(registerTriple(ACCOUNT, TRIPLE_KEY_2, TRIPLE_2))).toBe('409 WaystoneStableAddressLocked');
      expect(await failure(registerLegacy(ACCOUNT, SHARED))).toBe('400 WaystoneKeyTypeRetired');
      expect(await retired()).toHaveLength(1);
      // The history of the payments and the legacy UTXO rows stay as they were.
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_utxo"`)).toEqual([{ n: 1 }]);
    });

    it('does not cut outside the shared mode: a legacy stable address stays locked there', async () => {
      await registerLegacy();
      expect(await failure(registerTriple(ACCOUNT, TRIPLE_KEY, TRIPLE, {}, BEFORE))).toBe(
        '409 WaystoneStableAddressLocked',
      );
      expect(await retired()).toEqual([]);
    });

    it('cuts exactly once among concurrent registrations of two triple keys', async () => {
      await registerLegacy();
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
    });
  });

  describe('the welcome grant after the cut', () => {
    it('grants a new account once to its triple address', async () => {
      const answer = await registerTriple();
      expect(answer.welcomeGrant).toMatchObject({ status: 'pending', address: TRIPLE.address, retired: false });
      await Promise.all(Array.from({ length: 6 }, () => registerTriple()));
      expect(await grants()).toEqual([
        { account: ACCOUNT, script: TRIPLE_SCRIPT, status: 'pending', superseded: false },
      ]);
    });

    it('wakes the sync service once per grant it creates, and never otherwise', async () => {
      // Nobody listens yet (the sync service is away): the registration succeeds, the grant waits as pending.
      expect((await registerTriple(OTHER, TRIPLE_KEY_2, TRIPLE_2)).welcomeGrant).toMatchObject({ status: 'pending' });
      const listener = new Client({ connectionString: testDatabaseUrl() });
      const heard: string[] = [];
      listener.on('notification', (message) => heard.push(message.channel));
      await listener.connect();
      try {
        await listener.query(`LISTEN ${WAYSTONE_WORK_CHANNEL}`);
        await listener.query('LISTEN live_triple_spec_end');
        await registerTriple();
        // The same address again, an account without the grant and a refused registration create no grant.
        await Promise.all(Array.from({ length: 6 }, () => registerTriple()));
        expect(await failure(registerTriple(ACCOUNT, TRIPLE_KEY_2, TRIPLE_2))).toBe('409 WaystoneStableAddressLocked');
        const without = '00000000-0000-4000-8000-00000000d00e';
        await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [without]);
        await registerTriple(without, TRIPLE_KEY, TRIPLE, {}, { stable: true, grant: false, tripleOnly: true });
        // Notifications arrive in the order of the commits, so none of the calls above can follow this one.
        await owner.query(`SELECT pg_notify('live_triple_spec_end', '')`);
        await pollUntil(() => heard.includes('live_triple_spec_end'));
        expect(heard).toEqual([WAYSTONE_WORK_CHANNEL, 'live_triple_spec_end']);
      } finally {
        await listener.end();
      }
      expect(await grants()).toHaveLength(2);
    });

    it('grants an unfunded account whose legacy grant was superseded before it was signed, once', async () => {
      await registerLegacy();
      await owner.query(
        `UPDATE "waystone_grant" SET "status" = 'failed', "superseded" = true, "reason" = 'superseded'`,
      );
      const answer = await registerTriple();
      expect(answer.welcomeGrant).toMatchObject({ status: 'pending', address: TRIPLE.address, retired: false });
      expect(await grants()).toEqual([
        { account: ACCOUNT, script: LEGACY_SCRIPT, status: 'failed', superseded: true },
        { account: ACCOUNT, script: TRIPLE_SCRIPT, status: 'pending', superseded: false },
      ]);
    });

    it.each([
      ['an incoming output', `INSERT INTO "waystone_incoming" VALUES ('r1', 0, $1, 5000, 'h', 200)`],
      ['a UTXO', `INSERT INTO "waystone_utxo" VALUES ('r1', 0, $1, 5000, 200, false)`],
    ])('gives no grant to a re-registering wallet whose legacy address received %s', async (_case, sql) => {
      await registerLegacy(ACCOUNT, { stable: true, grant: false, tripleOnly: false });
      await owner.query(sql, [LEGACY_SCRIPT]);
      const answer = await registerTriple();
      expect(answer.welcomeGrant).toBeNull();
      expect(await grants()).toEqual([]);
      expect(await owner.query(`SELECT "funded" FROM "waystone_retired_address"`)).toEqual([{ funded: true }]);
      // The sync service scans only live scripts: once the rows of the retired script are gone, a later registration
      // still gives no grant (decided at the cut).
      await owner.query(`DELETE FROM "waystone_incoming"`);
      await owner.query(`DELETE FROM "waystone_utxo"`);
      expect((await registerTriple()).welcomeGrant).toBeNull();
      expect(await grants()).toEqual([]);
    });

    it('counts a grant to the retired address that is signed but not mined yet as funding, of any account', async () => {
      // Two accounts of one seed hold the legacy address as stable; A's grant is signed (queued), not in a block yet.
      await registerLegacy(ACCOUNT);
      await registerLegacy(OTHER);
      await owner.query(`UPDATE "waystone_grant" SET "status" = 'queued', "txid" = 'q9', "signed_tx" = '02'`);
      expect(await grants()).toEqual([
        { account: ACCOUNT, script: LEGACY_SCRIPT, status: 'queued', superseded: false },
      ]);
      // B registers its triple key: its retired address is funded by that grant, so B gets none.
      expect((await registerTriple(OTHER)).welcomeGrant).toBeNull();
      expect(await owner.query(`SELECT "funded" FROM "waystone_retired_address"`)).toEqual([{ funded: true }]);
      expect(await grants()).toHaveLength(1);
    });

    it('keeps a signed legacy grant as the one grant (queued or failed at the producer)', async () => {
      for (const status of ['queued', 'failed']) {
        await owner.query(`TRUNCATE "waystone_live_address", "waystone_grant", "waystone_retired_address" CASCADE`);
        await registerLegacy();
        await owner.query(`UPDATE "waystone_grant" SET "status" = $1, "txid" = 'g2', "signed_tx" = '02'`, [status]);
        const answer = await registerTriple();
        expect(answer.welcomeGrant).toMatchObject({ status, retired: true });
        expect(await grants()).toHaveLength(1);
      }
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
      expect(await grants()).toEqual([{ account: old, script: TRIPLE_SCRIPT, status: 'pending', superseded: false }]);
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
            `INSERT INTO "waystone_grant" ("id", "wallet_account_id", "address", "script_pubkey")
             VALUES (gen_random_uuid(), $1, $2, $3) ON CONFLICT DO NOTHING`,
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

  describe('POST live/prepare and live/submit of the triple key', () => {
    it('prepares with its key version, control block and the fee of the exact size, and queues the exact witness', async () => {
      await registerTriple();
      await addUtxo('22'.repeat(32), 50_000);
      const prepared = await service.prepare(ACCOUNT, { destination: HYBRID.address, amountSats: 10_000 }, SHARED);
      expect(prepared).toMatchObject({
        keyVersion: 0xa7,
        hashType: 1,
        feeSats: tripleVsize(1, 2),
        changeSats: 50_000 - 10_000 - 1670,
        inputs: [{ index: 0, leafScript: `4c93a7${TRIPLE_KEY}ac`, controlBlock: 'c3' }],
        prevouts: [{ amountSats: 50_000, scriptPubKey: TRIPLE_SCRIPT }],
      });
      const signedTx = signed(prepared.unsignedTx, tripleWitness(prepared));
      expect(await service.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx }, 'k', SHARED)).toMatchObject({
        status: 'queued',
        txid: waystoneTxid(prepared.unsignedTx),
      });
      expect(
        await owner.query(`SELECT "fee_sats" FROM "waystone_prepare" WHERE "id" = $1`, [prepared.prepareId]),
      ).toEqual([{ fee_sats: '1670' }]);
    });

    it('spends at most eight inputs with the fee of eight full witnesses and takes the full-size payment', async () => {
      await registerTriple();
      for (let n = 0; n < 9; n++) {
        await addUtxo(`${n}${n}`.repeat(32), 3000);
      }
      const prepared = await service.prepare(ACCOUNT, { destination: HYBRID.address, amountSats: 10_000 }, SHARED);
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
      expect(await failure(service.prepare(ACCOUNT, { destination: HYBRID.address, amountSats: 12_000 }, SHARED))).toBe(
        '422 WaystoneInsufficientFunds',
      );
    });

    it('answers 409 WaystoneUtxoLocked when only held coins would pay amount and fee', async () => {
      await registerTriple();
      await addUtxo('22'.repeat(32), 20_000);
      await service.prepare(ACCOUNT, { destination: HYBRID.address, amountSats: 10_000 }, SHARED);
      expect(await failure(service.prepare(ACCOUNT, { destination: HYBRID.address, amountSats: 10_000 }, SHARED))).toBe(
        '409 WaystoneUtxoLocked',
      );
    });

    it('answers 409 when a held coin alone would pay, with the fee of the inputs actually needed', async () => {
      await registerTriple();
      await addUtxo('70'.repeat(32), 12_000);
      for (let n = 1; n <= 7; n++) {
        await addUtxo(`7${n}`.repeat(32), 500);
      }
      // The first payment holds the coin of 12000 (10000 + 1670 fit).
      const first = await service.prepare(ACCOUNT, { destination: HYBRID.address, amountSats: 10_000 }, SHARED);
      expect(first.inputs).toHaveLength(1);
      // The seven free coins cannot pay; the held coin alone could, with the fee of one input (not of eight).
      expect(await failure(service.prepare(ACCOUNT, { destination: HYBRID.address, amountSats: 10_000 }, SHARED))).toBe(
        '409 WaystoneUtxoLocked',
      );
    });

    it('answers 422 for the older key types when even freed coins could not pay within eight inputs', async () => {
      await registerLegacy(ACCOUNT, LIVE_GATE_OFF, false);
      for (let n = 0; n < 10; n++) {
        await addUtxo(`8${n}`.repeat(32), 1000, LEGACY_SCRIPT);
      }
      // A payment of 1000 (fee 1000) holds two coins; eight coins at most give 8000, below 9000 + 1000.
      await service.prepare(ACCOUNT, { destination: HYBRID.address, amountSats: 1000 });
      expect(await failure(service.prepare(ACCOUNT, { destination: HYBRID.address, amountSats: 9000 }))).toBe(
        '422 WaystoneInsufficientFunds',
      );
    });

    it('runs the triple key in the isolated mode too, with the same witness rule', async () => {
      await registerTriple(ACCOUNT, TRIPLE_KEY, TRIPLE, { stableAddress: false }, LIVE_GATE_OFF);
      await addUtxo('22'.repeat(32), 50_000);
      const prepared = await service.prepare(ACCOUNT, { destination: HYBRID.address, amountSats: 10_000 });
      expect(prepared).toMatchObject({ keyVersion: 0xa7, feeSats: 1670 });
      const bad = signed(prepared.unsignedTx, () => [LEGACY_SIG, `4c93a7${TRIPLE_KEY}ac`, 'c3']);
      expect(await failure(service.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx: bad }))).toBe(
        '400 WaystoneWitnessInvalid',
      );
      const signedTx = signed(prepared.unsignedTx, tripleWitness(prepared));
      expect(await service.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx })).toMatchObject({
        status: 'queued',
      });
    });

    it.each([
      ['a signature one byte short', TRIPLE_SIG.slice(2)],
      ['a signature one byte long', `${TRIPLE_SIG}01`],
      ['SIGHASH_DEFAULT', `${TRIPLE_SIG.slice(0, -2)}00`],
      ['another hash type', `${TRIPLE_SIG.slice(0, -2)}83`],
      ['a signature of the older key types', LEGACY_SIG],
    ])('refuses %s with 400 WaystoneWitnessInvalid', async (_case, signature) => {
      await registerTriple();
      await addUtxo('22'.repeat(32), 50_000);
      const prepared = await service.prepare(ACCOUNT, { destination: HYBRID.address, amountSats: 10_000 }, SHARED);
      const signedTx = signed(prepared.unsignedTx, () => [signature, `4c93a7${TRIPLE_KEY}ac`, 'c3']);
      expect(await failure(service.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx }, 'k', SHARED))).toBe(
        '400 WaystoneWitnessInvalid',
      );
    });

    it.each([
      ['an annex', [TRIPLE_SIG, `4c93a7${TRIPLE_KEY}ac`, 'c3', '50']],
      ['no control block', [TRIPLE_SIG, `4c93a7${TRIPLE_KEY}ac`]],
      ['another control block', [TRIPLE_SIG, `4c93a7${TRIPLE_KEY}ac`, 'c2']],
      ['another leaf', [TRIPLE_SIG, `4c93a7${TRIPLE_KEY_2}ac`, 'c3']],
    ])('refuses a witness with %s with 400 WaystoneWitnessInvalid', async (_case, witness) => {
      await registerTriple();
      await addUtxo('22'.repeat(32), 50_000);
      const prepared = await service.prepare(ACCOUNT, { destination: HYBRID.address, amountSats: 10_000 }, SHARED);
      const signedTx = signed(prepared.unsignedTx, () => witness);
      expect(await failure(service.submit(ACCOUNT, { prepareId: prepared.prepareId, signedTx }, 'k', SHARED))).toBe(
        '400 WaystoneWitnessInvalid',
      );
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_payment"`)).toEqual([{ n: 0 }]);
    });
  });

  describe('stale prepares', () => {
    // `null` leaves the environment unset.
    const config = (mode: string, environment: string | null = 'loc') =>
      ({
        get: (key: string) => ({ WAYSTONE_REGTEST_MODE: mode, ENVIRONMENT: environment ?? undefined })[key],
      }) as never;

    it('never lets a prepare of the legacy key reach the queue or the confirmation after the cut', async () => {
      const targets = new WaystoneConfirmationTargets(api, config('shared'), featuresWith({}));
      await registerLegacy();
      await addUtxo('33'.repeat(32), 50_000, LEGACY_SCRIPT);
      await addUtxo('34'.repeat(32), 50_000, LEGACY_SCRIPT);
      // Two prepares of the legacy key, made before the triple key (the older mode); the second one is queued.
      const open = await service.prepare(ACCOUNT, { destination: HYBRID.address, amountSats: 10_000 });
      const queued = await service.prepare(ACCOUNT, { destination: HYBRID.address, amountSats: 10_000 });
      const legacyTx = (prepared: typeof open) =>
        signed(prepared.unsignedTx, () => [LEGACY_SIG, prepared.inputs[0].leafScript, prepared.inputs[0].controlBlock]);
      await service.submit(ACCOUNT, { prepareId: queued.prepareId, signedTx: legacyTx(queued) }, 'k');
      // In the shared mode, before and after the cut: the open one is stale everywhere, the queued one a repeat.
      for (const phase of ['before', 'after']) {
        if (phase === 'after') {
          await registerTriple();
        }
        expect(
          await failure(service.submit(ACCOUNT, { prepareId: open.prepareId, signedTx: legacyTx(open) }, 'k', SHARED)),
        ).toBe('409 WaystonePrepareStale');
        // Also signed as a triple payment: the prepare is never usable by a v2 signer.
        expect(
          await failure(
            service.submit(
              ACCOUNT,
              {
                prepareId: open.prepareId,
                signedTx: signed(open.unsignedTx, () => [TRIPLE_SIG, `4c93a7${TRIPLE_KEY}ac`, 'c3']),
              },
              'k',
              SHARED,
            ),
          ),
        ).toBe('409 WaystonePrepareStale');
        expect(await targets.find(ACCOUNT, 'BitcoinRegtest', open.prepareId)).toBeNull();
        expect(
          await failure(
            service.submit(ACCOUNT, { prepareId: queued.prepareId, signedTx: legacyTx(queued) }, 'k', SHARED),
          ),
        ).toBe('409 WaystonePrepareUsed');
        expect(await failure(targets.find(ACCOUNT, 'BitcoinRegtest', queued.prepareId))).toBe(
          '409 PrepareAlreadySubmitted',
        );
      }
      // The queued legacy payment stays in the history; the node judges it as before.
      expect((await service.account(ACCOUNT, null, 'shared', SHARED)).payments).toEqual([
        expect.objectContaining({ status: 'queued', txid: waystoneTxid(queued.unsignedTx) }),
      ]);
    });

    it('refuses a prepare that becomes stale between the first check and the locks of submit', async () => {
      await registerTriple();
      await addUtxo('22'.repeat(32), 50_000);
      const prepared = await service.prepare(ACCOUNT, { destination: HYBRID.address, amountSats: 10_000 }, SHARED);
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

    it('finds the confirmation target only for a stable triple prepare of the account in the shared mode', async () => {
      const targets = new WaystoneConfirmationTargets(api, config('shared'), featuresWith({}));
      await registerTriple();
      await addUtxo('22'.repeat(32), 50_000);
      const prepared = await service.prepare(ACCOUNT, { destination: HYBRID.address, amountSats: 10_000 }, SHARED);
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

    it('counts only the coins of the triple address and marks the grant kind only for its own script', async () => {
      await registerTriple();
      await owner.query(
        `UPDATE "waystone_grant" SET "status" = 'confirmed', "txid" = 'g3', "signed_tx" = '02', "height" = 290`,
      );
      await addUtxo('44'.repeat(32), 10_000);
      await addUtxo('45'.repeat(32), 7_000, LEGACY_SCRIPT);
      await owner.query(
        `INSERT INTO "waystone_incoming" VALUES ('g3', 0, $1, 10000, 'h', 290), ('g3', 1, $2, 7000, 'h', 290)`,
        [TRIPLE_SCRIPT, LEGACY_SCRIPT],
      );
      const answer = await service.account(ACCOUNT, null, 'shared', SHARED);
      expect(answer.balanceSats).toBe(10_000);
      expect(answer.incoming).toEqual([expect.objectContaining({ txid: 'g3', vout: 0, kind: 'welcomeGrant' })]);
      expect(answer.welcomeGrant).toMatchObject({ status: 'confirmed', retired: false, confirmations: 11 });
    });
  });

  describe('the migration 1799280000000-WaystoneTripleKey on active data of the older key types', () => {
    const migration = new WaystoneTripleKey1799280000000();

    it('fails only the unsigned grants, keeps every other row, and widens the key types', async () => {
      const runner = owner.createQueryRunner();
      try {
        await migration.down(runner);
        // Active data of the shared mode before the triple key: stable legacy addresses, a pending and a queued grant,
        // a funded legacy address and an open prepare. (The grant rows are written as the old schema has them.)
        await registerLegacy(ACCOUNT, { stable: true, grant: false, tripleOnly: false });
        await owner.query(
          `INSERT INTO "waystone_grant" ("id", "wallet_account_id", "address", "script_pubkey")
           VALUES (gen_random_uuid(), $1, $2, $3)`,
          [ACCOUNT, LEGACY.address, LEGACY_SCRIPT],
        );
        await owner.query(
          `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
             "leaf_script", "control_block", "key_version", "stable")
           VALUES ($1, 'secp256k1+secp521r1', 'k', $2, $3, 'l', 'c', 163, true)`,
          [OTHER, HYBRID.address, toHex(HYBRID.scriptPubKey)],
        );
        await owner.query(
          `INSERT INTO "waystone_grant" ("id", "wallet_account_id", "address", "script_pubkey", "status", "txid", "signed_tx")
           VALUES (gen_random_uuid(), $1, $2, $3, 'queued', 'q1', '02')`,
          [OTHER, HYBRID.address, toHex(HYBRID.scriptPubKey)],
        );
        await addUtxo('55'.repeat(32), 50_000, LEGACY_SCRIPT);
        const prepared = await service.prepare(ACCOUNT, { destination: HYBRID.address, amountSats: 10_000 });
        const before = await owner.query(
          `SELECT (SELECT count(*) FROM "waystone_live_address")::int AS "addresses",
                  (SELECT count(*) FROM "waystone_prepare")::int AS "prepares",
                  (SELECT count(*) FROM "waystone_utxo")::int AS "utxos"`,
        );
        // The triple key does not fit before the migration.
        await expect(
          owner.query(`UPDATE "waystone_live_address" SET "key_type" = $1 WHERE "wallet_account_id" = $2`, [
            TRIPLE_KEY_TYPE,
            OTHER,
          ]),
        ).rejects.toThrow('CHK_waystone_live_address_key_type');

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
                    (SELECT count(*) FROM "waystone_prepare")::int AS "prepares",
                    (SELECT count(*) FROM "waystone_utxo")::int AS "utxos"`,
          ),
        ).toEqual(before);
        // The legacy prepare is kept, but never queued in the shared mode.
        expect(
          await failure(
            service.submit(
              ACCOUNT,
              {
                prepareId: prepared.prepareId,
                signedTx: signed(prepared.unsignedTx, () => [
                  LEGACY_SIG,
                  prepared.inputs[0].leafScript,
                  prepared.inputs[0].controlBlock,
                ]),
              },
              'k',
              SHARED,
            ),
          ),
        ).toBe('409 WaystonePrepareStale');
        // The account whose grant was superseded had a funded legacy address: it registers its triple key without a new
        // grant (its superseded grant is answered, retired). The other keeps its queued grant as its one grant.
        expect((await registerTriple(ACCOUNT)).welcomeGrant).toMatchObject({ status: 'failed', retired: true });
        expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_grant"`)).toEqual([{ n: 2 }]);
        expect((await registerTriple(OTHER, TRIPLE_KEY_2, TRIPLE_2)).welcomeGrant).toMatchObject({
          status: 'queued',
          retired: true,
        });
        // The database keeps a superseded grant unsigned and failed.
        await expect(
          owner.query(`UPDATE "waystone_grant" SET "superseded" = true WHERE "status" = 'queued'`),
        ).rejects.toThrow('CHK_waystone_grant_superseded');
      } finally {
        await runner.release();
      }
    });

    it.each([
      ['an account holds a triple key', 'CHK_waystone_live_address_key_type'],
      ['an account has a second grant', 'UQ_waystone_grant_account'],
    ])('refuses to go down while %s, before it changes anything', async (_case, constraint) => {
      if (constraint === 'CHK_waystone_live_address_key_type') {
        await registerTriple();
      } else {
        // A superseded grant and a second one of the same account, without a triple key.
        await registerLegacy();
        await owner.query(`UPDATE "waystone_grant" SET "status" = 'failed', "superseded" = true`);
        await owner.query(
          `INSERT INTO "waystone_grant" ("id", "wallet_account_id", "address", "script_pubkey")
           VALUES (gen_random_uuid(), $1, 'a2', 's2')`,
          [ACCOUNT],
        );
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
      expect(
        await owner.query(
          `SELECT count(*)::int AS "n" FROM information_schema.columns
            WHERE table_name = 'waystone_grant' AND column_name = 'superseded'`,
        ),
      ).toEqual([{ n: 1 }]);
    });

    it('keeps a superseded grant superseded through down and up again', async () => {
      const runner = owner.createQueryRunner();
      try {
        await migration.down(runner);
        await registerLegacy(ACCOUNT, { stable: true, grant: false, tripleOnly: false });
        await owner.query(
          `INSERT INTO "waystone_grant" ("id", "wallet_account_id", "address", "script_pubkey")
           VALUES (gen_random_uuid(), $1, $2, $3)`,
          [ACCOUNT, LEGACY.address, LEGACY_SCRIPT],
        );
        await migration.up(runner);
        await migration.down(runner);
        expect(await owner.query(`SELECT "status" FROM "waystone_grant"`)).toEqual([{ status: 'failed' }]);
        await migration.up(runner);
        expect(await grants()).toEqual([
          { account: ACCOUNT, script: LEGACY_SCRIPT, status: 'failed', superseded: true },
        ]);
        // So the unfunded account still gets its one grant to its triple key.
        expect((await registerTriple()).welcomeGrant).toMatchObject({ status: 'pending', retired: false });
      } finally {
        await runner.release();
      }
    });

    it('goes down when no row needs it and up again', async () => {
      const runner = owner.createQueryRunner();
      try {
        await registerLegacy();
        await migration.down(runner);
        expect(await owner.query(`SELECT to_regclass('waystone_retired_address') AS "t"`)).toEqual([{ t: null }]);
        await migration.up(runner);
        expect(await owner.query(`SELECT to_regclass('waystone_retired_address')::text AS "t"`)).toEqual([
          { t: 'waystone_retired_address' },
        ]);
      } finally {
        await runner.release();
      }
    });

    it('keeps the new table and column to their sides', async () => {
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
      // The archive takes only the older key types.
      await expect(owner.query(insert.replace("'secp521r1'", `'${TRIPLE_KEY_TYPE}'`))).rejects.toThrow(
        'CHK_waystone_retired_address_key_type',
      );
    });
  });
});
