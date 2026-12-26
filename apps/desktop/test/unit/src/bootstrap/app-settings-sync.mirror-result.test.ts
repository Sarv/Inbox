import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';

/**
 * The settings mirror and main's answer (CASA 3.1.4, "a failed write answers
 * false"). What breaks if this file goes red: appSettings:set / appSettings:delete
 * now answer `success: false` for a setting the core DB did not store, and the
 * mirror drops that answer unread — a lost setting looks saved — or a failed call
 * escapes as an unhandled rejection from inside localStorage.setItem.
 */

const VIEW_MODE = 'sarvinbox-view-mode';
/** A settings blob the boot has nothing to add to (app-settings-sync.category-labels.test.ts covers the other case). */
const SETTINGS = JSON.stringify({ categoryLabels: { enabled: false, folderMode: 'copy' } });

let logs: CapturedLogs | null = null;
afterEach(() => { logs?.stop(); logs = null; vi.unstubAllGlobals(); });
beforeEach(() => { vi.resetModules(); });

async function boot(answer: () => unknown, db: Record<string, string> = {}) {
  const storage = new Map<string, string>();
  const set = vi.fn((..._args: unknown[]) => answer());
  const remove = vi.fn((..._args: unknown[]) => answer());
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, String(value)); },
    removeItem: (key: string) => { storage.delete(key); },
  });
  vi.stubGlobal('window', {
    electronAPI: {
      identity: { setPolicy: vi.fn(async () => ({ success: true })) },
      appSettings: { getAllSync: () => db, set, delete: remove },
    },
    dispatchEvent: vi.fn(),
  });
  vi.resetModules();
  // The module's own logger instance: capture through its controls.
  const logger = await import('@sarvinbox/core/logger');
  logs = captureLogs({ setLogSink: logger.setLogSink, setLogLevel: logger.setLogLevel, getLogLevel: logger.getLogLevel });
  await import('../../../../src/bootstrap/app-settings-sync');
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { set, remove, storage };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('a setting main did not store is not silent', () => {
  // Breaks: a write main refused looks stored. The window's own copy is kept
  // (the next boot pushes it again, as it then differs from the DB's).
  it('logs a write answered with success: false, naming no value', async () => {
    const { storage } = await boot(async () => ({ success: false, error: 'The setting could not be saved.' }), { 'sarvinbox-settings': SETTINGS });
    logs!.lines.length = 0;
    localStorage.setItem(VIEW_MODE, 'vertical');
    await settle();
    expect(storage.get(VIEW_MODE)).toBe('vertical');
    expect(logs!.containing('A setting was not stored by the main process')).toHaveLength(1);
    expect(logs!.containing('vertical')).toEqual([]);
  });

  // Breaks: a refused delete looks done (the DB still holds the value).
  it('logs a delete answered with success: false', async () => {
    await boot(async () => ({ success: false }), { 'sarvinbox-settings': SETTINGS });
    logs!.lines.length = 0;
    localStorage.removeItem(VIEW_MODE);
    await settle();
    expect(logs!.containing('A setting deletion was not stored by the main process')).toHaveLength(1);
  });

  // Breaks: a rejected call escapes as an unhandled rejection, or setItem throws.
  it('logs a call that failed, and setItem still stores locally', async () => {
    const { storage } = await boot(() => Promise.reject(new Error('no handler')), { 'sarvinbox-settings': SETTINGS });
    logs!.lines.length = 0;
    expect(() => localStorage.setItem(VIEW_MODE, 'horizontal')).not.toThrow();
    await settle();
    expect(storage.get(VIEW_MODE)).toBe('horizontal');
    expect(logs!.containing('A setting could not be sent to the main process')).toHaveLength(1);
  });

  // Breaks: the boot-time migration push (a value the DB lacks) is unchecked.
  it('logs a boot-time push main did not store', async () => {
    const storage = new Map<string, string>([[VIEW_MODE, 'vertical'], ['sarvinbox-settings', SETTINGS]]);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, String(value)); },
      removeItem: (key: string) => { storage.delete(key); },
    });
    vi.stubGlobal('window', {
      electronAPI: {
        identity: { setPolicy: vi.fn(async () => ({ success: true })) },
        appSettings: { getAllSync: () => ({}), set: vi.fn(async () => ({ success: false })), delete: vi.fn() },
      },
      dispatchEvent: vi.fn(),
    });
    vi.resetModules();
    const logger = await import('@sarvinbox/core/logger');
    logs = captureLogs({ setLogSink: logger.setLogSink, setLogLevel: logger.setLogLevel, getLogLevel: logger.getLogLevel });
    await import('../../../../src/bootstrap/app-settings-sync');
    await settle();
    // The view mode and the settings blob were both missing from the DB.
    expect(logs.containing('A setting was not stored by the main process')).toHaveLength(2);
  });

  // Breaks: a value that differs from the DB's copy (a write that failed last
  // run) is pushed again at boot without checking the answer.
  it('logs a boot-time re-push of a differing value main did not store', async () => {
    const storage = new Map<string, string>([[VIEW_MODE, 'vertical'], ['sarvinbox-settings', SETTINGS]]);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, String(value)); },
      removeItem: (key: string) => { storage.delete(key); },
    });
    vi.stubGlobal('window', {
      electronAPI: {
        identity: { setPolicy: vi.fn(async () => ({ success: true })) },
        appSettings: { getAllSync: () => ({ [VIEW_MODE]: 'horizontal', 'sarvinbox-settings': SETTINGS }), set: vi.fn(async () => ({ success: false })), delete: vi.fn() },
      },
      dispatchEvent: vi.fn(),
    });
    vi.resetModules();
    const logger = await import('@sarvinbox/core/logger');
    logs = captureLogs({ setLogSink: logger.setLogSink, setLogLevel: logger.setLogLevel, getLogLevel: logger.getLogLevel });
    await import('../../../../src/bootstrap/app-settings-sync');
    await settle();
    expect(logs.containing('A setting was not stored by the main process')).toHaveLength(1);
  });

  // Breaks: a bridge that throws synchronously breaks localStorage writes for
  // the whole app (the mirror wraps every setItem / removeItem).
  it('keeps localStorage working when the bridge throws', async () => {
    const { storage } = await boot(() => { throw new Error('bridge gone'); }, { 'sarvinbox-settings': SETTINGS });
    expect(() => localStorage.setItem(VIEW_MODE, 'vertical')).not.toThrow();
    expect(storage.get(VIEW_MODE)).toBe('vertical');
    expect(() => localStorage.removeItem(VIEW_MODE)).not.toThrow();
    expect(storage.has(VIEW_MODE)).toBe(false);
  });

  // Breaks: every ordinary write logs a warning, or a key the mirror does not
  // manage (the account list, secrets) is sent to main at all.
  it('stays quiet when main stored it, and leaves unmanaged keys alone', async () => {
    const { set, remove } = await boot(async () => ({ success: true }), { 'sarvinbox-settings': SETTINGS });
    logs!.lines.length = 0;
    localStorage.setItem(VIEW_MODE, 'vertical');
    localStorage.removeItem(VIEW_MODE);
    localStorage.setItem('sarvinbox-accounts', '[]');
    localStorage.removeItem('sarvinbox-accounts');
    await settle();
    expect(logs!.lines).toEqual([]);
    expect(set.mock.calls.map(([key]) => key)).toEqual([VIEW_MODE]);
    expect(remove.mock.calls.map(([key]) => key)).toEqual([VIEW_MODE]);
  });
});
