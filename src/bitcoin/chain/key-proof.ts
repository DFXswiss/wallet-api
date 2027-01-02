import { randomBytes } from 'node:crypto';
import type { Queryable } from '../../database/read-snapshot';

/** An open challenge of a proof; a client signs the message made of its nonce (`keyProofMessage`). */
export type ProofChallenge = { id: string; nonce: string; expiresAt: Date };

/** Open challenges one wallet account may hold, of every wallet and key set together. */
export const MAX_OPEN_PROOF_CHALLENGES = 5;

/**
 * What a challenge is for: an `xpub` wallet of the account, with which it is removed, or a key set, which has no row
 * before its proof, by the blockchain and its descriptor in the one form its keys sign.
 */
export type ProofSubject = { walletAccountId: string } & (
  { walletId: string } | { blockchain: string; descriptor: string }
);

/** The open challenge `$1` of exactly this subject ({@link subjectValues} from `$2` on). */
const OPEN_CHALLENGE = `"id" = $1 AND "wallet_account_id" = $2 AND "wallet_id" IS NOT DISTINCT FROM $3::uuid
  AND "blockchain" IS NOT DISTINCT FROM $4::text AND "descriptor" IS NOT DISTINCT FROM $5::text
  AND "expires_at" > clock_timestamp()`;

const subjectValues = (subject: ProofSubject): (string | null)[] =>
  'walletId' in subject
    ? [subject.walletAccountId, subject.walletId, null, null]
    : [subject.walletAccountId, null, subject.blockchain, subject.descriptor];

/**
 * Stores a challenge for a proof of exactly this subject, valid for `lifetimeSeconds` by the database clock. With
 * {@link MAX_OPEN_PROOF_CHALLENGES} open ones of the account it stores nothing and answers the seconds until the first of
 * them expires. Inside the caller's transaction, which holds the account's lock of its wallets (`lockWallets`), so
 * parallel requests cannot pass the limit together.
 */
export async function createProofChallenge(
  runner: Queryable,
  subject: ProofSubject,
  lifetimeSeconds: number,
): Promise<ProofChallenge | { retryAfter: number }> {
  await runner.query(
    `DELETE FROM "key_proof_challenge" WHERE "wallet_account_id" = $1 AND "expires_at" <= clock_timestamp()`,
    [subject.walletAccountId],
  );
  const [open]: { count: number; seconds: number }[] = await runner.query(
    `SELECT count(*)::int AS "count",
       ceil(extract(epoch FROM min("expires_at") - clock_timestamp()))::int AS "seconds"
     FROM "key_proof_challenge" WHERE "wallet_account_id" = $1`,
    [subject.walletAccountId],
  );
  if (open.count >= MAX_OPEN_PROOF_CHALLENGES) {
    return { retryAfter: Math.max(1, open.seconds) };
  }
  const [row]: ProofChallenge[] = await runner.query(
    `INSERT INTO "key_proof_challenge" ("wallet_account_id", "wallet_id", "blockchain", "descriptor", "nonce",
       "expires_at")
     VALUES ($1, $2, $3, $4, $5, clock_timestamp() + make_interval(secs => $6::int))
     RETURNING "id", "nonce", "expires_at" AS "expiresAt"`,
    [...subjectValues(subject), randomBytes(16).toString('hex'), lifetimeSeconds],
  );
  return row;
}

/** The nonce of an open challenge for exactly this subject, or undefined. */
export async function proofNonce(
  runner: Queryable,
  subject: ProofSubject,
  challengeId: string,
): Promise<string | undefined> {
  const [row]: { nonce: string }[] = await runner.query(
    `SELECT "nonce" FROM "key_proof_challenge" WHERE ${OPEN_CHALLENGE}`,
    [challengeId, ...subjectValues(subject)],
  );
  return row?.nonce;
}

/** Uses up an open challenge for exactly this subject; false when it was used or expired meanwhile. */
export async function useProofChallenge(
  runner: Queryable,
  subject: ProofSubject,
  challengeId: string,
): Promise<boolean> {
  // TypeORM answers a DELETE on Postgres as [rows, count].
  const [, used]: [unknown[], number] = await runner.query(
    `DELETE FROM "key_proof_challenge" WHERE ${OPEN_CHALLENGE}`,
    [challengeId, ...subjectValues(subject)],
  );
  return used > 0;
}
