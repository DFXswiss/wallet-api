import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { IncomingMessage, Server, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { DataSource } from 'typeorm';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore, SpendTransaction } from '../../src/bitcoin/bitcoin-send.store';
import { MempoolAncestor } from '../../src/bitcoin/package-fee';
import { PrepareLimiter } from '../../src/bitcoin/prepare-limiter';
import { SubmitLimiter } from '../../src/bitcoin/submit-limiter';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatures } from '../../src/config/wallet-features';
import { API_ROLE } from '../../src/database/database-roles';
import { allFamiliesOn } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';

// The app of test/send/bitcoin-speed-up-volume.db-spec.ts, in a process of its own: the spec starts it with
// `child_process.fork` and the repository's ts-node, so the service runs with the heap of the service alone, without
// jest and its compiler in the process (docs/100-ms-rule.md, section 2, counts every wait inside the service, the event
// loop's too). It boots AppModule as bitcoin-speed-up-accounts.http.db-spec.ts does, with `bitcoinSpeedUp` on (off with
// SPEED_UP_BASELINE=1, the baseline of `POST account`) and `transactionPasskeyConfirmation` off (its switch:
// `src/config/environments/<env>.ts`; the confirmation check of `POST submit` is therefore not timed), the budgets of
// prepare and submit replaced (one map lookup each; the runs would use them up) and the wait of submit for the
// broadcaster settable. It times every request from the HTTP server's `request` event (request line and headers
// received) to the response's `finish` event (last byte handed to the transport), times the reads of the store the
// spec names in this process as well, and answers the spec over IPC. Run only by that spec; not a test itself.

const REGTEST = 'BitcoinRegtest';

type Message = { id: number; type: string; [key: string]: unknown };
type Runner = { query: (sql: string, parameters?: unknown[]) => Promise<any> };

function roleUrl(role: string): string {
  const url = new URL(process.env.DATABASE_URL as string);
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

async function main(): Promise<void> {
  // The spec's process went away (ended, killed), also while this one still boots: this one ends too, with its server
  // and its database sessions.
  process.on('disconnect', () => process.exit(1));
  // How long submit waits for the broadcaster to try the payment once (develop's `DEFAULT_SUBMIT_TIMING`: 5,000 ms).
  const timing = { waitMs: 300, pollMs: 20 };
  const { AppModule } = await import('../../src/app.module');
  const { configureWalletApp } = await import('../../src/app-setup');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(WalletFamilies)
    .useValue(allFamiliesOn())
    .overrideProvider(WalletFeatures)
    .useValue(
      featuresWith({
        bitcoinSpeedUp: process.env.SPEED_UP_BASELINE !== '1',
        transactionPasskeyConfirmation: false,
      }),
    )
    .overrideProvider(BitcoinSendService)
    .useFactory({
      factory: (config: ConfigService, sendStore: BitcoinSendStore, features: WalletFeatures) =>
        new BitcoinSendService(config, sendStore, timing, features),
      inject: [ConfigService, BitcoinSendStore, WalletFeatures],
    })
    .overrideProvider(PrepareLimiter)
    .useValue({ take: () => undefined })
    .overrideProvider(SubmitLimiter)
    .useValue({ take: () => undefined })
    .compile();
  const app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
  configureWalletApp(app, 'loc', process.env.PASSKEY_ORIGIN as string);
  await app.listen(0, '127.0.0.1');

  let peakHeapUsed = 0;
  const sampleHeap = () => (peakHeapUsed = Math.max(peakHeapUsed, process.memoryUsage().heapUsed));
  const served: number[] = [];
  (app.getHttpServer() as Server).prependListener('request', (_request: IncomingMessage, response: ServerResponse) => {
    const start = performance.now();
    response.on('finish', () => {
      served.push(performance.now() - start);
      sampleHeap();
    });
  });

  // The reads of the store, as role wallet_api, timed here too.
  const api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
  await api.initialize();
  const store = new BitcoinSendStore(api);
  const reads: Record<string, (runner: Runner, args: any) => Promise<unknown>> = {
    speedUpParents: (runner, { tips, limit }) => store.speedUpParents(REGTEST, tips, limit, runner as never),
    // The read of `speedUpParents` before it walked all rows at once (the figures "before"): one walk per row.
    oneWalkPerRow: async (runner, { tips, limit }) => {
      const read = new SpendTransaction(runner as never, REGTEST);
      const distinct = [...new Set(tips as string[])].sort();
      const ancestors = new Map<string, Map<string, MempoolAncestor>>();
      for (const txid of distinct) {
        ancestors.set(txid, await read.mempoolAncestors([txid], limit));
      }
      return read.staleInputs(distinct);
    },
    outgoingOfAccount: (runner, { account, speedUp }) =>
      store.outgoingOfAccount(account, REGTEST, 7 * 24 * 3_600_000, 50, null, runner as never, speedUp),
    lockOutgoing: (runner, { txid, account, speedUp }) =>
      new SpendTransaction(runner as never, REGTEST).lockOutgoing(txid, account, null, speedUp),
    staleInputs: (runner, { txids }) => new SpendTransaction(runner as never, REGTEST).staleInputs(txids),
  };

  /**
   * Runs a read once to warm up and `runs` times on a runner that counts statements and times each of them as the
   * service runs it: from handing it to the database client to the rows it answers (docs/100-ms-rule.md, section 1:
   * a statement behind a call that alone takes longer than 100 ms breaks the rule).
   */
  async function measure(name: string, args: unknown, runs: number) {
    await reads[name](api, args);
    const times: number[] = [];
    const statementTimes: number[] = [];
    let statements = 0;
    for (let run = 0; run < runs; run++) {
      let count = 0;
      const runner = {
        query: async (sql: string, parameters?: unknown[]) => {
          count++;
          const at = performance.now();
          try {
            return await api.query(sql, parameters);
          } finally {
            statementTimes.push(performance.now() - at);
          }
        },
      };
      const start = performance.now();
      await reads[name](runner, args);
      times.push(performance.now() - start);
      statements = count;
      sampleHeap();
    }
    return { statements, times, statementTimes };
  }

  const answer = (id: number, body: Record<string, unknown>) => process.send?.({ id, ...body });
  process.on('message', (message: Message) => {
    void (async () => {
      try {
        switch (message.type) {
          case 'durations':
            answer(message.id, { durations: served.splice(0) });
            break;
          case 'waitMs':
            timing.waitMs = message.waitMs as number;
            answer(message.id, {});
            break;
          case 'measure':
            answer(message.id, await measure(message.read as string, message.args, message.runs as number));
            break;
          case 'heap':
            sampleHeap();
            answer(message.id, { peakHeapUsed, heapUsed: process.memoryUsage().heapUsed });
            break;
          case 'stop':
            await app.close();
            await api.destroy();
            // Exits once the answer is handed to the channel.
            process.send?.({ id: message.id }, () => process.exit(0));
        }
      } catch (error) {
        answer(message.id, { error: String((error as Error)?.stack ?? error) });
      }
    })();
  });
  process.send?.({ id: 0, url: (await app.getUrl()).replace('[::1]', '127.0.0.1') });
}

main().catch((error) => {
  process.send?.({ id: 0, error: String((error as Error)?.stack ?? error) });
  process.exit(1);
});
