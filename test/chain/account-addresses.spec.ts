import {
  accountAddressesSql,
  currentRequestedAddressesSql,
  ownDescriptorAddressesSql,
  requestVisibleSql,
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

  it('reads the requests that have not lapsed, with both windows, on one blockchain or on all', () => {
    const all = currentRequestedAddressesSql(params);
    expect(all).toContain('r."wallet_account_id" = $2');
    expect(all).toContain('NOT (r."last_requested_at" < now()');
    expect(all).toContain('THEN $4::int ELSE $3::int END');
    // The request of a fixed address a wallet of the account holds never lapses.
    expect(all).toContain('held_fixed."wallet_account_id" = r."wallet_account_id"');
    expect(all).not.toContain('r."blockchain" = $1');
    expect(currentRequestedAddressesSql({ ...params, blockchain: '$1' })).toContain('r."blockchain" = $1');
  });

  it('counts a requested address once it was synced after the first request', () => {
    expect(requestVisibleSql('w', 'q')).toBe('COALESCE(w."synced_at" >= q."first_requested_at", false)');
  });

  it('unites both, each address once, the requested ones once they are visible', () => {
    const sql = accountAddressesSql(params);
    expect(sql).toContain(ownDescriptorAddressesSql(params));
    expect(sql).toContain(currentRequestedAddressesSql(params));
    expect(sql).toContain(requestVisibleSql('acc_synced', 'req'));
    expect(sql).toMatch(/\bUNION\n/);
  });
});
