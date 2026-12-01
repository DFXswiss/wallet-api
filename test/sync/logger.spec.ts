import { JsonLogger } from '../../src/sync/logger';

describe('JsonLogger', () => {
  it('writes one JSON line per entry and reduces errors to their text', () => {
    const lines: [string, string][] = [];
    const logger = new JsonLogger(
      (level, line) => lines.push([level, line]),
      () => new Date('2026-12-01T00:00:00.000Z'),
    );
    logger.info('started', { port: 1 });
    logger.warn('slow');
    logger.error('failed', { error: new Error('boom') });
    expect(lines.map(([level]) => level)).toEqual(['info', 'warn', 'error']);
    expect(lines.map(([, line]) => JSON.parse(line))).toEqual([
      { time: '2026-12-01T00:00:00.000Z', level: 'info', service: 'wallet-sync', message: 'started', port: 1 },
      { time: '2026-12-01T00:00:00.000Z', level: 'warn', service: 'wallet-sync', message: 'slow' },
      {
        time: '2026-12-01T00:00:00.000Z',
        level: 'error',
        service: 'wallet-sync',
        message: 'failed',
        error: 'Error: boom',
      },
    ]);
  });

  it('writes to stdout and stderr by default', () => {
    const out = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const logger = new JsonLogger();
      logger.info('a');
      logger.error('b');
      expect(out).toHaveBeenCalledWith(expect.stringContaining('"message":"a"'));
      expect(err).toHaveBeenCalledWith(expect.stringContaining('"message":"b"'));
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });
});
