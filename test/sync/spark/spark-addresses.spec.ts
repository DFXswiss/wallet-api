import type { SdkInstance } from '../../../src/sync/spark/sdk-port';
import { SignJob, SignRefusedError, SignStoppedError, SignTimeoutError } from '../../../src/sync/spark/sign-bridge';
import type { SparkAddressStore, StoredLightningAddress } from '../../../src/sync/spark/spark-address-store';
import {
  LIGHTNING_ADDRESS_ERRORS,
  SparkAddresses,
  lightningAddressErrorCode,
  lightningAddressRetry,
} from '../../../src/sync/spark/spark-addresses';
import { KEY_G } from '../../spark-address.fixtures';
import { MemoryLogger } from '../support/fakes';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000b2';
const ROW = '00000000-0000-4000-8000-00000000c0de';
const DOMAIN = 'dfx.swiss';
const SERVER = '10.0.3.7';
// The derived name of KEY_G on dfx.swiss (test/sync/spark/lightning-address-name.spec.ts).
const NAME = 'f37ee27f7d3264c7';

type FakeStore = { [K in keyof SparkAddressStore]: jest.Mock };

function row(overrides: Partial<StoredLightningAddress> = {}): StoredLightningAddress {
  return { id: ROW, accountId: ACCOUNT, name: NAME, status: 'requested', errorCode: null, due: true, ...overrides };
}

function setup(
  options: {
    rows?: (StoredLightningAddress | undefined)[];
    claim?: boolean;
    resolve?: (domain: string) => Promise<string[]>;
    register?: () => Promise<{ lightningAddress: string }>;
  } = {},
) {
  const rows = [...(options.rows ?? [row()])];
  const store: FakeStore = {
    row: jest.fn(async () => (rows.length > 1 ? rows.shift() : rows[0])),
    insert: jest.fn(async () => undefined),
    moveTo: jest.fn(async () => undefined),
    claim: jest.fn(async () => options.claim ?? true),
    registered: jest.fn(async () => undefined),
    failed: jest.fn(async () => undefined),
  };
  const log = new MemoryLogger();
  const jobs: SignJob[] = [];
  const sdk = {
    registerLightningAddress: jest.fn(options.register ?? (async () => ({ lightningAddress: `${NAME}@${DOMAIN}` }))),
  };
  const addresses = new SparkAddresses({
    config: { domain: DOMAIN, serverAddress: SERVER },
    store: store as unknown as SparkAddressStore,
    log,
    resolve: options.resolve ?? (async () => [SERVER]),
  });
  const run = () =>
    addresses.run({
      accountId: ACCOUNT,
      identityPublicKey: KEY_G,
      sdk: sdk as unknown as SdkInstance,
      setJob: (job) => jobs.push(job),
    });
  return { store, log, jobs, sdk, run };
}

describe('the job spark.address (docs/lightning-address.md, section 7)', () => {
  it('inserts the missing row with the derived name and registers it, bound to the row', async () => {
    const { store, jobs, sdk, run } = setup({ rows: [undefined, row()] });
    await run();
    expect(store.insert).toHaveBeenCalledWith(ACCOUNT, KEY_G, DOMAIN, NAME);
    expect(store.claim).toHaveBeenCalledWith(ROW);
    expect(jobs).toEqual([{ job: 'address', jobRef: ROW, register: { domain: DOMAIN, name: NAME } }]);
    expect(sdk.registerLightningAddress).toHaveBeenCalledWith({
      username: NAME,
      description: `Pay to ${NAME}@${DOMAIN}`,
    });
    expect(store.registered).toHaveBeenCalledWith(ROW);
    expect(store.failed).not.toHaveBeenCalled();
  });

  it('registers the name the row holds, also one that is not the derived name', async () => {
    const { sdk, jobs, run } = setup({
      rows: [row({ name: '0123456789abcdef' })],
      register: async () => ({ lightningAddress: `0123456789abcdef@${DOMAIN}` }),
    });
    await run();
    expect(sdk.registerLightningAddress).toHaveBeenCalledWith({
      username: '0123456789abcdef',
      description: `Pay to 0123456789abcdef@${DOMAIN}`,
    });
    expect(jobs[0].register).toEqual({ domain: DOMAIN, name: '0123456789abcdef' });
  });

  it('does nothing when another run inserted and removed the row meanwhile', async () => {
    const { store, sdk, run } = setup({ rows: [undefined, undefined] });
    await run();
    expect(store.insert).toHaveBeenCalled();
    expect(store.claim).not.toHaveBeenCalled();
    expect(sdk.registerLightningAddress).not.toHaveBeenCalled();
  });

  it("moves the row of another account to the session's account, whatever its status", async () => {
    const registered = setup({ rows: [row({ accountId: OTHER, status: 'registered' })] });
    await registered.run();
    expect(registered.store.moveTo).toHaveBeenCalledWith(ROW, ACCOUNT);
    expect(registered.sdk.registerLightningAddress).not.toHaveBeenCalled();

    const requested = setup({ rows: [row({ accountId: OTHER })] });
    await requested.run();
    expect(requested.store.moveTo).toHaveBeenCalledWith(ROW, ACCOUNT);
    expect(requested.store.registered).toHaveBeenCalledWith(ROW);
  });

  it.each([
    ['a registered row', row({ status: 'registered' })],
    ['a row that failed with name-taken', row({ status: 'failed', errorCode: 'name-taken', due: true })],
    ['a requested row not due', row({ due: false })],
    ['a failed row not due', row({ status: 'failed', errorCode: 'unreachable', due: false })],
  ])('registers nothing for %s', async (_label, stored) => {
    const { store, sdk, run } = setup({ rows: [stored] });
    await run();
    expect(store.claim).not.toHaveBeenCalled();
    expect(sdk.registerLightningAddress).not.toHaveBeenCalled();
    expect(store.moveTo).not.toHaveBeenCalled();
  });

  it('tries a due failed row again, and leaves a row another run claimed', async () => {
    const due = setup({ rows: [row({ status: 'failed', errorCode: 'server-error' })] });
    await due.run();
    expect(due.store.registered).toHaveBeenCalledWith(ROW);

    const claimed = setup({ claim: false });
    await claimed.run();
    expect(claimed.sdk.registerLightningAddress).not.toHaveBeenCalled();
    expect(claimed.store.failed).not.toHaveBeenCalled();
  });

  it.each([
    ['another address', async () => ['203.0.113.9']],
    ['the server and another address', async () => [SERVER, '203.0.113.9']],
    ['no address', async () => []],
    ['a failed lookup', async () => Promise.reject(new Error('ENOTFOUND'))],
  ])('registers nothing when the address domain resolves to %s', async (_label, resolve) => {
    const { store, sdk, log, jobs, run } = setup({ resolve });
    await run();
    expect(sdk.registerLightningAddress).not.toHaveBeenCalled();
    expect(jobs).toEqual([]);
    expect(store.failed).toHaveBeenCalledWith(ROW, 'unreachable', 'backoff');
    expect(log.messages('warn')).toEqual([
      'spark lightning address not registered: the address domain does not resolve to the LNURL server',
    ]);
  });

  it('resolves the address domain in the container by default', async () => {
    const store = {
      row: jest.fn(async () => row()),
      claim: jest.fn(async () => true),
      failed: jest.fn(async () => undefined),
    };
    const sdk = { registerLightningAddress: jest.fn() };
    // `.invalid` never resolves (RFC 6761).
    await new SparkAddresses({
      config: { domain: 'lnurl.invalid', serverAddress: SERVER },
      store: store as unknown as SparkAddressStore,
      log: new MemoryLogger(),
    }).run({
      accountId: ACCOUNT,
      identityPublicKey: KEY_G,
      sdk: sdk as unknown as SdkInstance,
      setJob: () => undefined,
    });
    expect(sdk.registerLightningAddress).not.toHaveBeenCalled();
    expect(store.failed).toHaveBeenCalledWith(ROW, 'unreachable', 'backoff');
  });

  it('fails the row with server-error when the server answers another address', async () => {
    const { store, log, run } = setup({ register: async () => ({ lightningAddress: `${NAME}@example.com` }) });
    await run();
    expect(store.registered).not.toHaveBeenCalled();
    expect(store.failed).toHaveBeenCalledWith(ROW, 'server-error', 'backoff');
    expect(log.entries).toEqual([
      {
        level: 'warn',
        message: 'spark lightning address not registered',
        fields: { account: ACCOUNT, code: 'server-error' },
      },
    ]);
  });

  it.each([
    [new SignRefusedError('policy'), 'sign-refused', 'backoff'],
    [new SignTimeoutError(), 'sign-timeout', 'backoff'],
    [new Error('Network error (status 429): Some("\\"registration limit reached\\"")'), 'rate-limited', 'day'],
    [new Error('Request failure: error sending request'), 'unreachable', 'backoff'],
    [new Error('Network error (status 500): Some("\\"internal server error\\"")'), 'server-error', 'backoff'],
  ])('fails the row with the code of %s', async (error, code, retry) => {
    const { store, log, run } = setup({ register: async () => Promise.reject(error) });
    await run();
    expect(store.failed).toHaveBeenCalledWith(ROW, code, retry);
    expect(log.entries).toEqual([
      { level: 'warn', message: 'spark lightning address not registered', fields: { account: ACCOUNT, code } },
    ]);
  });

  it('fails a taken name for good and raises an alert', async () => {
    const { store, log, run } = setup({
      register: async () => Promise.reject(new Error('Network error (status 409): Some("\\"name already taken\\"")')),
    });
    await run();
    expect(store.failed).toHaveBeenCalledWith(ROW, 'name-taken', 'never');
    expect(log.entries).toEqual([
      { level: 'error', message: 'spark lightning address name taken', fields: { account: ACCOUNT } },
    ]);
  });

  it('leaves the row requested when the sync service stops during the register', async () => {
    for (const error of [new SignStoppedError(), new Error('Signing error: signer bridge stopped')]) {
      const { store, log, run } = setup({ register: async () => Promise.reject(error) });
      await run();
      expect(store.failed).not.toHaveBeenCalled();
      expect(store.registered).not.toHaveBeenCalled();
      expect(log.entries).toEqual([]);
    }
  });
});

describe('the codes of a failed register (section 6)', () => {
  it.each([
    [new SignRefusedError('lnurl-register'), 'sign-refused'],
    [new SignTimeoutError(), 'sign-timeout'],
    [new SignStoppedError(), undefined],
    // The signer bridge's errors as the SDK passes them on in its own error.
    [new Error('Signing error: Generic error: signer request refused: refused'), 'sign-refused'],
    [new Error('Signing error: signer request timed out'), 'sign-timeout'],
    ['signer bridge stopped', undefined],
    // The LNURL server's answers (breez-sdk/core/src/lnurl.rs, LnurlServerError).
    [new Error('Network error (status 409): Some("\\"name already taken\\"")'), 'name-taken'],
    [new Error('Network error (status 409): Some("\\"name is reserved\\"")'), 'name-taken'],
    [new Error('Network error (status 409): Some("\\"signature has already been used\\"")'), 'server-error'],
    [new Error('Network error (status 429): Some("\\"registration limit reached\\"")'), 'rate-limited'],
    [new Error('Network error (status 404): Some("\\"\\"")'), 'server-error'],
    [new Error('Network error (status 500): None'), 'server-error'],
    [new Error('Invalid API key'), 'server-error'],
    [new Error('Request failure: error sending request for url (http://dfx.swiss/lnurlpay/02ab)'), 'unreachable'],
    [new Error('Request failure: failed to deserialize response json'), 'server-error'],
    [new Error('fetch failed'), 'unreachable'],
    [new Error('connect ECONNREFUSED 10.0.3.7:80'), 'unreachable'],
    [new Error('the operation timed out'), 'unreachable'],
    [new Error('something else'), 'server-error'],
    [42, 'server-error'],
  ])('maps %p to %p', (error, code) => {
    expect(lightningAddressErrorCode(error)).toBe(code);
  });

  it('tries again with the backoff, a rate limit after a day, a taken name never', () => {
    expect(lightningAddressRetry(LIGHTNING_ADDRESS_ERRORS.nameTaken)).toBe('never');
    expect(lightningAddressRetry(LIGHTNING_ADDRESS_ERRORS.rateLimited)).toBe('day');
    for (const code of ['sign-refused', 'sign-timeout', 'unreachable', 'server-error'] as const) {
      expect(lightningAddressRetry(code)).toBe('backoff');
    }
  });
});
