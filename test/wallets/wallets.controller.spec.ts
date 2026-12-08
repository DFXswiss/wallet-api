import { Body, Controller, INestApplication, Param, Post, UseGuards } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuthenticatedRequest } from '../../src/auth/session.guard';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { PlaintextSecretGuard } from '../../src/wallets/plaintext-secret.guard';
import { WalletsController } from '../../src/wallets/wallets.controller';
import {
  WALLETS_READS_PER_HOUR,
  WALLETS_WINDOW_MS,
  WALLETS_WRITES_PER_HOUR,
  WalletsLimiter,
} from '../../src/wallets/wallets-limiter';
import { WalletsModule } from '../../src/wallets/wallets.module';
import { WalletsService } from '../../src/wallets/wallets.service';
import { MNEMONIC, WIF_MAIN, accountKey } from './fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f1';

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return `${(error as any).getStatus()} ${(error as any).getResponse().code}`;
  }
  throw new Error('Expected a refusal');
}

describe('wallet routes', () => {
  const calls: unknown[][] = [];
  const service = {
    list: async (...args: unknown[]) => (calls.push(['list', ...args]), { items: [] }),
    createAddressWallet: async (...args: unknown[]) => (calls.push(['address', ...args]), { id: 'a' }),
    createXpubWallet: async (...args: unknown[]) => (calls.push(['xpub', ...args]), { id: 'x' }),
    createPrivateKeyWallet: async (...args: unknown[]) => (calls.push(['key', ...args]), { id: 'k' }),
    addSlot: async (...args: unknown[]) => (calls.push(['addSlot', ...args]), { id: 's' }),
    removeSlot: async (...args: unknown[]) => void calls.push(['removeSlot', ...args]),
    remove: async (...args: unknown[]) => void calls.push(['remove', ...args]),
  } as unknown as WalletsService;
  const request = { walletAccountId: ACCOUNT } as AuthenticatedRequest;
  const headers: Record<string, string> = {};
  const response = { setHeader: (name: string, value: string) => (headers[name] = value) } as never;

  beforeEach(() => {
    calls.length = 0;
    for (const key of Object.keys(headers)) {
      delete headers[key];
    }
  });

  it('passes the session account, the path, and the body to the service', async () => {
    const controller = new WalletsController(service, new WalletsLimiter());
    await controller.list(request, response);
    await controller.createAddressWallet(request, { blockchain: 'b' } as never, response);
    await controller.createXpubWallet(request, { blockchain: 'b' } as never, response);
    await controller.createPrivateKeyWallet(request, { id: 'i' } as never, response);
    await controller.addSlot(request, 'i', { id: 's' } as never, response);
    await controller.removeSlot(request, 'i', 's', response);
    await controller.remove(request, 'i', response);
    expect(calls).toEqual([
      ['list', ACCOUNT],
      ['address', ACCOUNT, { blockchain: 'b' }],
      ['xpub', ACCOUNT, { blockchain: 'b' }],
      ['key', ACCOUNT, { id: 'i' }],
      ['addSlot', ACCOUNT, 'i', { id: 's' }],
      ['removeSlot', ACCOUNT, 'i', 's'],
      ['remove', ACCOUNT, 'i'],
    ]);
  });

  it('answers 429 WalletsRateLimited with Retry-After once an account used its budget', async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    try {
      const controller = new WalletsController(service, new WalletsLimiter());
      for (let n = 0; n < WALLETS_WRITES_PER_HOUR; n++) {
        await controller.remove(request, 'i', response);
      }
      jest.advanceTimersByTime(60_000);
      expect(await failure(controller.remove(request, 'i', response))).toBe('429 WalletsRateLimited');
      expect(headers['Retry-After']).toBe(String((WALLETS_WINDOW_MS - 60_000) / 1000));
      // Reads have a budget of their own.
      for (let n = 0; n < WALLETS_READS_PER_HOUR; n++) {
        await controller.list(request, response);
      }
      expect(await failure(Promise.resolve().then(() => controller.list(request, response)))).toBe(
        '429 WalletsRateLimited',
      );
      // Another account is not affected.
      await controller.list({ walletAccountId: 'other' } as AuthenticatedRequest, response);
    } finally {
      jest.useRealTimers();
    }
  });

  it('declares the module with its controller', () => {
    expect(Reflect.getMetadata('controllers', WalletsModule)).toEqual([WalletsController]);
  });
});

describe('PlaintextSecretGuard over HTTP', () => {
  const work = jest.fn((body: unknown) => ({ ok: true, body }));

  @Controller('wallet/secret-probe')
  @UseGuards(PlaintextSecretGuard)
  class ProbeController {
    @Post()
    plain(@Body() body: unknown) {
      return work(body);
    }

    @Post(':id/delete')
    remove(@Param('id') id: string) {
      return work(id);
    }
  }

  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ProbeController],
      providers: [PlaintextSecretGuard],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => work.mockClear());

  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${baseUrl}/v1/wallet/secret-probe${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  it.each([
    ['a WIF key in a field', { publicKey: WIF_MAIN }],
    ['an xprv', { extendedKey: accountKey('x', "m/84'/0'/0'").privateExtendedKey }],
    ['a mnemonic in a list', { addresses: [MNEMONIC] }],
    ['a field named like the password', { blockchain: 'Bitcoin', password: 'correct horse' }],
    ['a secret inside the ciphertext envelope', { payload: { ciphertext: 'Q'.repeat(64), mnemonic: MNEMONIC } }],
    [
      'an xprv with its origin',
      { extendedKey: `[01020304/84'/0'/0']${accountKey('x', "m/84'/0'/0'").privateExtendedKey}` },
    ],
  ])('refuses %s with 400 PlaintextSecretRefused before the route runs', async (_case, body) => {
    const answer = await post('', body);
    expect(answer).toEqual({
      status: 400,
      body: { statusCode: 400, code: 'PlaintextSecretRefused', message: 'PlaintextSecretRefused' },
    });
    expect(work).not.toHaveBeenCalled();
  });

  it('refuses a secret in a path parameter', async () => {
    expect((await post(`/${WIF_MAIN}/delete`, {})).status).toBe(400);
    expect(work).not.toHaveBeenCalled();
  });

  it('lets a body without secrets through, ciphertexts included', async () => {
    expect((await post('', { blockchain: 'Bitcoin', addresses: ['bc1q'] })).status).toBe(201);
    expect((await post('', { payload: { v: 1, ciphertext: 'Q'.repeat(64) } })).status).toBe(201);
    expect((await post('/00000000-0000-4000-8000-000000000001/delete', {})).status).toBe(201);
    expect(work).toHaveBeenCalledTimes(3);
  });
});
