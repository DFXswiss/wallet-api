/**
 * The ids of the prepared payments of one transaction (`bitcoin_prepared_payment.id`).
 *
 * A client that prepares the same payment again (the same coins, outputs and fee, so the same txid) gets a new id each
 * time, and an earlier id must keep its truthful answer while the transaction can still be sent or was: 410 or 404 would
 * invite to pay again. To keep a row per id for that would let one account store rows without a bound. So the ids say
 * themselves what they belong to: every prepared payment an account makes of a transaction takes over the first
 * {@link KIN_LENGTH} characters (80 bits, 74 of them random) of one that is stored, and only the last 48 bits are its
 * own. Any one row that is left then answers for every id of the transaction whose row was deleted (`forgottenPrepare`
 * and `forgottenPrepareSql`).
 *
 * The ids stay random UUIDs (version 4) and are looked up with their account and blockchain only.
 */

/** Characters of a UUID's text form that the prepared payments of one transaction share, with the last dash. */
const KIN_LENGTH = 24;

/** SQL: the first and the last id of the kin of the id `id` (a `uuid` SQL expression), for a range on the primary key. */
const firstOfKin = (id: string) => `(left((${id})::text, ${KIN_LENGTH}) || '000000000000')::uuid`;
const lastOfKin = (id: string) => `(left((${id})::text, ${KIN_LENGTH}) || 'ffffffffffff')::uuid`;

/** SQL condition: the id `id` is of the same kin as the id `of`, itself included (`uuid` SQL expressions). */
export const sameKinSql = (id: string, of: string) => `${id} BETWEEN ${firstOfKin(of)} AND ${lastOfKin(of)}`;

/** SQL: a new id of the kin of `of`, or one of a new kin when `of` is null (a `uuid` SQL expression). */
export const nextOfKinSql = (of: string) =>
  `COALESCE((left((${of})::text, ${KIN_LENGTH}) || right(gen_random_uuid()::text, ${36 - KIN_LENGTH}))::uuid,
     gen_random_uuid())`;

/**
 * SQL condition on `bitcoin_prepared_payment`: no row has the id `$1`, and this one is of its kin. Read with `LIMIT 1`: every
 * row of a kin has the same transaction.
 */
export const forgottenPrepareSql = `${sameKinSql('"id"', '$1::uuid')}
  AND NOT EXISTS (SELECT 1 FROM "bitcoin_prepared_payment" "known" WHERE "known"."id" = $1::uuid)`;

/**
 * The prepared payment `id` whose row was deleted, from a row of its kin: the same transaction, ended without a recorded
 * cause and never submitted itself. How far the transaction got decides its answer (`SpendTransaction.outState`), as for
 * every ended payment.
 */
export function forgottenPrepare<T extends { id: string }>(
  id: string,
  kin: T | undefined,
): (T & { submittedAt: null; live: false; endReason: null; forgotten: true }) | undefined {
  return kin && { ...kin, id, submittedAt: null, live: false, endReason: null, forgotten: true };
}
