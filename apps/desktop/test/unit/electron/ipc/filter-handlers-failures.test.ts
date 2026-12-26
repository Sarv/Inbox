import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// CASA 6.2.1: the filters:* handlers answer a failure with a fixed sentence
// per channel, never the caught error's message. Changed deliberately: they
// used to return `(error as Error).message`, which for a storage failure can
// name the database's tables or the file it lives in. What breaks if this
// file fails: that text reaches the Filters page again, a channel loses its
// sentence, or the failure leaves no (or two) lines in app.log.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  storage: null as unknown,
  matching: (() => []) as () => unknown[],
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) },
}));
vi.mock('../../../../electron/shared', () => ({
  getCurrentAccountId: () => null,
  requireStorage: () => h.storage,
  getSyncEngine: () => null,
}));
vi.mock('../../../../electron/services/filter-matching', () => ({
  emailsMatchingRule: async () => h.matching(),
  pagesMatchingRule: async function* () { yield* [] as never[]; },
}));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerFilterHandlers } from '../../../../electron/ipc/filter-handlers';

const SENTINEL = 'SQLITE_ERROR: no such table: sentinel_filter_rules in /Users/sentinel/Library/sarvinbox-1.db';
const broken = () => { throw Object.assign(new Error(SENTINEL), { code: 'SQLITE_ERROR' }); };

/** A storage whose every filter method fails like a broken database. */
const brokenStorage = {
  getFilterRules: broken,
  createFilterRule: broken,
  updateFilterRule: broken,
  deleteFilterRule: broken,
  reorderFilterRules: broken,
  getFolders: broken,
};

const invoke = (channel: string, ...args: unknown[]) =>
  h.handlers.get(channel)!({}, ...args) as Promise<{ success: boolean; error?: string; code?: string }>;

let logs: CapturedLogs;
beforeEach(() => {
  h.handlers.clear();
  h.storage = brokenStorage;
  h.matching = broken;
  registerFilterHandlers();
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => logs.stop());

describe('filters:* — a failure answers a fixed sentence, never the error text', () => {
  it.each([
    ['filters:list', [], 'Could not load your filters.'],
    ['filters:create', [{ name: 'n' }], 'Could not save the filter.'],
    ['filters:update', ['r1', { name: 'n' }], 'Could not save the filter.'],
    ['filters:delete', ['r1'], 'Could not delete the filter.'],
    ['filters:reorder', [['r1', 'r2']], 'Could not save the new order of your filters.'],
    ['filters:countMatches', [{ matchType: 'all', conditions: [] }], 'Could not count the emails this filter matches.'],
    ['filters:applyToExisting', ['r1'], 'Could not apply the filter to existing emails.'],
  ] as const)('%s answers its own sentence and logs one line without the message', async (channel, args, sentence) => {
    const answer = await invoke(channel, ...args);
    expect(answer).toEqual({ success: false, error: sentence });
    expect(JSON.stringify(answer)).not.toContain('sentinel');
    expect(logs.lines).toHaveLength(1);
    expect(logs.lines[0]).toContain(`[IPC] ${channel} failed`);
    expect(logs.lines[0]).toContain("code: 'SQLITE_ERROR'");
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // The two "not found" answers are sentences of ours, not caught errors:
  // unchanged, and not logged as failures.
  it('keeps the not-found answers as they were', async () => {
    h.storage = { ...brokenStorage, updateFilterRule: async () => null, getFilterRules: async () => [] };
    expect(await invoke('filters:update', 'gone', {})).toEqual({ success: false, error: 'Filter rule not found' });
    expect(await invoke('filters:applyToExisting', 'gone')).toEqual({ success: false, error: 'Filter not found' });
    expect(logs.lines).toEqual([]);
  });

  // Success answers are untouched by the conversion.
  it('answers success as before', async () => {
    h.storage = {
      ...brokenStorage,
      getFilterRules: async () => [{ id: 'r1' }],
      updateFilterRule: async () => ({ id: 'r1', name: 'n' }),
      deleteFilterRule: async () => {},
      reorderFilterRules: async () => {},
    };
    h.matching = () => [{}, {}];
    expect(await invoke('filters:list')).toEqual({ success: true, data: [{ id: 'r1' }] });
    expect(await invoke('filters:update', 'r1', { name: 'n' })).toEqual({ success: true, data: { id: 'r1', name: 'n' } });
    expect(await invoke('filters:delete', 'r1')).toEqual({ success: true });
    expect(await invoke('filters:reorder', ['r1'])).toEqual({ success: true });
    expect(await invoke('filters:countMatches', { matchType: 'all', conditions: [] })).toEqual({ success: true, data: { count: 2 } });
  });
});
