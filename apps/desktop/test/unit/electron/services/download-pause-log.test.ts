import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What the two background downloads write while the connection keeps dropping.
 *
 * What breaks if this file fails: app.log gets "connection churning, letting it
 * settle" every few seconds for a minute and a half, which buries the lines that
 * say why it dropped; or the pause is never mentioned at all.
 */

const engine = { isConnected: () => true };
const storage = {};
vi.mock('../../../../electron/shared', () => ({
  getStorage: () => storage,
  getSyncEngine: () => engine,
  getCurrentAccountId: () => 'acct-asha-home-test--imap.home.test',
  getAllAccountRuntimes: () => [],
  getMainWindow: () => null,
  sendToWindow: () => {},
}));
vi.mock('../../../../electron/services/core-db', () => ({ getMeta: () => null, setMeta: () => {} }));

import { startBackfillScheduler, stopBackfillScheduler } from '../../../../electron/services/backfill-scheduler';
import { kickBodyPrefetchScheduler, startBodyPrefetchScheduler, stopBodyPrefetchScheduler } from '../../../../electron/services/body-prefetch-scheduler';
import { INSTABILITY_WINDOW_MS, markConnectionUnstable } from '../../../../electron/services/connection-health';

let lines: string[];
const paused = (name: string) => lines.filter((line) => line.includes(`[${name}] skipping`));

beforeEach(() => {
  vi.useFakeTimers();
  lines = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...args) => { lines.push(args.join(' ')); });
});
afterEach(() => {
  stopBackfillScheduler();
  stopBodyPrefetchScheduler();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('downloads held back by a connection that keeps dropping', () => {
  it('say so once, however often they come by, and without the account address', async () => {
    startBackfillScheduler();
    startBodyPrefetchScheduler();
    const churn = () => { markConnectionUnstable(engine); markConnectionUnstable(engine); };
    await vi.advanceTimersByTimeAsync(19_000);
    churn();
    await vi.advanceTimersByTimeAsync(INSTABILITY_WINDOW_MS / 2);
    kickBodyPrefetchScheduler();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(paused('Backfill')).toHaveLength(1);
    expect(paused('BodyPrefetch')).toHaveLength(1);
    expect(paused('Backfill')[0]).not.toContain('asha');
  });
});
