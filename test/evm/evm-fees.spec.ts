import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { configureWalletApp } from '../../src/app-setup';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletNetwork, WalletNetworks } from '../../src/config/wallet-networks';
import { EvmAccountService } from '../../src/evm/evm-account.service';
import { EvmStoredFees, evmFees, feeCeiling, l1FeeCeiling } from '../../src/evm/evm-fees';
import { EvmNetworkGuard } from '../../src/evm/evm-network.guard';
import { EVM_NETWORKS, EVM_NETWORK_IDS, isEvmNetworkId } from '../../src/evm/evm-networks';
import { EvmReadStore } from '../../src/evm/evm-read.store';
import { EvmController } from '../../src/evm/evm.controller';
import { errorBody } from '../wallet-error.fixtures';
import { allFamiliesOn, launchFamilies } from '../wallet-families.fixtures';
import { networksWith } from '../wallet-networks.fixtures';

const GWEI = 1_000_000_000n;
const SYNCED_AT = new Date('2026-12-30T10:00:00.000Z');

const stored = (fees: Partial<EvmStoredFees> = {}): EvmStoredFees => ({
  baseFee: 10n * GWEI,
  slow: 1n * GWEI,
  normal: 2n * GWEI,
  fast: 4n * GWEI,
  transferL1Fee: 0n,
  syncedAt: SYNCED_AT,
  ...fees,
});

describe('the fees of a network', () => {
  it('are twice the base fee plus the priority fee of the choice with EIP-1559', () => {
    expect(evmFees(EVM_NETWORKS.Ethereum, stored())).toEqual({
      slow: {
        type: 'eip1559',
        maxFeePerGas: '21000000000',
        maxPriorityFeePerGas: '1000000000',
        transferCost: '441000000000000',
      },
      normal: {
        type: 'eip1559',
        maxFeePerGas: '22000000000',
        maxPriorityFeePerGas: '2000000000',
        transferCost: '462000000000000',
      },
      fast: {
        type: 'eip1559',
        maxFeePerGas: '24000000000',
        maxPriorityFeePerGas: '4000000000',
        transferCost: '504000000000000',
      },
      syncedAt: '2026-12-30T10:00:00.000Z',
    });
  });

  it('are the gas price of the choice on the legacy network', () => {
    const fees = evmFees(EVM_NETWORKS.BinanceSmartChain, stored({ baseFee: 0n }));
    expect(fees.normal).toEqual({ type: 'legacy', gasPrice: '2000000000', transferCost: '42000000000000' });
    expect(fees.fast).toEqual({ type: 'legacy', gasPrice: '4000000000', transferCost: '84000000000000' });
  });

  it('keep the lowest priority fee Polygon takes, and a higher one of the choice', () => {
    const fees = evmFees(EVM_NETWORKS.Polygon, stored({ fast: 40n * GWEI }));
    for (const choice of ['slow', 'normal'] as const) {
      expect(fees[choice]).toMatchObject({ maxFeePerGas: '45000000000', maxPriorityFeePerGas: '25000000000' });
    }
    expect(fees.fast).toMatchObject({ maxFeePerGas: '60000000000', maxPriorityFeePerGas: '40000000000' });
  });

  it('add the L1 data fee with 25 % on top, rounded up, once per transfer', () => {
    expect([0n, 1n, 4n, 100n, 101n].map(l1FeeCeiling)).toEqual([0n, 2n, 5n, 125n, 127n]);
    expect(feeCeiling(50_000n, 3n, 8n)).toBe(150_010n);
    for (const network of ['Optimism', 'Base'] as const) {
      const fees = evmFees(EVM_NETWORKS[network], stored({ transferL1Fee: 1_000n }));
      expect(fees.slow.transferCost).toBe('441000000001250');
      expect(fees.fast.transferCost).toBe('504000000001250');
    }
  });

  it('stay exact beyond the numbers of JavaScript', () => {
    const fees = evmFees(EVM_NETWORKS.Ethereum, stored({ baseFee: 10n ** 30n, slow: 1n }));
    expect(fees.slow).toMatchObject({ maxFeePerGas: `2${'0'.repeat(29)}1` });
  });
});

describe('GET /v1/wallet/evm/:network/fees', () => {
  const ROW = {
    base_fee: '10000000000',
    priority_slow: '1000000000',
    priority_normal: '2000000000',
    priority_fast: '4000000000',
    transfer_l1_fee: '0',
    synced_at: SYNCED_AT,
  };

  async function withApp(
    options: { families?: WalletFamilies; off?: Partial<Record<WalletNetwork, boolean>>; rows?: unknown[] },
    run: (app: {
      get: (path: string, session?: boolean) => Promise<{ status: number; body: unknown }>;
      query: jest.Mock;
      requireAccountId: jest.Mock;
    }) => Promise<void>,
    accountId = '00000000-0000-4000-8000-0000000000e1',
  ) {
    const families = options.families ?? allFamiliesOn();
    const query = jest.fn(async () => options.rows ?? [ROW]);
    const requireAccountId = jest.fn(async () => accountId);
    const moduleRef = await Test.createTestingModule({
      controllers: [EvmController],
      providers: [
        { provide: WalletFamilies, useValue: families },
        { provide: WalletNetworks, useValue: networksWith(options.off, { families }) },
        { provide: SessionAccountService, useValue: { requireAccountId } },
        { provide: DataSource, useValue: { query } },
        { provide: EvmAccountService, useValue: {} },
        EvmReadStore,
        EvmNetworkGuard,
        SessionGuard,
      ],
    }).compile();
    const app: INestApplication = moduleRef.createNestApplication({ bodyParser: false, logger: false });
    configureWalletApp(app, 'loc', undefined);
    await app.listen(0, '127.0.0.1');
    const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    try {
      await run({
        query,
        requireAccountId,
        get: async (path, session = true) => {
          const headers: Record<string, string> = session ? { authorization: 'Bearer token' } : {};
          const response = await fetch(`${baseUrl}/v1/wallet/evm/${path}`, { headers });
          return { status: response.status, body: await response.json() };
        },
      });
    } finally {
      await app.close();
    }
  }

  // The seed protection of the account is never read: the one statement is that of the fees.
  it.each(['prf', 'password'])('answers a %s account from the stored fees of the network, on every network', (kind) =>
    withApp(
      {},
      async ({ get, query, requireAccountId }) => {
        for (const network of EVM_NETWORK_IDS) {
          query.mockClear();
          const answer = await get(`${network}/fees`);
          expect(answer).toEqual({ status: 200, body: evmFees(EVM_NETWORKS[network], stored()) });
          expect(query.mock.calls).toEqual([[expect.stringContaining('FROM "evm_fee"'), [network]]]);
        }
        expect(requireAccountId).toHaveBeenCalledTimes(EVM_NETWORK_IDS.length);
      },
      kind === 'prf' ? '00000000-0000-4000-8000-0000000000e1' : '00000000-0000-4000-8000-0000000000e2',
    ),
  );

  it('answers 503 FeeEstimatesUnavailable before the sync service stored any', () =>
    withApp({ rows: [] }, async ({ get }) => {
      expect(await get('Base/fees')).toEqual({ status: 503, body: errorBody(503, 'FeeEstimatesUnavailable') });
    }));

  it('answers 403 WalletFamilyDisabled while evm is off, before the network, the session and the database', () =>
    withApp({ families: launchFamilies(), off: { Base: false } }, async ({ get, query, requireAccountId }) => {
      for (const path of ['Ethereum/fees', 'Base/fees', 'Litecoin/fees']) {
        for (const session of [true, false]) {
          expect(await get(path, session)).toEqual({ status: 403, body: errorBody(403, 'WalletFamilyDisabled') });
        }
      }
      expect(requireAccountId).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
    }));

  it('answers 403 WalletNetworkDisabled only for the network that is off, before the session and the database', () =>
    withApp({ off: { Base: false } }, async ({ get, query, requireAccountId }) => {
      for (const session of [true, false]) {
        expect(await get('Base/fees', session)).toEqual({ status: 403, body: errorBody(403, 'WalletNetworkDisabled') });
      }
      expect(requireAccountId).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
      expect((await get('Optimism/fees')).status).toBe(200);
    }));

  it('answers 404 EvmNetworkUnknown for every other id, before the session and the database', () =>
    withApp({}, async ({ get, query, requireAccountId }) => {
      for (const id of ['Bitcoin', 'Spark', 'ethereum', '1', '__proto__', 'Litecoin']) {
        expect(isEvmNetworkId(id)).toBe(false);
        expect(await get(`${id}/fees`)).toEqual({ status: 404, body: errorBody(404, 'EvmNetworkUnknown') });
      }
      expect(requireAccountId).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
    }));

  it('needs a session', () =>
    withApp({}, async ({ get, query }) => {
      expect(await get('Ethereum/fees', false)).toEqual({ status: 401, body: errorBody(401, 'SessionRequired') });
      expect(query).not.toHaveBeenCalled();
    }));
});
