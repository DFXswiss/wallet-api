jest.mock('../../src/sync/sync-app', () => ({ runFromProcess: jest.fn(async () => undefined) }));

import { runFromProcess } from '../../src/sync/sync-app';

describe('sync entry', () => {
  it('starts the sync service from the process', async () => {
    await import('../../src/sync/main');
    expect(runFromProcess).toHaveBeenCalledWith();
  });
});
