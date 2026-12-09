import {
  accountAddressesSql,
  currentRequestedAddressesSql,
  ownDescriptorAddressesSql,
} from '../../src/bitcoin/chain/account-addresses';

const params = { account: '$2', windowDays: '$3', activeWindowDays: '$4' };

describe('the address set of an account', () => {
  it('reads the own descriptor addresses without those another account owns, on one blockchain or on all', () => {
    const all = ownDescriptorAddressesSql(params);
    expect(all).toContain('acc_descriptor."wallet_account_id" = $2');
    expect(all).toContain('acc_owner."wallet_account_id" <> $2');
    expect(all).not.toContain('acc_descriptor."blockchain" =');
    expect(ownDescriptorAddressesSql({ ...params, blockchain: '$1' })).toContain('acc_descriptor."blockchain" = $1');
  });

  it('reads the current requests with both windows, on one blockchain or on all', () => {
    const all = currentRequestedAddressesSql(params);
    expect(all).toContain('r."wallet_account_id" = $2');
    expect(all).toContain('NOT r."last_requested_at" < now()');
    expect(all).toContain('THEN $4::int ELSE $3::int END');
    expect(all).not.toContain('r."blockchain" = $1');
    expect(currentRequestedAddressesSql({ ...params, blockchain: '$1' })).toContain('r."blockchain" = $1');
  });

  it('unites both, each address once', () => {
    const sql = accountAddressesSql(params);
    expect(sql).toContain(ownDescriptorAddressesSql(params));
    expect(sql).toContain(currentRequestedAddressesSql(params));
    expect(sql).toMatch(/\bUNION\n/);
  });
});
