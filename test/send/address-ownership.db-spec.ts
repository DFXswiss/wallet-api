import { HttpException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BITCOIN_NETWORKS, REGTEST_PARAMS, decodeWalletAddress } from '../../src/bitcoin/bitcoin-network';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore } from '../../src/bitcoin/bitcoin-send.store';
import { ChainBalanceHistoryService } from '../../src/bitcoin/chain/chain-balance-history.service';
import { ChainService } from '../../src/bitcoin/chain/chain.service';
import { ChainStore, PASSKEY_WALLET } from '../../src/bitcoin/chain/chain.store';
import { WALLET_ERROR_CATALOG } from '../../src/common/wallet-error-catalog';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { BitcoinStore } from '../../src/sync/bitcoin/bitcoin-store';
import { SyncDatabase } from '../../src/sync/database';
import { isolatedConfig, p2wpkh } from '../bitcoin-fixtures';
import {
  ACCOUNT,
  CHANGE,
  OTHER_ACCOUNT,
  PREVIOUS_TRANSACTIONS,
  RECEIVE,
  prepareDto,
  signedHex,
  spendableUtxo,
} from '../bitcoin-service.fixtures';
import { fixtureAccountKeySql } from '../sync/support/chain-fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { MemoryLogger } from '../sync/support/fakes';
import { allFamiliesOn } from '../wallet-families.fixtures';

// Findings of the security audit of 2026-12-07 on the ownership of addresses that prepare spends from, with the real
// service and store as role wallet_api and the sync service's store as role wallet_sync:
// - wallet-api:bitcoin-chain:descriptor-registration-overrides-address-owner
// - wallet-api:bitcoin-prepare:first-requester-ownership-squat
// - wallet-api:bitcoin-send:prepare-address-owner-oracle

const REGTEST = 'BitcoinRegtest';
/** The account that holds the key of RECEIVE. */
const HOLDER = ACCOUNT;
/** Another account that knows RECEIVE (and the public descriptor of HOLDER's wallet), but not its key. */
const INTRUDER = OTHER_ACCOUNT;
/** An address of INTRUDER's own wallet. */
const INTRUDER_ADDRESS = p2wpkh(7, REGTEST_PARAMS);

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

/** The whole answer of a refused prepare: status and body. */
async function refusal(run: () => Promise<unknown>): Promise<{ status: number; body: unknown }> {
  try {
    await run();
  } catch (error) {
    if (error instanceof HttpException) {
      return { status: error.getStatus(), body: error.getResponse() };
    }
    throw error;
  }
  throw new Error('Expected a refusal');
}

const PENDING = {
  status: 409,
  body: {
    statusCode: 409,
    code: 'AccountSyncPending',
    message: 'AccountSyncPending',
    userMessage: WALLET_ERROR_CATALOG.AccountSyncPending.userMessage,
    retryable: true,
  },
};

describe('ownership of the addresses prepare spends from (Postgres, roles wallet_api and wallet_sync)', () => {
  let owner: DataSource;
  let api: DataSource;
  let syncDb: SyncDatabase;
  let service: BitcoinSendService;

  beforeAll(async () => {
    owner = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    syncDb = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
    service = new BitcoinSendService(isolatedConfig({ ENVIRONMENT: 'loc' }), new BitcoinSendStore(api));
  });

  afterAll(async () => {
    await syncDb?.close();
    await api?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    for (const table of [
      'btc_outgoing_transaction',
      'bitcoin_prepared_payment',
      'btc_utxo',
      'btc_transaction',
      'btc_watched_address',
      'btc_wallet_descriptor',
      'btc_chain_tip',
      'wallet_account',
    ]) {
      await owner.query(`DELETE FROM "${table}"`);
    }
    await owner.query('INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)', [HOLDER, INTRUDER]);
    await owner.query(`INSERT INTO "btc_chain_tip" VALUES ($1, 105, 'h', 105, now())`, [REGTEST]);
  });

  /** One pass of the sync service: every watched address is synced now. */
  const syncPass = () => owner.query(`UPDATE "btc_watched_address" SET "status" = 'synced', "synced_at" = now()`);

  /** A confirmed output of 100,000 sats to RECEIVE with its stored previous transaction (RECEIVE must be watched). */
  async function fundReceive(): Promise<void> {
    const utxo = spendableUtxo(100_000, '4');
    const raw = PREVIOUS_TRANSACTIONS.get(utxo.txid) as string;
    await owner.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "vsize", "status", "synced_at")
       VALUES ($1, $2, $3, 1, 'confirmed', now())`,
      [REGTEST, utxo.txid, raw],
    );
    const script = Buffer.from(decodeWalletAddress(BITCOIN_NETWORKS.BitcoinRegtest, RECEIVE).script).toString('hex');
    await owner.query(
      `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height", "synced_at")
       VALUES ($1, $2, 0, $3, 100000, $4, 100, now())`,
      [REGTEST, utxo.txid, RECEIVE, script],
    );
  }

  /** HOLDER's prepare from RECEIVE, with CHANGE as its change address. */
  const holderPrepare = () => service.prepare(HOLDER, REGTEST, prepareDto({ addresses: [RECEIVE], amount: '50000' }));

  /**
   * HOLDER asks for RECEIVE, the sync service syncs it, HOLDER prepares from it and submits the payment signed with the
   * key of RECEIVE. The broadcast then fails, so the output is free again for the next prepare.
   */
  async function holderSpendsOnce(fund = true): Promise<void> {
    expect(await refusal(holderPrepare)).toEqual(PENDING);
    if (fund) {
      await fundReceive();
    }
    await syncPass();
    const prepared = await holderPrepare();
    expect(prepared).toMatchObject({ amount: 50_000, inputs: [{ address: RECEIVE }] });
    await expect(
      service.submit(HOLDER, REGTEST, { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) }),
    ).resolves.toMatchObject({ httpStatus: 202 });
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'failed'`);
    await owner.query('DELETE FROM "bitcoin_prepared_payment"');
  }

  const owners = () =>
    owner.query(`SELECT "address", "wallet_account_id" AS "account" FROM "btc_address_owner" ORDER BY "address"`);

  const intruderPrepares = async () =>
    (await owner.query(`SELECT 1 FROM "bitcoin_prepared_payment" WHERE "wallet_account_id" = $1`, [INTRUDER])).length;

  // An account that knows another wallet's public descriptor registers it as its own. The gap extension of the sync
  // service then derived the addresses of that wallet, and linked the ones the wallet already spent from to the
  // registrant's descriptor: the holder got 403, the registrant could reserve the holder's outputs.
  it('keeps an address with the account that spent from it when another account registers its descriptor', async () => {
    await holderSpendsOnce();

    const [{ id }] = await owner.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
       VALUES ($1, $2, $3, ${fixtureAccountKeySql('$3')}) RETURNING "id"`,
      [REGTEST, INTRUDER, 'wpkh([00000000/84h/1h/0h]tpubholder/<0;1>/*)'],
    );
    // The gap extension of the sync service derives RECEIVE (and CHANGE, which nobody spent from yet).
    await new BitcoinStore(syncDb, REGTEST).addDerived(
      id,
      [
        {
          address: RECEIVE,
          scripthash: 'aa'.repeat(32),
          walletAccountId: INTRUDER,
          descriptorId: id,
          chain: 0,
          index: 0,
        },
        {
          address: CHANGE,
          scripthash: 'bb'.repeat(32),
          walletAccountId: INTRUDER,
          descriptorId: id,
          chain: 1,
          index: 0,
        },
      ],
      [0, 0],
      [1, 1],
    );
    expect(
      await owner.query(`SELECT "descriptor_id" FROM "btc_watched_address" WHERE "address" = $1`, [RECEIVE]),
    ).toEqual([{ descriptor_id: null }]);

    // The holder still spends; the registrant is refused, also after the sync service synced its request.
    await expect(holderPrepare()).resolves.toMatchObject({ amount: 50_000, inputs: [{ address: RECEIVE }] });
    await owner.query('DELETE FROM "bitcoin_prepared_payment"');
    const intruder = () =>
      service.prepare(
        INTRUDER,
        REGTEST,
        prepareDto({ addresses: [RECEIVE], changeAddress: INTRUDER_ADDRESS, amount: 'max' }),
      );
    expect(await refusal(intruder)).toEqual(PENDING);
    await syncPass();
    expect(await refusal(intruder)).toEqual(PENDING);
    expect(await intruderPrepares()).toBe(0);
    await expect(holderPrepare()).resolves.toMatchObject({ amount: 50_000 });
  });

  /**
   * The holder prepares from an unclaimed RECEIVE; while the payment is live, the gap extension of another account's
   * descriptor links RECEIVE; the holder's signed submit then makes the holder its owner. RECEIVE stays linked to the
   * other account's descriptor (wallet-api cannot unlink it).
   */
  async function linkedBeforeHolderSubmit(): Promise<void> {
    expect(await refusal(holderPrepare)).toEqual(PENDING);
    await fundReceive();
    await syncPass();
    const prepared = await holderPrepare();
    const [{ id }] = await owner.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
       VALUES ($1, $2, $3, ${fixtureAccountKeySql('$3')}) RETURNING "id"`,
      [REGTEST, INTRUDER, 'wpkh([00000000/84h/1h/0h]tpubholder/<0;1>/*)'],
    );
    await new BitcoinStore(syncDb, REGTEST).addDerived(
      id,
      [
        {
          address: RECEIVE,
          scripthash: 'aa'.repeat(32),
          walletAccountId: INTRUDER,
          descriptorId: id,
          chain: 0,
          index: 0,
        },
      ],
      [0, 0],
      [1, 0],
    );
    expect(
      await owner.query(`SELECT "descriptor_id" FROM "btc_watched_address" WHERE "address" = $1`, [RECEIVE]),
    ).toEqual([{ descriptor_id: id }]);
    // Before the holder's submit, RECEIVE is an unclaimed address of the other account's descriptor.
    await expect(new ChainStore(api).descriptorAddresses(REGTEST, INTRUDER, PASSKEY_WALLET)).resolves.toEqual([
      RECEIVE,
    ]);
    await expect(
      service.submit(HOLDER, REGTEST, { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) }),
    ).resolves.toMatchObject({ httpStatus: 202 });
    expect(await owners()).toEqual([{ address: RECEIVE, account: HOLDER }]);
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'failed'`);
    await owner.query('DELETE FROM "bitcoin_prepared_payment"');
  }

  // The owner decides over the descriptor: the holder spends, the other account is refused.
  it('lets the owner spend an address that another account’s descriptor linked before the owner’s submit', async () => {
    await linkedBeforeHolderSubmit();
    await expect(new ChainStore(api).descriptorAddresses(REGTEST, INTRUDER, PASSKEY_WALLET)).resolves.toEqual([]);
    await expect(holderPrepare()).resolves.toMatchObject({ amount: 50_000, inputs: [{ address: RECEIVE }] });
    await owner.query('DELETE FROM "bitcoin_prepared_payment"');
    const intruder = () =>
      service.prepare(
        INTRUDER,
        REGTEST,
        prepareDto({ addresses: [RECEIVE], changeAddress: INTRUDER_ADDRESS, amount: 'max' }),
      );
    expect(await refusal(intruder)).toEqual(PENDING);
    await syncPass();
    expect(await refusal(intruder)).toEqual(PENDING);
    expect(await intruderPrepares()).toBe(0);
  });

  // The read routes of the other account must not show the holder's address as one of its own descriptor (balance,
  // outputs, history), and an explicit request of it is masked like any address the account asks for first.
  it('shows the other account nothing of an owned address its descriptor still links', async () => {
    await linkedBeforeHolderSubmit();
    await owner.query(`UPDATE "btc_watched_address" SET "confirmed_balance" = 100000 WHERE "address" = $1`, [RECEIVE]);
    await owner.query(
      `INSERT INTO "price_point" ("asset", "currency", "resolution", "time", "price", "synced_at")
       VALUES ('btc', 'chf', '1w', now() - interval '1 hour', 50000, now())`,
    );
    const config = isolatedConfig({ ENVIRONMENT: 'loc' });
    const chain = new ChainService(config, new ChainStore(api), allFamiliesOn());
    const view = await chain.account(INTRUDER, REGTEST, {});
    expect(view.addresses).toEqual([]);
    expect(JSON.stringify(view)).not.toContain(RECEIVE);
    const history = await new ChainBalanceHistoryService(config, new ChainStore(api)).balanceHistory(
      INTRUDER,
      REGTEST,
      { currency: 'chf', period: '1w' },
    );
    expect(history.points.length).toBeGreaterThan(0);
    expect(history.points.every((point) => point.btc === '0')).toBe(true);
    // Asked for explicitly, it is new to the account and answered as not synced, like any other address.
    await expect(new ChainStore(api).requestAddresses(REGTEST, INTRUDER, [RECEIVE], 1_000)).resolves.toEqual(
      new Set([RECEIVE]),
    );
    // The holder's own view is unchanged.
    await expect(new ChainStore(api).requestAddresses(REGTEST, HOLDER, [RECEIVE], 1_000)).resolves.toEqual(new Set());
  });

  // The check "an address of the account's own descriptor" shadowed the caller's table alias, so once the account had a
  // single descriptor address no other account owns, every address counted as its own descriptor's: none was masked as
  // not synced, and the first prepare from an unclaimed, synced address went on to the coin selection (422) while one
  // from an owned address answered 409.
  /**
   * HOLDER owns RECEIVE; `unclaimed` is watched and synced, and nobody owns it. INTRUDER asks for both (the sync
   * service has not synced them since), then registers a descriptor that derives one address of its own. Answers
   * `unclaimed`.
   */
  async function intruderWithOwnDescriptorAddress(): Promise<string> {
    await holderSpendsOnce();
    // Another address, watched and synced for someone else, that nobody owns.
    const unclaimed = p2wpkh(8, REGTEST_PARAMS);
    await new ChainStore(api).requestAddresses(REGTEST, HOLDER, [unclaimed], 1_000);
    await syncPass();
    // The other account asks for both; the sync service has not synced them since.
    await expect(new ChainStore(api).requestAddresses(REGTEST, INTRUDER, [RECEIVE, unclaimed], 1_000)).resolves.toEqual(
      new Set([RECEIVE, unclaimed]),
    );
    // It registers a descriptor; the gap extension derives one address of its own.
    const [{ id }] = await owner.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
       VALUES ($1, $2, $3, ${fixtureAccountKeySql('$3')}) RETURNING "id"`,
      [REGTEST, INTRUDER, 'wpkh([00000000/84h/1h/0h]tpubintruder/<0;1>/*)'],
    );
    const derived = p2wpkh(11, REGTEST_PARAMS);
    await new BitcoinStore(syncDb, REGTEST).addDerived(
      id,
      [
        {
          address: derived,
          scripthash: 'cc'.repeat(32),
          walletAccountId: INTRUDER,
          descriptorId: id,
          chain: 0,
          index: 0,
        },
      ],
      [0, 0],
      [1, 0],
    );
    await expect(new ChainStore(api).descriptorAddresses(REGTEST, INTRUDER, PASSKEY_WALLET)).resolves.toEqual([
      derived,
    ]);
    return unclaimed;
  }

  it('masks addresses not synced since the request for an account that has a descriptor address of its own', async () => {
    const unclaimed = await intruderWithOwnDescriptorAddress();
    await expect(new ChainStore(api).requestAddresses(REGTEST, INTRUDER, [RECEIVE, unclaimed], 1_000)).resolves.toEqual(
      new Set([RECEIVE, unclaimed]),
    );
  });

  it('answers an owned and an unclaimed address alike for an account that has a descriptor address of its own', async () => {
    const unclaimed = await intruderWithOwnDescriptorAddress();
    const probe = (addresses: string[]) => () =>
      service.prepare(INTRUDER, REGTEST, prepareDto({ addresses, changeAddress: INTRUDER_ADDRESS, amount: 'max' }));
    expect(await refusal(probe([RECEIVE]))).toEqual(PENDING);
    expect(await refusal(probe([unclaimed]))).toEqual(PENDING);
    expect(await intruderPrepares()).toBe(0);
  });

  // A documented residual (README, `POST prepare`, "What remains"), pinned so that a change of it is seen: an account that
  // registered a descriptor deriving an address learns at once whether another account owns it.
  it('tells an account whose descriptor derives an address at once whether another account owns it', async () => {
    await holderSpendsOnce();
    const [{ id }] = await owner.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
       VALUES ($1, $2, $3, ${fixtureAccountKeySql('$3')}) RETURNING "id"`,
      [REGTEST, INTRUDER, 'wpkh([00000000/84h/1h/0h]tpubholder/<0;1>/*)'],
    );
    // The holder's public descriptor derives RECEIVE (owned, left out) and another address nobody owns.
    const unclaimed = p2wpkh(12, REGTEST_PARAMS);
    await new BitcoinStore(syncDb, REGTEST).addDerived(
      id,
      [
        {
          address: RECEIVE,
          scripthash: 'aa'.repeat(32),
          walletAccountId: INTRUDER,
          descriptorId: id,
          chain: 0,
          index: 0,
        },
        {
          address: unclaimed,
          scripthash: 'dd'.repeat(32),
          walletAccountId: INTRUDER,
          descriptorId: id,
          chain: 0,
          index: 1,
        },
      ],
      [0, 0],
      [2, 0],
    );
    await syncPass();
    // `account` in descriptor mode lists the unclaimed address and leaves the owned one out.
    await expect(new ChainStore(api).descriptorAddresses(REGTEST, INTRUDER, PASSKEY_WALLET)).resolves.toEqual([
      unclaimed,
    ]);
    // Asked for the first time: the owned address is masked, the unclaimed one of its own descriptor is not.
    await expect(new ChainStore(api).requestAddresses(REGTEST, INTRUDER, [RECEIVE, unclaimed], 1_000)).resolves.toEqual(
      new Set([RECEIVE]),
    );
    // Prepare: 409 for the owned address, the coin selection for the unclaimed one.
    const probe = (addresses: string[]) => () =>
      service.prepare(INTRUDER, REGTEST, prepareDto({ addresses, changeAddress: INTRUDER_ADDRESS, amount: 'max' }));
    expect(await refusal(probe([RECEIVE]))).toEqual(PENDING);
    expect(await refusal(probe([unclaimed]))).toEqual({
      status: 422,
      body: {
        statusCode: 422,
        code: 'InsufficientFunds',
        message: 'InsufficientFunds',
        userMessage: WALLET_ERROR_CATALOG.InsufficientFunds.userMessage,
        retryable: false,
      },
    });
  });

  // An account that named an address first (as the change address of a prepare that fails, as a spending address of a
  // prepare that fails, or through the account route) became its owner for good, and the key holder got 403 forever.
  it('lets no account claim an address without a signature of its key', async () => {
    const intruder = (addresses: string[], changeAddress: string, amount = '1000') =>
      service.prepare(INTRUDER, REGTEST, prepareDto({ addresses, changeAddress, amount }));
    expect(await refusal(() => intruder([INTRUDER_ADDRESS], RECEIVE))).toEqual(PENDING);
    expect(await refusal(() => intruder([RECEIVE], INTRUDER_ADDRESS))).toEqual(PENDING);
    await new ChainStore(api).requestAddresses(REGTEST, INTRUDER, [RECEIVE], 1_000);
    expect(await owners()).toEqual([]);
    // Not even a prepare that passes: without the key the intruder cannot submit it, and it expires.
    await fundReceive();
    await syncPass();
    await expect(intruder([RECEIVE], INTRUDER_ADDRESS, '50000')).resolves.toMatchObject({ amount: 50_000 });
    expect(await owners()).toEqual([]);
    await owner.query('DELETE FROM "bitcoin_prepared_payment"');

    await holderSpendsOnce(false);
    // Only the address of the signed input is claimed, not the change address.
    expect(await owners()).toEqual([{ address: RECEIVE, account: HOLDER }]);
    expect(await refusal(() => intruder([RECEIVE], INTRUDER_ADDRESS))).toEqual(PENDING);
    expect(await intruderPrepares()).toBe(0);
  });

  // Prepare answered 403 AddressNotOwned for an address another account owns and 409 AccountSyncPending for an
  // unclaimed one, so any account learned whether an address belongs to another wallet account.
  it('answers an address another account owns exactly like an unclaimed one', async () => {
    await holderSpendsOnce();
    const unclaimed = p2wpkh(8, REGTEST_PARAMS);
    const probe = (addresses: string[]) => () =>
      service.prepare(INTRUDER, REGTEST, prepareDto({ addresses, changeAddress: INTRUDER_ADDRESS, amount: 'max' }));
    for (let round = 0; round < 3; round++) {
      const owned = await refusal(probe([RECEIVE]));
      const free = await refusal(probe([unclaimed]));
      expect(owned).toEqual(PENDING);
      expect(free).toEqual(owned);
    }
    expect(await refusal(probe([RECEIVE, unclaimed]))).toEqual(PENDING);
    expect(await owners()).toEqual([{ address: RECEIVE, account: HOLDER }]);
  });
});
