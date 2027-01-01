import { HealthCheck, HealthServer, healthHandler } from '../../src/sync/health-server';
import type { JobHealth } from '../../src/sync/job-runner';
import { SyncMetrics } from '../../src/sync/metrics';

describe('HealthServer', () => {
  let jobs: JobHealth[];
  let checks: HealthCheck[];
  let server: HealthServer;
  let base: string;
  const metrics = new SyncMetrics();
  metrics.inc('wallet_sync_test_total', 'Test.');
  const empty = { health: () => [], checks: () => [] };

  beforeAll(async () => {
    server = new HealthServer({ health: () => jobs, checks: () => checks }, metrics);
    base = `http://127.0.0.1:${await server.listen(0, '127.0.0.1')}`;
  });

  afterAll(() => server.close());

  const healthyJob: JobHealth = { job: 'a', lastSuccessAt: null, lastError: null, healthy: true };
  const okCheck: HealthCheck = { name: 'bitcoin.Bitcoin.index', status: 'ok', lagBlocks: 0 };
  const behind: HealthCheck = {
    name: 'bitcoin.Bitcoin.index',
    status: 'degraded',
    reason: 'index behind node',
    lagBlocks: 5,
  };

  it('answers 200 ok while every job is healthy and every check ok', async () => {
    jobs = [healthyJob];
    checks = [okCheck];
    const response = await fetch(`${base}/health?x=1`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok', jobs, checks });
  });

  it('answers 200 degraded with the check while the data is behind', async () => {
    jobs = [healthyJob];
    checks = [okCheck, behind];
    const response = await fetch(`${base}/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'degraded', jobs, checks });
  });

  it('answers 503 unhealthy when a job is not, also with a degraded check', async () => {
    jobs = [healthyJob, { ...healthyJob, job: 'b', healthy: false, lastError: 'down' }];
    checks = [behind];
    const response = await fetch(`${base}/health`);
    expect(response.status).toBe(503);
    expect((await response.json()).status).toBe('unhealthy');
  });

  it('answers 200 degraded while only an independent job fails, and 503 once another one does', async () => {
    const independent: JobHealth = { ...healthyJob, job: 'apart', healthy: false, independent: true };
    jobs = [healthyJob, independent];
    checks = [okCheck];
    const response = await fetch(`${base}/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'degraded', jobs, checks });
    jobs = [{ ...healthyJob, healthy: false }, independent];
    expect((await fetch(`${base}/health`)).status).toBe(503);
  });

  it('answers 503 unhealthy when a check is, although every job is healthy', async () => {
    jobs = [healthyJob];
    checks = [behind, { name: 'evm', status: 'unhealthy', reason: 'not configured' }];
    const response = await fetch(`${base}/health`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'unhealthy', jobs, checks });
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
    healthHandler(empty, metrics)({ method: 'GET' } as never, response as never);
    expect(response.writeHead).toHaveBeenCalledWith(404);
  });

  it('rejects when the port is taken', async () => {
    const port = Number(new URL(base).port);
    await expect(new HealthServer(empty, metrics).listen(port, '127.0.0.1')).rejects.toThrow('EADDRINUSE');
  });
});
