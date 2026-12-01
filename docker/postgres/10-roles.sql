-- Local development only (docker-compose.yml): the two group roles of src/database/database-roles.ts and a login
-- for the sync container. In the environments the infrastructure creates the logins with their own passwords.
CREATE ROLE wallet_api NOLOGIN;
CREATE ROLE wallet_sync NOLOGIN;
CREATE ROLE wallet_sync_local LOGIN PASSWORD 'wallet_sync_local' IN ROLE wallet_sync;
