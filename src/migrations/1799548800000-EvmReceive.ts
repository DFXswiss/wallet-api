import { MigrationInterface, QueryRunner } from 'typeorm';

const EVM_NETWORKS = `('Ethereum', 'BinanceSmartChain', 'Polygon', 'Arbitrum', 'Optimism', 'Base')`;

/**
 * The wallet can receive every asset of the EVM networks (docs/evm-foundation.md, section 3): the sync service reads
 * balances and transfers of each registry asset, and the account and history routes answer them. Sending follows on its
 * own, so `send` stays false. The registry answers these entries only while the wallet family `evm` is on.
 */
export class EvmReceive1799548800000 implements MigrationInterface {
  name = 'EvmReceive1799548800000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`UPDATE "wallet_asset" SET "receive" = true WHERE "network_id" IN ${EVM_NETWORKS}`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`UPDATE "wallet_asset" SET "receive" = false WHERE "network_id" IN ${EVM_NETWORKS}`);
  }
}
