/**
 * The two database roles of docs/sync-migration-plan.md, 2.1. They are group roles without login: the infrastructure
 * creates the login users (with their passwords) as members, so no password is in this repository.
 *
 * - `wallet_api`: the endpoints. Reads everything except the sync service's own `btc_probe_turn`, writes its own tables
 *   and the request columns of the sync tables.
 * - `wallet_sync`: the sync service. Writes the synced rows, the status columns and its own `btc_probe_turn`, reads the
 *   requests.
 *
 * The grants make a write of the wrong side fail. A migration that grants to the roles first requires them
 * ({@link requireRoleSql}): it creates a missing role when the migrating user may (superuser or CREATEROLE), and fails
 * otherwise, so the migration is not recorded without its grants. Where the migrating user may not create roles, the
 * infrastructure creates both roles before the first deploy of the sync service.
 */
export const API_ROLE = 'wallet_api';
export const SYNC_ROLE = 'wallet_sync';

export type DatabaseRole = typeof API_ROLE | typeof SYNC_ROLE;

/** Start of the error a migration raises for a missing role. */
export const MISSING_ROLE_ERROR = 'database role';

/**
 * SQL that makes sure the role exists: it creates it without login when it is missing and the migrating user may
 * create roles, and raises an error when it is missing otherwise.
 */
export function requireRoleSql(role: DatabaseRole): string {
  return `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolcreaterole)) THEN
      CREATE ROLE "${role}" NOLOGIN;
    ELSE
      RAISE EXCEPTION '${MISSING_ROLE_ERROR} ${role} is missing and % may not create it: create the roles ${API_ROLE} and ${SYNC_ROLE} first (docs/sync-service.md)', current_user;
    END IF;
  END IF;
END $$`;
}
