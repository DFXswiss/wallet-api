import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { Hex } from '../evm/evm-hex';

/** Who a change of an EVM address concerns (`live-events.channel.ts`). */
@Injectable()
export class LiveEventAccounts {
  constructor(private readonly dataSource: DataSource) {}

  /**
   * Of these accounts, those that have one of these addresses now. Each account is looked up by its key (`LATERAL` with a
   * limit), so the work follows the open streams and not how many accounts registered an address.
   */
  async having(addresses: readonly Hex[], accountIds: readonly string[]): Promise<string[]> {
    const rows: { id: string }[] = await this.dataSource.query(
      `SELECT w."id" FROM unnest($2::uuid[]) AS w("id") JOIN LATERAL (
         SELECT a."address" FROM "evm_account_address" a WHERE a."wallet_account_id" = w."id" LIMIT 1
       ) a ON a."address" = ANY($1::text[])`,
      [addresses, accountIds],
    );
    return rows.map(({ id }) => id);
  }
}
