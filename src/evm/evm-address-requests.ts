import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { WalletFamilies } from '../config/wallet-families';
import { EVM_ADDRESS_CHANNEL, REQUESTED_MINUTES } from './evm-channels';
import type { Hex } from './evm-hex';

/** The time of a request is written again only after this pause. */
const REWRITE_SECONDS = 60;

type Db = { query(sql: string, params: unknown[]): Promise<unknown> };

/**
 * Makes the address of an account known to the sync service, and wakes it for a new one. An account has one address;
 * calling this again changes nothing.
 */
export async function registerEvmAddress(db: Db, walletAccountId: string, address: Hex): Promise<void> {
  await db.query(
    `WITH added AS (
       INSERT INTO "evm_account_address" ("wallet_account_id", "address") VALUES ($1, $2)
       ON CONFLICT ("wallet_account_id") DO NOTHING RETURNING 1
     )
     SELECT pg_notify('${EVM_ADDRESS_CHANNEL}', '') FROM added`,
    [walletAccountId, address],
  );
}

/**
 * What counts as a request of an address (docs/evm-foundation.md, section 7): an open wallet, whichever page it shows.
 * While the family `evm` is off it writes and sends nothing.
 */
@Injectable()
export class EvmAddressRequests {
  private readonly log = new Logger(EvmAddressRequests.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly families: WalletFamilies,
  ) {}

  get active(): boolean {
    return this.families.isEnabled('evm');
  }

  /**
   * Notes that these accounts ask for their address, at most once a minute each, and wakes the sync service when one
   * did not ask for longer than it follows an address closely. Never fails: the caller has its own answer to give.
   */
  async requested(walletAccountIds: readonly string[]): Promise<void> {
    if (!this.active || walletAccountIds.length === 0) {
      return;
    }
    try {
      // SKIP LOCKED: another process that writes the same time at this moment does the work.
      await this.dataSource.query(
        `WITH old AS (
           SELECT "wallet_account_id", "last_requested_at" FROM "evm_account_address"
           WHERE "wallet_account_id" = ANY($1::uuid[])
             AND "last_requested_at" < now() - make_interval(secs => ${REWRITE_SECONDS})
           FOR UPDATE SKIP LOCKED
         ), written AS (
           UPDATE "evm_account_address" a SET "last_requested_at" = now() FROM old
           WHERE a."wallet_account_id" = old."wallet_account_id"
           RETURNING old."last_requested_at" < now() - make_interval(mins => ${REQUESTED_MINUTES}) AS "idle"
         )
         SELECT pg_notify('${EVM_ADDRESS_CHANNEL}', '') FROM (SELECT 1 FROM written WHERE "idle" LIMIT 1) woken`,
        [walletAccountIds],
      );
    } catch (error) {
      this.log.warn(`request of an EVM address not noted: ${(error as Error).message}`);
    }
  }
}
