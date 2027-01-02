import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PROFILES } from '../../simulators/evm/profiles';
import type { EvmSimulator } from '../../simulators/evm/server';
import { encodeCall } from '../../src/evm/evm-abi';
import type { Hex } from '../../src/evm/evm-hex';
import { EVM_NETWORK_IDS, EvmNetworkId } from '../../src/evm/evm-networks';
import type { EvmProvider } from '../../src/sync/evm/evm-provider';
import { TestKey, recipientOf, startSimulator, tokenTransfer } from './support/evm.fixtures';

const MIGRATIONS = resolve(__dirname, '../../src/migrations');
const WRITES_ASSETS = /(INSERT INTO|UPDATE) "wallet_asset"\s/;
const ADDRESS = /'(0x[0-9a-fA-F]{40})'/g;

/** The migrations that write assets, as text: also one the simulator does not know of. */
const writers = readdirSync(MIGRATIONS)
  .filter((file) => file.endsWith('.ts'))
  .map((file) => readFileSync(join(MIGRATIONS, file), 'utf8'))
  .filter((text) => WRITES_ASSETS.test(text));

const contractsIn = (text: string) => [...text.matchAll(ADDRESS)].map(([, address]) => address.toLowerCase());

const NETWORK = new RegExp(`'(${EVM_NETWORK_IDS.join('|')})'`);

/** The contracts on the lines of the network, the first one a line names: `Arbitrum` is also the name of a token. */
const listed = (id: EvmNetworkId) =>
  writers.flatMap((text) => text.split('\n').filter((line) => NETWORK.exec(line)?.[1] === id)).flatMap(contractsIn);

// The sync asks every token of the registry for its balance. One the simulator does not know answers nothing, which counts
// as an incomplete read: no address would ever be complete.
describe('the registry tokens of the EVM simulator', () => {
  let simulator: EvmSimulator;
  let origin: string;
  let provider: (network: EvmNetworkId) => EvmProvider;

  beforeEach(async () => {
    ({ simulator, origin, provider } = await startSimulator());
  });

  afterEach(() => simulator.close());

  const call = async (id: EvmNetworkId, to: Hex, data: Hex) => {
    const body = JSON.stringify({ id: 1, method: 'eth_call', params: [{ to, data }, 'latest'] });
    return (await (await fetch(`${origin}/${id}`, { method: 'POST', body })).json()).result;
  };

  it.each(EVM_NETWORK_IDS)('are those the migrations write for %s', (id) => {
    const expected = listed(id);
    expect(expected.length).toBeGreaterThan(0);
    expect(simulator.chain(id).tokenContracts().sort()).toEqual(expected.sort());
  });

  it('are all contracts a migration of the registry names, however it writes them', () => {
    const known = new Set(EVM_NETWORK_IDS.flatMap((id) => simulator.chain(id).tokenContracts()));
    expect(new Set(writers.flatMap(contractsIn))).toEqual(known);
  });

  it.each(EVM_NETWORK_IDS)('answer a balance on %s, zero without a transfer, and their decimals', async (id) => {
    const { address } = new TestKey(1);
    const chain = simulator.chain(id);
    const contracts = chain.tokenContracts();
    const nowhere = recipientOf('00abcd');
    const { hash } = chain.block(chain.height());
    const { tokens } = (await provider(id).balances([address], [...contracts, nowhere], hash)).get(address);
    const [first] = PROFILES[id].tokens;
    expect(tokens).toEqual(
      new Map<Hex, bigint | null>([
        ...contracts.map((contract) => [contract, 0n] as const),
        [first.contract, 250n * 10n ** BigInt(first.decimals)],
        // No contract is there: no answer, not a zero.
        [nowhere, null],
      ]),
    );
    expect(await call(id, nowhere, encodeCall('balanceOf(address)', [address]))).toBe('0x');
    for (const { contract, decimals } of PROFILES[id].tokens) {
      expect(BigInt(await call(id, contract, encodeCall('decimals()')))).toBe(BigInt(decimals));
    }
  });

  it('are on their own network alone, with their own decimals', async () => {
    const eurs = '0xe111178a87a3bff0c8d18decba5798827539ae99';
    expect(BigInt(await call('Polygon', eurs, encodeCall('decimals()')))).toBe(2n);
    expect(await call('Base', eurs, encodeCall('decimals()'))).toBe('0x');
  });

  it('move by a payment with its Transfer event, also those no start balance holds', async () => {
    const [key, other] = [new TestKey(1), new TestKey(2)];
    const wbtc = '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599';
    const chain = simulator.chain('Ethereum');
    const rpc = provider('Ethereum');
    chain.deposit(key.address, wbtc, 9n);
    chain.mine();
    await rpc.broadcast(key.sign('Ethereum', { to: wbtc, data: tokenTransfer(other.address, 4n) }));
    chain.mine();
    const { hash } = chain.block(chain.height());
    const balances = await rpc.balances([key.address, other.address], [wbtc], hash);
    expect([key, other].map(({ address }) => balances.get(address).tokens.get(wbtc))).toEqual([5n, 4n]);
    const toHeight = chain.height();
    const query = { contracts: [wbtc as Hex], addresses: [key.address], fromHeight: toHeight - 1, toHeight };
    const events = await rpc.recentTokenTransfers(query);
    expect(events.map(({ value }) => value).sort()).toEqual([4n, 9n]);
  });
});
