import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { MULTISIG_DESCRIPTOR_PREFIX } from '../bitcoin/chain/chain.store';
import { addressKey } from '../common/address-key';
import { bitcoinAddressNetworks } from '../config/wallet-networks';

/**
 * The addresses of the account `$1` that can be the one asked for: the registered address of each chain
 * (`passkey_address`), and the address `$3` on the Bitcoin networks `$2` when a single-key descriptor of the account
 * derives it (`btc_wallet_descriptor`: its own wallet and its imported seeds). None when another account owns the
 * address (`btc_address_owner`), as everywhere in this service.
 */
const CANDIDATES_SQL = `SELECT own."address" FROM (
    SELECT "address" FROM "passkey_address" WHERE "wallet_account_id" = $1
    UNION ALL
    SELECT w."address" FROM "btc_watched_address" w
    JOIN "btc_wallet_descriptor" d ON d."id" = w."descriptor_id"
    WHERE w."blockchain" = ANY($2::text[]) AND w."address" = $3 AND d."wallet_account_id" = $1
      AND d."descriptor" NOT LIKE '${MULTISIG_DESCRIPTOR_PREFIX}'
  ) own
  WHERE NOT EXISTS (SELECT 1 FROM "btc_address_owner" o
                    WHERE o."blockchain" = ANY($2::text[]) AND o."address" = $3 AND o."wallet_account_id" <> $1)`;

@Injectable()
export class DfxProofStore {
  constructor(private readonly dataSource: DataSource) {}

  /**
   * Whether the address is one of the account's wallets whose key is on the device: its own wallet or an imported seed,
   * compared by the rules of the chain ({@link addressKey}). An address the account only watches or asked for is none.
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
}
