import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// CASA 6.2.1: the signatures/sender/snooze/spammers handlers answer a failure
// with a fixed sentence per channel, never the caught error's message.
// Changed deliberately: they used to return `(error as Error).message`, which
// for a storage failure can name the database's tables or the file it lives
// in. What breaks if this file fails: that text reaches the window again, a
// channel loses its sentence, a failure leaves no (or two) lines in app.log,
// or a channel removed for having no caller is registered again.

const SENTINEL_PATH = '/Users/sentinel/Library/sarvinbox-1.db';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  storage: null as unknown,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) },
}));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => {
    if (h.storage === 'not-open') throw new Error(`Storage not initialized ${SENTINEL_PATH}`);
    return h.storage;
  },
}));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerMiscHandlers } from '../../../../electron/ipc/misc-handlers';

const SENTINEL = 'SQLITE_ERROR: no such table: sentinel_spammers in /Users/sentinel/Library/sarvinbox-1.db';
const broken = () => { throw Object.assign(new Error(SENTINEL), { code: 'SQLITE_ERROR' }); };

/** A storage whose every method fails like a broken database. */
const brokenStorage = new Proxy({}, { get: () => broken });

const invoke = (channel: string, ...args: unknown[]) =>
  h.handlers.get(channel)!({}, ...args) as Promise<{ success: boolean; error?: string; code?: string; data?: unknown }>;

let logs: CapturedLogs;
beforeEach(() => {
  h.handlers.clear();
  h.storage = brokenStorage;
  registerMiscHandlers();
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => logs.stop());

describe('misc handlers — a failure answers a fixed sentence, never the error text', () => {
  it.each([
    ['signatures:list', [{}], 'Could not load the saved signatures.'],
    ['signatures:getByEmail', ['a@b.test'], 'Could not load the saved signature.'],
    ['signatures:save', [{ email: 'a@b.test', htmlSelector: 'div', confidence: 'high' }], 'Could not save the signature.'],
    ['signatures:delete', ['s1'], 'Could not delete the signature.'],
    ['signatures:clear', [], 'Could not clear the saved signatures.'],
    ['sender:getStats', ['a@b.test'], "Could not load this sender's details."],
    ['sender:listVip', [], 'Could not load your VIP senders.'],
    ['snooze:set', ['e1', 1], 'Could not snooze the email.'],
    ['snooze:remove', ['e1'], 'Could not unsnooze the email.'],
    ['snooze:listEmails', [{ limit: 10 }], 'Could not load your snoozed emails.'],
    ['snooze:count', [], 'Could not count your snoozed emails.'],
    ['spammers:add', [{ email: 'a@b.test' }], 'Could not block the sender.'],
    ['spammers:remove', ['a@b.test'], 'Could not unblock the sender.'],
    ['spammers:list', [{}], 'Could not load your blocked senders.'],
  ] as const)('%s answers its own sentence and logs one line without the message', async (channel, args, sentence) => {
    const answer = await invoke(channel, ...args);
    expect(answer).toEqual({ success: false, error: sentence });
    expect(JSON.stringify(answer)).not.toContain('sentinel');
    expect(logs.lines).toHaveLength(1);
    expect(logs.lines[0]).toContain(`[IPC] ${channel} failed`);
    expect(logs.lines[0]).toContain("code: 'SQLITE_ERROR'");
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // A storage that is not open yet (requireStorage throws) is answered in the
  // channel's own words like any other failure, never with the thrown text.
  it('answers the channel sentence when storage is not open', async () => {
    h.storage = 'not-open';
    const answer = await invoke('snooze:count');
    expect(answer).toEqual({ success: false, error: 'Could not count your snoozed emails.' });
    expect(JSON.stringify(answer)).not.toContain('sentinel');
    expect(logs.lines).toHaveLength(1);
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // Success answers are untouched by the conversion.
  it('answers success as before', async () => {
    h.storage = {
      getSenderStats: async () => ({ email: 'a@b.test', receivedCount: 1, readCount: 0, deletedCount: 0 }),
      getSenderEngagement: async () => ({ received: 4, read: 2, deleted: 1 }),
      getSpammers: async () => [{ email: 'x@y.test' }],
      getSpammerCount: async () => 1,
      getSnoozedCount: async () => 3,
    };
    expect(await invoke('sender:getStats', 'a@b.test')).toEqual({
      success: true, data: { email: 'a@b.test', receivedCount: 4, readCount: 2, deletedCount: 1 },
    });
    expect(await invoke('spammers:list', {})).toEqual({ success: true, data: { spammers: [{ email: 'x@y.test' }], total: 1 } });
    expect(await invoke('snooze:count')).toEqual({ success: true, data: 3 });
    expect(logs.lines).toEqual([]);
  });
});

// CASA 3.1.4 (less IPC surface): nothing in the app called these, so they
// were removed. Breaks if one is registered again without a caller.
describe('channels with no caller stay removed', () => {
  it.each([
    'signatures:getBySelector', 'processor:processEmails', 'processor:processEmail',
    'sender:setVip', 'sender:setBlocked', 'sender:listBlocked',
    'snooze:list', 'snooze:get', 'snooze:checkDue',
    'spammers:isSpammer', 'spammers:count',
  ])('%s is not registered', (channel) => {
    expect(h.handlers.has(channel)).toBe(false);
  });
});
