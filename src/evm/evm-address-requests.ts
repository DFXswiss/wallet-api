import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { WalletFamilies } from '../config/wallet-families';
import { ADDRESS_ASKED, EVM_ADDRESS_CHANNEL, REQUESTED_MINUTES, REQUEST_SECONDS } from './evm-channels';
import type { Hex } from './evm-hex';

type Db = { query(sql: string, params: unknown[]): Promise<unknown> };

/**
 * Sets a time of a request to the moment of the write, and never back. `now()` is the start of the transaction: of two
 * writers the one that began first can write last, and would move the time to before a head the provider was asked for
 * in between, which would then answer the newer request (`EvmAccountStore.takeRequests`). The clock is read when the row
 * is written, after a wait for its lock, and the newer of both times stays whatever the order of the writes.
 */
const NOTED = (column: string, row?: string): string =>
  `"${column}" = greatest(${row ? `${row}.` : ''}"${column}", clock_timestamp())`;

/**
 * Makes the address of an account known to the sync service, and wakes it for a new one. An account has one address;
 * calling this again changes nothing.
 */
export async function registerEvmAddress(db: Db, walletAccountId: string, address: Hex): Promise<void> {
  await db.query(
    `WITH added AS (
       INSERT INTO "evm_account_address" ("wallet_account_id", "address") VALUES ($1, $2)
       ON CONFLICT ("wallet_account_id") DO NOTHING RETURNING "address"
     )
     SELECT pg_notify('${EVM_ADDRESS_CHANNEL}', "address") FROM added`,
    [walletAccountId, address],
  );
}

/**
 * What counts as a request of an address (docs/evm-foundation.md, section 7): the user opens or reloads the wallet, or
 * leaves it open. While the family `evm` is off it writes and sends nothing.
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
   * The user reloads the EVM data of this account: noted each time, so each reload is compared with a head the provider
   * was asked for after it (docs/evm-foundation.md, section 7). It fails when it cannot be noted: a reload is never
   * dropped without a word.
   */
  async reloaded(walletAccountId: string): Promise<void> {
    if (!this.active) {
      return;
    }
    await this.dataSource.query(
      `WITH written AS (
         UPDATE "evm_account_address" SET ${NOTED('asked_at')}, ${NOTED('last_requested_at')}
         WHERE "wallet_account_id" = $1 RETURNING 1
       )
       SELECT pg_notify('${EVM_ADDRESS_CHANNEL}', '${ADDRESS_ASKED}') FROM written`,
      [walletAccountId],
    );
  }

  /**
   * A read of the portfolio, whose answer holds no EVM data: the wallet was opened, or a live event let the app read it
   * again. Because of the latter it is noted at most once a minute; a reload of the EVM data itself is `reloaded`. No
   * timer may call this, because it ends the pauses of the address and has the provider's transfer index asked at once.
   * Never fails: the caller has its own answer to give.
   */
  async requested(walletAccountId: string): Promise<void> {
    await this.note(
      `WITH old AS (
         SELECT "wallet_account_id" FROM "evm_account_address"
         WHERE "wallet_account_id" = $1
           AND ("asked_at" IS NULL OR "asked_at" < now() - make_interval(secs => ${REQUEST_SECONDS}))
         FOR UPDATE
       ), written AS (
         UPDATE "evm_account_address" a SET ${NOTED('asked_at', 'a')}, ${NOTED('last_requested_at', 'a')} FROM old
         WHERE a."wallet_account_id" = old."wallet_account_id" RETURNING 1
       )
       SELECT pg_notify('${EVM_ADDRESS_CHANNEL}', '${ADDRESS_ASKED}') FROM written`,
      walletAccountId,
    );
  }

  /**
   * The wallets of these accounts are open: keeps their addresses among those the sync service follows closely, at most
   * once a minute each, and wakes it when one was not among them. Never fails.
   */
  async stillOpen(walletAccountIds: readonly string[]): Promise<void> {
    if (walletAccountIds.length === 0) {
      return;
    }
    // SKIP LOCKED: another process that writes the same time at this moment does the work.
    await this.note(
      `WITH old AS (
         SELECT "wallet_account_id", "last_requested_at" FROM "evm_account_address"
         WHERE "wallet_account_id" = ANY($1::uuid[])
           AND "last_requested_at" < now() - make_interval(secs => ${REQUEST_SECONDS})
         FOR UPDATE SKIP LOCKED
       ), written AS (
         UPDATE "evm_account_address" a SET ${NOTED('last_requested_at', 'a')} FROM old
         WHERE a."wallet_account_id" = old."wallet_account_id"
         RETURNING old."last_requested_at" < now() - make_interval(mins => ${REQUESTED_MINUTES}) AS "idle"
       )
       SELECT pg_notify('${EVM_ADDRESS_CHANNEL}', '${ADDRESS_ASKED}') FROM (SELECT 1 FROM written WHERE "idle" LIMIT 1) woken`,
      walletAccountIds,
    );
  }

  private async note(sql: string, accounts: unknown): Promise<void> {
    if (!this.active) {
      return;
    }
    try {
      await this.dataSource.query(sql, [accounts]);
    } catch (error) {
      this.log.warn(`request of an EVM address not noted: ${(error as Error).message}`);
    }
  }
}
