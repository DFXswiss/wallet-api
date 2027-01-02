import { KeyObject, generateKeyPairSync, verify } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { configureWalletApp } from '../../src/app-setup';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { walletError } from '../../src/common/wallet-error';
import { DfxProofController } from '../../src/dfx-proof/dfx-proof.controller';
import { DfxProofLimiter } from '../../src/dfx-proof/dfx-proof.limiter';
import { DfxProofService } from '../../src/dfx-proof/dfx-proof.service';
import { DfxProofStore } from '../../src/dfx-proof/dfx-proof.store';

/** A key pair as a deployment makes it: the private key for this service, the public one for the DFX API. */
export function proofKeys(): { privateKey: string; publicKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'), publicKey };
}

export const configOf = (privateKey: string | undefined) => ({ get: () => privateKey }) as unknown as ConfigService;

/** The route with its real guard, limiter, service and store behind the pipeline of production. */
export async function proofApp(options: {
  /** The account of each session token; any other token is no live session. */
  sessions: Record<string, string>;
  dataSource: unknown;
  privateKey: string | undefined;
}): Promise<{ app: INestApplication; baseUrl: string }> {
  const requireAccountId = async (token: string) => {
    if (!Object.hasOwn(options.sessions, token)) {
      throw walletError(401, 'SessionInvalid');
    }
    return options.sessions[token];
  };
  const moduleRef = await Test.createTestingModule({
    controllers: [DfxProofController],
    providers: [
      { provide: SessionAccountService, useValue: { requireAccountId } },
      { provide: DataSource, useValue: options.dataSource },
      { provide: ConfigService, useValue: configOf(options.privateKey) },
      DfxProofService,
      DfxProofStore,
      DfxProofLimiter,
      SessionGuard,
    ],
  }).compile();
  const app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
  configureWalletApp(app, 'loc', undefined);
  await app.listen(0, '127.0.0.1');
  return { app, baseUrl: (await app.getUrl()).replace('[::1]', '127.0.0.1') };
}

export async function askProof(baseUrl: string, body: unknown, token = 'one') {
  const response = await fetch(`${baseUrl}/v1/wallet/dfx-proof`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    cache: response.headers.get('cache-control'),
    retryAfter: response.headers.get('retry-after'),
    body: (await response.json()) as Record<string, any>,
  };
}

/** The header and the payload of a statement whose signature the public key verifies, as the DFX API reads it. */
export function readProof(proof: string, publicKey: KeyObject) {
  const [header, payload, signature, ...rest] = proof.split('.');
  expect(rest).toEqual([]);
  expect(verify(null, Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
  const read = (part: string) => Buffer.from(part, 'base64url').toString('utf8');
  return { header: read(header), payload: JSON.parse(read(payload)) as Record<string, unknown> };
}
