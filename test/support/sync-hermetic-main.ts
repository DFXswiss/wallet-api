// The process of the hermetic sync service (test/support/sync-hermetic.ts): only in the Docker stage `e2e`, start
// command `sync-hermetic` (docker/e2e-entrypoint.sh). The default build never compiles it.
import { defaultHermeticBase, runHermetic } from './sync-hermetic';

void runHermetic(process, defaultHermeticBase());
