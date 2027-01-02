import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { BITCOIN_NETWORKS, readDestination } from '../../src/bitcoin/bitcoin-network';
import { HOSTED_BITCOIN_BLOCKCHAINS } from '../../src/bitcoin/chain/chain-networks';
import {
  WALLET_NETWORKS,
  bitcoinAddressNetworks,
  chainNetworks,
  isTestNetwork,
  networkFamily,
} from '../../src/config/wallet-networks';
import { BURN_ADDRESS, p2mrScriptOfAddress } from '../../src/waystone/live/live-keys';

// The coins of the Waystone test network never count towards a balance, a total, a value or a limit with real value,
// and never mix with a payment or an address of another network (README.md, "Shared mode"): their rows are in tables of
// their own that no other code reads, and their addresses are of no other network. The portfolio takes their balance in
// only through the source in the Waystone folders, always as a test value (`testValue`).

const ROOT = resolve(__dirname, '../..');
const SOURCE = join(ROOT, 'src');
const OWN = ['src/waystone/', 'src/sync/waystone/'];

const files = readdirSync(SOURCE, { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.ts'))
  .map((name) => {
    const path = join(SOURCE, name);
    return { path: relative(ROOT, path).replaceAll('\\', '/'), text: readFileSync(path, 'utf8') };
  });
const isOwn = (path: string) => OWN.some((directory) => path.startsWith(directory));

/** The tables the SQL of a source reads or writes; `extract(epoch FROM "column")` names none. */
const tablesOf = (text: string) =>
  [...text.matchAll(/(?<!extract\(\w+\s+)\b(?:FROM|JOIN|INTO|UPDATE)\s+"(\w+)"/gi)].map((match) => match[1]);

describe('the Waystone test network apart from everything with real value', () => {
  it('has tables no code outside of it names: no balance, portfolio, history, price or limit reads them itself', () => {
    const others = files.filter(({ path }) => !isOwn(path) && !path.startsWith('src/migrations/'));
    expect(others.length).toBeGreaterThan(100);
    expect(others.filter(({ text }) => /\bwaystone_[a-z]/.test(text)).map(({ path }) => path)).toEqual([]);
  });

  it('reads and writes no table of another network: besides its own only the account and the state of its scan', () => {
    const own = files.filter(({ path }) => isOwn(path));
    const tables = new Set(own.flatMap(({ text }) => tablesOf(text)));
    expect(tables).toContain('waystone_payment');
    // `sync_job_state` holds when the jobs of the sync service ran, no coin and no amount of any network.
    expect([...tables].filter((table) => !table.startsWith('waystone_')).sort()).toEqual([
      'sync_job_state',
      'wallet_account',
    ]);
    // Each statement on it, one where it is written and one where it is read, names the one row of the Waystone scan.
    const statements = own.flatMap(({ text }) => [
      ...text.matchAll(/`[^`]*\b(?:FROM|JOIN|INTO|UPDATE)\s+"sync_job_state"[^`]*`,\s*\[(\w+)/g),
    ]);
    expect(own.flatMap(({ text }) => tablesOf(text)).filter((table) => table === 'sync_job_state')).toHaveLength(2);
    expect(statements.map((match) => match[1])).toEqual(['WAYSTONE_UTXO_STATE', 'WAYSTONE_UTXO_STATE']);
  });

  it('is a test network of no family, served by no address chain and no Bitcoin blockchain', () => {
    expect(isTestNetwork('Waystone')).toBe(true);
    expect(networkFamily('Waystone')).toBeUndefined();
    for (const chain of ['bitcoin', 'ethereum', 'spark'] as const) {
      expect(chainNetworks(chain)).not.toContain('Waystone');
    }
    expect(Object.keys(BITCOIN_NETWORKS)).not.toContain('Waystone');
    expect(HOSTED_BITCOIN_BLOCKCHAINS).not.toContain('Waystone');
  });

  it('has addresses that are a destination on no Bitcoin network and never one of mainnet', () => {
    expect(p2mrScriptOfAddress(BURN_ADDRESS)).toBeDefined();
    expect(bitcoinAddressNetworks(BURN_ADDRESS)).not.toContain('Bitcoin');
    for (const network of Object.values(BITCOIN_NETWORKS)) {
      expect(readDestination(network, BURN_ADDRESS)).toBeUndefined();
    }
  });

  it.each([
    ['a mainnet P2WPKH address', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'],
    ['a mainnet P2TR address', 'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0'],
    ['a mainnet base58 address', '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2'],
    ['a testnet address', 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'],
  ])('takes %s for no destination of a Waystone payment', (_case, address) => {
    expect(p2mrScriptOfAddress(address)).toBeUndefined();
    expect(WALLET_NETWORKS.filter((network) => bitcoinAddressNetworks(address).includes(network))).not.toContain(
      'Waystone',
    );
  });
});
