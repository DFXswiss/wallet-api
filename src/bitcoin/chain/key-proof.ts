import { randomBytes } from 'node:crypto';
import { DataSource } from 'typeorm';
import type { Queryable } from '../../database/read-snapshot';
import { lockWallets } from './xpub-wallet';

/** An open challenge of a proof; a client signs the message made of its nonce (`keyProofMessage`). */
export type ProofChallenge = { id: string; nonce: string; expiresAt: Date };

/** Open challenges one wallet account may hold, of every registration together. */
export const MAX_OPEN_PROOF_CHALLENGES = 5;

/** What a challenge is for: the wallet account, the blockchain and the registration's descriptor. */
export type ProofSubject = { walletAccountId: string; blockchain: string; descriptor: string };

/**
 * Stores a challenge for a proof of the keys of exactly this registration, valid for `lifetimeSeconds` by the database's
 * clock. With {@link MAX_OPEN_PROOF_CHALLENGES} open ones it stores nothing and answers the seconds until the first of
 * them expires. Under the account's wallet lock, so parallel requests cannot pass the limit together.
 */
export function createProofChallenge(
  dataSource: DataSource,
  { walletAccountId, blockchain, descriptor }: ProofSubject,
  lifetimeSeconds: number,
): Promise<ProofChallenge | { retryAfter: number }> {
  return dataSource.transaction(async (manager) => {
    await lockWallets(manager, walletAccountId);
    await manager.query(
      `DELETE FROM "key_proof_challenge" WHERE "wallet_account_id" = $1 AND "expires_at" <= clock_timestamp()`,
      [walletAccountId],
    );
    const [open]: { count: number; seconds: number }[] = await manager.query(
      `SELECT count(*)::int AS "count",
         ceil(extract(epoch FROM min("expires_at") - clock_timestamp()))::int AS "seconds"
       FROM "key_proof_challenge" WHERE "wallet_account_id" = $1`,
      [walletAccountId],
    );
    if (open.count >= MAX_OPEN_PROOF_CHALLENGES) {
      return { retryAfter: Math.max(1, open.seconds) };
    }
    const [row]: ProofChallenge[] = await manager.query(
      `INSERT INTO "key_proof_challenge" ("wallet_account_id", "blockchain", "descriptor", "nonce", "expires_at")
       VALUES ($1, $2, $3, $4, clock_timestamp() + make_interval(secs => $5::int))
       RETURNING "id", "nonce", "expires_at" AS "expiresAt"`,
      [walletAccountId, blockchain, descriptor, randomBytes(16).toString('hex'), lifetimeSeconds],
    );
    return row;
  });
}

/** The nonce of an open challenge for exactly this registration, or undefined. */
export async function proofNonce(
  runner: Queryable,
  { walletAccountId, blockchain, descriptor }: ProofSubject,
  challengeId: string,
): Promise<string | undefined> {
  const [row]: { nonce: string }[] = await runner.query(
    `SELECT "nonce" FROM "key_proof_challenge"
     WHERE "id" = $1 AND "wallet_account_id" = $2 AND "blockchain" = $3 AND "descriptor" = $4
       AND "expires_at" > clock_timestamp()`,
    [challengeId, walletAccountId, blockchain, descriptor],
  );
  return row?.nonce;
}

/** Uses up an open challenge for exactly this registration; false when it was used or expired meanwhile. */
export async function useProofChallenge(
  runner: Queryable,
  { walletAccountId, blockchain, descriptor }: ProofSubject,
  challengeId: string,
): Promise<boolean> {
  // TypeORM answers a DELETE on Postgres as [rows, count].
  const [, used]: [unknown[], number] = await runner.query(
    `DELETE FROM "key_proof_challenge"
     WHERE "id" = $1 AND "wallet_account_id" = $2 AND "blockchain" = $3 AND "descriptor" = $4
       AND "expires_at" > clock_timestamp()`,
    [challengeId, walletAccountId, blockchain, descriptor],
  );
  return used > 0;
}
