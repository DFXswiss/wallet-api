import { Injectable } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import { WalletFeatures } from '../config/wallet-features';
import { PasskeyService, VerifiedConfirmation } from '../passkey/passkey.service';
import { ConfirmationTarget } from '../passkey/transaction-confirmation';

export type { ConfirmationTarget, VerifiedConfirmation };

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
 * A submit that only repeats an already queued payment, or asks for its outcome, answers before step 1: a retry of a
 * signed payment whose outcome the client does not know needs no second ceremony.
 */
@Injectable()
export class TransactionConfirmations {
  constructor(
    private readonly features: WalletFeatures,
    private readonly passkeys: PasskeyService,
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
    return this.passkeys.verifyConfirmation(walletAccountId, sessionKey, target, confirmation);
  }
}
