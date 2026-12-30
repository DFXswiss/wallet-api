import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The chain head and the fees of the EVM networks (docs/evm-foundation.md, section 6). Only the sync service writes
 * them, one row per network, and only while the wallet family `evm` is on.
 *
 * - `evm_chain_head`: the newest block; `synced_at` is when the provider last confirmed it.
 * - `evm_block`: one checkpoint per head run, kept a day, to find a reorg. wallet-api has no right on it.
 * - `evm_fee`: base fee and priority fees in wei per gas (on a network with legacy transactions the base fee is 0 and
 *   the others are the gas prices), and the L1 data fee of a plain transfer in wei.
 *
 * `network_id` is the id of `wallet_network`. It is no foreign key: the head of a network does not depend on whether the
 * registry lists it already.
 *
 * The sync service may also read the asset registry from here on: it takes the token contracts from there.
 */
export const EVM_CHAIN_TABLES = ['evm_chain_head', 'evm_block', 'evm_fee'] as const;
export const EVM_CHAIN_API_READS = ['evm_chain_head', 'evm_fee'] as const;
export const EVM_SYNC_REGISTRY_READS = ['wallet_network', 'wallet_asset', 'wallet_registry_state'] as const;

const NETWORK_ID = `"network_id" text NOT NULL CHECK ("network_id" ~ '^[A-Za-z0-9]{1,64}$')`;
const HASH = `"hash" text NOT NULL CHECK ("hash" ~ '^0x[0-9a-f]{64}$')`;
const HEIGHT = `"height" bigint NOT NULL CHECK ("height" >= 0)`;
const amount = (column: string) => `"${column}" numeric(78,0) NOT NULL CHECK ("${column}" >= 0)`;
const quoted = (names: readonly string[]) => names.map((name) => `"${name}"`).join(', ');

export class EvmChain1799531400000 implements MigrationInterface {
  name = 'EvmChain1799531400000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "evm_chain_head" (
      ${NETWORK_ID},
      "chain_id" bigint NOT NULL CHECK ("chain_id" > 0),
      ${HEIGHT},
      ${HASH},
      "block_time" timestamptz NOT NULL,
      "synced_at" timestamptz NOT NULL,
      PRIMARY KEY ("network_id")
    )`);
    await queryRunner.query(`CREATE TABLE "evm_block" (
      ${NETWORK_ID},
      ${HEIGHT},
      ${HASH},
      "created_at" timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY ("network_id", "height")
    )`);
    await queryRunner.query(`CREATE TABLE "evm_fee" (
      ${NETWORK_ID},
      ${['base_fee', 'priority_slow', 'priority_normal', 'priority_fast', 'transfer_l1_fee'].map(amount).join(', ')},
      "synced_at" timestamptz NOT NULL,
      PRIMARY KEY ("network_id")
    )`);
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`GRANT SELECT ON ${quoted(EVM_CHAIN_API_READS)} TO "${API_ROLE}"`);
    await queryRunner.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ${quoted(EVM_CHAIN_TABLES)} TO "${SYNC_ROLE}"`,
    );
    await queryRunner.query(`GRANT SELECT ON ${quoted(EVM_SYNC_REGISTRY_READS)} TO "${SYNC_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`REVOKE SELECT ON ${quoted(EVM_SYNC_REGISTRY_READS)} FROM "${SYNC_ROLE}"`);
    await queryRunner.query(`DROP TABLE ${quoted(EVM_CHAIN_TABLES)}`);
  }
}
