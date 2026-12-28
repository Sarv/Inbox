import { FAILURE_CODES, getLogLevel, setLogLevel, setLogSink, UserFacingError } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// CASA 6.2.1: the folders:*, labels:*, emails:setLabel, followUps:* and
// notifications:* handlers answer a failure with a fixed sentence per channel,
// never the caught error's message. Changed deliberately: they used to return
// `(error as Error).message` (or `String(error)`), which for a storage failure
// names the database's tables or the file it lives in, and for a label the
// name the user typed. What breaks if this file fails: that text reaches the
// window again, a channel loses its sentence, a sentence our code wrote (a
// duplicate label name, an unavailable account) is replaced by the generic
// one, or the failure leaves no (or two) lines in app.log.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  storage: null as unknown,
  resolve: null as unknown as (accountId?: string) => Promise<{ storage: unknown; syncEngine: unknown }>,
  setEmailLabel: null as unknown as (...args: unknown[]) => Promise<string>,
  followUpStores: null as unknown as () => Array<{ accountId: string; store: unknown }>,
  setNotificationConfig: null as unknown as (config: unknown) => void,
  showTestNotification: null as unknown as () => { supported: boolean },
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) },
  app: { getPath: () => '/home/someone' },
}));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => h.storage,
  getSyncEngine: () => null,
  getStorage: () => h.storage,
  getStorageFor: () => h.storage,
  getAllAccountIds: () => [],
  getMainWindow: () => null,
}));
vi.mock('../../../../electron/services/account-target', () => ({
  resolveNamedOrActiveAccountTarget: (accountId?: string) => h.resolve(accountId),
}));
vi.mock('../../../../electron/services/email-labels', () => ({
  setEmailLabel: (...args: unknown[]) => h.setEmailLabel(...args),
}));
vi.mock('../../../../electron/services/follow-up-checker', () => ({
  followUpStores: () => h.followUpStores(),
}));
vi.mock('../../../../electron/services/notification-service', () => ({
  setNotificationConfig: (config: unknown) => h.setNotificationConfig(config),
  showTestNotification: () => h.showTestNotification(),
  notifyFollowUpDue: () => {},
}));
vi.mock('../../../../electron/services/focus-status', () => ({
  readFocusStatus: async () => 'off',
  systemFocusStatusDeps: () => ({}),
}));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerFolderHandlers } from '../../../../electron/ipc/folder-handlers';
import { registerFollowUpHandlers } from '../../../../electron/ipc/follow-up-handlers';
import { DUPLICATE_LABEL_MESSAGE, registerLabelHandlers } from '../../../../electron/ipc/label-handlers';
import { registerNotificationHandlers } from '../../../../electron/ipc/notification-handlers';

const SENTINEL = 'SQLITE_ERROR: no such table: sentinel_labels in /Users/sentinel/Library/sarvinbox-1.db';
const broken = () => { throw Object.assign(new Error(SENTINEL), { code: 'SQLITE_ERROR' }); };

/** A storage whose every method these handlers call fails like a broken database. */
const brokenStorage = {
  getFolders: broken,
  getFolder: broken,
  updateFolder: broken,
  getLabels: broken,
  labelNameProblem: broken,
  createLabel: broken,
  updateLabel: broken,
  deleteLabel: broken,
  listOpenFollowUps: broken,
  setFollowUpStatus: broken,
};

const invoke = (channel: string, ...args: unknown[]) =>
  Promise.resolve(h.handlers.get(channel)!({}, ...args)) as Promise<{ success: boolean; error?: string; code?: string }>;

let logs: CapturedLogs;
beforeEach(() => {
  h.handlers.clear();
  h.storage = brokenStorage;
  h.resolve = async () => ({ storage: brokenStorage, syncEngine: null });
  h.setEmailLabel = async () => broken();
  h.followUpStores = () => [{ accountId: 'acct-a', store: brokenStorage }];
  h.setNotificationConfig = broken;
  h.showTestNotification = broken;
  registerFolderHandlers();
  registerLabelHandlers();
  registerFollowUpHandlers();
  registerNotificationHandlers();
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => logs.stop());

describe('a failure answers a fixed sentence, never the error text', () => {
  it.each([
    ['folders:list', [], 'Could not load your folders.'],
    ['folders:setSyncPolicy', ['f1', { syncEnabled: false }], 'Could not save the sync setting for this folder.'],
    ['labels:list', [], 'Could not load your labels.'],
    ['labels:create', [{ name: 'Receipts' }], 'Could not create the label.'],
    ['labels:update', ['l1', { name: 'Receipts' }], 'Could not save the label.'],
    ['labels:delete', ['l1'], 'Could not delete the label.'],
    ['emails:setLabel', ['e1', 'Receipts', true], 'Could not change the label on this email.'],
    ['followUps:list', [], 'Could not load your follow-up reminders.'],
    ['followUps:dismiss', ['fu1'], 'Could not dismiss the reminder.'],
    ['notifications:setConfig', [{ mode: 'all' }], 'Could not apply your notification settings.'],
    ['notifications:test', [], 'Could not show a test notification.'],
  ] as const)('%s answers its own sentence and logs one line without the message', async (channel, args, sentence) => {
    const answer = await invoke(channel, ...args);
    expect(answer).toEqual({ success: false, error: sentence });
    expect(JSON.stringify(answer)).not.toContain('sentinel');
    expect(logs.lines).toHaveLength(1);
    expect(logs.lines[0]).toContain(`[IPC] ${channel} failed`);
    expect(logs.lines[0]).toContain("code: 'SQLITE_ERROR'");
    expect(logs.containing('sentinel')).toEqual([]);
  });
});

describe('sentences our code wrote survive', () => {
  // Breaks: renaming a label to a name already in use says "Could not save
  // the label." (the user cannot tell why), or quotes SQLite's
  // "UNIQUE constraint failed: labels.name" back to the window.
  it.each([
    ['labels:create', [{ name: 'Receipts' }]],
    ['labels:update', ['l1', { name: 'Receipts' }]],
  ] as const)('%s tells a duplicate name by its code, not its text', async (channel, args) => {
    const duplicate = () => {
      throw Object.assign(new Error('UNIQUE constraint failed: labels.name (sentinel)'), { code: 'SQLITE_CONSTRAINT_UNIQUE' });
    };
    // The name was free when it was checked, and taken when it was written.
    h.storage = {
      ...brokenStorage, labelNameProblem: async () => undefined, getLabels: async () => [{ id: 'l1', name: 'Old' }],
      createLabel: duplicate, updateLabel: duplicate,
    };
    h.resolve = async () => ({ storage: h.storage, syncEngine: null });

    const answer = await invoke(channel, ...args);

    expect(answer).toEqual({ success: false, error: DUPLICATE_LABEL_MESSAGE });
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // Breaks: a named account that cannot be opened reads as a generic label
  // failure, and the window loses the ACCOUNT_UNAVAILABLE code it acts on.
  it('passes an unavailable account through with its sentence and code', async () => {
    // What account-target's AccountUnavailableError is (that module is mocked here).
    h.resolve = async () => { throw new UserFacingError('This account is not available right now.', { code: FAILURE_CODES.ACCOUNT_UNAVAILABLE }); };

    expect(await invoke('labels:list', 'acct-gone')).toEqual({
      success: false, error: 'This account is not available right now.', code: 'ACCOUNT_UNAVAILABLE',
    });
  });

  // The fixed refusals are sentences of ours, not caught errors: unchanged,
  // and not logged as failures.
  it('keeps the not-found and required-field answers as they were', async () => {
    h.storage = { ...brokenStorage, getFolder: async () => null, getLabels: async () => [{ id: 'l2', name: 'Clients' }], updateLabel: async () => null };
    h.resolve = async () => ({ storage: h.storage, syncEngine: null });
    h.setEmailLabel = async () => 'missing';

    expect(await invoke('folders:setSyncPolicy', 'f1', {})).toEqual({ success: false, error: 'Folder not found' });
    expect(await invoke('labels:create', { name: '  ' })).toEqual({ success: false, error: 'Label name is required' });
    expect(await invoke('labels:create', { name: ' / ' })).toEqual({ success: false, error: 'Label name is required' });
    expect(await invoke('labels:update', 'l1', { name: 'x' })).toEqual({ success: false, error: 'Label not found' });
    // Deleted between the look and the write.
    expect(await invoke('labels:update', 'l2', { name: 'x' })).toEqual({ success: false, error: 'Label not found' });
    expect(await invoke('labels:update', 'l2', { name: '/' })).toEqual({ success: false, error: 'Label name is required' });
    expect(await invoke('emails:setLabel', 'e1', '', true)).toEqual({ success: false, error: 'Label is required' });
    expect(await invoke('emails:setLabel', 'e1', 'Receipts', true)).toEqual({ success: false, error: 'Email not found' });
    expect(logs.lines).toEqual([]);
  });
});
