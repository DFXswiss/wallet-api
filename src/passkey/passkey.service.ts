import { HttpException, Inject, Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager, IsNull, Not, QueryFailedError, Repository } from 'typeorm';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { ClientKeys } from '../common/client-key.service';
import { LockDeadline } from '../common/lock-deadline';
import { walletError } from '../common/wallet-error';
import { RelyingPartyService } from '../config/relying-party.service';
import { WalletFeatures } from '../config/wallet-features';
import { WalletLifetimes } from '../config/wallet-lifetimes';
import { EncryptedSecretStore } from '../encrypted-secret/encrypted-secret.store';
import { PasskeyChallenge, PasskeyChallengePurpose } from '../entities/passkey-challenge.entity';
import { PasskeyCredential } from '../entities/passkey-credential.entity';
import { SeedProtection, WalletAccount } from '../entities/wallet-account.entity';
import { END_ACCOUNT_SESSIONS_SQL, SessionService } from '../auth/session.service';
import {
  WEBAUTHN_VERIFIER,
  WebAuthnVerifier,
  hasPrfResults,
  readAuthenticatorAttachment,
  type PasskeyResponseLike,
} from './webauthn.verifier';
import {
  ConfirmationTarget,
  challengeConfirms,
  challengeLockTimeoutOf,
  confirmationChallenge,
} from './transaction-confirmation';

/**
 * Lifetime of a challenge. The WebAuthn timeout of 60 seconds is only a hint to the browser, and a platform passkey
 * sheet may stay open longer; five minutes leave room for that and for the finish request. The challenge of a transaction
 * confirmation has the lifetime of the deployment instead (`WalletLifetimes`, `transactionConfirmationSeconds`).
 */
export const CHALLENGE_TTL_SECONDS = 300;
/**
 * A challenge younger than this is never deleted to make room in a full pool: the WebAuthn timeout of 60 seconds plus
 * a margin. A slower ceremony, up to the challenge lifetime, can be displaced while the pool is full.
 */
export const MIN_EVICTABLE_CHALLENGE_AGE_SECONDS = 90;
/**
 * Table size of live register challenges of all clients together; a row is a few hundred bytes, so 10,000 rows stay
 * small. At this size a further begin replaces a challenge at least {@link MIN_EVICTABLE_CHALLENGE_AGE_SECONDS} old
 * (see `makeRoomInPool`); it is refused only when there is none. Register and authenticate have a pool each, so a
 * registration flood never touches login.
 */
export const MAX_LIVE_REGISTER_CHALLENGES = 10_000;
/** Table size of live authenticate challenges of all clients together, apart from registrations; as above. */
export const MAX_LIVE_AUTHENTICATE_CHALLENGES = 10_000;
/**
 * Register and authenticate begins per client bucket (an IPv4 address or an IPv6 /64) within the challenge lifetime,
 * checked before the pool of its purpose. One login or registration needs one begin, a retry a second. A begin counts
 * until its challenge would expire, also when a finish used the challenge or a full pool displaced it: removing a
 * challenge does not give the budget back, so a client cannot renew its budget as fast as the pool turns over
 * (`passkey_ceremony_begin`). The trade-off: everyone behind one IPv4 address (a carrier-grade NAT, a company NAT, a VPN
 * or relay exit) shares these 20 begins in 5 minutes, also for completed logins and registrations, so with no abuser at
 * all the 21st begin from that address within 5 minutes gets 429. The size of 20 per IPv4 address is a decision for
 * the owner.
 */
export const MAX_LIVE_CHALLENGES_PER_CLIENT = 20;
/**
 * Register and authenticate begins per network (an IPv4 /24 or an IPv6 /48) within the challenge lifetime, counted
 * like the client limit and checked after it.
 * A fixed-line subscriber or a site often holds a whole IPv6 /56 or /48 (256 or 65,536 /64 buckets), a hoster or a
 * botnet many addresses of one IPv4 /24; this keeps such a holder at 500 (25 clients at their limit). A mobile carrier
 * may hand addresses of one network to many unrelated devices; they then share these 500, so one of them needs 500
 * begins within 5 minutes to block the others of that network.
 */
export const MAX_LIVE_CHALLENGES_PER_NETWORK = 500;
/**
 * Live revoke challenges per session of a wallet account; one revocation needs one. A further begin of that session
 * replaces its oldest one; it is refused only when it comes from another client or network than the rows it replaces
 * and the account is at its limit there (below), so a session cannot move its rows to grow the account past those
 * limits. Sessions do not share them, so whoever holds one session (also a stolen one) can never take the owner's other
 * session's revocations. This alone does not bound the table: every login makes a new session, so the rows one account
 * may add are limited below.
 */
export const MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION = 5;
/**
 * Live revoke challenges of one wallet account per client bucket (an IPv4 address or an IPv6 /64; all begins without a
 * public client address share one bucket). Checked when a begin adds a row to a bucket: when its session holds fewer
 * than {@link MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION}, or when it replaces rows of another client or network. Only the
 * account's own rows count, so no other account can use up an owner's revocations, and an account without a live
 * revoke challenge is never refused. 20 are four sessions at their limit: one stolen session holds at most 5 of them.
 * There is no global revoke cap, which accounts of one attacker could fill for everyone, and no total: the rows of all
 * accounts grow with the number of accounts. The `register/finish` limits only slow down how fast a client or network
 * creates accounts (a rate per instance, not a total), and a finish without a public client address is not limited.
 */
export const MAX_LIVE_REVOKE_CHALLENGES_PER_CLIENT = 20;
/** Live revoke challenges of one wallet account per network (an IPv4 /24 or an IPv6 /48), after the client limit. */
export const MAX_LIVE_REVOKE_CHALLENGES_PER_NETWORK = 100;
const POOL_SIZES: Record<'register' | 'authenticate', number> = {
  register: MAX_LIVE_REGISTER_CHALLENGES,
  authenticate: MAX_LIVE_AUTHENTICATE_CHALLENGES,
};
const CHALLENGE_ADVISORY_LOCK = '481201001';
/**
 * How long a begin waits for the challenge lock (and any row lock in its transaction) before it answers 503
 * `ChallengeLockBusy`. The work under the lock takes a few milliseconds; without a bound, a held or slow lock would keep
 * every waiting begin on a pooled database connection and so block the other routes of the instance.
 */
export const CHALLENGE_LOCK_TIMEOUT_MS = 2_000;
/** `Retry-After` of 503 `ChallengeLockBusy`, in seconds. */
export const CHALLENGE_RETRY_AFTER_SECONDS = 2;
/** SQLSTATE of a lock wait that ran past `lock_timeout`. */
const LOCK_NOT_AVAILABLE = '55P03';
/**
 * The bucket a ceremony counts in when its pool is full: its network, else its client, else no known client (null).
 * Index `IDX_passkey_challenge_pool` covers (purpose, this, expires_at).
 */
const POOL_BUCKET = 'COALESCE("client_network_key", "client_key")';
/**
 * Makes room for one challenge of purpose $1 at $2 for a requester in bucket $3 and returns the id it deleted, or no
 * row. It deletes the oldest challenge that expires at or before $4 (so is at least
 * {@link MIN_EVICTABLE_CHALLENGE_AGE_SECONDS} old) of one bucket that has such an old challenge: another bucket before
 * the requester's own, which is the last choice; among the others the one with the most live challenges of the
 * purpose, and on a tie the one with the smallest key. Keys are HMACs under the service's secret, so no client can
 * choose its place in that order. No row only when no live challenge of the purpose is that old.
 */
export const POOL_MAKE_ROOM_SQL = `
WITH "live" AS (
  SELECT "id", "expires_at", ${POOL_BUCKET} AS "bucket" FROM "passkey_challenge"
  WHERE "purpose" = $1 AND "expires_at" > $2
), "victim" AS (
  SELECT "bucket" FROM "live"
  GROUP BY "bucket"
  HAVING min("expires_at") <= $4
  ORDER BY ("bucket" IS NOT DISTINCT FROM $3::text) ASC, count(*) DESC, "bucket" ASC NULLS LAST
  LIMIT 1
), "evicted" AS (
  DELETE FROM "passkey_challenge" WHERE "id" = (
    SELECT "live"."id" FROM "live" JOIN "victim" ON "live"."bucket" IS NOT DISTINCT FROM "victim"."bucket"
    WHERE "live"."expires_at" <= $4
    ORDER BY "live"."expires_at" ASC, "live"."id" ASC
    LIMIT 1
  )
  RETURNING "id"
)
SELECT "id" FROM "evicted"`;
/**
 * Register and authenticate begins of one client key ($1) that stored a challenge within the challenge lifetime, so
 * whose record expires after $2: also those whose challenge a finish used or a full pool displaced since.
 */
export const CLIENT_BEGINS_SQL = `SELECT count(*)::int AS "n" FROM "passkey_ceremony_begin"
WHERE "client_key" = $1 AND "expires_at" > $2`;
/** As {@link CLIENT_BEGINS_SQL}, for one network key ($1). */
export const NETWORK_BEGINS_SQL = `SELECT count(*)::int AS "n" FROM "passkey_ceremony_begin"
WHERE "client_network_key" = $1 AND "expires_at" > $2`;
/**
 * Deletes the begin records that expired at or before $1 and records one begin of client key $2 and network key $3
 * that counts until $4, the expiry of its challenge.
 */
export const RECORD_BEGIN_SQL = `WITH "expired" AS (
  DELETE FROM "passkey_ceremony_begin" WHERE "expires_at" <= $1
)
INSERT INTO "passkey_ceremony_begin" ("client_key", "client_network_key", "expires_at") VALUES ($2, $3, $4)`;
/**
 * Seconds until a client ($1) and its network ($2), as of $3, are both below their limits of begins ($4, $5) again: the
 * time until the oldest unexpired begin record of each key that holds its limit expires (null when neither does, for
 * example after a race with the expiry).
 */
export const SIGN_IN_RETRY_SQL = `
WITH "client" AS (
  SELECT count(*) AS "n", min("expires_at") AS "oldest" FROM "passkey_ceremony_begin"
  WHERE "client_key" = $1 AND "expires_at" > $3
), "network" AS (
  SELECT count(*) AS "n", min("expires_at") AS "oldest" FROM "passkey_ceremony_begin"
  WHERE "client_network_key" = $2 AND "expires_at" > $3
)
SELECT ceil(extract(epoch FROM GREATEST(
  CASE WHEN "client"."n" >= $4 THEN "client"."oldest" END,
  CASE WHEN "network"."n" >= $5 THEN "network"."oldest" END
) - $3::timestamptz))::int AS "seconds"
FROM "client", "network"`;
/**
 * The purposes of a challenge of one session of an account: counted like a revoke challenge (per session, per account
 * and client, per account and network), each purpose apart. `confirm` is the passkey confirmation of one prepared
 * payment (feature `transactionPasskeyConfirmation`, README.md "Transaction confirmation"); `password-confirm` is the
 * transaction confirmation of an e-mail account (README.md, "E-mail login", "Transaction confirmation"), which stores no
 * WebAuthn challenge but the nonce and digest of the payment its device signs with its confirmation key;
 * `address-proof` is answered with the key of an address (README.md, "DFX sign-in statement").
 */
const ACCOUNT_CEREMONIES: ReadonlySet<PasskeyChallengePurpose> = new Set<PasskeyChallengePurpose>([
  'revoke',
  'step-up',
  'confirm',
  'password-confirm',
  'address-proof',
]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * A checked transaction confirmation that is not used up yet (`PasskeyService.verifyConfirmation`). `credentialId` is
 * the passkey that answered it: it must still be an active passkey of the account when the confirmation is used up.
 */
export type VerifiedConfirmation = {
  challengeId: string;
  challenge: string;
  walletAccountId: string;
  sessionKey: string;
  credentialId: string;
};

function uniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const record = error as { code?: unknown; driverError?: { code?: unknown } };
  return record.code === '23505' || record.driverError?.code === '23505';
}

function lockNotAvailable(error: unknown): boolean {
  return error instanceof QueryFailedError && (error.driverError as { code?: unknown }).code === LOCK_NOT_AVAILABLE;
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

/**
 * The `origin` of a ceremony response's client data, or undefined when it cannot be read. It only selects the relying
 * party to verify against (`RelyingPartyService.assertConfigured`); the verifier then checks it again with the
 * signature, so an unreadable or forged value selects nothing it could pass.
 */
export function clientDataOrigin(clientDataJSON: unknown): string | undefined {
  if (typeof clientDataJSON !== 'string') {
    return undefined;
  }
  try {
    const parsed = JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString('utf8')) as { origin?: unknown };
    return typeof parsed.origin === 'string' ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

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
    private readonly features: WalletFeatures,
    // Provided by WalletConfigModule; a service built without it gives a confirmation the lifetime of every challenge.
    @Optional() private readonly lifetimes?: WalletLifetimes,
  ) {}

  /** The lifetime of a challenge: that of the deployment for a transaction confirmation, of either kind of account. */
  private lifetimeSeconds(purpose: PasskeyChallengePurpose): number {
    return purpose === 'confirm' || purpose === 'password-confirm'
      ? (this.lifetimes?.seconds('transactionConfirmationSeconds') ?? CHALLENGE_TTL_SECONDS)
      : CHALLENGE_TTL_SECONDS;
  }

  /** `client` holds the per-client keys of the caller (`ClientKeyService`); null counts in the pool only. */
  async beginRegistration(client: ClientKeys | null, origin?: string): Promise<RegisterBeginResult> {
    const rp = this.relyingParty.assertConfigured(origin);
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

  /**
   * `beforeCreate` runs in the account transaction once the challenge is used and the account and its credential are
   * saved, so only for a finish that creates an account: not for one that loses its challenge to a simultaneous finish
   * (400) or registers a known credential (409). An error it throws rolls the transaction back, so no account is
   * created and the challenge stays usable. The controller charges the network budget there.
   */
  async finishRegistration(
    body: unknown,
    beforeCreate: () => void = () => undefined,
    seedProtection: SeedProtection = 'prf',
  ): Promise<{ token: string; accountId: string }> {
    const payload = (body ?? {}) as Record<string, unknown>;
    const response = payload.response as (RegistrationResponseJSON & PasskeyResponseLike) | undefined;
    const rp = this.relyingParty.assertConfigured(clientDataOrigin(response?.response?.clientDataJSON));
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
        // `prf` is the column's default; a password account stores its seed as ciphertext next (README, "Password
        // wallet").
        const account = manager.create(WalletAccount, seedProtection === 'password' ? { seedProtection } : {});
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
        // Last, so a finish that loses its challenge to a simultaneous one or registers a known credential throws
        // before it; an error of the hook rolls back the account and the deleted challenge.
        beforeCreate();
        return { token: await this.sessions.issue(account.id, manager), accountId: account.id };
      });
    } catch (error) {
      if (uniqueViolation(error)) {
        throw walletError(409, 'PasskeyCredentialAlreadyRegistered');
      }
      throw error;
    }
  }

  /** `client` holds the per-client keys of the caller (`ClientKeyService`); null counts in the pool only. */
  async beginAuthentication(
    credentialIdInput: unknown,
    client: ClientKeys | null,
    origin?: string,
  ): Promise<AuthenticateBeginResult> {
    const rp = this.relyingParty.assertConfigured(origin);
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

  /**
   * Counts a sign-in begin that stores no challenge (`POST /v1/wallet/email/prelogin`, README "E-mail login") against
   * the client and network budget of the register and authenticate begins: checked before the challenge lock, then
   * again under it, where it is recorded, exactly as {@link beginAuthentication} does; 429 `ChallengeRateLimited` once
   * the client or its network is at its limit, 503 `ChallengeLockBusy` when the lock is not free in time. Without a
   * public client address (null) nothing is counted, as for an authenticate begin, which then counts only in its pool.
   * Both refusals carry `retryAfter` in whole seconds (the e-mail routes send it in the body and as `Retry-After`): for
   * 429 the time until the oldest counted begin of the client or network at its limit leaves the window, for 503 2.
   */
  async takeSignInBegin(client: ClientKeys | null): Promise<void> {
    if (client === null) {
      return;
    }
    if (!client.key) {
      throw new Error('A sign-in begin needs a non-empty client key');
    }
    try {
      await this.checkCeremonyLimits(this.challenges, new Date(), client.key, client.networkKey);
      await this.dataSource.transaction(async (manager) => {
        await manager.query(`SELECT set_config('lock_timeout', $1, true)`, [`${CHALLENGE_LOCK_TIMEOUT_MS}ms`]);
        await manager.query('SELECT pg_advisory_xact_lock($1::bigint)', [CHALLENGE_ADVISORY_LOCK]);
        const now = new Date();
        const challenges = manager.withRepository(this.challenges);
        await this.checkCeremonyLimits(challenges, now, client.key, client.networkKey);
        await this.recordBegin(challenges, now, client.key, client.networkKey);
      });
    } catch (error) {
      if (lockNotAvailable(error)) {
        throw walletError(503, 'ChallengeLockBusy', { retryAfter: CHALLENGE_RETRY_AFTER_SECONDS });
      }
      if (
        error instanceof HttpException &&
        (error.getResponse() as { code?: unknown }).code === 'ChallengeRateLimited'
      ) {
        throw walletError(429, 'ChallengeRateLimited', { retryAfter: await this.signInRetryAfter(client) });
      }
      throw error;
    }
  }

  /**
   * Whole seconds (at least 1) until the client, or its network, is below its limit of begins again: until the oldest
   * counted begin of each one at its limit expires.
   */
  private async signInRetryAfter(client: ClientKeys): Promise<number> {
    const [row] = (await this.challenges.query(SIGN_IN_RETRY_SQL, [
      client.key,
      client.networkKey,
      new Date(),
      MAX_LIVE_CHALLENGES_PER_CLIENT,
      MAX_LIVE_CHALLENGES_PER_NETWORK,
    ])) as { seconds: number | null }[];
    return Math.max(1, row.seconds ?? 1);
  }

  async finishAuthentication(body: unknown): Promise<{ token: string; accountId: string }> {
    const payload = (body ?? {}) as Record<string, unknown>;
    const response = payload.response as (AuthenticationResponseJSON & PasskeyResponseLike) | undefined;
    const rp = this.relyingParty.assertConfigured(clientDataOrigin(response?.response?.clientDataJSON));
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
      return {
        token: await this.sessions.issue(credential.walletAccountId, manager),
        accountId: credential.walletAccountId,
      };
    });
  }

  /**
   * `sessionKey` names the caller's session (`SessionGuard`); its revoke challenges count apart from other sessions.
   * `client` holds the per-client keys of the caller (`ClientKeyService`); null (no public client address) counts in
   * the account's one bucket of begins without a client.
   */
  async beginRevocation(
    walletAccountId: string,
    sessionKey: string,
    client: ClientKeys | null,
    origin?: string,
  ): Promise<AuthenticateBeginResult> {
    return this.beginAccountCeremony('revoke', walletAccountId, sessionKey, client, origin);
  }

  /**
   * A step-up ceremony of a session (feature `passwordWallet`): a fresh assertion with user verification of an active
   * passkey of the account, before a change that could cost the user the wallet seed (`POST /v1/wallet/seed/password`).
   * Its challenge is bound to the account and the session and counts like a revoke challenge, under its own purpose.
   */
  async beginStepUp(
    walletAccountId: string,
    sessionKey: string,
    client: ClientKeys | null,
    origin?: string,
  ): Promise<AuthenticateBeginResult> {
    return this.beginAccountCeremony('step-up', walletAccountId, sessionKey, client, origin);
  }

  /**
   * Checks and uses up a step-up assertion (`{ challengeId, response }`): a challenge of {@link beginStepUp} of the same
   * account and session, answered by an active passkey of the account with user verification. Throws as the
   * revocation does (400 `ChallengeInvalid`, 400 `PrfResultsRefused`, 404 `PasskeyCredentialNotFound`, 401
   * `PasskeyCredentialRevoked`); returns once the challenge is used, so one assertion allows one change.
   */
  async verifyStepUp(walletAccountId: string, sessionKey: string, body: unknown): Promise<void> {
    const payload = (body ?? {}) as Record<string, unknown>;
    const response = payload.response as (AuthenticationResponseJSON & PasskeyResponseLike) | undefined;
    const rp = this.relyingParty.assertConfigured(clientDataOrigin(response?.response?.clientDataJSON));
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
    const challenge = await this.findUsableChallenge(response.response?.clientDataJSON, payload.challengeId, 'step-up');
    if (challenge.walletAccountId !== walletAccountId || challenge.sessionKey !== sessionKey) {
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
    await this.consumeChallenge(challenge.id);
  }

  /**
   * The begin of a transaction confirmation (feature `transactionPasskeyConfirmation`): a step-up ceremony of this
   * session whose challenge carries the digest of exactly one prepared payment (`target`, see
   * `transaction-confirmation.ts`). It counts like a revoke challenge, under its own purpose `confirm`. `expiresAt` is
   * the end of the challenge.
   */
  async beginConfirmation(
    walletAccountId: string,
    sessionKey: string,
    client: ClientKeys | null,
    target: ConfirmationTarget,
    origin?: string,
  ): Promise<AuthenticateBeginResult & { expiresAt: Date }> {
    return this.beginAccountCeremony(
      'confirm',
      walletAccountId,
      sessionKey,
      client,
      origin,
      confirmationChallenge(target),
      challengeLockTimeoutOf(target),
    );
  }

  /**
   * Checks a transaction confirmation (`{ challengeId, response }`) without using it up: a `confirm` challenge of
   * {@link beginConfirmation} of the same account and session that carries the digest of exactly `target`, answered by
   * an active passkey of the account with user verification, unused and unexpired. Every refusal is 400
   * `TransactionConfirmationInvalid` (PRF results included: they never reach this service). The caller uses the
   * challenge up in the transaction that queues the payment (`SpendTransaction.useConfirmation`), so a payment that is
   * refused afterwards keeps it, and one confirmation queues at most one payment.
   */
  async verifyConfirmation(
    walletAccountId: string,
    sessionKey: string,
    target: ConfirmationTarget,
    body: unknown,
  ): Promise<VerifiedConfirmation> {
    const invalid = () => walletError(400, 'TransactionConfirmationInvalid');
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw invalid();
    }
    const payload = body as Record<string, unknown>;
    const response = payload.response as (AuthenticationResponseJSON & PasskeyResponseLike) | undefined;
    if (!response || typeof response !== 'object' || typeof response.id !== 'string' || !response.response) {
      throw invalid();
    }
    if (hasPrfResults(response)) {
      throw invalid();
    }
    let rp: { rpId: string; origin: string };
    let challenge: PasskeyChallenge;
    try {
      rp = this.relyingParty.assertConfigured(clientDataOrigin(response.response?.clientDataJSON));
      challenge = await this.findUsableChallenge(response.response?.clientDataJSON, payload.challengeId, 'confirm');
    } catch {
      throw invalid();
    }
    if (
      challenge.walletAccountId !== walletAccountId ||
      challenge.sessionKey !== sessionKey ||
      !challengeConfirms(challenge.challenge, target)
    ) {
      throw invalid();
    }
    const credential = await this.credentials.findOneBy({ credentialId: response.id, walletAccountId });
    if (!credential || credential.revokedAt) {
      throw invalid();
    }
    try {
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
        throw invalid();
      }
    } catch {
      throw invalid();
    }
    return {
      challengeId: challenge.id,
      challenge: challenge.challenge,
      walletAccountId,
      sessionKey,
      credentialId: credential.credentialId,
    };
  }

  /**
   * Stores the challenge of a transaction confirmation of an e-mail account (`challenge`, base64url: a nonce and the
   * digest of the payment, `EmailConfirmations`) under the purpose `password-confirm`, bound to the account and the
   * session, for the lifetime of a transaction confirmation, with the limits of a revoke challenge under its own
   * purpose (429 `ChallengeRateLimited`, 503 `ChallengeLockBusy` once the lock was not free for `lockTimeoutMs`).
   * Answers its id. No passkey is involved: the account has none.
   */
  async storePasswordConfirmation(
    walletAccountId: string,
    sessionKey: string,
    client: ClientKeys | null,
    challenge: string,
    lockTimeoutMs?: number,
  ): Promise<string> {
    const stored = await this.storeChallenge(
      challenge,
      'password-confirm',
      walletAccountId,
      client,
      randomUUID(),
      sessionKey,
      lockTimeoutMs,
    );
    return stored.id;
  }

  /**
   * Stores a challenge the key of an address signs (`DfxProofService`) under the purpose `address-proof`, bound to the
   * account and the session, for 5 minutes, with the limits of a revoke challenge under its own purpose (429
   * `ChallengeRateLimited`, 503 `ChallengeLockBusy`). Answers when it expires.
   */
  async storeAddressProof(
    walletAccountId: string,
    sessionKey: string,
    client: ClientKeys | null,
    challenge: string,
  ): Promise<Date> {
    const stored = await this.storeChallenge(
      challenge,
      'address-proof',
      walletAccountId,
      client,
      randomUUID(),
      sessionKey,
    );
    return stored.expiresAt;
  }

  /** The begin of a ceremony of one session of an account (`revoke`, `step-up` or `confirm`). */
  private async beginAccountCeremony(
    purpose: 'revoke' | 'step-up' | 'confirm',
    walletAccountId: string,
    sessionKey: string,
    client: ClientKeys | null,
    origin?: string,
    challengeBytes?: Uint8Array<ArrayBuffer>,
    lockTimeoutMs?: number,
  ): Promise<AuthenticateBeginResult & { expiresAt: Date }> {
    const rp = this.relyingParty.assertConfigured(origin);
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
      ...(challengeBytes ? { challenge: challengeBytes } : {}),
    });
    const stored = await this.storeChallenge(
      options.challenge,
      purpose,
      walletAccountId,
      client,
      randomUUID(),
      sessionKey,
      lockTimeoutMs,
    );
    return { options, challengeId: stored.id, expiresAt: stored.expiresAt };
  }

  /**
   * Revokes the passkey that signs the revoke challenge. While the feature `lastPasskeyConfirmation` is on and no
   * other active passkey of the account would remain, the body must carry `confirmLast: true`; otherwise the answer
   * is 409 `LastCredential`, the passkey stays active and the challenge is used up (the client starts a new ceremony
   * with the confirmation). While the feature is off, the last passkey is revoked as any other. Revocations of one
   * account run one after the other (the account row is locked first), so two passkeys revoked at the same time
   * cannot both count the other one as remaining.
   */
  async finishRevocation(walletAccountId: string, body: unknown): Promise<{ revokedAt: string }> {
    const payload = (body ?? {}) as Record<string, unknown>;
    const lastNeedsConfirmation = this.features.isEnabled('lastPasskeyConfirmation') && payload.confirmLast !== true;
    const response = payload.response as (AuthenticationResponseJSON & PasskeyResponseLike) | undefined;
    const rp = this.relyingParty.assertConfigured(clientDataOrigin(response?.response?.clientDataJSON));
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
      if (remaining === 0 && lastNeedsConfirmation) {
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
      // The key slots of imported seeds wrapped for this passkey go with it (M-03 part B).
      await EncryptedSecretStore.removeSlotsOfCredential(manager, credential.id);
      const account = await manager.update(WalletAccount, { id: walletAccountId }, { sessionValidAfter: stampedAt });
      if (!account.affected) {
        throw walletError(401, 'SessionInvalid');
      }
      // Every session of the account ends with the revocation, by the database clock.
      await manager.query(END_ACCOUNT_SESSIONS_SQL, [walletAccountId]);
      return stampedAt;
    });
    if (!revokedAt) {
      throw walletError(409, 'LastCredential');
    }
    return { revokedAt: revokedAt.toISOString() };
  }

  /**
   * Whether the account has any passkey credential, active or revoked. An account that ever had a passkey is a passkey
   * account for the transaction confirmation (`TransactionConfirmations`), whatever else it has.
   */
  async hasAnyCredential(walletAccountId: string): Promise<boolean> {
    return (await this.credentials.findOneBy({ walletAccountId })) !== null;
  }

  // The passkeys of the account, newest first. `lastActive` marks the only active passkey of the account (M-05): the
  // app warns before it blocks that one and never counts the list itself. With two or more active passkeys, or none,
  // every row has `lastActive: false`.
  async listCredentials(walletAccountId: string) {
    const credentials = await this.credentials.find({
      where: { walletAccountId },
      order: { createdAt: 'DESC' },
    });
    const activeCount = credentials.filter((credential) => !credential.revokedAt).length;
    return credentials.map((credential) => ({
      id: credential.credentialId,
      backupEligible: credential.backupEligible,
      backedUp: credential.backedUp,
      revokedAt: credential.revokedAt?.toISOString() ?? null,
      createdAt: credential.createdAt.toISOString(),
      lastActive: !credential.revokedAt && activeCount === 1,
    }));
  }

  /**
   * Stores a challenge under one global advisory lock after deleting expired rows. A revoke challenge whose session
   * holds {@link MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION} live ones replaces the oldest of them; when it comes from the
   * client and network of the replaced rows it is never refused. Any other revoke challenge adds a row to its client
   * and network buckets and is refused with 429 `ChallengeRateLimited` once its own account holds
   * {@link MAX_LIVE_REVOKE_CHALLENGES_PER_CLIENT} live revoke challenges from its client (begins without a public
   * client address share one bucket) or {@link MAX_LIVE_REVOKE_CHALLENGES_PER_NETWORK} from its network. A register or
   * authenticate challenge is refused once its client made {@link MAX_LIVE_CHALLENGES_PER_CLIENT} begins within the
   * lifetime or its network {@link MAX_LIVE_CHALLENGES_PER_NETWORK} (without a public client address it skips both,
   * and is not recorded; `recordBegin`). When the pool of
   * its purpose is full, it replaces the oldest challenge that is at least
   * {@link MIN_EVICTABLE_CHALLENGE_AGE_SECONDS} old, of the heaviest other bucket that has one, else of its own bucket
   * (`makeRoomInPool`), and is refused with 429 `ChallengeRateLimited` when no challenge of the pool is that old;
   * register and authenticate each have their own pool, so filling one never touches the other.
   *
   * The client and network limits of a register or authenticate challenge are checked once more before the lock, so
   * a client at its limit answers 429 without taking a place in the lock queue. A lock that is not free within
   * {@link CHALLENGE_LOCK_TIMEOUT_MS} (for an EVM payment all its locks within `lockTimeoutMs`) answers 503
   * `ChallengeLockBusy`, and nothing is written.
   */
  private async storeChallenge(
    challenge: string,
    purpose: PasskeyChallengePurpose,
    walletAccountId: string | null,
    client: ClientKeys | null,
    id = randomUUID(),
    sessionKey: string | null = null,
    lockTimeoutMs?: number,
  ): Promise<PasskeyChallenge> {
    // A challenge of any other account purpose is counted like a revoke challenge, under its own purpose.
    const revoke = ACCOUNT_CEREMONIES.has(purpose);
    // A revocation is owned by its account and session; an unowned one would escape the per-session limit.
    if (revoke && (!walletAccountId || !sessionKey)) {
      throw new Error('A revoke challenge needs its wallet account and session');
    }
    if (client !== null && !client.key) {
      throw new Error(`A ${purpose} challenge needs a non-empty client key`);
    }
    const clientKey = client?.key ?? null;
    const clientNetworkKey = client?.networkKey ?? null;
    if (!revoke) {
      // Before the lock, so a client or network at its limit is refused without waiting in the lock queue on a pooled
      // connection. Unexpired begin records only, so a sweep does not change the answer; the check under the lock stays
      // authoritative, and the begin is recorded only under the lock.
      await this.checkCeremonyLimits(this.challenges, new Date(), clientKey, clientNetworkKey);
    }
    try {
      return await this.lockedStore(
        challenge,
        purpose,
        walletAccountId,
        clientKey,
        clientNetworkKey,
        id,
        sessionKey,
        lockTimeoutMs,
      );
    } catch (error) {
      if (lockNotAvailable(error)) {
        throw walletError(503, 'ChallengeLockBusy');
      }
      throw error;
    }
  }

  /**
   * The transaction of {@link storeChallenge}: waits at most {@link CHALLENGE_LOCK_TIMEOUT_MS} for each lock, or with
   * `lockTimeoutMs` that long for all of them together ({@link LockDeadline}).
   */
  private lockedStore(
    challenge: string,
    purpose: PasskeyChallengePurpose,
    walletAccountId: string | null,
    clientKey: string | null,
    clientNetworkKey: string | null,
    id: string,
    sessionKey: string | null,
    lockTimeoutMs: number | undefined,
  ): Promise<PasskeyChallenge> {
    const revoke = ACCOUNT_CEREMONIES.has(purpose);
    return this.dataSource.transaction(async (manager) => {
      // A bound of its own holds for all waits together, which each statement below that can wait takes the rest of.
      const waits = lockTimeoutMs === undefined ? null : new LockDeadline(manager, lockTimeoutMs);
      await (waits?.next() ??
        manager.query(`SELECT set_config('lock_timeout', $1, true)`, [`${CHALLENGE_LOCK_TIMEOUT_MS}ms`]));
      await manager.query('SELECT pg_advisory_xact_lock($1::bigint)', [CHALLENGE_ADVISORY_LOCK]);
      const now = new Date();
      const challenges = manager.withRepository(this.challenges);
      // A cleanup: a row somebody holds is left to the next begin, so it waits for none of them.
      await challenges
        .createQueryBuilder()
        .delete()
        .from(PasskeyChallenge)
        .where('id IN (SELECT id FROM passkey_challenge WHERE expires_at <= :now FOR UPDATE SKIP LOCKED)', { now })
        .execute();
      await waits?.next();
      if (revoke) {
        const replaced = await this.evictOldestRevocations(
          challenges,
          now,
          walletAccountId as string,
          sessionKey as string,
          purpose,
        );
        // A replacement in the buckets of the rows it replaces adds nothing to any of them. One from another client or
        // network adds a row there, so it is checked like any begin that adds a row (the replaced rows no longer
        // count).
        const sameBuckets =
          replaced.length > 0 &&
          replaced.every((row) => row.clientKey === clientKey && row.clientNetworkKey === clientNetworkKey);
        if (!sameBuckets) {
          await this.checkRevokeLimits(
            challenges,
            now,
            walletAccountId as string,
            clientKey,
            clientNetworkKey,
            purpose,
          );
        }
      } else {
        await this.checkCeremonyLimits(challenges, now, clientKey, clientNetworkKey);
        await this.makeRoomInPool(
          challenges,
          now,
          purpose as 'register' | 'authenticate',
          clientNetworkKey ?? clientKey,
        );
        await this.recordBegin(challenges, now, clientKey, clientNetworkKey);
      }
      const record = challenges.create({
        id,
        challenge,
        purpose,
        walletAccountId,
        clientKey,
        clientNetworkKey,
        sessionKey: revoke ? sessionKey : null,
        expiresAt: new Date(now.getTime() + this.lifetimeSeconds(purpose) * 1000),
        usedAt: null,
      });
      await waits?.next();
      return challenges.save(record);
    });
  }

  /**
   * Deletes the oldest live revoke challenges of one session so that the next one keeps it at its limit, and answers
   * the deleted rows: none when the next one adds a row, else the rows it replaces. The caller checks the client and
   * network limits unless every replaced row is in the buckets of the next one.
   */
  private async evictOldestRevocations(
    challenges: Repository<PasskeyChallenge>,
    now: Date,
    walletAccountId: string,
    sessionKey: string,
    purpose: PasskeyChallengePurpose = 'revoke',
  ): Promise<PasskeyChallenge[]> {
    const own = await challenges
      .createQueryBuilder('challenge')
      .where('challenge.expires_at > :now', { now })
      .andWhere('challenge.purpose = :purpose', { purpose })
      .andWhere('challenge.wallet_account_id = :walletAccountId', { walletAccountId })
      .andWhere('challenge.session_key = :sessionKey', { sessionKey })
      .orderBy('challenge.expires_at', 'ASC')
      .addOrderBy('challenge.id', 'ASC')
      .getMany();
    const surplus = own.length - (MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION - 1);
    if (surplus <= 0) {
      return [];
    }
    const replaced = own.slice(0, surplus);
    await challenges.delete(replaced.map((row) => row.id));
    return replaced;
  }

  /**
   * Refuses a register or authenticate challenge whose client or network made its limit of begins within the
   * challenge lifetime ({@link CLIENT_BEGINS_SQL}); a used or displaced challenge still counts until it would expire.
   */
  private async checkCeremonyLimits(
    challenges: Repository<PasskeyChallenge>,
    now: Date,
    clientKey: string | null,
    clientNetworkKey: string | null,
  ): Promise<void> {
    const begins = async (sql: string, key: string) =>
      ((await challenges.query(sql, [key, now])) as { n: number }[])[0].n;
    if (clientKey && (await begins(CLIENT_BEGINS_SQL, clientKey)) >= MAX_LIVE_CHALLENGES_PER_CLIENT) {
      throw walletError(429, 'ChallengeRateLimited');
    }
    if (clientNetworkKey && (await begins(NETWORK_BEGINS_SQL, clientNetworkKey)) >= MAX_LIVE_CHALLENGES_PER_NETWORK) {
      throw walletError(429, 'ChallengeRateLimited');
    }
  }

  /**
   * Records a stored register or authenticate challenge of a known client for its limits, until the challenge would
   * expire, and deletes the expired records. Without a public client address nothing is recorded: such a begin skips
   * the client and network limits.
   */
  private async recordBegin(
    challenges: Repository<PasskeyChallenge>,
    now: Date,
    clientKey: string | null,
    clientNetworkKey: string | null,
  ): Promise<void> {
    if (!clientKey) {
      return;
    }
    const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_SECONDS * 1000);
    await challenges.query(RECORD_BEGIN_SQL, [now, clientKey, clientNetworkKey, expiresAt]);
  }

  /**
   * Refuses a revoke challenge that would add a row once its own account holds its limit of live revoke challenges
   * from the same client (or, without a public client address, from no known client) or the same network. Rows of
   * other accounts never count.
   */
  private async checkRevokeLimits(
    challenges: Repository<PasskeyChallenge>,
    now: Date,
    walletAccountId: string,
    clientKey: string | null,
    clientNetworkKey: string | null,
    purpose: PasskeyChallengePurpose = 'revoke',
  ): Promise<void> {
    const live = () =>
      challenges
        .createQueryBuilder('challenge')
        .where('challenge.expires_at > :now', { now })
        .andWhere('challenge.purpose = :purpose', { purpose })
        .andWhere('challenge.wallet_account_id = :walletAccountId', { walletAccountId });
    const own = clientKey
      ? live().andWhere('challenge.client_key = :clientKey', { clientKey })
      : live().andWhere('challenge.client_key IS NULL');
    if ((await own.getCount()) >= MAX_LIVE_REVOKE_CHALLENGES_PER_CLIENT) {
      throw walletError(429, 'ChallengeRateLimited');
    }
    if (clientNetworkKey) {
      const network = live().andWhere('challenge.client_network_key = :clientNetworkKey', { clientNetworkKey });
      if ((await network.getCount()) >= MAX_LIVE_REVOKE_CHALLENGES_PER_NETWORK) {
        throw walletError(429, 'ChallengeRateLimited');
      }
    }
  }

  /**
   * Keeps the pool of one purpose at its size. Below it only the live challenges of the purpose are counted. At it,
   * one challenge at least {@link MIN_EVICTABLE_CHALLENGE_AGE_SECONDS} old is deleted, as {@link POOL_MAKE_ROOM_SQL}
   * picks it: from the heaviest other bucket that has one (smallest key on a tie), else from the requester's own
   * (`bucket`: its network key, else client key, else null for no known client). Only when no live challenge of the
   * purpose is that old is the begin refused with 429.
   *
   * A challenge younger than 90 seconds is therefore never displaced; a slower ceremony, up to the 5-minute lifetime,
   * can be displaced while the pool is full. The residual: an attacker who keeps every one of the 10,000 challenges of
   * a pool younger than 90 seconds blocks new begins of that route while this lasts. That needs about 111 begins per
   * second, and the client and network limits count begins over the 5-minute lifetime whether or not their challenges
   * were used or displaced since: keeping it up needs at least 1,667 clients in 67 networks. An attacker with fewer can
   * keep the pool young for at most its begins per 5 minutes divided by 33,333 of the time, in stretches of 90 seconds
   * (525 clients in 21 networks: about 31 %, when all their begins come at once).
   *
   * Cost under the challenge lock: below a full pool the two indexed counts of begin records and the record of the
   * begin with the deletion of expired ones (about 0.01 ms each) and the count of the purpose's live rows (about 0.7 ms
   * at 9,000 rows on Postgres 16); a whole begin then takes about 3.1 ms on average, 0.6 ms more than without the begin
   * records. At a full pool the statement also groups the live rows by bucket (about 3.5 ms). The index
   * `IDX_passkey_challenge_pool` serves the pool statements once the table is larger than the pools.
   */
  private async makeRoomInPool(
    challenges: Repository<PasskeyChallenge>,
    now: Date,
    purpose: 'register' | 'authenticate',
    bucket: string | null,
  ): Promise<void> {
    const pool = challenges
      .createQueryBuilder('challenge')
      .where('challenge.expires_at > :now', { now })
      .andWhere('challenge.purpose = :purpose', { purpose });
    if ((await pool.getCount()) < POOL_SIZES[purpose]) {
      return;
    }
    const evictableUntil = new Date(
      now.getTime() + (CHALLENGE_TTL_SECONDS - MIN_EVICTABLE_CHALLENGE_AGE_SECONDS) * 1000,
    );
    const evicted = (await challenges.query(POOL_MAKE_ROOM_SQL, [purpose, now, bucket, evictableUntil])) as {
      id: string;
    }[];
    if (evicted.length === 0) {
      throw walletError(429, 'ChallengeRateLimited');
    }
  }

  private async findUsableChallenge(
    clientDataJSON: string | undefined,
    challengeId: unknown,
    purpose: PasskeyChallengePurpose,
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
