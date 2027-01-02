import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { BITCOIN_NETWORKS, REGTEST_PARAMS } from '../../src/bitcoin/bitcoin-network';
import { BitcoinPrepareRequestDto } from '../../src/bitcoin/bitcoin-prepare.dto';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore } from '../../src/bitcoin/bitcoin-send.store';
import { MAX_OPEN_PROOF_CHALLENGES } from '../../src/bitcoin/chain/key-proof';
import * as multisigDescriptor from '../../src/bitcoin/chain/multisig-descriptor';
import { MAX_MULTISIG_INPUTS } from '../../src/bitcoin/coin-selection';
import { MAX_KEY_SET_OUTPUTS_IN_VIEW, UltraService } from '../../src/bitcoin/ultra/ultra.service';
import { UltraStore } from '../../src/bitcoin/ultra/ultra.store';
import { WalletFeatures, readWalletFeatures } from '../../src/config/wallet-features';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { presentKeySetWork, syncKeySets } from '../../src/sync/bitcoin/key-sets';
import { SyncDatabase } from '../../src/sync/database';
import { RECEIVE_MISSING, differences } from '../key-set-contract';
import {
  CORE_VECTORS,
  DEVICE_A,
  DEVICE_B,
  Fingerprint,
  KEY_ORDER,
  WALLET_KEY,
  keyOf,
  keySetBody,
  proofOf,
  withChecksum,
} from '../key-set.fixtures';
import { pollUntil } from '../support/poll';
import { MemoryLogger } from '../sync/support/fakes';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { cosign, cosigners, previousTransactionTo, ultraAddress, ultraDescriptor } from '../ultra.fixtures';
import { lifetimesWith } from '../wallet-lifetimes.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000d1';
const OTHER = '00000000-0000-4000-8000-0000000000d2';
const THIRD = '00000000-0000-4000-8000-0000000000d3';
const UNKNOWN = '00000000-0000-4000-8000-0000000000ff';
const REGTEST = 'BitcoinRegtest';
const NETWORK = BITCOIN_NETWORKS.BitcoinRegtest;
const DESTINATION = btc.Address(REGTEST_PARAMS).encode({ type: 'wpkh', hash: new Uint8Array(20).fill(7) });
const KEY_SET = withChecksum(keySetBody(KEY_ORDER[1]));
/** Addresses the sync service derived of each chain. */
const GAP = 4;

const address = (chain: 0 | 1, index: number) => ultraAddress(chain, index, KEY_SET).address;

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

/** The code of the refusal, with the other fields of its answer. */
async function refusal(promise: Promise<unknown>): Promise<{ code: string; retryAfter?: number; max?: number }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpException) {
      return error.getResponse() as { code: string };
    }
    throw error;
  }
  throw new Error('no refusal');
}

const code = async (promise: Promise<unknown>) => (await refusal(promise)).code;

const config = { get: () => 'loc' } as unknown as ConfigService;

// README, "DFX Ultra": the key set of three own keys, one of them the DFX Web Wallet's, with the real services and
// stores as role wallet_api and the job of the sync service as role wallet_sync. The accounts are the ones of a PRF and
// of a password session: nothing here reads how a session was opened.
describe.each(['prf', 'password'])('a key set of an account with seed protection %s (Postgres)', (seedProtection) => {
  let owner: DataSource;
  let api: DataSource;
  let sync: SyncDatabase;
  let send: BitcoinSendStore;
  let payments: BitcoinSendService;
  let ultra: UltraService;
  let marker = 0;

  const service = (seconds: Parameters<typeof lifetimesWith>[0] = {}) =>
    new UltraService(config, api, new UltraStore(api), send, payments, lifetimesWith(seconds));

  beforeAll(async () => {
    owner = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    sync = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
    send = new BitcoinSendStore(api);
    const features = new WalletFeatures({ ...readWalletFeatures('loc'), transactionPasskeyConfirmation: false });
    payments = new BitcoinSendService(config, send, features);
    ultra = service({ keySetPaymentSeconds: 3600 });
  });

  afterAll(async () => {
    await sync?.close();
    await api?.destroy();
    await owner?.destroy();
  });

  afterEach(() => jest.restoreAllMocks());

  beforeEach(async () => {
    for (const table of [
      'btc_outgoing_transaction',
      'bitcoin_prepared_payment',
      'btc_utxo',
      'btc_address_transaction',
      'btc_transaction',
      'btc_address_request',
      'btc_address_owner',
      'btc_watched_address',
      'btc_wallet_descriptor',
      'btc_chain_tip',
    ]) {
      await owner.query(`DELETE FROM "${table}"`);
    }
    await owner.query(`TRUNCATE "wallet_account" CASCADE`);
    await owner.query(`INSERT INTO "wallet_account" ("id", "seed_protection") VALUES ($1, $4), ($2, $4), ($3, $4)`, [
      ACCOUNT,
      OTHER,
      THIRD,
      seedProtection,
    ]);
    await owner.query(`INSERT INTO "btc_chain_tip" VALUES ($1, 200, 'h', 200, now())`, [REGTEST]);
  });

  const register = (account = ACCOUNT, descriptor = KEY_SET) =>
    ultra.registerDescriptor(account, REGTEST, { descriptor });

  /** The body of a registration with a proof of each of `keys`, over a new challenge. */
  async function proven(keys: Fingerprint[], account = ACCOUNT, from = ultra) {
    const { challengeId, message } = await from.challenge(account, REGTEST, KEY_SET);
    return { descriptor: KEY_SET, challengeId, proofs: keys.map((key) => proofOf(keyOf(key), message)) };
  }

  const bind = async (account = ACCOUNT, keys: Fingerprint[] = [WALLET_KEY]) =>
    ultra.registerDescriptor(account, REGTEST, await proven(keys, account));

  /** What the sync service writes when it scanned the key set: its addresses, synced, and the end of the scan. */
  async function scan(id: string, gap = GAP): Promise<void> {
    for (const chain of [0, 1] as const) {
      for (let index = 0; index < gap; index++) {
        await owner.query(
          `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index",
             "scripthash", "status", "synced_at", "synced_tip_height")
           VALUES ($1, $2, $3, $4, $5, $6, 'synced', now(), 200)
           ON CONFLICT ("blockchain", "address") DO UPDATE SET "descriptor_id" = EXCLUDED."descriptor_id",
             "chain" = EXCLUDED."chain", "derivation_index" = EXCLUDED."derivation_index", "status" = 'synced',
             "synced_at" = now()`,
          [REGTEST, address(chain, index), id, chain, index, 'ab'.repeat(32)],
        );
      }
    }
    await owner.query(
      `UPDATE "btc_wallet_descriptor" SET "scanned_at" = now(), "first_scanned_at" = COALESCE("first_scanned_at", now())
       WHERE "id" = $1`,
      [id],
    );
    await syncKeySets(sync, NETWORK);
  }

  /** The end of a sync of one address: the balance of its outputs, and the job that marks what it wrote. */
  async function synced(target: string): Promise<void> {
    await owner.query(
      `UPDATE "btc_watched_address" w SET "synced_at" = clock_timestamp(),
         "confirmed_balance" = (SELECT COALESCE(sum(u."value"), 0) FROM "btc_utxo" u
                                WHERE u."address" = w."address" AND u."block_height" IS NOT NULL),
         "unconfirmed_balance" = (SELECT COALESCE(sum(u."value"), 0) FROM "btc_utxo" u
                                  WHERE u."address" = w."address" AND u."block_height" IS NULL)
       WHERE "blockchain" = $1 AND "address" = $2`,
      [REGTEST, target],
    );
    await syncKeySets(sync, NETWORK);
  }

  /** An output of `value` sats to an address of the key set, in a block or (`height` null) in the mempool. */
  async function fund(
    value: number,
    { chain = 0, index = 0, height = 150 }: { chain?: 0 | 1; index?: number; height?: number | null } = {},
  ): Promise<string> {
    const derived = ultraAddress(chain, index, KEY_SET);
    marker += 1;
    const previous = previousTransactionTo(derived.script, value, marker % 256);
    await owner.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "vsize", "status", "synced_at")
       VALUES ($1, $2, $3, $4, 100, $5, now())`,
      [REGTEST, previous.txid, previous.hex, height, height === null ? 'mempool' : 'confirmed'],
    );
    await owner.query(
      `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height", "synced_at")
       VALUES ($1, $2, 0, $3, $4, $5, $6, now())`,
      [REGTEST, previous.txid, derived.address, value, derived.script.toString('hex'), height],
    );
    await owner.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
       VALUES ($1, $2, $3, $4, 0, $5)`,
      [REGTEST, derived.address, previous.txid, value, height],
    );
    await synced(derived.address);
    return previous.txid;
  }

  /** A bound, scanned key set with one output of 100,000 sats on receive address 0. */
  async function funded(account = ACCOUNT): Promise<string> {
    const { id } = await bind(account);
    await scan(id);
    await fund(100_000);
    return id;
  }

  const prepare = (id: string, change: Record<string, unknown> = {}, account = ACCOUNT, from = ultra) =>
    from.prepare(account, REGTEST, { id, destination: DESTINATION, amount: '20000', feeRate: 2, ...change } as never);

  const signedBy = (psbt: string, keys: Fingerprint[] = [WALLET_KEY, DEVICE_A]) =>
    keys.reduce((signed, key) => cosign(signed, keyOf(key)), psbt);

  const submit = (prepared: { preparedId: string; psbt: string }, account = ACCOUNT) =>
    ultra.submit(account, REGTEST, { preparedId: prepared.preparedId, psbt: signedBy(prepared.psbt) });

  const view = async (account = ACCOUNT, id?: string) => {
    const { wallets } = await ultra.account(account, REGTEST, id === undefined ? {} : { id });
    return wallets[0];
  };

  /** The account asked for the address by itself, as `POST account` of the Bitcoin routes does. */
  const ask = (account: string, target: string) =>
    owner.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
         "last_requested_at") VALUES ($1, $2, $3, now(), now())`,
      [REGTEST, account, target],
    );

  /** The account watches the address as a wallet of its own (README, "Wallets"). */
  async function watchAlone(account: string, target: string): Promise<void> {
    const [{ id }] = await owner.query(
      `INSERT INTO "account_wallet" ("wallet_account_id", "blockchain", "kind") VALUES ($1, $2, 'address')
       RETURNING "id"`,
      [account, REGTEST],
    );
    await owner.query(
      `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type")
       VALUES ($1, $2, $3, $4, 'wsh')`,
      [id, account, REGTEST, target],
    );
  }

  /** What the sync service writes when no transaction pays the address any more. */
  async function unpaid(target: string): Promise<void> {
    await owner.query(`DELETE FROM "btc_utxo" WHERE "address" = $1`, [target]);
    await owner.query(`DELETE FROM "btc_address_transaction" WHERE "address" = $1`, [target]);
    await synced(target);
  }

  const combine = (preparedId: string, psbts: string[], account = ACCOUNT) =>
    ultra.combine(account, REGTEST, { preparedId, psbts });

  const rows = async (table: string, where = 'true'): Promise<number> =>
    (await owner.query(`SELECT count(*)::int AS "count" FROM "${table}" WHERE ${where}`))[0].count;

  describe('the registration', () => {
    it('stores the key set of DFXswiss/packages watch-only, with the first address of Bitcoin Core', async () => {
      const { checksum, addresses } = CORE_VECTORS.find((vector) => vector.blockchain === REGTEST)!;
      const registered = await register();
      expect(registered).toEqual({
        id: expect.any(String),
        descriptor: expect.stringMatching(new RegExp(`#${checksum}$`)),
        firstAddress: addresses[0][2],
        bound: false,
      });
      await scan(registered.id, 8);
      const wallet = await view();
      for (const [chain, index, expected] of addresses) {
        const row = wallet.addresses.find((entry) => entry.chain === chain && entry.index === index);
        expect(row?.address).toBe(expected);
      }
      expect(wallet).toMatchObject({ bound: false, spendable: 0, prepared: [] });
    });

    it('answers the same registration for every order and spelling of the keys', async () => {
      const first = await register();
      for (const descriptor of [
        keySetBody([DEVICE_B, WALLET_KEY, DEVICE_A]),
        withChecksum(keySetBody([DEVICE_A, DEVICE_B, WALLET_KEY], 1, '<0;1>', "'")),
      ]) {
        await expect(register(ACCOUNT, descriptor)).resolves.toEqual(first);
      }
      expect(await rows('btc_wallet_descriptor')).toBe(1);
    });

    it('is refused to another account without a proof, bound or not', async () => {
      await register();
      expect(await code(register(OTHER))).toBe('DescriptorRegisteredElsewhere');
      await bind();
      expect(await code(register(OTHER))).toBe('DescriptorRegisteredElsewhere');
      await expect(view(OTHER)).resolves.toBeUndefined();
    });

    it('keeps the limit of five for a bound key set as well', async () => {
      for (const seed of [10, 11, 12, 13, 14]) {
        await register(OTHER, ultraDescriptor(cosigners(false, [seed, seed + 20, seed + 40])));
      }
      await register();
      expect(await code(bind(OTHER))).toBe('TooManyDescriptors');
      await expect(view()).resolves.toMatchObject({ bound: false });
      // The key sets an account has already are bound at the limit too.
      await expect(
        ultra.challenge(OTHER, REGTEST, ultraDescriptor(cosigners(false, [10, 30, 50]))),
      ).resolves.toMatchObject({ challengeId: expect.any(String) });
    });
  });

  describe('the proof', () => {
    it('names what the keys sign and when it ends', async () => {
      const before = Date.now();
      const challenge = await service({ keyProofChallengeSeconds: 120 }).challenge(ACCOUNT, REGTEST, keySetBody());
      const { checksum } = CORE_VECTORS.find((vector) => vector.blockchain === REGTEST)!;
      expect(challenge.message).toMatch(new RegExp(`^DFX Web Wallet key proof ${checksum} [0-9a-f]{32}$`));
      const left = new Date(challenge.expiresAt).getTime() - before;
      expect(left).toBeGreaterThan(110_000);
      expect(left).toBeLessThan(130_000);
    });

    it.each([WALLET_KEY, DEVICE_A, DEVICE_B] as Fingerprint[])('of the key %s binds the key set', async (key) => {
      const { id } = await register();
      await expect(bind(ACCOUNT, [key])).resolves.toMatchObject({ id, bound: true });
      await expect(view()).resolves.toMatchObject({ id, bound: true });
      // The challenge is used up.
      expect(await rows('key_proof_challenge')).toBe(0);
    });

    it('registers and binds in one request, with up to three proofs', async () => {
      await expect(bind(ACCOUNT, [WALLET_KEY, DEVICE_A, DEVICE_B])).resolves.toMatchObject({ bound: true });
      // Another proof of a bound key set answers the same registration, and uses its challenge up.
      await expect(bind(ACCOUNT, [DEVICE_A])).resolves.toMatchObject({ bound: true });
      expect(await rows('account_wallet_binding')).toBe(1);
      expect(await rows('key_proof_challenge')).toBe(0);
    });

    it('is refused when one of the given ones is wrong, and stores nothing', async () => {
      const body = await proven([WALLET_KEY, DEVICE_A]);
      const [walletProof, deviceProof] = body.proofs;
      const foreign = proofOf(cosigners()[0], 'any');
      for (const change of [
        { proofs: [{ ...walletProof, signature: deviceProof.signature }] },
        { proofs: [walletProof, { ...deviceProof, signature: walletProof.signature }] },
        { proofs: [walletProof, walletProof] },
        { proofs: [foreign] },
        { proofs: [] },
        { proofs: [walletProof, deviceProof, walletProof, deviceProof] },
        { proofs: 'x' },
        { proofs: [null] },
        { proofs: [{ fingerprint: 7, signature: walletProof.signature }] },
        { proofs: [{ fingerprint: WALLET_KEY, signature: 7 }] },
        { challengeId: undefined },
        { challengeId: 'nope' },
        { challengeId: UNKNOWN },
      ]) {
        expect(await code(ultra.registerDescriptor(ACCOUNT, REGTEST, { ...body, ...change } as never))).toBe(
          'ProofInvalid',
        );
      }
      expect(await rows('btc_wallet_descriptor')).toBe(0);
      // None of them used the challenge up. The fingerprint is taken in any case.
      const upper = body.proofs.map((proof) => ({ ...proof, fingerprint: proof.fingerprint.toUpperCase() }));
      await expect(ultra.registerDescriptor(ACCOUNT, REGTEST, { ...body, proofs: upper })).resolves.toMatchObject({
        bound: true,
      });
    });

    it('is refused for a reused, an expired and a foreign challenge', async () => {
      const used = await proven([WALLET_KEY]);
      await ultra.registerDescriptor(ACCOUNT, REGTEST, used);
      expect(await code(ultra.registerDescriptor(ACCOUNT, REGTEST, used))).toBe('ProofInvalid');

      const expired = await proven([WALLET_KEY]);
      await owner.query(`UPDATE "key_proof_challenge" SET "expires_at" = now() - interval '1 second'`);
      expect(await code(ultra.registerDescriptor(ACCOUNT, REGTEST, expired))).toBe('ProofInvalid');

      // The challenge of another account, and one for another key set.
      const foreign = await proven([WALLET_KEY, DEVICE_A], OTHER);
      expect(await code(ultra.registerDescriptor(ACCOUNT, REGTEST, foreign))).toBe('ProofInvalid');
      const { challengeId, message } = await ultra.challenge(ACCOUNT, REGTEST, ultraDescriptor());
      const proofs = [proofOf(keyOf(WALLET_KEY), message)];
      expect(await code(ultra.registerDescriptor(ACCOUNT, REGTEST, { descriptor: KEY_SET, challengeId, proofs }))).toBe(
        'ProofInvalid',
      );
    });

    it('is refused when a parallel request used its challenge first', async () => {
      const body = await proven([WALLET_KEY]);
      // Used between the check of the signatures and the transaction that binds.
      const read = UltraStore.prototype.challengeNonce;
      jest.spyOn(UltraStore.prototype, 'challengeNonce').mockImplementationOnce(async function (
        this: UltraStore,
        ...of
      ) {
        const nonce = await read.apply(this, of);
        await owner.query(`DELETE FROM "key_proof_challenge"`);
        return nonce;
      });
      expect(await code(ultra.registerDescriptor(ACCOUNT, REGTEST, body))).toBe('ProofInvalid');
      expect(await rows('btc_wallet_descriptor')).toBe(0);
    });

    it('has a limit of open challenges, with the seconds until the next one', async () => {
      for (let open = 0; open < MAX_OPEN_PROOF_CHALLENGES; open++) {
        await ultra.challenge(ACCOUNT, REGTEST, KEY_SET);
      }
      const { code: refused, retryAfter } = await refusal(ultra.challenge(ACCOUNT, REGTEST, KEY_SET));
      expect(refused).toBe('ProofRateLimited');
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(300);
      // It is the account's own limit.
      await ultra.challenge(OTHER, REGTEST, KEY_SET);
      await owner.query(`UPDATE "key_proof_challenge" SET "expires_at" = now() WHERE "wallet_account_id" = $1`, [
        ACCOUNT,
      ]);
      await expect(ultra.challenge(ACCOUNT, REGTEST, KEY_SET)).resolves.toMatchObject({ message: expect.any(String) });
    });

    it.each([
      ['DescriptorInvalid', 'wpkh(x)'],
      ['DescriptorInvalid', ''],
      ['KeyFingerprintRepeated', keySetBody().replace(DEVICE_A, WALLET_KEY)],
    ])('answers %s for a key set it cannot take', async (expected, descriptor) => {
      expect(await code(ultra.challenge(ACCOUNT, REGTEST, descriptor))).toBe(expected);
    });
  });

  // POP-5: one key takes a key set nobody proved, two take a bound one.
  describe('the move to another account', () => {
    it('takes one proof while no account has bound the key set, with the text of the new request', async () => {
      const { id } = await register(OTHER, keySetBody([DEVICE_B, DEVICE_A, WALLET_KEY]));
      const moved = await bind(ACCOUNT);
      expect(moved).toMatchObject({ id, descriptor: KEY_SET, bound: true });
      await expect(view(OTHER)).resolves.toBeUndefined();
      expect(await code(ultra.account(OTHER, REGTEST, { id }))).toBe('DescriptorNotRegistered');
    });

    it('takes two proofs of different keys once an account has bound it; the challenge stays usable', async () => {
      const id = await funded(OTHER);
      const { challengeId, message } = await ultra.challenge(ACCOUNT, REGTEST, KEY_SET);
      const proofs = [WALLET_KEY, DEVICE_B].map((key) => proofOf(keyOf(key as Fingerprint), message));
      const body = { descriptor: KEY_SET, challengeId };
      for (const proof of proofs) {
        expect(await code(ultra.registerDescriptor(ACCOUNT, REGTEST, { ...body, proofs: [proof] }))).toBe(
          'SecondProofRequired',
        );
      }
      await expect(view(OTHER)).resolves.toMatchObject({ bound: true });
      await expect(ultra.registerDescriptor(ACCOUNT, REGTEST, { ...body, proofs })).resolves.toMatchObject({
        id,
        bound: true,
      });
      // It is where it was moved to, with its addresses and coins, and nowhere else.
      await expect(view(OTHER)).resolves.toBeUndefined();
      await expect(view()).resolves.toMatchObject({ id, bound: true, spendable: 100_000, receive: { index: 1 } });
      expect(await rows('account_wallet_binding')).toBe(1);
    });

    it('ends for good what the other account had prepared, and leaves what it queued', async () => {
      const id = await funded(OTHER);
      const queued = await prepare(id, {}, OTHER);
      await submit(queued, OTHER);
      await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast'`);
      await fund(50_000, { index: 1 });
      const open = await prepare(id, {}, OTHER);
      await bind(ACCOUNT, [WALLET_KEY, DEVICE_A]);
      expect(await code(submit(open, OTHER))).toBe('PrepareExpired');
      expect(await code(ultra.combine(OTHER, REGTEST, { preparedId: open.preparedId, psbts: [open.psbt] }))).toBe(
        'PrepareExpired',
      );
      expect(await code(prepare(id, {}, OTHER))).toBe('DescriptorNotRegistered');
      expect(await rows('btc_outgoing_transaction')).toBe(1);
      // The coins of what was queued stay reserved, those of what was only prepared are free.
      await expect(view()).resolves.toMatchObject({ spendable: 50_000, prepared: [] });
      await expect(prepare(id)).resolves.toMatchObject({ inputs: [{ value: 50_000 }] });
      // Moved back within its lifetime, it is still over.
      await bind(OTHER, [WALLET_KEY, DEVICE_A]);
      expect(await code(submit(open, OTHER))).toBe('PrepareExpired');
    });

    it('keeps a released payment over, with its signatures, whatever becomes of the key set later', async () => {
      const id = await funded(OTHER);
      const open = await prepare(id, {}, OTHER);
      const one = signedBy(open.psbt, [WALLET_KEY]);
      const signed = await combine(open.preparedId, [one, signedBy(open.psbt, [DEVICE_A])], OTHER);
      expect(signed.complete).toBe(true);
      const over = async (when: string, live = 0) => {
        const answers = [
          await code(ultra.submit(OTHER, REGTEST, { preparedId: open.preparedId, psbt: signed.psbt })),
          await code(combine(open.preparedId, [one], OTHER)),
        ];
        expect([when, ...answers]).toEqual([when, 'PrepareExpired', 'PrepareExpired']);
        await expect(send.findConfirmable(open.preparedId, OTHER, REGTEST)).resolves.toMatchObject({ live: false });
        expect(await send.countLive(OTHER)).toBe(live);
      };
      const two: Fingerprint[] = [WALLET_KEY, DEVICE_A];
      await bind(ACCOUNT, two);
      await over('moved');
      await bind(THIRD, two);
      await over('moved to a third account');
      await ultra.removeDescriptor(THIRD, REGTEST, id);
      await over('removed');
      await register(OTHER);
      await over('registered again by its account');
      await bind(OTHER);
      await over('bound again by its account');
      await scan(id);
      await expect(view(OTHER)).resolves.toMatchObject({ bound: true, spendable: 100_000, prepared: [] });
      await expect(prepare(id, {}, OTHER)).resolves.toMatchObject({ inputs: [{ value: 100_000 }] });
      // Only the new payment is live.
      await over('spent again', 1);
    });

    it('ends what an account had prepared from a key set it never proved', async () => {
      // A key set stored before the proofs existed could prepare.
      await funded(OTHER);
      const open = await prepare((await view(OTHER)).id, {}, OTHER);
      await owner.query(`DELETE FROM "account_wallet_binding"`);
      // Its view lists what stands in the way of its removal.
      const unproven = await view(OTHER);
      expect(unproven).toMatchObject({ bound: false, spendable: 0, prepared: [{ preparedId: open.preparedId }] });
      expect(await code(ultra.removeDescriptor(OTHER, REGTEST, unproven.id))).toBe('WalletPaymentPending');
      const { id } = await bind(ACCOUNT);
      expect(await code(submit(open, OTHER))).toBe('PrepareExpired');
      await ultra.removeDescriptor(ACCOUNT, REGTEST, id);
      await bind(OTHER);
      expect(await code(submit(open, OTHER))).toBe('PrepareExpired');
    });

    it.each([true, false])(
      'leaves the other account an address it also watches as a wallet of its own (bound there: %s)',
      async (bound) => {
        const { id } = bound ? await bind(OTHER) : await register(OTHER);
        await scan(id);
        await fund(100_000);
        await watchAlone(OTHER, address(0, 0));
        expect(await rows('btc_address_request')).toBe(0);
        await bind(ACCOUNT, [WALLET_KEY, DEVICE_A]);
        expect(await rows('btc_address_request', `"wallet_account_id" = '${OTHER}'`)).toBe(1);
        // It sees the address and may not spend from it.
        await expect(send.foreignAddresses(REGTEST, OTHER, [address(0, 0)])).resolves.toEqual([address(0, 0)]);
        await ultra.removeDescriptor(ACCOUNT, REGTEST, id);
        await syncKeySets(sync, NETWORK);
        expect(await rows('btc_watched_address')).toBe(1);
        expect(await rows('btc_utxo')).toBe(1);
      },
    );
  });

  // POP-6 and API-14.
  describe('the ownership of its addresses', () => {
    /** A payment of the Bitcoin routes from the first address of the key set, watched as a single address. */
    const foreignPrepare = (account: string) =>
      payments.prepare(account, REGTEST, {
        addresses: [address(0, 0)],
        changeAddress: address(0, 0),
        destination: DESTINATION,
        amount: '20000',
        feeRateSatPerVb: 2,
      } as unknown as BitcoinPrepareRequestDto);

    const mayPrepare = async (account: string) =>
      (await send.foreignAddresses(REGTEST, account, [address(0, 0), address(1, 3)])).length === 0;

    it('goes to the account of the proof, whoever asked for an address, stored the key set or claimed it before', async () => {
      const { id } = await register(OTHER);
      await scan(id);
      await ask(OTHER, address(0, 0));
      await owner.query(
        `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id") VALUES ($1, $2, $3)`,
        [REGTEST, address(1, 3), OTHER],
      );
      expect(await mayPrepare(ACCOUNT)).toBe(false);
      await bind(ACCOUNT);
      expect(await mayPrepare(ACCOUNT)).toBe(true);
      expect(await mayPrepare(OTHER)).toBe(false);
      expect(await rows('btc_address_owner')).toBe(0);
      await fund(100_000);
      // The Bitcoin routes prepare from P2WPKH addresses alone, so only the routes of the key set spend its coins.
      for (const account of [ACCOUNT, OTHER]) {
        expect(await code(foreignPrepare(account))).toBe('AddressInvalid');
      }

      // An address the sync service derives later is the account's as well.
      await scan(id, GAP + 1);
      const later = address(0, GAP);
      await expect(send.foreignAddresses(REGTEST, OTHER, [later])).resolves.toEqual([later]);
      await expect(send.foreignAddresses(REGTEST, ACCOUNT, [later])).resolves.toEqual([]);
    });

    it('keeps the coins of the account: another one prepares, combines and submits nothing of it', async () => {
      const id = await funded();
      const prepared = await prepare(id);
      expect(await code(prepare(id, {}, OTHER))).toBe('DescriptorNotRegistered');
      expect(await code(submit(prepared, OTHER))).toBe('PrepareNotFound');
      expect(await code(ultra.combine(OTHER, REGTEST, { preparedId: prepared.preparedId, psbts: ['x'] }))).toBe(
        'PrepareNotFound',
      );
      expect(await code(ultra.removeDescriptor(OTHER, REGTEST, id))).toBe('DescriptorNotRegistered');
      expect(await code(ultra.account(OTHER, REGTEST, { id }))).toBe('DescriptorNotRegistered');
      await submit(prepared);
      // The binding is the ownership: the submit leaves no row that would outlast it.
      expect(await rows('btc_address_owner')).toBe(0);
    });
  });

  describe('the account view', () => {
    it('names the receive address once the first scan ended, and keeps it while the gap grows', async () => {
      const { id } = await register();
      await expect(view()).resolves.toMatchObject({ receive: null, receiveMissing: 'scanning', scannedAt: null });
      await scan(id);
      const first = { receive: { index: 0, address: address(0, 0) }, receiveMissing: null };
      await expect(view()).resolves.toMatchObject(first);
      // A payment in the mempool moves it, and a new address of the gap waits for its first sync.
      await fund(10_000, { index: 0, height: null });
      await owner.query(`UPDATE "btc_wallet_descriptor" SET "scanned_at" = NULL`);
      await owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index",
           "scripthash", "status") VALUES ($1, $2, $3, 0, $4, $5, 'pending')`,
        [REGTEST, address(0, GAP), id, GAP, 'ab'.repeat(32)],
      );
      const next = { receive: { index: 1, address: address(0, 1) }, receiveMissing: null };
      await expect(view()).resolves.toMatchObject({ ...next, scannedAt: null, complete: false });
      // The payment was replaced by one that does not pay it.
      await owner.query(`DELETE FROM "btc_utxo"`);
      await owner.query(`DELETE FROM "btc_address_transaction"`);
      await synced(address(0, 0));
      await expect(view()).resolves.toMatchObject(first);
      // Used addresses out of order.
      await fund(10_000, { index: 2 });
      await expect(view()).resolves.toMatchObject({ receive: { index: 3, address: address(0, 3) } });
      // The payment of the highest used index was replaced: a lower used one counts.
      await fund(10_000, { index: 0 });
      await unpaid(address(0, 2));
      await expect(view()).resolves.toMatchObject({ receive: { index: 1, address: address(0, 1) } });
    });

    it.each<[0 | 1, string | null]>([
      [0, null],
      [1, null],
      [0, 'history too long'],
      [1, 'history too long'],
    ])('names no address while one of chain %d could not be read (%s)', async (chain, reason) => {
      const { id } = await register();
      await scan(id);
      await fund(10_000);
      const failed = address(chain, 2);
      await owner.query(`UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = $2 WHERE "address" = $1`, [
        failed,
        reason,
      ]);
      await expect(view()).resolves.toMatchObject({ receive: null, receiveMissing: 'sync-error' });
      await owner.query(
        `UPDATE "btc_watched_address" SET "status" = 'synced', "last_error" = NULL, "synced_at" = clock_timestamp()
         WHERE "address" = $1`,
        [failed],
      );
      // Its transactions are not counted yet.
      await expect(view()).resolves.toMatchObject({ receive: null, receiveMissing: 'scanning' });
      await syncKeySets(sync, NETWORK);
      await expect(view()).resolves.toMatchObject({ receive: { index: 1 }, receiveMissing: null });
    });

    it('is the same whoever else holds or watches its addresses', async () => {
      // An address the account and another one used before the key set was registered.
      const before = address(0, 2);
      await owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "scripthash", "status",
           "synced_at", "synced_tip_height") VALUES ($1, $2, $3, $4, 'synced', now(), 200)`,
        [REGTEST, before, OTHER, 'ab'.repeat(32)],
      );
      await watchAlone(ACCOUNT, before);
      await ask(ACCOUNT, before);
      await ask(OTHER, before);
      await fund(30_000, { index: 2 });
      const { id } = await bind();
      await scan(id);
      await watchAlone(ACCOUNT, address(0, 3));
      await watchAlone(OTHER, address(1, 0));
      await ask(OTHER, address(0, 0));
      await expect(view()).resolves.toMatchObject({
        bound: true,
        receive: { index: 3, address: address(0, 3) },
        receiveMissing: null,
        spendable: 30_000,
        balance: { confirmed: 30_000, unconfirmed: 0, total: 30_000 },
        prepared: [],
      });
      const { preparedId, changeAddress } = await prepare(id);
      expect(changeAddress).toBe(address(1, 0));
      await expect(view()).resolves.toMatchObject({ spendable: 0, prepared: [{ preparedId }] });
      await expect(ultra.account(OTHER, REGTEST, {})).resolves.toEqual({
        ownKeys: true,
        wallets: [],
        unresolvedPayment: null,
      });
    });

    it('derives no stored address again, and the one after the last once, also where others hold them', async () => {
      const derived = async (work: () => Promise<unknown>): Promise<string[]> => {
        const derive = jest.spyOn(multisigDescriptor, 'deriveMultisigAddress');
        await work();
        const calls = derive.mock.calls.map(([, chain, index]) => `${chain}/${index}`);
        derive.mockRestore();
        return calls;
      };
      const id = await funded();
      await watchAlone(ACCOUNT, address(0, 1));
      await ask(OTHER, address(0, 0));
      const body = await proven([WALLET_KEY]);
      const move = await proven([WALLET_KEY, DEVICE_A], OTHER);
      // Neither do the addresses of a payment cost a derivation, whatever the number of its inputs.
      const children = jest.spyOn(HDKey.prototype, 'deriveChild');
      expect(await derived(() => view())).toEqual([]);
      expect(await derived(() => prepare(id))).toEqual([]);
      expect(children).not.toHaveBeenCalled();
      children.mockRestore();
      // The answer of a registration names the first address.
      expect(await derived(() => register())).toEqual(['0/0']);
      expect(await derived(() => ultra.registerDescriptor(ACCOUNT, REGTEST, body))).toEqual(['0/0']);
      expect(await derived(() => ultra.registerDescriptor(OTHER, REGTEST, move))).toEqual(['0/0']);
      await fund(10_000, { index: GAP - 1 });
      expect(await derived(() => view(OTHER))).toEqual([`0/${GAP}`]);
      expect(await derived(() => ultra.removeDescriptor(OTHER, REGTEST, id))).toEqual([]);
    });

    it('counts as spendable the confirmed outputs no payment spends or reserves', async () => {
      const { id } = await register();
      await scan(id);
      await fund(100_000);
      await fund(30_000, { index: 1 });
      await fund(7_000, { index: 2, height: null });
      await expect(view()).resolves.toMatchObject({
        spendable: 0,
        balance: { confirmed: 130_000, unconfirmed: 7_000, total: 137_000 },
      });
      await bind();
      await expect(view()).resolves.toMatchObject({ spendable: 130_000, prepared: [] });

      // Reserved by a prepared payment, which the view lists until it ends.
      const prepared = await prepare(id);
      expect(prepared.inputs).toEqual([expect.objectContaining({ value: 100_000 })]);
      await expect(view()).resolves.toMatchObject({
        spendable: 30_000,
        prepared: [
          {
            preparedId: prepared.preparedId,
            expiresAt: prepared.expiresAt,
            destination: DESTINATION,
            amount: 20_000,
            fee: prepared.fee,
          },
        ],
      });
      await payments.cancel(ACCOUNT, REGTEST, prepared.preparedId);
      await expect(view()).resolves.toMatchObject({ spendable: 130_000, prepared: [] });

      // Spent by a transaction in the mempool, from this service or from elsewhere.
      await owner.query(`UPDATE "btc_utxo" SET "spent_by_txid" = $1 WHERE "value" = 30000`, ['cd'.repeat(32)]);
      await expect(view()).resolves.toMatchObject({ spendable: 100_000 });
      await submit(await prepare(id));
      await expect(view()).resolves.toMatchObject({ spendable: 0, prepared: [], utxosComplete: true });
    });

    it('lists a bounded number of outputs, the unconfirmed and the largest, and counts all', async () => {
      const id = await funded();
      await owner.query(
        `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height", "synced_at",
           "key_id")
         SELECT "blockchain", lpad(to_hex(n), 64, '0'), 0, "address", CASE WHEN n = 1 THEN 1 ELSE 1000 + n END, "script",
           CASE WHEN n = 1 THEN NULL ELSE 150 END, now(), "key_id"
         FROM "btc_utxo", generate_series(1, $1::int) AS n`,
        [MAX_KEY_SET_OUTPUTS_IN_VIEW],
      );
      await synced(address(0, 0));
      const wallet = await view(ACCOUNT, id);
      expect(wallet.utxosComplete).toBe(false);
      expect(wallet.utxos).toHaveLength(MAX_KEY_SET_OUTPUTS_IN_VIEW);
      // The order is the one of every account view; the output left out is the smallest confirmed one.
      expect(wallet.utxos[0]).toMatchObject({ value: 1, confirmed: false });
      const values = wallet.utxos.map((utxo) => utxo.value).sort((a, b) => a - b);
      expect([...values.slice(0, 2), ...values.slice(-2)]).toEqual([
        1,
        1003,
        1000 + MAX_KEY_SET_OUTPUTS_IN_VIEW,
        100_000,
      ]);
      const sum =
        100_000 + Array.from({ length: MAX_KEY_SET_OUTPUTS_IN_VIEW - 1 }, (_v, n) => 1002 + n).reduce((a, b) => a + b);
      expect(wallet).toMatchObject({ balance: { confirmed: sum, unconfirmed: 1 }, spendable: sum });
      // A payment takes no more outputs than its signatures are verified for in one request.
      const { code: refused, max } = await refusal(prepare(id, { amount: undefined, sendAll: true }));
      expect(refused).toBe('TooManyInputs');
      expect(max).toBeGreaterThan(100_000);
      expect(max).toBeLessThan(100_000 + (MAX_MULTISIG_INPUTS - 1) * 2_000);
      // The key set holds this amount, but not in the outputs one payment is selected from.
      await expect(refusal(prepare(id, { amount: '1000000' }))).resolves.toMatchObject({ code: 'TooManyInputs', max });
    });
  });

  // API-7 and API-8.
  describe('a payment', () => {
    it('puts its change on the first change address no transaction and no payment uses', async () => {
      const id = await funded();
      await fund(90_000, { index: 1 });
      await fund(80_000, { index: 2 });
      await fund(1_000, { chain: 1, index: 0 });
      const first = await prepare(id);
      expect(first.changeAddress).toBe(address(1, 1));
      const second = await prepare(id);
      expect(second.changeAddress).toBe(address(1, 2));
      // Released: its change address is the next one again.
      await payments.cancel(ACCOUNT, REGTEST, first.preparedId);
      const third = await prepare(id);
      expect(third.changeAddress).toBe(address(1, 1));
      // Queued, then broadcast: taken, although no transaction of the chain pays it yet.
      await submit(third);
      await payments.cancel(ACCOUNT, REGTEST, second.preparedId);
      await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast'`);
      await expect(prepare(id)).resolves.toMatchObject({ changeAddress: address(1, 2) });
    });

    it('waits for the sync service while every derived change address is taken', async () => {
      const id = await funded();
      for (let index = 0; index < GAP; index++) {
        await fund(1_000, { chain: 1, index });
      }
      expect(await code(prepare(id))).toBe('AccountSyncPending');
      await scan(id, GAP + 1);
      await expect(prepare(id)).resolves.toMatchObject({ changeAddress: address(1, GAP) });
    });

    it.each([3600, 180])('can be submitted for %d seconds, the setting of the deployment', async (seconds) => {
      const id = await funded();
      const prepared = await prepare(id, {}, ACCOUNT, service({ keySetPaymentSeconds: seconds }));
      const left = new Date(prepared.expiresAt).getTime() - Date.now();
      expect(left).toBeGreaterThan((seconds - 30) * 1000);
      expect(left).toBeLessThan((seconds + 30) * 1000);
      await owner.query(`UPDATE "bitcoin_prepared_payment" SET "expires_at" = now() - interval '1 second'`);
      expect(await code(submit(prepared))).toBe('PrepareExpired');
      await expect(view()).resolves.toMatchObject({ prepared: [], spendable: 100_000 });
    });

    it('is refused when the key set moved after the request read it', async () => {
      const id = await funded();
      const moved = jest.spyOn(UltraStore.prototype, 'sendState').mockImplementationOnce(async () => {
        await bind(OTHER, [WALLET_KEY, DEVICE_A]);
        return { waiting: false, own: false };
      });
      expect(await code(prepare(id))).toBe('ProofRequired');
      moved.mockRestore();
      expect(await rows('bitcoin_prepared_payment')).toBe(0);
    });

    it('is refused while the stored keys of an address are not those of the address', async () => {
      const id = await funded();
      await owner.query(
        `UPDATE "btc_watched_address" SET "multisig_keys" = (SELECT x."multisig_keys" FROM "btc_watched_address" x
                                                             WHERE x."address" = $2) WHERE "address" = $1`,
        [address(0, 0), address(0, 1)],
      );
      expect(await code(prepare(id))).toBe('AccountSyncPending');
    });

    it('is signed by any two of the three keys', async () => {
      const id = await funded();
      for (const keys of [
        [WALLET_KEY, DEVICE_A],
        [WALLET_KEY, DEVICE_B],
        [DEVICE_A, DEVICE_B],
      ] as Fingerprint[][]) {
        const prepared = await prepare(id);
        await expect(
          ultra.combine(ACCOUNT, REGTEST, {
            preparedId: prepared.preparedId,
            psbts: keys.map((key) => signedBy(prepared.psbt, [key])),
          }),
        ).resolves.toMatchObject({ signatures: [2], complete: true });
        await payments.cancel(ACCOUNT, REGTEST, prepared.preparedId);
      }
    });
  });

  // API-10.
  describe('the removal', () => {
    it('answers 404 for a key set the account does not hold', async () => {
      for (const id of ['nope', UNKNOWN, undefined]) {
        expect(await code(ultra.removeDescriptor(ACCOUNT, REGTEST, id))).toBe('DescriptorNotRegistered');
      }
      expect(await code(ultra.removeDescriptor(ACCOUNT, 'Litecoin', UNKNOWN))).toBe('EsploraNotConfigured');
    });

    it('waits until no payment of it is prepared or queued', async () => {
      const id = await funded();
      const prepared = await prepare(id);
      expect(await code(ultra.removeDescriptor(ACCOUNT, REGTEST, id))).toBe('WalletPaymentPending');
      await submit(prepared);
      expect(await code(ultra.removeDescriptor(ACCOUNT, REGTEST, id))).toBe('WalletPaymentPending');
      await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast'`);
      await expect(ultra.removeDescriptor(ACCOUNT, REGTEST, id)).resolves.toBeUndefined();
    });

    it('brings no cancelled or expired payment back when the key set is registered again', async () => {
      const id = await funded();
      const cancelled = await prepare(id);
      await payments.cancel(ACCOUNT, REGTEST, cancelled.preparedId);
      const expired = await prepare(id);
      await owner.query(`UPDATE "bitcoin_prepared_payment" SET "expires_at" = now() WHERE "id" = $1`, [
        expired.preparedId,
      ]);
      await ultra.removeDescriptor(ACCOUNT, REGTEST, id);
      await bind();
      for (const prepared of [cancelled, expired]) {
        expect(await code(submit(prepared))).toBe('PrepareExpired');
      }
    });

    it('ends the binding and the ownership at once, and its addresses go with the next run of the job', async () => {
      const id = await funded();
      await ultra.removeDescriptor(ACCOUNT, REGTEST, id);
      await expect(ultra.account(ACCOUNT, REGTEST, {})).resolves.toMatchObject({ wallets: [] });
      expect(await code(ultra.account(ACCOUNT, REGTEST, { id }))).toBe('DescriptorNotRegistered');
      expect(await code(prepare(id))).toBe('DescriptorNotRegistered');
      expect(await rows('account_wallet_binding')).toBe(0);
      await syncKeySets(sync, NETWORK);
      for (const table of ['btc_wallet_descriptor', 'btc_watched_address', 'btc_utxo', 'btc_address_transaction']) {
        expect([table, await rows(table)]).toEqual([table, 0]);
      }
    });

    it('leaves an address another account asked for to that account', async () => {
      const id = await funded();
      await ask(OTHER, address(0, 0));
      await expect(send.foreignAddresses(REGTEST, OTHER, [address(0, 0)])).resolves.toEqual([address(0, 0)]);
      await ultra.removeDescriptor(ACCOUNT, REGTEST, id);
      await syncKeySets(sync, NETWORK);
      await expect(send.foreignAddresses(REGTEST, OTHER, [address(0, 0)])).resolves.toEqual([]);
      expect(await rows('btc_watched_address')).toBe(1);
      expect(await rows('btc_utxo')).toBe(1);
      expect(await rows('btc_wallet_descriptor')).toBe(0);
    });

    it('keeps a single address of it the account watches as a wallet of its own', async () => {
      const id = await funded();
      await watchAlone(ACCOUNT, address(0, 0));
      await ultra.removeDescriptor(ACCOUNT, REGTEST, id);
      await syncKeySets(sync, NETWORK);
      expect(await rows('btc_address_request', `"wallet_account_id" = '${ACCOUNT}'`)).toBe(1);
      expect(await rows('btc_watched_address')).toBe(1);
      expect(await rows('btc_utxo')).toBe(1);
    });

    it('of an unbound key set also deletes what submits had claimed of its addresses', async () => {
      const { id } = await register();
      await scan(id);
      await owner.query(
        `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id") VALUES ($1, $2, $3)`,
        [REGTEST, address(0, 0), ACCOUNT],
      );
      await ultra.removeDescriptor(ACCOUNT, REGTEST, id);
      expect(await rows('btc_address_owner')).toBe(0);
    });

    it('leaves the account free to register it again, before and after the job ran', async () => {
      const id = await funded();
      await ultra.removeDescriptor(ACCOUNT, REGTEST, id);
      // Any account registers it again, not bound and to be scanned from the start.
      const again = await register(OTHER);
      expect(again).toMatchObject({ id, bound: false });
      await expect(view(OTHER)).resolves.toMatchObject({ receive: null, receiveMissing: 'scanning' });
      await syncKeySets(sync, NETWORK);
      expect(await rows('btc_wallet_descriptor')).toBe(1);
      await ultra.removeDescriptor(OTHER, REGTEST, id);
      await syncKeySets(sync, NETWORK);
      const fresh = await register();
      expect(fresh.id).not.toBe(id);
      expect(fresh.bound).toBe(false);
    });
  });

  describe('the answers as @dfx.swiss/core types them', () => {
    it('carry every typed field, and two the client does not type yet', async () => {
      expect(differences('WalletUltraDescriptorChallenge', await ultra.challenge(ACCOUNT, REGTEST, KEY_SET))).toEqual(
        [],
      );
      expect(differences('WalletUltraDescriptorResponse', await register())).toEqual(['bound is not typed']);
      const { id } = await bind();
      const wallet = async () => {
        const shown = await view();
        expect(differences('WalletUltraWallet', shown)).toEqual(['utxosComplete is not typed']);
        return shown;
      };
      const scanning = await wallet();
      expect(scanning.receive).toBeNull();
      expect(RECEIVE_MISSING).toContain(scanning.receiveMissing);

      await scan(id);
      await fund(100_000);
      await fund(50_000, { index: 1, height: null });
      const prepared = await prepare(id);
      expect(differences('WalletUltraPrepare', prepared)).toEqual([]);
      expect(prepared.inputs.flatMap((input) => differences('WalletBitcoinPrepareInput', input))).toEqual([]);
      expect(prepared.outputs.flatMap((output) => differences('WalletBitcoinPrepareOutput', output))).toEqual([]);
      expect(prepared.outputs.map((output) => output.kind).sort()).toEqual(['change', 'destination']);

      const shown = await wallet();
      expect(shown.receiveMissing).toBeNull();
      expect(differences('WalletReceive', shown.receive)).toEqual([]);
      expect(differences('WalletBitcoinBalance', shown.balance)).toEqual([]);
      for (const [type, items, count] of [
        ['WalletUltraAddress', shown.addresses, 2 * GAP],
        ['WalletBitcoinAccountUtxo', shown.utxos, 2],
        ['WalletBitcoinHistoryEntry', shown.history, 2],
        ['WalletUltraPreparedPayment', shown.prepared, 1],
      ] as const) {
        expect([type, items.length, items.flatMap((item: unknown) => differences(type, item))]).toEqual([
          type,
          count,
          [],
        ]);
      }

      const partial = await combine(prepared.preparedId, [signedBy(prepared.psbt, [WALLET_KEY])]);
      expect(differences('WalletUltraCombineResponse', partial)).toEqual([]);
      expect(partial).toMatchObject({ signatures: [1], complete: false });
      expect(differences('WalletBitcoinSubmit', (await submit(prepared)).body)).toEqual([]);
      const answer = await ultra.account(ACCOUNT, REGTEST, { id });
      expect(differences('WalletUltraAccount', answer)).toEqual([]);
      expect(answer.ownKeys).toBe(true);
      expect(answer.wallets[0].outgoing).toHaveLength(1);
      for (const payment of [...answer.wallets[0].outgoing, answer.unresolvedPayment]) {
        expect(differences('WalletBitcoinOutgoing', payment)).toEqual([]);
      }
      expect(differences('WalletUltraAccount', await ultra.account(OTHER, REGTEST, {}))).toEqual([]);
    });
  });

  describe('another account', () => {
    it('is told of the ids of the account what it is told of unknown ones, on every route', async () => {
      const id = await funded();
      const { challengeId, message } = await ultra.challenge(ACCOUNT, REGTEST, KEY_SET);
      const proofs = [WALLET_KEY, DEVICE_A].map((key) => proofOf(keyOf(key as Fingerprint), message));
      const open = await prepare(id);
      const psbt = signedBy(open.psbt);
      const own = { id, preparedId: open.preparedId, challengeId };
      const unknown = { id: UNKNOWN, preparedId: UNKNOWN, challengeId: UNKNOWN };
      const routes: [string, (ids: typeof own) => Promise<unknown>][] = [
        [
          'descriptor',
          (ids) =>
            ultra.registerDescriptor(OTHER, REGTEST, { descriptor: KEY_SET, challengeId: ids.challengeId, proofs }),
        ],
        ['account', (ids) => ultra.account(OTHER, REGTEST, { id: ids.id })],
        ['descriptor/delete', (ids) => ultra.removeDescriptor(OTHER, REGTEST, ids.id)],
        ['prepare', (ids) => prepare(ids.id, {}, OTHER)],
        ['combine', (ids) => combine(ids.preparedId, [psbt], OTHER)],
        ['submit', (ids) => ultra.submit(OTHER, REGTEST, { preparedId: ids.preparedId, psbt })],
        ['prepare/:prepareId/cancel', (ids) => payments.cancel(OTHER, REGTEST, ids.preparedId)],
        ['submit of the Bitcoin routes', (ids) => payments.submit(OTHER, REGTEST, { prepareId: ids.preparedId, psbt })],
      ];
      const before = await ultra.account(ACCOUNT, REGTEST, {});
      for (const [name, route] of routes) {
        expect([name, await refusal(route(own))]).toEqual([name, await refusal(route(unknown))]);
      }
      await expect(send.findConfirmable(open.preparedId, OTHER, REGTEST)).resolves.toBeUndefined();
      const nothing = { ownKeys: true, wallets: [], unresolvedPayment: null };
      await expect(ultra.account(OTHER, REGTEST, {})).resolves.toEqual(nothing);
      await expect(ultra.account(ACCOUNT, REGTEST, {})).resolves.toEqual(before);

      // Nor does it learn of a payment on its way.
      await submit(open);
      await expect(ultra.account(OTHER, REGTEST, {})).resolves.toEqual(nothing);
    });

    it('does not learn whether the key set is bound before it proves a key of it', async () => {
      await register();
      const unbound = await refusal(register(OTHER));
      await bind();
      expect(await refusal(register(OTHER))).toEqual(unbound);
      expect(unbound.code).toBe('DescriptorRegisteredElsewhere');
      const asked = await ultra.challenge(OTHER, REGTEST, KEY_SET);
      expect(Object.keys(asked).sort()).toEqual(['challengeId', 'expiresAt', 'message']);
    });
  });

  describe('two requests at once', () => {
    /** The codes of the refused ones, null for an answered one. */
    const outcomes = (...requests: Promise<unknown>[]): Promise<(string | null)[]> =>
      Promise.all(
        requests.map((request) =>
          request.then(
            () => null,
            (error: unknown) => {
              if (error instanceof HttpException) {
                return (error.getResponse() as { code: string }).code;
              }
              throw error;
            },
          ),
        ),
      );
    const holders = async (): Promise<string[]> => {
      const held = [];
      for (const account of [ACCOUNT, OTHER, THIRD]) {
        if ((await ultra.account(account, REGTEST, {})).wallets.length > 0) {
          held.push(account);
        }
      }
      return held;
    };
    const two: Fingerprint[] = [WALLET_KEY, DEVICE_A];

    it('bind the key set to one account: the second one needs a second proof', async () => {
      const bodies = [await proven([WALLET_KEY], ACCOUNT), await proven([DEVICE_A], OTHER)];
      const codes = await outcomes(
        ultra.registerDescriptor(ACCOUNT, REGTEST, bodies[0]),
        ultra.registerDescriptor(OTHER, REGTEST, bodies[1]),
      );
      expect([...codes].sort()).toEqual(['SecondProofRequired', null].sort());
      const winner = codes[0] === null ? ACCOUNT : OTHER;
      expect(await holders()).toEqual([winner]);
      await expect(view(winner)).resolves.toMatchObject({ bound: true });
      expect(await rows('account_wallet_binding')).toBe(1);
    });

    it('move the key set one after the other: one account holds it', async () => {
      await funded(THIRD);
      const bodies = [await proven(two, ACCOUNT), await proven(two, OTHER)];
      expect(
        await outcomes(
          ultra.registerDescriptor(ACCOUNT, REGTEST, bodies[0]),
          ultra.registerDescriptor(OTHER, REGTEST, bodies[1]),
        ),
      ).toEqual([null, null]);
      const [holder, ...others] = await holders();
      expect(others).toEqual([]);
      expect(holder).not.toBe(THIRD);
      await expect(view(holder)).resolves.toMatchObject({ bound: true, spendable: 100_000 });
      expect(await rows('account_wallet_binding')).toBe(1);
    });

    it('move and remove it: the account of the proofs holds it either way', async () => {
      const id = await funded(OTHER);
      const body = await proven(two);
      const [moved, removed] = await outcomes(
        ultra.registerDescriptor(ACCOUNT, REGTEST, body),
        ultra.removeDescriptor(OTHER, REGTEST, id),
      );
      expect(moved).toBeNull();
      expect([null, 'DescriptorNotRegistered']).toContain(removed);
      expect(await holders()).toEqual([ACCOUNT]);
      await expect(view()).resolves.toMatchObject({ bound: true });
      expect(await rows('account_wallet_binding')).toBe(1);
    });

    it('move it and prepare from it: nothing the other account prepared is left', async () => {
      const id = await funded(OTHER);
      const body = await proven(two);
      const [moved, prepared] = await outcomes(
        ultra.registerDescriptor(ACCOUNT, REGTEST, body),
        prepare(id, {}, OTHER),
      );
      expect(moved).toBeNull();
      expect([null, 'ProofRequired', 'DescriptorNotRegistered']).toContain(prepared);
      expect(await send.countLive(OTHER)).toBe(0);
      await expect(view()).resolves.toMatchObject({ spendable: 100_000 });
    });

    it('move it and submit a payment of it: it is queued before the move, or over', async () => {
      const id = await funded(OTHER);
      const open = await prepare(id, {}, OTHER);
      const body = await proven(two);
      const [moved, submitted] = await outcomes(ultra.registerDescriptor(ACCOUNT, REGTEST, body), submit(open, OTHER));
      expect(moved).toBeNull();
      expect([null, 'PrepareExpired']).toContain(submitted);
      expect(await rows('btc_outgoing_transaction')).toBe(submitted === null ? 1 : 0);
      await expect(view()).resolves.toMatchObject({ spendable: submitted === null ? 0 : 100_000 });
    });

    it('remove it and prepare from it: a payment keeps the key set', async () => {
      const id = await funded();
      const [removed, prepared] = await outcomes(ultra.removeDescriptor(ACCOUNT, REGTEST, id), prepare(id));
      if (prepared === null) {
        expect(removed).toBe('WalletPaymentPending');
        await expect(view()).resolves.toMatchObject({ bound: true, prepared: [{ amount: 20_000 }] });
      } else {
        expect([removed, await holders(), await send.countLive(ACCOUNT)]).toEqual([null, [], 0]);
        expect(['ProofRequired', 'DescriptorNotRegistered']).toContain(prepared);
      }
    });
  });

  // CONTRIBUTING.md, "Hard rule": the transaction of the change tells every account that sees it, and wakes the job.
  describe('its events', () => {
    const LIVE = 'wallet_account_changed';
    const REQUESTED = 'btc_address_requested';
    const KEYS = 'btc_wallet_keys';
    const MARKERS = 'key_set_events_test_marker';
    let listen: Client;
    let received: { channel: string; payload: string }[] = [];
    let markersSent = 0;
    let lastMarker = 0;

    beforeAll(async () => {
      listen = new Client({ connectionString: testDatabaseUrl() });
      await listen.connect();
      listen.on('notification', ({ channel, payload = '' }) => {
        if (channel === MARKERS) {
          lastMarker = Number(payload);
        } else {
          received.push({ channel, payload });
        }
      });
      for (const channel of [LIVE, REQUESTED, KEYS, MARKERS]) {
        await listen.query(`LISTEN "${channel}"`);
      }
    });

    afterAll(async () => {
      await listen?.end();
    });

    /** Waits until the notifications of every committed write arrived: Postgres delivers them in the order of the commits. */
    async function settle(): Promise<void> {
      markersSent += 1;
      const sent = markersSent;
      await listen.query('SELECT pg_notify($1, $2)', [MARKERS, String(sent)]);
      await pollUntil(() => lastMarker >= sent);
    }

    /** What `write` sent: the accounts told, and the ids of the work of the two jobs. */
    async function notified(write: () => Promise<unknown>) {
      await settle();
      received = [];
      await write();
      await settle();
      const named = (channel: string) =>
        received
          .filter((each) => each.channel === channel)
          .map(({ payload }) => payload.slice(REGTEST.length + 1))
          .sort();
      return {
        accounts: [
          ...new Set(received.filter(({ channel }) => channel === LIVE).map(({ payload }) => payload.split(':')[0])),
        ].sort(),
        requested: named(REQUESTED),
        keys: named(KEYS),
      };
    }

    const requests = async (): Promise<string[]> =>
      (
        await owner.query(`SELECT "id" FROM "address_request_work" WHERE "blockchain" = $1 ORDER BY "id"`, [REGTEST])
      ).map(({ id }: { id: string }) => id);

    beforeEach(async () => {
      await owner.query(`DELETE FROM "address_request_work"`);
    });

    it('tell the account of a registration and wake the job that scans it, with a proof and without', async () => {
      const registered = await notified(() => register());
      expect(registered).toEqual({ accounts: [ACCOUNT], requested: await requests(), keys: [] });
      expect(registered.requested).toHaveLength(1);
      // The key set is there already: only the binding is new.
      const bound = await notified(() => bind());
      expect(bound).toEqual({ accounts: [ACCOUNT], requested: [], keys: [] });
      await owner.query(`DELETE FROM "btc_wallet_descriptor"`);
      await owner.query(`DELETE FROM "address_request_work"`);
      const both = await notified(() => bind());
      expect(both).toEqual({ accounts: [ACCOUNT], requested: await requests(), keys: [] });
      expect(both.requested).toHaveLength(1);
    });

    it('tell nobody of a refused registration', async () => {
      await bind();
      expect(await notified(() => register(OTHER).catch(() => undefined))).toEqual({
        accounts: [],
        requested: [],
        keys: [],
      });
    });

    it('tell both accounts of a move', async () => {
      await funded();
      const { accounts } = await notified(() => bind(OTHER, [WALLET_KEY, DEVICE_A]));
      expect(accounts).toEqual([ACCOUNT, OTHER]);
    });

    it('tell the account of a removal and wake the job that takes the key set apart, and the one that scans it again', async () => {
      const id = await funded();
      const removed = await notified(() => ultra.removeDescriptor(ACCOUNT, REGTEST, id));
      expect(removed).toMatchObject({ accounts: [ACCOUNT], requested: [] });
      expect(removed.keys).toContain(id);
      expect(await presentKeySetWork(sync, REGTEST)).toEqual([id]);
      const again = await notified(() => register());
      expect(again.accounts).toEqual([ACCOUNT]);
      expect(again.requested).toHaveLength(1);
      expect(await presentKeySetWork(sync, REGTEST)).toEqual([]);
    });

    it('wake the job for an address without its keys, and tell the account when it waits no more', async () => {
      const { id } = await bind();
      const target = address(0, 0);
      const added = await notified(() =>
        owner.query(
          `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index",
             "status", "synced_at") VALUES ($1, $2, $3, 0, 0, 'synced', now())`,
          [REGTEST, target, id],
        ),
      );
      expect(new Set(added.keys)).toEqual(new Set([`${id}:${target}`]));
      expect(await presentKeySetWork(sync, REGTEST)).toEqual([`${id}:${target}`]);
      const filled = await notified(() => syncKeySets(sync, NETWORK));
      expect(filled.accounts).toEqual([ACCOUNT]);
      expect(await presentKeySetWork(sync, REGTEST)).toEqual([]);
      // Nothing is left, so the next run says nothing.
      expect(await notified(() => syncKeySets(sync, NETWORK))).toEqual({ accounts: [], requested: [], keys: [] });
    });

    it('tell the account when the scan ends and when it begins again, and not in between', async () => {
      const { id } = await bind();
      const set = (scannedAt: string) =>
        notified(() =>
          owner.query(
            `UPDATE "btc_wallet_descriptor" SET "scanned_at" = ${scannedAt},
               "first_scanned_at" = COALESCE("first_scanned_at", ${scannedAt}) WHERE "id" = $1`,
            [id],
          ),
        );
      expect((await set('now()')).accounts).toEqual([ACCOUNT]);
      expect((await set('now()')).accounts).toEqual([]);
      expect((await set('NULL')).accounts).toEqual([ACCOUNT]);
    });

    it('tell the account of a prepared payment', async () => {
      const id = await funded();
      expect((await notified(() => prepare(id))).accounts).toEqual([ACCOUNT]);
    });
  });
});
