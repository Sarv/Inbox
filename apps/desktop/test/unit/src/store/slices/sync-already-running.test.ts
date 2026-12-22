import { FAILURE_CODES } from '@sarvinbox/core/user-facing-error';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../../src/components/email-list/CategoryBadges', () => ({
  clearCategoryBadgeCache: vi.fn(),
}));
vi.mock('../../../../../src/utils/remote-images', () => ({
  refreshEmailedAddresses: vi.fn(),
}));

// A sync request that lands while another sync runs is a no-op, not a
// failure. Changed deliberately (CASA 6.2.1): the window used to find
// "already in progress" in `result.error`; main's failure text is a safe
// sentence now, so the window reads the answer's stable code instead. What
// breaks if this file fails: every overlapping sync (startup, the realtime
// poller, a folder click) counts as a failure, and two in a row raise the
// "mail is not arriving" banner while mail arrives fine — or a real failure
// that happens to mention those words is swallowed as a no-op.

type SyncAnswer = { success: boolean; error?: string; code?: string };

const ALREADY_RUNNING: SyncAnswer = { success: false, error: 'Sync already in progress', code: FAILURE_CODES.ALREADY_IN_PROGRESS };
const OLD_TEXT_ONLY: SyncAnswer = { success: false, error: 'Sync already in progress' };
const FAILED: SyncAnswer = { success: false, error: 'Sarv Inbox could not reach the server.', code: FAILURE_CODES.NETWORK_UNREACHABLE };

async function loadSlice(answer: SyncAnswer) {
  vi.resetModules();
  const sync = vi.fn(async () => answer);
  (globalThis as { window?: unknown }).window = { electronAPI: { imap: { sync } } };
  const mod = await import('../../../../../src/store/slices/sync-slice');
  const state: Record<string, unknown> = {
    syncing: false,
    syncingFolders: new Map<string, number>(),
    idleActive: false,
    folders: [],
    selectedFolderId: null,
    noteSyncFailure: vi.fn(),
    noteSyncOk: vi.fn(),
    startIdle: vi.fn(async () => {}),
  };
  const set = (patch: unknown) => Object.assign(state, typeof patch === 'function' ? (patch as (s: unknown) => object)(state) : patch);
  const slice = mod.createSyncSlice(set as never, (() => state) as never, {} as never);
  return { mod, slice, state, sync };
}

beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); delete (globalThis as { window?: unknown }).window; });

describe('isSyncAlreadyRunning', () => {
  it('is true only for a failure carrying the ALREADY_IN_PROGRESS code', async () => {
    const { mod } = await loadSlice(ALREADY_RUNNING);
    expect(mod.isSyncAlreadyRunning(ALREADY_RUNNING)).toBe(true);
    expect(mod.isSyncAlreadyRunning(OLD_TEXT_ONLY)).toBe(false);
    expect(mod.isSyncAlreadyRunning(FAILED)).toBe(false);
    expect(mod.isSyncAlreadyRunning({ success: true, code: FAILURE_CODES.ALREADY_IN_PROGRESS })).toBe(false);
    expect(mod.isSyncAlreadyRunning(undefined)).toBe(false);
  });
});

describe.each([
  ['syncEmails', (slice: { syncEmails: () => Promise<void> }) => slice.syncEmails()],
  ['syncSingleFolder', (slice: { syncSingleFolder: (p: string) => Promise<void> }) => slice.syncSingleFolder('INBOX')],
] as const)('%s', (_name, run) => {
  it('does not count main\'s "already running" answer as a failure', async () => {
    const { slice, state, sync } = await loadSlice(ALREADY_RUNNING);
    await run(slice as never);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(state.noteSyncFailure).not.toHaveBeenCalled();
  });

  it('counts a real failure, whatever its words', async () => {
    for (const answer of [FAILED, OLD_TEXT_ONLY]) {
      const { slice, state } = await loadSlice(answer);
      await run(slice as never);
      expect(state.noteSyncFailure).toHaveBeenCalledTimes(1);
    }
  });
});
