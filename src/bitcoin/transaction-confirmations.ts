import { Inject, Injectable, Optional } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import { WalletFeatures } from '../config/wallet-features';
import { PasskeyService, VerifiedConfirmation } from '../passkey/passkey.service';
import { ConfirmationTarget } from '../passkey/transaction-confirmation';

export type { ConfirmationTarget, VerifiedConfirmation };

/** The provider token of {@link PasswordConfirmations} (README.md, "Transaction confirmation", "E-mail accounts"). */
export const PASSWORD_CONFIRMATIONS = Symbol('PASSWORD_CONFIRMATIONS');

/**
 * The confirmation of an e-mail account, which has no passkey (feature `emailPasswordLogin`, wallet-api#183). Its
 * provider reads the database: the request never says which kind its account is. Until a provider is registered every
 * account is checked as a passkey account.
 */
export interface PasswordConfirmations {
  /** True when the account signs in with e-mail and password (it has the e-mail login row of #183). */
  isPasswordAccount(walletAccountId: string): Promise<boolean>;
  /**
   * Checks `loginProof` (the device's HKDF of the Argon2id key of the entered password, as at the e-mail login) against
   * the account's stored verifier in constant time, under the failure throttle of the e-mail login (its 429 passes on);
   * false for a proof it cannot parse, counted as a failure.
   */
  verifyLoginProof(walletAccountId: string, loginProof: string): Promise<boolean>;
}

/** Longer than any login proof (32 bytes, base64url): the provider parses the format, this only bounds the work. */
const MAX_LOGIN_PROOF_LENGTH = 256;

/**
 * The server check of a transaction confirmation (feature `transactionPasskeyConfirmation`, README.md, "Transaction
 * confirmation"), the one check every route that queues a signed payment calls:
 *
 * 1. before the spend lock, through `BitcoinSendService.confirmationOrQueued`, `check(account, sessionKey, target,
 *    dto.confirmation)` (null while the feature is off; 403 `TransactionConfirmationRequired` without `confirmation`,
 *    400 `TransactionConfirmationInvalid` for one that is not a fresh, user-verified assertion of a passkey of this
 *    account for exactly `target` in this session; after such a refusal the payment's outgoing row is read again, and a
 *    payment an earlier attempt queued meanwhile is answered like a repeat);
 * 2. under the spend lock, right before `spend.queue(...)`, `await spend.useConfirmation(confirmed)`, which uses the
 *    challenge up in the same database transaction (400 `TransactionConfirmationInvalid` when a parallel submit used it
 *    first). A payment refused afterwards rolls that back, so its confirmation stays usable until it expires.
 *
 * An e-mail account (a {@link PasswordConfirmations} provider says so, and the account has never had a passkey)
 * confirms with `{ loginProof }` instead, checked against its verifier; it has no challenge to use up (null in step 2).
 * A passkey account is always checked as above, whatever the provider says.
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

  async check(
    walletAccountId: string,
    sessionKey: string | undefined,
    target: ConfirmationTarget,
    confirmation: unknown,
  ): Promise<VerifiedConfirmation | null> {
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
      const loginProof = (confirmation as { loginProof?: unknown }).loginProof;
      if (
        typeof loginProof !== 'string' ||
        loginProof.length === 0 ||
        loginProof.length > MAX_LOGIN_PROOF_LENGTH ||
        !(await (this.passwords as PasswordConfirmations).verifyLoginProof(walletAccountId, loginProof))
      ) {
        throw walletError(400, 'TransactionConfirmationInvalid');
      }
      return null;
    }
    return this.passkeys.verifyConfirmation(walletAccountId, sessionKey, target, confirmation);
  }

  /** An e-mail account: the provider says so and the account has never had a passkey. Never from the request. */
  private async isPasswordAccount(walletAccountId: string): Promise<boolean> {
    if (!this.passwords || !(await this.passwords.isPasswordAccount(walletAccountId))) {
      return false;
    }
    return !(await this.passkeys.hasAnyCredential(walletAccountId));
  }
}
