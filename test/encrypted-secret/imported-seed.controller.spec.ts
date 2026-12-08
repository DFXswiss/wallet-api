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

  it('passes the session account and the body to the service', async () => {
    const controller = new ImportedSeedController(service, new ImportedSeedLimiter());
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
      const controller = new ImportedSeedController(service, new ImportedSeedLimiter());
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

  it('declares the module with its controller and providers', () => {
    expect(Reflect.getMetadata('controllers', EncryptedSecretModule)).toEqual([ImportedSeedController]);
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

  it('has no code that could open an encrypted secret', () => {
    const forbidden = [
      /createDecipher/,
      /privateDecrypt/,
      /subtle\s*\.\s*(decrypt|unwrapKey|deriveKey|deriveBits)/,
      /@noble\/ciphers/,
      /node-forge|crypto-js|tweetnacl|libsodium|sjcl/,
    ];
    const offenders = sources()
      .filter(({ text }) => forbidden.some((pattern) => pattern.test(text)))
      .map(({ path }) => path);
    expect(offenders).toEqual([DFX_CREDENTIAL_BOX]);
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
