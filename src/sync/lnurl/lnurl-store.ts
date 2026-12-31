import type { LnurlResolution } from '../../lnurl/lnurl-offer';
import { LnurlLookupRow, toLookup } from '../../lnurl/lnurl-lookup.store';
import { LnurlTargetSwitches, OPEN_CRYPTO_PAY_TARGET_PATTERN } from '../../lnurl/lnurl-target';
import type { Queryable } from '../database';

/**
 * The sync side of `lnurl_lookup` (migration 1799400000000-LnurlLookup): the pending lookups, their results, the end
 * of lookups that waited too long, and the purge of old rows. Every result is written only to a row that is still
 * pending, so a lookup is answered once.
 */
export class LnurlSyncStore {
  constructor(private readonly db: Queryable) {}

  /**
   * The oldest pending lookups whose switch is on (`dfxTargetEnabled`). The others are left out before the limit, so
   * they never keep one that is on waiting; they end with {@link expire}.
   */
  async pending(limit: number, switches: LnurlTargetSwitches): Promise<LnurlLookupRow[]> {
    const rows = await this.db.query(
      `SELECT "id", "kind", "target", "address", "amount_sats", "seen_amount_sats", "status", "error_code", "offer",
         "requested_at", "resolved_at", "seen_payment_id"
       FROM "lnurl_lookup"
       WHERE "status" = 'pending' AND CASE WHEN "target" ~ $2 THEN $3::boolean ELSE $4::boolean END
       ORDER BY "requested_at", "id" LIMIT $1`,
      [limit, OPEN_CRYPTO_PAY_TARGET_PATTERN, switches.openCryptoPay, switches.lnurl],
    );
    return rows.map(toLookup);
  }

  /** Writes the resolution of a pending lookup; false when it was answered (or removed) meanwhile. */
  async resolve(id: string, resolution: LnurlResolution): Promise<boolean> {
    const offer = 'offer' in resolution && resolution.offer ? JSON.stringify(resolution.offer) : null;
    const errorCode = resolution.status === 'failed' ? resolution.code : null;
    const rows = await this.db.query(
      `UPDATE "lnurl_lookup" SET "status" = $2, "error_code" = $3, "offer" = $4::jsonb, "resolved_at" = now()
       WHERE "id" = $1 AND "status" = 'pending' RETURNING "id"`,
      [id, resolution.status, errorCode, offer],
    );
    return rows.length === 1;
  }

  /** Ends the lookups pending for longer than `timeoutMs` as `unreachable`; answers how many. */
  async expire(timeoutMs: number): Promise<number> {
    const rows = await this.db.query(
      `UPDATE "lnurl_lookup" SET "status" = 'failed', "error_code" = 'unreachable', "resolved_at" = now()
       WHERE "status" = 'pending' AND "requested_at" < now() - make_interval(secs => $1::double precision / 1000)
       RETURNING "id"`,
      [timeoutMs],
    );
    return rows.length;
  }

  /** Removes the lookups requested more than `keepMs` ago; answers how many. */
  async purge(keepMs: number): Promise<number> {
    const rows = await this.db.query(
      `DELETE FROM "lnurl_lookup"
       WHERE "requested_at" < now() - make_interval(secs => $1::double precision / 1000) RETURNING "id"`,
      [keepMs],
    );
    return rows.length;
  }
}
