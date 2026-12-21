import { walletError } from '../common/wallet-error';

/** Anything that runs a query in the caller's transaction. */
export type ConfirmationRunner = { query(sql: string, parameters?: unknown[]): Promise<any> };

/**
 * A checked transaction confirmation that is not used up yet: a passkey assertion (`PasskeyService.verifyConfirmation`)
 * or the use of an e-mail account's confirmation (`TransactionConfirmations`).
 */
export type UsableConfirmation =
  | {
      challengeId: string;
      challenge: string;
      walletAccountId: string;
      sessionKey: string;
      credentialId: string;
    }
  | { kind: 'password'; walletAccountId: string; use(runner: ConfirmationRunner): Promise<void> };

/**
 * Uses up a checked transaction confirmation (feature `transactionPasskeyConfirmation`, `TransactionConfirmations`)
 * in the caller's database transaction `runner`, right before the payment it confirms is queued (Bitcoin and Ultra:
 * `SpendTransaction.useConfirmation`; the Waystone live submit of a stable address, README.md "Welcome grant") or the
 * Spark send it confirms is marked confirmed (`SparkStore.confirmSendWith`):
 * deletes its `confirm` challenge of the same account and session while it is unused and unexpired by the database
 * clock and the passkey that answered it is still an active passkey of the account (not revoked). The passkey's row is
 * read `FOR SHARE`: a revocation holds it `FOR UPDATE`, so a passkey revoked between the check and this statement
 * confirms nothing. 400 `TransactionConfirmationInvalid` when no such row is left (a parallel request used it, it
 * expired meanwhile, or its passkey was revoked); the error rolls the transaction back. Null (the feature is off)
 * changes nothing.
 *
 * The confirmation of an e-mail account (`use`) is used up by its provider in this same transaction, and only while the
 * account still has no passkey credential at all, so it never stands in for a passkey.
 */
export async function useTransactionConfirmation(
  runner: ConfirmationRunner,
  confirmation: UsableConfirmation | null,
): Promise<void> {
  if (confirmation === null) {
    return;
  }
  if ('use' in confirmation) {
    const [passkey] = await runner.query(`SELECT 1 FROM "passkey_credential" WHERE "wallet_account_id" = $1`, [
      confirmation.walletAccountId,
    ]);
    if (passkey) {
      throw walletError(400, 'TransactionConfirmationInvalid');
    }
    await confirmation.use(runner);
    return;
  }
  const [row] = await runner.query(
    `WITH "active" AS (
         SELECT 1 FROM "passkey_credential"
         WHERE "credential_id" = $5 AND "wallet_account_id" = $3 AND "revoked_at" IS NULL
         FOR SHARE
       ), "used" AS (
         DELETE FROM "passkey_challenge"
         WHERE "id" = $1 AND "purpose" = 'confirm' AND "challenge" = $2 AND "wallet_account_id" = $3
           AND "session_key" = $4 AND "used_at" IS NULL AND "expires_at" > clock_timestamp()
           AND EXISTS (SELECT 1 FROM "active")
         RETURNING "id"
       )
       SELECT count(*)::int AS "count" FROM "used"`,
    [
      confirmation.challengeId,
      confirmation.challenge,
      confirmation.walletAccountId,
      confirmation.sessionKey,
      confirmation.credentialId,
    ],
  );
  if (!row || row.count !== 1) {
    throw walletError(400, 'TransactionConfirmationInvalid');
  }
}
