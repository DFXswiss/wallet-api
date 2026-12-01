import { SyncMetrics } from '../../src/sync/metrics';

describe('SyncMetrics', () => {
  it('counts, sets, and renders in the Prometheus text format', () => {
    const metrics = new SyncMetrics();
    metrics.inc('b_total', 'Counter.', { job: 'x', result: 'ok' });
    metrics.inc('b_total', 'Counter.', { result: 'ok', job: 'x' }, 2);
    metrics.inc('c_total', 'No labels.');
    metrics.set('a_gauge', 'Gauge.', { name: 'say "hi"\\\n' }, 1.5);
    expect(metrics.get('b_total', { job: 'x', result: 'ok' })).toBe(3);
    expect(metrics.get('c_total')).toBe(1);
    expect(metrics.get('missing')).toBeUndefined();
    expect(metrics.render()).toBe(
      [
        '# HELP a_gauge Gauge.',
        '# TYPE a_gauge gauge',
        'a_gauge{name="say \\"hi\\"\\\\\\n"} 1.5',
        '# HELP b_total Counter.',
        '# TYPE b_total counter',
        'b_total{job="x",result="ok"} 3',
        '# HELP c_total No labels.',
        '# TYPE c_total counter',
        'c_total 1',
        '',
      ].join('\n'),
    );
  });
});
