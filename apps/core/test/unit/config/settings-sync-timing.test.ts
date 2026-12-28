import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  setSettingsSyncCount,
  startSettingsSyncStep,
  timeSettingsSyncStep,
  withSettingsSyncTiming,
} from '@core/config/settings/settings-sync-timing.js';
import { logger } from '@core/infrastructure/logging/logger.js';

const pool = { totalCount: 5, idleCount: 0, waitingCount: 3 };

describe('settings sync timing', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['performance', 'setInterval', 'setTimeout'] });
    vi.spyOn(logger, 'info').mockReturnValue(undefined);
    vi.spyOn(logger, 'warn').mockReturnValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('logs the time of each step, the counts and the pool state', async () => {
    const sync = withSettingsSyncTiming(
      { appId: 'app:one', pool },
      async () => {
        setSettingsSyncCount('conversations', 12);
        for (let attempt = 0; attempt < 2; attempt += 1) {
          await timeSettingsSyncStep('export', () => sleep(200));
        }
        return 'done';
      },
    );
    await vi.advanceTimersByTimeAsync(400);

    await expect(sync).resolves.toBe('done');
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        appId: 'app:one',
        totalMs: 400,
        stepMs: { export: 400 },
        counts: { conversations: 12 },
        pool: { total: 5, idle: 0, waiting: 3 },
      }),
      'Settings sync finished',
    );
  });

  it('names the step that is running when a sync hangs', async () => {
    void withSettingsSyncTiming({ pool }, () =>
      timeSettingsSyncStep('import', () => {
        startSettingsSyncStep('leaseWait');
        return new Promise(() => undefined);
      }),
    );
    await vi.advanceTimersByTimeAsync(30_000);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ runningSteps: ['import', 'leaseWait'] }),
      'Settings sync is still running',
    );
  });

  it('logs the database error code without the query or its values', async () => {
    const databaseError = Object.assign(
      new Error('duplicate value "private-value"'),
      { code: '23505', table: 'provider_accounts', detail: 'private-value' },
    );
    const failure = new Error('Failed query: params: private-value', {
      cause: databaseError,
    });

    await expect(
      withSettingsSyncTiming({}, () => Promise.reject(failure)),
    ).rejects.toBe(failure);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        failure: expect.objectContaining({
          code: '23505',
          table: 'provider_accounts',
        }),
      }),
      'Settings sync failed',
    );
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(
      'private-value',
    );
  });

  it('gives a code to a connection timeout from the pool', async () => {
    const failure = new Error('timeout exceeded when trying to connect');

    await expect(
      withSettingsSyncTiming({}, () => Promise.reject(failure)),
    ).rejects.toBe(failure);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        failure: expect.objectContaining({ code: 'POOL_CONNECT_TIMEOUT' }),
      }),
      'Settings sync failed',
    );
  });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
