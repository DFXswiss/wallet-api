import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(__dirname, '../../..');

/** Runs `docker compose` of the repository (profile regtest) and answers its output. */
export function compose(...args: string[]): string {
  return execFileSync('docker', ['compose', '--profile', 'regtest', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** `bitcoin-cli` in the bitcoind container of docker-compose.yml. */
export function cli(...args: string[]): string {
  return compose('exec', '-T', 'bitcoind', 'bitcoin-cli', '-regtest', '-datadir=/home/bitcoin/.bitcoin', ...args);
}

export function cliJson<T>(...args: string[]): T {
  return JSON.parse(cli(...args)) as T;
}

/** The cookie of bitcoind, copied to a file of this test run, for the sync service's RPC client. */
export function cookieFile(): string {
  const cookie = compose('exec', '-T', 'bitcoind', 'cat', '/home/bitcoin/.bitcoin/regtest/.cookie');
  const file = join(mkdtempSync(join(tmpdir(), 'wallet-sync-regtest-')), 'cookie');
  writeFileSync(file, cookie, { mode: 0o600 });
  return file;
}

/** A funded wallet `t` in the node (created or loaded). */
export function fundedWallet(): string {
  const wallets = cliJson<string[]>('listwallets');
  if (!wallets.includes('t')) {
    try {
      cli('loadwallet', 't');
    } catch {
      cli('createwallet', 't');
    }
  }
  const address = cli('-rpcwallet=t', 'getnewaddress');
  if (Number(cli('-rpcwallet=t', 'getbalance')) < 10) {
    cli('generatetoaddress', '101', address);
  }
  return address;
}

export function mine(blocks: number, address: string): string[] {
  return cliJson<string[]>('generatetoaddress', String(blocks), address);
}

export function send(address: string, btc: string): string {
  return cli('-rpcwallet=t', '-named', 'sendtoaddress', `address=${address}`, `amount=${btc}`, 'fee_rate=2');
}

export async function waitFor<T>(
  what: string,
  check: () => Promise<T | undefined | null | false>,
  timeoutMs = 60_000,
): Promise<T> {
  const started = Date.now();
  let last: unknown;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await check();
      if (value) {
        return value;
      }
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ''}`);
}
