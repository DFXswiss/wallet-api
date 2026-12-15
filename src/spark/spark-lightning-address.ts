/**
 * The wallet's own Lightning address as the device reads it, step L1 of docs/lightning-address.md (section 7). The row in
 * `spark_lightning_address` (migration 1799240000000-SparkLightningAddress) is to be written by the sync service's later
 * job `spark.address` (step L2, not part of this change); this module only reads that row and the account's stored
 * Spark address. Nothing here reaches Spark, Breez or the LNURL server (docs/architecture-rule.md).
 */
import { decodeSparkAddress } from '../addresses/spark-address';
import type { SparkDb, SparkStore } from './spark.store';

export type LightningAddressRow = {
  id: string;
  domain: string;
  name: string;
  status: string;
  errorCode: string | null;
};

/**
 * The answer of `GET /v1/wallet/spark/lightning-address`: `pending` before a row exists and, with `id`, for a row in
 * the table state `requested` (the device binds the sign request of the job `address` to that id); `registered` with
 * the address once the LNURL server has registered it; `failed` with the short code of the last attempt.
 */
export type LightningAddressView =
  | { status: 'pending'; id?: string }
  | { status: 'registered'; address: string }
  | { status: 'failed'; errorCode: string };

export class SparkLightningAddressStore {
  constructor(private readonly db: Pick<SparkDb, 'query'>) {}

  /**
   * The row of `identityPublicKey` while it belongs to the account. The table holds one row per identity and address
   * domain; an environment has one domain, and of several the most recently changed row is answered.
   */
  async row(accountId: string, identityPublicKey: string): Promise<LightningAddressRow | undefined> {
    const [row] = await this.db.query(
      `SELECT "id", "domain", "name", "status", "error_code" FROM "spark_lightning_address"
       WHERE "wallet_account_id" = $1 AND "identity_public_key" = $2
       ORDER BY "updated_at" DESC, "id" LIMIT 1`,
      [accountId, identityPublicKey],
    );
    return row
      ? { id: row.id, domain: row.domain, name: row.name, status: row.status, errorCode: row.error_code }
      : undefined;
  }
}

export class SparkLightningAddressService {
  constructor(
    private readonly spark: Pick<SparkStore, 'storedSparkAddress'>,
    private readonly addresses: SparkLightningAddressStore,
  ) {}

  /**
   * The Lightning address of the identity of the account's current Spark address. An account without a Spark address,
   * or whose identity has no row of its own yet (moving a row of another account is the later job of step L2), gets
   * `pending` without `id`.
   */
  async read(accountId: string): Promise<LightningAddressView> {
    const stored = decodeSparkAddress(await this.spark.storedSparkAddress(accountId));
    const row = stored ? await this.addresses.row(accountId, stored.identityPublicKey) : undefined;
    if (!row) {
      return { status: 'pending' };
    }
    if (row.status === 'registered') {
      return { status: 'registered', address: `${row.name}@${row.domain}` };
    }
    if (row.status === 'failed') {
      return { status: 'failed', errorCode: row.errorCode as string };
    }
    return { status: 'pending', id: row.id };
  }
}
