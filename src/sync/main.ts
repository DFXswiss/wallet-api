// Entry of the `wallet-sync` process (docs/sync-migration-plan.md, 2.1): the same image as wallet-api, started with
// `sync` (docker/entrypoint.sh). It is the only process that reaches providers and other programs.
import { runFromProcess } from './sync-app';

void runFromProcess();
