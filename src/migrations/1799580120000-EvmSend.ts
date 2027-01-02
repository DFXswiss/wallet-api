import { MigrationInterface, QueryRunner } from 'typeorm';

const EVM_NETWORKS = `('Ethereum', 'BinanceSmartChain', 'Polygon', 'Arbitrum', 'Optimism', 'Base')`;
const SEND_OFF = `('BinanceSmartChain:ZCHF', 'Arbitrum:ZCHF', 'Optimism:ZCHF', 'Base:ZCHF')`;

/**
 * The wallet can send the assets of the EVM networks (docs/evm-foundation.md, sections 3 and 9). The registry answers
 * these entries only while the wallet family `evm` is on. `send` stays false for ZCHF on the four networks where
 * `1799548800000-EvmReceive` leaves `receive` off, for the same reason.
 */
export class EvmSend1799580120000 implements MigrationInterface {
  name = 'EvmSend1799580120000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "wallet_asset" SET "send" = true WHERE "network_id" IN ${EVM_NETWORKS} AND "id" NOT IN ${SEND_OFF}`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`UPDATE "wallet_asset" SET "send" = false WHERE "network_id" IN ${EVM_NETWORKS}`);
  }
}
