import { randomBytes } from 'node:crypto';
import { secp256k1 } from '@noble/curves/secp256k1';
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { addressOf } from '../../simulators/evm/transaction';
import { configureWalletApp } from '../../src/app-setup';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { ClientKeyService } from '../../src/common/client-key.service';
import { walletError } from '../../src/common/wallet-error';
import { DfxProofController } from '../../src/dfx-proof/dfx-proof.controller';
import { DfxProofLimiter } from '../../src/dfx-proof/dfx-proof.limiter';
import { DfxProofService } from '../../src/dfx-proof/dfx-proof.service';
import { personalMessageDigest } from '../../src/dfx-proof/dfx-proof.signature';
import { DfxProofStore } from '../../src/dfx-proof/dfx-proof.store';
import { PasskeyService } from '../../src/passkey/passkey.service';
import { SignText } from './address-keys.fixtures';

/** What a deployment configures; undefined is a variable that is not set. */
export type ProofConfig = { key: string | undefined; message: string | undefined };

export const MESSAGE = 'Test_message_of_the_statement:_';

/** A key as a deployment makes it, and its EVM address, which the DFX API knows. */
export function proofKey(): { key: string; signer: string } {
  const key = randomBytes(32).toString('hex');
  return { key, signer: addressOf(secp256k1.getPublicKey(key, false)) };
}

export const configOf = ({ key, message }: ProofConfig) => {
  const values: Record<string, string | undefined> = {
    WALLET_DFX_PROOF_PRIVATE_KEY: key,
    WALLET_DFX_PROOF_MESSAGE: message,
  };
  return { get: (name: string) => values[name] } as unknown as ConfigService;
};

/** The two routes with their real guard, limiter, service and store behind the pipeline of production. */
export async function proofApp(options: {
  /** The account of each session token; any other token is no live session. */
  sessions: Record<string, string>;
  dataSource: unknown;
  passkeys: Pick<PasskeyService, 'storeAddressProof'>;
  config: ProofConfig;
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
      { provide: ConfigService, useValue: configOf(options.config) },
      { provide: PasskeyService, useValue: options.passkeys },
      { provide: ClientKeyService, useValue: { keysOf: () => null } },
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

export const askProof = (baseUrl: string, body: unknown, token = 'one') => ask(baseUrl, '', body, token);

export const askChallenge = (baseUrl: string, body: unknown, token = 'one') => ask(baseUrl, '/challenge', body, token);

/** Both requests of a sign-in: the challenge, and the statement with what `sign` answers; the first refusal of them. */
export async function prove(baseUrl: string, address: string, sign: SignText, token = 'one') {
  const issued = await askChallenge(baseUrl, { address }, token);
  if (issued.status !== 200) {
    return issued;
  }
  const { challenge, message } = issued.body;
  return askProof(baseUrl, { address, challenge, signature: sign(message) }, token);
}

async function ask(baseUrl: string, path: string, body: unknown, token: string) {
  const response = await fetch(`${baseUrl}/v1/wallet/dfx-proof${path}`, {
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

/** The EVM address whose key signed `text` with `personal_sign`, as the DFX API reads it. */
export function signerOf(signature: string, text: string): string {
  expect(signature).toMatch(/^0x[0-9a-f]{128}(1b|1c)$/);
  const recovery = parseInt(signature.slice(-2), 16) - 27;
  const publicKey = secp256k1.Signature.fromCompact(signature.slice(2, 130))
    .addRecoveryBit(recovery)
    .recoverPublicKey(personalMessageDigest(text));
  return addressOf(publicKey.toRawBytes(false));
}
