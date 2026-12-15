import { lookup } from 'node:dns/promises';
import type { SyncLogger } from '../logger';
import {
  lightningAddress,
  lightningAddressDescription,
  lightningAddressName,
} from './lightning-address-name';
import type { SdkInstance } from './sdk-port';
import { SignJob, SignRefusedError, SignStoppedError, SignTimeoutError } from './sign-bridge';
import type { SparkAddressStore, LightningAddressRetry } from './spark-address-store';
import type { LightningAddressConfig } from './spark-config';

/** The codes of a failed register (docs/lightning-address.md, section 6). */
export const LIGHTNING_ADDRESS_ERRORS = {
  signRefused: 'sign-refused',
  signTimeout: 'sign-timeout',
  unreachable: 'unreachable',
  serverError: 'server-error',
  rateLimited: 'rate-limited',
  nameTaken: 'name-taken',
} as const;

export type LightningAddressError = (typeof LIGHTNING_ADDRESS_ERRORS)[keyof typeof LIGHTNING_ADDRESS_ERRORS];

/**
 * The code of an error of a register, or `undefined` when the sync service is stopping (the row stays `requested` and
 * is tried again from the time its attempt set). The device's answers reach the job as the signer bridge's errors, or
 * as their text inside the SDK's error; the LNURL server's answers as the SDK's `Network error (status <code>)` with
 * the server's body (`breez-sdk/core/src/lnurl.rs`). The text is matched, never stored.
 */
export function lightningAddressErrorCode(error: unknown): LightningAddressError | undefined {
  if (error instanceof SignStoppedError) {
    return undefined;
  }
  if (error instanceof SignRefusedError) {
    return LIGHTNING_ADDRESS_ERRORS.signRefused;
  }
  if (error instanceof SignTimeoutError) {
    return LIGHTNING_ADDRESS_ERRORS.signTimeout;
  }
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (message.includes('signer bridge stopped')) {
    return undefined;
  }
  if (message.includes('signer request refused')) {
    return LIGHTNING_ADDRESS_ERRORS.signRefused;
  }
  if (message.includes('signer request timed out')) {
    return LIGHTNING_ADDRESS_ERRORS.signTimeout;
  }
  const status = /status (\d{3})/.exec(message)?.[1];
  if (status === '409' && /name already taken|name is reserved/.test(message)) {
    return LIGHTNING_ADDRESS_ERRORS.nameTaken;
  }
  if (status === '429') {
    return LIGHTNING_ADDRESS_ERRORS.rateLimited;
  }
  // A request that reached no server; an answer the SDK could not read (`failed to deserialize`) is the server's.
  if (
    status === undefined &&
    !message.includes('deserialize') &&
    /request failure|fetch failed|connect|network|timed out|timeout/.test(message)
  ) {
    return LIGHTNING_ADDRESS_ERRORS.unreachable;
  }
  return LIGHTNING_ADDRESS_ERRORS.serverError;
}

/** When a register that failed with `code` is tried again (section 6). */
export function lightningAddressRetry(code: LightningAddressError): LightningAddressRetry {
  if (code === LIGHTNING_ADDRESS_ERRORS.nameTaken) {
    return 'never';
  }
  return code === LIGHTNING_ADDRESS_ERRORS.rateLimited ? 'day' : 'backoff';
}

/** The open wallet the job works on: its SDK instance and the label of its sign requests. */
export type AddressWallet = {
  accountId: string;
  identityPublicKey: string;
  sdk: SdkInstance;
  /** Labels the wallet's sign requests from now on until its current work ends (see SparkWallets). */
  setJob(job: SignJob): void;
};

export type SparkAddressesDependencies = {
  config: LightningAddressConfig;
  store: SparkAddressStore;
  log: SyncLogger;
  /** Every address `domain` resolves to in this container (the host entry of section 3); `dns.lookup` by default. */
  resolve?: (domain: string) => Promise<string[]>;
};

async function resolveAll(domain: string): Promise<string[]> {
  return (await lookup(domain, { all: true, verbatim: true })).map((entry) => entry.address);
}

/**
 * The job `spark.address` for one open wallet (docs/lightning-address.md, section 7), run on the wallet's work queue:
 *
 * 1. Reads the row of the session's identity on the address domain, inserts it as `requested` with the derived name
 *    (section 5) when it is missing, and moves it to the session's account when it belongs to another. A `registered`
 *    row is never registered again, a row that failed with `name-taken` never again, and any other row only when its
 *    next attempt is due; the attempt is claimed, with its next attempt, before the SDK is called.
 * 2. Registers nothing unless the address domain resolves to exactly the LNURL server's private address (the host entry
 *    of the sync service's container), so a missing entry never sends a register over the public network.
 * 3. Labels the wallet's work `address`, bound to the row (its id, domain and name), and calls
 *    `registerLightningAddress` with the row's name and the description `Pay to <name>@<domain>`. The SDK asks the
 *    proxy signer for one `signMessage`, which forwards only the register message of this row (`lnurlSignRefusal`).
 * 4. An answer whose address is exactly `<name>@<domain>` makes the row `registered`; anything else `failed` with the
 *    code of section 6 and its next attempt. `name-taken` raises an alert (an error in the log).
 */
export class SparkAddresses {
  private readonly resolve: (domain: string) => Promise<string[]>;

  constructor(private readonly deps: SparkAddressesDependencies) {
    this.resolve = deps.resolve ?? resolveAll;
  }

  async run(wallet: AddressWallet): Promise<void> {
    const { domain } = this.deps.config;
    const { store, log } = this.deps;
    let row = await store.row(domain, wallet.identityPublicKey);
    if (!row) {
      await store.insert(
        wallet.accountId,
        wallet.identityPublicKey,
        domain,
        lightningAddressName(domain, wallet.identityPublicKey),
      );
      row = await store.row(domain, wallet.identityPublicKey);
      if (!row) {
        return;
      }
    }
    if (row.accountId !== wallet.accountId) {
      await store.moveTo(row.id, wallet.accountId);
    }
    if (
      row.status === 'registered' ||
      (row.status === 'failed' && row.errorCode === LIGHTNING_ADDRESS_ERRORS.nameTaken) ||
      !row.due ||
      !(await store.claim(row.id))
    ) {
      return;
    }
    if (!(await this.routeReady())) {
      log.warn('spark lightning address not registered: the address domain does not resolve to the LNURL server', {
        account: wallet.accountId,
      });
      await store.failed(row.id, LIGHTNING_ADDRESS_ERRORS.unreachable, 'backoff');
      return;
    }
    wallet.setJob({ job: 'address', jobRef: row.id, register: { domain, name: row.name } });
    let answered: string;
    try {
      const info = await wallet.sdk.registerLightningAddress({
        username: row.name,
        description: lightningAddressDescription(row.name, domain),
      });
      answered = info.lightningAddress;
    } catch (error) {
      const code = lightningAddressErrorCode(error);
      if (code === undefined) {
        return;
      }
      if (code === LIGHTNING_ADDRESS_ERRORS.nameTaken) {
        log.error('spark lightning address name taken', { account: wallet.accountId });
      } else {
        log.warn('spark lightning address not registered', { account: wallet.accountId, code });
      }
      await store.failed(row.id, code, lightningAddressRetry(code));
      return;
    }
    if (answered !== lightningAddress(row.name, domain)) {
      log.warn('spark lightning address not registered', {
        account: wallet.accountId,
        code: LIGHTNING_ADDRESS_ERRORS.serverError,
      });
      await store.failed(row.id, LIGHTNING_ADDRESS_ERRORS.serverError, 'backoff');
      return;
    }
    await store.registered(row.id);
  }

  /** True when the address domain resolves to the LNURL server's private address and to nothing else. */
  private async routeReady(): Promise<boolean> {
    const { domain, serverAddress } = this.deps.config;
    try {
      const addresses = await this.resolve(domain);
      return addresses.length > 0 && addresses.every((address) => address === serverAddress);
    } catch {
      return false;
    }
  }
}
