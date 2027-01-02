import { addressKey } from '../src/common/address-key';

describe('addressKey', () => {
  it('compares addresses by the rules of their chain', () => {
    const evm = '0x52908400098527886E0F7030069857D2E4169EE7';
    expect(addressKey(evm)).toBe(addressKey(evm.toLowerCase()));
    expect(addressKey('BC1QAR0SRRR7XFKVY5L643LYDNW9RE59GTZZWF5MDQ')).toBe('bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq');
    // a bech32 address in mixed case is no valid form and is compared as it is
    expect(addressKey('bc1QAR0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq')).toBe('bc1QAR0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq');
    // base58 (legacy Bitcoin, Monero): the case is part of the address
    expect(addressKey('1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2')).toBe('1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2');
    expect(addressKey(' 1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2 ')).toBe('1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2');
  });
});
