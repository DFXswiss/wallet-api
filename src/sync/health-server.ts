import { IncomingMessage, Server, ServerResponse, createServer } from 'node:http';
import type { JobHealth } from './job-runner';
import type { SyncMetrics } from './metrics';

/** A check of a module besides its jobs, for example the lag of the Electrum index behind its node. */
export type HealthCheck = { name: string; status: 'ok' | 'degraded' | 'unhealthy'; reason?: string } & Record<
  string,
  unknown
>;

export type HealthSource = { health(): JobHealth[]; checks(): HealthCheck[] };

/**
 * The sync service's own small HTTP listener for the container platform: `GET /health` and `GET /metrics`
 * (Prometheus text). It serves nothing else and reaches nothing; wallet-api never calls it.
 *
 * `/health` answers `unhealthy` (503) while a job has no recent success or a check is unhealthy, `degraded` (200, the data is served but
 * behind, for example while the Electrum index catches up with its node) while a check is degraded, and `ok` (200)
 * otherwise; the body names the jobs and the checks.
 */
export function healthHandler(source: HealthSource, metrics: SyncMetrics) {
  return (request: IncomingMessage, response: ServerResponse): void => {
    const path = (request.url ?? '/').split('?')[0];
    if (request.method !== 'GET') {
      response.writeHead(405, { allow: 'GET' }).end();
      return;
    }
    if (path === '/health') {
      const jobs = source.health();
      const checks = source.checks();
      const unhealthy = !jobs.every((job) => job.healthy) || checks.some((check) => check.status === 'unhealthy');
      const status = unhealthy
        ? 'unhealthy'
        : checks.some((check) => check.status !== 'ok')
          ? 'degraded'
          : 'ok';
      response
        .writeHead(status === 'unhealthy' ? 503 : 200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ status, jobs, checks }));
      return;
    }
    if (path === '/metrics') {
      response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' }).end(metrics.render());
      return;
    }
    response.writeHead(404).end();
  };
}

export class HealthServer {
  private readonly server: Server;

  constructor(source: HealthSource, metrics: SyncMetrics) {
    this.server = createServer(healthHandler(source, metrics));
  }

  listen(port: number, host: string): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        this.server.off('error', reject);
        resolve((this.server.address() as { port: number }).port);
      });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}
