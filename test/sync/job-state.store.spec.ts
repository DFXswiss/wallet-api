import { JobStateStore, MAX_ERROR_LENGTH, errorText } from '../../src/sync/job-state.store';
import { RecordingDb } from './support/fakes';

describe('JobStateStore', () => {
  it('records run, success, and failure of a job', async () => {
    const db = new RecordingDb();
    const store = new JobStateStore(db);
    await store.recordRun('bitcoin.tip');
    await store.recordSuccess('bitcoin.tip', 3);
    await store.recordFailure('bitcoin.tip', new TypeError('bad'));
    expect(db.calls.map((call) => call.params)).toEqual([
      ['bitcoin.tip'],
      ['bitcoin.tip', 3],
      ['bitcoin.tip', 'TypeError: bad'],
    ]);
    expect(db.calls.every((call) => call.sql.includes('"sync_job_state"'))).toBe(true);
  });
});

describe('errorText', () => {
  it('names errors and other values', () => {
    expect(errorText(new Error('x'))).toBe('Error: x');
    expect(errorText('plain')).toBe('plain');
  });

  it('cuts long texts', () => {
    const text = errorText('a'.repeat(MAX_ERROR_LENGTH * 2));
    expect(text).toHaveLength(MAX_ERROR_LENGTH);
    expect(text.endsWith('…')).toBe(true);
  });
});
