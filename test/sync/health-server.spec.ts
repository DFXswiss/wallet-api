import { HealthServer, healthHandler } from '../../src/sync/health-server';
import type { JobHealth } from '../../src/sync/job-runner';
import { SyncMetrics } from '../../src/sync/metrics';

describe('HealthServer', () => {
  let jobs: JobHealth[];
  let server: HealthServer;
  let base: string;
  const metrics = new SyncMetrics();
  metrics.inc('wallet_sync_test_total', 'Test.');

  beforeAll(async () => {
    server = new HealthServer({ health: () => jobs }, metrics);
    base = `http://127.0.0.1:${await server.listen(0, '127.0.0.1')}`;
  });

  afterAll(() => server.close());

  const healthyJob: JobHealth = { job: 'a', lastSuccessAt: null, lastError: null, healthy: true };

  it('answers 200 while every job is healthy', async () => {
    jobs = [healthyJob];
    const response = await fetch(`${base}/health?x=1`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok', jobs });
  });

  it('answers 503 when a job is not', async () => {
    jobs = [healthyJob, { ...healthyJob, job: 'b', healthy: false, lastError: 'down' }];
    const response = await fetch(`${base}/health`);
    expect(response.status).toBe(503);
    expect((await response.json()).status).toBe('unhealthy');
  });

  it('serves the metrics', async () => {
    const response = await fetch(`${base}/metrics`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/plain');
    expect(await response.text()).toContain('wallet_sync_test_total 1');
  });

  it('answers 404 for other paths and 405 for other methods', async () => {
    expect((await fetch(`${base}/other`)).status).toBe(404);
    const post = await fetch(`${base}/health`, { method: 'POST' });
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET');
  });

  it('treats a request without a URL as the root path', () => {
    const response = { writeHead: jest.fn(() => response), end: jest.fn() };
    healthHandler({ health: () => [] }, metrics)({ method: 'GET' } as never, response as never);
    expect(response.writeHead).toHaveBeenCalledWith(404);
  });

  it('rejects when the port is taken', async () => {
    const port = Number(new URL(base).port);
    await expect(new HealthServer({ health: () => [] }, metrics).listen(port, '127.0.0.1')).rejects.toThrow(
      'EADDRINUSE',
    );
  });
});
