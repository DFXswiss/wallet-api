import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import { HttpException } from '@nestjs/common';
import { BITCOIN_NETWORKS, REGTEST_PARAMS, decodeWalletAddress } from '../../src/bitcoin/bitcoin-network';
import { HARDENED_OFFSET } from '../../src/bitcoin/chain/wallet-descriptor';
import { StoredDerivation, paymentDerivations } from '../../src/bitcoin/hardware-wallet';
import { WalletFeatures } from '../../src/config/wallet-features';
import { TEST_VERSIONS, testAccount } from '../sync/support/chain-fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { ACCOUNT, MemorySendStore, RECEIVE, deviceSign, prepareDto, sendSetup } from './send.fixtures';

const REGTEST = 'BitcoinRegtest';
const regtest = BITCOIN_NETWORKS.BitcoinRegtest;
// Every other feature on, so only hardwareWallets decides; but the passkey confirmation of a payment, which
// test/send/transaction-confirmation.spec.ts tests.
const ON = featuresWith({ hardwareWallets: true, transactionPasskeyConfirmation: false });
const OFF = featuresWith({ hardwareWallets: false, transactionPasskeyConfirmation: false });

/** The hardware wallet: its master key stays here, as on the device; the service sees only the account descriptor. */
const device = testAccount(Buffer.alloc(32, 0x42));
/** Another device, for a change address of another wallet. */
const otherDevice = testAccount(Buffer.alloc(32, 0x43));
const RECEIVE_0 = device.address(0, 0);
const RECEIVE_1 = device.address(0, 1);
const CHANGE_0 = device.address(1, 0);
const H = (step: number) => step + HARDENED_OFFSET;

const row = (address: string, chain: number, index: number, account = device, descriptorId = 'd-1') =>
  ({ address, descriptorId, descriptor: account.descriptor, chain, index }) as StoredDerivation;

/** A store with the device's addresses funded and derived from its registered descriptor. */
function hardwareSetup(features: WalletFeatures | null = ON) {
  // null: a service built without the feature switches.
  const setup = sendSetup({ features: features ?? undefined });
  setup.store.fund(30_000, '1', RECEIVE_0);
  setup.store.fund(25_000, '2', RECEIVE_1);
  setup.store.synced(CHANGE_0);
  setup.store.derived.set(ACCOUNT, [row(RECEIVE_0, 0, 0), row(RECEIVE_1, 0, 1), row(CHANGE_0, 1, 0)]);
  return setup;
}

const hardwareDto = (overrides: Parameters<typeof prepareDto>[0] = {}) =>
  prepareDto({ addresses: [RECEIVE_0, RECEIVE_1], changeAddress: CHANGE_0, bip32Derivation: true, ...overrides });

const decode = (psbt: string) => btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(psbt, 'base64')));

/**
 * What a Ledger, Trezor, or BitBox does with the PSBT, with a software key standing in for the device: it finds the key
 * of each input only through the input's BIP-32 derivation (its own fingerprint, the full path), checks that the key
 * pays the input's script, and signs; an output with a derivation of its own fingerprint whose key pays its script is
 * its change. It never looks at an address list.
 */
function hardwareSign(psbt: string, master: HDKey, finalize: boolean) {
  const tx = decode(psbt);
  const change: number[] = [];
  for (let index = 0; index < tx.inputsLength; index++) {
    const input = tx.getInput(index);
    const [[publicKey, { fingerprint, path }]] = input.bip32Derivation as [
      Uint8Array,
      { fingerprint: number; path: number[] },
    ][];
    expect(fingerprint).toBe(master.fingerprint);
    const key = master.derive(
      `m/${path.map((step) => (step >= HARDENED_OFFSET ? `${step - HARDENED_OFFSET}'` : step)).join('/')}`,
    );
    expect(Buffer.from(key.publicKey as Uint8Array)).toEqual(Buffer.from(publicKey));
    expect(Buffer.from(btc.p2wpkh(publicKey, REGTEST_PARAMS).script)).toEqual(
      Buffer.from(input.witnessUtxo?.script as Uint8Array),
    );
    tx.signIdx(key.privateKey as Uint8Array, index);
  }
  for (let index = 0; index < tx.outputsLength; index++) {
    const output = tx.getOutput(index);
    const derivation = output.bip32Derivation?.[0];
    if (derivation && derivation[1].fingerprint === master.fingerprint) {
      const key = master.derive(`m/84'/1'/0'/${derivation[1].path[3]}/${derivation[1].path[4]}`);
      expect(Buffer.from(btc.p2wpkh(key.publicKey as Uint8Array, REGTEST_PARAMS).script)).toEqual(
        Buffer.from(output.script as Uint8Array),
      );
      change.push(index);
    }
  }
  if (finalize) {
    tx.finalize();
  }
  return { tx, change };
}

async function refusal(promise: Promise<unknown>): Promise<[number, string]> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpException) {
      return [error.getStatus(), (error.getResponse() as { code: string }).code];
    }
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('prepare and submit for a hardware wallet', () => {
  it('puts the fingerprint and full path of every input and of the change output into the PSBT', async () => {
    const { service, store } = hardwareSetup();
    const prepared = await service.prepare(ACCOUNT, REGTEST, hardwareDto({ amount: '40000' }));
    const tx = decode(prepared.psbt);
    expect(prepared.inputs.map((input) => input.address)).toEqual([RECEIVE_0, RECEIVE_1]);
    for (let index = 0; index < tx.inputsLength; index++) {
      const input = tx.getInput(index);
      // Unchanged from the passkey wallet: the amount and the previous transaction to check it.
      expect(input.witnessUtxo).toBeDefined();
      expect(input.nonWitnessUtxo).toBeDefined();
      expect(input.bip32Derivation).toEqual([
        [device.key(0, index).publicKey, { fingerprint: device.fingerprint, path: [H(84), H(1), H(0), 0, index] }],
      ]);
    }
    const outputs = prepared.outputs.map((output, index) => ({ ...output, psbt: tx.getOutput(index) }));
    const change = outputs.find((output) => output.kind === 'change');
    const destination = outputs.find((output) => output.kind === 'destination');
    expect(change?.address).toBe(CHANGE_0);
    expect(change?.psbt.bip32Derivation).toEqual([
      [device.key(1, 0).publicKey, { fingerprint: device.fingerprint, path: [H(84), H(1), H(0), 1, 0] }],
    ]);
    expect(destination?.psbt.bip32Derivation).toBeUndefined();
    // One read of the derivations, of the inputs and the change address.
    expect(store.derivationReads).toEqual([[RECEIVE_0, RECEIVE_1, CHANGE_0]]);
    // The stored PSBT carries the derivation too, without the previous transactions.
    const stored = decode([...store.prepared.values()][0].psbt);
    expect(stored.getInput(0).bip32Derivation).toEqual(tx.getInput(0).bip32Derivation);
    expect(stored.getInput(0).nonWitnessUtxo).toBeUndefined();
  });

  it('never puts a derivation on the destination, also when it is an own derived address', async () => {
    const { service } = hardwareSetup();
    const prepared = await service.prepare(
      ACCOUNT,
      REGTEST,
      hardwareDto({ destination: RECEIVE_0, amount: '10000', allowOwnDestination: true }),
    );
    const tx = decode(prepared.psbt);
    const outputs = prepared.outputs.map((output, index) => ({ ...output, psbt: tx.getOutput(index) }));
    const destination = outputs.find((output) => output.kind === 'destination');
    const change = outputs.find((output) => output.kind === 'change');
    expect(destination?.address).toBe(RECEIVE_0);
    expect(destination?.psbt.bip32Derivation).toBeUndefined();
    expect(change?.address).toBe(CHANGE_0);
    expect(change?.psbt.bip32Derivation).toEqual([
      [device.key(1, 0).publicKey, { fingerprint: device.fingerprint, path: [H(84), H(1), H(0), 1, 0] }],
    ]);
  });

  it.each([
    ['partially signed', false],
    ['finalized', true],
  ])('queues a %s PSBT of the device exactly as the passkey wallet’s', async (_case, finalize) => {
    const { service, store } = hardwareSetup();
    const prepared = await service.prepare(ACCOUNT, REGTEST, hardwareDto());
    const { tx, change } = hardwareSign(prepared.psbt, device.master, finalize);
    expect(change).toEqual([prepared.outputs.findIndex((output) => output.kind === 'change')]);
    const psbt = Buffer.from(tx.toPSBT()).toString('base64');
    const result = await service.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, psbt });
    expect(result).toEqual({
      httpStatus: 200,
      body: { txid: prepared.txid, prepareId: prepared.prepareId, status: 'broadcast', alreadySubmitted: false },
    });
    const queued = store.rowOf(prepared.prepareId);
    const extracted = btc.Transaction.fromRaw(Buffer.from(queued?.rawHex as string, 'hex'));
    expect(extracted.id).toBe(prepared.txid);
    // The input addresses are the account's now, as after any verified submit.
    expect(store.owners.get(RECEIVE_0)).toBe(ACCOUNT);
  });

  it('queues the transaction the device extracted itself (transactionHex)', async () => {
    const { service } = hardwareSetup();
    const prepared = await service.prepare(ACCOUNT, REGTEST, hardwareDto());
    const { tx } = hardwareSign(prepared.psbt, device.master, true);
    const result = await service.submit(ACCOUNT, REGTEST, {
      prepareId: prepared.prepareId,
      transactionHex: Buffer.from(tx.extract()).toString('hex'),
    });
    expect(result.httpStatus).toBe(200);
  });

  it('checks the signatures of a device PSBT as today: another key, no signature', async () => {
    const { service, store } = hardwareSetup();
    const prepared = await service.prepare(ACCOUNT, REGTEST, hardwareDto());
    // A device answer with the signature of input 0 on input 1: a valid signature, but not of input 1's key and payment.
    const { tx: signed } = hardwareSign(prepared.psbt, device.master, false);
    const [[firstKey, firstSignature]] = signed.getInput(0).partialSig as [Uint8Array, Uint8Array][];
    const [[secondKey]] = signed.getInput(1).partialSig as [Uint8Array, Uint8Array][];
    const foreign = decode(prepared.psbt);
    foreign.updateInput(0, { partialSig: [[firstKey, firstSignature]] }, true);
    foreign.updateInput(1, { partialSig: [[secondKey, firstSignature]] }, true);
    expect(
      await refusal(
        service.submit(ACCOUNT, REGTEST, {
          prepareId: prepared.prepareId,
          psbt: Buffer.from(foreign.toPSBT()).toString('base64'),
        }),
      ),
    ).toEqual([422, 'SignatureInvalid']);
    // The unsigned PSBT as prepared.
    expect(
      await refusal(service.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, psbt: prepared.psbt })),
    ).toEqual([400, 'TransactionNotSigned']);
    expect(store.outbox.size).toBe(0);
  });

  it('answers 422 DerivationUnknown and stores nothing when an input or the change has no derivation', async () => {
    // An input of the passkey wallet (no registered descriptor derives it).
    const passkey = hardwareSetup();
    passkey.store.fund(90_000, '3', RECEIVE);
    expect(
      await refusal(passkey.service.prepare(ACCOUNT, REGTEST, hardwareDto({ addresses: [RECEIVE], amount: '40000' }))),
    ).toEqual([422, 'DerivationUnknown']);
    expect(passkey.store.prepared.size).toBe(0);

    // A change address of another descriptor: the device would show it as a payment to someone else.
    const otherChange = hardwareSetup();
    const foreignChange = otherDevice.address(1, 0);
    otherChange.store.synced(foreignChange);
    otherChange.store.derived.get(ACCOUNT)?.push(row(foreignChange, 1, 0, otherDevice, 'd-2'));
    expect(
      await refusal(otherChange.service.prepare(ACCOUNT, REGTEST, hardwareDto({ changeAddress: foreignChange }))),
    ).toEqual([422, 'DerivationUnknown']);

    // A change address no descriptor derives.
    const unknownChange = hardwareSetup();
    expect(
      await refusal(
        unknownChange.service.prepare(ACCOUNT, REGTEST, hardwareDto({ changeAddress: device.address(1, 5) })),
      ),
    ).toEqual([422, 'DerivationUnknown']);
    expect(unknownChange.store.prepared.size).toBe(0);
  });

  it('reads no derivation of the change address when the payment has no change', async () => {
    const { service, store } = hardwareSetup();
    const prepared = await service.prepare(ACCOUNT, REGTEST, hardwareDto({ amount: 'max' }));
    expect(prepared.outputs.map((output) => output.kind)).toEqual(['destination']);
    expect(store.derivationReads).toEqual([[RECEIVE_0, RECEIVE_1]]);
    expect(decode(prepared.psbt).getOutput(0).bip32Derivation).toBeUndefined();
  });

  it('keeps the passkey wallet’s answer: no derivation without bip32Derivation or with false, also while on', async () => {
    for (const bip32Derivation of [undefined, false]) {
      const { service, store } = hardwareSetup();
      const prepared = await service.prepare(ACCOUNT, REGTEST, hardwareDto({ bip32Derivation }));
      const tx = decode(prepared.psbt);
      for (let index = 0; index < tx.inputsLength; index++) {
        expect(tx.getInput(index).bip32Derivation).toBeUndefined();
      }
      for (let index = 0; index < tx.outputsLength; index++) {
        expect(tx.getOutput(index).bip32Derivation).toBeUndefined();
      }
      expect(store.derivationReads).toEqual([]);
      // The passkey wallet signs by address, as before.
      const signed = deviceSign(
        (await sendSetupWithPasskeyFunds().service.prepare(ACCOUNT, REGTEST, prepareDto({ bip32Derivation }))).psbt,
        [RECEIVE],
      );
      expect(signed.isFinal).toBe(true);
    }
  });

  it.each([
    ['switched off', OFF],
    ['missing', null],
  ])(
    'refuses bip32Derivation with 403 WalletFeatureDisabled while the feature is %s, before any read',
    async (_case, features) => {
      const { service, store } = hardwareSetup(features);
      // Every method of the store, so a read moved before the switch check (live count, fees, chain tip) fails here.
      const methods = Object.getOwnPropertyNames(MemorySendStore.prototype).filter(
        (name) =>
          name !== 'constructor' &&
          typeof Object.getOwnPropertyDescriptor(MemorySendStore.prototype, name)?.value === 'function',
      ) as (keyof MemorySendStore)[];
      expect(methods).toEqual(expect.arrayContaining(['countLive', 'feeEstimates', 'chainTip', 'watch']));
      const spies = methods.map((name) => jest.spyOn(store as MemorySendStore, name as never));
      expect(await refusal(service.prepare(ACCOUNT, REGTEST, hardwareDto()))).toEqual([403, 'WalletFeatureDisabled']);
      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
      expect(store.locks).toEqual([]);
      expect(store.derivationReads).toEqual([]);
      // Without the field the prepare is the same as before the feature.
      const prepared = await service.prepare(ACCOUNT, REGTEST, hardwareDto({ bip32Derivation: undefined }));
      expect(decode(prepared.psbt).getInput(0).bip32Derivation).toBeUndefined();
    },
  );

  it('takes no secret: fields with a seed, an xprv, or a private key are dropped and appear nowhere', async () => {
    const { service, store } = hardwareSetup();
    const xprv = device.master.privateExtendedKey;
    const privateKey = Buffer.from(device.master.privateKey as Uint8Array).toString('hex');
    const dto = {
      ...hardwareDto(),
      mnemonic: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
      xprv,
      privateKey,
    };
    const prepared = await service.prepare(ACCOUNT, REGTEST, dto);
    const seen = JSON.stringify([prepared, [...store.prepared.values()]]);
    for (const secret of ['abandon', xprv, privateKey]) {
      expect(seen).not.toContain(secret);
    }
    // The PSBT holds public keys only.
    expect(Buffer.from(prepared.psbt, 'base64').includes(Buffer.from(device.master.privateKey as Uint8Array))).toBe(
      false,
    );
  });

  it('gives no derivation from a stored descriptor with a private key', async () => {
    const { service, store } = hardwareSetup();
    const xprvDescriptor = device.descriptor
      .replace(/\](tpub[^/]+)\//, () => {
        const account = HDKey.fromMasterSeed(Buffer.alloc(32, 0x42), TEST_VERSIONS).derive("m/84'/1'/0'");
        return `]${account.privateExtendedKey}/`;
      })
      .split('#')[0];
    store.derived.set(
      ACCOUNT,
      (store.derived.get(ACCOUNT) ?? []).map((entry) => ({ ...entry, descriptor: xprvDescriptor })),
    );
    expect(await refusal(service.prepare(ACCOUNT, REGTEST, hardwareDto()))).toEqual([422, 'DerivationUnknown']);
  });
});

describe('speeding up a transaction of a hardware wallet (bitcoinSpeedUp)', () => {
  /** A payment of the device of 40,000 sat from both its coins, signed by it and broadcast. */
  async function sentByDevice() {
    const setup = hardwareSetup(ON);
    const prepared = await setup.service.prepare(ACCOUNT, REGTEST, hardwareDto({ amount: '40000' }));
    const { tx } = hardwareSign(prepared.psbt, device.master, true);
    await setup.service.submit(ACCOUNT, REGTEST, {
      prepareId: prepared.prepareId,
      transactionHex: Buffer.from(tx.extract()).toString('hex'),
    });
    return { ...setup, prepared };
  }
  const submitSigned = async (setup: ReturnType<typeof hardwareSetup>, answer: { prepareId: string; psbt: string }) => {
    const { tx, change } = hardwareSign(answer.psbt, device.master, true);
    await expect(
      setup.service.submit(ACCOUNT, REGTEST, {
        prepareId: answer.prepareId,
        transactionHex: Buffer.from(tx.extract()).toString('hex'),
      }),
    ).resolves.toMatchObject({ httpStatus: 200 });
    return change;
  };

  it('names the derivation of every input and of the change of a speed-up', async () => {
    const setup = await sentByDevice();
    const speedUp = await setup.service.prepareSpeedUp(ACCOUNT, REGTEST, setup.prepared.txid, {
      feeRateSatPerVb: 10,
      bip32Derivation: true,
    });
    expect(speedUp.changeAddress).toBe(CHANGE_0);
    const change = await submitSigned(setup, speedUp);
    expect(change).toEqual([speedUp.outputs.findIndex((output) => output.kind === 'change')]);
  });

  it('names no change derivation when the remainder goes to the fee', async () => {
    const setup = await sentByDevice();
    const speedUp = await setup.service.prepareSpeedUp(ACCOUNT, REGTEST, setup.prepared.txid, {
      feeRateSatPerVb: 70.4,
      bip32Derivation: true,
    });
    expect(speedUp).toMatchObject({ change: 0, changeAddress: null });
    expect(await submitSigned(setup, speedUp)).toEqual([]);
  });

  it('names the derivation of the inputs and of the output of a child, which is the device’s', async () => {
    const setup = hardwareSetup(ON);
    const output = setup.store.fund(30_000, '7', RECEIVE_0, false);
    setup.store.parents.set(output.txid, {
      status: 'mempool',
      blockHeight: null,
      rawHex: setup.store.transactions.get(output.txid) as string,
    });
    setup.store.mempool.set(output.txid, { txid: output.txid, fee: 100, vsize: 200, parents: [] });
    const prepared = await setup.service.prepareChildPaysForParent(ACCOUNT, REGTEST, output.txid, {
      addresses: [RECEIVE_0],
      feeRateSatPerVb: 10,
      bip32Derivation: true,
    });
    expect(prepared.destination).toBe(RECEIVE_0);
    expect(await submitSigned(setup, prepared)).toEqual([0]);
    // A derivation of an address no registered descriptor derives is refused.
    setup.store.derived.set(ACCOUNT, [row(RECEIVE_1, 0, 1)]);
    const other = setup.store.fund(30_000, '8', RECEIVE_0, false);
    setup.store.parents.set(other.txid, {
      status: 'mempool',
      blockHeight: null,
      rawHex: setup.store.transactions.get(other.txid) as string,
    });
    setup.store.mempool.set(other.txid, { txid: other.txid, fee: 100, vsize: 200, parents: [] });
    expect(
      await refusal(
        setup.service.prepareChildPaysForParent(ACCOUNT, REGTEST, other.txid, {
          addresses: [RECEIVE_0],
          feeRateSatPerVb: 10,
          bip32Derivation: true,
        }),
      ),
    ).toEqual([422, 'DerivationUnknown']);
  });
});

describe('cancelling a payment of a hardware wallet (bitcoinCancel)', () => {
  /** A payment of the device, signed by it and broadcast. */
  async function sentByDevice() {
    const setup = hardwareSetup(ON);
    const prepared = await setup.service.prepare(ACCOUNT, REGTEST, hardwareDto({ amount: '40000' }));
    const { tx } = hardwareSign(prepared.psbt, device.master, true);
    await setup.service.submit(ACCOUNT, REGTEST, {
      prepareId: prepared.prepareId,
      transactionHex: Buffer.from(tx.extract()).toString('hex'),
    });
    return { ...setup, prepared };
  }

  it('names the derivation of every input and of the refund, so the device signs it and sees the refund as its own', async () => {
    const { service, prepared } = await sentByDevice();
    const cancel = await service.prepareCancel(ACCOUNT, REGTEST, prepared.txid, { bip32Derivation: true });
    expect(cancel.refundAddress).toBe(CHANGE_0);
    const { tx, change } = hardwareSign(cancel.psbt, device.master, true);
    expect(change).toEqual([0]);
    await expect(
      service.submit(ACCOUNT, REGTEST, {
        prepareId: cancel.prepareId,
        transactionHex: Buffer.from(tx.extract()).toString('hex'),
      }),
    ).resolves.toMatchObject({ body: { txid: cancel.txid } });
  });

  it('refuses a refund address no registered descriptor of the account derives', async () => {
    const { service, store, prepared } = await sentByDevice();
    store.derived.set(ACCOUNT, [row(RECEIVE_0, 0, 0), row(RECEIVE_1, 0, 1)]);
    expect(await refusal(service.prepareCancel(ACCOUNT, REGTEST, prepared.txid, { bip32Derivation: true }))).toEqual([
      422,
      'DerivationUnknown',
    ]);
  });

  it('waits for the sync service while a device account holds an address without its public key', async () => {
    const { service, store, prepared } = await sentByDevice();
    const derived = store.derived.get(ACCOUNT) ?? [];
    store.derived.set(
      ACCOUNT,
      derived.map((entry) => ({ ...entry, keyMissing: entry.address === RECEIVE_1 })),
    );
    expect(await refusal(service.prepareCancel(ACCOUNT, REGTEST, prepared.txid, { bip32Derivation: true }))).toEqual([
      409,
      'AccountSyncPending',
    ]);
    store.derived.set(ACCOUNT, derived);
    await expect(
      service.prepareCancel(ACCOUNT, REGTEST, prepared.txid, { bip32Derivation: true }),
    ).resolves.toMatchObject({ refundAddress: CHANGE_0 });
  });

  it('refuses the derivations while hardwareWallets is off, before anything else', async () => {
    const { service } = hardwareSetup(OFF);
    expect(await refusal(service.prepareCancel(ACCOUNT, 'Litecoin', 'nope', { bip32Derivation: true }))).toEqual([
      403,
      'WalletFeatureDisabled',
    ]);
    // Without the field the route works as without the feature.
    expect(await refusal(service.prepareCancel(ACCOUNT, REGTEST, 'a'.repeat(64), { bip32Derivation: false }))).toEqual([
      404,
      'PaymentNotFound',
    ]);
  });
});

describe('paymentDerivations', () => {
  const rows = [row(RECEIVE_0, 0, 0), row(RECEIVE_1, 0, 1), row(CHANGE_0, 1, 0)];
  const scripts = (...addresses: string[]) =>
    new Map(addresses.map((address) => [address, decodeWalletAddress(regtest, address).script]));
  const hex = (chain: 0 | 1, index: number) => Buffer.from(device.key(chain, index).publicKey).toString('hex');

  it('takes a stored public key without deriving it', () => {
    // At a wrong index, which only a derivation would notice: the device finds no such key there and does not sign.
    const stored = [{ ...row(RECEIVE_0, 0, 7), publicKey: hex(0, 0) }];
    expect(paymentDerivations(regtest, stored, scripts(RECEIVE_0))?.get(RECEIVE_0)).toEqual({
      publicKey: Buffer.from(device.key(0, 0).publicKey),
      fingerprint: device.fingerprint,
      path: [H(84), H(1), H(0), 0, 7],
    });
  });

  it('answers undefined for a stored public key that is not the key of the address', () => {
    const stored = [{ ...row(RECEIVE_0, 0, 0), publicKey: hex(0, 1) }];
    expect(paymentDerivations(regtest, stored, scripts(RECEIVE_0))).toBeUndefined();
  });

  it('derives each address without a stored public key', () => {
    const derivations = paymentDerivations(regtest, rows, scripts(RECEIVE_0, CHANGE_0));
    expect([...(derivations?.keys() ?? [])]).toEqual([RECEIVE_0, CHANGE_0]);
    expect(derivations?.get(CHANGE_0)).toEqual({
      publicKey: device.key(1, 0).publicKey,
      fingerprint: device.fingerprint,
      path: [H(84), H(1), H(0), 1, 0],
    });
    expect(paymentDerivations(regtest, rows, new Map())).toEqual(new Map());
  });

  it.each([
    ['an address without row', [RECEIVE_0, device.address(0, 9)], rows],
    ['two descriptors', [RECEIVE_0, RECEIVE_1], [row(RECEIVE_0, 0, 0), row(RECEIVE_1, 0, 1, device, 'd-2')]],
    ['a descriptor that does not parse', [RECEIVE_0], [{ ...row(RECEIVE_0, 0, 0), descriptor: 'wpkh(nothing)' }]],
    ['a descriptor of another network', [RECEIVE_0], [{ ...row(RECEIVE_0, 0, 0), descriptor: mainnetDescriptor() }]],
    ['a chain other than 0 and 1', [RECEIVE_0], [row(RECEIVE_0, 2, 0)]],
    ['a negative stored index', [RECEIVE_0], [{ ...row(RECEIVE_0, 0, 0), index: -1 }]],
    ['a hardened stored index', [RECEIVE_0], [{ ...row(RECEIVE_0, 0, 0), index: H(0) }]],
    ['a stored index that is no integer', [RECEIVE_0], [{ ...row(RECEIVE_0, 0, 0), index: 0.5 }]],
    ['a stored index that derives another address', [RECEIVE_0], [row(RECEIVE_0, 0, 1)]],
    ['a stored chain that derives another address', [CHANGE_0], [row(CHANGE_0, 0, 0)]],
  ])('answers undefined for %s', (_case, addresses, stored) => {
    expect(paymentDerivations(regtest, stored, scripts(...addresses))).toBeUndefined();
  });
});

/** A BIP-84 mainnet account descriptor: valid, but not on regtest. */
function mainnetDescriptor(): string {
  const master = HDKey.fromMasterSeed(Buffer.alloc(32, 0x44));
  const account = master.derive("m/84'/0'/0'");
  return `wpkh([${master.fingerprint.toString(16).padStart(8, '0')}/84h/0h/0h]${account.publicExtendedKey}/<0;1>/*)`;
}

/** The passkey wallet's funds, in a store of its own. */
function sendSetupWithPasskeyFunds() {
  const setup = sendSetup({ features: ON });
  setup.store.fund(90_000, '9', RECEIVE);
  setup.store.synced(prepareDto().changeAddress);
  return setup;
}
