import { holdingsByAsset, portfolioAsset, sumValues } from '../../src/portfolio/portfolio-holdings';
import type { HoldingAsset, PortfolioHoldingRow } from '../../src/portfolio/portfolio.store';
import { holdingRow } from '../portfolio-rows.fixtures';

// The portfolio by asset (README.md, "GET portfolio"): one holding per asset, summed over its networks.

/** A form of USDC on a network with its own decimals: 18 on the first network, 6 on the second. */
function usdc(network: string, decimals: number, row: Partial<PortfolioHoldingRow>): PortfolioHoldingRow {
  const asset: HoldingAsset = {
    id: 'USDC',
    symbol: 'USDC',
    name: 'USD Coin',
    decimals: 18,
    sortOrder: 60,
    networkSortOrder: decimals === 18 ? 1 : 2,
  };
  return holdingRow(`${network}:USDC`, { decimals, asset, ...row });
}

describe('holdingsByAsset', () => {
  it('sums an asset over its networks into one holding, with the summed rows as its parts', () => {
    const chain = holdingRow('Bitcoin:BTC', { balance: '150000', value: 75.1 });
    const spark = holdingRow('Spark:BTC', { source: 'spark', balance: '21000', value: 10.2 });
    expect(holdingsByAsset([chain, spark])).toEqual([
      {
        asset: 'BTC',
        symbol: 'BTC',
        name: 'Bitcoin',
        decimals: 8,
        balance: '171000',
        value: 85.3,
        state: 'synced',
        testValue: false,
        parts: [
          {
            assetId: 'Bitcoin:BTC',
            source: 'chain',
            balance: '150000',
            value: 75.1,
            state: 'synced',
            testValue: false,
          },
          { assetId: 'Spark:BTC', source: 'spark', balance: '21000', value: 10.2, state: 'synced', testValue: false },
        ],
      },
    ]);
  });

  it('answers no sum while one side syncs, and keeps the known side in the parts', () => {
    const [holding] = holdingsByAsset([
      holdingRow('Bitcoin:BTC', { balance: '150000', value: 75 }),
      holdingRow('Spark:BTC', { source: 'spark', state: 'syncing', balance: null, value: null }),
    ]);
    expect(holding).toMatchObject({ state: 'syncing', balance: null, value: null });
    expect(holding.parts.map((part) => [part.assetId, part.state, part.balance, part.value])).toEqual([
      ['Bitcoin:BTC', 'synced', '150000', 75],
      ['Spark:BTC', 'syncing', null, null],
    ]);
  });

  it('answers neither balance nor value while a part syncs, also when that part carries a stored one', () => {
    const [holding] = holdingsByAsset([
      holdingRow('Bitcoin:BTC', { balance: '150000', value: 75 }),
      holdingRow('Spark:BTC', { source: 'spark', state: 'syncing', balance: '21000', value: 10.5 }),
    ]);
    expect(holding).toMatchObject({ state: 'syncing', balance: null, value: null });
    // Only a value stored: the database refuses a balance of a holding that syncs, not a value.
    const [valueOnly] = holdingsByAsset([
      holdingRow('Spark:BTC', { source: 'spark', state: 'syncing', balance: null, value: 10.5 }),
    ]);
    expect(valueOnly).toMatchObject({ state: 'syncing', balance: null, value: null });
  });

  it('keeps one holding with both parts while one side is zero', () => {
    const [holding, ...others] = holdingsByAsset([
      holdingRow('Bitcoin:BTC', { balance: '0', value: 0 }),
      holdingRow('Spark:BTC', { source: 'spark', balance: '21000', value: 10.5 }),
    ]);
    expect(others).toEqual([]);
    expect(holding).toMatchObject({ state: 'synced', balance: '21000', value: 10.5 });
    expect(holding.parts).toHaveLength(2);
  });

  it.each([
    [['synced', 'synced'], 'synced'],
    [['synced', 'stale'], 'stale'],
    [['stale', 'syncing'], 'syncing'],
  ] as const)('takes the state of %j as %s', (states, expected) => {
    const rows = states.map((state, index) =>
      holdingRow(index === 0 ? 'Bitcoin:BTC' : 'Spark:BTC', {
        state,
        ...(state === 'syncing' ? { balance: null, value: null } : {}),
      }),
    );
    expect(holdingsByAsset(rows)[0].state).toBe(expected);
  });

  it('answers the balance without a value while a part has no price', () => {
    const [holding] = holdingsByAsset([
      holdingRow('Bitcoin:BTC', { balance: '1', value: 5 }),
      holdingRow('Spark:BTC', { balance: '2', value: null }),
    ]);
    expect(holding).toMatchObject({ state: 'synced', balance: '3', value: null });
  });

  it('scales networks with fewer decimals up, without losing a digit', () => {
    const [holding] = holdingsByAsset([
      usdc('Ethereum', 6, { balance: '9007199254740993', value: 1.1 }),
      usdc('Binance', 18, { balance: '1', value: 2.2 }),
    ]);
    expect(holding).toMatchObject({
      asset: 'USDC',
      decimals: 18,
      // Far above what a double can hold: 9'007'199'254.740993 and one smallest unit of the other network.
      balance: '9007199254740993000000000001',
      value: 3.3,
    });
    // In the order of the networks; each balance stays in the unit of its own network.
    expect(holding.parts.map((part) => [part.assetId, part.balance])).toEqual([
      ['Binance:USDC', '1'],
      ['Ethereum:USDC', '9007199254740993'],
    ]);
  });

  it('answers the unit of the asset also while only a network with fewer decimals is held', () => {
    expect(holdingsByAsset([usdc('Ethereum', 6, { balance: '5' })])[0]).toMatchObject({
      decimals: 18,
      balance: '5000000000000',
    });
  });

  it('never scales down: a row with more decimals than the registry states sets the unit', () => {
    const [holding] = holdingsByAsset([
      usdc('Ethereum', 20, { balance: '123' }),
      usdc('Binance', 18, { balance: '1' }),
    ]);
    expect(holding).toMatchObject({ decimals: 20, balance: '223' });
  });

  it('answers the assets in the order of the registry, then each fiat balance as a holding of one part', () => {
    const rows = [
      holdingRow('BitcoinMutinynet:BTC', { balance: '7' }),
      usdc('Ethereum', 6, {}),
      holdingRow('fiat:CHF', { balance: '100', value: 1 }),
      holdingRow('fiat:EUR', { balance: '250', value: 2.4 }),
      holdingRow('Spark:BTC', { balance: '2' }),
    ];
    const holdings = holdingsByAsset(rows);
    expect(holdings.map((holding) => [holding.asset, holding.symbol, holding.name, holding.testValue])).toEqual([
      ['BTC', 'BTC', 'Bitcoin', false],
      ['test:BTC', 'BTC', 'Test Bitcoin', true],
      ['USDC', 'USDC', 'USD Coin', false],
      ['fiat:CHF', 'CHF', 'Swiss Franc', false],
      ['fiat:EUR', 'EUR', 'Euro', false],
    ]);
    expect(holdings[4]).toMatchObject({ decimals: 2, balance: '250', value: 2.4, parts: [{ assetId: 'fiat:EUR' }] });
    // Every row is a part of exactly one holding.
    const parts = holdings.flatMap((holding) => holding.parts);
    expect(parts).toHaveLength(rows.length);
    expect(parts).toEqual(expect.arrayContaining(rows.map(portfolioAsset)));
  });

  it('answers one order for the same rows, also where the registry gives two assets or two networks one place', () => {
    const same = (assetId: string, id: string, source = 'chain') =>
      holdingRow(assetId, {
        source,
        asset: { id, symbol: id, name: id, decimals: 8, sortOrder: 60, networkSortOrder: 1 },
      });
    const rows = [
      same('Base:AAA', 'AAA'),
      same('Ethereum:AAA', 'AAA', 'chain'),
      same('Ethereum:AAA', 'AAA', 'other'),
      // Its only entry comes before every entry of AAA; the key of the asset decides, not the entry.
      same('Arbitrum:BBB', 'BBB'),
      holdingRow('fiat:CHF'),
      holdingRow('fiat:EUR'),
    ];
    const orderOf = (input: PortfolioHoldingRow[]) =>
      holdingsByAsset(input).map(({ asset, parts }) => [
        asset,
        ...parts.map(({ assetId, source }) => `${assetId} ${source}`),
      ]);
    const expected = [
      ['AAA', 'Base:AAA chain', 'Ethereum:AAA chain', 'Ethereum:AAA other'],
      ['BBB', 'Arbitrum:BBB chain'],
      ['fiat:CHF', 'fiat:CHF fiat'],
      ['fiat:EUR', 'fiat:EUR fiat'],
    ];
    for (let turn = 0; turn < rows.length; turn += 1) {
      const turned = [...rows.slice(turn), ...rows.slice(0, turn)];
      expect(orderOf(turned)).toEqual(expected);
      expect(orderOf([...turned].reverse())).toEqual(expected);
    }
  });

  it('never adds a coin without a stated asset to another one of the same symbol', () => {
    const holdings = holdingsByAsset([
      holdingRow('Unlisted:BTC', { balance: '1' }),
      holdingRow('Bitcoin:BTC', { balance: '2' }),
    ]);
    expect(holdings.map((holding) => [holding.asset, holding.symbol, holding.name, holding.balance])).toEqual([
      ['BTC', 'BTC', 'Bitcoin', '2'],
      ['Unlisted:BTC', 'BTC', 'BTC', '1'],
    ]);
  });

  it('never adds test coins to real money of the same id without a stated asset', () => {
    const holdings = holdingsByAsset([
      holdingRow('Unlisted:BTC', { source: 'chain', balance: '1', value: 1 }),
      holdingRow('Unlisted:BTC', { source: 'spark', balance: '2', value: 2, testValue: true }),
      holdingRow('Unlisted:BTC', { source: 'other', balance: '4', value: 4 }),
    ]);
    expect(holdings.map((holding) => [holding.asset, holding.symbol, holding.testValue, holding.balance])).toEqual([
      ['Unlisted:BTC', 'BTC', false, '5'],
      ['test:Unlisted:BTC', 'BTC', true, '2'],
    ]);
  });

  it('answers nothing for an account that holds nothing', () => {
    expect(holdingsByAsset([])).toEqual([]);
  });
});

describe('sumValues', () => {
  it('sums to 2 decimals, and is null once a value is not known', () => {
    expect(sumValues([0.1, 0.2])).toBe(0.3);
    expect(sumValues([1, null, 2])).toBeNull();
    expect(sumValues([])).toBe(0);
  });
});
