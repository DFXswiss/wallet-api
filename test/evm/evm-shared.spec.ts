import { WALLET_ENVIRONMENTS } from '../../src/config/environment';
import { chainNetworks } from '../../src/config/wallet-networks';
import {
  AbiReader,
  TRANSFER_TOPIC,
  addressTopic,
  decodeAggregate3,
  decodeAggregate3Calls,
  decodeTransfer,
  decodeUint,
  encodeAggregate3,
  encodeAggregate3Results,
  encodeCall,
  encodeWord,
  selectorOf,
} from '../../src/evm/evm-abi';
import {
  Hex,
  bytesOf,
  hexOf,
  parseAddress,
  parseData,
  parseHash,
  parseQuantity,
  parseSmallQuantity,
  toQuantity,
} from '../../src/evm/evm-hex';
import { EVM_NETWORKS, EVM_NETWORK_IDS, evmChainId, isEvmSimulated } from '../../src/evm/evm-networks';

const ALICE: Hex = `0x${'a1'.repeat(20)}`;
const BOB: Hex = `0x${'b0'.repeat(20)}`;
const TOKEN: Hex = `0x${'cc'.repeat(20)}`;

describe('the EVM networks', () => {
  it('are the networks of the address chain ethereum, in its order', () => {
    expect([...EVM_NETWORK_IDS]).toEqual(chainNetworks('ethereum'));
    for (const id of EVM_NETWORK_IDS) {
      expect(EVM_NETWORKS[id].id).toBe(id);
    }
  });

  it('have the real chain id only on prd, and a chain id of their own everywhere else', () => {
    const real = { Ethereum: 1n, BinanceSmartChain: 56n, Polygon: 137n, Arbitrum: 42161n, Optimism: 10n, Base: 8453n };
    for (const environment of WALLET_ENVIRONMENTS) {
      expect(isEvmSimulated(environment)).toBe(environment !== 'prd');
      for (const id of EVM_NETWORK_IDS) {
        const expected = environment === 'prd' ? real[id] : 900_000_000n + real[id];
        expect(evmChainId(EVM_NETWORKS[id], environment)).toBe(expected);
      }
    }
  });

  it('use legacy transactions only on BNB Smart Chain, and charge an L1 data fee only on Optimism and Base', () => {
    const having = (test: (id: (typeof EVM_NETWORK_IDS)[number]) => boolean) => EVM_NETWORK_IDS.filter(test);
    expect(having((id) => EVM_NETWORKS[id].transactionType === 'legacy')).toEqual(['BinanceSmartChain']);
    expect(having((id) => EVM_NETWORKS[id].l1DataFee)).toEqual(['Optimism', 'Base']);
    expect(having((id) => EVM_NETWORKS[id].minPriorityFee > 0n)).toEqual(['Polygon']);
    expect(EVM_NETWORKS.Polygon.minPriorityFee).toBe(25_000_000_000n);
  });
});

describe('hex values', () => {
  it('keeps addresses, hashes and data in lower case and refuses every other length or text', () => {
    expect(parseAddress(ALICE.toUpperCase().replace('0X', '0x'))).toBe(ALICE);
    expect(parseHash(`0x${'AB'.repeat(32)}`)).toBe(`0x${'ab'.repeat(32)}`);
    expect(parseData('0x')).toBe('0x');
    expect(parseData('0xABCD')).toBe('0xabcd');
    for (const value of [undefined, null, 1, '', '0x', ALICE.slice(0, -2), `${ALICE}00`, `0x${'zz'.repeat(20)}`]) {
      expect(() => parseAddress(value)).toThrow('not an address');
    }
    expect(() => parseHash(ALICE)).toThrow('not a hash');
    for (const value of [undefined, 'abcd', '0xabc', '0xzz']) {
      expect(() => parseData(value)).toThrow('not hex data');
    }
  });

  it('reads and writes quantities', () => {
    expect(parseQuantity('0x0')).toBe(0n);
    expect(parseQuantity('0x000000000000000000000000000000000000000000000000000000000000000A')).toBe(10n);
    expect(toQuantity(255n)).toBe('0xff');
    expect(toQuantity(16)).toBe('0x10');
    expect(parseSmallQuantity('0x1fffffffffffff')).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => parseSmallQuantity('0x20000000000000')).toThrow('too large');
    for (const value of [undefined, null, 5, '0x', '10', `0x${'1'.repeat(65)}`]) {
      expect(() => parseQuantity(value)).toThrow('not a hex quantity');
    }
    expect(hexOf(bytesOf('0x00ff'))).toBe('0x00ff');
  });
});

describe('the contract ABI', () => {
  // The published selectors of the deployed contracts.
  it.each([
    ['balanceOf(address)', '0x70a08231'],
    ['transfer(address,uint256)', '0xa9059cbb'],
    ['decimals()', '0x313ce567'],
    ['price()', '0xa035b1fe'],
    ['getEthBalance(address)', '0x4d2301cc'],
    ['aggregate3((address,bool,bytes)[])', '0x82ad56cb'],
    ['getL1FeeUpperBound(uint256)', '0xf1c7a58b'],
  ])('computes the selector of %s', (signature, selector) => {
    expect(selectorOf(signature)).toBe(selector);
  });

  it('knows the topic of Transfer', () => {
    expect(TRANSFER_TOPIC).toBe('0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef');
  });

  it('encodes a call of static arguments', () => {
    expect(encodeCall('decimals()')).toBe('0x313ce567');
    expect(encodeCall('transfer(address,uint256)', [ALICE, 258n])).toBe(
      `0xa9059cbb${'0'.repeat(24)}${'a1'.repeat(20)}${'0'.repeat(61)}102`,
    );
    expect(() => encodeWord(-1n)).toThrow('does not fit');
    expect(() => encodeWord(1n << 256n)).toThrow('does not fit');
  });

  it('encodes a Multicall3 request as the contract expects it', () => {
    const word = (value: number) => value.toString(16).padStart(64, '0');
    const data = encodeAggregate3([{ target: TOKEN, data: '0x313ce567' }]);
    expect(data).toBe(
      `0x82ad56cb${word(32)}${word(1)}${word(32)}${'0'.repeat(24)}${'cc'.repeat(20)}${word(1)}${word(96)}${word(4)}313ce567${'0'.repeat(56)}`,
    );
  });

  it('reads Multicall3 requests and answers back, with empty and unaligned data', () => {
    const calls = [
      { target: TOKEN, data: encodeCall('balanceOf(address)', [ALICE]) },
      { target: ALICE, data: '0x' as Hex },
      { target: BOB, data: '0x0102030405' as Hex },
    ];
    expect(decodeAggregate3Calls(encodeAggregate3(calls))).toEqual(calls);
    const results = [
      { success: true, data: encodeWord(7n) },
      { success: false, data: '0x' as Hex },
      { success: true, data: '0x01' as Hex },
    ];
    expect(decodeAggregate3(encodeAggregate3Results(results))).toEqual(results);
    expect(decodeAggregate3(encodeAggregate3Results([]))).toEqual([]);
  });

  it('refuses truncated and impossible data', () => {
    const data = encodeAggregate3Results([{ success: true, data: encodeWord(7n) }]);
    expect(() => decodeAggregate3(data.slice(0, -2) as Hex)).toThrow('malformed');
    expect(() => decodeAggregate3('0x')).toThrow('malformed');
    expect(() => new AbiReader(encodeWord(1n << 200n)).small(0)).toThrow('malformed');
  });

  describe('reads a Multicall3 answer only in the encoding of the contract', () => {
    const bytes = (...words: (number | bigint)[]): Hex =>
      `0x${words.map((value) => encodeWord(value).slice(2)).join('')}`;

    it('takes two answers of one word each', () => {
      // The offsets of the two answers count from the first of them; each has `success`, 64, its length and its word.
      expect(decodeAggregate3(bytes(32, 2, 64, 192, 1, 64, 32, 7, 0, 64, 32, 8))).toEqual([
        { success: true, data: encodeWord(7n) },
        { success: false, data: encodeWord(8n) },
      ]);
    });

    it.each<[string, Hex]>([
      ['one answer for two calls', bytes(32, 2, 64, 64, 1, 64, 32, 7)],
      ['one answer for two calls beside one nobody names', bytes(32, 2, 64, 64, 1, 64, 32, 7, 1, 64, 32, 8)],
      ['answers in another order', bytes(32, 2, 192, 64, 1, 64, 32, 7, 1, 64, 32, 8)],
      ['a success of 2', bytes(32, 1, 32, 2, 64, 32, 7)],
      ['a success in the highest bit', bytes(32, 1, 32, 1n << 255n, 64, 32, 7)],
      ['content at another place', bytes(32, 1, 32, 1, 96, 0, 32, 7)],
      ['a gap before the array', bytes(64, 0, 1, 32, 1, 64, 32, 7)],
      ['something after the end', bytes(32, 1, 32, 1, 64, 32, 7, 0)],
      ['content that is not padded with zeros', bytes(32, 1, 32, 1, 64, 1, 7)],
    ])('refuses %s', (_case, data) => {
      expect(() => decodeAggregate3(data)).toThrow('malformed');
    });
  });

  it('reads one unsigned integer, or none', () => {
    expect(decodeUint(encodeWord(5n))).toBe(5n);
    expect(decodeUint('0x')).toBeNull();
    expect(decodeUint('0x01')).toBeNull();
  });

  it('reads an ERC-20 transfer and no other event', () => {
    const topics = [TRANSFER_TOPIC, addressTopic(ALICE), addressTopic(BOB)];
    expect(decodeTransfer(TOKEN, topics, encodeWord(9n))).toEqual({ contract: TOKEN, from: ALICE, to: BOB, value: 9n });
    // The transfer of an NFT: the id is a fourth topic.
    expect(decodeTransfer(TOKEN, [...topics, encodeWord(1n)], '0x')).toBeNull();
    expect(decodeTransfer(TOKEN, [encodeWord(1n), ...topics.slice(1)], encodeWord(9n))).toBeNull();
    expect(decodeTransfer(TOKEN, topics, '0x')).toBeNull();
  });
});
