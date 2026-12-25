import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loginChallengeRefusal, parseLoginChallenge } from '../../../../src/sync/spark/login-challenge';
import type { SdkPayment, SdkUnsignedPackage } from '../../../../src/sync/spark/sdk-port';
import { claimContext, leafContext, transferLeafIds } from '../../../../src/sync/spark/sign-context';
import { SIMULATED_REFUND_SEQUENCE } from '../../../support/spark-simulator/simulator-leaves';
import { sparkErrorCode } from '../../../../src/sync/spark/spark-wallets';
import { SIMULATOR_ERRORS, SparkSimulatorError } from '../../../support/spark-simulator/simulator-error';
import {
  MAINNET_SSP_IDENTITY_PUBLIC_KEY,
  SIMULATED_OPERATORS,
  encodeInvoice,
  sparkAddressIdentity,
  sparkAddressOf,
} from '../../../support/spark-simulator/simulator-formats';
import { INVOICE_EXPIRY_SECONDS } from '../../../support/spark-simulator/simulator-invoices';
import { LNURL_REGISTERS_PER_DAY } from '../../../support/spark-simulator/simulator-lnurl';
import { LEDGER_FILE } from '../../../support/spark-simulator/simulator-store';
import {
  SimulatedWallet,
  SparkSimulator,
  createSparkSimulator,
} from '../../../support/spark-simulator/spark-simulator';
import { classifySparkDestination } from '../../../../src/spark/spark-destination';
import { FakeDevice } from './fake-device';

const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);
/** An invoice that no simulated wallet issued: paid to the simulated external sink. */
const EXTERNAL_INVOICE = encodeInvoice(
  {
    paymentHash: 'ab'.repeat(32),
    amountSats: 250_000,
    description: 'somewhere else',
    timestamp: NOW / 1000,
    expirySeconds: 3600,
  },
  Buffer.alloc(32, 1),
);

type Setup = {
  simulator: SparkSimulator;
  dir: string;
  advance(ms: number): void;
  open(device: FakeDevice, lnurlDomain?: unknown): Promise<SimulatedWallet>;
};

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup(faucet = { maxSats: 50_000, dailySats: 80_000 }): Promise<Setup> {
  const dir = await mkdtemp(join(tmpdir(), 'spark-simulator-'));
  dirs.push(dir);
  let now = NOW;
  const simulator = createSparkSimulator({ storage: { kind: 'directory', path: dir }, faucet, now: () => now });
  return {
    simulator,
    dir,
    advance: (ms) => {
      now += ms;
    },
    open: async (device, lnurlDomain) => {
      const config = simulator.module.defaultServerConfig('mainnet');
      config.lnurlDomain = lnurlDomain as string;
      const builder = simulator.module.SdkBuilder.newWithSigner(config, {}, device.signer())
        .withChainService({} as never)
        .withFiatService({} as never)
        .withLnurlClient({} as never)
        .withStorageBackend(simulator.module.postgresStorage(simulator.module.defaultPostgresStorageConfig('x')));
      return (await (await builder.withDefaultStorage(dir)).build()) as SimulatedWallet;
    },
  };
}

async function receive(wallet: SimulatedWallet, method: Record<string, unknown>): Promise<string> {
  return (await wallet.receivePayment({ paymentMethod: method })).paymentRequest;
}

/** Faucet money: an invoice described `faucet`, paid by the simulated external payer and claimed at the next sync. */
async function fund(wallet: SimulatedWallet, sats: number): Promise<void> {
  await receive(wallet, { type: 'bolt11Invoice', description: 'faucet', amountSats: sats });
  await wallet.syncWallet({});
}

/**
 * The core of the device's check before it signs (`checkSparkSend` of `@dfx.swiss/wallet`): a `transfer` package whose
 * target is exactly the destination the user confirmed (which wallet-api accepts as a mainnet destination), with whole
 * sats, whose receiver is the Spark address's identity or, for Lightning, the pinned mainnet SSP.
 */
function expectDeviceAccepts(unsigned: SdkUnsignedPackage, destination: string, amountSats: number): void {
  expect(classifySparkDestination(destination)).toBeDefined();
  expect(unsigned.type).toBe('transfer');
  expect(Number.isSafeInteger(unsigned.amountSat) && unsigned.amountSat === amountSats).toBe(true);
  expect(Number.isSafeInteger(unsigned.feeSat) && unsigned.feeSat >= 0).toBe(true);
  const target = unsigned.target as Record<string, unknown>;
  const receiver = Buffer.from((unsigned.prepareTransfer as { receiverPublicKey: number[] }).receiverPublicKey);
  if (destination.startsWith('spark1')) {
    expect(target).toEqual({ type: 'spark', address: destination });
    expect(receiver.toString('hex')).toBe(sparkAddressIdentity(destination));
  } else {
    expect(target).toMatchObject({ type: 'lightning', bolt11: destination });
    expect(target.lnurlPay).toBeUndefined();
    expect(receiver.toString('hex')).toBe(MAINNET_SSP_IDENTITY_PUBLIC_KEY);
  }
}

/** A send as the sync service and the device run it: prepare, build, the device's check and signature, publish. */
async function send(
  wallet: SimulatedWallet,
  device: FakeDevice,
  destination: string,
  amount?: number,
): Promise<{ unsigned: SdkUnsignedPackage; payment: SdkPayment }> {
  const prepareResponse = await wallet.prepareSendPayment({
    paymentRequest: { type: 'input', input: destination },
    ...(amount !== undefined ? { amount: BigInt(amount) } : {}),
  });
  const unsigned = await wallet.buildUnsignedTransferPackage({ prepareResponse });
  const result = await wallet.publishSignedTransferPackage({
    signedPackage: { unsigned, signature: device.signTransfer(unsigned) },
  });
  expect(result.type).toBe('paymentSent');
  return { unsigned, payment: result.payment as SdkPayment };
}

const balance = async (wallet: SimulatedWallet) => (await wallet.getInfo({ ensureSynced: false })).balanceSats;

describe('Spark simulator: wallets, receives and the faucet', () => {
  it('takes the identity from the signer and logs in once with a signature the identity key verifies', async () => {
    const { open } = await setup();
    const device = new FakeDevice(1);
    const wallet = await open(device);
    expect(wallet.identity).toBe(device.identity);
    expect(await wallet.getInfo({})).toEqual({ identityPubkey: device.identity, balanceSats: 0 });
    await wallet.updateUserSettings({ sparkPrivateModeEnabled: true });
    await wallet.syncWallet({});
    const logins = device.calls.filter((call) => call.method === 'signAuthenticationChallenge');
    expect(logins).toHaveLength(1);
    // A `spark_authn.Challenge` issued to this identity now, the only bytes the proxy signer forwards to
    // `signAuthenticationChallenge`: binary, never a text the proxy or the device could take for an LNURL message.
    const challenge = logins[0].args[0] as Uint8Array;
    expect(challenge).toBeInstanceOf(Uint8Array);
    expect(challenge).toHaveLength(77);
    expect(parseLoginChallenge(Buffer.from(challenge))).toMatchObject({ issuer: 'operator' });
    expect(loginChallengeRefusal(Buffer.from(challenge), device.identity, Date.now())).toBeUndefined();
  });

  it('refuses a login whose signature does not verify, and a device without bytes', async () => {
    const { open } = await setup();
    const device = new FakeDevice(1);
    const signer = device.signer();
    const other = new FakeDevice(2);
    const wallet = await open(device);
    (wallet as unknown as { signer: typeof signer }).signer = {
      ...signer,
      signAuthenticationChallenge: async (challenge: Uint8Array) => ({ bytes: other.sign(challenge) }),
    };
    await expect(wallet.updateUserSettings({})).rejects.toEqual(new SparkSimulatorError('simulator-login-refused'));
    (wallet as unknown as { signer: typeof signer }).signer = {
      ...signer,
      signAuthenticationChallenge: async () => null,
    };
    await expect(wallet.syncWallet({})).rejects.toEqual(new SparkSimulatorError('simulator-login-refused'));
  });

  it('answers the plain mainnet Spark address of the identity without asking the device', async () => {
    const { open } = await setup();
    const device = new FakeDevice(1);
    const wallet = await open(device);
    const address = await receive(wallet, { type: 'sparkAddress' });
    expect(address).toBe(sparkAddressOf(device.identity));
    expect(classifySparkDestination(address)).toEqual({ kind: 'sparkAddress', destination: address });
    expect(device.calls.map((call) => call.method)).toEqual(['getIdentityPublicKey']);
    await expect(receive(wallet, { type: 'bitcoinAddress' })).rejects.toThrow('unsupported payment method');
  });

  it('issues mainnet BOLT11 invoices with and without amount over the payment hash the device answered', async () => {
    const { open } = await setup();
    const device = new FakeDevice(1);
    const wallet = await open(device);
    const withAmount = await receive(wallet, { type: 'bolt11Invoice', description: 'tea', amountSats: 2100 });
    const without = await receive(wallet, { type: 'bolt11Invoice', description: 7 });
    expect(withAmount.startsWith('lnbc21000n1')).toBe(true);
    expect(without.startsWith('lnbc1')).toBe(true);
    for (const invoice of [withAmount, without]) {
      expect(classifySparkDestination(invoice)).toEqual({ kind: 'bolt11', destination: invoice });
    }
    const receives = device.calls.filter((call) => call.method === 'prepareLightningReceive');
    expect(receives).toHaveLength(2);
    expect(receives[0].args[0]).toEqual({ operatorRecipients: SIMULATED_OPERATORS, threshold: 2 });
  });

  it('refuses a Lightning receive whose device answer carries no 32-byte payment hash', async () => {
    const { open } = await setup();
    const device = new FakeDevice(1);
    const wallet = await open(device);
    const signer = device.signer();
    (wallet as unknown as { signer: typeof signer }).signer = {
      ...signer,
      prepareLightningReceive: async () => ({ paymentHash: [1, 2, 3] }),
    };
    await expect(receive(wallet, { type: 'bolt11Invoice', description: '' })).rejects.toEqual(
      new SparkSimulatorError('simulator-signature-malformed'),
    );
  });

  it('pays faucet invoices at the next sync, claimed on the device, within the per-invoice and daily caps', async () => {
    const { open, advance, simulator } = await setup();
    const device = new FakeDevice(1);
    const wallet = await open(device);
    await receive(wallet, { type: 'bolt11Invoice', description: ' Faucet ', amountSats: 50_000 });
    await receive(wallet, { type: 'bolt11Invoice', description: 'faucet', amountSats: 50_001 });
    await receive(wallet, { type: 'bolt11Invoice', description: 'faucet' });
    await receive(wallet, { type: 'bolt11Invoice', description: 'not the faucet', amountSats: 10 });
    expect(await balance(wallet)).toBe(0);
    await wallet.syncWallet({});
    expect(await balance(wallet)).toBe(50_000);
    const claims = device.calls.filter((call) => call.method === 'prepareClaim');
    expect(claims).toHaveLength(1);
    const claim = claims[0].args[0] as { leaves: { nodeId: { id: string }; leafKeyCiphertext: number[] }[] };
    expect(claim).toMatchObject({
      senderIdentityPublicKey: [...Buffer.from(MAINNET_SSP_IDENTITY_PUBLIC_KEY, 'hex')],
      leaves: [{ nodeId: { id: expect.any(String) }, senderSignature: expect.any(Array) }],
      operatorRecipients: SIMULATED_OPERATORS,
      threshold: 2,
    });
    // One leaf worth the transfer, its key encrypted to this wallet; the wallet holds it once claimed.
    expect(claim.leaves).toHaveLength(1);
    const [{ nodeId, leafKeyCiphertext }] = claim.leaves;
    expect(device.openLeafKey(Uint8Array.from(leafKeyCiphertext))).toHaveLength(32);
    const held = await simulator.leaves.held(device.identity, [nodeId.id]);
    expect(leafContext('claim', [nodeId.id], held)?.values).toEqual([50_000]);
    // 50 000 of 80 000 used today: a second 50 000 waits (and expires unpaid), 30 000 still fits.
    await receive(wallet, { type: 'bolt11Invoice', description: 'faucet', amountSats: 50_000 });
    await receive(wallet, { type: 'bolt11Invoice', description: 'faucet', amountSats: 30_000 });
    await wallet.syncWallet({});
    expect(await balance(wallet)).toBe(80_000);
    // The next UTC day the cap starts again; the open invoice is paid then if it has not expired.
    advance(INVOICE_EXPIRY_SECONDS * 1000 - 1);
    await wallet.syncWallet({});
    expect(await balance(wallet)).toBe(130_000);
    const [faucetReceive] = (await wallet.listPayments({ sortAscending: true })).payments;
    expect(faucetReceive).toMatchObject({
      paymentType: 'receive',
      status: 'completed',
      method: 'lightning',
      amount: 50_000n,
      fees: 0n,
      details: { type: 'lightning', description: ' Faucet ', htlcDetails: { status: 'preimageShared' } },
    });
  });

  it('hands the sync service the leaf of a claim and claims it again with the same bytes after a refusal', async () => {
    const { open, simulator } = await setup();
    const device = new FakeDevice(1);
    const wallet = await open(device);
    await receive(wallet, { type: 'bolt11Invoice', description: 'faucet', amountSats: 7_000 });
    device.refuse.add('prepareClaim');
    await expect(wallet.syncWallet({})).rejects.toThrow('signer request refused: prepareClaim');
    expect(await balance(wallet)).toBe(0);
    const [refused] = device.calls.filter((call) => call.method === 'prepareClaim');
    const request = refused.args[0] as { leaves: { nodeId: { id: string } }[] };
    const leafId = request.leaves[0].nodeId.id;
    // While the transfer is pending, its leaf is what the sync service reads for the claim's sign context.
    const entries = await simulator.claimLeaves(device.identity, request);
    expect(claimContext([leafId], entries)?.leaves).toEqual([
      expect.objectContaining({ leafId, refundSequence: SIMULATED_REFUND_SEQUENCE }),
    ]);
    expect(await simulator.claimLeaves(new FakeDevice(2).identity, request)).toEqual(new Map());
    expect(await simulator.leaves.held(device.identity, [leafId])).toEqual(new Map());
    // The SDK repeats a claim that did not go through with the same bytes: the device's held leaf rule takes only that.
    device.refuse.delete('prepareClaim');
    await wallet.syncWallet({});
    const claims = device.calls.filter((call) => call.method === 'prepareClaim');
    expect(claims).toHaveLength(2);
    expect(claims[1].args[0]).toEqual(request);
    expect(await balance(wallet)).toBe(7_000);
    expect(await simulator.claimLeaves(device.identity, request)).toEqual(new Map());
    expect([...(await simulator.leaves.held(device.identity, [leafId])).keys()]).toEqual([leafId]);
  });

  it('leaves a faucet invoice of another wallet, an expired one and one over the daily cap unpaid', async () => {
    const { open, advance } = await setup({ maxSats: 10_000, dailySats: 5_000 });
    const a = await open(new FakeDevice(1));
    const b = await open(new FakeDevice(2));
    await receive(a, { type: 'bolt11Invoice', description: 'faucet', amountSats: 6_000 });
    await receive(b, { type: 'bolt11Invoice', description: 'faucet', amountSats: 1_000 });
    advance(INVOICE_EXPIRY_SECONDS * 1000);
    await a.syncWallet({});
    await b.syncWallet({});
    expect([await balance(a), await balance(b)]).toEqual([0, 0]);
  });

  it('switches the faucet off with a cap of 0', async () => {
    const { open } = await setup({ maxSats: 0, dailySats: 0 });
    const wallet = await open(new FakeDevice(1));
    await fund(wallet, 1);
    expect(await balance(wallet)).toBe(0);
  });
});

describe('Spark simulator: sends', () => {
  it('sends Spark address to Spark address between two simulated wallets; the receiver claims at its sync', async () => {
    const { open, simulator } = await setup();
    const alice = new FakeDevice(1);
    const bob = new FakeDevice(2);
    const a = await open(alice);
    const b = await open(bob);
    await fund(a, 40_000);
    const address = await receive(b, { type: 'sparkAddress' });
    const { unsigned, payment } = await send(a, alice, address, 12_345);
    expectDeviceAccepts(unsigned, address, 12_345);
    expect(unsigned.feeSat).toBe(0);
    // The package spends one leaf of the sender worth exactly amount plus fee, its key derived from that leaf; once
    // published, the wallet no longer holds it.
    const leafIds = transferLeafIds(unsigned.prepareTransfer) as string[];
    expect(leafIds).toHaveLength(1);
    expect(leafContext('send', leafIds, await simulator.leaves.nodes(alice.identity, leafIds))?.values).toEqual([
      12_345,
    ]);
    expect(await simulator.leaves.nodes(bob.identity, leafIds)).toEqual(new Map());
    expect(await simulator.leaves.held(alice.identity, leafIds)).toEqual(new Map());
    expect(payment).toMatchObject({ paymentType: 'send', status: 'completed', method: 'spark', amount: 12_345n });
    expect(payment.details).toEqual({ type: 'spark' });
    expect(await balance(a)).toBe(40_000 - 12_345);
    // Pending until Bob's device claims it.
    expect(await balance(b)).toBe(0);
    expect((await b.listPayments({})).payments[0]).toMatchObject({ status: 'pending', id: payment.id });
    await b.syncWallet({});
    expect(await balance(b)).toBe(12_345);
    const claim = bob.calls.find((call) => call.method === 'prepareClaim');
    expect(claim?.args[0]).toMatchObject({
      transferId: payment.id,
      senderIdentityPublicKey: [...Buffer.from(alice.identity, 'hex')],
    });
  });

  it('pays a BOLT11 invoice of another simulated wallet through the pinned SSP, with the Lightning fee', async () => {
    const { open, simulator } = await setup();
    const alice = new FakeDevice(1);
    const a = await open(alice);
    const b = await open(new FakeDevice(2));
    await fund(a, 50_000);
    const invoice = await receive(b, { type: 'bolt11Invoice', description: 'coffee', amountSats: 20_000 });
    const { unsigned, payment } = await send(a, alice, `LIGHTNING:${invoice.toUpperCase()}`);
    expectDeviceAccepts(unsigned, invoice, 20_000);
    expect(unsigned.feeSat).toBe(20);
    const leafIds = transferLeafIds(unsigned.prepareTransfer) as string[];
    expect(leafContext('send', leafIds, await simulator.leaves.nodes(alice.identity, leafIds))?.values).toEqual([
      20_020,
    ]);
    expect(payment).toMatchObject({ method: 'lightning', amount: 20_000n, fees: 20n });
    expect(payment.details).toMatchObject({ type: 'lightning', invoice, description: 'coffee' });
    expect(await balance(a)).toBe(50_000 - 20_020);
    await b.syncWallet({});
    expect(await balance(b)).toBe(20_000);
    // An invoice is paid once.
    await expect(a.prepareSendPayment({ paymentRequest: { type: 'input', input: invoice } })).rejects.toThrow(
      'invalid invoice: already paid',
    );
  });

  it('pays an invoice without amount of a simulated wallet with the amount the user entered', async () => {
    const { open } = await setup();
    const alice = new FakeDevice(1);
    const a = await open(alice);
    const b = await open(new FakeDevice(2));
    await fund(a, 10_000);
    const invoice = await receive(b, { type: 'bolt11Invoice', description: '' });
    const { unsigned } = await send(a, alice, invoice, 999);
    expectDeviceAccepts(unsigned, invoice, 999);
    expect(unsigned.feeSat).toBe(1);
    await b.syncWallet({});
    expect(await balance(b)).toBe(999);
  });

  it('pays any other invoice to the simulated external sink at once, without a network', async () => {
    const { open } = await setup({ maxSats: 1_000_000, dailySats: 1_000_000 });
    const alice = new FakeDevice(1);
    const a = await open(alice);
    await fund(a, 300_000);
    const { unsigned, payment } = await send(a, alice, EXTERNAL_INVOICE);
    expectDeviceAccepts(unsigned, EXTERNAL_INVOICE, 250_000);
    expect(payment).toMatchObject({ status: 'completed', amount: 250_000n, fees: 250n });
    expect(payment.details).toMatchObject({ invoice: EXTERNAL_INVOICE });
    expect(await balance(a)).toBe(300_000 - 250_250);
  });

  it.each([
    ['a Spark address without amount', () => sparkAddressOf(new FakeDevice(2).identity), undefined, 'needs an amount'],
    ['an invoice with another amount', () => EXTERNAL_INVOICE, 1, 'differs from the invoice'],
    ['an amount of 0', () => sparkAddressOf(new FakeDevice(2).identity), 0, 'invalid amount'],
    ['a Lightning address', () => 'alice@example.com', 1, 'invalid destination'],
    ['a testnet invoice', () => EXTERNAL_INVOICE.replace('lnbc', 'lntb'), undefined, 'invalid destination'],
    ['more than the balance', () => sparkAddressOf(new FakeDevice(2).identity), 1_000_001, 'insufficient funds'],
  ])('refuses %s', async (_label, destination, amount, message) => {
    const { open } = await setup();
    const a = await open(new FakeDevice(1));
    await fund(a, 1_000);
    await expect(
      a.prepareSendPayment({
        paymentRequest: { type: 'input', input: destination() },
        ...(amount !== undefined ? { amount: BigInt(amount) } : {}),
      }),
    ).rejects.toThrow(message);
  });

  it('refuses an invoice without amount and without an entered one, an expired invoice and its own invoice', async () => {
    const { open, advance } = await setup();
    const a = await open(new FakeDevice(1));
    const b = await open(new FakeDevice(2));
    await fund(a, 1_000);
    const amountless = await receive(b, { type: 'bolt11Invoice', description: '' });
    const own = await receive(a, { type: 'bolt11Invoice', description: '', amountSats: 5 });
    const input = (value: string) => ({ paymentRequest: { type: 'input' as const, input: value } });
    await expect(a.prepareSendPayment(input(amountless))).rejects.toThrow('the invoice has none');
    await expect(a.prepareSendPayment(input(own))).rejects.toThrow('issued by this wallet');
    advance(INVOICE_EXPIRY_SECONDS * 1000);
    await expect(a.prepareSendPayment({ ...input(amountless), amount: 5n })).rejects.toThrow('invoice expired');
  });

  it('builds only its own prepares and checks the balance again when building and publishing', async () => {
    const { open } = await setup();
    const alice = new FakeDevice(1);
    const a = await open(alice);
    const b = await open(new FakeDevice(2));
    await fund(a, 1_000);
    const address = await receive(b, { type: 'sparkAddress' });
    await expect(a.buildUnsignedTransferPackage({ prepareResponse: { amount: 1n } })).rejects.toThrow(
      'invalid prepare response',
    );
    const first = await a.prepareSendPayment({ paymentRequest: { type: 'input', input: address }, amount: 800n });
    const second = await a.prepareSendPayment({ paymentRequest: { type: 'input', input: address }, amount: 800n });
    const third = await a.prepareSendPayment({ paymentRequest: { type: 'input', input: address }, amount: 800n });
    const one = await a.buildUnsignedTransferPackage({ prepareResponse: first });
    const two = await a.buildUnsignedTransferPackage({ prepareResponse: second });
    await a.publishSignedTransferPackage({ signedPackage: { unsigned: one, signature: alice.signTransfer(one) } });
    await expect(a.buildUnsignedTransferPackage({ prepareResponse: third })).rejects.toThrow('insufficient funds');
    await expect(
      a.publishSignedTransferPackage({ signedPackage: { unsigned: two, signature: alice.signTransfer(two) } }),
    ).rejects.toThrow('insufficient funds');
  });

  it('publishes only a package it built for this wallet, unchanged and once, with the device signature', async () => {
    const { open } = await setup();
    const alice = new FakeDevice(1);
    const bob = new FakeDevice(2);
    const a = await open(alice);
    const b = await open(bob);
    await fund(a, 10_000);
    await fund(b, 10_000);
    const address = await receive(b, { type: 'sparkAddress' });
    const unsigned = await a.buildUnsignedTransferPackage({
      prepareResponse: await a.prepareSendPayment({ paymentRequest: { type: 'input', input: address }, amount: 10n }),
    });
    const signature = alice.signTransfer(unsigned);
    const signed = signature.signed;
    const publish = (wallet: SimulatedWallet, pkg: unknown, sig: unknown) =>
      wallet.publishSignedTransferPackage({ signedPackage: { unsigned: pkg as SdkUnsignedPackage, signature: sig } });
    const invalidSignature = new SparkSimulatorError('simulator-signature-malformed');
    await expect(publish(a, unsigned, { ...signature, type: 'token' })).rejects.toEqual(invalidSignature);
    await expect(
      publish(a, unsigned, { ...signature, signed: { ...signed, transferUserSignature: { bytes: [1] } } }),
    ).rejects.toEqual(invalidSignature);
    await expect(publish(a, unsigned, { ...signature, signed: { ...signed, operatorPackages: 'x' } })).rejects.toEqual(
      invalidSignature,
    );
    await expect(publish(a, unsigned, { ...signature, signed: { ...signed, operatorPackages: [] } })).rejects.toEqual(
      invalidSignature,
    );
    const unknown = new SparkSimulatorError('simulator-package-unknown');
    const prepareTransfer = unsigned.prepareTransfer as Record<string, unknown>;
    await expect(publish(b, unsigned, signature)).rejects.toEqual(unknown);
    await expect(
      publish(a, { ...unsigned, prepareTransfer: { ...prepareTransfer, transferId: 'other' } }, signature),
    ).rejects.toEqual(unknown);
    await expect(publish(a, { ...unsigned, type: 'swap' }, signature)).rejects.toEqual(unknown);
    await expect(publish(a, { ...unsigned, amountSat: 11 }, signature)).rejects.toEqual(unknown);
    await expect(publish(a, { ...unsigned, feeSat: 1 }, signature)).rejects.toEqual(unknown);
    await expect(publish(a, { ...unsigned, target: { type: 'spark', address: 'spark1x' } }, signature)).rejects.toEqual(
      unknown,
    );
    await expect(
      publish(a, { ...unsigned, prepareTransfer: { ...prepareTransfer, receiverPublicKey: [2] } }, signature),
    ).rejects.toEqual(unknown);
    // The stored package may come back with its keys in another order (jsonb); it is the same package.
    const reordered = {
      ...unsigned,
      target: { address: (unsigned.target as { address: string }).address, type: 'spark' },
    };
    await expect(publish(a, reordered, signature)).resolves.toMatchObject({ type: 'paymentSent' });
    await expect(publish(a, unsigned, signature)).rejects.toEqual(unknown);
  });

  it('refuses a publish whose invoice expired after the prepare', async () => {
    const { open, advance } = await setup();
    const alice = new FakeDevice(1);
    const a = await open(alice);
    const b = await open(new FakeDevice(2));
    await fund(a, 10_000);
    const invoice = await receive(b, { type: 'bolt11Invoice', description: '', amountSats: 100 });
    const unsigned = await a.buildUnsignedTransferPackage({
      prepareResponse: await a.prepareSendPayment({ paymentRequest: { type: 'input', input: invoice } }),
    });
    advance(INVOICE_EXPIRY_SECONDS * 1000);
    await expect(
      a.publishSignedTransferPackage({ signedPackage: { unsigned, signature: alice.signTransfer(unsigned) } }),
    ).rejects.toThrow('invoice expired');
  });

  it('lists the payments newest first or oldest first, in pages', async () => {
    const { open } = await setup();
    const alice = new FakeDevice(1);
    const a = await open(alice);
    const b = await open(new FakeDevice(2));
    await fund(a, 1_000);
    const address = await receive(b, { type: 'sparkAddress' });
    const sent = await send(a, alice, address, 10);
    const newest = await a.listPayments({});
    expect(newest.payments.map((payment) => payment.paymentType)).toEqual(['send', 'receive']);
    expect((await a.listPayments({ sortAscending: true, offset: 1, limit: 1 })).payments).toEqual([
      expect.objectContaining({ id: sent.payment.id }),
    ]);
    expect((await a.listPayments({ offset: 0, limit: 1 })).payments).toHaveLength(1);
    const pending = (await b.listPayments({})).payments[0];
    expect(pending.status).toBe('pending');
  });

  it('shows a Lightning receive that waits for its claim as waiting for the preimage', async () => {
    const { open } = await setup();
    const alice = new FakeDevice(1);
    const a = await open(alice);
    const b = await open(new FakeDevice(2));
    await fund(a, 1_000);
    const invoice = await receive(b, { type: 'bolt11Invoice', description: 'x', amountSats: 10 });
    await send(a, alice, invoice);
    expect((await b.listPayments({})).payments[0].details).toMatchObject({
      htlcDetails: { status: 'waitingForPreimage' },
    });
  });
});

describe('Spark simulator: Lightning addresses (simulated LNURL server)', () => {
  const DOMAIN = 'http://lnurl.dev.example';

  it('registers a name with the register message the device signs, resolves it and pays it', async () => {
    const { open, simulator } = await setup();
    const alice = new FakeDevice(1);
    const bob = new FakeDevice(2);
    const a = await open(alice, DOMAIN);
    const b = await open(bob, `${DOMAIN}/`);
    await fund(a, 5_000);
    await expect(
      b.registerLightningAddress({ username: 'bob', description: 'Pay to bob@lnurl.dev.example' }),
    ).resolves.toEqual({
      lightningAddress: 'bob@lnurl.dev.example',
    });
    const register = bob.calls.find((call) => call.method === 'signMessage');
    const text = Buffer.from(register?.args[0] as Uint8Array)
      .toString('utf8')
      .split('\n');
    expect(text.slice(0, 4)).toEqual(['breez-lnurl:v2', 'register', 'lnurl.dev.example', 'bob']);
    expect(text[5]).toBe(String(Math.floor(NOW / 1000)));
    expect(await simulator.lnurl.resolve(' BOB@lnurl.dev.example ')).toBe(bob.identity);
    expect(await simulator.lnurl.resolve('carol@lnurl.dev.example')).toBeUndefined();
    expect(await simulator.lnurl.payRequest('bob@lnurl.dev.example')).toMatchObject({
      tag: 'payRequest',
      minSendable: 1000,
      maxSendable: 10_000_000_000,
      metadata: JSON.stringify([
        ['text/plain', 'Pay to bob@lnurl.dev.example'],
        ['text/identifier', 'bob@lnurl.dev.example'],
      ]),
    });
    const answer = await simulator.lnurl.requestInvoice('bob@lnurl.dev.example', 1_500_000);
    expect(answer.status).toBe('OK');
    const pr = (answer as { pr: string }).pr;
    expect(classifySparkDestination(pr)?.kind).toBe('bolt11');
    const { unsigned } = await send(a, alice, pr);
    expectDeviceAccepts(unsigned, pr, 1_500);
    await b.syncWallet({});
    expect(await balance(b)).toBe(1_500);
  });

  it('answers not-found and invalid-amount like an LNURL server', async () => {
    const { simulator, open } = await setup();
    await (await open(new FakeDevice(2), DOMAIN)).registerLightningAddress({ username: 'bob' });
    expect(await simulator.lnurl.payRequest('carol@lnurl.dev.example')).toEqual({
      status: 'ERROR',
      reason: 'not-found',
    });
    expect(await simulator.lnurl.requestInvoice('carol@lnurl.dev.example', 1000)).toEqual({
      status: 'ERROR',
      reason: 'not-found',
    });
    for (const amount of [1.5, 1500, 0, 10_000_001_000]) {
      expect(await simulator.lnurl.requestInvoice('bob@lnurl.dev.example', amount)).toEqual({
        status: 'ERROR',
        reason: 'invalid-amount',
      });
    }
  });

  it('answers name-taken, rate-limited and the device refusal with the texts the register job maps', async () => {
    const { open, advance } = await setup();
    const alice = new FakeDevice(1);
    const bob = new FakeDevice(2);
    const a = await open(alice, DOMAIN);
    const b = await open(bob, DOMAIN);
    await a.registerLightningAddress({ username: 'alice' });
    // name-taken: `status 409` with `name already taken`.
    await expect(b.registerLightningAddress({ username: 'alice' })).rejects.toThrow(
      'Network error (status 409): name already taken',
    );
    // The same identity may register its name again, up to the limit of the day: rate-limited is `status 429`.
    for (let attempt = 1; attempt < LNURL_REGISTERS_PER_DAY; attempt++) {
      await a.registerLightningAddress({ username: 'alice' });
    }
    await expect(a.registerLightningAddress({ username: 'alice' })).rejects.toThrow('Network error (status 429)');
    advance(24 * 60 * 60 * 1000);
    await expect(a.registerLightningAddress({ username: 'alice' })).resolves.toEqual({
      lightningAddress: 'alice@lnurl.dev.example',
    });
    // sign-refused: the device's (or the proxy's) refusal passes unchanged.
    bob.refuse.add('signMessage');
    await expect(b.registerLightningAddress({ username: 'bob' })).rejects.toThrow('signer request refused');
  });

  it('refuses a register without LNURL domain, with an invalid name or with a signature of another key', async () => {
    const { open } = await setup();
    const alice = new FakeDevice(1);
    await expect((await open(alice)).registerLightningAddress({ username: 'alice' })).rejects.toThrow(
      'lnurl server is not configured',
    );
    await expect((await open(alice, 42)).registerLightningAddress({ username: 'alice' })).rejects.toThrow(
      'lnurl server is not configured',
    );
    const wallet = await open(alice, DOMAIN);
    await expect(wallet.registerLightningAddress({ username: 'Alice Smith' })).rejects.toThrow('status 400');
    const signer = alice.signer();
    const other = new FakeDevice(3);
    (wallet as unknown as { signer: typeof signer }).signer = {
      ...signer,
      signMessage: async (message: Uint8Array) => ({ bytes: other.sign(message) }),
    };
    await expect(wallet.registerLightningAddress({ username: 'alice' })).rejects.toThrow('status 401');
    (wallet as unknown as { signer: typeof signer }).signer = { ...signer, signMessage: async () => 'no bytes' };
    await expect(wallet.registerLightningAddress({ username: 'alice' })).rejects.toThrow('status 401');
  });
});

describe('Spark simulator: fail closed', () => {
  it('fails the open with simulator-unavailable when its storage cannot be read', async () => {
    const { open, dir } = await setup();
    await rm(dir, { recursive: true, force: true });
    // The storage directory is now a file: neither readable as a directory nor creatable.
    await writeFile(dir, 'not a directory');
    await expect(open(new FakeDevice(1))).rejects.toEqual(new SparkSimulatorError('simulator-unavailable'));
    await rm(dir, { force: true });
  });

  it('fails the open with simulator-state-damaged when its state is no ledger of the simulator', async () => {
    const { open, dir } = await setup();
    await writeFile(join(dir, LEDGER_FILE), JSON.stringify({ format: 'another' }));
    await expect(open(new FakeDevice(1))).rejects.toEqual(new SparkSimulatorError('simulator-state-damaged'));
    await writeFile(join(dir, LEDGER_FILE), '{ not json');
    await expect(open(new FakeDevice(1))).rejects.toEqual(new SparkSimulatorError('simulator-state-damaged'));
  });

  it('keeps its ledger in its own file and answers nothing after disconnect', async () => {
    const { open, dir, simulator } = await setup();
    const wallet = await open(new FakeDevice(1));
    await fund(wallet, 10);
    expect(JSON.parse(await readFile(join(dir, LEDGER_FILE), 'utf8')).format).toBe('dfx-spark-simulator/1');
    await wallet.disconnect();
    const closed = new SparkSimulatorError('simulator-closed');
    await expect(wallet.getInfo({})).rejects.toEqual(closed);
    await expect(wallet.listPayments({})).rejects.toEqual(closed);
    await expect(wallet.syncWallet({})).rejects.toEqual(closed);
    await expect(receive(wallet, { type: 'sparkAddress' })).rejects.toEqual(closed);
    await expect(wallet.prepareSendPayment({ paymentRequest: { type: 'input', input: 'x' } })).rejects.toEqual(closed);
    await expect(wallet.buildUnsignedTransferPackage({ prepareResponse: {} })).rejects.toEqual(closed);
    await expect(wallet.registerLightningAddress({ username: 'a' })).rejects.toEqual(closed);
    await simulator.close();
  });

  it('builds a wallet whose identity the signer did not answer as bytes, which the open then refuses', async () => {
    const { simulator } = await setup();
    const builder = simulator.module.SdkBuilder.newWithSigner(
      { network: 'mainnet' },
      {},
      {
        getIdentityPublicKey: async () => ({ bytes: 'not bytes' }),
      },
    );
    expect(((await builder.build()) as SimulatedWallet).identity).toBe('');
  });

  it('uses the clock of the process by default', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spark-simulator-'));
    dirs.push(dir);
    const simulator = createSparkSimulator({
      storage: { kind: 'directory', path: dir },
      faucet: { maxSats: 1, dailySats: 1 },
    });
    const device = new FakeDevice(1);
    const wallet = (await simulator.module.SdkBuilder.newWithSigner(
      { network: 'mainnet' },
      {},
      device.signer(),
    ).build()) as SimulatedWallet;
    const before = Date.now();
    const invoice = await receive(wallet, { type: 'bolt11Invoice', description: 'faucet', amountSats: 1 });
    expect(invoice.startsWith('lnbc10n1')).toBe(true);
    await wallet.syncWallet({});
    const [payment] = (await wallet.listPayments({})).payments;
    expect(payment.timestamp).toBeGreaterThanOrEqual(Math.floor(before / 1000));
  });
});

/** The error a promise rejects with (a resolved promise fails the test). */
async function rejection(promise: Promise<unknown>): Promise<SparkSimulatorError> {
  return promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (error: SparkSimulatorError) => error,
  );
}

// What the sync service stores for a simulator failure is `sparkErrorCode` of the error (src/sync/spark/spark-wallets.ts:
// the wallet's open error, a receive's, a send's). It knows no simulator: none of these failures is about the
// destination or the funds, so each is stored as `unknown`; the simulator's own code stays on the error for the tests.
describe('Spark simulator: the code the sync service stores for each failure', () => {
  it('stores unknown for an unavailable ledger, a damaged state, a refused login, an unknown package and a malformed signature', async () => {
    const storage = await setup();
    await rm(storage.dir, { recursive: true, force: true });
    await writeFile(storage.dir, 'not a directory');
    const unavailable = await rejection(storage.open(new FakeDevice(1)));
    await rm(storage.dir, { force: true });

    const damaged = await setup();
    await writeFile(join(damaged.dir, LEDGER_FILE), JSON.stringify({ format: 'another' }));
    const state = await rejection(damaged.open(new FakeDevice(1)));

    const { open } = await setup();
    const alice = new FakeDevice(1);
    const bob = new FakeDevice(2);
    const a = await open(alice);
    const b = await open(bob);
    const signer = alice.signer();
    (a as unknown as { signer: typeof signer }).signer = {
      ...signer,
      signAuthenticationChallenge: async (challenge: Uint8Array) => ({ bytes: bob.sign(challenge) }),
    };
    const login = await rejection(a.updateUserSettings({}));
    (a as unknown as { signer: typeof signer }).signer = signer;

    await fund(a, 10_000);
    const unsigned = await a.buildUnsignedTransferPackage({
      prepareResponse: await a.prepareSendPayment({
        paymentRequest: { type: 'input', input: await receive(b, { type: 'sparkAddress' }) },
        amount: 10n,
      }),
    });
    const signature = alice.signTransfer(unsigned);
    const pkg = await rejection(b.publishSignedTransferPackage({ signedPackage: { unsigned, signature } }));
    const malformed = await rejection(
      a.publishSignedTransferPackage({ signedPackage: { unsigned, signature: { ...signature, type: 'token' } } }),
    );
    await a.disconnect();
    const closed = await rejection(a.getInfo({}));

    expect(
      [unavailable, state, login, pkg, malformed, closed].map((error) => [error.code, sparkErrorCode(error)]),
    ).toEqual([
      ['simulator-unavailable', 'unknown'],
      ['simulator-state-damaged', 'unknown'],
      ['simulator-login-refused', 'unknown'],
      ['simulator-package-unknown', 'unknown'],
      ['simulator-signature-malformed', 'unknown'],
      ['simulator-closed', 'unknown'],
    ]);
  });

  it('has no code whose message the sync service would read as another failure', () => {
    for (const code of Object.values(SIMULATOR_ERRORS)) {
      expect([code, sparkErrorCode(new SparkSimulatorError(code))]).toEqual([code, 'unknown']);
    }
  });
});
