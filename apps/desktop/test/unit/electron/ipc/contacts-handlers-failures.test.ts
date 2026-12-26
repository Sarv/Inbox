import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// CASA 6.2.1: the contacts:* handlers answer a failure with a fixed sentence
// per channel, never the caught error's message. Changed deliberately: they
// used to return `(error as Error).message`, which for a storage failure can
// name the database's tables or the file it lives in, and their log lines
// carried the whole error object. What breaks if this file fails: that text
// reaches the Contacts page (or app.log) again, a channel loses its sentence,
// or a failure leaves no (or two) lines in app.log.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  storage: null as unknown,
  runtimes: [] as Array<[string, { storage: unknown }]>,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) },
}));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => h.storage,
  getStorageFor: () => h.storage,
  getAllAccountRuntimes: () => h.runtimes,
}));
vi.mock('../../../../electron/services/contact-classification-service', () => ({
  refreshContactClassifications: vi.fn(() => 0),
  refreshOwnContactNames: vi.fn(),
}));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerContactsHandlers } from '../../../../electron/ipc/contacts-handlers';

const SENTINEL = 'SQLITE_ERROR: no such table: sentinel_contacts in /Users/sentinel/Library/sarvinbox-1.db';
const broken = () => { throw Object.assign(new Error(SENTINEL), { code: 'SQLITE_ERROR' }); };

/** A storage whose every contacts method fails like a broken database. */
const brokenStorage = new Proxy({}, { get: () => broken });

const invoke = (channel: string, ...args: unknown[]) =>
  h.handlers.get(channel)!({}, ...args) as Promise<{ success: boolean; error?: string; code?: string }>;

let logs: CapturedLogs;
beforeEach(() => {
  h.handlers.clear();
  h.storage = brokenStorage;
  h.runtimes = [];
  registerContactsHandlers();
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => logs.stop());

describe('contacts:* — a failure answers a fixed sentence, never the error text', () => {
  it.each([
    ['contacts:list', [{ limit: 10, offset: 0 }], 'Could not load your contacts.'],
    ['contacts:get', ['c1', 'acct-1'], 'Could not load this contact.'],
    ['contacts:update', ['c1', { notes: 'n' }], 'Could not save the contact.'],
    ['contacts:delete', ['c1'], 'Could not delete the contact.'],
    ['contacts:recentInbound', ['c1', 20, 'acct-1'], "Could not load this contact's recent emails."],
    ['contacts:applyEnrichment', [{ contactId: 'c1', accountId: 'acct-1' }], 'Could not save the contact details.'],
    ['contacts:recordEnrichmentWatermark', ['c1', 1, 'acct-1'], 'Could not save the contact details.'],
    ['contacts:confirmAvatar', ['c1', 'acct-1'], 'Could not save the photo choice.'],
    ['contacts:rejectAvatar', ['c1', 'acct-1'], 'Could not save the photo choice.'],
    ['contacts:getRelatedByPerson', ['c1'], "Could not load this person's other addresses."],
    ['contacts:scan', [], 'Could not scan your mail for contacts.'],
  ] as const)('%s answers its own sentence and logs one line without the message', async (channel, args, sentence) => {
    const answer = await invoke(channel, ...args);
    expect(answer).toEqual({ success: false, error: sentence });
    expect(JSON.stringify(answer)).not.toContain('sentinel');
    const failureLines = logs.lines.filter((line) => line.includes('[IPC]'));
    expect(failureLines).toHaveLength(1);
    expect(failureLines[0]).toContain(`[IPC] ${channel} failed`);
    expect(failureLines[0]).toContain("code: 'SQLITE_ERROR'");
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // The "not found" answer is a sentence of ours, not a caught error: unchanged.
  it('keeps the not-found answer as it was', async () => {
    h.storage = { getContact: async () => null };
    expect(await invoke('contacts:recentInbound', 'gone')).toEqual({ success: false, error: 'Contact not found' });
    expect(logs.lines.filter((line) => line.includes('[IPC]'))).toEqual([]);
  });

  // A mailbox that fails mid-scan is skipped, as before, and its line says
  // what failed by class only. Breaks: the error object (and the database
  // path in its message) lands in app.log.
  it('logs a skipped mailbox without the error text', async () => {
    h.runtimes = [['acct-jane-sentinel-example-org--imap-example-org', { storage: brokenStorage }]];
    h.storage = { getContactsCount: async () => 0 };
    const answer = await invoke('contacts:scan');
    // And the window is told, or it says that there was nobody new in that mail.
    expect(answer).toMatchObject({ success: true, data: { newContacts: 0, unreadMailboxes: 1 } });
    expect(logs.containing('Scan skipped mailbox acct#')).toHaveLength(1);
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // Removed in 1.5.4 (no caller). Breaks: the unused channel comes back.
  it('no longer registers contacts:getEnrichmentHistory', () => {
    expect(h.handlers.has('contacts:getEnrichmentHistory')).toBe(false);
  });
});
