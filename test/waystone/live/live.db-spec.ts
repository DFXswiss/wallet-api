import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { WaystoneRegtest1799240000000 } from '../../../src/migrations/1799240000000-WaystoneRegtest';
import { compactSize, concatBytes, fromHex, toHex } from '../../../src/waystone/p2mr';
import { parseTransaction, serializeTransaction } from '../../../src/waystone/p2mr-transaction';
import { liveOutput, txidOf } from '../../../src/waystone/live/live-keys';
import {
  FAUCET_PER_ACCOUNT_PER_HOUR,
  FAUCET_TOTAL_PER_HOUR,
  LIVE_FEE_SATS,
  MAX_LIVE_SIGNATURE_BYTES,
  WaystoneLiveService,
} from '../../../src/waystone/live/live.service';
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
    await owner.query(`TRUNCATE "wallet_account", "waystone_utxo", "waystone_node_state" CASCADE`);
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
      try {
        await service.requestFaucet(ACCOUNT);
        throw new Error('Expected a refusal');
      } catch (error) {
        const body = (error as any).getResponse();
        expect([(error as any).getStatus(), body.code]).toEqual([429, 'WaystoneFaucetLimited']);
        expect(body.retryAfter).toBeGreaterThan(3500);
        expect(body.retryAfter).toBeLessThanOrEqual(3600);
      }
      const [{ created }] = await owner.query(
        `SELECT min("created_at") AS "created" FROM "waystone_faucet_request" WHERE "created_at" > now() - interval '1 hour'`,
      );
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
      const answer = await service.prepare(ACCOUNT, { destination: DESTINATION, amountSats: 6000 });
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
      const expires = new Date(answer.expiresAt).getTime() - Date.now();
      expect(expires).toBeGreaterThan(590_000);
      expect(expires).toBeLessThanOrEqual(600_000);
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
