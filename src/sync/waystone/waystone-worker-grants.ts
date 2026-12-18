/**
 * The rights of a dedicated database role of the shared Waystone worker (docs/sync-service.md, "Welcome grant",
 * "Dedicated worker"): a sync process with `SYNC_MODULES=waystone` that runs only the core job and the job of the shared
 * mode with its welcome grant, connected as a role of its own that is no member of `wallet_sync` (or of any other role).
 * The infrastructure creates the role and runs these statements before the worker starts; nothing in this repository
 * runs them outside the tests, and no migration grants anything to that role, so a later migration that the job needs
 * names its rights here too. `test/sync/waystone/waystone-grant.db-spec.ts` runs the job under a role with exactly
 * these rights and nothing else.
 *
 * Every right below is one the job uses: the job state of the runner (`sync_job_state`), the node state, the scripts of
 * the live addresses, the faucet requests it fails, the payments and grants it submits, confirms or rejects, the
 * scanned blocks, the UTXOs and the incoming outputs of the live addresses, and the reserve inputs of the grants.
 */
export function waystoneWorkerGrants(role: string): string[] {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) {
    throw new Error('the role of the Waystone worker must be a lower-case SQL identifier');
  }
  const to = `TO "${role}"`;
  return [
    `GRANT SELECT, INSERT, UPDATE ON "sync_job_state" ${to}`,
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
