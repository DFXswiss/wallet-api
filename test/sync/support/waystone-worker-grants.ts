/**
 * The least rights of the isolated shared Waystone worker's own database role, for the least-privilege test
 * (`test/sync/waystone/waystone-grant.db-spec.ts`; docs/sync-service.md, "Welcome grant", "Isolated worker"): a role
 * that is no member of `wallet_sync` or of any other role, running only `waystoneModule()`. The infrastructure grants
 * them to its role outside this repository; nothing here grants anything to a role in production.
 *
 * Every right is one the job uses: the columns of the job state its runner writes, the node state, the scripts of the
 * live addresses, the faucet requests it fails, the payments and grants it submits, confirms or rejects, the scanned
 * blocks, the UTXOs and incoming outputs of the live addresses, and the reserve inputs of the grants.
 */
export function waystoneWorkerGrants(role: string): string[] {
  const to = `TO "${role}"`;
  const jobState = `"job", "lag_seconds", "last_error", "last_error_at", "last_run_at", "last_success_at"`;
  return [
    `GRANT SELECT (${jobState}), INSERT (${jobState}), UPDATE (${jobState}) ON "sync_job_state" ${to}`,
    `GRANT SELECT, INSERT, UPDATE ON "waystone_node_state" ${to}`,
    `GRANT SELECT ("script_pubkey") ON "waystone_live_address" ${to}`,
    `GRANT SELECT ("id", "address", "status", "block_hash", "attempt_height", "created_at") ON "waystone_faucet_request" ${to}`,
    `GRANT UPDATE ("status", "reason", "updated_at") ON "waystone_faucet_request" ${to}`,
    `GRANT SELECT ("id", "txid", "signed_tx", "status", "attempt_height", "created_at", "block_hash", "height", ` +
      `"submitted_at", "submit_count", "queue_checked_at") ON "waystone_payment" ${to}`,
    `GRANT UPDATE ("status", "block_hash", "height", "reason", "attempt_height", "updated_at", "submitted_at", ` +
      `"submit_count", "queue_checked_at") ON "waystone_payment" ${to}`,
    `GRANT SELECT, INSERT, DELETE ON "waystone_utxo" ${to}`,
    `GRANT SELECT, INSERT, DELETE ON "waystone_chain_block" ${to}`,
    `GRANT SELECT, INSERT, DELETE ON "waystone_incoming" ${to}`,
    `GRANT SELECT ON "waystone_grant" ${to}`,
    `GRANT UPDATE ("status", "txid", "signed_tx", "fee_sats", "block_hash", "height", "reason", "attempt_height", ` +
      `"submitted_at", "submit_count", "queue_checked_at", "signed_at", "updated_at") ON "waystone_grant" ${to}`,
    `GRANT SELECT, INSERT ON "waystone_grant_input" ${to}`,
  ];
}
