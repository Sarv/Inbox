import { homedir } from 'os';
import { join } from 'path';

import { describe, expect, it, vi } from 'vitest';

/**
 * The boot guard that refuses to start on an unloadable better-sqlite3.
 *
 * What breaks if this file fails: the app starts anyway. Every core-DB read
 * absorbs the load failure into an empty result, so it comes up as onboarding —
 * no accounts, no folders, no mail — and invites the user to re-add an account
 * on top of data that is still on disk. That reading is what let a startup
 * sweep delete two live mailbox databases.
 */

vi.mock('electron', () => ({
  app: { quit: vi.fn() },
  dialog: { showErrorBox: vi.fn() },
}));

import {
  ABI_FAILURE_RELEASE_MESSAGE,
  ABI_FAILURE_TITLE,
  abiFailureLogLine,
  abiFailureReport,
  ensureNativeSqliteLoadable,
} from '../../../../electron/services/native-abi-guard';

const mismatch = new Error(
  "The module '/x/better_sqlite3.node' was compiled against a different Node.js version " +
    'using NODE_MODULE_VERSION 137. This version of Node.js requires NODE_MODULE_VERSION 148.',
);

/**
 * A guard wired to spies, so nothing quits the test runner. A dev build unless
 * told otherwise, as these tests always ran (the test run is no release bundle).
 */
const harness = (probeResult: { ok: true } | { ok: false; cause: unknown }, releaseBundle = false) => {
  const showErrorBox = vi.fn();
  const quit = vi.fn();
  const logs: string[] = [];
  const ok = ensureNativeSqliteLoadable({
    probe: () => probeResult,
    showErrorBox,
    quit,
    log: (message) => logs.push(message),
    releaseBundle,
  });
  return { ok, showErrorBox, quit, logs };
};

/** A load error the way a user's machine reports it: the install folder (under their home) in it. */
const userMachineFailure = Object.assign(
  new Error(
    `The module '${join(homedir(), 'AppData', 'Local', 'Programs', 'sarv-inbox', 'better_sqlite3.node')}' was compiled against a different Node.js version ` +
      'using NODE_MODULE_VERSION 137. This version of Node.js requires NODE_MODULE_VERSION 149.',
  ),
  { code: 'ERR_DLOPEN_FAILED' },
);

describe('abiFailureReport', () => {
  // Breaks: the reader is told something is wrong but not which way round the
  // mismatch runs, and the two directions have different fixes.
  it('names both ABIs', () => {
    expect(abiFailureReport(mismatch)).toContain(
      'better-sqlite3 is compiled for ABI 137, but this process requires ABI 148.',
    );
  });

  // THE point of the message. This failure is indistinguishable from data loss
  // from the outside, and someone who believes their mail is gone does
  // destructive things to get it back.
  it('says nothing was deleted', () => {
    expect(abiFailureReport(mismatch)).toMatch(/Nothing has\nbeen read, written or deleted/);
  });

  // Breaks: the message is a dead end — actionable without reading any source
  // is the whole reason it exists.
  it('names the command that fixes it', () => {
    expect(abiFailureReport(mismatch)).toContain('node scripts/native-abi.mjs electron');
  });

  // Breaks: nothing is left to confirm the diagnosis against when the parse was
  // wrong or the failure was something else entirely.
  it('keeps the underlying load error', () => {
    expect(abiFailureReport(new Error('ERR_DLOPEN_FAILED: wrong ELF class'))).toContain(
      'ERR_DLOPEN_FAILED: wrong ELF class',
    );
  });

  // Breaks: the formatter throws on a path that is already failing, and the
  // user gets no message at all.
  it.each([
    ['a thrown string', 'plain string'],
    ['null', null],
    ['undefined', undefined],
  ])('survives %s as the cause', (_case, cause) => {
    expect(() => abiFailureReport(cause)).not.toThrow();
  });
});

describe('ensureNativeSqliteLoadable', () => {
  // Breaks: every ordinary boot is stopped by the guard meant to catch a broken
  // one — the worst possible false positive.
  it('lets a working binding through, silently', () => {
    const { ok, showErrorBox, quit, logs } = harness({ ok: true });

    expect(ok).toBe(true);
    expect(showErrorBox).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
    expect(logs).toEqual([]);
  });

  // THE REGRESSION: booting on an unloadable addon is what impersonates a fresh
  // install. The guard must stop the boot, not merely mention the problem.
  it('reports and quits on a failure, and tells the caller to stop', () => {
    const { ok, showErrorBox, quit, logs } = harness({ ok: false, cause: mismatch });

    expect(ok).toBe(false);
    expect(quit).toHaveBeenCalledTimes(1);
    expect(showErrorBox).toHaveBeenCalledWith(ABI_FAILURE_TITLE, expect.stringContaining('ABI 137'));
    // Logged as well as shown: a dialog the user dismisses leaves nothing to
    // diagnose from, and a headless or auto-started run never sees one.
    expect(logs.join('\n')).toContain('ABI 137');
    expect(logs.join('\n')).toContain(ABI_FAILURE_TITLE);
  });

  // Breaks on Linux with no display server: a dialog that throws takes the
  // guard down before it quits, and the app hangs half-initialised instead.
  it('still quits when the dialog cannot be shown', () => {
    const quit = vi.fn();
    const logs: string[] = [];

    const ok = ensureNativeSqliteLoadable({
      probe: () => ({ ok: false, cause: mismatch }),
      showErrorBox: () => { throw new Error('no display'); },
      quit,
      log: (message) => logs.push(message),
    });

    expect(ok).toBe(false);
    expect(quit).toHaveBeenCalledTimes(1);
    // The failure to report is itself reported — otherwise it looks like the
    // guard never ran. Changed deliberately (1.5.4, CASA 6.2.1): this used to
    // expect the dialog error's own text ('no display') in the log; the line
    // now names its kind only (see 'logs only the kind of a failure to show
    // the box' below), so it is matched by what it says, not by that text.
    expect(logs.join('\n')).toContain('could not show the native-module error dialog (Error)');
  });

  // Breaks: the guard's own failure to show the box is logged with the
  // dialog error's text (CASA 6.2.1: an error's message never goes to the
  // log unchecked) instead of its kind.
  it('logs only the kind of a failure to show the box', () => {
    const logs: string[] = [];
    ensureNativeSqliteLoadable({
      probe: () => ({ ok: false, cause: mismatch }),
      showErrorBox: () => { throw Object.assign(new Error('sentinel-dialog-text'), { code: 'ENODISPLAY' }); },
      quit: vi.fn(),
      log: (message) => logs.push(message),
      releaseBundle: true,
    });
    expect(logs.join('\n')).toContain('could not show the native-module error dialog (ENODISPLAY)');
    expect(logs.join('\n')).not.toContain('sentinel-dialog-text');
  });

  // Breaks: the guard probes something other than the addon the app opens its
  // databases with, and proves nothing about the running process.
  it('probes the real addon when no probe is injected', () => {
    expect(ensureNativeSqliteLoadable({ quit: vi.fn(), showErrorBox: vi.fn(), log: vi.fn() })).toBe(true);
  });
});

// CASA 6.2.1: a release shows its users no developer instructions and no raw
// error text. What breaks if this block fails: a user of a release is told to
// run `node scripts/native-abi.mjs electron` (a command they do not have) and
// shown the loader's message with their install folder — or the log loses
// the diagnosis a bug report needs, or a developer loses the rebuild command.
describe('ensureNativeSqliteLoadable in a release', () => {
  // THE finding: the box in a release quoted the rebuild command and the load
  // error. Breaks: either reaches a release's box again.
  it('shows the fixed message, with no command, path or error text', () => {
    const { ok, showErrorBox, quit } = harness({ ok: false, cause: userMachineFailure }, true);
    expect(ok).toBe(false);
    expect(quit).toHaveBeenCalledTimes(1);
    expect(showErrorBox).toHaveBeenCalledWith(ABI_FAILURE_TITLE, ABI_FAILURE_RELEASE_MESSAGE);
    const [, shown] = showErrorBox.mock.calls[0] as [string, string];
    expect(shown).not.toContain('native-abi.mjs');
    expect(shown).not.toContain('NODE_MODULE_VERSION');
    expect(shown).not.toContain('better_sqlite3');
    expect(shown).not.toContain(homedir());
  });

  // The reason the dev message exists still holds for users: the failure
  // looks like data loss. Breaks: the release box drops the reassurance and
  // users re-add accounts on top of data that is still there.
  it('still says nothing was deleted', () => {
    expect(ABI_FAILURE_RELEASE_MESSAGE).toContain('Nothing has been read, changed or deleted');
    expect(ABI_FAILURE_RELEASE_MESSAGE).toContain('still on this computer');
  });

  // Breaks: a release's app.log no longer says which way the ABIs disagree or
  // what the loader said — the only diagnosis a bug report carries — or it
  // writes the user's home folder (and so their name) into it.
  it('logs the diagnosis, with the home folder as ~ and without the developer instructions', () => {
    const { logs } = harness({ ok: false, cause: userMachineFailure }, true);
    const log = logs.join('\n');
    expect(log).toContain(ABI_FAILURE_TITLE);
    expect(log).toContain('better-sqlite3 is compiled for ABI 137');
    expect(log).toContain('(ERR_DLOPEN_FAILED)');
    expect(log).toContain(`Load error: The module '${join('~', 'AppData', 'Local', 'Programs', 'sarv-inbox', 'better_sqlite3.node')}'`);
    expect(log).not.toContain(homedir());
    expect(log).not.toContain('native-abi.mjs');
  });

  // Breaks: the log line throws on the odd causes a dlopen can surface, and
  // the guard reports nothing on the way out.
  it.each([['a string', 'plain string'], ['null', null], ['undefined', undefined]])('builds the log line for %s', (_case, cause) => {
    expect(() => abiFailureLogLine(cause)).not.toThrow();
    expect(abiFailureLogLine(cause, (text) => text)).toContain('better-sqlite3 could not be loaded.');
  });

  // Breaks: a developer who flipped the ABI loses the command that fixes it —
  // the dev box must keep everything the release box drops.
  it('keeps the developer report in a dev build', () => {
    const { showErrorBox, logs } = harness({ ok: false, cause: userMachineFailure }, false);
    const [, shown] = showErrorBox.mock.calls[0] as [string, string];
    expect(shown).toBe(abiFailureReport(userMachineFailure));
    expect(shown).toContain('node scripts/native-abi.mjs electron');
    expect(logs.join('\n')).toContain('node scripts/native-abi.mjs electron');
  });
});
