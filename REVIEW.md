# Review

Read [CONTRIBUTING.md](CONTRIBUTING.md) first. Its guidelines stay in force. The checklist below comes first in every
review of this repository.

## Architecture rule

The rule is [docs/architecture-rule.md](docs/architecture-rule.md). **Any deviation from it is a defect.** It is
blocking, it is never a hint, and it is not waived because the code existed before or because the migration
([docs/sync-migration-plan.md](docs/sync-migration-plan.md)) has not reached that place yet: a pull request may remove
violations, it may not add or extend one.

Check every pull request for each of these points; each one that is not met is a defect:

1. No endpoint (controller, guard, interceptor, pipe, filter, or any service it calls) reaches anything but the database
   of wallet-api while it answers a request: no HTTP, no RPC, no websocket, no DNS lookup, no forwarding, no call of
   another program, also not "only as a fallback", "only on a cache miss", or "only in one environment".
2. Data an endpoint needs from outside is read from a table that the sync service fills. When it is missing or too old,
   the endpoint says so (with the time of the last sync) or writes a request row; it does not fetch it.
3. Whatever has to go out (a signed transaction, a lookup) is written to the database by the endpoint and taken out by
   the sync service.
4. HTTP, RPC, and socket clients, provider settings, and provider credentials exist only in `src/sync/` and in the sync
   container. Code outside `src/sync/` does not import `src/sync/`.
5. The CI job "Architecture rule" has no red case that the base branch does not have; every route has a case in
   `test/architecture/endpoints-offline.spec.ts`. A pull request that adds a route adds its case.
6. Client changes (`@dfx.swiss/core`, `@dfx.swiss/wallet`, the app) address only wallet-api (`<api>/v1/wallet/`), never
   a provider or another service.
7. A document that contradicts the rule is corrected in the same pull request.
