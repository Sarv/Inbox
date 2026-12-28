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

type SyncAnswer = { success: boolean; error?: string; code?: string; incomplete?: boolean; timedOut?: boolean };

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
  ['syncEmails', (slice: { syncEmails: (o?: { automatic: boolean }) => Promise<void> }, automatic?: boolean) => slice.syncEmails(automatic ? { automatic } : undefined)],
  ['syncSingleFolder', (slice: { syncSingleFolder: (p: string) => Promise<void> }) => slice.syncSingleFolder('INBOX')],
] as const)('%s', (_name, run) => {
  it('does not count main\'s "already running" answer as a failure', async () => {
    const { slice, state, sync } = await loadSlice(ALREADY_RUNNING);
    await run(slice as never);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(state.noteSyncFailure).not.toHaveBeenCalled();
  });

  // Breaks: the bar says a green "Live" while weeks of the newest mail are missing.
  it('shows a problem at once when the sync ended with mail missing', async () => {
    for (const [answer, trouble] of [
      [{ success: true, incomplete: true }, true],
      [{ ...FAILED, timedOut: true }, true],
      [{ success: true }, false],
      [FAILED, false], // one failure is often a blip
    ] as const) {
      const { slice, state } = await loadSlice(answer);
      Object.assign(state, { loadFolders: vi.fn(async () => {}), _reloadCurrentView: vi.fn(async () => {}), startAutoAICategorization: vi.fn(), emails: [] });
      (globalThis as { window?: any }).window.electronAPI.emails = { downloadBodies: vi.fn(async () => ({})) };
      await (run as (s: never, automatic: boolean) => Promise<void>)(slice as never, true);
      expect(state.syncTrouble === true, JSON.stringify(answer)).toBe(trouble);
    }
  });

  it('counts a real failure, whatever its words', async () => {
    for (const answer of [FAILED, OLD_TEXT_ONLY]) {
      const { slice, state } = await loadSlice(answer);
      await run(slice as never);
      expect(state.noteSyncFailure).toHaveBeenCalledTimes(1);
    }
  });
});

// The refresh button. What breaks: it does nothing visible — a sync against a
// connection that is gone fails quietly, and one failed sync is kept to itself.
describe('a sync the user asked for', () => {
  const OK: SyncAnswer = { success: true };

  it('shows its failure at once; one the app started stays quiet', async () => {
    const asked = await loadSlice(FAILED);
    await asked.slice.syncEmails();
    expect(asked.state.syncTrouble).toBe(true);
    const automatic = await loadSlice(FAILED);
    await automatic.slice.syncEmails({ automatic: true });
    expect(automatic.state.noteSyncFailure).toHaveBeenCalledTimes(1);
    expect(automatic.state.syncTrouble).toBeUndefined();
  });

  // The app looks into the Sent folder after every send. Breaks: one failure of
  // that raises "Trouble reaching your mail server" over a mail that was sent.
  it('is not a sync of named folders, which only the app starts', async () => {
    const { slice, state } = await loadSlice(FAILED);
    await slice.syncEmails({ folders: ['[Gmail]/Sent Mail', 'Sent', 'Sent Items'] });
    expect(state.noteSyncFailure).toHaveBeenCalledTimes(1);
    expect(state.syncTrouble).toBeUndefined();
  });

  it('shows a sync that broke off, too', async () => {
    const { slice, state, sync } = await loadSlice(OK);
    sync.mockRejectedValue(new Error('gone'));
    await slice.syncEmails();
    expect(state.syncTrouble).toBe(true);
    expect(state.syncing).toBe(false);
  });

  it.each(['disconnected', 'waiting'])('really reconnects first while %s, and syncs only when that worked', async (status) => {
    const { slice, state, sync } = await loadSlice(FAILED);
    Object.assign(state, { connectionStatus: status, reconnect: vi.fn(async () => {}) });
    await slice.syncEmails();
    expect(state.reconnect).toHaveBeenCalledOnce();
    expect(sync).not.toHaveBeenCalled();
    Object.assign(state, { reconnect: vi.fn(async () => { state.connectionStatus = 'connected'; }) });
    await slice.syncEmails();
    expect(sync).toHaveBeenCalledOnce();
  });

  // THE fault (S7-03). Breaks: Refresh during an outage says "1/1 folders" with a
  // stop button for a minute and then nothing: the bar still showed "Live" (or
  // main's own "Reconnecting…"), so the sync went into the closed connection.
  it.each([
    ['main knows of the drop before the window', 'connected', async () => ({ success: true, data: false })],
    ['main is reconnecting by itself', 'reconnecting', async () => ({ success: true, data: false })],
  ])('tries the server for real, and says so when it did not work, while %s', async (_name, status, isConnected) => {
    const { slice, state, sync } = await loadSlice(FAILED);
    const { useActionNoticeStore } = await import('../../../../../src/store/action-notice');
    Object.assign((globalThis as any).window.electronAPI.imap, { isConnected: vi.fn(isConnected) });
    Object.assign(state, { connectionStatus: status, reconnect: vi.fn(async () => { state.connectionStatus = 'disconnected'; }) });
    await slice.syncEmails();
    expect(state.reconnect).toHaveBeenCalledOnce();
    expect(sync).not.toHaveBeenCalled();
    expect(useActionNoticeStore.getState().notice?.text).toBe('Not connected to the mail server, so nothing new was fetched.');
  });

  // Breaks: a healthy account reconnects at every refresh; or a refresh does
  // nothing because main could not be asked.
  it.each([
    ['main is connected', async () => ({ success: true, data: true })],
    ['main cannot be asked', async () => { throw new Error('gone'); }],
    ['main does not know', async () => ({ success: false, error: 'x' })],
  ])('syncs right away when %s', async (_name, isConnected) => {
    const { slice, state, sync } = await loadSlice(OK);
    Object.assign((globalThis as any).window.electronAPI.imap, { isConnected: vi.fn(isConnected) });
    Object.assign(state, { connectionStatus: 'connected', reconnect: vi.fn() });
    await slice.syncEmails();
    expect(state.reconnect).not.toHaveBeenCalled();
    expect(sync).toHaveBeenCalledOnce();
  });

  // Breaks: the bar counts the folders of the last sync during this one, or ends
  // the sync of an account opened meanwhile.
  it('shows no count of an earlier sync, and leaves the next account\'s sync alone', async () => {
    const { slice, state, sync } = await loadSlice(OK);
    Object.assign(state, { activeAccountId: 'acct-a', syncStatus: { foldersCompleted: 1, foldersTotal: 1 } });
    sync.mockImplementationOnce(async () => {
      expect(state).toMatchObject({ syncing: true, syncStatus: null });
      state.syncStatus = { foldersCompleted: 1, foldersTotal: 3 };
      return OK;
    });
    await slice.syncEmails({ automatic: true });
    expect(state).toMatchObject({ syncing: false, syncStatus: null });

    const running = { foldersCompleted: 0, foldersTotal: 2 };
    sync.mockImplementationOnce(async () => {
      Object.assign(state, { activeAccountId: 'acct-b', syncing: true, syncStatus: running });
      return OK;
    });
    await slice.syncEmails({ automatic: true });
    expect(state).toMatchObject({ syncing: true, syncStatus: running });
  });

  // Breaks: the account the user switched to meanwhile is told its mail is not
  // arriving, or two syncs run and the first to end hides the other's progress.
  it.each([['switched account', { activeAccountId: 'acct-b' }], ['another sync', { syncing: true }]])('leaves it at that after %s during the reconnect', async (_name, meanwhile) => {
    const { slice, state, sync } = await loadSlice(FAILED);
    Object.assign(state, {
      connectionStatus: 'disconnected', activeAccountId: 'acct-a',
      reconnect: vi.fn(async () => { Object.assign(state, { connectionStatus: 'connected' }, meanwhile); }),
    });
    await slice.syncEmails();
    expect(state.reconnect).toHaveBeenCalledOnce();
    expect(sync).not.toHaveBeenCalled();
  });

  // THE fault (LT-104). Breaks: a folder opened after the connection dropped starts a
  // sync nobody answers, and for two minutes the bar shows a sync at work instead of
  // "Reconnecting…".
  it('is not started for one folder without a connection', async () => {
    const { slice, state, sync } = await loadSlice(OK);
    const isConnected = vi.fn(async () => ({ success: true, data: false }));
    Object.assign((globalThis as any).window.electronAPI.imap, { isConnected });
    await slice.syncSingleFolder('Archive');
    expect(sync).not.toHaveBeenCalled();
    expect((state.syncingFolders as Map<string, number>).size).toBe(0);
    // It is no failed sync either: the bar already says what is wrong.
    expect(state.noteSyncFailure).not.toHaveBeenCalled();
  });

  // Breaks: the folder of the account the user has just left is asked for in the next one, or two syncs run at once.
  it.each([
    ['another account is open', { activeAccountId: 'acct-b' }],
    ['another sync started', { syncing: true }],
  ])('is not started for one folder when meanwhile %s', async (_name, meanwhile) => {
    const { slice, state, sync } = await loadSlice(OK);
    Object.assign(state, { activeAccountId: 'acct-a' });
    Object.assign((globalThis as any).window.electronAPI.imap, { isConnected: vi.fn(async () => { Object.assign(state, meanwhile); return { success: true, data: true }; }) });
    await slice.syncSingleFolder('Archive');
    expect(sync).not.toHaveBeenCalled();
  });

  // Breaks: the sync after a connect the app made goes round to reconnect again.
  it('leaves the connection alone for a sync the app started', async () => {
    const { slice, state, sync } = await loadSlice(FAILED);
    Object.assign(state, { connectionStatus: 'disconnected', reconnect: vi.fn() });
    await slice.syncEmails({ automatic: true });
    await slice.syncEmails({ folders: ['INBOX'] });
    expect(state.reconnect).not.toHaveBeenCalled();
    expect(sync).toHaveBeenCalledTimes(2);
  });
});

// What the connection check runs once main has a connection. What breaks: a
// connection lost in between is left down, or is retried as if the user asked —
// past main's pause for a refused password.
describe('ensureConnectionAndSync', () => {
  const load = async (answer: unknown) => {
    const loaded = await loadSlice(FAILED);
    (window as any).electronAPI.imap.ensureConnection = vi.fn(async () => { if (answer instanceof Error) throw answer; return answer; });
    Object.assign(loaded.state, {
      imapConfig: { host: 'imap.x' }, activeAccountId: 'acct-a', connect: vi.fn(async () => {}), reconnect: vi.fn(),
      syncEmails: vi.fn(async () => {}), syncSingleFolder: vi.fn(async () => {}), setConnectionStatus: vi.fn(),
    });
    return loaded;
  };

  it('looks for new mail on a live connection', async () => {
    const { slice, state } = await load({ success: true, data: { connected: true, reconnected: false } });
    await slice.ensureConnectionAndSync();
    expect(state.syncSingleFolder).toHaveBeenCalledExactlyOnceWith('INBOX');
    expect(state.connect).not.toHaveBeenCalled();
  });

  it('catches up on every folder after main reconnected', async () => {
    const { slice, state } = await load({ success: true, data: { connected: true, reconnected: true } });
    await slice.ensureConnectionAndSync();
    expect(state.setConnectionStatus).toHaveBeenCalledWith('connected');
    expect(state.syncEmails).toHaveBeenCalledExactlyOnceWith({ automatic: true });
  });

  it('connects again as the app itself, not as the user', async () => {
    const { slice, state } = await load({ success: true, data: { connected: false, reconnected: false } });
    await slice.ensureConnectionAndSync();
    expect(state.connect).toHaveBeenCalledExactlyOnceWith({ host: 'imap.x' }, { accountId: 'acct-a', automatic: true });
    expect(state.reconnect).not.toHaveBeenCalled();
    state.activeAccountId = null;
    (state.connect as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('refused'));
    await expect(slice.ensureConnectionAndSync()).resolves.toBeUndefined();
    expect(state.connect).toHaveBeenLastCalledWith({ host: 'imap.x' }, { automatic: true });
  });

  it.each([
    ['an answer that is a failure', { success: false, error: 'x', code: 'NETWORK_TIMEOUT' }],
    ['no answer', new Error('no handler')],
  ])('does nothing on %s', async (_name, answer) => {
    const { slice, state } = await load(answer);
    await slice.ensureConnectionAndSync();
    expect(state.connect).not.toHaveBeenCalled();
    expect(state.syncSingleFolder).not.toHaveBeenCalled();
  });
});
