import { createHash } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { SessionGuard } from '../../src/auth/session.guard';
import { MAINNET_PARAMS, REGTEST_PARAMS, TESTNET_PARAMS } from '../../src/bitcoin/bitcoin-network';
import { walletError } from '../../src/common/wallet-error';
import { addressSigning } from '../../src/dfx-proof/address-signature';
import { DfxProofController } from '../../src/dfx-proof/dfx-proof.controller';
import {
  DFX_PROOF_REQUESTS_PER_HOUR,
  DFX_PROOF_WINDOW_MS,
  DfxProofLimiter,
} from '../../src/dfx-proof/dfx-proof.limiter';
import { DfxProofModule } from '../../src/dfx-proof/dfx-proof.module';
import { DfxProofService } from '../../src/dfx-proof/dfx-proof.service';
import { signPersonalMessage } from '../../src/dfx-proof/dfx-proof.signature';
import { DfxProofStore } from '../../src/dfx-proof/dfx-proof.store';
import { PasskeyService } from '../../src/passkey/passkey.service';
import { isIdentityProofMessage } from '../../src/sync/spark/sign-bridge';
import { p2pkh, p2shP2wpkh, p2tr, p2wpkh } from '../bitcoin-fixtures';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';
import { SignText, bitcoinKey, evmAddress, evmKey, sparkKey } from './address-keys.fixtures';
import {
  MESSAGE,
  ProofConfig,
  askChallenge,
  askProof,
  configOf,
  proofApp,
  proofKey,
  prove,
  signerOf,
} from './dfx-proof.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000e5';
const OTHER = '00000000-0000-4000-8000-0000000000e6';
const ADDRESS = p2wpkh(1, MAINNET_PARAMS);
const EVM = evmAddress(1);
const EXPIRES_AT = new Date('2030-01-01T00:05:00.000Z');
const UNUSED = { challenge: 'ab'.repeat(32), signature: 'signature' };
const INVALID = {
  status: 403,
  cache: 'no-store',
  body: { statusCode: 403, code: 'DfxProofInvalid', message: 'DfxProofInvalid' },
};

// Login signatures of packages/wallet/src/__tests__/fixtures/derivation-v1.json in DFXswiss/packages.
const LOGIN =
  'By_signing_this_message,_you_confirm_that_you_are_the_sole_owner_of_the_provided_Blockchain_address._Your_ID:_';
const VECTORS: [string, string, string, string][] = [
  [
    'P2WPKH on mainnet',
    'bc1qqk2fea3uc4egh7y4uwlrcvm5szefwncl7qmdeh',
    LOGIN,
    'J5MY97YSsx9ItVx4pvY6gGddzYiSn7SKFd++qxcL2bXCaphVoPGoFAG8sOFFb8NNCmUbBPpCqvbMK7/+VGoqXG8=',
  ],
  [
    'P2WPKH on a test network',
    'tb1qujdt2kky62tfu5nmjdzs0dx0suq9zhey6dgklq',
    `[dev]_${LOGIN}`,
    'KNgKZkwrugz4+sdMOTTukAW8wC/yp57TS927jm7jH2nFGQ6flx1edtr6dhi8E5R+7VL6tQZNt+lz7VPbR6Cd8cw=',
  ],
  [
    'EVM',
    '0xd82de0A6A49120ed9006B337EB6c9AfdE03DD37A',
    LOGIN,
    '0xc1f52708fe9c4de99fe58e423f49a0ad1e30954d0aaeed52f641a810637fe08f4d357e0631cd293ebd41ab29edfdde0046fd17074b3c035d90b04cd4ab3fc74f1c',
  ],
];

describe('the signature of an address key', () => {
  it.each(VECTORS)('is checked as the wallet makes it: %s', (_name, address, login, signature) => {
    const verify = (text: string, value: string) => addressSigning(address)?.verify(text, value);
    expect(verify(`${login}${address}`, signature)).toBe(true);
    expect(verify(`${login}${address}x`, signature)).toBe(false);
  });

  it('takes no other form of a signature', () => {
    const text = 'text';
    const bitcoin = bitcoinKey(1)(text);
    const bytes = Buffer.from(bitcoin, 'base64');
    const others = [27, 31, 35, 38, 43].map((header) => Buffer.from([header, ...bytes.subarray(1)]).toString('base64'));
    const evm = evmKey(1)(text);
    for (const value of [...others, bitcoin.slice(0, -1), `${bitcoin}=`, '', bytes.toString('hex'), evm]) {
      expect(addressSigning(ADDRESS)?.verify(text, value)).toBe(false);
    }
    // No curve point, and the same signature with the other s.
    const s = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n - BigInt(`0x${evm.slice(66, 130)}`);
    const flipped = `${evm.slice(0, 66)}${s.toString(16).padStart(64, '0')}${evm.endsWith('1b') ? '1c' : '1b'}`;
    for (const value of [evm.slice(2), `${evm.slice(0, -2)}00`, `0x${'00'.repeat(64)}1b`, flipped, bitcoin, '']) {
      expect(addressSigning(EVM)?.verify(text, value)).toBe(false);
    }
  });

  it.each([
    ['P2PKH', p2pkh(1, MAINNET_PARAMS)],
    ['P2SH-P2WPKH', p2shP2wpkh(1, MAINNET_PARAMS)],
    ['P2TR', p2tr(1, MAINNET_PARAMS)],
    ['a bech32 address with a wrong checksum', `${ADDRESS.slice(0, -1)}${ADDRESS.endsWith('q') ? 'p' : 'q'}`],
    ['any other text', 'an-address'],
  ])('is not checked for %s', (_name, address) => {
    expect(addressSigning(address)).toBeUndefined();
  });
});

describe('POST /v1/wallet/dfx-proof', () => {
  const { key, signer } = proofKey();
  let app: INestApplication | undefined;
  /** The candidates the database answers, and its live challenges with the account and session of each. */
  let stored: string[];
  let live: Map<string, string>;
  const query = jest.fn(async (sql: string, [first, second, third]: string[]) => {
    if (!sql.includes('DELETE FROM "passkey_challenge"')) {
      return stored.map((address) => ({ address }));
    }
    const taken = live.get(first) === `${second} ${third}` && live.delete(first);
    return [{ n: taken ? 1 : 0 }];
  });
  const storeAddressProof = jest.fn(async (account: string, session: string, _client: unknown, challenge: string) => {
    live.set(challenge, `${account} ${session}`);
    return EXPIRES_AT;
  });

  async function start(config: ProofConfig = { key, message: MESSAGE }): Promise<string> {
    const started = await proofApp({
      sessions: { one: ACCOUNT, again: ACCOUNT, two: OTHER },
      dataSource: { query },
      passkeys: { storeAddressProof },
      config,
    });
    app = started.app;
    return started.baseUrl;
  }

  beforeEach(() => {
    stored = [ADDRESS];
    live = new Map();
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('is a module of the service, behind the session and no switch', () => {
    expect(Reflect.getMetadata('controllers', DfxProofModule)).toEqual([DfxProofController]);
    expect(Reflect.getMetadata(GUARDS_METADATA, DfxProofController)).toEqual([SessionGuard]);
  });

  it('answers a challenge with the text the address key signs, bound to the account and the session', async () => {
    const answer = await askChallenge(await start(), { address: ADDRESS });
    expect(answer).toMatchObject({ status: 200, cache: 'no-store' });
    const { challenge } = answer.body;
    expect(challenge).toMatch(/^[0-9a-f]{64}$/);
    expect(answer.body).toEqual({
      challenge,
      message: `DFX wallet: prove address\npurpose: dfx-proof\naccount: ${ACCOUNT}\naddress: ${ADDRESS}\nchallenge: ${challenge}`,
      expiresAt: EXPIRES_AT.toISOString(),
    });
    const session = createHash('sha256').update('one').digest('hex');
    expect(storeAddressProof).toHaveBeenLastCalledWith(ACCOUNT, session, null, challenge);
  });

  it('answers only the signature of its key over the message and the address', async () => {
    const answer = await prove(await start(), ADDRESS, bitcoinKey(1));
    expect(answer).toMatchObject({ status: 200, cache: 'no-store' });
    expect(Object.keys(answer.body)).toEqual(['signature']);
    expect(signerOf(answer.body.signature, `${MESSAGE}${ADDRESS}`)).toBe(signer);
  });

  it('signs as personal_sign does', () => {
    // The example of web3.eth.accounts.sign in the web3.js documentation.
    expect(signPersonalMessage('Some data', '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318')).toBe(
      '0xb91467e570a6466aa9e9876cbcd013baba02900b8979d43fe208a4a4f339f5fd' +
        '6007e74cd82e037b800186422fc2da167c747ef045e5d18a5f5d4300f8e1a0291c',
    );
  });

  it('takes the message exactly as it is configured', async () => {
    const message = ' Message with white space around: ';
    const answer = await prove(await start({ key, message }), ADDRESS, bitcoinKey(1));
    expect(signerOf(answer.body.signature, `${message}${ADDRESS}`)).toBe(signer);
  });

  it.each<[string, string, string, SignText]>([
    ['an EVM address in another letter case', EVM, `0x${EVM.slice(2).toUpperCase()}`, evmKey(1)],
    ['an upper case bech32 address', ADDRESS, ADDRESS.toUpperCase(), bitcoinKey(1)],
    ['a bech32 address stored in upper case', ADDRESS.toUpperCase(), ADDRESS, bitcoinKey(1)],
    ['an address of a test network', p2wpkh(2, TESTNET_PARAMS), p2wpkh(2, TESTNET_PARAMS), bitcoinKey(2)],
    ['an address of the local network', p2wpkh(2, REGTEST_PARAMS), p2wpkh(2, REGTEST_PARAMS), bitcoinKey(2)],
    ['a Spark address', VALID_SPARK_ADDRESS, VALID_SPARK_ADDRESS, sparkKey(1n)],
  ])('takes %s and names it exactly as it was sent', async (_name, known, sent, sign) => {
    stored = [known];
    const answer = await prove(await start(), sent, sign);
    expect(answer.status).toBe(200);
    expect(signerOf(answer.body.signature, `${MESSAGE}${sent}`)).toBe(signer);
  });

  it('gives the text of a Spark address the title the sync service forwards to no device', async () => {
    stored = [VALID_SPARK_ADDRESS];
    const { body } = await askChallenge(await start(), { address: VALID_SPARK_ADDRESS });
    expect(isIdentityProofMessage(new TextEncoder().encode(body.message))).toBe(true);
  });

  it.each([
    ['a bech32 address in mixed case', ADDRESS, `BC1${ADDRESS.slice(3)}`],
    ['another address', ADDRESS, p2wpkh(2, MAINNET_PARAMS)],
    ['a registered address whose signature is not checked here', p2pkh(1, MAINNET_PARAMS), p2pkh(1, MAINNET_PARAMS)],
  ])('refuses %s on both routes', async (_name, known, sent) => {
    stored = [known];
    const baseUrl = await start();
    for (const answer of [
      await askChallenge(baseUrl, { address: sent }),
      await askProof(baseUrl, { address: sent, ...UNUSED }),
    ]) {
      expect(answer).toMatchObject({
        status: 404,
        cache: 'no-store',
        body: { statusCode: 404, code: 'DfxProofAddressUnknown', message: 'DfxProofAddressUnknown' },
      });
    }
    expect(live.size).toBe(0);
  });

  it.each<[string, string, SignText]>([
    ['a signature of another Bitcoin key', ADDRESS, bitcoinKey(2)],
    ['a signature of another EVM key', EVM, evmKey(2)],
    ['a signature of another Spark key', VALID_SPARK_ADDRESS, sparkKey(2n)],
    ['a signature over another text', ADDRESS, (text) => bitcoinKey(1)(`${text}x`)],
    ['a text that is no signature', ADDRESS, () => 'signature'],
  ])('refuses %s, and the challenge is used up', async (_name, address, sign) => {
    stored = [address];
    expect(await prove(await start(), address, sign)).toMatchObject(INVALID);
    expect(live.size).toBe(0);
  });

  it('takes a challenge once, only in its session, and only for the address of its text', async () => {
    const second = p2wpkh(1, TESTNET_PARAMS);
    stored = [ADDRESS, second];
    const baseUrl = await start();
    const signed = async () => {
      const { body } = await askChallenge(baseUrl, { address: ADDRESS });
      return { address: ADDRESS, challenge: body.challenge, signature: bitcoinKey(1)(body.message) };
    };
    const body = await signed();
    expect(await askProof(baseUrl, body, 'two')).toMatchObject(INVALID);
    expect(await askProof(baseUrl, body, 'again')).toMatchObject(INVALID);
    expect((await askProof(baseUrl, body)).status).toBe(200);
    expect(await askProof(baseUrl, body)).toMatchObject(INVALID);
    // The same key, another address.
    expect(await askProof(baseUrl, { ...(await signed()), address: second })).toMatchObject(INVALID);
    // A challenge that was never issued.
    expect(await askProof(baseUrl, { ...(await signed()), challenge: UNUSED.challenge })).toMatchObject(INVALID);
  });

  it.each<[string, string, string, SignText]>([
    ['an EVM address in lower case', `0x${EVM.slice(2).toUpperCase()}`, EVM, evmKey(1)],
    ['an EVM address in upper case', EVM, `0x${EVM.slice(2).toUpperCase()}`, evmKey(1)],
    ['a bech32 address in upper case', ADDRESS, ADDRESS.toUpperCase(), bitcoinKey(1)],
    ['a bech32 address in lower case', ADDRESS.toUpperCase(), ADDRESS, bitcoinKey(1)],
  ])('refuses %s with the challenge of another spelling, which is used up', async (_name, first, sent, sign) => {
    stored = [first];
    const baseUrl = await start();
    const { body } = await askChallenge(baseUrl, { address: first });
    const text = body.message.replace(`address: ${first}\n`, `address: ${sent}\n`);
    expect(text).not.toBe(body.message);
    const answer = await askProof(baseUrl, { address: sent, challenge: body.challenge, signature: sign(text) });
    expect(answer).toMatchObject(INVALID);
    expect(live.size).toBe(0);
    // The signature is right for that spelling: with a challenge of its own it makes the statement.
    expect((await prove(baseUrl, sent, sign)).status).toBe(200);
  });

  it('refuses a request without a live session before any other work', async () => {
    const baseUrl = await start();
    for (const ask of [askChallenge, askProof]) {
      expect(await ask(baseUrl, { address: ADDRESS, ...UNUSED }, '')).toMatchObject({
        status: 401,
        body: { code: 'SessionRequired' },
      });
      expect(await ask(baseUrl, { address: ADDRESS, ...UNUSED }, 'ended')).toMatchObject({
        status: 401,
        body: { code: 'SessionInvalid' },
      });
    }
    expect(query).not.toHaveBeenCalled();
  });

  it.each([{}, { address: 1 }, { address: '' }, { address: ` ${ADDRESS}` }, { address: 'a'.repeat(513) }])(
    'refuses the address of the body %j',
    async (body) => {
      const baseUrl = await start();
      for (const ask of [askChallenge, askProof]) {
        expect(await ask(baseUrl, { ...UNUSED, ...body })).toMatchObject({ status: 400, body: { code: 'BadRequest' } });
      }
      expect(query).not.toHaveBeenCalled();
    },
  );

  it.each([
    { challenge: undefined },
    { challenge: 'ab' },
    { challenge: 'AB'.repeat(32) },
    { signature: undefined },
    { signature: '' },
    { signature: 1 },
    { signature: 'a'.repeat(513) },
  ])('refuses a statement with %j', async (part) => {
    expect(await askProof(await start(), { address: ADDRESS, ...UNUSED, ...part })).toMatchObject({
      status: 400,
      body: { code: 'BadRequest' },
    });
    expect(query).not.toHaveBeenCalled();
  });

  it.each<[string, ProofConfig]>([
    ['no key', { key: undefined, message: MESSAGE }],
    ['a blank key', { key: '  ', message: MESSAGE }],
    ['no message', { key, message: undefined }],
    ['a blank message', { key, message: '  ' }],
  ])('answers 503 with %s', async (_name, config) => {
    const baseUrl = await start(config);
    for (const ask of [askChallenge, askProof]) {
      expect(await ask(baseUrl, { address: ADDRESS, ...UNUSED })).toMatchObject({
        status: 503,
        body: { code: 'DfxProofNotConfigured' },
      });
    }
    expect(query).not.toHaveBeenCalled();
  });

  it('starts without the variables, and not with a value that is no such key, which the error never names', () => {
    const create = (value: string | undefined) => () =>
      new DfxProofService({} as DfxProofStore, {} as PasskeyService, configOf({ key: value, message: undefined }));
    expect(create(undefined)).not.toThrow();
    for (const value of ['not-a-key', `0x${key}`, '0'.repeat(64), 'f'.repeat(64)]) {
      expect(create(value)).toThrow(
        /^WALLET_DFX_PROOF_PRIVATE_KEY must be a secp256k1 private key as 64 lower-case hex digits$/,
      );
    }
  });

  it('passes on the refusals of the challenge store, with Retry-After while its lock is busy', async () => {
    const baseUrl = await start();
    storeAddressProof.mockRejectedValueOnce(walletError(429, 'ChallengeRateLimited'));
    expect(await askChallenge(baseUrl, { address: ADDRESS })).toMatchObject({
      status: 429,
      body: { code: 'ChallengeRateLimited' },
    });
    storeAddressProof.mockRejectedValueOnce(walletError(503, 'ChallengeLockBusy'));
    expect(await askChallenge(baseUrl, { address: ADDRESS })).toMatchObject({
      status: 503,
      retryAfter: '2',
      body: { code: 'ChallengeLockBusy' },
    });
  });

  it('answers 429 with Retry-After once the account used its budget, and leaves other accounts theirs', async () => {
    const baseUrl = await start();
    const limiter = (app as INestApplication).get(DfxProofLimiter);
    for (let count = 0; count < DFX_PROOF_REQUESTS_PER_HOUR; count += 1) {
      expect(limiter.take(ACCOUNT)).toBeUndefined();
    }
    for (const ask of [askChallenge, askProof]) {
      const refused = await ask(baseUrl, { address: ADDRESS, ...UNUSED });
      expect(refused).toMatchObject({ status: 429, body: { code: 'DfxProofRateLimited' } });
      expect(Number(refused.retryAfter)).toBeGreaterThan(0);
      expect(Number(refused.retryAfter)).toBeLessThanOrEqual(DFX_PROOF_WINDOW_MS / 1000);
    }
    expect(query).not.toHaveBeenCalled();
    expect((await prove(baseUrl, ADDRESS, bitcoinKey(1), 'two')).status).toBe(200);
  });
});
