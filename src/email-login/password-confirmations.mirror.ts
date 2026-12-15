import type { ClientKeys } from '../common/client-key.service';

// REPLACE WHEN DFXswiss/wallet-api#176 IS ON DEVELOP: delete this file and import `PasswordConfirmations`,
// `VerifiedPasswordConfirmation` and `QueryRunnerLike` (and `PASSWORD_CONFIRMATIONS`) from
// `src/bitcoin/transaction-confirmations.ts` instead; then provide `{ provide: PASSWORD_CONFIRMATIONS, useExisting:
// EmailConfirmations }` from EmailLoginModule (exporting the token), import EmailLoginModule in BitcoinModule, and add
// the Postgres test over the whole service (README.md, "E-mail login", "Transaction confirmation").
//
// A type-only mirror of the frozen interface of #176 (`src/bitcoin/transaction-confirmations.ts` at 1e594fe8),
// identical in every signature. It holds no value and no token: a token of this pull request would never be injected.

/** Anything that runs a query in the caller's transaction (the spend transaction that queues the payment). */
export type QueryRunnerLike = { query(sql: string, parameters?: unknown[]): Promise<unknown> };

/** A checked, not yet used, confirmation of an e-mail account; the provider may carry more. */
export type VerifiedPasswordConfirmation = {
  kind: 'password';
  challengeId: string;
  walletAccountId: string;
  sessionKey: string;
};

/** The confirmation of an e-mail account, which has no passkey. */
export interface PasswordConfirmations {
  isPasswordAccount(walletAccountId: string): Promise<boolean>;
  beginConfirmation(input: {
    accountId: string;
    sessionKey: string;
    client: ClientKeys | null;
    digest: Uint8Array;
  }): Promise<{ challengeId: string; challenge: string; keyParameters?: Record<string, unknown> }>;
  verifyConfirmation(input: {
    accountId: string;
    sessionKey: string;
    challengeId: unknown;
    digest: Uint8Array;
    signature: unknown;
    client?: ClientKeys | null;
  }): Promise<VerifiedPasswordConfirmation>;
  useConfirmation(runner: QueryRunnerLike, confirmed: VerifiedPasswordConfirmation): Promise<void>;
}
