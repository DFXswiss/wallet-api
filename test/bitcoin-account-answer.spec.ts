import { AuthenticatedRequest } from '../src/auth/session.guard';
import { AccountLimiter } from '../src/bitcoin/account-limiter';
import { BitcoinSendService } from '../src/bitcoin/bitcoin-send.service';
import { BitcoinController } from '../src/bitcoin/bitcoin.controller';
import { ChainService } from '../src/bitcoin/chain/chain.service';

const QUEUED = { prepareId: 'p-1', txid: 'ab'.repeat(32), status: 'queued' };

function setup(receive?: object, wallet: { importId: string | null } = { importId: null }) {
  const db = { query: jest.fn() };
  const chain = {
    account: jest.fn(
      async (
        _account: string,
        _blockchain: string,
        _dto: unknown,
        alongside: (db: unknown, selected: { importId: string | null }) => unknown,
      ) => ({
        blockchain: 'BitcoinRegtest',
        complete: true,
        alongside: await alongside(db, wallet),
        ...(receive ? { receive } : {}),
      }),
    ),
  };
  const send = {
    outgoing: jest.fn(async () => [QUEUED]),
    unresolved: jest.fn(async () => QUEUED),
    // Feature bitcoinSpeedUp: the history rows as they are (the switch is off here).
    historyWithSpeedUp: jest.fn((view: unknown) => view),
  };
  const controller = new BitcoinController(
    chain as unknown as ChainService,
    send as unknown as BitcoinSendService,
    { take: jest.fn() } as unknown as AccountLimiter,
  );
  return { controller, chain, send, db, request: { walletAccountId: 'acc' } as AuthenticatedRequest };
}

describe('POST account answer', () => {
  it('answers the outgoing transactions and the unresolved payment, read on the snapshot of the view', async () => {
    const { controller, send, db, request } = setup();
    await expect(controller.account(request, 'BitcoinRegtest', { addresses: ['a'] })).resolves.toEqual({
      blockchain: 'BitcoinRegtest',
      complete: true,
      outgoing: [QUEUED],
      unresolvedPayment: QUEUED,
    });
    expect(send.outgoing).toHaveBeenCalledWith('acc', 'BitcoinRegtest', null, db);
    expect(send.unresolved).toHaveBeenCalledWith('acc', 'BitcoinRegtest', db);
  });

  it("answers the outgoing transactions of the imported seed the view shows, and the account's unresolved payment", async () => {
    const importId = '11111111-1111-4111-8111-111111111111';
    const { controller, send, db, request } = setup(undefined, { importId });
    await expect(controller.account(request, 'BitcoinRegtest', { importId })).resolves.toMatchObject({
      outgoing: [QUEUED],
      unresolvedPayment: QUEUED,
    });
    // A queued payment of any wallet of the account refuses the next prepare, so the view names it whatever it shows.
    expect(send.outgoing).toHaveBeenCalledWith('acc', 'BitcoinRegtest', importId, db);
    expect(send.unresolved).toHaveBeenCalledWith('acc', 'BitcoinRegtest', db);
  });

  it('adds the receive index, address, and reuse of the receive scan, without its window detail', async () => {
    const { controller, request } = setup({
      receiveIndex: 3,
      receiveAddress: 'r3',
      receiveAddressReused: false,
      windowComplete: true,
    });
    await expect(controller.account(request, 'BitcoinRegtest', { receiveAddresses: ['r0'] })).resolves.toEqual({
      blockchain: 'BitcoinRegtest',
      complete: true,
      outgoing: [QUEUED],
      unresolvedPayment: QUEUED,
      receiveIndex: 3,
      receiveAddress: 'r3',
      receiveAddressReused: false,
    });
  });
});
