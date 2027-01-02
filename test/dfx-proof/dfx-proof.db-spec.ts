import { createHash } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { MAINNET_PARAMS, TESTNET_PARAMS } from '../../src/bitcoin/bitcoin-network';
import { API_ROLE } from '../../src/database/database-roles';
import {
  BitcoinPreparedPayment,
  PasskeyAddress,
  PasskeyChallenge,
  PasskeyCredential,
  PasskeyDiagnostic,
  WalletAccount,
} from '../../src/entities';
import { PasskeyService } from '../../src/passkey/passkey.service';
import { p2pkh, p2wpkh } from '../bitcoin-fixtures';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { featuresWith } from '../wallet-features.fixtures';
import { SignText, bitcoinKey, evmAddress, evmKey, sparkKey } from './address-keys.fixtures';
import { MESSAGE, askChallenge, askProof, proofApp, proofKey, prove, signerOf } from './dfx-proof.fixtures';

// CONTRIBUTING.md "Password accounts are equal to PRF accounts": the session `one` is of a PRF account, `two` of a
// password account.
const PRF = '00000000-0000-4000-8000-0000000000e6';
const PASSWORD = '00000000-0000-4000-8000-0000000000e7';
const OTHER = '00000000-0000-4000-8000-0000000000e8';
const SESSIONS = { one: PRF, two: PASSWORD, other: OTHER };
const ACCOUNTS: [string, string][] = [
  ['one', PRF],
  ['two', PASSWORD],
];
const SECRET = '00000000-0000-4000-8000-0000000000c1';

const address = (seed: number) => p2wpkh(seed, MAINNET_PARAMS);
const EVM = evmAddress(1);

describe('the addresses a statement is made for (README, "DFX sign-in statement")', () => {
  const { key: signingKey, signer } = proofKey();
  let owner: DataSource;
  let api: DataSource;
  let app: INestApplication;
  let baseUrl: string;

  const register = (account: string, chain: string, value: string) =>
    owner.query(`INSERT INTO "passkey_address" ("wallet_account_id", "chain", "address") VALUES ($1, $2, $3)`, [
      account,
      chain,
      value,
    ]);

  /** A descriptor of the account and one address the sync service derived from it. */
  const derive = async (
    account: string,
    value: string,
    { blockchain = 'Bitcoin', script = 'wpkh', secret = null as string | null } = {},
  ) => {
    // The form the table demands: a key is 130 hex digits, an Ultra wallet has three of them.
    const key = createHash('sha256').update(value).digest('hex').repeat(3).slice(0, 130);
    const [descriptor, accountKey] =
      script === 'wsh' ? [`wsh(sortedmulti(2,${value}))`, `wsh:${key.repeat(3)}`] : [`${script}(${value})`, key];
    const [{ id }] = await owner.query(
      `INSERT INTO "btc_wallet_descriptor"
         ("blockchain", "wallet_account_id", "descriptor", "account_key", "encrypted_secret_id")
       VALUES ($1, $2, $3, $4, $5) RETURNING "id"`,
      [blockchain, account, descriptor, accountKey, secret],
    );
    await owner.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index")
       VALUES ($1, $2, $3, 0, 0)`,
      [blockchain, value, id],
    );
  };

  /** The address when the answer is the signature for it, else the code of the refusal. */
  const outcome = async (token: string, value: string, sign: SignText) => {
    const { status, body } = await prove(baseUrl, value, sign, token);
    if (status !== 200) {
      return body.code;
    }
    expect(signerOf(body.signature, `${MESSAGE}${value}`)).toBe(signer);
    return value;
  };
  const UNKNOWN = 'DfxProofAddressUnknown';
  const INVALID = 'DfxProofInvalid';

  /** The body of a statement with a fresh challenge, signed with the key of the address `address(1)`. */
  const signedBody = async (token: string) => {
    const { body } = await askChallenge(baseUrl, { address: address(1) }, token);
    return { address: address(1), challenge: body.challenge as string, signature: bitcoinKey(1)(body.message) };
  };

  beforeAll(async () => {
    owner = await freshSchema();
    const url = new URL(testDatabaseUrl());
    url.searchParams.set('options', `-c role=${API_ROLE}`);
    api = new DataSource({
      type: 'postgres',
      url: url.toString(),
      entities: [
        WalletAccount,
        PasskeyCredential,
        PasskeyChallenge,
        PasskeyAddress,
        PasskeyDiagnostic,
        BitcoinPreparedPayment,
      ],
    });
    await api.initialize();
    const passkeys = new PasskeyService(
      api.getRepository(PasskeyCredential),
      api.getRepository(PasskeyChallenge),
      {} as any,
      {} as any,
      api,
      {} as any,
      featuresWith({}),
    );
    ({ app, baseUrl } = await proofApp({
      sessions: SESSIONS,
      dataSource: api,
      passkeys,
      config: { key: signingKey, message: MESSAGE },
    }));
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await api?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    await owner.query(`TRUNCATE "wallet_account" CASCADE`);
    await owner.query(`DELETE FROM "passkey_challenge"`);
    await owner.query(
      `INSERT INTO "wallet_account" ("id", "seed_protection") VALUES ($1, 'prf'), ($2, 'password'), ($3, 'prf')`,
      [PRF, PASSWORD, OTHER],
    );
  });

  it.each(ACCOUNTS)(
    'takes the registered addresses of the session %s, by the rules of their chain',
    async (token, account) => {
      await register(account, 'bitcoin', address(1));
      await register(account, 'ethereum', EVM);
      await register(account, 'spark', VALID_SPARK_ADDRESS);
      const proofs: [string, SignText][] = [
        [address(1), bitcoinKey(1)],
        [address(1).toUpperCase(), bitcoinKey(1)],
        [EVM, evmKey(1)],
        [EVM.toLowerCase(), evmKey(1)],
        [VALID_SPARK_ADDRESS, sparkKey(1n)],
      ];
      for (const [value, sign] of proofs) {
        expect(await outcome(token, value, sign)).toBe(value);
      }
    },
  );

  it.each(ACCOUNTS)(
    'takes the derived addresses of the wallet and of an imported seed of the session %s',
    async (token, account) => {
      await owner.query(
        `INSERT INTO "encrypted_secret"
         ("id", "wallet_account_id", "purpose", "format_version", "alg", "nonce", "ciphertext")
       VALUES ($1, $2, 'imported-seed', 1, 'A256GCM', $3, $4)`,
        [SECRET, account, Buffer.alloc(12), Buffer.alloc(32)],
      );
      const legacy = p2pkh(5, MAINNET_PARAMS);
      const test = p2wpkh(4, TESTNET_PARAMS);
      await derive(account, address(2));
      await derive(account, address(3), { secret: SECRET });
      await derive(account, test, { blockchain: 'BitcoinMutinynet' });
      await derive(account, legacy, { script: 'pkh', secret: SECRET });
      expect(await outcome(token, address(2), bitcoinKey(2))).toBe(address(2));
      expect(await outcome(token, address(2).toUpperCase(), bitcoinKey(2))).toBe(address(2).toUpperCase());
      expect(await outcome(token, address(3), bitcoinKey(3))).toBe(address(3));
      expect(await outcome(token, test, bitcoinKey(4))).toBe(test);
      // A kind of address whose signature is not checked here.
      expect(await outcome(token, legacy, bitcoinKey(5))).toBe(UNKNOWN);
    },
  );

  it.each(ACCOUNTS)('refuses every other address of the session %s with the same answer', async (token, account) => {
    // Another account's, registered and derived.
    await register(OTHER, 'bitcoin', address(1));
    await register(OTHER, 'ethereum', EVM);
    await derive(OTHER, address(2));
    // Only watched: a single address, an extended public key, and an address that was merely asked for.
    const wallets: [string, string | null, string][] = [
      ['address', null, address(3)],
      ['xpub', 'wpkh(watched)', address(4)],
    ];
    for (const [kind, descriptor, value] of wallets) {
      const [{ id }] = await owner.query(
        `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain", "descriptor", "account_key")
         VALUES ($1, $2, 'Bitcoin', $3, $3) RETURNING "id"`,
        [account, kind, descriptor],
      );
      await owner.query(
        `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type")
         VALUES ($1, $2, 'Bitcoin', $3, 'wpkh')`,
        [id, account, value],
      );
    }
    for (const value of [address(3), address(4), address(5)]) {
      await owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id") VALUES ('Bitcoin', $1, $2)`,
        [value, account],
      );
      await owner.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address") VALUES ('Bitcoin', $1, $2)`,
        [account, value],
      );
    }
    // An address several keys sign for.
    await derive(account, address(6), { script: 'wsh' });
    // 7 is nobody's. The right key alone is not enough for any of them.
    for (const seed of [1, 2, 3, 4, 5, 6, 7]) {
      expect(await outcome(token, address(seed), bitcoinKey(seed))).toBe(UNKNOWN);
    }
    expect(await outcome(token, EVM, evmKey(1))).toBe(UNKNOWN);
  });

  it.each(ACCOUNTS)('needs the signature of the address key from the session %s', async (token, account) => {
    await register(account, 'bitcoin', address(1));
    await register(account, 'ethereum', EVM);
    await register(account, 'spark', VALID_SPARK_ADDRESS);
    // A registered descriptor alone makes no statement either.
    await derive(account, address(2));
    const others: [string, SignText][] = [
      [address(1), () => 'none'],
      [address(1), bitcoinKey(9)],
      [EVM, evmKey(9)],
      [VALID_SPARK_ADDRESS, sparkKey(9n)],
      [address(2), () => 'none'],
      [address(2), bitcoinKey(9)],
    ];
    for (const [value, sign] of others) {
      expect(await outcome(token, value, sign)).toBe(INVALID);
    }
    expect((await askProof(baseUrl, { address: address(1) }, token)).status).toBe(400);
  });

  it('gives the statement to the account that has the key, whoever else registered the address', async () => {
    await register(PRF, 'bitcoin', address(1));
    await register(OTHER, 'bitcoin', address(1));
    await owner.query(
      `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id") VALUES ('Bitcoin', $1, $2)`,
      [address(1), OTHER],
    );
    expect(await outcome('other', address(1), bitcoinKey(9))).toBe(INVALID);
    expect(await outcome('one', address(1), bitcoinKey(1))).toBe(address(1));
  });

  it('takes a challenge once, within its lifetime, and only in its own session', async () => {
    await register(PRF, 'bitcoin', address(1));
    await register(PASSWORD, 'bitcoin', address(1));
    const code = async (body: unknown, token = 'one') => (await askProof(baseUrl, body, token)).body.code;

    const used = await signedBody('one');
    expect((await askProof(baseUrl, used)).status).toBe(200);
    expect(await code(used)).toBe(INVALID);

    const expired = await signedBody('one');
    await owner.query(`UPDATE "passkey_challenge" SET "expires_at" = now() WHERE "challenge" = $1`, [
      expired.challenge,
    ]);
    expect(await code(expired)).toBe(INVALID);

    const foreign = await signedBody('one');
    expect(await code(foreign, 'two')).toBe(INVALID);
    expect((await askProof(baseUrl, foreign)).status).toBe(200);

    // A challenge of another purpose is none of these.
    const other = await signedBody('one');
    await owner.query(`UPDATE "passkey_challenge" SET "purpose" = 'step-up' WHERE "challenge" = $1`, [other.challenge]);
    expect(await code(other)).toBe(INVALID);
  });

  it.each<[string, string, string, SignText]>([
    ['ethereum', EVM, `0x${EVM.slice(2).toUpperCase()}`, evmKey(1)],
    ['bitcoin', address(1), address(1).toUpperCase(), bitcoinKey(1)],
  ])('uses up a challenge that was made for another spelling of the %s address', async (chain, first, sent, sign) => {
    await register(PRF, chain, first);
    const { body } = await askChallenge(baseUrl, { address: first });
    const text = body.message.replace(`address: ${first}\n`, `address: ${sent}\n`);
    expect(text).not.toBe(body.message);
    const { challenge } = body;
    const changed = await askProof(baseUrl, { address: sent, challenge, signature: sign(text) });
    expect([changed.status, changed.body.code]).toEqual([403, INVALID]);
    expect(await owner.query(`SELECT 1 FROM "passkey_challenge" WHERE "used_at" IS NULL`)).toEqual([]);
    expect((await askProof(baseUrl, { address: first, challenge, signature: sign(body.message) })).status).toBe(403);
  });

  it('keeps a challenge for 5 minutes, and the five newest of a session', async () => {
    await register(PRF, 'bitcoin', address(1));
    const bodies = [];
    for (let count = 0; count < 6; count += 1) {
      bodies.push(await signedBody('one'));
    }
    const rows = await owner.query(
      `SELECT "wallet_account_id" AS "account", round(extract(epoch FROM "expires_at" - now()) / 60)::int AS "minutes"
       FROM "passkey_challenge" WHERE "purpose" = 'address-proof'`,
    );
    expect(rows).toEqual(Array(5).fill({ account: PRF, minutes: 5 }));
    const statuses = [];
    for (const body of bodies) {
      statuses.push((await askProof(baseUrl, body)).status);
    }
    expect(statuses).toEqual([403, 200, 200, 200, 200, 200]);
  });
});
