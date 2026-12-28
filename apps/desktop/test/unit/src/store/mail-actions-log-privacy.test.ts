// @vitest-environment happy-dom
import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { mail, MAILBOX_FOLDERS, setQuietElectronAPI } from '../../../helpers/mail-window';

/**
 * What the window writes into app.log when a mail action fails. The user sends
 * that file with a bug report.
 *
 * What breaks if this file goes red: a failure's own words, which can quote the
 * mail, a label or an address, stand in the log; or a line goes past the shared
 * logger and has no time, level and name.
 */

const { useEmailStore } = await import('../../../../src/store/email-store');
const { loadInboxSettings, loadSavedViewMode, saveViewMode } = await import('../../../../src/store/helpers');

const initial = { ...useEmailStore.getState() };
const SENTINEL = 'sentinel-subject';
const boom = () => vi.fn(async () => { throw Object.assign(new Error(`no: ${SENTINEL}`), { code: 'SQLITE_BUSY' }); });
const refused = () => vi.fn(async () => ({ success: false, error: `no: ${SENTINEL}` }));
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((done) => { setTimeout(done, 0); }); };

let logs: CapturedLogs;
beforeEach(() => {
  useEmailStore.setState({
    ...initial, activeAccountId: 'account-a', folders: MAILBOX_FOLDERS as never, accounts: [{ id: 'account-a' }], selectedFolderId: 'f-Trash', emails: [mail('a', 'A', '|Trash|')], emailsTotal: 1,
  } as never);
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => { logs.stop(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const store = () => useEmailStore.getState();
type Case = [string, Record<string, Record<string, unknown>>, () => unknown];

describe('a mail action that fails', () => {
  it.each<Case>([
    ['marking as read, refused', { emails: { markRead: refused() } }, () => store().markAsRead('a', true)],
    ['marking as read', { emails: { markRead: boom() } }, () => store().markAsRead('a', true)],
    ['marking a mail read that is not in the list', { emails: { markRead: boom() } }, () => store().markAsRead('elsewhere', true)],
    ['restoring from Trash, refused', { emails: { restoreFromTrash: refused() } }, () => store().restoreFromTrash(['a'])],
    ['restoring from Trash', { emails: { restoreFromTrash: boom() } }, () => store().restoreFromTrash(['a'])],
    ['loading the folders', { folders: { list: boom() } }, () => store().loadFolders()],
    ['loading the labels', { labels: { list: boom() } }, () => store().loadLabels()],
    ['labelling a mail', { labels: { setOnEmail: boom() } }, () => store().setEmailLabel('a', SENTINEL, true)],
    ['counting the unread mail of every account', { accounts: { unreadSummary: boom() } }, () => store().refreshUnreadSummary()],
    ['loading a conversation', { emails: { getThread: boom() } }, () => store().loadThread('A')],
    ['changing the importance, refused', { emails: { markImportant: refused() } }, () => store().markImportant('a', true)],
    ['changing the importance', { emails: { markImportant: boom() } }, () => store().markImportant('a', true)],
    ['changing the importance of a mail that is not in the list', { emails: { markImportant: boom() } }, () => store().markImportant('elsewhere', true)],
  ])('%s says so once, without its words', async (_name, api, act) => {
    setQuietElectronAPI(api as never);
    await act();
    await flush();
    const written = logs.lines.filter((line) => /WARN|ERROR/.test(line));
    expect(written).toHaveLength(1);
    expect(logs.containing(SENTINEL)).toEqual([]);
    // Every line of these slices goes through the shared logger.
    expect(logs.lines.filter((line) => line.startsWith('[CONSOLE.'))).toEqual([]);
  });
});

// Breaks: a computer whose settings cannot be read starts with no view at all.
describe('the view settings that cannot be read or kept', () => {
  it('are the usual ones, and the log says why in one line each', () => {
    const broken = () => { throw new Error(SENTINEL); };
    vi.stubGlobal('localStorage', { getItem: broken, setItem: broken });
    expect(loadSavedViewMode()).toBe('no-split');
    expect(loadInboxSettings().inboxType).toBe('priority_first');
    expect(() => saveViewMode('vertical')).not.toThrow();
    expect(logs.lines.filter((line) => /ERROR.*view-settings/.test(line))).toHaveLength(3);
    expect(logs.containing(SENTINEL)).toEqual([]);
  });
});
