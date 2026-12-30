import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { DataSource, Repository } from 'typeorm';
import { LIVE_SESSION_SQL, RELOAD_LIVE_SQL, SessionAccountService } from '../src/auth/session-account.service';
import { SessionService, WALLET_SESSION_IDLE_SECONDS } from '../src/auth/session.service';
import { WalletAccount } from '../src/entities/wallet-account.entity';

const ACCOUNT = '00000000-0000-4000-8000-0000000002a1';
const SESSION_ID = '5b2f1d94-2b5a-4f45-bca2-4a2e7f9e22a1';
const SECRET = 'session-account-spec-secret-with-32-characters';

/**
 * The session check of every authenticated request (SEC-260): one statement that answers whether the session is live
 * and erases the reload secret of an idle one; it records no use (only the activity signal does). The statement itself runs on Postgres in
 * test/session-reload/session-reload.db-spec.ts (`npm run test:sync`).
 */
describe('SessionAccountService.requireAccountId', () => {
  const sessions = new SessionService(new JwtService(), new ConfigService({ WALLET_SESSION_SECRET: SECRET }));
  const token = sessions.sign(ACCOUNT, SESSION_ID);
  const service = (rows: unknown[]) => {
    const dataSource = { query: jest.fn(async () => rows) };
    const accounts = { findOneBy: jest.fn(async () => ({ id: ACCOUNT })) };
    return {
      dataSource,
      accounts: new SessionAccountService(
        sessions,
        accounts as unknown as Repository<WalletAccount>,
        dataSource as unknown as DataSource,
      ),
    };
  };

  it('checks the token session with the idle limit and records no use (no write step)', async () => {
    const { dataSource, accounts } = service([{ '?column?': 1 }]);
    await expect(accounts.requireAccountId(token)).resolves.toBe(ACCOUNT);
    expect(dataSource.query).toHaveBeenCalledWith(LIVE_SESSION_SQL, [SESSION_ID, ACCOUNT, WALLET_SESSION_IDLE_SECONDS]);
    expect(LIVE_SESSION_SQL).not.toMatch(/last_used_at"\s*=/);
  });

  it('asks whether the reload of the token session is live, and refuses when it is not', async () => {
    const live = service([{ '?column?': 1 }]);
    await expect(live.accounts.requireReloadLive(token)).resolves.toBeUndefined();
    expect(live.dataSource.query).toHaveBeenCalledWith(RELOAD_LIVE_SQL, [SESSION_ID, ACCOUNT]);
    const ended = service([]);
    await expect(ended.accounts.requireReloadLive(token)).rejects.toMatchObject({
      response: { code: 'SessionInvalid' },
    });
  });

  it('runs no session statement for a client that went during the account read', async () => {
    const { dataSource, accounts } = service([{ '?column?': 1 }]);
    const client = new AbortController();
    const repository = (accounts as unknown as { accounts: { findOneBy: jest.Mock } }).accounts;
    repository.findOneBy.mockImplementation(async () => {
      client.abort();
      return { id: ACCOUNT };
    });
    await expect(accounts.requireAccountId(token, client.signal)).rejects.toMatchObject({
      response: { code: 'SessionInvalid' },
    });
    expect(dataSource.query).not.toHaveBeenCalled();
    // A live signal changes nothing.
    repository.findOneBy.mockResolvedValue({ id: ACCOUNT });
    await expect(accounts.requireAccountId(token, new AbortController().signal)).resolves.toBe(ACCOUNT);
  });

  it('answers 401 SessionInvalid when no live row comes back', async () => {
    const { accounts } = service([]);
    await expect(accounts.requireAccountId(token)).rejects.toMatchObject({ response: { code: 'SessionInvalid' } });
  });
});
