import { MigrationInterface, QueryRunner } from 'typeorm';

const EVM_NETWORKS = `('Ethereum', 'BinanceSmartChain', 'Polygon', 'Arbitrum', 'Optimism', 'Base')`;
const RECEIVE_OFF = `('BinanceSmartChain:ZCHF', 'Arbitrum:ZCHF', 'Optimism:ZCHF', 'Base:ZCHF')`;

/**
 * The wallet can receive the assets of the EVM networks (docs/evm-foundation.md, section 3): the sync service reads
 * balances and transfers of each registry asset, and the account and history routes answer them. Sending follows on its
 * own, so `send` stays false. The registry answers these entries only while the wallet family `evm` is on.
 *
 * `receive` stays false for ZCHF on four networks. On Arbitrum, Optimism and Base the listed contract is the older token
 * of the network's own bridge, while Frankencoin names another contract as ZCHF there: what a sender of that one
 * delivers, the wallet does not show. On BinanceSmartChain the bridge of the listed contract is not identified, and
 * Frankencoin does not list that network.
 */
export class EvmReceive1799548800000 implements MigrationInterface {
  name = 'EvmReceive1799548800000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "wallet_asset" SET "receive" = true WHERE "network_id" IN ${EVM_NETWORKS} AND "id" NOT IN ${RECEIVE_OFF}`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`UPDATE "wallet_asset" SET "receive" = false WHERE "network_id" IN ${EVM_NETWORKS}`);
  }
}
