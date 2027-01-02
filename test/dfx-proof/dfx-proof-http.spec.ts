import { generateKeyPairSync } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { SessionGuard } from '../../src/auth/session.guard';
import { MAINNET_PARAMS } from '../../src/bitcoin/bitcoin-network';
import { DfxProofController } from '../../src/dfx-proof/dfx-proof.controller';
import { DFX_PROOFS_PER_HOUR, DFX_PROOF_WINDOW_MS, DfxProofLimiter } from '../../src/dfx-proof/dfx-proof.limiter';
import { DfxProofModule } from '../../src/dfx-proof/dfx-proof.module';
import { DfxProofService } from '../../src/dfx-proof/dfx-proof.service';
import { DfxProofStore } from '../../src/dfx-proof/dfx-proof.store';
import { p2pkh, p2wpkh } from '../bitcoin-fixtures';
import { askProof, configOf, proofApp, proofKeys, readProof } from './dfx-proof.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000e5';
const OTHER = '00000000-0000-4000-8000-0000000000e6';
const ADDRESS = p2wpkh(1, MAINNET_PARAMS);
const LEGACY = p2pkh(1, MAINNET_PARAMS);
const EVM = '0x52908400098527886E0F7030069857D2E4169EE7';

describe('POST /v1/wallet/dfx-proof', () => {
  const { privateKey, publicKey } = proofKeys();
  let app: INestApplication | undefined;
  /** The candidates the database answers. */
  const query = jest.fn();

  async function start(key: string | undefined = privateKey): Promise<string> {
    const started = await proofApp({
      sessions: { one: ACCOUNT, two: OTHER },
      dataSource: { query },
      privateKey: key,
    });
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

  it('answers a statement of exactly the agreed header and payload that the public key verifies', async () => {
    const baseUrl = await start();
    const before = Math.floor(Date.now() / 1000);
    const answer = await askProof(baseUrl, { address: ADDRESS });
    const after = Math.floor(Date.now() / 1000);

    expect(answer).toMatchObject({ status: 200, cache: 'no-store' });
    expect(Object.keys(answer.body).sort()).toEqual(['expiresAt', 'proof']);
    const { header, payload } = readProof(answer.body.proof, publicKey);
    expect(header).toBe('{"alg":"EdDSA","typ":"dfx-web-wallet-proof+jwt"}');
    const iat = payload.iat as number;
    expect(payload).toEqual({
      iss: 'dfx-wallet-api',
      aud: 'dfx-api',
      purpose: 'dfx-sign-in',
      address: ADDRESS,
      iat: expect.any(Number),
      exp: iat + 120,
      jti: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
    });
    expect(iat).toBeGreaterThanOrEqual(before);
    expect(iat).toBeLessThanOrEqual(after);
    expect(answer.body.expiresAt).toBe(new Date((iat + 120) * 1000).toISOString());

    const second = readProof((await askProof(baseUrl, { address: ADDRESS })).body.proof, publicKey);
    expect(second.payload.jti).not.toBe(payload.jti);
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
    expect(readProof(answer.body.proof, publicKey).payload.address).toBe(sent);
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

  it.each(['', '  '])('answers 503 while the key is not configured (%j)', async (key) => {
    expect(await askProof(await start(key), { address: ADDRESS })).toMatchObject({
      status: 503,
      body: { code: 'DfxProofNotConfigured' },
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('starts without the variable, and not with a value that is no such key, which the error never names', () => {
    const store = {} as DfxProofStore;
    expect(() => new DfxProofService(store, configOf(undefined))).not.toThrow();
    const x25519 = generateKeyPairSync('x25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
    for (const value of ['not-a-key', x25519]) {
      expect(() => new DfxProofService(store, configOf(value))).toThrow(
        /^WALLET_DFX_PROOF_PRIVATE_KEY must be an Ed25519 private key \(PKCS#8 DER\) in base64$/,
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
