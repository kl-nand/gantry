import { AsyncLocalStorage } from 'node:async_hooks';

import { logger } from '../../infrastructure/logging/logger.js';

const STILL_RUNNING_LOG_INTERVAL_MS = 30_000;

interface PoolCounts {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
}

interface SettingsSyncTiming {
  stepMs: Record<string, number>;
  counts: Record<string, number>;
  running: Map<symbol, string>;
}

const timingStorage = new AsyncLocalStorage<SettingsSyncTiming>();

/**
 * Logs how long each part of one settings sync takes. Steps can nest, for
 * example `import` includes `leaseWait`, `reconcile` and `reload`. Logs step names, counts
 * and error codes only, never settings values or database error text.
 */
export async function withSettingsSyncTiming<T>(
  input: { appId?: string; createdBy?: string; pool?: PoolCounts },
  fn: () => Promise<T>,
): Promise<T> {
  const timing: SettingsSyncTiming = {
    stepMs: {},
    counts: {},
    running: new Map(),
  };
  const startedAt = performance.now();
  const poolAtStart = poolCounts(input.pool);
  const context = () => ({
    appId: input.appId,
    createdBy: input.createdBy,
    totalMs: elapsedMs(startedAt),
    stepMs: { ...timing.stepMs },
    counts: { ...timing.counts },
    poolAtStart,
    pool: poolCounts(input.pool),
  });
  const heartbeat = setInterval(() => {
    logger.warn(
      { ...context(), runningSteps: [...timing.running.values()] },
      'Settings sync is still running',
    );
  }, STILL_RUNNING_LOG_INTERVAL_MS);
  heartbeat.unref();
  try {
    const result = await timingStorage.run(timing, fn);
    logger.info(context(), 'Settings sync finished');
    return result;
  } catch (err) {
    logger.warn(
      { ...context(), failure: describeSyncFailure(err) },
      'Settings sync failed',
    );
    throw err;
  } finally {
    clearInterval(heartbeat);
  }
}

/** Adds the step's time to the current sync. Outside a sync it only runs fn. */
export async function timeSettingsSyncStep<T>(
  step: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const stop = startSettingsSyncStep(step);
  try {
    return await fn();
  } finally {
    stop();
  }
}

/** For a step that ends inside a callback. Only the first stop call counts. */
export function startSettingsSyncStep(step: string): () => void {
  const timing = timingStorage.getStore();
  if (!timing) return () => undefined;
  const startedAt = performance.now();
  const key = Symbol(step);
  timing.running.set(key, step);
  return () => {
    if (!timing.running.delete(key)) return;
    timing.stepMs[step] = (timing.stepMs[step] ?? 0) + elapsedMs(startedAt);
  };
}

export function setSettingsSyncCount(name: string, value: number): void {
  const timing = timingStorage.getStore();
  if (timing) timing.counts[name] = value;
}

// The outer database error message holds the query parameters, so report the
// innermost cause by name, code and table instead of by message.
function describeSyncFailure(err: unknown): Record<string, unknown> {
  let cause = err;
  for (
    let depth = 0;
    depth < 10 && cause instanceof Error && cause.cause instanceof Error;
    depth += 1
  ) {
    cause = cause.cause;
  }
  if (!(cause instanceof Error)) return { name: typeof cause };
  const { code, table, constraint } = cause as Error & {
    code?: unknown;
    table?: unknown;
    constraint?: unknown;
  };
  return {
    name: cause.name,
    code: code ?? connectionFailureCode(cause.message),
    table,
    constraint,
  };
}

// The pg driver gives these failures a fixed message and no code.
function connectionFailureCode(message: string): string | undefined {
  if (message === 'timeout exceeded when trying to connect') {
    return 'POOL_CONNECT_TIMEOUT';
  }
  if (message === 'Query read timeout') return 'QUERY_READ_TIMEOUT';
  if (message.startsWith('Connection terminated')) {
    return 'CONNECTION_TERMINATED';
  }
  return undefined;
}

function poolCounts(pool: PoolCounts | undefined) {
  if (!pool) return undefined;
  return {
    total: pool.totalCount,
    idle: pool.idleCount,
    waiting: pool.waitingCount,
  };
}

function elapsedMs(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}
