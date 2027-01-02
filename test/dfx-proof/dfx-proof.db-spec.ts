import { INestApplication } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DataSource } from 'typeorm';
import { MAINNET_PARAMS, TESTNET_PARAMS } from '../../src/bitcoin/bitcoin-network';
import { API_ROLE } from '../../src/database/database-roles';
import { p2pkh, p2wpkh } from '../bitcoin-fixtures';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { MESSAGE, askProof, proofApp, proofKey, signerOf } from './dfx-proof.fixtures';

// CONTRIBUTING.md "Password accounts are equal to PRF accounts": the session `one` is of a PRF account, `two` of a
// password account.
const PRF = '00000000-0000-4000-8000-0000000000e6';
const PASSWORD = '00000000-0000-4000-8000-0000000000e7';
const OTHER = '00000000-0000-4000-8000-0000000000e8';
const SESSIONS = { one: PRF, two: PASSWORD };
const ACCOUNTS: [string, string][] = Object.entries(SESSIONS);
const SECRET = '00000000-0000-4000-8000-0000000000c1';

const address = (seed: number) => p2wpkh(seed, MAINNET_PARAMS);
const EVM = '0x52908400098527886E0F7030069857D2E4169EE7';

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

  const own = (account: string, value: string) =>
    owner.query(
      `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id") VALUES ('Bitcoin', $1, $2)`,
      [value, account],
    );

  /** The address when the answer is the signature for it, else the error. */
  const outcome = async (token: string, value: string) => {
    const { status, body } = await askProof(baseUrl, { address: value }, token);
    if (status !== 200) {
      return body;
    }
    expect(signerOf(body.signature, `${MESSAGE}${value}`)).toBe(signer);
    return value;
  };
  const UNKNOWN = { statusCode: 404, code: 'DfxProofAddressUnknown', message: 'DfxProofAddressUnknown' };

  beforeAll(async () => {
    owner = await freshSchema();
    const url = new URL(testDatabaseUrl());
    url.searchParams.set('options', `-c role=${API_ROLE}`);
    api = new DataSource({ type: 'postgres', url: url.toString() });
    await api.initialize();
    ({ app, baseUrl } = await proofApp({
      sessions: SESSIONS,
      dataSource: api,
      config: { key: signingKey, message: MESSAGE },
    }));
  });

  afterAll(async () => {
    await app?.close();
    await api?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    await owner.query(`TRUNCATE "wallet_account" CASCADE`);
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
      for (const value of [address(1), address(1).toUpperCase(), EVM, EVM.toLowerCase(), VALID_SPARK_ADDRESS]) {
        expect(await outcome(token, value)).toBe(value);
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
      const legacy = p2pkh(3, MAINNET_PARAMS);
      const test = p2wpkh(4, TESTNET_PARAMS);
      await derive(account, address(2));
      await derive(account, legacy, { script: 'pkh', secret: SECRET });
      await derive(account, test, { blockchain: 'BitcoinMutinynet' });
      for (const value of [address(2), address(2).toUpperCase(), legacy, test]) {
        expect(await outcome(token, value)).toBe(value);
      }
      expect(await outcome(token, legacy.toLowerCase())).toEqual(UNKNOWN);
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
    // 7 is nobody's.
    for (const value of [1, 2, 3, 4, 5, 6, 7].map(address).concat(EVM)) {
      expect(await outcome(token, value)).toEqual(UNKNOWN);
    }
  });

  it('leaves an address to the account that owns it', async () => {
    await register(PRF, 'bitcoin', address(1));
    await derive(PRF, address(2));
    await own(PRF, address(1));
    await own(PRF, address(2));
    expect(await outcome('one', address(1))).toBe(address(1));
    expect(await outcome('one', address(2))).toBe(address(2));

    await owner.query(`UPDATE "btc_address_owner" SET "wallet_account_id" = $1`, [OTHER]);
    expect(await outcome('one', address(1))).toEqual(UNKNOWN);
    expect(await outcome('one', address(2))).toEqual(UNKNOWN);
  });
});
