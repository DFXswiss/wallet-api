import { HDKey } from '@scure/bip32';
import { DataSource } from 'typeorm';
import { BITCOIN_NETWORKS } from '../../src/bitcoin/bitcoin-network';
import {
  descriptorAccountKey,
  descriptorChecksum,
  parseWalletDescriptor,
} from '../../src/bitcoin/chain/wallet-descriptor';
import { TEST_VERSIONS, testAccount } from './support/chain-fixtures';
import { freshSchema } from './support/database';

const MIGRATION = 'DescriptorAccountKey1798300000000';

const withChecksum = (body: string): string => `${body}#${descriptorChecksum(body)}`;

/** A mainnet BIP-84 account descriptor (xpub). */
function mainnetDescriptor(seed: Buffer): string {
  const master = HDKey.fromMasterSeed(seed);
  const xpub = master.derive("m/84'/0'/0'").publicExtendedKey;
  return withChecksum(`wpkh([${master.fingerprint.toString(16).padStart(8, '0')}/84h/0h/0h]${xpub}/<0;1>/*)`);
}

/** The descriptor with its account key re-encoded with another parent fingerprint and child number. */
function reencoded(body: string): string {
  const text = (/\](tpub[^/]+)\//.exec(body) as RegExpExecArray)[1];
  const key = HDKey.fromExtendedKey(text, TEST_VERSIONS);
  const other = new HDKey({
    versions: TEST_VERSIONS,
    depth: 3,
    parentFingerprint: 0x01020304,
    index: 0x80000005,
    chainCode: key.chainCode as Uint8Array,
    publicKey: key.publicKey as Uint8Array,
  }).publicExtendedKey;
  return withChecksum(body.replace(text, other));
}

describe('migration DescriptorAccountKey', () => {
  let source: DataSource;

  beforeAll(async () => {
    source = await freshSchema();
  });

  afterAll(async () => {
    await migrateWith([]);
    await source.destroy();
  });

  const applied = async (): Promise<boolean> =>
    (await source.query(`SELECT 1 FROM "migrations" WHERE "name" = $1`, [MIGRATION])).length > 0;

  const hasColumn = async (): Promise<boolean> =>
    (
      await source.query(
        `SELECT 1 FROM information_schema.columns
         WHERE table_name = 'btc_wallet_descriptor' AND column_name = 'account_key'`,
      )
    ).length > 0;

  /**
   * The rows before the migration, then the migration (down first when it is applied, together with every later
   * migration). Answers the inserted ids.
   */
  async function migrateWith(rows: [blockchain: string, descriptor: string][]): Promise<string[]> {
    while (await applied()) {
      await source.undoLastMigration();
    }
    expect(await hasColumn()).toBe(false);
    await source.query('TRUNCATE "btc_wallet_descriptor" CASCADE');
    const ids: string[] = [];
    for (const [blockchain, descriptor] of rows) {
      const [row] = await source.query(
        `INSERT INTO "btc_wallet_descriptor" ("blockchain", "descriptor") VALUES ($1, $2) RETURNING "id"`,
        [blockchain, descriptor],
      );
      ids.push(row.id);
    }
    await source.runMigrations();
    return ids;
  }

  it('fills the account key of the stored descriptors of every network from their key material', async () => {
    const regtest = testAccount(Buffer.alloc(32, 3)).descriptor;
    const mainnet = mainnetDescriptor(Buffer.alloc(32, 4));
    const [regtestId, mainnetId] = await migrateWith([
      ['BitcoinRegtest', regtest],
      ['Bitcoin', mainnet],
    ]);
    const keys = await source.query(`SELECT "id", "account_key" FROM "btc_wallet_descriptor" ORDER BY "blockchain"`);
    expect(keys).toEqual([
      {
        id: mainnetId,
        account_key: descriptorAccountKey(parseWalletDescriptor(mainnet, BITCOIN_NETWORKS.Bitcoin)),
      },
      {
        id: regtestId,
        account_key: descriptorAccountKey(parseWalletDescriptor(regtest, BITCOIN_NETWORKS.BitcoinRegtest)),
      },
    ]);
    expect(keys[0].account_key).toMatch(/^[0-9a-f]{130}$/);
  });

  it('stops without a change when one account key is stored twice for a blockchain', async () => {
    const account = testAccount(Buffer.alloc(32, 5));
    const run = migrateWith([
      ['BitcoinRegtest', account.descriptor],
      ['BitcoinRegtest', reencoded(account.body)],
      ['BitcoinRegtest', testAccount(Buffer.alloc(32, 6)).descriptor],
    ]);
    await expect(run).rejects.toThrow(
      /holds one account key more than once; resolve these rows first: BitcoinRegtest \(/,
    );
    const ids = (await source.query(`SELECT "id" FROM "btc_wallet_descriptor" ORDER BY "id"`)).map(
      (row: { id: string }) => row.id,
    );
    expect(ids).toHaveLength(3);
    expect(await applied()).toBe(false);
    expect(await hasColumn()).toBe(false);
  });

  it('stops without a change on a stored descriptor whose key cannot be read', async () => {
    const run = migrateWith([['BitcoinRegtest', 'wpkh(x)']]);
    await expect(run).rejects.toThrow(
      /btc_wallet_descriptor [0-9a-f-]{36}: the account key of the descriptor cannot be read/,
    );
    expect(await applied()).toBe(false);
    expect(await hasColumn()).toBe(false);
  });
});
