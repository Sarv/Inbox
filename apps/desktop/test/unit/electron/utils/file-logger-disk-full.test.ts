import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { createRequire } from 'module';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * app.log on a full disk, with the REAL pino destination: its failure behaviour
 * is the whole point, and a fake one hid the bug. On ENOSPC the stream's
 * flushSync never returns, and both the crash handler (after the unhandled
 * 'error' event) and pino's exit hook call it, so the app froze and could not
 * even be quit.
 */

const h = vi.hoisted(() => ({ userData: '', full: false, syncWrites: 0, sent: [] as unknown[][] }));
const noSpace = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    appendFileSync: (...args: Parameters<typeof actual.appendFileSync>) => {
      if (h.full) throw noSpace();
      return actual.appendFileSync(...args);
    },
  };
});
vi.mock('electron', () => ({ app: { getPath: () => h.userData, on: () => {} } }));
vi.mock('../../../../electron/shared', () => ({
  sendToWindow: (...args: unknown[]) => { h.sent.push(args); return true; },
}));

/** The fs object pino's stream writes through. */
const streamFs = createRequire(import.meta.url)('fs') as typeof import('fs');
/** Room for a slow CI runner; the real thing takes a few milliseconds. */
const WAIT = { interval: 5, timeout: 10_000 };
const METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;
const originals = Object.fromEntries(METHODS.map((m) => [m, console[m]])) as Record<typeof METHODS[number], typeof console.log>;
/** What runs at process exit because of the logger: its own hook, and pino's
 *  (one per process, so it stays from the first test on). */
const hooksBefore = process.listeners('exit');
const loggerHooks = () => (process.listeners('exit') as Array<(code: number) => void>).filter((hook) => !hooksBefore.includes(hook));

beforeEach(() => {
  h.userData = mkdtempSync(join(tmpdir(), 'sarvinbox-diskfull-'));
  Object.assign(h, { full: false, syncWrites: 0, sent: [] });
  const { write, writeSync } = streamFs;
  vi.spyOn(streamFs, 'write').mockImplementation(((...args: any[]) => {
    if (h.full) { setImmediate(args.at(-1), noSpace()); return; }
    (write as any)(...args);
  }) as any);
  vi.spyOn(streamFs, 'writeSync').mockImplementation(((...args: any[]) => {
    if (!h.full) return (writeSync as any)(...args);
    // Give up after a few rounds, so that a broken fix fails here instead of
    // hanging the test process, which is what it does to the app.
    if (++h.syncWrites > 3) return Number.MAX_SAFE_INTEGER;
    throw noSpace();
  }) as any);
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const m of METHODS) console[m] = originals[m];
  rmSync(h.userData, { recursive: true, force: true });
});

afterAll(() => {
  for (const hook of loggerHooks()) process.removeListener('exit', hook);
});

describe('app.log on a full disk (real pino)', () => {
  it('goes off without an uncaught exception, never blocks a flush or the exit, and comes back', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const logger = await import('../../../../electron/utils/file-logger');
    logger.muteTerminalOutput();
    const path = logger.initFileLogger()!;
    const file = () => readFileSync(path, 'utf8');
    console.log('before');
    await vi.waitFor(() => { if (!file().includes('before')) throw new Error('not written yet'); }, WAIT);

    h.full = true;
    console.log('the failing one');
    console.log('waiting behind it');
    // An unhandled 'error' event would fail this test run as an uncaught exception.
    await vi.waitFor(() => expect(h.sent).toEqual([['system:disk-full', true]]), WAIT);
    console.log('while off');

    logger.flushFileLogger();
    for (const hook of loggerHooks()) hook(0);
    expect(h.syncWrites).toBe(0);

    h.full = false;
    vi.advanceTimersByTime(60_000);
    console.log('after');
    await vi.waitFor(() => { if (!file().includes('after')) throw new Error('not written yet'); }, WAIT);
    expect(file()).toMatch(/could not be written for a while: 4 line\(s\) are missing here/);
    expect(file()).not.toContain('the failing one');
    // The line is in the file a moment before the stream hears that it is.
    await vi.waitFor(() => expect(h.sent.at(-1)).toEqual(['system:disk-full', false]), WAIT);
  }, 40_000);

  // The disk fills up in the very moment the user quits: nothing has failed yet,
  // so nothing knows, and the exit hooks are the first to write.
  it('lets the app exit when the first write to fail is the one at quit', async () => {
    const logger = await import('../../../../electron/utils/file-logger');
    logger.muteTerminalOutput();
    const path = logger.initFileLogger()!;
    console.log('before');
    await vi.waitFor(() => { if (!readFileSync(path, 'utf8').includes('before')) throw new Error('not written yet'); }, WAIT);

    h.full = true;
    console.log('in flight');
    console.log('waiting');
    for (const hook of loggerHooks()) hook(0);
    expect(h.syncWrites).toBe(0);
  }, 20_000);

  // A folder squatting on the name, a folder that is gone: the file never opens,
  // and pino's exit hook must not throw at quit over a stream that never was.
  it('lets the app exit when the file could not even be opened', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mkdirSync(join(h.userData, 'app.log'));
    const terminal = vi.fn();
    console.warn = terminal;
    const logger = await import('../../../../electron/utils/file-logger');
    console.log = () => {};
    logger.initFileLogger();
    await vi.waitFor(() => expect(terminal).toHaveBeenCalledWith(expect.stringContaining('app.log cannot be written (EISDIR)')), WAIT);

    for (const hook of loggerHooks()) expect(() => hook(0)).not.toThrow();
    expect(h.sent).toEqual([]); // not a full disk
  }, 20_000);
});
