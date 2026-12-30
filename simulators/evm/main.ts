import { EvmSimulator } from './server';

// The start of the EVM simulator container of `dev` and `stg` (docs/sync-service.md, "EVM simulator").
//
// EVM_SIMULATOR_PORT: the port, 8545 by default. EVM_SIMULATOR_STORAGE: the file that keeps the chains, on a volume.

async function main(): Promise<void> {
  if (process.env.ENVIRONMENT === 'prd') {
    throw new Error('the EVM simulator does not run when ENVIRONMENT is prd');
  }
  const port = Number(process.env.EVM_SIMULATOR_PORT || 8545);
  const storage = process.env.EVM_SIMULATOR_STORAGE;
  if (!storage) {
    throw new Error('EVM_SIMULATOR_STORAGE is required: without it every restart is another chain');
  }
  const simulator = new EvmSimulator({ storage });
  await simulator.listen(port, '0.0.0.0');
  process.stdout.write(`EVM simulator listens on port ${port}\n`);
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => void simulator.close());
  }
}

main().catch((error: Error) => {
  process.stderr.write(`EVM simulator did not start: ${error.message}\n`);
  process.exitCode = 1;
});
