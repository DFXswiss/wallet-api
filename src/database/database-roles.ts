/**
 * The two database roles of docs/sync-migration-plan.md, 2.1. They are group roles without login: the infrastructure
 * creates the login users (with their passwords) as members, so no password is in this repository.
 *
 * - `wallet_api`: the endpoints. Reads everything, writes its own tables and the request columns of the sync tables.
 * - `wallet_sync`: the sync service. Writes the synced rows and the status columns, reads the requests.
 *
 * The grants make a write of the wrong side fail. The migrations create the roles when the migrating user may
 * (superuser or CREATEROLE); otherwise the infrastructure creates them first, and the grants follow on the next
 * migration that runs. A grant to a role that does not exist is skipped, so no environment breaks on it.
 */
export const API_ROLE = 'wallet_api';
export const SYNC_ROLE = 'wallet_sync';

export type DatabaseRole = typeof API_ROLE | typeof SYNC_ROLE;

/** SQL that creates the role without login unless it exists or the migrating user may not create roles. */
export function createRoleSql(role: DatabaseRole): string {
  return `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}')
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolcreaterole)) THEN
    CREATE ROLE "${role}" NOLOGIN;
  END IF;
END $$`;
}

/** SQL that runs `statement` (a GRANT or REVOKE naming the role) only when the role exists. */
export function forRoleSql(role: DatabaseRole, statement: string): string {
  return `DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
    EXECUTE '${statement.replace(/'/g, "''")}';
  END IF;
END $$`;
}
