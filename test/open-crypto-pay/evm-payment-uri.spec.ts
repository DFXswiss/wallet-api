import { parseEvmPaymentUri } from '../../src/open-crypto-pay/evm-payment-uri';

/** Test vectors of EIP-55: one in mixed case, one that is all lower case and one that is all upper case. */
const MIXED = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const LOWER = '0xde709f2102306220921060314715629080e2fb77';
const UPPER = '0x52908400098527886E0F7030069857D2E4169EE7';
const CONTRACT = '0xc2132d05d31c914a87c6611c10748aeb04b58e8f';
const ZERO = `0x${'0'.repeat(40)}`;
const MAX_UINT256 = ((1n << 256n) - 1n).toString();

const coin = (address: string, chain: string, value: string) => `ethereum:${address}@${chain}?value=${value}`;
const token = (contract: string, chain: string, address: string, units: string) =>
  `ethereum:${contract}@${chain}/transfer?address=${address}&uint256=${units}`;

describe('the payment URI of an EVM network', () => {
  it('reads the coin of the network to an address, in every case an address is written in', () => {
    for (const address of [MIXED, LOWER, UPPER]) {
      expect(parseEvmPaymentUri(coin(address, '137', '4500000000000000000'))).toEqual({
        kind: 'coin',
        recipient: address.toLowerCase(),
        chainId: 137n,
        amount: '4500000000000000000',
      });
    }
    expect(parseEvmPaymentUri(coin(LOWER, '1', '1'))).toMatchObject({ chainId: 1n, amount: '1' });
    expect(parseEvmPaymentUri(coin(LOWER, '42161', MAX_UINT256))).toMatchObject({
      chainId: 42161n,
      amount: MAX_UINT256,
    });
  });

  it('reads a token of a contract to an address', () => {
    for (const address of [MIXED, LOWER, UPPER]) {
      expect(parseEvmPaymentUri(token(CONTRACT, '137', address, '4500000'))).toEqual({
        kind: 'token',
        contract: CONTRACT,
        recipient: address.toLowerCase(),
        chainId: 137n,
        amount: '4500000',
      });
    }
    expect(parseEvmPaymentUri(token(MIXED, '8453', LOWER, MAX_UINT256))).toMatchObject({
      contract: MIXED.toLowerCase(),
      recipient: LOWER,
      chainId: 8453n,
      amount: MAX_UINT256,
    });
  });

  it('reads nothing of the coin form that is malformed', () => {
    const good = coin(LOWER, '137', '1000');
    expect(parseEvmPaymentUri(good)).toBeDefined();
    for (const uri of [
      '',
      'ethereum:',
      LOWER,
      // Another scheme, prefix or case of the scheme.
      good.replace('ethereum:', 'bitcoin:'),
      good.replace('ethereum:', 'Ethereum:'),
      good.replace('ethereum:', 'ethereum://'),
      good.replace('ethereum:', 'ethereum:pay-'),
      ` ${good}`,
      `${good} `,
      `${good}\n`,
      // An address that is none.
      coin(LOWER.slice(0, -1), '137', '1000'),
      coin(`${LOWER}0`, '137', '1000'),
      coin(LOWER.slice(2), '137', '1000'),
      coin(LOWER.replace('0x', '0X'), '137', '1000'),
      coin(`0x${'g'.repeat(40)}`, '137', '1000'),
      coin('vitalik.eth', '137', '1000'),
      coin(ZERO, '137', '1000'),
      // Mixed case is a checksum and has to be right.
      coin(`${MIXED.slice(0, -1)}D`, '137', '1000'),
      // The chain id.
      `ethereum:${LOWER}?value=1000`,
      coin(LOWER, '', '1000'),
      coin(LOWER, '0', '1000'),
      coin(LOWER, '0137', '1000'),
      coin(LOWER, '0x89', '1000'),
      coin(LOWER, '-137', '1000'),
      coin(LOWER, '1.37e2', '1000'),
      coin(LOWER, '1'.repeat(20), '1000'),
      // The amount.
      `ethereum:${LOWER}@137`,
      `ethereum:${LOWER}@137?`,
      `ethereum:${LOWER}@137?value=`,
      coin(LOWER, '137', '0'),
      coin(LOWER, '137', '01000'),
      coin(LOWER, '137', '-1000'),
      coin(LOWER, '137', '+1000'),
      coin(LOWER, '137', '1000.0'),
      coin(LOWER, '137', '1e3'),
      coin(LOWER, '137', '1.5e18'),
      coin(LOWER, '137', '0x3e8'),
      coin(LOWER, '137', ' 1000'),
      coin(LOWER, '137', (1n << 256n).toString()),
      coin(LOWER, '137', '9'.repeat(79)),
      // A parameter it does not know, a repeated one or another name.
      `${good}&gas=21000`,
      `${good}&gasPrice=1`,
      `${good}&value=1`,
      `${good}&`,
      `${good}#x`,
      `ethereum:${LOWER}@137?gas=21000&value=1000`,
      `ethereum:${LOWER}@137?amount=1000`,
      `ethereum:${LOWER}@137?Value=1000`,
      `ethereum:${LOWER}@137/?value=1000`,
      `ethereum:${LOWER}@137&value=1000`,
      // A function in the coin form, and the coin form with the parameters of a token.
      `ethereum:${LOWER}@137/transfer?value=1000`,
      `ethereum:${LOWER}@137?address=${UPPER}&uint256=1000`,
    ]) {
      expect([uri, parseEvmPaymentUri(uri)]).toEqual([uri, undefined]);
    }
  });

  it('reads nothing of the token form that is malformed', () => {
    const good = token(CONTRACT, '137', LOWER, '1000');
    expect(parseEvmPaymentUri(good)).toBeDefined();
    for (const uri of [
      // The contract or the recipient is no address.
      token(CONTRACT.slice(0, -1), '137', LOWER, '1000'),
      token('usdt.eth', '137', LOWER, '1000'),
      token(ZERO, '137', LOWER, '1000'),
      token(`${MIXED.slice(0, -1)}D`, '137', LOWER, '1000'),
      token(CONTRACT, '137', LOWER.slice(0, -1), '1000'),
      token(CONTRACT, '137', 'vitalik.eth', '1000'),
      token(CONTRACT, '137', ZERO, '1000'),
      token(CONTRACT, '137', `${MIXED.slice(0, -1)}D`, '1000'),
      token(CONTRACT, '137', '', '1000'),
      // A token paid to its own contract is lost, in whatever case it is written.
      token(CONTRACT, '137', CONTRACT, '1000'),
      token(CONTRACT, '137', CONTRACT.toUpperCase().replace('0X', '0x'), '1000'),
      // The chain id.
      `ethereum:${CONTRACT}/transfer?address=${LOWER}&uint256=1000`,
      token(CONTRACT, '0', LOWER, '1000'),
      token(CONTRACT, '0137', LOWER, '1000'),
      token(CONTRACT, '0x89', LOWER, '1000'),
      // The amount.
      token(CONTRACT, '137', LOWER, ''),
      token(CONTRACT, '137', LOWER, '0'),
      token(CONTRACT, '137', LOWER, '01000'),
      token(CONTRACT, '137', LOWER, '-1'),
      token(CONTRACT, '137', LOWER, '4.5'),
      token(CONTRACT, '137', LOWER, '45e5'),
      token(CONTRACT, '137', LOWER, (1n << 256n).toString()),
      // Another function, another order, a missing, repeated or unknown parameter.
      good.replace('/transfer', '/approve'),
      good.replace('/transfer', '/transferFrom'),
      good.replace('/transfer', '/Transfer'),
      good.replace('/transfer', '/transfer/'),
      good.replace('/transfer', ''),
      `ethereum:${CONTRACT}@137/transfer?uint256=1000&address=${LOWER}`,
      `ethereum:${CONTRACT}@137/transfer?address=${LOWER}`,
      `ethereum:${CONTRACT}@137/transfer?uint256=1000`,
      `ethereum:${CONTRACT}@137/transfer`,
      `${good}&uint256=1`,
      `${good}&address=${UPPER}`,
      `${good}&value=1`,
      `${good}&gas=100000`,
      `${good}&gasLimit=100000`,
      `${good}&gasPrice=1`,
      `${good}&`,
      `${good}#x`,
      `ethereum:${CONTRACT}@137/transfer?value=1&address=${LOWER}&uint256=1000`,
      `ethereum:${CONTRACT}@137/transfer?address=${LOWER}&uint=1000`,
      `ethereum:${CONTRACT}@137/transfer?address=${LOWER}&amount=1000`,
      `ethereum:${CONTRACT}@137/transfer?to=${LOWER}&uint256=1000`,
      `ethereum:${CONTRACT}@137/transfer?address=${LOWER};uint256=1000`,
      good.replace('ethereum:', 'polygon:'),
      good.replace('ethereum:', 'ethereum:pay-'),
      ` ${good}`,
      `${good}\n`,
    ]) {
      expect([uri, parseEvmPaymentUri(uri)]).toEqual([uri, undefined]);
    }
  });
});
