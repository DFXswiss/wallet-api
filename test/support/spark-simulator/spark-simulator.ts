import { randomBytes, randomUUID } from 'node:crypto';
import type {
  SdkBuilderLike,
  SdkConfig,
  SdkEvent,
  SdkInstance,
  SdkModule,
  SdkPayment,
  SdkSignerObject,
  SdkUnsignedPackage,
} from '../../../src/sync/spark/sdk-port';
import type { LeafStore } from '../../../src/sync/spark/sign-context';
import type { ClaimLeafSource } from '../../../src/sync/spark/spark-wallets';
import { SIMULATOR_ERRORS, SparkSimulatorError } from './simulator-error';
import {
  MAINNET_SSP_IDENTITY_PUBLIC_KEY,
  SIMULATED_NODE_PUBLIC_KEY,
  SIMULATED_OPERATORS,
  SIMULATED_THRESHOLD,
  bytesOf,
  invoiceAmountSats,
  sparkAddressIdentity,
  sparkAddressOf,
  verifyCompact,
} from './simulator-formats';
import { FaucetCaps, isFaucetInvoice, issueInvoice, lightningFeeSats, settleFaucet } from './simulator-invoices';
import { claimLeafInput, leafClaim, simulatedClaimLeaves, simulatedLeafStore } from './simulator-leaves';
import {
  LeafClaim,
  LedgerPackage,
  LedgerPayment,
  LedgerState,
  LedgerStore,
  balanceOf,
  readLedger,
} from './simulator-ledger';
import { SimulatedLnurlServer } from './simulator-lnurl';
import { PostgresPoolFactory, ledgerStore } from './simulator-store';

/**
 * The Spark simulator (docs/sync-service.md, "Spark simulator: a test double only"): an `SdkModule` that stands in for
 * Breez SDK Spark in isolated offline automated tests only. It lives under `test/support/`, which the default build
 * (`npm run build`, `tsconfig.build.json`) never compiles, so no deployed server can load it: every deployed server runs
 * the SDK on mainnet while Spark is on. Tests inject it through the loader of `sparkModule` (`SparkSdkLoader`); the
 * hermetic entrypoint `test/support/sync-hermetic-main.ts` does the same. It imports nothing of the SDK and opens no
 * connection but the one to its own storage.
 *
 * It keeps the device flow real: every step at which the SDK would ask the device's signer, it asks the proxy signer
 * as well, with arguments of the SDK's shapes, so the device checks and signs as against mainnet: the operator login
 * (`signAuthenticationChallenge`, verified with the identity key), the Lightning receive (`prepareLightningReceive`, whose
 * payment hash the invoice carries), the claim of every incoming transfer (`prepareClaim`, in a sync) and the signed
 * package of a send. Addresses, invoices and packages have the mainnet shapes the device accepts (simulator-formats.ts).
 * Value moves only in the simulator's ledger (play money): between simulated wallets, from the faucet, and to a
 * simulated external sink for any other invoice.
 */

type Plan = {
  amountSat: number;
  feeSat: number;
  target: Record<string, unknown>;
  receiver: string;
  pays: LedgerPackage['pays'];
};

type Context = {
  store: LedgerStore;
  lnurl: SimulatedLnurlServer;
  faucet: FaucetCaps;
  now: () => number;
};

const own = <T>(record: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

/** The fields of a plain object in key order: the stored package may come back with its keys in another order. */
const canonical = (value: unknown) => {
  const record = Object(value) as Record<string, unknown>;
  return JSON.stringify(
    Object.keys(record)
      .sort()
      .map((key) => [key, record[key]]),
  );
};

function toSdkPayment(payment: LedgerPayment): SdkPayment {
  const details: Record<string, unknown> =
    payment.method === 'spark'
      ? { type: 'spark' }
      : {
          type: 'lightning',
          invoice: payment.invoice,
          description: payment.description,
          destinationPubkey: SIMULATED_NODE_PUBLIC_KEY,
          htlcDetails: {
            paymentHash: payment.paymentHash,
            expiryTime: 0,
            status: payment.status === 'completed' ? 'preimageShared' : 'waitingForPreimage',
          },
        };
  return {
    id: payment.id,
    paymentType: payment.paymentType,
    status: payment.status,
    amount: BigInt(payment.amount),
    fees: BigInt(payment.fees),
    timestamp: payment.timestamp,
    method: payment.method,
    details,
  };
}

/** One simulated wallet: the `SdkInstance` of one identity, with the device's proxy signer. */
export class SimulatedWallet implements SdkInstance {
  private loggedIn = false;
  private closed = false;
  /** The prepares of this instance: only these may be built into a package. */
  private readonly plans = new WeakMap<object, Plan>();

  constructor(
    private readonly context: Context,
    readonly identity: string,
    private readonly signer: SdkSignerObject,
    private readonly lnurlDomain: string | undefined,
  ) {}

  private sign(method: string, ...args: unknown[]): Promise<unknown> {
    return (this.signer[method] as (...rest: unknown[]) => Promise<unknown>)(...args);
  }

  private open(): void {
    if (this.closed) {
      throw new SparkSimulatorError(SIMULATOR_ERRORS.closed);
    }
  }

  /**
   * The simulated operator login, once per instance (the SDK caches its operator session): the device signs a
   * `spark_authn.Challenge` issued to this wallet's identity now (the only bytes the proxy signer forwards to
   * `signAuthenticationChallenge`, src/sync/spark/login-challenge.ts), and the signature must verify with the identity
   * key.
   */
  private async login(): Promise<void> {
    this.open();
    if (this.loggedIn) {
      return;
    }
    const challenge = operatorChallenge(this.identity, Math.floor(Date.now() / 1000));
    const answer = await this.sign('signAuthenticationChallenge', new Uint8Array(challenge));
    const signature = bytesOf(Object(answer).bytes);
    if (!signature || !verifyCompact(signature, challenge, this.identity)) {
      throw new SparkSimulatorError(SIMULATOR_ERRORS.loginRefused);
    }
    this.loggedIn = true;
  }

  async getInfo(_request: { ensureSynced?: boolean }): Promise<{ identityPubkey: string; balanceSats: number }> {
    this.open();
    const balanceSats = await readLedger(this.context.store, (state) => balanceOf(state, this.identity));
    return { identityPubkey: this.identity, balanceSats };
  }

  /** Lets the faucet pay this wallet's faucet invoices, then claims every pending incoming transfer on the device. */
  async syncWallet(_request: Record<string, never>): Promise<unknown> {
    await this.login();
    const { store, faucet, now } = this.context;
    await store.transaction((state) => {
      settleFaucet(state, this.identity, now(), faucet);
      return { state, result: undefined };
    });
    const pending = await readLedger(store, (state) =>
      state.payments.filter(
        (payment) =>
          payment.identity === this.identity && payment.paymentType === 'receive' && payment.status === 'pending',
      ),
    );
    for (const payment of pending) {
      const [leafId, claim] = await store.transaction((state) => ({ state, result: this.claimLeaf(state, payment) }));
      await this.sign('prepareClaim', {
        transferId: payment.id,
        senderIdentityPublicKey: [...Buffer.from(payment.sender as string, 'hex')],
        leaves: [claimLeafInput(leafId, claim)],
        operatorRecipients: SIMULATED_OPERATORS,
        threshold: SIMULATED_THRESHOLD,
      });
      await store.transaction((state) => {
        const claimed = state.payments.find(
          (entry) => entry.identity === this.identity && entry.id === payment.id && entry.paymentType === 'receive',
        ) as LedgerPayment;
        claimed.status = 'completed';
        state.leaves[leafId].status = 'available';
        return { state, result: undefined };
      });
    }
    return {};
  }

  /**
   * The leaf a pending receive brings, worth the transfer, with its claim: the one made at an earlier claim attempt
   * that did not complete (claimed again with the same bytes, as the SDK repeats a claim), else a new one. The sync
   * service reads it for the claim's sign context (`simulatedClaimLeaves`).
   */
  private claimLeaf(state: LedgerState, payment: LedgerPayment): [string, LeafClaim] {
    const made = Object.entries(state.leaves).find(
      ([, leaf]) => leaf.identity === this.identity && leaf.transferId === payment.id && leaf.status === 'claiming',
    );
    if (made) {
      // A leaf is `claiming` only with the claim it was made with.
      return [made[0], made[1].claim as LeafClaim];
    }
    const leafId = randomUUID();
    const claim = leafClaim(leafId, payment.id, this.identity);
    state.leaves[leafId] = {
      identity: this.identity,
      value: payment.amount,
      transferId: payment.id,
      status: 'claiming',
      claim,
    };
    return [leafId, claim];
  }

  async listPayments(request: {
    offset?: number;
    limit?: number;
    sortAscending?: boolean;
  }): Promise<{ payments: SdkPayment[] }> {
    this.open();
    const mine = await readLedger(this.context.store, (state) =>
      state.payments.filter((payment) => payment.identity === this.identity),
    );
    const ordered = request.sortAscending ? mine : mine.reverse();
    const offset = request.offset ?? 0;
    return { payments: ordered.slice(offset, offset + (request.limit ?? ordered.length)).map(toSdkPayment) };
  }

  /**
   * A plain Spark address needs nothing from the operators. A BOLT11 invoice asks the device for the Lightning receive
   * (`prepareLightningReceive`) and carries the payment hash the device answers; one described `faucet` within the
   * faucet's per-invoice cap is paid by the simulated faucet at the next sync.
   */
  async receivePayment(request: { paymentMethod: Record<string, unknown> }): Promise<{ paymentRequest: string }> {
    this.open();
    const method = request.paymentMethod;
    if (method.type === 'sparkAddress') {
      return { paymentRequest: sparkAddressOf(this.identity) };
    }
    if (method.type !== 'bolt11Invoice') {
      throw new Error('unsupported payment method');
    }
    await this.login();
    const prepared = await this.sign('prepareLightningReceive', {
      operatorRecipients: SIMULATED_OPERATORS,
      threshold: SIMULATED_THRESHOLD,
    });
    const paymentHash = bytesOf(Object(prepared).paymentHash);
    if (paymentHash?.length !== 32) {
      throw new SparkSimulatorError(SIMULATOR_ERRORS.signatureMalformed);
    }
    const amountSats = typeof method.amountSats === 'number' ? method.amountSats : null;
    const description = typeof method.description === 'string' ? method.description : '';
    const nowMs = this.context.now();
    const paymentRequest = await this.context.store.transaction((state) => ({
      state,
      result: issueInvoice(state, {
        identity: this.identity,
        paymentHash: paymentHash.toString('hex'),
        amountSats,
        description,
        nowMs,
        faucet: isFaucetInvoice(description, amountSats, this.context.faucet),
      }),
    }));
    return { paymentRequest };
  }

  /** Checks a destination and the balance: a Spark address, an invoice of a simulated wallet or any other invoice. */
  async prepareSendPayment(request: {
    paymentRequest: { type: 'input'; input: string };
    amount?: bigint;
  }): Promise<unknown> {
    this.open();
    const input = request.paymentRequest.input
      .trim()
      .toLowerCase()
      .replace(/^lightning:/, '');
    const requested = request.amount === undefined ? null : Number(request.amount);
    const nowMs = this.context.now();
    const plan = await readLedger(this.context.store, (state) => this.plan(state, input, requested, nowMs));
    const response = {
      paymentMethod:
        plan.target.type === 'spark'
          ? { type: 'sparkAddress', address: input, fee: BigInt(plan.feeSat) }
          : { type: 'bolt11Invoice', invoice: input, lightningFeeSats: plan.feeSat },
      amount: BigInt(plan.amountSat),
      feePolicy: 'feesExcluded',
    };
    this.plans.set(response, plan);
    return response;
  }

  private plan(state: LedgerState, input: string, requested: number | null, nowMs: number): Plan {
    const recipient = sparkAddressIdentity(input);
    let plan: Plan;
    if (recipient !== undefined) {
      if (requested === null) {
        throw new Error('invalid amount: a Spark address needs an amount');
      }
      plan = {
        amountSat: requested,
        feeSat: 0,
        target: { type: 'spark', address: input },
        receiver: recipient,
        pays: { kind: 'wallet', identity: recipient },
      };
    } else {
      const invoiceAmount = invoiceAmountSats(input);
      if (invoiceAmount === undefined) {
        throw new Error('invalid destination');
      }
      if (invoiceAmount !== null && requested !== null && requested !== invoiceAmount) {
        throw new Error('invalid amount: it differs from the invoice');
      }
      const amountSat = invoiceAmount ?? requested;
      if (amountSat === null) {
        throw new Error('invalid amount: the invoice has none');
      }
      const issued = own(state.invoices, input);
      this.checkInvoice(issued, nowMs);
      plan = {
        amountSat,
        feeSat: lightningFeeSats(amountSat),
        target: { type: 'lightning', bolt11: input, feePolicy: 'feesExcluded' },
        receiver: MAINNET_SSP_IDENTITY_PUBLIC_KEY,
        pays: issued ? { kind: 'invoice', invoice: input } : { kind: 'external' },
      };
    }
    if (!Number.isSafeInteger(plan.amountSat) || plan.amountSat <= 0) {
      throw new Error('invalid amount');
    }
    if (balanceOf(state, this.identity) < plan.amountSat + plan.feeSat) {
      throw new Error('insufficient funds');
    }
    return plan;
  }

  /** An invoice of a simulated wallet is paid once, before it expires, and never by its own wallet. */
  private checkInvoice(issued: LedgerState['invoices'][string] | undefined, nowMs: number): void {
    if (!issued) {
      return;
    }
    if (issued.paidBy !== null) {
      throw new Error('invalid invoice: already paid');
    }
    if (issued.expiresAt <= nowMs) {
      throw new Error('invoice expired');
    }
    if (issued.identity === this.identity) {
      throw new Error('invalid invoice: issued by this wallet');
    }
  }

  /**
   * The package the device signs: a `transfer` to the receiver's identity (Spark) or to the pinned mainnet SSP
   * (Lightning), with the simulated operators as recipients and one leaf worth exactly amount plus fee, made from the
   * wallet's balance (simulator-leaves.ts), whose data the sync service reads for the device (`simulatedLeafStore`). The
   * simulator keeps it, so only this package, unchanged and once, can be published.
   */
  async buildUnsignedTransferPackage(request: { prepareResponse: unknown }): Promise<SdkUnsignedPackage> {
    this.open();
    const plan = this.plans.get(Object(request.prepareResponse));
    if (!plan) {
      throw new Error('invalid prepare response');
    }
    await this.login();
    const transferId = randomUUID();
    const leafId = randomUUID();
    await this.context.store.transaction((state) => {
      if (balanceOf(state, this.identity) < plan.amountSat + plan.feeSat) {
        throw new Error('insufficient funds');
      }
      state.packages[transferId] = { identity: this.identity, ...plan, published: false };
      state.leaves[leafId] = {
        identity: this.identity,
        value: plan.amountSat + plan.feeSat,
        transferId,
        status: 'sending',
      };
      return { state, result: undefined };
    });
    return {
      type: 'transfer',
      prepareTransfer: {
        transferId,
        receiverPublicKey: [...Buffer.from(plan.receiver, 'hex')],
        leaves: [
          { nodeId: { id: leafId }, newLeafId: { id: randomUUID() }, signingKey: { derivedFrom: { id: leafId } } },
        ],
        operatorRecipients: SIMULATED_OPERATORS,
        threshold: SIMULATED_THRESHOLD,
      },
      amountSat: plan.amountSat,
      feeSat: plan.feeSat,
      target: plan.target,
    };
  }

  /**
   * Publishes a package the device signed: only one this wallet built, unchanged, once, with the device's signed
   * transfer (a 64-byte user signature and one package per simulated operator). The send completes at once; the
   * receiving wallet's payment is pending until its device claims it in a sync; an invoice of no simulated wallet is
   * paid to the simulated external sink.
   */
  async publishSignedTransferPackage(request: {
    signedPackage: { unsigned: SdkUnsignedPackage; signature: unknown };
  }): Promise<{ type: string; payment?: SdkPayment }> {
    await this.login();
    const { unsigned, signature } = request.signedPackage;
    const signed = Object(signature) as { type?: unknown; signed?: unknown };
    const transfer = Object(signed.signed) as { transferUserSignature?: unknown; operatorPackages?: unknown };
    const userSignature = bytesOf(Object(transfer.transferUserSignature).bytes);
    if (
      signed.type !== 'transfer' ||
      userSignature?.length !== 64 ||
      !Array.isArray(transfer.operatorPackages) ||
      transfer.operatorPackages.length !== SIMULATED_OPERATORS.length
    ) {
      throw new SparkSimulatorError(SIMULATOR_ERRORS.signatureMalformed);
    }
    const prepared = Object(Object(unsigned).prepareTransfer) as { transferId?: unknown; receiverPublicKey?: unknown };
    const transferId = String(prepared.transferId);
    const nowMs = this.context.now();
    const payment = await this.context.store.transaction((state) => {
      const stored = own(state.packages, transferId);
      if (
        stored?.identity !== this.identity ||
        stored.published ||
        unsigned.type !== 'transfer' ||
        unsigned.amountSat !== stored.amountSat ||
        unsigned.feeSat !== stored.feeSat ||
        canonical(unsigned.target) !== canonical(stored.target) ||
        bytesOf(prepared.receiverPublicKey)?.toString('hex') !== stored.receiver
      ) {
        throw new SparkSimulatorError(SIMULATOR_ERRORS.packageUnknown);
      }
      if (balanceOf(state, this.identity) < stored.amountSat + stored.feeSat) {
        throw new Error('insufficient funds');
      }
      const sent = this.settle(state, transferId, stored, nowMs);
      stored.published = true;
      for (const leaf of Object.values(state.leaves)) {
        if (leaf.identity === this.identity && leaf.transferId === transferId && leaf.status === 'sending') {
          leaf.status = 'spent';
        }
      }
      return { state, result: sent };
    });
    return { type: 'paymentSent', payment: toSdkPayment(payment) };
  }

  /** Books a published package: the send, and the receive of a simulated wallet if one is paid. */
  private settle(state: LedgerState, transferId: string, stored: LedgerPackage, nowMs: number): LedgerPayment {
    const timestamp = Math.floor(nowMs / 1000);
    const send: LedgerPayment = {
      id: transferId,
      identity: this.identity,
      paymentType: 'send',
      status: 'completed',
      method: stored.pays.kind === 'wallet' ? 'spark' : 'lightning',
      amount: stored.amountSat,
      fees: stored.feeSat,
      timestamp,
    };
    if (stored.pays.kind === 'wallet') {
      state.payments.push(send, {
        id: transferId,
        identity: stored.pays.identity,
        paymentType: 'receive',
        status: 'pending',
        method: 'spark',
        amount: stored.amountSat,
        fees: 0,
        timestamp,
        sender: this.identity,
      });
      return send;
    }
    send.invoice = stored.target.bolt11 as string;
    if (stored.pays.kind === 'invoice') {
      const invoice = state.invoices[stored.pays.invoice];
      this.checkInvoice(invoice, nowMs);
      invoice.paidBy = transferId;
      Object.assign(send, { description: invoice.description, paymentHash: invoice.paymentHash });
      state.payments.push(send, {
        id: randomUUID(),
        identity: invoice.identity,
        paymentType: 'receive',
        status: 'pending',
        method: 'lightning',
        amount: stored.amountSat,
        fees: 0,
        timestamp,
        sender: MAINNET_SSP_IDENTITY_PUBLIC_KEY,
        invoice: send.invoice,
        description: invoice.description,
        paymentHash: invoice.paymentHash,
      });
      return send;
    }
    state.payments.push(send);
    return send;
  }

  /** Private mode is the only setting; the call logs in, as the SDK's does against the operators. */
  async updateUserSettings(_request: { sparkPrivateModeEnabled?: boolean }): Promise<void> {
    await this.login();
  }

  /** The simulator sends no events: the sync service finds every outcome with its syncs, as without the events. */
  async addEventListener(_listener: { onEvent: (event: SdkEvent) => void }): Promise<string> {
    return 'listener';
  }

  /** The SDK's `registerLightningAddress` against the simulated LNURL server (simulator-lnurl.ts). */
  async registerLightningAddress(request: {
    username: string;
    description?: string;
  }): Promise<{ lightningAddress: string }> {
    this.open();
    return this.context.lnurl.register({
      lnurlDomain: this.lnurlDomain,
      identity: this.identity,
      username: request.username,
      description: request.description,
      sign: (message) => this.sign('signMessage', message),
    });
  }

  async disconnect(): Promise<void> {
    this.closed = true;
  }
}

class SimulatedBuilder implements SdkBuilderLike {
  constructor(
    private readonly context: Context,
    private readonly config: SdkConfig,
    private readonly spark: SdkSignerObject,
  ) {}

  // The simulator keeps its own ledger and reaches no chain, fiat or LNURL service: what the SDK would get is ignored.
  withStorageBackend(_storage: unknown): SdkBuilderLike {
    return this;
  }
  withChainService(_chainService: unknown): SdkBuilderLike {
    return this;
  }
  withFiatService(_fiatService: unknown): SdkBuilderLike {
    return this;
  }
  withLnurlClient(_client: unknown): SdkBuilderLike {
    return this;
  }
  async withDefaultStorage(_path: string): Promise<SdkBuilderLike> {
    return this;
  }

  /**
   * Takes the identity from the Spark signer, as the SDK does (`getIdentityPublicKey`), and reads the ledger once: a
   * simulator whose storage is unavailable or whose state is invalid fails the open with its code.
   */
  async build(): Promise<SdkInstance> {
    const identity = bytesOf(Object(await (this.spark.getIdentityPublicKey as () => Promise<unknown>)()).bytes);
    await readLedger(this.context.store, () => undefined);
    const lnurlDomain = typeof this.config.lnurlDomain === 'string' ? this.config.lnurlDomain : undefined;
    return new SimulatedWallet(this.context, (identity ?? Buffer.alloc(0)).toString('hex'), this.spark, lnurlDomain);
  }
}

export type SparkSimulatorOptions = {
  storage: { kind: 'postgres'; url: string } | { kind: 'directory'; path: string };
  faucet: FaucetCaps;
  now?: () => number;
  poolFactory?: PostgresPoolFactory;
};

export type SparkSimulator = {
  /** The stand-in of the SDK's module, for `SparkSdkLoader` and `buildSparkSdk`. */
  module: SdkModule;
  /** The simulated LNURL server (Lightning addresses, LNURL-pay). */
  lnurl: SimulatedLnurlServer;
  /** The wallets' leaves, for the sync service in place of the SDK's leaf store (`leafStore` of `sparkModule`). */
  leaves: LeafStore;
  /** The leaves of pending transfers, for the sync service in place of the coordinator (`claimLeaves`). */
  claimLeaves: ClaimLeafSource;
  /** Closes the connection to its storage. */
  close(): Promise<void>;
};

/** The simulator over the storage of `SPARK_STORAGE`; nothing is read before the first wallet opens. */
export function createSparkSimulator(options: SparkSimulatorOptions): SparkSimulator {
  const store = ledgerStore(options.storage, options.poolFactory);
  const now = options.now ?? Date.now;
  const lnurl = new SimulatedLnurlServer(store, now);
  const context: Context = { store, lnurl, faucet: options.faucet, now };
  const module: SdkModule = {
    defaultServerConfig: (network: string) => ({ network }),
    defaultPostgresStorageConfig: (connectionString: string) => ({ connectionString }),
    postgresStorage: (config: unknown) => config,
    SdkBuilder: {
      newWithSigner: (config: SdkConfig, _breezSigner: SdkSignerObject, sparkSigner: SdkSignerObject) =>
        new SimulatedBuilder(context, config, sparkSigner),
    },
  };
  return {
    module,
    lnurl,
    leaves: simulatedLeafStore(store),
    claimLeaves: simulatedClaimLeaves(store),
    close: () => store.close(),
  };
}

/** A number as a protobuf varint in its shortest form. */
function varint(value: number): Buffer {
  const out: number[] = [];
  let rest = value;
  do {
    const group = rest % 128;
    rest = Math.floor(rest / 128);
    out.push(rest > 0 ? group | 0x80 : group);
  } while (rest > 0);
  return Buffer.from(out);
}

/**
 * `spark_authn.Challenge` (fields 1 version 1, 2 timestamp, 3 a random nonce, 4 the public key) for `identity` (hex) at
 * `timestamp` (Unix seconds), as a Spark operator issues it.
 */
function operatorChallenge(identity: string, timestamp: number): Buffer {
  return Buffer.concat([
    Buffer.from([0x08, 0x01, 0x10]),
    varint(timestamp),
    Buffer.from([0x1a, 0x20]),
    randomBytes(32),
    Buffer.from([0x22, 0x21]),
    Buffer.from(identity, 'hex'),
  ]);
}
