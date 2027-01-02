import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { MULTISIG_DESCRIPTOR_PREFIX } from '../bitcoin/chain/chain.store';
import { addressKey } from '../common/address-key';
import { bitcoinAddressNetworks } from '../config/wallet-networks';

/**
 * The addresses of the account `$1` that can be the one asked for: the registered address of each chain
 * (`passkey_address`), and the address `$3` on the Bitcoin networks `$2` when a single-key descriptor of the account
 * derives it (`btc_wallet_descriptor`: its own wallet and its imported seeds). What other accounts registered plays no
 * part: the signature of the address key decides ({@link DfxProofService.issue}).
 */
const CANDIDATES_SQL = `SELECT "address" FROM "passkey_address" WHERE "wallet_account_id" = $1
    UNION ALL
    SELECT w."address" FROM "btc_watched_address" w
    JOIN "btc_wallet_descriptor" d ON d."id" = w."descriptor_id"
    WHERE w."blockchain" = ANY($2::text[]) AND w."address" = $3 AND d."wallet_account_id" = $1
      AND d."descriptor" NOT LIKE '${MULTISIG_DESCRIPTOR_PREFIX}'`;

/** Deletes the live challenge `$1` of the account `$2` and its session `$3`; the clock is the database's. */
const TAKE_CHALLENGE_SQL = `WITH taken AS (
    DELETE FROM "passkey_challenge"
    WHERE "challenge" = $1 AND "purpose" = 'address-proof' AND "wallet_account_id" = $2 AND "session_key" = $3
      AND "used_at" IS NULL AND "expires_at" > clock_timestamp()
    RETURNING 1
  ) SELECT count(*)::int AS "n" FROM taken`;

@Injectable()
export class DfxProofStore {
  constructor(private readonly dataSource: DataSource) {}

  /**
   * Whether the address is registered for the account or derived from its own wallet or an imported seed, compared by the
   * rules of the chain ({@link addressKey}). An address the account only watches or asked for is none.
   */
  async holds(walletAccountId: string, address: string): Promise<boolean> {
    const key = addressKey(address);
    const rows: { address: string }[] = await this.dataSource.query(CANDIDATES_SQL, [
      walletAccountId,
      bitcoinAddressNetworks(key),
      key,
    ]);
    return rows.some((row) => addressKey(row.address) === key);
  }

  /** Uses up a live challenge of this account and session; false when there is none, or it was used before. */
  async takeChallenge(walletAccountId: string, sessionKey: string, challenge: string): Promise<boolean> {
    const [{ n }]: { n: number }[] = await this.dataSource.query(TAKE_CHALLENGE_SQL, [
      challenge,
      walletAccountId,
      sessionKey,
    ]);
    return n === 1;
  }
}
