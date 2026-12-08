import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { MAX_WALLET_ADDRESSES, RECEIVE_ADDRESS_GAP } from '../../src/bitcoin/bitcoin-limits';
import { ChainService } from '../../src/bitcoin/chain/chain.service';
import { ChainStore } from '../../src/bitcoin/chain/chain.store';
import { freshSchema } from '../sync/support/database';
import { testAccount } from '../sync/support/chain-fixtures';
import { allFamiliesOn } from '../wallet-families.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000d1';
const OTHER_ACCOUNT = '00000000-0000-4000-8000-0000000000d2';
const REGTEST = 'BitcoinRegtest';

/**
 * The receive scan of `POST account` with `receiveAddresses` on Postgres: the service, not the device, runs the
 * gap-limit scan, and it watches only the addresses the scan needs. The counts of `btc_address_request` and
 * `btc_watched_address` measure what the scan costs the sync service (every watched address is one subscription at
 * the Electrum index).
 */
describe('POST account with receiveAddresses: the receive scan (Postgres)', () => {
  let source: DataSource;
  let service: ChainService;
  const wallet = testAccount(Buffer.alloc(32, 9));
  /** The 50 receive addresses the device may use, in derivation order. */
  const receive = Array.from({ length: MAX_WALLET_ADDRESSES }, (_, index) => wallet.address(0, index));

  beforeAll(async () => {
    source = await freshSchema();
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [ACCOUNT, OTHER_ACCOUNT]);
  });

  afterAll(() => source.destroy());

  beforeEach(async () => {
    await source.query(
      'TRUNCATE "btc_utxo", "btc_address_transaction", "btc_transaction", "btc_watched_address", ' +
        '"btc_chain_tip", "btc_address_request", "btc_address_owner"',
    );
    await source.query(
      `INSERT INTO "btc_chain_tip" ("blockchain", "height", "hash", "node_height", "synced_at")
       VALUES ($1, 100, $2, 100, now())`,
      [REGTEST, 'ab'.repeat(32)],
    );
    service = new ChainService(
      { get: (key: string) => (key === 'ENVIRONMENT' ? 'loc' : undefined) } as unknown as ConfigService,
      new ChainStore(source),
      allFamiliesOn(),
    );
  });

  /** One pass of the sync service over every watched address: synced now. */
  const syncPass = () =>
    source.query(`UPDATE "btc_watched_address" SET "status" = 'synced', "synced_at" = now(), "scripthash" = 'x'`);

  /** A payment to the address (as the sync service stores it); the address must be watched. */
  async function paid(address: string, byte: string): Promise<void> {
    const txid = byte.repeat(64);
    await source.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "vsize", "status", "synced_at")
       VALUES ($1, $2, '00', 90, 100, 'confirmed', now()) ON CONFLICT DO NOTHING`,
      [REGTEST, txid],
    );
    await source.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
       VALUES ($1, $2, $3, 1000, 0, 90)`,
      [REGTEST, address, txid],
    );
  }

  /** How many addresses the account has requested and the sync service watches. */
  async function watched(): Promise<{ requested: number; watched: number }> {
    const [row] = await source.query(
      `SELECT (SELECT count(*)::int FROM "btc_address_request" WHERE "wallet_account_id" = $1) AS "requested",
         (SELECT count(*)::int FROM "btc_watched_address") AS "watched"`,
      [ACCOUNT],
    );
    return row;
  }

  const scan = (addresses = receive, account = ACCOUNT) =>
    service.account(account, REGTEST, { receiveAddresses: addresses });

  it('watches only the gap of a new wallet, not the 50 addresses it sent', async () => {
    const view = await scan();
    expect(view.addresses.map((entry) => entry.address)).toEqual(receive.slice(0, RECEIVE_ADDRESS_GAP));
    expect(view.receive).toEqual({
      receiveIndex: 0,
      receiveAddress: receive[0],
      receiveAddressReused: false,
      windowComplete: true,
    });
    expect(view.complete).toBe(false);
    expect(await watched()).toEqual({ requested: 5, watched: 5 });
    await syncPass();
    expect(await scan()).toMatchObject({ complete: true, receive: { receiveIndex: 0 } });
    expect(await watched()).toEqual({ requested: 5, watched: 5 });
  });

  it('watches the used addresses and the gap after them: 8 for a wallet with 3 used addresses', async () => {
    await scan();
    await syncPass();
    for (const [index, byte] of [
      [0, 'a'],
      [1, 'b'],
      [2, 'c'],
    ] as const) {
      await paid(receive[index], byte);
    }
    const view = await scan();
    expect(view.addresses).toHaveLength(8);
    expect(view.receive).toMatchObject({ receiveIndex: 3, receiveAddress: receive[3] });
    // The three addresses new to the window are answered as syncing until the next pass.
    expect(view.complete).toBe(false);
    expect(await watched()).toEqual({ requested: 8, watched: 8 });
    await syncPass();
    expect(await scan()).toMatchObject({ complete: true, receive: { receiveIndex: 3 } });
    expect(await watched()).toEqual({ requested: 8, watched: 8 });
  });

  it('widens the window from request to request as used addresses show up at its end', async () => {
    await scan();
    await syncPass();
    await paid(receive[4], 'd');
    // The last address of the first window is used: the next window reaches 5 past it.
    expect((await scan()).addresses).toHaveLength(10);
    await syncPass();
    await paid(receive[9], 'e');
    const view = await scan();
    expect(view.addresses).toHaveLength(15);
    await syncPass();
    expect(await scan()).toMatchObject({
      complete: true,
      receive: { receiveIndex: 10, receiveAddress: receive[10], receiveAddressReused: false },
    });
  });

  it('answers the last address as reused when every address sent is used', async () => {
    const three = receive.slice(0, 3);
    await scan(three);
    await syncPass();
    await paid(three[0], 'a');
    await paid(three[1], 'b');
    await paid(three[2], 'c');
    expect((await scan(three)).receive).toEqual({
      receiveIndex: 2,
      receiveAddress: three[2],
      receiveAddressReused: true,
      windowComplete: true,
    });
  });

  it('does not learn from another account that an address is used', async () => {
    await scan(receive, OTHER_ACCOUNT);
    await syncPass();
    for (const [index, byte] of [
      [0, 'a'],
      [3, 'b'],
    ] as const) {
      await paid(receive[index], byte);
    }
    expect((await scan(receive, OTHER_ACCOUNT)).receive).toMatchObject({ receiveIndex: 4 });
    // ACCOUNT never asked for them: they are syncing for it, and its window stays at the gap.
    const view = await scan();
    expect(view.addresses).toHaveLength(RECEIVE_ADDRESS_GAP);
    expect(view.receive).toMatchObject({ receiveIndex: 0 });
  });

  it('asks again when a used address appears at the end of the window between the two reads', async () => {
    await scan();
    await syncPass();
    await paid(receive[4], 'd');
    jest.spyOn(ChainStore.prototype, 'visibleUsed').mockResolvedValueOnce(new Set());
    const view = await scan();
    expect(view.addresses).toHaveLength(RECEIVE_ADDRESS_GAP);
    expect(view.receive).toMatchObject({ receiveIndex: 5, windowComplete: false });
    expect(view.complete).toBe(false);
  });

  it('refuses addresses and receiveAddresses together, and invalid receive addresses', async () => {
    for (const request of [
      { addresses: [receive[0]], receiveAddresses: [receive[0]] },
      { receiveAddresses: [] },
      { receiveAddresses: ['bcrt1qnotanaddress'] },
      { receiveAddresses: [...receive, wallet.address(0, 50)] },
    ]) {
      const refusal = await service.account(ACCOUNT, REGTEST, request).catch((error: HttpException) => error);
      expect(refusal).toBeInstanceOf(HttpException);
      expect((refusal as HttpException).getResponse()).toMatchObject({ code: 'AddressInvalid' });
    }
    expect(await watched()).toEqual({ requested: 0, watched: 0 });
  });

  it('answers the receive scan for the passkey wallet only, never for an imported seed', async () => {
    const importId = '11111111-1111-4111-8111-111111111111';
    for (const request of [
      { receiveAddresses: receive, importId },
      { receiveAddresses: receive, importId, scriptType: 'wpkh' },
    ]) {
      const refusal = await service.account(ACCOUNT, REGTEST, request).catch((error: HttpException) => error);
      expect(refusal).toBeInstanceOf(HttpException);
      expect((refusal as HttpException).getResponse()).toMatchObject({ code: 'WalletSelectorInvalid' });
    }
    expect(await watched()).toEqual({ requested: 0, watched: 0 });
  });
});
