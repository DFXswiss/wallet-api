import { randomBytes } from 'node:crypto';
import { bytesOf, sha256, verifyCompact } from './simulator-formats';
import { issueInvoice } from './simulator-invoices';
import { LedgerStore, readLedger } from './simulator-ledger';

/**
 * The simulated LNURL server (docs/sync-service.md, "Spark simulator: a test double only"): Lightning addresses `<name>@<domain>` of
 * simulated wallets, in the simulator's ledger, without DNS, HTTP or any other network. Its interface:
 *
 * - `register`: what the SDK's `registerLightningAddress` does against Breez's LNURL server: it has the device sign the
 *   register message (`signMessage` of the wallet's signer), checks the signature with the identity key and stores the
 *   name. Its failures carry the texts the SDK reports for the server's answers: `name-taken` (409 `name already
 *   taken`), `rate-limited` (429), and the signer's refusal passed on unchanged (`sign-refused`); success is
 *   `registered`.
 * - `payRequest` and `requestInvoice`: LNURL-pay (LUD-06, LUD-16) of a registered address; the invoice is a simulated
 *   BOLT11 invoice of the address's wallet, paid like any other invoice of the simulator.
 *
 * Only the job `spark.address` reaches `register`, and only while `lightningAddress` is on: only then does a simulated
 * instance get an LNURL domain (`lnurlDomainOf`, `spark-sdk-build.ts`), and the proxy signer forwards a `signMessage`
 * only in that job, as the register message of the job's row (`lnurlSignRefusal`). While it is off a register through
 * a simulated instance fails before any signature.
 */

/** Registers the server accepts per identity and UTC day; more answer 429. */
export const LNURL_REGISTERS_PER_DAY = 5;

/** Smallest and largest amount of an LNURL-pay invoice, in millisatoshis (1 sat to 0.1 BTC of play money). */
export const LNURL_MIN_SENDABLE_MSAT = 1_000;
export const LNURL_MAX_SENDABLE_MSAT = 10_000_000_000;

/** A name of the server: lower-case letters, digits, `.`, `_` and `-`, at most 64 characters. */
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The register message as the LNURL server verifies it (version 2), the form the device signs for its own name. */
export function registerMessage(domain: string, name: string, description: string, timestamp: number): Buffer {
  const descriptionHash = sha256(description).toString('hex');
  return Buffer.from(['breez-lnurl:v2', 'register', domain, name, descriptionHash, String(timestamp)].join('\n'));
}

/** The domain of the SDK's `lnurlDomain` (`http://<domain>`, or the bare domain). */
export function lnurlHost(lnurlDomain: string): string {
  return lnurlDomain.replace(/^https?:\/\//, '').replace(/\/+$/, '');
}

const day = (nowMs: number) => new Date(nowMs).toISOString().slice(0, 10);

export type LnurlPayRequest = {
  tag: 'payRequest';
  callback: string;
  minSendable: number;
  maxSendable: number;
  metadata: string;
};

export type LnurlError = { status: 'ERROR'; reason: 'not-found' | 'invalid-amount' };

export class SimulatedLnurlServer {
  constructor(
    private readonly store: LedgerStore,
    private readonly now: () => number,
  ) {}

  /**
   * Registers `username` on the domain of `lnurlDomain` for `identity`. `sign` is the wallet's `signMessage`; without
   * a domain (the SDK has no LNURL server then) the register fails as the SDK does.
   */
  async register(request: {
    lnurlDomain: string | undefined;
    identity: string;
    username: string;
    description?: string;
    sign: (message: Uint8Array) => Promise<unknown>;
  }): Promise<{ lightningAddress: string }> {
    if (!request.lnurlDomain) {
      throw new Error('lnurl server is not configured');
    }
    const domain = lnurlHost(request.lnurlDomain);
    const name = request.username;
    if (!NAME.test(name)) {
      throw new Error('Network error (status 400): invalid username');
    }
    const nowMs = this.now();
    const message = registerMessage(domain, name, request.description ?? '', Math.floor(nowMs / 1000));
    const signature = bytesOf(Object(await request.sign(new Uint8Array(message))).bytes);
    if (!signature || !verifyCompact(signature, message, request.identity)) {
      throw new Error('Network error (status 401): invalid signature');
    }
    const address = `${name}@${domain}`;
    return this.store.transaction((state) => {
      const holder = Object.hasOwn(state.addresses, address) ? state.addresses[address] : undefined;
      if (holder && holder.identity !== request.identity) {
        throw new Error('Network error (status 409): name already taken');
      }
      const today = day(nowMs);
      const used = state.registers[request.identity];
      const count = used?.day === today ? used.count : 0;
      if (count >= LNURL_REGISTERS_PER_DAY) {
        throw new Error('Network error (status 429): too many requests');
      }
      state.registers[request.identity] = { day: today, count: count + 1 };
      state.addresses[address] = { identity: request.identity, registeredAt: nowMs };
      return { state, result: { lightningAddress: address } };
    });
  }

  /** The identity of a registered Lightning address (any case), or undefined. */
  resolve(address: string): Promise<string | undefined> {
    const key = address.trim().toLowerCase();
    return readLedger(this.store, (state) =>
      Object.hasOwn(state.addresses, key) ? state.addresses[key].identity : undefined,
    );
  }

  /** The LNURL-pay request (LUD-06) of a registered address, as `/.well-known/lnurlp/<name>` answers it. */
  async payRequest(address: string): Promise<LnurlPayRequest | LnurlError> {
    const key = address.trim().toLowerCase();
    if ((await this.resolve(key)) === undefined) {
      return { status: 'ERROR', reason: 'not-found' };
    }
    return {
      tag: 'payRequest',
      callback: `simulator:lnurlp/${key}`,
      minSendable: LNURL_MIN_SENDABLE_MSAT,
      maxSendable: LNURL_MAX_SENDABLE_MSAT,
      metadata: JSON.stringify([
        ['text/plain', `Pay to ${key}`],
        ['text/identifier', key],
      ]),
    };
  }

  /**
   * The callback of the pay request: a simulated BOLT11 invoice of the address's wallet over `amountMsat` (whole sats
   * within the bounds of `payRequest`), described `Pay to <address>`.
   */
  async requestInvoice(address: string, amountMsat: number): Promise<{ status: 'OK'; pr: string } | LnurlError> {
    const key = address.trim().toLowerCase();
    if (
      !Number.isSafeInteger(amountMsat) ||
      amountMsat % 1000 !== 0 ||
      amountMsat < LNURL_MIN_SENDABLE_MSAT ||
      amountMsat > LNURL_MAX_SENDABLE_MSAT
    ) {
      return { status: 'ERROR', reason: 'invalid-amount' };
    }
    const nowMs = this.now();
    const pr = await this.store.transaction((state) => {
      if (!Object.hasOwn(state.addresses, key)) {
        return { state, result: undefined };
      }
      const invoice = issueInvoice(state, {
        identity: state.addresses[key].identity,
        paymentHash: sha256(randomBytes(32)).toString('hex'),
        amountSats: amountMsat / 1000,
        description: `Pay to ${key}`,
        nowMs,
        faucet: false,
      });
      return { state, result: invoice };
    });
    return pr === undefined ? { status: 'ERROR', reason: 'not-found' } : { status: 'OK', pr };
  }
}
