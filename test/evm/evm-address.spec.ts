import { Logger } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { WalletFamilies } from '../../src/config/wallet-families';
import { checksumAddress, readEvmAddress } from '../../src/evm/evm-address';
import { EvmAddressRequests, registerEvmAddress } from '../../src/evm/evm-address-requests';
import type { Hex } from '../../src/evm/evm-hex';

describe('reading an EVM address', () => {
  // The examples of EIP-55.
  it.each([
    '0x52908400098527886E0F7030069857D2E4169EE7',
    '0xde709f2102306220921060314715629080e2fb77',
    '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
    '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359',
    '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB',
    '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb',
  ])('takes %s, also in one case', (address) => {
    const lower = address.toLowerCase();
    expect(checksumAddress(lower as Hex)).toBe(address);
    for (const text of [address, lower, `0x${address.slice(2).toUpperCase()}`]) {
      expect(readEvmAddress(text)).toBe(lower);
    }
  });

  it.each([
    ['nothing', ''],
    ['a wrong checksum', '0x5AAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'],
    ['no prefix', '5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'],
    ['an upper-case prefix', '0X5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'],
    ['39 digits', `0x${'1'.repeat(39)}`],
    ['41 digits', `0x${'1'.repeat(41)}`],
    ['another letter', `0x${'g'.repeat(40)}`],
    ['a line break at the end', `0x${'1'.repeat(40)}\n`],
    ['the zero address', `0x${'0'.repeat(40)}`],
    ['a name', 'vitalik.eth'],
  ])('refuses %s', (_name, text) => {
    expect(readEvmAddress(text)).toBeNull();
  });
});

describe('the requests of EVM addresses', () => {
  const requests = (evm: boolean, query: jest.Mock) =>
    new EvmAddressRequests(
      { query } as unknown as DataSource,
      new WalletFamilies({ bitcoin: true, spark: false, evm }),
    );

  it('makes an address known in one statement, whose notification names it', async () => {
    const query = jest.fn(async () => []);
    await registerEvmAddress({ query }, 'account', '0xab');
    expect(query.mock.calls).toEqual([
      [expect.stringContaining(`pg_notify('evm_address_requested', "address")`), ['account', '0xab']],
    ]);
  });

  it('asks the database nothing while the family is off, and nothing for nobody', async () => {
    const query = jest.fn();
    expect(requests(false, query).active).toBe(false);
    await requests(false, query).requested('account');
    await requests(false, query).reloaded('account');
    await requests(false, query).stillOpen(['account']);
    await requests(true, query).stillOpen([]);
    expect(query).not.toHaveBeenCalled();
  });

  it('notes the accounts in one statement and never fails', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const query = jest.fn(async (_sql: string, _params: unknown[]) => []);
    expect(requests(true, query).active).toBe(true);
    await requests(true, query).stillOpen(['a', 'b']);
    await requests(true, query).requested('a');
    expect(query.mock.calls.map(([, params]) => params)).toEqual([[['a', 'b']], ['a']]);
    // Only the user asks; an open stream, which a timer keeps, does not.
    expect(query.mock.calls.map(([sql]) => sql.includes('"asked_at" = greatest('))).toEqual([false, true]);
    // No time of a request is the start of a transaction, which can lie before a write that finished earlier.
    expect(query.mock.calls.map(([sql]) => /= now\(\)/.test(sql))).toEqual([false, false]);
    expect(warn).not.toHaveBeenCalled();
    query.mockRejectedValueOnce(new Error('down'));
    await requests(true, query).requested('a');
    expect(warn.mock.calls).toEqual([['request of an EVM address not noted: down']]);
  });

  it('never drops a reload of the user without a word', async () => {
    const query = jest.fn(async () => Promise.reject(new Error('down')));
    await expect(requests(true, query).reloaded('a')).rejects.toThrow('down');
  });
});
