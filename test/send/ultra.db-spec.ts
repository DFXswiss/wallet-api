import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as btc from '@scure/btc-signer';
import * as crypto from 'node:crypto';
import { DataSource } from 'typeorm';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { BITCOIN_SPEND_ADVISORY_LOCK, BitcoinSendStore, SpendTransaction } from '../../src/bitcoin/bitcoin-send.store';
import { TransactionConfirmations } from '../../src/bitcoin/transaction-confirmations';
import { readWalletFeatures, WalletFeatures } from '../../src/config/wallet-features';
import { ChainStore, PASSKEY_WALLET } from '../../src/bitcoin/chain/chain.store';
import { UltraService } from '../../src/bitcoin/ultra/ultra.service';
import { UltraStore } from '../../src/bitcoin/ultra/ultra.store';
import { psbtTxid } from '../../src/bitcoin/ultra/ultra-psbt';
import { API_ROLE } from '../../src/database/database-roles';
import { walletError } from '../../src/common/wallet-error';
import { MAINNET_PARAMS, REGTEST_PARAMS } from '../../src/bitcoin/bitcoin-network';
import { BitcoinPreparedPayment } from '../../src/entities/bitcoin-prepared-payment.entity';
import { PasskeyAddress } from '../../src/entities/passkey-address.entity';
import { PasskeyChallenge } from '../../src/entities/passkey-challenge.entity';
import { PasskeyCredential } from '../../src/entities/passkey-credential.entity';
import { PasskeyDiagnostic } from '../../src/entities/passkey-diagnostic.entity';
import { WalletAccount } from '../../src/entities/wallet-account.entity';
import { PasskeyService } from '../../src/passkey/passkey.service';
import { SimpleWebAuthnVerifier } from '../../src/passkey/webauthn.verifier';
import { TestAuthenticator } from '../architecture/test-authenticator';
import { pollUntil } from '../support/poll';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import {
  MAINNET,
  cosign,
  cosigners,
  previousTransactionTo,
  ultraAddress,
  ultraDescriptor,
  ultraDescriptorBody,
} from '../ultra.fixtures';

jest.mock('node:crypto', () => ({ ...jest.requireActual('node:crypto'), randomInt: jest.fn() }));

const ACCOUNT = '00000000-0000-4000-8000-0000000000d1';
const OTHER = '00000000-0000-4000-8000-0000000000d2';
const REGTEST = 'BitcoinRegtest';
const UNKNOWN = '00000000-0000-4000-8000-0000000000ff';
const DESTINATION = btc.Address(REGTEST_PARAMS).encode({ type: 'wpkh', hash: new Uint8Array(20).fill(7) });
const MAINNET_DESTINATION = btc.Address(MAINNET_PARAMS).encode({ type: 'wpkh', hash: new Uint8Array(20).fill(7) });
const [a, b, c] = cosigners();

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

/** The code of a refusal, with its `reason` after a colon when it has one. */
async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpException) {
      const body = error.getResponse() as { code: string; reason?: string };
      return body.reason === undefined ? body.code : `${body.code}:${body.reason}`;
    }
    throw error;
  }
  throw new Error('no refusal');
}

const config = (environment: string) => ({ get: () => environment }) as unknown as ConfigService;

describe('DFX Ultra (Postgres, role wallet_api)', () => {
  let owner: DataSource;
  let api: DataSource;
  let send: BitcoinSendStore;
  let ultra: UltraService;
  let id: string;

  const service = (environment = 'loc') =>
    new UltraService(
      config(environment),
      api,
      new UltraStore(api),
      send,
      new BitcoinSendService(config(environment), send),
    );

  beforeAll(async () => {
    owner = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    send = new BitcoinSendStore(api);
    ultra = service();
    await owner.query('INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)', [ACCOUNT, OTHER]);
  });

  afterAll(async () => {
    await api?.destroy();
    await owner?.destroy();
  });

  afterEach(() => jest.restoreAllMocks());

  /** What the sync service writes: the tip, fees, the derived addresses (receive 0..1, change 0..1), synced. */
  async function syncAccount(descriptorId: string, scanned = true): Promise<void> {
    await owner.query(
      `INSERT INTO "btc_chain_tip" ("blockchain", "height", "hash", "node_height", "synced_at")
       VALUES ($1, 200, $2, 200, now()) ON CONFLICT ("blockchain") DO UPDATE SET "synced_at" = now()`,
      [REGTEST, '00'.repeat(32)],
    );
    await owner.query(
      `INSERT INTO "btc_fee_estimate" ("blockchain", "estimates", "synced_at") VALUES ($1, '{"1": 3, "6": 2, "144": 1}', now())
       ON CONFLICT ("blockchain") DO UPDATE SET "synced_at" = now(), "estimates" = EXCLUDED."estimates"`,
      [REGTEST],
    );
    for (const [chain, index] of [
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1],
    ] as const) {
      await owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "descriptor_id", "chain",
           "derivation_index", "scripthash", "status", "synced_at", "synced_tip_height")
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'synced', now(), 200) ON CONFLICT DO NOTHING`,
        [REGTEST, ultraAddress(chain, index).address, ACCOUNT, descriptorId, chain, index, 'ab'.repeat(32)],
      );
    }
    await owner.query(`UPDATE "btc_wallet_descriptor" SET "scanned_at" = $2 WHERE "id" = $1`, [
      descriptorId,
      scanned ? new Date() : null,
    ]);
  }

  /** A confirmed output of `value` sats to receive address `index`, with its previous transaction and history row. */
  async function fund(index: number, value: number, marker: number): Promise<string> {
    const derived = ultraAddress(0, index);
    const previous = previousTransactionTo(derived.script, value, marker);
    await owner.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "vsize", "status", "synced_at")
       VALUES ($1, $2, $3, 150, $4, 'confirmed', now())`,
      [REGTEST, previous.txid, previous.hex, previous.hex.length / 2],
    );
    await owner.query(
      `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height", "synced_at")
       VALUES ($1, $2, 0, $3, $4, $5, 150, now())`,
      [REGTEST, previous.txid, derived.address, value, derived.script.toString('hex')],
    );
    await owner.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
       VALUES ($1, $2, $3, $4, 0, 150)`,
      [REGTEST, derived.address, previous.txid, value],
    );
    await owner.query(
      `UPDATE "btc_watched_address" SET "confirmed_balance" = "confirmed_balance" + $3
       WHERE "blockchain" = $1 AND "address" = $2`,
      [REGTEST, derived.address, value],
    );
    return previous.txid;
  }

  const prepareDto = (change: Record<string, unknown> = {}) =>
    ({ id, destination: DESTINATION, amount: '40000', feeRate: 2, ...change }) as never;

  describe('descriptor', () => {
    it('registers the account once, whatever the spelling and the order of its keys', async () => {
      const registered = await ultra.registerDescriptor(ACCOUNT, REGTEST, ultraDescriptor());
      id = registered.id;
      expect(registered).toEqual({
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        descriptor: ultraDescriptor(),
        firstAddress: 'bcrt1qkpad42v3wkkt9hfww7vs7udr72pm32vyz5kgphkjm5m3z57pgz0swjhzs8',
      });
      const reordered = ultraDescriptorBody([c, a, b]).replace(/h\//g, "'/");
      await expect(ultra.registerDescriptor(ACCOUNT, REGTEST, reordered)).resolves.toEqual(registered);
      expect(await code(ultra.registerDescriptor(OTHER, REGTEST, reordered))).toBe('DescriptorRegisteredElsewhere');
    });

    it('refuses an invalid descriptor and a sixth account', async () => {
      for (const raw of [
        42,
        '',
        'x'.repeat(1001),
        `${ultraDescriptorBody([a, b, c])}#qqqqqqqq`,
        ultraDescriptor([a, a, b]),
      ]) {
        expect(await code(ultra.registerDescriptor(ACCOUNT, REGTEST, raw))).toBe('DescriptorInvalid');
      }
      expect(await code(ultra.registerDescriptor(ACCOUNT, 'Litecoin', ultraDescriptor()))).toBe('EsploraNotConfigured');
      for (let seed = 10; seed < 14; seed++) {
        await ultra.registerDescriptor(
          ACCOUNT,
          REGTEST,
          ultraDescriptor(cosigners(false, [seed, seed + 20, seed + 40])),
        );
      }
      expect(
        await code(ultra.registerDescriptor(ACCOUNT, REGTEST, ultraDescriptor(cosigners(false, [90, 91, 92])))),
      ).toBe('TooManyDescriptors');
      // The other wallets of the account do not count them and do not answer from them.
      const chain = new ChainStore(api);
      await expect(chain.countDescriptors(REGTEST, ACCOUNT, PASSKEY_WALLET)).resolves.toBe(0);
      await owner.query(`DELETE FROM "btc_wallet_descriptor" WHERE "id" <> $1 AND "account_key" LIKE 'wsh:%'`, [id]);
    });

    it('keeps the account key in the shape of the check', async () => {
      const refused = await owner
        .query(
          `INSERT INTO "btc_wallet_descriptor" ("blockchain", "descriptor", "account_key") VALUES ($1, 'wpkh(x)', $2)`,
          [REGTEST, `wsh:${'a'.repeat(390)}`],
          // A key set on a descriptor that is no multisig.
        )
        .catch((error: Error) => error.message);
      expect(refused).toContain('CHK_btc_wallet_descriptor_account_key');
    });
  });

  describe('account', () => {
    it('answers 404 without an Ultra account and for an unknown id, 400 for a history limit out of range', async () => {
      expect(await code(ultra.account(OTHER, REGTEST, {}))).toBe('DescriptorNotRegistered');
      expect(await code(ultra.account(ACCOUNT, REGTEST, { id: 'nope' }))).toBe('DescriptorNotRegistered');
      expect(await code(ultra.account(ACCOUNT, REGTEST, { id: UNKNOWN }))).toBe('DescriptorNotRegistered');
      expect(await code(ultra.account(ACCOUNT, REGTEST, { historyLimit: 0 }))).toBe('HistoryLimitInvalid');
    });

    it('answers the addresses, balance, outputs and history the sync service stored', async () => {
      const before = await ultra.account(ACCOUNT, REGTEST, { id });
      expect(before.wallets).toEqual([
        expect.objectContaining({ id, descriptor: ultraDescriptor(), scannedAt: null, addresses: [], complete: false }),
      ]);
      await syncAccount(id);
      const txid = await fund(0, 100_000, 1);
      const view = await ultra.account(ACCOUNT, REGTEST, {});
      expect(view.unresolvedPayment).toBeNull();
      const [wallet] = view.wallets;
      expect(wallet.scannedAt).not.toBeNull();
      expect(wallet.addresses.map((entry) => entry.address)).toEqual([
        ultraAddress(0, 0).address,
        ultraAddress(0, 1).address,
        ultraAddress(1, 0).address,
        ultraAddress(1, 1).address,
      ]);
      expect(wallet.balance).toEqual({ confirmed: 100_000, unconfirmed: 0, total: 100_000 });
      expect(wallet.utxos).toEqual([expect.objectContaining({ txid, value: 100_000 })]);
      expect(wallet.history).toEqual([expect.objectContaining({ txid, netAmount: 100_000, direction: 'incoming' })]);
      expect(wallet.complete).toBe(true);
      expect(wallet.outgoing).toEqual([]);
      // The passkey wallet does not answer from the Ultra addresses.
      await expect(new ChainStore(api).descriptorAddresses(REGTEST, ACCOUNT, PASSKEY_WALLET)).resolves.toEqual([]);
    });
  });

  describe('prepare, combine and submit', () => {
    it('refuses what it cannot prepare', async () => {
      expect(await code(ultra.prepare(ACCOUNT, REGTEST, prepareDto({ id: 'nope' })))).toBe('DescriptorNotRegistered');
      expect(await code(ultra.prepare(ACCOUNT, REGTEST, prepareDto({ id: UNKNOWN })))).toBe('DescriptorNotRegistered');
      expect(await code(ultra.prepare(OTHER, REGTEST, prepareDto()))).toBe('DescriptorNotRegistered');
      for (const change of [{ amount: undefined }, { sendAll: true }, { amount: 'max' }, { amount: '0' }]) {
        expect(await code(ultra.prepare(ACCOUNT, REGTEST, prepareDto(change)))).toBe('AmountInvalid');
      }
      // Rates are multiples of 0.1 sat/vB from the relay minimum of 0.1 (1.5 is one).
      for (const feeRate of [0, 0.05, 1.55, 1001, 'turbo']) {
        expect(await code(ultra.prepare(ACCOUNT, REGTEST, prepareDto({ feeRate })))).toBe('FeeRateChoiceInvalid');
      }
      expect(await code(ultra.prepare(ACCOUNT, REGTEST, prepareDto({ destination: 'nope' })))).toBe(
        'DestinationInvalid',
      );
      expect(await code(ultra.prepare(ACCOUNT, REGTEST, prepareDto({ destination: ultraAddress(0, 1).address })))).toBe(
        'DestinationIsOwnAddress',
      );
    });

    it('waits for the sync service: tip, fees, scan, addresses, previous transactions', async () => {
      await owner.query(`UPDATE "btc_chain_tip" SET "synced_at" = now() - interval '1 hour'`);
      expect(await code(ultra.prepare(ACCOUNT, REGTEST, prepareDto()))).toBe('ChainSyncStale');
      await owner.query(`UPDATE "btc_chain_tip" SET "synced_at" = now(), "node_height" = 210`);
      expect(await code(ultra.prepare(ACCOUNT, REGTEST, prepareDto()))).toBe('ChainSyncStale');
      await owner.query(`UPDATE "btc_chain_tip" SET "node_height" = NULL`);
      await owner.query(`UPDATE "btc_fee_estimate" SET "synced_at" = now() - interval '1 hour'`);
      expect(await code(ultra.prepare(ACCOUNT, REGTEST, prepareDto({ feeRate: 'fast' })))).toBe('FeeEstimatesStale');
      await owner.query(`DELETE FROM "btc_fee_estimate"`);
      expect(await code(ultra.prepare(ACCOUNT, REGTEST, prepareDto({ feeRate: undefined })))).toBe('FeeEstimatesStale');
      // Without estimates the regtest fallback answers outside prd.
      await syncAccount(id, false);
      await owner.query(`UPDATE "btc_fee_estimate" SET "estimates" = '{}'`);
      expect(await code(ultra.prepare(ACCOUNT, REGTEST, prepareDto({ feeRate: 'slow' })))).toBe('AccountSyncPending');
      await syncAccount(id);
      await owner.query(`UPDATE "btc_watched_address" SET "status" = 'pending' WHERE "address" = $1`, [
        ultraAddress(1, 1).address,
      ]);
      expect(await code(ultra.prepare(ACCOUNT, REGTEST, prepareDto()))).toBe('AccountSyncPending');
      await owner.query(`UPDATE "btc_watched_address" SET "status" = 'synced'`);
      // A previous transaction that is missing, of another txid, unparsable, or paying elsewhere: the sync is midway.
      const [{ txid }] = await owner.query(`SELECT "txid" FROM "btc_utxo"`);
      const [{ raw_hex: raw }] = await owner.query(`SELECT "raw_hex" FROM "btc_transaction" WHERE "txid" = $1`, [txid]);
      const other = previousTransactionTo(ultraAddress(0, 1).script, 100_000, 7).hex;
      for (const replacement of [null, other, 'zz']) {
        await owner.query(`DELETE FROM "btc_transaction" WHERE "txid" = $1`, [txid]);
        if (replacement !== null) {
          await owner.query(
            `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "vsize", "status", "synced_at")
             VALUES ($1, $2, $3, 150, 1, 'confirmed', now())`,
            [REGTEST, txid, replacement],
          );
        }
        expect(await code(ultra.prepare(ACCOUNT, REGTEST, prepareDto()))).toBe('AccountSyncPending');
      }
      await owner.query(`UPDATE "btc_transaction" SET "raw_hex" = $2 WHERE "txid" = $1`, [txid, raw]);
      // An output row whose value or position its stored transaction does not have.
      for (const change of [`"value" = 99999`, `"vout" = 5`]) {
        await owner.query(`UPDATE "btc_utxo" SET ${change} WHERE "txid" = $1`, [txid]);
        expect(await code(ultra.prepare(ACCOUNT, REGTEST, prepareDto()))).toBe('AccountSyncPending');
        await owner.query(`UPDATE "btc_utxo" SET "value" = 100000, "vout" = 0 WHERE "txid" = $1`, [txid]);
      }
      await owner.query(`DELETE FROM "btc_fee_estimate"`);
    });

    it('answers 503 FeeEstimatesUnavailable without estimates on prd', async () => {
      await owner.query(
        `INSERT INTO "btc_fee_estimate" ("blockchain", "estimates", "synced_at") VALUES ('Bitcoin', '{}', now())`,
      );
      const mainnet = ultraDescriptor(cosigners(true), true);
      const registered = await service('prd').registerDescriptor(ACCOUNT, 'Bitcoin', mainnet);
      expect(registered.firstAddress).toBe(ultraAddress(0, 0, mainnet, MAINNET).address);
      expect(
        await code(
          service('prd').prepare(ACCOUNT, 'Bitcoin', {
            id: registered.id,
            destination: MAINNET_DESTINATION,
            sendAll: true,
          }),
        ),
      ).toBe('FeeEstimatesUnavailable');
      await owner.query(`DELETE FROM "btc_fee_estimate"`);
      await syncAccount(id);
    });

    it('frees the coins of an abandoned review with the next payment, which ends it as superseded', async () => {
      const abandoned = await ultra.prepare(ACCOUNT, REGTEST, prepareDto());
      expect(abandoned.expiresAt).toBe('9999-12-31T23:59:59.999Z');
      // A refused prepare leaves the review as it was.
      expect(await code(ultra.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '99999' })))).toBe('InsufficientFunds');
      const psbts = [cosign(cosign(abandoned.psbt, a), b)];
      await expect(ultra.combine(ACCOUNT, REGTEST, { preparedId: abandoned.preparedId, psbts })).resolves.toMatchObject(
        { complete: true },
      );
      // The review was left (a closed tab, another device): the next payment spends the same coins.
      const next = await ultra.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '30000' }));
      expect(next.inputs).toEqual(abandoned.inputs);
      expect(await code(ultra.combine(ACCOUNT, REGTEST, { preparedId: abandoned.preparedId, psbts }))).toBe(
        'PrepareExpired:superseded',
      );
      expect(await code(ultra.submit(ACCOUNT, REGTEST, { preparedId: abandoned.preparedId, psbt: psbts[0] }))).toBe(
        'PrepareExpired:superseded',
      );
      await expect(owner.query(`SELECT count(*)::int AS "n" FROM "btc_outgoing_transaction"`)).resolves.toEqual([
        { n: 0 },
      ]);
    });

    it('prepares, combines two devices and queues the payment in the outbox of the sync service', async () => {
      (crypto.randomInt as unknown as jest.Mock).mockReturnValueOnce(0);
      const prepared = await ultra.prepare(ACCOUNT, REGTEST, prepareDto({ feeRate: undefined }));
      expect(prepared).toMatchObject({
        destination: DESTINATION,
        amount: 40_000,
        feeRate: 2,
        changeAddress: ultraAddress(1, 0).address,
        inputs: [{ address: ultraAddress(0, 0).address, value: 100_000 }],
      });
      expect(prepared.outputs.map((output) => output.kind)).toEqual(['change', 'destination']);
      expect(prepared.change).toBe(100_000 - 40_000 - prepared.fee);
      const psbt = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(prepared.psbt, 'base64')));
      expect(psbtTxid(psbt)).toBe(prepared.txid);
      expect(psbt.getInput(0).bip32Derivation).toHaveLength(3);
      expect(psbt.getInput(0).nonWitnessUtxo).toBeDefined();
      expect(psbt.getOutput(0).bip32Derivation).toHaveLength(3);

      // Combine: refusals first.
      expect(await code(ultra.combine(ACCOUNT, REGTEST, { preparedId: 'nope', psbts: [] }))).toBe('PrepareNotFound');
      expect(await code(ultra.combine(OTHER, REGTEST, { preparedId: prepared.preparedId, psbts: [] }))).toBe(
        'PrepareNotFound',
      );
      for (const psbts of [[], ['a', 'b', 'c', 'd'], 'x'] as never[]) {
        expect(await code(ultra.combine(ACCOUNT, REGTEST, { preparedId: prepared.preparedId, psbts }))).toBe(
          'PsbtCountInvalid',
        );
      }
      const byA = cosign(prepared.psbt, a);
      await expect(
        ultra.combine(ACCOUNT, REGTEST, { preparedId: prepared.preparedId, psbts: [byA] }),
      ).resolves.toMatchObject({ signatures: [1], complete: false });
      const combined = await ultra.combine(ACCOUNT, REGTEST, {
        preparedId: prepared.preparedId,
        psbts: [byA, cosign(prepared.psbt, b)],
      });
      expect(combined).toMatchObject({ signatures: [2], complete: true });

      // Submit: one signature is not enough.
      expect(await code(ultra.submit(ACCOUNT, REGTEST, { preparedId: prepared.preparedId, psbt: byA }))).toBe(
        'TransactionNotSigned',
      );
      const submitted = await ultra.submit(ACCOUNT, REGTEST, {
        preparedId: prepared.preparedId,
        psbt: combined.psbt,
      });
      expect(submitted).toEqual({
        httpStatus: 202,
        body: { txid: prepared.txid, prepareId: prepared.preparedId, status: 'queued', alreadySubmitted: false },
      });
      const [row] = await owner.query(`SELECT * FROM "btc_outgoing_transaction"`);
      expect(row).toMatchObject({ txid: prepared.txid, multisig_descriptor_id: id, encrypted_secret_id: null });
      // A repeated submit answers the queued row.
      await expect(
        ultra.submit(ACCOUNT, REGTEST, { preparedId: prepared.preparedId, psbt: combined.psbt }),
      ).resolves.toMatchObject({ httpStatus: 202, body: { alreadySubmitted: true } });
      // While it is queued it is the account's unresolved payment: no further prepare, as on the Bitcoin routes.
      await expect(send.unresolvedOfAccount(ACCOUNT, REGTEST)).resolves.toMatchObject({
        txid: prepared.txid,
        prepareId: prepared.preparedId,
      });
      await expect(ultra.prepare(ACCOUNT, REGTEST, prepareDto())).rejects.toMatchObject({
        response: { code: 'PaymentUnresolved', prepareId: prepared.preparedId },
      });
      // The Ultra account shows it, and names it as the account's unresolved payment; the passkey wallet's outbox
      // view does not list it.
      const view = await ultra.account(ACCOUNT, REGTEST, { id });
      expect(view.unresolvedPayment).toMatchObject({ txid: prepared.txid, prepareId: prepared.preparedId });
      const [wallet] = view.wallets;
      expect(wallet.outgoing).toEqual([expect.objectContaining({ txid: prepared.txid, status: 'queued' })]);
      await expect(send.outgoingOfAccount(ACCOUNT, REGTEST, 60_000, 10, null)).resolves.toEqual([]);
      // Two keys signed: the input address is the account's.
      await expect(owner.query(`SELECT "wallet_account_id" FROM "btc_address_owner"`)).resolves.toEqual([
        { wallet_account_id: ACCOUNT },
      ]);
      // A passkey prepared payment is no Ultra payment.
      const [passkey] = await owner.query(
        `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
           "amount", "fee", "fee_rate", "expires_at") VALUES ($1, $2, $3, 'x', '[]', '[]', 1, 1, 1, now()) RETURNING "id"`,
        [ACCOUNT, REGTEST, 'ab'.repeat(32)],
      );
      expect(await code(ultra.submit(ACCOUNT, REGTEST, { preparedId: passkey.id, psbt: byA }))).toBe('PrepareNotFound');
    });

    it('sends everything without change, and refuses an ended or parallel submit', async () => {
      await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'rejected'`);
      await fund(1, 30_000, 2);
      (crypto.randomInt as unknown as jest.Mock).mockReturnValueOnce(1);
      const fixed = await ultra.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '1000' }));
      expect(fixed.outputs.map((output) => output.kind)).toEqual(['destination', 'change']);
      const all = await ultra.prepare(
        ACCOUNT,
        REGTEST,
        prepareDto({ amount: undefined, sendAll: true, feeRate: 'fast' }),
      );
      expect(all).toMatchObject({ change: 0, changeAddress: null, feeRate: 3 });
      expect(all.outputs.map((output) => output.kind)).toEqual(['destination']);
      const signed = cosign(cosign(all.psbt, c), b);

      // Another payment of the account is queued again: this one is not queued while its outcome is unknown.
      await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'queued'`);
      const [first] = await owner.query(`SELECT "prepare_id" AS "prepareId" FROM "btc_outgoing_transaction"`);
      await expect(ultra.submit(ACCOUNT, REGTEST, { preparedId: all.preparedId, psbt: signed })).rejects.toMatchObject({
        response: { code: 'PaymentUnresolved', prepareId: first.prepareId },
      });
      await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'rejected'`);

      // A coin spent outside of this service (another wallet with the same keys), or gone from the synced address:
      // nothing is queued, and the refusal ends the payment: it stays refused once the coin is back.
      const submitAll = () => ultra.submit(ACCOUNT, REGTEST, { preparedId: all.preparedId, psbt: signed });
      /** As it was prepared, for the next cause. */
      const live = () =>
        owner.query(`UPDATE "bitcoin_prepared_payment" SET "expires_at" = $1, "end_reason" = NULL WHERE "id" = $2`, [
          all.expiresAt,
          all.preparedId,
        ]);
      await owner.query(`UPDATE "btc_utxo" SET "spent_by_txid" = $1 WHERE "value" = 30000`, ['ee'.repeat(32)]);
      expect(await code(submitAll())).toBe('PrepareExpired:inputsSpent');
      await owner.query(`UPDATE "btc_utxo" SET "spent_by_txid" = NULL WHERE "value" = 30000`);
      expect(await code(submitAll())).toBe('PrepareExpired:inputsSpent');
      await live();
      await owner.query(`UPDATE "btc_utxo" SET "vout" = 7 WHERE "value" = 30000`);
      expect(await code(submitAll())).toBe('PrepareExpired:inputsSpent');
      await owner.query(`UPDATE "btc_utxo" SET "vout" = 0 WHERE "value" = 30000`);
      await live();
      // The node's lowest fee rate rose above the 3 sat/vB of the payment.
      await owner.query(`UPDATE "btc_fee_estimate" SET "relay_fee_rate" = 50, "relay_fee_synced_at" = now()`);
      expect(await code(submitAll())).toBe('PrepareExpired:feeTooLow');
      await owner.query(`UPDATE "btc_fee_estimate" SET "relay_fee_rate" = 1`);
      expect(await code(submitAll())).toBe('PrepareExpired:feeTooLow');

      await owner.query(
        `UPDATE "bitcoin_prepared_payment" SET "expires_at" = now() - interval '1 minute', "end_reason" = NULL
         WHERE "id" = $1`,
        [all.preparedId],
      );
      expect(await code(submitAll())).toBe('PrepareExpired');
      // Signed by both keys and sent outside of this service: answered as broadcast, never as a payment to prepare again.
      const combineAll = () => ultra.combine(ACCOUNT, REGTEST, { preparedId: all.preparedId, psbts: [signed] });
      expect(await code(combineAll())).toBe('PrepareExpired');
      await owner.query(
        `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "fee", "vsize", "status", "synced_at")
         VALUES ($1, $2, '00', 1, 100, 'mempool', now())`,
        [REGTEST, all.txid],
      );
      await expect(combineAll()).resolves.toMatchObject({ complete: true });
      await expect(submitAll()).resolves.toEqual({
        httpStatus: 200,
        body: { txid: all.txid, prepareId: all.preparedId, status: 'broadcast', alreadySubmitted: true },
      });
      await owner.query(`DELETE FROM "btc_transaction" WHERE "txid" = $1`, [all.txid]);
      // Another submit of the payment holds the locks while combine reads it as ended, and commits then: no 410.
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      let marked = false;
      const mark = (at: string) =>
        `UPDATE "bitcoin_prepared_payment" SET "submitted_at" = ${at} WHERE "id" = '${all.preparedId}'`;
      const locks = jest.spyOn(send, 'underSpendLock');
      const other = owner.transaction(async (manager) => {
        await manager.query(`SELECT pg_advisory_xact_lock($1, hashtext($2))`, [BITCOIN_SPEND_ADVISORY_LOCK, REGTEST]);
        await manager.query(mark('now()'));
        marked = true;
        await held;
      });
      try {
        await pollUntil(() => marked);
        // Not free in time: busy, never a 410 that was not confirmed.
        expect(await code(combineAll())).toBe('SpendLockBusy');
        expect(locks).toHaveBeenCalledTimes(1);
        // Free by the time of its locks.
        const underLock = BitcoinSendStore.prototype.underSpendLock.bind(send) as typeof send.underSpendLock;
        locks.mockImplementationOnce(async (...args) => {
          release();
          await other;
          return underLock(...args);
        });
        await expect(combineAll()).resolves.toMatchObject({ complete: true });
      } finally {
        release();
        await other;
        locks.mockRestore();
      }
      await owner.query(mark('NULL'));
      // Ended by the time of this read, but a parallel submit queued it under the lock first: its answer, never 410.
      const lock = jest.spyOn(SpendTransaction.prototype, 'lockPrepared');
      lock.mockImplementationOnce(async () => ({ live: false, submittedAt: new Date() }) as never);
      await expect(ultra.submit(ACCOUNT, REGTEST, { preparedId: all.preparedId, psbt: signed })).resolves.toMatchObject(
        { body: { prepareId: all.preparedId, alreadySubmitted: true } },
      );
      await owner.query(
        `UPDATE "bitcoin_prepared_payment" SET "expires_at" = now() + interval '1 hour' WHERE "id" = $1`,
        [all.preparedId],
      );
      // It ended while the submit waited for its locks.
      lock.mockImplementationOnce(async () => ({ live: false, submittedAt: null, endReason: 'released' }) as never);
      expect(await code(submitAll())).toBe('PrepareExpired:released');
      // It was swept while the submit waited for its locks: nothing is queued.
      lock.mockImplementationOnce(async () => undefined);
      expect(await code(submitAll())).toBe('PrepareNotFound');
      // A parallel submit was first: this one answers its row, without queueing it again (no row here, which the
      // submit of the Bitcoin routes answers as `broadcast`).
      lock.mockImplementationOnce(async () => ({ live: true, submittedAt: new Date() }) as never);
      await expect(ultra.submit(ACCOUNT, REGTEST, { preparedId: all.preparedId, psbt: signed })).resolves.toEqual({
        httpStatus: 200,
        body: { txid: all.txid, prepareId: all.preparedId, status: 'broadcast', alreadySubmitted: true },
      });
      await expect(send.outgoingOfPrepare(REGTEST, all.preparedId, ACCOUNT)).resolves.toBeUndefined();
    });

    it('ends the oldest unsubmitted prepared payments at the cap instead of refusing the next one', async () => {
      await owner.query(`DELETE FROM "bitcoin_prepared_payment" WHERE "submitted_at" IS NULL`);
      await owner.query(
        `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
           "amount", "fee", "fee_rate", "expires_at", "created_at")
         SELECT $1, $2, lpad(to_hex(n), 64, '0'), 'x', '[]', '[]', 1, 1, 1, now() + interval '1 hour',
           now() - make_interval(days => n)
         FROM generate_series(1, 20) AS n`,
        [ACCOUNT, REGTEST],
      );
      const prepared = await ultra.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '1000' }));
      const rows = await owner.query(
        `SELECT "id", "txid", "expires_at" > now() AS "live", "end_reason" FROM "bitcoin_prepared_payment"
         WHERE "submitted_at" IS NULL`,
      );
      expect(rows.filter((row: { live: boolean }) => row.live)).toHaveLength(20);
      expect(rows.find((row: { id: string }) => row.id === prepared.preparedId)).toMatchObject({ live: true });
      expect(rows.filter((row: { live: boolean }) => !row.live)).toEqual([
        expect.objectContaining({ txid: (20).toString(16).padStart(64, '0'), end_reason: 'superseded' }),
      ]);
    });

    it('releases an Ultra prepared payment with the cancel of the Bitcoin routes, like a single-key one', async () => {
      await owner.query(`DELETE FROM "bitcoin_prepared_payment" WHERE "psbt" = 'x'`);
      const cancel = new BitcoinSendService(config('loc'), send);
      const prepared = await ultra.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '1000' }));
      const signed = cosign(cosign(prepared.psbt, a), c);
      // The submit of the Bitcoin routes does not find an Ultra payment: by its id alone it neither answers nor ends it.
      expect(await code(cancel.submit(ACCOUNT, REGTEST, { prepareId: prepared.preparedId }))).toBe('PrepareNotFound');
      await expect(
        owner.query(`SELECT "expires_at" > now() AS "live" FROM "bitcoin_prepared_payment" WHERE "id" = $1`, [
          prepared.preparedId,
        ]),
      ).resolves.toEqual([{ live: true }]);
      await expect(cancel.cancel(ACCOUNT, REGTEST, prepared.preparedId)).resolves.toBeUndefined();
      // Released: no longer live, its signatures are of no use, and its input is free for the next prepare.
      const [row] = await owner.query(
        `SELECT "expires_at" <= now() AS "released", "multisig_descriptor_id" FROM "bitcoin_prepared_payment"
         WHERE "id" = $1`,
        [prepared.preparedId],
      );
      expect(row).toEqual({ released: true, multisig_descriptor_id: id });
      expect(await code(ultra.combine(ACCOUNT, REGTEST, { preparedId: prepared.preparedId, psbts: [signed] }))).toBe(
        'PrepareExpired:released',
      );
      expect(await code(ultra.submit(ACCOUNT, REGTEST, { preparedId: prepared.preparedId, psbt: signed }))).toBe(
        'PrepareExpired:released',
      );
      const again = await ultra.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '1000' }));
      expect(again.inputs).toEqual(prepared.inputs);
      // A repeat answers the same; another account's cancel does not find it.
      await expect(cancel.cancel(ACCOUNT, REGTEST, prepared.preparedId)).resolves.toBeUndefined();
      expect(await code(cancel.cancel(OTHER, REGTEST, again.preparedId))).toBe('PrepareNotFound');
      // Its review stayed open for three months, and the cleanup ran meanwhile: it is still queued as confirmed. A
      // submitted Ultra payment is never released.
      await owner.query(
        `UPDATE "bitcoin_prepared_payment" SET "created_at" = now() - interval '90 days' WHERE "id" = $1`,
        [again.preparedId],
      );
      await send.sweepEnded();
      await ultra.submit(ACCOUNT, REGTEST, { preparedId: again.preparedId, psbt: cosign(cosign(again.psbt, b), c) });
      expect(await code(cancel.cancel(ACCOUNT, REGTEST, again.preparedId))).toBe('PrepareAlreadySubmitted');
      // Nor does it answer a submitted one, by its id or with its signed transaction.
      const [queued] = await owner.query(`SELECT "raw_hex" FROM "btc_outgoing_transaction" WHERE "prepare_id" = $1`, [
        again.preparedId,
      ]);
      for (const dto of [
        { prepareId: again.preparedId },
        { prepareId: again.preparedId, transactionHex: queued.raw_hex },
      ]) {
        expect(await code(cancel.submit(ACCOUNT, REGTEST, dto))).toBe('PrepareNotFound');
      }
      // A submitted one still combines with an end marker in the past (for example to look at its signatures again).
      await owner.query(
        `UPDATE "bitcoin_prepared_payment" SET "expires_at" = now() - interval '1 minute' WHERE "id" = $1`,
        [again.preparedId],
      );
      await expect(
        ultra.combine(ACCOUNT, REGTEST, { preparedId: again.preparedId, psbts: [cosign(again.psbt, a)] }),
      ).resolves.toMatchObject({ signatures: [1] });
    });

    // Feature transactionPasskeyConfirmation: the Ultra submit calls the same check as the submit of the Bitcoin routes
    // and uses the confirmation up in the transaction that queues the payment.
    it('queues an Ultra payment only with its passkey confirmation while transactionPasskeyConfirmation is on', async () => {
      await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'rejected'`);
      await owner.query(`DELETE FROM "passkey_challenge"`);
      const features = new WalletFeatures({ ...readWalletFeatures('loc'), transactionPasskeyConfirmation: true });
      const confirmed = {
        challengeId: '00000000-0000-4000-8000-0000000000e1',
        challenge: 'ultra-confirm-challenge',
        walletAccountId: ACCOUNT,
        sessionKey: 'session-ultra',
        credentialId: 'ultra-passkey',
      };
      // The active passkey that answered it: the queue transaction checks it again.
      await owner.query(
        `INSERT INTO "passkey_credential" ("wallet_account_id", "credential_id", "public_key", "user_handle")
         VALUES ($1, $2, 'pk', 'handle') ON CONFLICT DO NOTHING`,
        [ACCOUNT, confirmed.credentialId],
      );
      const check = jest.fn(async () => confirmed);
      const withFeature = (confirmations?: TransactionConfirmations) =>
        new UltraService(
          config('loc'),
          api,
          new UltraStore(api),
          send,
          new BitcoinSendService(config('loc'), send, features, undefined, confirmations),
        );
      const prepared = await ultra.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '1000' }));
      const dto = { preparedId: prepared.preparedId, psbt: cosign(cosign(prepared.psbt, a), b) };
      const queued = async () =>
        (
          await owner.query(`SELECT count(*)::int AS "n" FROM "btc_outgoing_transaction" WHERE "prepare_id" = $1`, [
            prepared.preparedId,
          ])
        )[0].n;

      // A service without the check refuses while the feature is on: nothing is queued.
      expect(await code(withFeature().submit(ACCOUNT, REGTEST, dto, 'session-ultra'))).toBe(
        'TransactionConfirmationRequired',
      );
      expect(await queued()).toBe(0);

      // Its transaction is out, sent elsewhere, or was in a block and the sweep marked the payment submitted: answered
      // as sent without a confirmation, and nothing is queued.
      const broadcast = { httpStatus: 200, body: { status: 'broadcast', alreadySubmitted: true } };
      await owner.query(
        `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "fee", "vsize", "status", "synced_at")
         VALUES ($1, $2, '00', 1, 100, 'mempool', now())`,
        [REGTEST, prepared.txid],
      );
      await expect(withFeature().submit(ACCOUNT, REGTEST, dto, 'session-ultra')).resolves.toMatchObject(broadcast);
      await owner.query(`DELETE FROM "btc_transaction" WHERE "txid" = $1`, [prepared.txid]);
      const markSubmitted = (value: string) =>
        owner.query(`UPDATE "bitcoin_prepared_payment" SET "submitted_at" = ${value} WHERE "id" = $1`, [
          prepared.preparedId,
        ]);
      await markSubmitted('now()');
      await expect(withFeature().submit(ACCOUNT, REGTEST, dto, 'session-ultra')).resolves.toMatchObject(broadcast);
      await markSubmitted('NULL');
      expect(await queued()).toBe(0);

      // The check passes, but its confirm challenge is gone: refused in the queue transaction, nothing is queued.
      const service = withFeature({ check } as unknown as TransactionConfirmations);
      const confirmation = { challengeId: confirmed.challengeId, response: {} };
      expect(await code(service.submit(ACCOUNT, REGTEST, { ...dto, confirmation }, 'session-ultra'))).toBe(
        'TransactionConfirmationInvalid',
      );
      expect(await queued()).toBe(0);
      expect(check).toHaveBeenLastCalledWith(
        ACCOUNT,
        'session-ultra',
        { blockchain: REGTEST, prepareId: prepared.preparedId, txid: prepared.txid },
        confirmation,
      );

      // With its challenge: queued, and the challenge is used up with it.
      await owner.query(
        `INSERT INTO "passkey_challenge" ("id", "wallet_account_id", "challenge", "purpose", "session_key", "expires_at")
         VALUES ($1, $2, $3, 'confirm', $4, now() + interval '5 minutes')`,
        [confirmed.challengeId, ACCOUNT, confirmed.challenge, confirmed.sessionKey],
      );
      // A retry after an unknown outcome reads no row yet; its check runs only after the earlier attempt queued the
      // payment and used the confirmation up, and refuses the used confirmation. The retry answers the queued payment.
      let earlier: unknown;
      check.mockImplementationOnce(async () => {
        earlier = await service.submit(ACCOUNT, REGTEST, { ...dto, confirmation }, 'session-ultra');
        throw walletError(400, 'TransactionConfirmationInvalid');
      });
      await expect(service.submit(ACCOUNT, REGTEST, { ...dto, confirmation }, 'session-ultra')).resolves.toMatchObject({
        httpStatus: 202,
        body: { prepareId: prepared.preparedId, alreadySubmitted: true },
      });
      expect(earlier).toMatchObject({
        httpStatus: 202,
        body: { prepareId: prepared.preparedId, alreadySubmitted: false },
      });
      expect(await queued()).toBe(1);
      expect(await owner.query(`SELECT "id" FROM "passkey_challenge"`)).toEqual([]);

      // A retry of the queued payment answers its row before the check: no second confirmation.
      check.mockClear();
      await expect(service.submit(ACCOUNT, REGTEST, dto, 'session-ultra')).resolves.toMatchObject({
        body: { alreadySubmitted: true },
      });
      expect(check).not.toHaveBeenCalled();
    });

    // Feature transactionPasskeyConfirmation with the real begin and check: `confirm/begin` finds the Ultra prepared
    // payment and checks that it can still be sent, the passkey ceremony is bound to it, and the Ultra submit queues it with the
    // assertion of a software passkey, verified by the real verifier, and uses its challenge up.
    it('confirms an Ultra payment with a real begin and a real passkey assertion', async () => {
      await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'rejected'`);
      await owner.query(`DELETE FROM "passkey_challenge"`);
      const origin = 'http://localhost:3000';
      const session = 'session-ultra-real';
      const source = new DataSource({
        type: 'postgres',
        url: testDatabaseUrl(),
        entities: [
          WalletAccount,
          PasskeyCredential,
          PasskeyChallenge,
          PasskeyAddress,
          PasskeyDiagnostic,
          BitcoinPreparedPayment,
        ],
      });
      await source.initialize();
      try {
        const features = new WalletFeatures({ ...readWalletFeatures('loc'), transactionPasskeyConfirmation: true });
        const verifier = new SimpleWebAuthnVerifier();
        const passkeys = new PasskeyService(
          source.getRepository(PasskeyCredential),
          source.getRepository(PasskeyChallenge),
          { assertConfigured: () => ({ rpId: 'localhost', origin }) } as never,
          {} as never,
          source,
          verifier,
          features,
        );
        const authenticator = new TestAuthenticator('localhost', origin);
        const registration = crypto.randomBytes(32).toString('base64url');
        const registered = await verifier.verifyRegistration({
          response: authenticator.register(registration) as never,
          expectedChallenge: registration,
          expectedOrigin: origin,
          expectedRPID: 'localhost',
        });
        await owner.query(
          `INSERT INTO "passkey_credential" ("wallet_account_id", "credential_id", "public_key", "user_handle")
           VALUES ($1, $2, $3, 'handle')`,
          [ACCOUNT, registered.credentialId, registered.publicKey],
        );
        const confirmations = new TransactionConfirmations(features, passkeys);
        const sendService = new BitcoinSendService(config('loc'), send, features, undefined, confirmations);
        const service = new UltraService(config('loc'), api, new UltraStore(api), send, sendService);
        const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '1000' }));

        // The begin of the route: the Ultra prepared payment is confirmable, with its prepareId and txid.
        const target = await sendService.confirmationTarget(ACCOUNT, REGTEST, prepared.preparedId);
        expect(target).toEqual({ blockchain: REGTEST, prepareId: prepared.preparedId, txid: prepared.txid });
        const begun = await confirmations.begin(ACCOUNT, session, null, target, origin);
        expect(begun.kind).toBe('passkey');
        const challengeId = (begun as { challengeId: string }).challengeId;
        await expect(
          owner.query(
            `SELECT "purpose", "wallet_account_id" AS "account", "session_key" AS "session" FROM "passkey_challenge"
             WHERE "id" = $1`,
            [challengeId],
          ),
        ).resolves.toEqual([{ purpose: 'confirm', account: ACCOUNT, session }]);

        const confirmation = {
          challengeId,
          response: authenticator.authenticate((begun as { options: { challenge: string } }).options.challenge),
        };
        const dto = { preparedId: prepared.preparedId, psbt: cosign(cosign(prepared.psbt, a), b), confirmation };
        await expect(service.submit(ACCOUNT, REGTEST, dto, session)).resolves.toMatchObject({
          httpStatus: 202,
          body: { txid: prepared.txid, prepareId: prepared.preparedId, alreadySubmitted: false },
        });
        await expect(
          owner.query(`SELECT "id" FROM "passkey_challenge" WHERE "id" = $1`, [challengeId]),
        ).resolves.toEqual([]);
        // Submitted: no further begin for it.
        expect(await code(sendService.confirmationTarget(ACCOUNT, REGTEST, prepared.preparedId))).toBe(
          'PrepareAlreadySubmitted',
        );
      } finally {
        await source.destroy();
      }
    });
  });
});
