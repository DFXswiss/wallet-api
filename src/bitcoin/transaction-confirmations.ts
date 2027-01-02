import { Inject, Injectable, Optional } from '@nestjs/common';
import { ClientKeys } from '../common/client-key.service';
import { walletError } from '../common/wallet-error';
import { WalletFeatures } from '../config/wallet-features';
import { AuthenticateBeginResult, PasskeyService, VerifiedConfirmation } from '../passkey/passkey.service';
import {
  BitcoinConfirmationTarget,
  ConfirmationTarget,
  SparkConfirmationTarget,
  challengeLockTimeoutOf,
  confirmationDigest,
} from '../passkey/transaction-confirmation';

export type { BitcoinConfirmationTarget, ConfirmationTarget, SparkConfirmationTarget, VerifiedConfirmation };

/**
 * The one injection token of the {@link PasswordConfirmations} provider (README.md, "Transaction confirmation",
 * "E-mail accounts"). Nest matches tokens by identity: the provider registers under exactly this constant, imported
 * from here, never under a symbol of its own.
 */
export const PASSWORD_CONFIRMATIONS = Symbol('PASSWORD_CONFIRMATIONS');

/** Anything that runs a query in the caller's transaction (the spend transaction that queues the payment). */
export type QueryRunnerLike = { query(sql: string, parameters?: unknown[]): Promise<unknown> };

/**
 * A checked, not yet used, confirmation of an e-mail account. The provider may carry more (its key, its challenge); it
 * gets the object back in {@link PasswordConfirmations.useConfirmation}.
 */
export type VerifiedPasswordConfirmation = {
  kind: 'password';
  challengeId: string;
  walletAccountId: string;
  sessionKey: string;
};

/**
 * The confirmation of an e-mail account, which has no passkey (feature `emailPasswordLogin`, wallet-api#183). The
 * provider owns everything that is specific to that form: the key and its storage, the algorithm, the signed message,
 * its challenge and purpose, and the throttle of wrong signatures. This service owns the rest: which prepared payment
 * is confirmed (`digest`, the digest of its blockchain, prepareId and txid), the account and session, when it is
 * checked, and that the confirmation is used up in the database transaction that queues the payment.
 */
export interface PasswordConfirmations {
  /**
   * True only for an account with e-mail login that has never had a passkey credential, decided from the database
   * (this service checks the second part again: {@link TransactionConfirmations}).
   */
  isPasswordAccount(walletAccountId: string): Promise<boolean>;
  /**
   * Issues the challenge of this payment (`digest`, 32 bytes) for this account and session: short-lived, single use.
   * `keyParameters`, when the provider answers them, go to the device with the challenge. `lockTimeoutMs`: the longest
   * wait for the lock of the challenges, when it is not that of every begin.
   */
  beginConfirmation(input: {
    accountId: string;
    sessionKey: string;
    client: ClientKeys | null;
    digest: Uint8Array;
    lockTimeoutMs?: number;
  }): Promise<{ challengeId: string; challenge: string; keyParameters?: Record<string, unknown> }>;
  /**
   * Checks the device's answer without using it up: an unused, unexpired challenge of this account and session that
   * carries exactly `digest`, and a signature over that challenge and `digest` under the account's stored public key;
   * a wrong signature counts in the failure throttle of the e-mail login. 400 `TransactionConfirmationInvalid` for
   * every refusal (429 `EmailLoginRateLimited` while the throttle holds).
   */
  verifyConfirmation(input: {
    accountId: string;
    sessionKey: string;
    challengeId: unknown;
    digest: Uint8Array;
    signature: unknown;
    client?: ClientKeys | null;
  }): Promise<VerifiedPasswordConfirmation>;
  /**
   * Uses the checked confirmation up in `runner`, the database transaction that queues the payment, so a payment
   * refused afterwards rolls the use back; 400 `TransactionConfirmationInvalid` when it is gone meanwhile.
   */
  useConfirmation(runner: QueryRunnerLike, confirmed: VerifiedPasswordConfirmation): Promise<void>;
}

/** A checked confirmation of an e-mail account, as the queue transaction uses it up (`SpendTransaction.useConfirmation`). */
export type PasswordConfirmationUse = {
  kind: 'password';
  walletAccountId: string;
  use(runner: QueryRunnerLike): Promise<void>;
};

/** What `check` answers: a passkey confirmation, the use of an e-mail confirmation, or null while the feature is off. */
export type CheckedConfirmation = VerifiedConfirmation | PasswordConfirmationUse;

/** `POST prepare/:prepareId/confirm/begin`: WebAuthn options for a passkey account, the provider's challenge else. */
export type ConfirmationBegin =
  | (AuthenticateBeginResult & { kind: 'passkey'; expiresAt: Date })
  | { kind: 'password'; challenge: string; challengeId: string; keyParameters?: Record<string, unknown> };

/**
 * The server check of a transaction confirmation (feature `transactionPasskeyConfirmation`, README.md, "Transaction
 * confirmation"), the one check every route that queues a signed payment calls:
 *
 * 1. before the spend lock, through `BitcoinSendService.confirmationOrQueued`, `check(account, sessionKey, target,
 *    dto.confirmation)` (null while the feature is off; 403 `TransactionConfirmationRequired` without `confirmation`,
 *    400 `TransactionConfirmationInvalid` for one that is not a fresh confirmation of this account for exactly `target`
 *    in this session; after such a refusal the payment's outgoing row is read again, and a payment an earlier attempt
 *    queued meanwhile is answered like a repeat: `if (checked.queued === true) return <answer of a repeat>;`, with
 *    `=== true`, because without strictNullChecks a truthiness test does not narrow the union, then
 *    `const confirmed = checked.confirmed;`);
 * 2. under the spend lock, right before `spend.queue(...)`, `await spend.useConfirmation(confirmed)`, which uses the
 *    challenge up in the same database transaction (400 `TransactionConfirmationInvalid` when a parallel submit used it
 *    first). A payment refused afterwards rolls that back, so its confirmation stays usable until it expires.
 *
 * A passkey account answers its challenge with a user-verified passkey assertion. An e-mail account (a
 * {@link PasswordConfirmations} provider says so, and the account has never had a passkey) answers the provider's
 * challenge for the same digest with the provider's signature. A passkey account is always checked with its assertion,
 * whatever the provider says.
 *
 * A submit that only repeats an already queued payment, or asks for its outcome, answers before step 1: a retry of a
 * signed payment whose outcome the client does not know needs no second ceremony.
 */
@Injectable()
export class TransactionConfirmations {
  constructor(
    private readonly features: WalletFeatures,
    private readonly passkeys: PasskeyService,
    @Optional() @Inject(PASSWORD_CONFIRMATIONS) private readonly passwords?: PasswordConfirmations,
  ) {}

  get required(): boolean {
    return this.features.isEnabled('transactionPasskeyConfirmation');
  }

  /** The begin of a confirmation of `target` in this session, in the form of the account's kind. */
  async begin(
    walletAccountId: string,
    sessionKey: string,
    client: ClientKeys | null,
    target: ConfirmationTarget,
    origin?: string,
  ): Promise<ConfirmationBegin> {
    if (await this.isPasswordAccount(walletAccountId)) {
      const lockTimeoutMs = challengeLockTimeoutOf(target);
      const begun = await (this.passwords as PasswordConfirmations).beginConfirmation({
        accountId: walletAccountId,
        sessionKey,
        client,
        digest: confirmationDigest(target),
        ...(lockTimeoutMs === undefined ? {} : { lockTimeoutMs }),
      });
      return { kind: 'password', ...begun };
    }
    const begun = await this.passkeys.beginConfirmation(walletAccountId, sessionKey, client, target, origin);
    return { kind: 'passkey', ...begun };
  }

  async check(
    walletAccountId: string,
    sessionKey: string | undefined,
    target: ConfirmationTarget,
    confirmation: unknown,
  ): Promise<CheckedConfirmation | null> {
    if (!this.required) {
      return null;
    }
    if (confirmation === undefined || confirmation === null) {
      throw walletError(403, 'TransactionConfirmationRequired');
    }
    if (!sessionKey) {
      throw walletError(400, 'TransactionConfirmationInvalid');
    }
    if (await this.isPasswordAccount(walletAccountId)) {
      return this.checkPassword(walletAccountId, sessionKey, target, confirmation);
    }
    return this.passkeys.verifyConfirmation(walletAccountId, sessionKey, target, confirmation);
  }

  /** The `{ challengeId, signature }` of an e-mail account; a passkey-shaped answer (`response`) is refused. */
  private async checkPassword(
    walletAccountId: string,
    sessionKey: string,
    target: ConfirmationTarget,
    confirmation: unknown,
  ): Promise<PasswordConfirmationUse> {
    const passwords = this.passwords as PasswordConfirmations;
    if (typeof confirmation !== 'object' || Array.isArray(confirmation)) {
      throw walletError(400, 'TransactionConfirmationInvalid');
    }
    const payload = confirmation as { challengeId?: unknown; signature?: unknown; response?: unknown };
    if (payload.response !== undefined) {
      throw walletError(400, 'TransactionConfirmationInvalid');
    }
    const confirmed = await passwords.verifyConfirmation({
      accountId: walletAccountId,
      sessionKey,
      challengeId: payload.challengeId,
      digest: confirmationDigest(target),
      signature: payload.signature,
    });
    if (confirmed.walletAccountId !== walletAccountId || confirmed.sessionKey !== sessionKey) {
      throw walletError(400, 'TransactionConfirmationInvalid');
    }
    return {
      kind: 'password',
      walletAccountId,
      use: (runner: QueryRunnerLike) => passwords.useConfirmation(runner, confirmed),
    };
  }

  /** An e-mail account: the provider says so and the account has never had a passkey. Never from the request. */
  private async isPasswordAccount(walletAccountId: string): Promise<boolean> {
    if (!this.passwords || !(await this.passwords.isPasswordAccount(walletAccountId))) {
      return false;
    }
    return !(await this.passkeys.hasAnyCredential(walletAccountId));
  }
}
