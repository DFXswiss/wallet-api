import { integerVariable, readSyncConfig, requireVariable } from '../../src/sync/config';

const base = { ENVIRONMENT: 'loc', SYNC_DATABASE_URL: 'postgres://sync@db:5432/wallet' };

describe('sync configuration', () => {
  it('reads the defaults', () => {
    expect(readSyncConfig(base)).toEqual({
      environment: 'loc',
      switches: 'loc',
      databaseUrl: 'postgres://sync@db:5432/wallet',
      health: { host: '0.0.0.0', port: 3001 },
      staleAfterMs: 120_000,
    });
  });

  it('reads the health listener and the stale limit', () => {
    const config = readSyncConfig({
      ...base,
      SYNC_HEALTH_HOST: ' 127.0.0.1 ',
      SYNC_HEALTH_PORT: '9101',
      SYNC_STALE_AFTER_SECONDS: '30',
    });
    expect(config.health).toEqual({ host: '127.0.0.1', port: 9101 });
    expect(config.staleAfterMs).toBe(30_000);
  });

  it('reads process.env when no environment is given', () => {
    const saved = { ...process.env };
    Object.assign(process.env, base);
    try {
      expect(readSyncConfig().databaseUrl).toBe(base.SYNC_DATABASE_URL);
    } finally {
      process.env = saved;
    }
  });

  it.each([
    [{ ENVIRONMENT: 'nope', SYNC_DATABASE_URL: base.SYNC_DATABASE_URL }, 'ENVIRONMENT must be one of'],
    [{ ENVIRONMENT: 'loc' }, 'SYNC_DATABASE_URL is required'],
    [{ ENVIRONMENT: 'loc', SYNC_DATABASE_URL: '  ' }, 'SYNC_DATABASE_URL is required'],
    [{ ...base, SYNC_DATABASE_URL: 'mysql://user:secret@db/x' }, 'SYNC_DATABASE_URL must be a postgres:// URL'],
    [{ ...base, SYNC_HEALTH_PORT: '70000' }, 'SYNC_HEALTH_PORT must be an integer between 0 and 65535'],
    [{ ...base, SYNC_HEALTH_PORT: '1.5' }, 'SYNC_HEALTH_PORT must be an integer'],
    [{ ...base, SYNC_STALE_AFTER_SECONDS: '5' }, 'SYNC_STALE_AFTER_SECONDS must be an integer between 10 and 86400'],
  ])('refuses %j', (env, message) => {
    expect(() => readSyncConfig(env)).toThrow(message);
  });

  it('never echoes a refused value', () => {
    expect(() => readSyncConfig({ ...base, SYNC_DATABASE_URL: 'mysql://user:secret@db/x' })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('secret') }),
    );
  });

  it('has helpers for required and integer variables', () => {
    expect(requireVariable({ A: ' x ' }, 'A')).toBe('x');
    expect(() => requireVariable({}, 'A')).toThrow('A is required');
    expect(integerVariable({}, 'N', 7, 1, 10)).toBe(7);
    expect(integerVariable({ N: ' ' }, 'N', 7, 1, 10)).toBe(7);
    expect(integerVariable({ N: '-3' }, 'N', 7, -5, 10)).toBe(-3);
    expect(() => integerVariable({ N: '99999999999999999999' }, 'N', 7, 1, 10)).toThrow('N must be an integer');
    expect(() => integerVariable({ N: 'abc' }, 'N', 7, 1, 10)).toThrow('N must be an integer');
  });
});
