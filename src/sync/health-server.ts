import { IncomingMessage, Server, ServerResponse, createServer } from 'node:http';
import type { JobHealth } from './job-runner';
import type { SyncMetrics } from './metrics';

export type HealthSource = { health(): JobHealth[] };

/**
 * The sync service's own small HTTP listener for the container platform: `GET /health` (200 while every job is
 * healthy, else 503, with the jobs as JSON) and `GET /metrics` (Prometheus text). It serves nothing else and reaches
 * nothing; wallet-api never calls it.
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
      const healthy = jobs.every((job) => job.healthy);
      response
        .writeHead(healthy ? 200 : 503, { 'content-type': 'application/json' })
        .end(JSON.stringify({ status: healthy ? 'ok' : 'unhealthy', jobs }));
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
