import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, EntityManager } from 'typeorm';
import { walletError } from '../../common/wallet-error';
import { WalletFeatures } from '../../config/wallet-features';
import type { ConfirmationTarget } from '../../passkey/transaction-confirmation';
import { WAYSTONE_RULES_VERSION } from '../drafts';
import { fromHex } from '../p2mr';
import { parseTransaction } from '../p2mr-transaction';
import { liveAvailable, readWaystoneLiveConfig } from './live-config';
import { txidOf } from './live-keys';

/**
 * The confirmation target label of a Waystone payment: the chain under it (the shared Waystone DEV network is a regtest
 * chain), the label the existing clients already sign for (`WalletBitcoinBlockchain`).
 */
export const WAYSTONE_CONFIRMATION_BLOCKCHAIN = 'BitcoinRegtest';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The txid of a stored unsigned Waystone transaction (it carries no witness data). */
export function waystoneTxid(unsignedTx: string): string {
  return txidOf(parseTransaction(fromHex(unsignedTx)));
}

/** Whether the shared mode of the live path runs here: the switch `waystoneRegtest`, mode `shared`, `dev` or `loc`. */
export function sharedLiveMode(config: ConfigService, features: WalletFeatures): boolean {
  const live = readWaystoneLiveConfig((name) => config.get<string>(name));
  return (
    features.isEnabled('waystoneRegtest') &&
    live.mode === 'shared' &&
    liveAvailable(live, config.get<string>('ENVIRONMENT'))
  );
}

/**
 * The prepared payment of a stable Waystone live address as the target of the established transaction confirmation
 * (feature `transactionPasskeyConfirmation`, README.md "Transaction confirmation" and "Welcome grant"):
 * `POST /v1/wallet/bitcoin/BitcoinRegtest/prepare/:prepareId/confirm/begin` asks it only after the Bitcoin prepared
 * payments of the account answered 404 `PrepareNotFound`, so it never overrides or shadows a Bitcoin target. It answers
 * only in the shared mode (`dev`, `loc`), only for `BitcoinRegtest`, and only for a prepare of this account made from
 * its stable address; anything else is no target (the caller keeps its 404). Same refusals as a Bitcoin target: 409
 * `PrepareAlreadySubmitted`, 410 `PrepareExpired`.
 */
@Injectable()
export class WaystoneConfirmationTargets {
  private readonly enabled: boolean;

  constructor(
    private readonly dataSource: DataSource,
    config: ConfigService,
    features: WalletFeatures,
  ) {
    this.enabled = sharedLiveMode(config, features);
  }

  async find(walletAccountId: string, blockchain: string, prepareId: string): Promise<ConfirmationTarget | null> {
    if (!this.enabled || blockchain !== WAYSTONE_CONFIRMATION_BLOCKCHAIN || !UUID.test(prepareId)) {
      return null;
    }
    const prepare = await stablePrepare(this.dataSource.manager, walletAccountId, prepareId);
    if (!prepare) {
      return null;
    }
    // A prepare of an earlier generation or key is no target (the caller keeps its 404), so it is never confirmed. A
    // payment already queued from it is answered as before.
    if (!prepare.used && (await stalePrepare(this.dataSource.manager, walletAccountId, prepareId, true))) {
      return null;
    }
    if (prepare.used) {
      throw walletError(409, 'PrepareAlreadySubmitted');
    }
    if (prepare.expired) {
      throw walletError(410, 'PrepareExpired');
    }
    return { blockchain, prepareId, txid: waystoneTxid(prepare.unsigned_tx) };
  }
}

/**
 * Whether a prepare of the account is stale (README.md, "The key"): made under an earlier rules generation, whose chain
 * has ended, or, with `currentKeyOnly` (the shared mode), not from the account's current live key. Such a prepare never
 * reaches a signer, the confirmation or the queue. True only for a prepare of the account without a payment (a repeat of
 * a queued payment is answered as one by the caller); false for anything else, also a prepare that is not the account's.
 */
export async function stalePrepare(
  manager: Pick<EntityManager, 'query'>,
  walletAccountId: string,
  prepareId: string,
  currentKeyOnly: boolean,
): Promise<boolean> {
  const [row] = (await manager.query(
    `SELECT EXISTS (
       SELECT 1 FROM "waystone_prepare" p
         LEFT JOIN "waystone_live_address" a ON a."wallet_account_id" = p."wallet_account_id"
        WHERE p."id" = $1 AND p."wallet_account_id" = $2
          AND NOT EXISTS (SELECT 1 FROM "waystone_payment" pay WHERE pay."prepare_id" = p."id")
          AND (p."rules_version" <> $3 OR ($4 AND a."leaf_script" IS DISTINCT FROM p."leaf_script"))
     ) AS "stale"`,
    [prepareId, walletAccountId, WAYSTONE_RULES_VERSION, currentKeyOnly],
  )) as { stale: boolean }[];
  return row.stale;
}

/**
 * A prepare of the account that spends a stable address, or undefined: made from the account's stable address, or
 * spending an address that any account holds as stable now (one seed in two accounts, or a prepare made before the
 * address became stable). The coins are the address's, so its stability is judged at the time of the call, and only by an
 * address of the prepare's own rules generation, whose chain the coins are on.
 */
export async function stablePrepare(
  manager: Pick<EntityManager, 'query'>,
  walletAccountId: string,
  prepareId: string,
): Promise<{ unsigned_tx: string; used: boolean; expired: boolean } | undefined> {
  const [row] = (await manager.query(
    `SELECT p."unsigned_tx", EXISTS (SELECT 1 FROM "waystone_payment" pay WHERE pay."prepare_id" = p."id") AS "used",
       p."expires_at" <= clock_timestamp() AS "expired"
       FROM "waystone_prepare" p WHERE p."id" = $1 AND p."wallet_account_id" = $2
        AND (p."stable" OR EXISTS (
          SELECT 1 FROM "waystone_prepare_input" i JOIN "waystone_live_address" a ON a."script_pubkey" = i."script_pubkey"
           WHERE i."prepare_id" = p."id" AND a."stable" AND a."rules_version" = p."rules_version"))`,
    [prepareId, walletAccountId],
  )) as { unsigned_tx: string; used: boolean; expired: boolean }[];
  return row;
}
