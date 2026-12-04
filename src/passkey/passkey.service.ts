import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager, IsNull, Not, Repository } from 'typeorm';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { ClientKeys } from '../common/client-key.service';
import { walletError } from '../common/wallet-error';
import { RelyingPartyService } from '../config/relying-party.service';
import { PasskeyChallenge } from '../entities/passkey-challenge.entity';
import { PasskeyCredential } from '../entities/passkey-credential.entity';
import { WalletAccount } from '../entities/wallet-account.entity';
import { SessionService } from '../auth/session.service';
import {
  WEBAUTHN_VERIFIER,
  WebAuthnVerifier,
  hasPrfResults,
  readAuthenticatorAttachment,
  type PasskeyResponseLike,
} from './webauthn.verifier';

export const CHALLENGE_TTL_SECONDS = 600;
/**
 * Last guard for the table size: live register and authenticate challenges of all clients together. Far above the
 * per-client limits, so that filling it needs many clients (500 IPv4 addresses or 20 IPv6 /48 networks); a row is a
 * few hundred bytes, so 10,000 rows stay small.
 */
export const MAX_LIVE_CHALLENGES = 10_000;
/** Last guard for the table size: live revoke challenges of all accounts together. */
export const MAX_LIVE_REVOKE_CHALLENGES = 1000;
/**
 * Live register and authenticate challenges per client bucket (an IPv4 address or an IPv6 /64), checked before the
 * global cap. One login or registration needs one begin, a retry a second; 20 within the 10-minute lifetime leaves room
 * for several people behind one NAT.
 */
export const MAX_LIVE_CHALLENGES_PER_CLIENT = 20;
/**
 * Live register and authenticate challenges per IPv6 /48 network, checked after the client limit. A fixed-line
 * subscriber or a site often holds a whole /56 or /48 (256 or 65,536 /64 buckets); this keeps such a holder at 500
 * (25 /64 clients at their limit). A mobile carrier may hand single /64s of one /48 to many unrelated devices; they
 * then share these 500, so one of them needs 500 begins within 10 minutes to block the others of that /48.
 */
export const MAX_LIVE_CHALLENGES_PER_NETWORK = 500;
/** Live revoke challenges per wallet account; one revocation needs one. */
export const MAX_LIVE_REVOKE_CHALLENGES_PER_ACCOUNT = 5;
const CHALLENGE_ADVISORY_LOCK = '481201001';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function uniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const record = error as { code?: unknown; driverError?: { code?: unknown } };
  return record.code === '23505' || record.driverError?.code === '23505';
}

function changedBackup(
  current: boolean | null | undefined,
  next: boolean | undefined,
): { backedUp: boolean } | undefined {
  if (typeof next !== 'boolean' || next === current) {
    return undefined;
  }
  return { backedUp: next };
}

export type RegisterBeginResult = {
  options: PublicKeyCredentialCreationOptionsJSON;
  challengeId: string;
  userHandle: string;
  rpId: string;
  rpName: string;
};

export type AuthenticateBeginResult = {
  options: PublicKeyCredentialRequestOptionsJSON;
  challengeId: string;
};

@Injectable()
export class PasskeyService {
  constructor(
    @InjectRepository(PasskeyCredential)
    private readonly credentials: Repository<PasskeyCredential>,
    @InjectRepository(PasskeyChallenge)
    private readonly challenges: Repository<PasskeyChallenge>,
    private readonly relyingParty: RelyingPartyService,
    private readonly sessions: SessionService,
    private readonly dataSource: DataSource,
    @Inject(WEBAUTHN_VERIFIER)
    private readonly verifier: WebAuthnVerifier,
  ) {}

  /** `client` holds the per-client keys of the caller (`ClientKeyService`); null counts against the global cap only. */
  async beginRegistration(client: ClientKeys | null): Promise<RegisterBeginResult> {
    const rp = this.relyingParty.assertConfigured();
    const challengeId = randomUUID();
    const userHandle = Buffer.from(challengeId, 'utf8').toString('base64url');
    const options = await generateRegistrationOptions({
      rpID: rp.rpId,
      rpName: 'DFX',
      userName: userHandle,
      userDisplayName: userHandle,
      userID: Buffer.from(challengeId, 'utf8'),
      attestationType: 'none',
      timeout: 60_000,
      supportedAlgorithmIDs: [-7, -257],
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'required',
        authenticatorAttachment: 'platform',
      },
      extensions: undefined,
    });
    const stored = await this.storeChallenge(options.challenge, 'register', null, client, challengeId);
    return { options, challengeId: stored.id, userHandle, rpId: rp.rpId, rpName: 'DFX' };
  }

  async finishRegistration(body: unknown): Promise<{ token: string; accountId: string }> {
    const rp = this.relyingParty.assertConfigured();
    const payload = (body ?? {}) as Record<string, unknown>;
    const response = payload.response as (RegistrationResponseJSON & PasskeyResponseLike) | undefined;
    const challengeId = payload.challengeId;
    if (!response || typeof response !== 'object' || !response.response) {
      throw walletError(400, 'ChallengeInvalid');
    }
    if (hasPrfResults(response)) {
      throw walletError(400, 'PrfResultsRefused');
    }
    if (readAuthenticatorAttachment(response) === 'cross-platform') {
      throw walletError(400, 'CrossDeviceRegistration');
    }
    const challenge = await this.findUsableChallenge(response.response?.clientDataJSON, challengeId, 'register');
    const userHandle = Buffer.from(challenge.id, 'utf8').toString('base64url');
    const verified = await this.verifier.verifyRegistration({
      response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpId,
    });
    if (!verified.verified || !verified.credentialId || !verified.publicKey) {
      throw walletError(400, 'ChallengeInvalid');
    }
    try {
      return await this.dataSource.transaction(async (manager) => {
        await this.deleteUsableChallenge(manager, challenge.id, new Date());
        const account = manager.create(WalletAccount, {});
        await manager.save(account);
        const credential = manager.create(PasskeyCredential, {
          walletAccountId: account.id,
          credentialId: verified.credentialId,
          publicKey: verified.publicKey,
          userHandle,
          backupEligible: verified.backupEligible,
          backedUp: verified.backedUp,
          aaguid: verified.aaguid ?? null,
          transports: JSON.stringify(verified.transports ?? []),
          revokedAt: null,
        });
        await manager.save(credential);
        return { token: this.sessions.issue(account.id), accountId: account.id };
      });
    } catch (error) {
      if (uniqueViolation(error)) {
        throw walletError(409, 'PasskeyCredentialAlreadyRegistered');
      }
      throw error;
    }
  }

  /** `client` holds the per-client keys of the caller (`ClientKeyService`); null counts against the global cap only. */
  async beginAuthentication(credentialIdInput: unknown, client: ClientKeys | null): Promise<AuthenticateBeginResult> {
    const rp = this.relyingParty.assertConfigured();
    let allowCredentials: { id: string; type: 'public-key'; transports?: any[] }[] | undefined;
    if (credentialIdInput !== undefined) {
      if (typeof credentialIdInput !== 'string' || credentialIdInput.length === 0) {
        throw walletError(404, 'PasskeyCredentialNotFound');
      }
      const credential = await this.credentials.findOneBy({ credentialId: credentialIdInput });
      if (!credential) {
        throw walletError(404, 'PasskeyCredentialNotFound');
      }
      if (credential.revokedAt) {
        throw walletError(401, 'PasskeyCredentialRevoked');
      }
      allowCredentials = [
        { id: credential.credentialId, type: 'public-key', transports: this.parseTransports(credential) },
      ];
    }
    const options = await generateAuthenticationOptions({
      rpID: rp.rpId,
      timeout: 60_000,
      userVerification: 'required',
      allowCredentials,
    });
    const stored = await this.storeChallenge(options.challenge, 'authenticate', null, client);
    return { options, challengeId: stored.id };
  }

  async finishAuthentication(body: unknown): Promise<{ token: string; accountId: string }> {
    const rp = this.relyingParty.assertConfigured();
    const payload = (body ?? {}) as Record<string, unknown>;
    const response = payload.response as (AuthenticationResponseJSON & PasskeyResponseLike) | undefined;
    const challengeId = payload.challengeId;
    if (!response || typeof response !== 'object' || typeof response.id !== 'string' || !response.response) {
      throw walletError(400, 'ChallengeInvalid');
    }
    if (hasPrfResults(response)) {
      throw walletError(400, 'PrfResultsRefused');
    }
    const credential = await this.credentials.findOneBy({ credentialId: response.id });
    if (!credential) {
      throw walletError(404, 'PasskeyCredentialNotFound');
    }
    if (credential.revokedAt) {
      throw walletError(401, 'PasskeyCredentialRevoked');
    }
    const challenge = await this.findUsableChallenge(response.response?.clientDataJSON, challengeId, 'authenticate');
    const verified = await this.verifier.verifyAuthentication({
      response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpId,
      credential: {
        id: credential.credentialId,
        publicKey: credential.publicKey,
        counter: 0,
        transports: this.parseTransports(credential),
      },
    });
    if (!verified.verified) {
      throw walletError(400, 'ChallengeInvalid');
    }
    return this.dataSource.transaction(async (manager) => {
      const fresh = await manager
        .createQueryBuilder(PasskeyCredential, 'credential')
        .setLock('pessimistic_write')
        .where('credential.id = :id', { id: credential.id })
        .getOne();
      if (!fresh || fresh.revokedAt) {
        throw walletError(401, 'PasskeyCredentialRevoked');
      }
      const backup = changedBackup(fresh.backedUp, verified.backedUp);
      if (backup) {
        await manager.update(PasskeyCredential, { id: fresh.id }, backup);
      }
      await this.deleteUsableChallenge(manager, challenge.id, new Date());
      return { token: this.sessions.issue(credential.walletAccountId), accountId: credential.walletAccountId };
    });
  }

  async beginRevocation(walletAccountId: string): Promise<AuthenticateBeginResult> {
    const rp = this.relyingParty.assertConfigured();
    const credentials = await this.credentials.findBy({ walletAccountId });
    const active = credentials.filter((credential) => !credential.revokedAt);
    if (active.length === 0) {
      throw walletError(404, 'PasskeyCredentialNotFound');
    }
    const options = await generateAuthenticationOptions({
      rpID: rp.rpId,
      timeout: 60_000,
      userVerification: 'required',
      allowCredentials: active.map((credential) => ({
        id: credential.credentialId,
        type: 'public-key' as const,
        transports: this.parseTransports(credential),
      })),
    });
    const stored = await this.storeChallenge(options.challenge, 'revoke', walletAccountId, null);
    return { options, challengeId: stored.id };
  }

  /**
   * Revokes the passkey that signs the revoke challenge. When no other active passkey of the account would remain,
   * the body must carry `confirmLast: true`; otherwise the answer is 409 `LastCredential`, the passkey stays active
   * and the challenge is used up (the client starts a new ceremony with the confirmation). Revocations of one account
   * run one after the other (the account row is locked first), so two passkeys revoked at the same time cannot both
   * count the other one as remaining.
   */
  async finishRevocation(walletAccountId: string, body: unknown): Promise<{ revokedAt: string }> {
    const rp = this.relyingParty.assertConfigured();
    const payload = (body ?? {}) as Record<string, unknown>;
    const confirmLast = payload.confirmLast === true;
    const response = payload.response as (AuthenticationResponseJSON & PasskeyResponseLike) | undefined;
    if (!response || typeof response !== 'object' || typeof response.id !== 'string' || !response.response) {
      throw walletError(400, 'ChallengeInvalid');
    }
    if (hasPrfResults(response)) {
      throw walletError(400, 'PrfResultsRefused');
    }
    const credential = await this.credentials.findOneBy({ credentialId: response.id, walletAccountId });
    if (!credential) {
      throw walletError(404, 'PasskeyCredentialNotFound');
    }
    if (credential.revokedAt) {
      throw walletError(401, 'PasskeyCredentialRevoked');
    }
    const challenge = await this.findUsableChallenge(response.response?.clientDataJSON, payload.challengeId, 'revoke');
    if (challenge.walletAccountId !== walletAccountId) {
      throw walletError(400, 'ChallengeInvalid');
    }
    const verified = await this.verifier.verifyAuthentication({
      response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpId,
      credential: {
        id: credential.credentialId,
        publicKey: credential.publicKey,
        counter: 0,
        transports: this.parseTransports(credential),
      },
    });
    if (!verified.verified) {
      throw walletError(400, 'ChallengeInvalid');
    }
    const revokedAt = await this.dataSource.transaction(async (manager) => {
      const owner = await manager
        .createQueryBuilder(WalletAccount, 'account')
        // FOR NO KEY UPDATE: serialises the revocations of this account without blocking inserts that reference it.
        .setLock('for_no_key_update')
        .where('account.id = :walletAccountId', { walletAccountId })
        .getOne();
      if (!owner) {
        throw walletError(401, 'SessionInvalid');
      }
      const fresh = await manager
        .createQueryBuilder(PasskeyCredential, 'credential')
        .setLock('pessimistic_write')
        .where('credential.id = :id', { id: credential.id })
        .andWhere('credential.wallet_account_id = :walletAccountId', { walletAccountId })
        .getOne();
      if (!fresh || fresh.walletAccountId !== walletAccountId) {
        throw walletError(404, 'PasskeyCredentialNotFound');
      }
      if (fresh.revokedAt) {
        throw walletError(401, 'PasskeyCredentialRevoked');
      }
      const remaining = await manager.count(PasskeyCredential, {
        where: { walletAccountId, revokedAt: IsNull(), id: Not(fresh.id) },
      });
      const stampedAt = this.currentTime();
      await this.deleteUsableChallenge(manager, challenge.id, stampedAt);
      if (remaining === 0 && !confirmLast) {
        // The refusal commits the deleted challenge: it does not hold one of the account's live revoke challenges.
        return null;
      }
      await manager.update(
        PasskeyCredential,
        { id: credential.id },
        {
          revokedAt: stampedAt,
          ...changedBackup(fresh.backedUp, verified.backedUp),
        },
      );
      const account = await manager.update(WalletAccount, { id: walletAccountId }, { sessionValidAfter: stampedAt });
      if (!account.affected) {
        throw walletError(401, 'SessionInvalid');
      }
      return stampedAt;
    });
    if (!revokedAt) {
      throw walletError(409, 'LastCredential');
    }
    return { revokedAt: revokedAt.toISOString() };
  }

  async listCredentials(walletAccountId: string) {
    const credentials = await this.credentials.find({
      where: { walletAccountId },
      order: { createdAt: 'DESC' },
    });
    return credentials.map((credential) => ({
      id: credential.credentialId,
      backupEligible: credential.backupEligible,
      backedUp: credential.backedUp,
      revokedAt: credential.revokedAt?.toISOString() ?? null,
      createdAt: credential.createdAt.toISOString(),
    }));
  }

  /**
   * Stores a challenge under one global advisory lock after deleting expired rows. A revoke challenge is refused with
   * 429 `ChallengeRateLimited` once its account has {@link MAX_LIVE_REVOKE_CHALLENGES_PER_ACCOUNT} live ones, a
   * register or authenticate challenge once its client has {@link MAX_LIVE_CHALLENGES_PER_CLIENT}, or its IPv6 /48
   * network {@link MAX_LIVE_CHALLENGES_PER_NETWORK}. A register or authenticate challenge without client keys (no
   * public client address is known) skips these two limits. Only then are the global caps checked, as the last guard
   * for the table size.
   */
  private async storeChallenge(
    challenge: string,
    purpose: 'register' | 'authenticate' | 'revoke',
    walletAccountId: string | null,
    client: ClientKeys | null,
    id = randomUUID(),
  ): Promise<PasskeyChallenge> {
    const revoke = purpose === 'revoke';
    // A revocation is owned by its account; an unowned one would escape the per-account limit.
    if (revoke && !walletAccountId) {
      throw new Error('A revoke challenge needs its wallet account');
    }
    if (!revoke && client !== null && !client.key) {
      throw new Error(`A ${purpose} challenge needs a non-empty client key`);
    }
    const clientKey = revoke ? null : (client?.key ?? null);
    const clientNetworkKey = revoke ? null : (client?.networkKey ?? null);
    return this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock($1::bigint)', [CHALLENGE_ADVISORY_LOCK]);
      const now = new Date();
      const challenges = manager.withRepository(this.challenges);
      await challenges
        .createQueryBuilder()
        .delete()
        .from(PasskeyChallenge)
        .where('expires_at <= :now', { now })
        .execute();
      const purposeClause = revoke ? 'challenge.purpose = :purpose' : 'challenge.purpose <> :purpose';
      const live = () =>
        challenges
          .createQueryBuilder('challenge')
          .where('challenge.expires_at > :now', { now })
          .andWhere(purposeClause, { purpose: 'revoke' });
      if (revoke || clientKey) {
        const own = revoke
          ? live().andWhere('challenge.wallet_account_id = :walletAccountId', { walletAccountId })
          : live().andWhere('challenge.client_key = :clientKey', { clientKey });
        const ownCap = revoke ? MAX_LIVE_REVOKE_CHALLENGES_PER_ACCOUNT : MAX_LIVE_CHALLENGES_PER_CLIENT;
        if ((await own.getCount()) >= ownCap) {
          throw walletError(429, 'ChallengeRateLimited');
        }
      }
      if (clientNetworkKey) {
        const network = live().andWhere('challenge.client_network_key = :clientNetworkKey', { clientNetworkKey });
        if ((await network.getCount()) >= MAX_LIVE_CHALLENGES_PER_NETWORK) {
          throw walletError(429, 'ChallengeRateLimited');
        }
      }
      const cap = revoke ? MAX_LIVE_REVOKE_CHALLENGES : MAX_LIVE_CHALLENGES;
      if ((await live().getCount()) >= cap) {
        throw walletError(429, 'ChallengeRateLimited');
      }
      const record = challenges.create({
        id,
        challenge,
        purpose,
        walletAccountId,
        clientKey,
        clientNetworkKey,
        expiresAt: new Date(now.getTime() + CHALLENGE_TTL_SECONDS * 1000),
        usedAt: null,
      });
      return challenges.save(record);
    });
  }

  private async findUsableChallenge(
    clientDataJSON: string | undefined,
    challengeId: unknown,
    purpose: 'register' | 'authenticate' | 'revoke',
  ): Promise<PasskeyChallenge> {
    let challengeFromClient: string | undefined;
    if (typeof clientDataJSON === 'string') {
      try {
        const parsed = JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString('utf8')) as { challenge?: unknown };
        if (typeof parsed.challenge === 'string') {
          challengeFromClient = parsed.challenge;
        }
      } catch {
        throw walletError(400, 'ChallengeInvalid');
      }
    }
    let challenge: PasskeyChallenge | null = null;
    if (typeof challengeId === 'string' && UUID_PATTERN.test(challengeId)) {
      challenge = await this.challenges.findOneBy({ id: challengeId });
    }
    if (!challenge && challengeFromClient) {
      challenge = await this.challenges.findOneBy({ challenge: challengeFromClient });
      if (!challenge) {
        throw walletError(400, 'ChallengeInvalid');
      }
    }
    if (
      !challenge ||
      challenge.purpose !== purpose ||
      challenge.usedAt ||
      challenge.expiresAt.getTime() <= Date.now()
    ) {
      throw walletError(400, 'ChallengeInvalid');
    }
    if (challengeFromClient && challengeFromClient !== challenge.challenge) {
      throw walletError(400, 'ChallengeInvalid');
    }
    return challenge;
  }

  private parseTransports(credential: PasskeyCredential): any[] {
    try {
      const parsed = JSON.parse(credential.transports);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private currentTime(): Date {
    return new Date();
  }

  private async consumeChallenge(challengeId: string): Promise<void> {
    await this.deleteUsableChallenge(this.challenges, challengeId, new Date());
  }

  private async deleteUsableChallenge(
    manager: EntityManager | Repository<PasskeyChallenge>,
    challengeId: string,
    now: Date,
  ): Promise<void> {
    const result = await manager
      .createQueryBuilder()
      .delete()
      .from(PasskeyChallenge)
      .where('id = :id', { id: challengeId })
      .andWhere('used_at IS NULL')
      .andWhere('expires_at > :now', { now })
      .execute();
    if (!result.affected) {
      throw walletError(400, 'ChallengeInvalid');
    }
  }
}
