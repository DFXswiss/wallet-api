import { INestApplication } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { SessionGuard } from '../../src/auth/session.guard';
import { MAINNET_PARAMS } from '../../src/bitcoin/bitcoin-network';
import { DfxProofController } from '../../src/dfx-proof/dfx-proof.controller';
import { DFX_PROOFS_PER_HOUR, DFX_PROOF_WINDOW_MS, DfxProofLimiter } from '../../src/dfx-proof/dfx-proof.limiter';
import { DfxProofModule } from '../../src/dfx-proof/dfx-proof.module';
import { DfxProofService } from '../../src/dfx-proof/dfx-proof.service';
import { signPersonalMessage } from '../../src/dfx-proof/dfx-proof.signature';
import { DfxProofStore } from '../../src/dfx-proof/dfx-proof.store';
import { p2pkh, p2wpkh } from '../bitcoin-fixtures';
import { MESSAGE, ProofConfig, askProof, configOf, proofApp, proofKey, signerOf } from './dfx-proof.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000e5';
const OTHER = '00000000-0000-4000-8000-0000000000e6';
const ADDRESS = p2wpkh(1, MAINNET_PARAMS);
const LEGACY = p2pkh(1, MAINNET_PARAMS);
const EVM = '0x52908400098527886E0F7030069857D2E4169EE7';

describe('POST /v1/wallet/dfx-proof', () => {
  const { key, signer } = proofKey();
  let app: INestApplication | undefined;
  /** The candidates the database answers. */
  const query = jest.fn();

  async function start(config: ProofConfig = { key, message: MESSAGE }): Promise<string> {
    const started = await proofApp({ sessions: { one: ACCOUNT, two: OTHER }, dataSource: { query }, config });
    app = started.app;
    return started.baseUrl;
  }

  beforeEach(() => query.mockResolvedValue([{ address: ADDRESS }]));

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('is a module of the service, behind the session and no switch', () => {
    expect(Reflect.getMetadata('controllers', DfxProofModule)).toEqual([DfxProofController]);
    expect(Reflect.getMetadata(GUARDS_METADATA, DfxProofController)).toEqual([SessionGuard]);
  });

  it('answers only the signature of its key over the message and the address', async () => {
    const answer = await askProof(await start(), { address: ADDRESS });
    expect(answer).toMatchObject({ status: 200, cache: 'no-store' });
    expect(Object.keys(answer.body)).toEqual(['signature']);
    expect(signerOf(answer.body.signature, `${MESSAGE}${ADDRESS}`)).toBe(signer);
  });

  it('signs as personal_sign does', () => {
    // The example of web3.eth.accounts.sign in the web3.js documentation.
    expect(
      signPersonalMessage('Some data', '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318'),
    ).toBe(
      '0xb91467e570a6466aa9e9876cbcd013baba02900b8979d43fe208a4a4f339f5fd' +
        '6007e74cd82e037b800186422fc2da167c747ef045e5d18a5f5d4300f8e1a0291c',
    );
  });

  it('takes the message exactly as it is configured', async () => {
    const message = ' Message with white space around: ';
    const answer = await askProof(await start({ key, message }), { address: ADDRESS });
    expect(signerOf(answer.body.signature, `${message}${ADDRESS}`)).toBe(signer);
  });

  it.each([
    ['an EVM address in another letter case', EVM.toLowerCase(), EVM],
    ['an upper case bech32 address', ADDRESS, ADDRESS.toUpperCase()],
    ['a bech32 address stored in upper case', ADDRESS.toUpperCase(), ADDRESS],
    ['a base58 address as it is', LEGACY, LEGACY],
  ])('takes %s and names it exactly as it was sent', async (_name, stored, sent) => {
    query.mockResolvedValue([{ address: stored }]);
    const answer = await askProof(await start(), { address: sent });
    expect(answer.status).toBe(200);
    expect(signerOf(answer.body.signature, `${MESSAGE}${sent}`)).toBe(signer);
  });

  it.each([
    ['a base58 address in another letter case', LEGACY, LEGACY.toLowerCase()],
    ['a bech32 address in mixed case', ADDRESS, `BC1${ADDRESS.slice(3)}`],
    ['another address', ADDRESS, p2wpkh(2, MAINNET_PARAMS)],
  ])('refuses %s', async (_name, stored, sent) => {
    query.mockResolvedValue([{ address: stored }]);
    expect(await askProof(await start(), { address: sent })).toMatchObject({
      status: 404,
      cache: 'no-store',
      body: { statusCode: 404, code: 'DfxProofAddressUnknown', message: 'DfxProofAddressUnknown' },
    });
  });

  it('refuses a request without a live session before any other work', async () => {
    const baseUrl = await start();
    expect(await askProof(baseUrl, { address: ADDRESS }, '')).toMatchObject({
      status: 401,
      body: { code: 'SessionRequired' },
    });
    expect(await askProof(baseUrl, { address: ADDRESS }, 'ended')).toMatchObject({
      status: 401,
      body: { code: 'SessionInvalid' },
    });
    expect(query).not.toHaveBeenCalled();
  });

  it.each([{}, { address: 1 }, { address: '' }, { address: ` ${ADDRESS}` }, { address: 'a'.repeat(513) }])(
    'refuses the body %j',
    async (body) => {
      expect(await askProof(await start(), body)).toMatchObject({ status: 400, body: { code: 'BadRequest' } });
      expect(query).not.toHaveBeenCalled();
    },
  );

  it.each<[string, ProofConfig]>([
    ['no key', { key: undefined, message: MESSAGE }],
    ['a blank key', { key: '  ', message: MESSAGE }],
    ['no message', { key, message: undefined }],
    ['a blank message', { key, message: '  ' }],
  ])('answers 503 with %s', async (_name, config) => {
    expect(await askProof(await start(config), { address: ADDRESS })).toMatchObject({
      status: 503,
      body: { code: 'DfxProofNotConfigured' },
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('starts without the variables, and not with a value that is no such key, which the error never names', () => {
    const create = (value: string | undefined) => () =>
      new DfxProofService({} as DfxProofStore, configOf({ key: value, message: undefined }));
    expect(create(undefined)).not.toThrow();
    for (const value of ['not-a-key', `0x${key}`, '0'.repeat(64), 'f'.repeat(64)]) {
      expect(create(value)).toThrow(
        /^WALLET_DFX_PROOF_PRIVATE_KEY must be a secp256k1 private key as 64 lower-case hex digits$/,
      );
    }
  });

  it('answers 429 with Retry-After once the account used its budget, and leaves other accounts theirs', async () => {
    const baseUrl = await start();
    const limiter = (app as INestApplication).get(DfxProofLimiter);
    for (let count = 0; count < DFX_PROOFS_PER_HOUR; count += 1) {
      expect(limiter.take(ACCOUNT)).toBeUndefined();
    }
    const refused = await askProof(baseUrl, { address: ADDRESS });
    expect(refused).toMatchObject({ status: 429, body: { code: 'DfxProofRateLimited' } });
    expect(Number(refused.retryAfter)).toBeGreaterThan(0);
    expect(Number(refused.retryAfter)).toBeLessThanOrEqual(DFX_PROOF_WINDOW_MS / 1000);
    expect(query).not.toHaveBeenCalled();
    expect((await askProof(baseUrl, { address: ADDRESS }, 'two')).status).toBe(200);
  });
});
