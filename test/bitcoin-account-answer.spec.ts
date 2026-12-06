import { AuthenticatedRequest } from '../src/auth/session.guard';
import { AccountLimiter } from '../src/bitcoin/account-limiter';
import { BitcoinSendService } from '../src/bitcoin/bitcoin-send.service';
import { BitcoinController } from '../src/bitcoin/bitcoin.controller';
import { ChainService } from '../src/bitcoin/chain/chain.service';

const QUEUED = { prepareId: 'p-1', txid: 'ab'.repeat(32), status: 'queued' };

function setup(receive?: object) {
  const db = { query: jest.fn() };
  const chain = {
    account: jest.fn(
      async (_account: string, _blockchain: string, _dto: unknown, alongside: (db: unknown) => unknown) => ({
        blockchain: 'BitcoinRegtest',
        complete: true,
        alongside: await alongside(db),
        ...(receive ? { receive } : {}),
      }),
    ),
  };
  const send = {
    outgoing: jest.fn(async () => [QUEUED]),
    unresolved: jest.fn(async () => QUEUED),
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
    expect(send.outgoing).toHaveBeenCalledWith('acc', 'BitcoinRegtest', db);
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
