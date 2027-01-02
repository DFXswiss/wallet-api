import { ADDRESS_SCAN_FUNCTIONS } from '../../../src/migrations/1799561400000-WaystoneAddressScan';

/**
 * The least rights of the isolated shared Waystone worker's own database role, for the least-privilege test
 * (`test/sync/waystone/waystone-grant.db-spec.ts`; docs/sync-service.md, "Welcome grant", "Isolated worker"): a role
 * that is no member of `wallet_sync` or of any other role, running only `waystoneModule()`. The infrastructure grants
 * them to its role outside this repository; nothing here grants anything to a role in production.
 *
 * Every right is one a statement of the job uses, column by column where Postgres allows it (`src/sync/job-state.store.ts`,
 * `src/sync/waystone/waystone-store.ts` `writeNodeState`, `waystone-shared-store.ts`, `waystone-grant-store.ts`): the
 * schema, the job state its runner writes, the node state, the scripts of the live addresses, the faucet requests it
 * fails, the payments and grants it submits, confirms or rejects, the scanned blocks, the UTXOs and incoming outputs of
 * the live addresses, and the reserve inputs and earlier transactions of the grants. `SELECT` of a column is there because a statement reads it
 * (a `WHERE`, `ORDER BY`, `RETURNING`, `SET x = x + 1`, `COALESCE` with the old value or a conflict target).
 *
 * The one exception is `sync_job_state` (the state of the job and, in a row of its own, how the last scan of the live
 * addresses ended, `recordUtxoScan`): its statements need no `UPDATE` of `job`, but the worker's existing role already
 * holds `SELECT`, `INSERT` and `UPDATE` of all six columns, so the test grants exactly that, as the role has it.
 *
 * The proof that a scan read a live address and the notifications of the open wallets need no right on a table: the job
 * calls the three functions of the migration `1799561400000-WaystoneAddressScan`, which run with the rights of their owner
 * and need only `EXECUTE` (`1799578260000-WaystoneScanRights`), and the rest are triggers. The role reads no proof, no
 * registration and no account of an address.
 */
export function waystoneWorkerGrants(role: string): string[] {
  const to = `TO "${role}"`;
  const jobState = `"job", "lag_seconds", "last_error", "last_error_at", "last_run_at", "last_success_at"`;
  const columns = (...names: string[]) => names.map((name) => `"${name}"`).join(', ');
  return [
    `GRANT USAGE ON SCHEMA public ${to}`,
    `GRANT SELECT (${jobState}), INSERT (${jobState}), UPDATE (${jobState}) ON "sync_job_state" ${to}`,
    `GRANT SELECT (${columns('id', 'height', 'checked_at', 'rules_checked_at', 'rules_version')}), ` +
      `INSERT (${columns('id', 'status', 'height', 'reason', 'checked_at', 'rules_checked_at', 'rules_version')}), ` +
      `UPDATE (${columns('status', 'height', 'reason', 'checked_at', 'rules_checked_at', 'rules_version')}) ` +
      `ON "waystone_node_state" ${to}`,
    `GRANT SELECT (${columns('script_pubkey', 'rules_version')}) ON "waystone_live_address" ${to}`,
    `GRANT SELECT (${columns('status', 'rules_version')}), UPDATE (${columns('status', 'reason', 'updated_at')}) ` +
      `ON "waystone_faucet_request" ${to}`,
    `GRANT SELECT (${columns(
      'id',
      'txid',
      'signed_tx',
      'status',
      'height',
      'attempt_height',
      'attempt_hash',
      'submitted_at',
      'submit_count',
      'queue_checked_at',
      'created_at',
      'rules_version',
    )}), UPDATE (${columns(
      'status',
      'block_hash',
      'height',
      'reason',
      'attempt_height',
      'attempt_hash',
      'submitted_at',
      'submit_count',
      'queue_checked_at',
      'updated_at',
    )}) ON "waystone_payment" ${to}`,
    // Every column: the scan is compared with the stored outputs, so only what changed is written.
    `GRANT SELECT (${columns('txid', 'vout', 'script_pubkey', 'amount_sats', 'height', 'coinbase', 'rules_version')}), ` +
      `INSERT, DELETE ON "waystone_utxo" ${to}`,
    `GRANT SELECT (${columns('height', 'hash', 'rules_version')}), ` +
      `INSERT (${columns('height', 'hash', 'rules_version')}), DELETE ON "waystone_chain_block" ${to}`,
    `GRANT SELECT (${columns('txid', 'vout', 'height', 'rules_version')}), ` +
      `INSERT (${columns('txid', 'vout', 'script_pubkey', 'amount_sats', 'block_hash', 'height', 'rules_version')}), ` +
      `DELETE ` +
      `ON "waystone_incoming" ${to}`,
    `GRANT SELECT (${columns(
      'id',
      'wallet_account_id',
      'script_pubkey',
      'status',
      'txid',
      'signed_tx',
      'height',
      'attempt_height',
      'attempt_hash',
      'submitted_at',
      'submit_count',
      'queue_checked_at',
      'signed_at',
      'created_at',
      'rules_version',
    )}), UPDATE (${columns(
      'status',
      'txid',
      'signed_tx',
      'fee_sats',
      'block_hash',
      'height',
      'reason',
      'attempt_height',
      'attempt_hash',
      'submitted_at',
      'submit_count',
      'queue_checked_at',
      'signed_at',
      'updated_at',
    )}) ON "waystone_grant" ${to}`,
    `GRANT SELECT (${columns('grant_id', 'txid', 'vout')}), INSERT (${columns('grant_id', 'txid', 'vout', 'amount_sats')}) ` +
      `ON "waystone_grant_input" ${to}`,
    `GRANT SELECT, INSERT ON "waystone_grant_earlier" ${to}`,
    ...waystoneScanGrants(role),
  ];
}

/** The part of the rights above that lets the role call the functions of a scan. */
export function waystoneScanGrants(role: string): string[] {
  return ADDRESS_SCAN_FUNCTIONS.map((fn) => `GRANT EXECUTE ON FUNCTION ${fn} TO "${role}"`);
}
