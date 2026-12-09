import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { AuthenticatedRequest } from '../../src/auth/session.guard';
import { SlidingWindowLimiter } from '../../src/common/sliding-window-limiter';
import { ImportedSeedController } from '../../src/encrypted-secret/imported-seed.controller';
import {
  IMPORTED_SEED_READS_PER_HOUR,
  IMPORTED_SEED_WINDOW_MS,
  IMPORTED_SEED_WRITES_PER_HOUR,
  ImportedSeedLimiter,
} from '../../src/encrypted-secret/imported-seed-limiter';
import { ImportedSeedService } from '../../src/encrypted-secret/imported-seed.service';
import { EncryptedSecretModule } from '../../src/encrypted-secret/encrypted-secret.module';
import { WalletSeedController } from '../../src/encrypted-secret/wallet-seed.controller';
import { featuresWith } from '../wallet-features.fixtures';
import { failure } from './fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f1';

describe('imported-seed routes (M-03 part B)', () => {
  const calls: unknown[][] = [];
  const service = {
    list: async (...args: unknown[]) => (calls.push(['list', ...args]), { items: [] }),
    create: async (...args: unknown[]) => (calls.push(['create', ...args]), { id: 'x' }),
    addSlot: async (...args: unknown[]) => (calls.push(['addSlot', ...args]), { id: 's' }),
    remove: async (...args: unknown[]) => void calls.push(['remove', ...args]),
    removeSlot: async (...args: unknown[]) => void calls.push(['removeSlot', ...args]),
  } as unknown as ImportedSeedService;
  const request = { walletAccountId: ACCOUNT } as AuthenticatedRequest;
  const headers: Record<string, string> = {};
  const response = { setHeader: (name: string, value: string) => (headers[name] = value) } as never;

  beforeEach(() => {
    calls.length = 0;
    for (const key of Object.keys(headers)) {
      delete headers[key];
    }
  });

  const off = featuresWith({ passwordWallet: false });
  const on = featuresWith({ passwordWallet: true });

  it('passes the session account and the body to the service', async () => {
    const controller = new ImportedSeedController(service, new ImportedSeedLimiter(), off);
    await controller.list(request, response);
    await controller.create(request, { id: 'i' } as never, response);
    await controller.addSlot(request, 'i', { id: 's' } as never, response);
    await controller.remove(request, 'i', response);
    await controller.removeSlot(request, 'i', 's', response);
    expect(calls).toEqual([
      ['list', ACCOUNT],
      ['create', ACCOUNT, { id: 'i' }],
      ['addSlot', ACCOUNT, 'i', { id: 's' }],
      ['remove', ACCOUNT, 'i'],
      ['removeSlot', ACCOUNT, 'i', 's'],
    ]);
  });

  it('answers 429 with Retry-After once an account used its budget', async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    try {
      const controller = new ImportedSeedController(service, new ImportedSeedLimiter(), off);
      for (let n = 0; n < IMPORTED_SEED_WRITES_PER_HOUR; n++) {
        await controller.remove(request, 'i', response);
      }
      jest.advanceTimersByTime(60_000);
      expect(await failure(controller.remove(request, 'i', response))).toBe('429 ImportedSeedRateLimited');
      expect(headers['Retry-After']).toBe(String((IMPORTED_SEED_WINDOW_MS - 60_000) / 1000));
      // Reads have a budget of their own.
      for (let n = 0; n < IMPORTED_SEED_READS_PER_HOUR; n++) {
        await controller.list(request, response);
      }
      expect(await failure(Promise.resolve().then(() => controller.list(request, response)))).toBe(
        '429 ImportedSeedRateLimited',
      );
      // Another account is not affected.
      await controller.list({ walletAccountId: 'other' } as AuthenticatedRequest, response);
    } finally {
      jest.useRealTimers();
    }
  });

  it('refuses a plaintext secret in the raw body of a write while passwordWallet is on, and only then', async () => {
    const mnemonic = { ...request, body: { id: 'i', mnemonic: 'x' } } as AuthenticatedRequest;
    const phrase = { ...request, body: { v: 1, nonce: Array(12).fill('abandon').join(' ') } } as AuthenticatedRequest;
    const guarded = new ImportedSeedController(service, new ImportedSeedLimiter(), on);
    expect(await failure(Promise.resolve().then(() => guarded.create(mnemonic, { id: 'i' } as never, response)))).toBe(
      '400 PlaintextSecretRefused',
    );
    expect(
      await failure(Promise.resolve().then(() => guarded.addSlot(phrase, 'i', { id: 's' } as never, response))),
    ).toBe('400 PlaintextSecretRefused');
    expect(calls).toEqual([]);
    // Off: the routes behave as before the feature (the validation pipe drops the unknown field).
    const unguarded = new ImportedSeedController(service, new ImportedSeedLimiter(), off);
    await unguarded.create(mnemonic, { id: 'i' } as never, response);
    await unguarded.addSlot(phrase, 'i', { id: 's' } as never, response);
    // On, a clean body goes through.
    await guarded.create({ ...request, body: { id: 'i' } } as AuthenticatedRequest, { id: 'i' } as never, response);
    expect(calls.map((call) => call[0])).toEqual(['create', 'addSlot', 'create']);
  });

  it('declares the module with its controllers', () => {
    expect(Reflect.getMetadata('controllers', EncryptedSecretModule)).toEqual([
      ImportedSeedController,
      WalletSeedController,
    ]);
  });
});

describe('sliding window retry time', () => {
  it('is 0 below the limit and the time until the oldest counted event leaves the window', () => {
    let now = 0;
    const limiter = new SlidingWindowLimiter(2, 1000, 10, () => now);
    expect(limiter.retryAfterMs('a')).toBe(0);
    limiter.take('a');
    now = 300;
    limiter.take('a');
    // The event at 0 leaves the window at 1000.
    expect(limiter.retryAfterMs('a')).toBe(700);
    now = 500;
    expect(limiter.retryAfterMs('a')).toBe(500);
    now = 1001;
    expect(limiter.retryAfterMs('a')).toBe(0);
  });
});

/**
 * The service stores ciphertexts it must never be able to open (README, section "Imported seeds"): no source file
 * decrypts. AES-GCM decryption in Node needs `createDecipheriv` or WebCrypto's `subtle.decrypt`/`unwrapKey`; the
 * cipher libraries would have to be imported.
 *
 * The one file that decrypts is the sync service's box of the DFX history credential (README, section "DFX history"):
 * it opens only that format, sealed by wallet-api to the sync service's own key, and it reads no table; the keys of an
 * imported seed never reach the service, so it cannot open one.
 */
const DFX_CREDENTIAL_BOX = 'src/sync/dfx/credential-box.ts';

/**
 * The seal of the DFX history credential in wallet-api: it only encrypts, to the sync service's public X25519 key.
 * The seal derives the AES key with HKDF-SHA-256 from the X25519 shared secret of a fresh key pair, never from a
 * password, and the box uses that same step. The seal may contain exactly that one HKDF call and nothing else of the
 * forbidden list; the box may contain only AES-GCM deciphering of it. No password key derivation (Argon2, PBKDF2,
 * scrypt, WebCrypto `deriveKey`/`deriveBits`) anywhere.
 */
const DFX_CREDENTIAL_SEAL = 'src/dfx-history/credential-seal.ts';

describe('no decryption in the service', () => {
  const root = join(__dirname, '../..');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((entry) => {
      const path = join(dir, entry);
      return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
    });
  const sources = () =>
    files(join(root, 'src')).map((file) => ({
      path: file.slice(root.length + 1).replace(/\\/g, '/'),
      text: readFileSync(file, 'utf8'),
    }));

  /** AES-GCM decryption with Node's cipher: the one thing the box may do. */
  const DECIPHER = /createDecipher/;
  /** A call of a key derivation: the one thing the seal may do, once, for its HKDF step. */
  const KEY_DERIVATION_CALL = /\b(pbkdf2|scrypt|hkdf|argon2[a-z]*)(Sync)?\(/;
  const FORBIDDEN = [
    DECIPHER,
    /privateDecrypt/,
    /subtle\s*\.\s*(decrypt|unwrapKey|deriveKey|deriveBits)/,
    /@noble\/ciphers/,
    /node-forge|crypto-js|tweetnacl|libsodium|sjcl/,
    // No password key derivation either (the password wallet): it would only serve to guess a password.
    KEY_DERIVATION_CALL,
    /from\s+['"](argon2|hash-wasm|@noble\/hashes\/(argon2|pbkdf2|scrypt|hkdf))/,
    // The same libraries loaded with require() or a dynamic import().
    /(require|import)\s*\(\s*['"](argon2|hash-wasm|@noble\/hashes\/(argon2|pbkdf2|scrypt|hkdf))/,
  ];

  it('has no code that could open an encrypted secret', () => {
    const offenders = sources()
      .filter(({ text }) => FORBIDDEN.some((pattern) => pattern.test(text)))
      .map(({ path }) => path);
    expect(offenders).toEqual([DFX_CREDENTIAL_SEAL, DFX_CREDENTIAL_BOX]);
  });

  it('lets the DFX credential box only decipher, and the seal only its one HKDF step from an X25519 secret', () => {
    const seal = readFileSync(join(root, DFX_CREDENTIAL_SEAL), 'utf8');
    const box = readFileSync(join(root, DFX_CREDENTIAL_BOX), 'utf8');
    // the box: every pattern of the list but AES-GCM deciphering stays forbidden (no HKDF, no WebCrypto derivation)
    expect(FORBIDDEN.filter((pattern) => pattern !== DECIPHER && pattern.test(box))).toEqual([]);
    // the seal: nothing of the list but exactly one key derivation call, HKDF-SHA-256 over the X25519 shared secret
    expect(FORBIDDEN.filter((pattern) => pattern !== KEY_DERIVATION_CALL && pattern.test(seal))).toEqual([]);
    expect(seal.match(new RegExp(KEY_DERIVATION_CALL.source, 'g'))).toEqual(['hkdfSync(']);
    expect(seal).toMatch(/\bhkdfSync\('sha256', secret,/);
    // both take the key from an X25519 shared secret; the box uses the seal's HKDF step, `sealKey`
    for (const text of [seal, box]) {
      expect(text).toMatch(/\bdiffieHellman\(/);
    }
    expect(box).toMatch(/\bsealKey\(secret,/);
  });

  it('opens the DFX credential only in the sync service, never a table of secrets', () => {
    const box = readFileSync(join(root, DFX_CREDENTIAL_BOX), 'utf8');
    expect(box).not.toMatch(/encrypted_secret|SELECT|query\(/);
    const importers = sources()
      .filter(({ text }) => /credential-box['"]/.test(text))
      .map(({ path }) => path);
    expect(importers.every((path) => path.startsWith('src/sync/dfx/'))).toBe(true);
  });
});
