import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { MAINNET_PARAMS } from '../../src/bitcoin/bitcoin-network';
import { WALLET_ERROR_CATALOG, WALLET_ERROR_REASONS } from '../../src/common/wallet-error-catalog';
import { LnurlHostList } from '../../src/config/lnurl-hosts';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletLookups } from '../../src/config/wallet-lookups';
import { WalletNetwork } from '../../src/config/wallet-networks';
import { DestinationService } from '../../src/destination/destination.service';
import { parseErc681, parseErc681Number } from '../../src/destination/erc681';
import { checksumAddress, readEvmAddress } from '../../src/evm/evm-address';
import type { Hex } from '../../src/evm/evm-hex';
import { EVM_NETWORK_IDS } from '../../src/evm/evm-networks';
import { EvmReadStore } from '../../src/evm/evm-read.store';
import { p2wpkh } from '../bitcoin-fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { allFamiliesOn, launchFamilies } from '../wallet-families.fixtures';
import { networksWith } from '../wallet-networks.fixtures';

// The examples of EIP-55.
const ADDRESS = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const OTHER = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
const WRONG_CHECKSUM = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1Beaed';
const ZERO = `0x${'0'.repeat(40)}`;
// Three contracts of the registry (migration 1799520000000-EvmAssets), the last without `receive`, and one in none.
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const ZCHF_BASE = '0x20D1c515e38aE9c345836853E2af98455F919637';
const UNLISTED = '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB';
const REGISTRY: Record<string, string> = {
  [`Ethereum ${USDC}`]: 'Ethereum:USDC',
  [`Base ${USDC_BASE}`]: 'Base:USDC',
  [`Base ${ZCHF_BASE}`]: 'Base:ZCHF',
};

type Options = { families?: WalletFamilies; off?: Partial<Record<WalletNetwork, boolean>>; environment?: string };

function start({ families = allFamiliesOn(), off = {}, environment = 'loc' }: Options = {}) {
  const query = jest.fn(async (_sql: string, [network, contract]: [string, string]) => {
    const id = REGISTRY[`${network} ${contract}`];
    return id === undefined ? [] : [{ id }];
  });
  const service = new DestinationService(
    families,
    { get: (key: string) => (key === 'ENVIRONMENT' ? environment : undefined) } as unknown as ConfigService,
    new WalletLookups({ lnurl: false, ens: false }),
    LnurlHostList.forEnvironment('loc', undefined),
    networksWith(off, { families, environment }),
    featuresWith({ openCryptoPay: false }),
    new EvmReadStore({ query } as unknown as DataSource),
  );
  return { service, query, check: (input: string) => service.check(input) };
}

async function refusalOf(work: () => Promise<unknown>): Promise<unknown> {
  try {
    return await work();
  } catch (error) {
    return (error as HttpException).getResponse();
  }
}

const refusal = (input: string, options: Options = {}): Promise<unknown> =>
  refusalOf(async () => start(options).check(input));

const refused = (code: string, reason?: keyof typeof WALLET_ERROR_REASONS) => ({
  statusCode: 400,
  code,
  message: code,
  userMessage: (reason ? WALLET_ERROR_REASONS[reason] : WALLET_ERROR_CATALOG[code]).userMessage,
  retryable: false,
  ...(reason ? { reason } : {}),
});
const UNRECOGNIZED = refused('DestinationUnrecognized');
const OTHER_NETWORK = refused('DestinationOtherNetwork');
const NOT_A_PAYMENT = refused('DestinationUnsupported', 'notAPayment');
const NAME = refused('DestinationUnsupported', 'nameNotSupported');
const NOT_LISTED = refused('DestinationUnsupported', 'assetNotListed');
const INVALID = refused('DestinationInvalid', 'evmAddressInvalid');

describe('an EVM address', () => {
  const answer = { kind: 'evmAddress', family: 'evm', normalized: ADDRESS, networks: [...EVM_NETWORK_IDS] };

  it('answers with its checksum and every effective network, without a database read', async () => {
    const { check, query } = start();
    const digits = ADDRESS.slice(2);
    for (const input of [ADDRESS, ` ${ADDRESS}\n`, ADDRESS.toLowerCase(), `0x${digits.toUpperCase()}`]) {
      expect(await check(input)).toEqual(answer);
    }
    expect(await check(ADDRESS.toUpperCase())).toEqual(answer);
    expect(query).not.toHaveBeenCalled();
  });

  it('leaves out a network that is off, and is refused like a family that is off without any', async () => {
    const { check } = start({ off: { Polygon: false, Base: false } });
    expect(await check(ADDRESS)).toMatchObject({
      networks: ['Ethereum', 'BinanceSmartChain', 'Arbitrum', 'Optimism'],
    });
    const none = Object.fromEntries(EVM_NETWORK_IDS.map((id) => [id, false]));
    expect(await refusal(ADDRESS, { off: none })).toEqual(refused('DestinationUnsupported'));
  });

  it('is refused with a wrong checksum and as the zero address, with a sentence that names no Bitcoin', async () => {
    for (const input of [WRONG_CHECKSUM, ZERO, `ethereum:${WRONG_CHECKSUM}`, `ethereum:${ZERO}@1`]) {
      expect(await refusal(input)).toEqual(INVALID);
    }
    expect(INVALID.userMessage).not.toContain('Bitcoin');
  });

  it('is nothing the wallet knows with another length or other characters', async () => {
    for (const input of [ADDRESS.slice(0, -1), `${ADDRESS}0`, ADDRESS.slice(2), `0x${'zz'.repeat(20)}`]) {
      expect(await refusal(input)).toEqual(UNRECOGNIZED);
    }
  });

  it('is read and written by the rules of EIP-55', () => {
    for (const address of [ADDRESS, OTHER, UNLISTED]) {
      expect(checksumAddress(address.toLowerCase() as Hex)).toBe(address);
      expect(readEvmAddress(address)).toBe(address.toLowerCase());
    }
    expect(readEvmAddress(WRONG_CHECKSUM)).toBeNull();
  });
});

describe('an ERC-681 request', () => {
  const native = { kind: 'evmAddress', family: 'evm', normalized: ADDRESS };

  it('for the native coin answers network, asset and amount', async () => {
    const { check, query } = start();
    const eth = { ...native, networks: ['Ethereum'], network: 'Ethereum', assetId: 'Ethereum:ETH' };
    expect(await check(`ethereum:${ADDRESS}`)).toEqual(eth);
    expect(await check(`ETHEREUM:PAY-${ADDRESS}?value=0`)).toEqual(eth);
    expect(await check(`ethereum:pay-${ADDRESS}@1?value=2.014e18&gas=21000&gasPrice=1`)).toEqual({
      ...eth,
      amount: '2014000000000000000',
    });
    expect(await check(`ethereum:${ADDRESS}@137?value=5`)).toEqual({
      ...native,
      networks: ['Polygon'],
      network: 'Polygon',
      assetId: 'Polygon:POL',
      amount: '5',
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('for a token of the registry answers the recipient, not the contract', async () => {
    const { check, query } = start();
    expect(await check(`ethereum:${USDC}/transfer?address=${OTHER}&uint256=1.5e6`)).toEqual({
      kind: 'evmAddress',
      family: 'evm',
      normalized: OTHER,
      networks: ['Ethereum'],
      network: 'Ethereum',
      assetId: 'Ethereum:USDC',
      amount: '1500000',
    });
    expect(query.mock.calls).toEqual([[expect.stringContaining('"wallet_asset"'), ['Ethereum', USDC]]]);
    const open = await check(`ethereum:${USDC_BASE.toLowerCase()}@8453/transfer?address=${OTHER}&uint256=0&value=0`);
    expect(open).toMatchObject({ assetId: 'Base:USDC', network: 'Base' });
    expect(open).not.toHaveProperty('amount');
    // The gas of the request is part of ERC-681; the wallet sets its own.
    const gas = 'gas=65000&gasLimit=65000&gasPrice=1';
    expect(await check(`ethereum:${USDC}/transfer?${gas}&address=${OTHER}&uint256=2`)).toMatchObject({ amount: '2' });
  });

  it('for a token the wallet does not receive answers it: somebody else is paid', async () => {
    const { check, query } = start();
    expect(await check(`ethereum:${ZCHF_BASE}@8453/transfer?address=${OTHER}&uint256=1`)).toMatchObject({
      normalized: OTHER,
      assetId: 'Base:ZCHF',
      amount: '1',
    });
    expect(query.mock.calls[0][0]).not.toContain('receive');
  });

  it('for a token that is not in the registry of its network is refused, whatever other network lists it', async () => {
    for (const target of [`${UNLISTED}@1`, `${USDC}@8453`, `${USDC_BASE}`]) {
      expect(await refusal(`ethereum:${target}/transfer?address=${OTHER}&uint256=1`)).toEqual(NOT_LISTED);
    }
  });

  it('reads the real chain ids everywhere, and the simulated ones only outside prd', async () => {
    for (const environment of ['dev', 'stg', 'loc', 'prd']) {
      const real = await start({ environment }).check(`ethereum:${ADDRESS}@10`);
      expect(real).toMatchObject({ network: 'Optimism', assetId: 'Optimism:ETH' });
    }
    for (const environment of ['dev', 'stg', 'loc']) {
      expect(await refusal(`ethereum:${ADDRESS}@900000010`, { environment })).toMatchObject({ network: 'Optimism' });
    }
    expect(await refusal(`ethereum:${ADDRESS}@900000010`, { environment: 'prd' })).toEqual(OTHER_NETWORK);
  });

  it('is of another network for an unknown chain id and for a network that is off', async () => {
    expect(await refusal(`ethereum:${ADDRESS}@5`)).toEqual(OTHER_NETWORK);
    expect(await refusal(`ethereum:${ADDRESS}@${'9'.repeat(60)}`)).toEqual(OTHER_NETWORK);
    expect(await refusal(`ethereum:${ADDRESS}`, { off: { Ethereum: false } })).toEqual(OTHER_NETWORK);
    expect(await refusal(`ethereum:${ADDRESS}@137`, { off: { Ethereum: false } })).toMatchObject({
      network: 'Polygon',
    });
  });

  it.each([
    ['another function', `${USDC}/approve?address=${OTHER}&uint256=1`],
    ['an empty function', `${USDC}/?address=${OTHER}`],
    ['the function in other letters', `${USDC}/Transfer?address=${OTHER}`],
    ['no target', ''],
    ['a target that is no address', 'hello'],
    ['a target of another length', `${ADDRESS}00`],
    ['a chain id that is no number', `${ADDRESS}@0x1`],
    ['no recipient', `${USDC}/transfer?uint256=1`],
    ['a recipient that is no address', `${USDC}/transfer?address=hello&uint256=1`],
    ['the native coin beside a token', `${USDC}/transfer?address=${OTHER}&uint256=1&value=1`],
    ['a negative amount', `${ADDRESS}?value=-1`],
    ['a part of the smallest unit', `${ADDRESS}?value=1.5`],
    ['an amount above 256 bits', `${ADDRESS}?value=1e78`],
    ['an amount that is no number', `${USDC}/transfer?address=${OTHER}&uint256=abc`],
    ['two amounts', `${ADDRESS}?value=1&value=2`],
    ['a transfer without an amount', `${USDC}/transfer?address=${OTHER}`],
    ['a transfer with one more argument', `${USDC}/transfer?address=${OTHER}&uint256=1&bytes=0x01`],
    ['a transfer with two amounts', `${USDC}/transfer?address=${OTHER}&uint256=1&uint256=2`],
    ['the arguments of a transfer in another order', `${USDC}/transfer?uint256=1&address=${OTHER}`],
    ['a transfer of another type', `${USDC}/transfer?address=${OTHER}&uint128=1`],
    ['both types in one name', `${USDC}/transfer?address,uint256=1`],
    ['an argument without a value', `${USDC}/transfer?address=${OTHER}&uint256=1&bool`],
    ['an argument without a function', `${ADDRESS}?value=1&address=${OTHER}`],
    ['a value that cannot be decoded', `${ADDRESS}?value=%E0%A4%A`],
  ])('is no payment with %s', async (_case, request) => {
    expect(await refusal(`ethereum:${request}`)).toEqual(NOT_A_PAYMENT);
  });

  it('with a name in place of an address is refused for the name, and so is a name of ENS on its own', async () => {
    for (const input of [
      'ethereum:pay-alice.eth',
      'ethereum:alice.eth@1?value=1',
      `ethereum:${USDC}/transfer?address=alice.eth&uint256=1`,
      'alice.eth',
      'Pay.Alice.ETH',
    ]) {
      expect(await refusal(input)).toEqual(NAME);
    }
    for (const input of ['alice.com', '.eth', 'alice..eth', 'https://alice.eth']) {
      expect(await refusal(input)).toEqual(UNRECOGNIZED);
    }
  });

  it('answers the first refusal that applies', async () => {
    expect(await refusal('ethereum:alice.eth@5/approve')).toEqual(NOT_A_PAYMENT);
    expect(await refusal('ethereum:alice.eth@5')).toEqual(OTHER_NETWORK);
    expect(await refusal(`ethereum:${UNLISTED}/transfer?address=alice.eth&uint256=1`)).toEqual(NAME);
    expect(await refusal(`ethereum:${UNLISTED}/transfer?address=${WRONG_CHECKSUM}&uint256=1`)).toEqual(INVALID);
  });

  it('has a sentence of its own for every reason', () => {
    const sentences = [NOT_A_PAYMENT, NAME, NOT_LISTED, INVALID, refused('DestinationUnsupported')];
    expect(new Set(sentences.map((entry) => entry.userMessage)).size).toBe(sentences.length);
  });
});

describe('the parts of ERC-681', () => {
  it('keeps what a request does not name undefined', () => {
    expect(parseErc681('ethereum:x')).toEqual({ target: 'x', arguments: [] });
    expect(parseErc681('ethereum:x?')).toEqual({ target: 'x', arguments: [] });
    expect(parseErc681('ethereum:pay-x@1/f?value=%31&other=2&gas=3&flag&')).toEqual({
      target: 'x',
      chainId: 1n,
      functionName: 'f',
      value: '1',
      arguments: [
        { type: 'other', value: '2' },
        { type: 'flag', value: '' },
      ],
    });
    expect(parseErc681('bitcoin:x')).toBeNull();
  });

  it.each([
    ['0', 0n],
    ['+7', 7n],
    ['1e', 1n],
    ['1.50e1', 15n],
    ['.5e1', 5n],
    ['1.000', 1n],
    [((1n << 256n) - 1n).toString(), (1n << 256n) - 1n],
    [(1n << 256n).toString(), null],
    ['', null],
    ['e18', null],
    ['1e-1', null],
    ['0x10', null],
    [`1e${'9'.repeat(500)}`, null],
  ])('reads the number %p', (text, expected) => {
    expect(parseErc681Number(text)).toBe(expected);
  });
});

describe('while the family evm is off', () => {
  it('answers every EVM text as before the family, without a database read', async () => {
    const { check, query, service } = start({ families: launchFamilies() });
    for (const input of [
      ADDRESS,
      WRONG_CHECKSUM,
      'alice.eth',
      `ethereum:${ADDRESS}@1?value=1`,
      `ethereum:${USDC}/transfer?address=${OTHER}&uint256=1`,
      'ethereum:alice.eth/approve',
    ]) {
      // The one service whose statements are watched: neither the registry nor a table of the EVM networks is read.
      expect(await refusalOf(async () => check(input))).toEqual(UNRECOGNIZED);
    }
    const bitcoin = p2wpkh(1, MAINNET_PARAMS);
    expect(await check(bitcoin)).toEqual(service.classify(bitcoin));
    expect(query).not.toHaveBeenCalled();
  });

  it('answers a destination of another family the same in both positions', async () => {
    for (const input of [p2wpkh(1, MAINNET_PARAMS), 'hello', 'alice@printer.local']) {
      expect(await refusal(input)).toEqual(await refusal(input, { families: launchFamilies() }));
    }
  });
});
