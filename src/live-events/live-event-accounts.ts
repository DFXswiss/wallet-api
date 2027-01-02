import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { Hex } from '../evm/evm-hex';

/** Who a change of an EVM address concerns (`live-events.channel.ts`). */
@Injectable()
export class LiveEventAccounts {
  constructor(private readonly dataSource: DataSource) {}

  /** Of these accounts, those that have one of these addresses now. */
  async having(addresses: readonly Hex[], accountIds: readonly string[]): Promise<string[]> {
    const rows: { id: string }[] = await this.dataSource.query(
      `SELECT "wallet_account_id" AS "id" FROM "evm_account_address"
       WHERE "address" = ANY($1::text[]) AND "wallet_account_id" = ANY($2::uuid[])`,
      [addresses, accountIds],
    );
    return rows.map(({ id }) => id);
  }
}
