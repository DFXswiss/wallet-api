import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pause, testEnded, throwIfEnded } from '../../support/poll';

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

/**
 * Polls `check` until it gives a value. It has no deadline of its own (A38: a test never fails for a time) and ends
 * with the test (test/support/poll.ts). Each new error of the check is printed with `what`, so a test that hangs still
 * says what it waited for and why.
 */
export async function waitFor<T>(what: string, check: () => Promise<T | undefined | null | false>): Promise<T> {
  const signal = testEnded();
  let last = '';
  for (;;) {
    throwIfEnded(signal);
    let value: T | undefined | null | false = undefined;
    try {
      value = await check();
    } catch (error) {
      if (String(error) !== last) {
        last = String(error);
        console.warn(`still waiting for ${what}: ${last}`);
      }
    }
    // Also after the step: a test that is over never goes on with what its wait found.
    throwIfEnded(signal);
    if (value) {
      return value;
    }
    await pause(250);
  }
}
