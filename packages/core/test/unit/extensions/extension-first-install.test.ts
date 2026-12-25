/**
 * What is left behind when an extension cannot start straight after it is installed.
 *
 * Thread Summary failed to start for everyone who installed it, and stayed in the list, on,
 * with its folder on disk: a failed install that looked like an installed extension. A first
 * install that fails in the extension's own code is now taken back. Everything else about a
 * failed start stays: an update keeps its row (the copy before it is gone), and an extension
 * this COMPUTER would not start has nothing wrong with it.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EXTENSION_COULD_NOT_START } from '../../../src/extensions/extension-host';
import { ExtensionManager } from '../../../src/extensions/extension-manager';
import { createInProcessChannelPair } from '../../../src/extensions/runtime/in-process-channel';
import { startExtensionSandbox } from '../../../src/extensions/runtime/sandbox';
import { UnsupportedNodeApiError } from '../../../src/extensions/runtime/unsupported-node-api';
import { TimeoutError } from '../../../src/utils/timeout';
import { isUserFacingError, UserFacingError } from '../../../src/utils/user-facing-error';

let workDir: string;
let base: string;
let source: string;
const managers: ExtensionManager[] = [];

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'sarvinbox-first-install-'));
  base = join(workDir, 'data');
  source = join(workDir, 'source');
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'index.js'), 'exports.activate = () => {};');
  writeFileSync(
    join(source, 'sarvinbox-extension.json'),
    JSON.stringify({ id: 'summary', name: 'Thread Summary', version: '1.0.0', description: 'd', author: 'a', main: 'index.js', engines: { sarvinbox: '>=0.1.0' }, permissions: ['storage:local'] })
  );
});
afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.shutdown()));
  rmSync(workDir, { recursive: true, force: true });
});

/** A manager whose extensions run `activate`, or whose sandbox cannot be opened. */
async function manager(options: { activate?: () => void; refuse?: Error; showErrorDetails?: boolean } = {}) {
  const reportProblem = vi.fn();
  const made = new ExtensionManager({
    extensionsBaseDir: base,
    showErrorDetails: options.showErrorDetails,
    uiBackend: { notify: vi.fn(), dismiss: vi.fn(), reportProblem },
    createChannel: () => {
      if (options.refuse) throw options.refuse;
      const pair = createInProcessChannelPair();
      startExtensionSandbox(pair.sandbox, () => ({ activate: options.activate ?? (() => {}) }));
      return pair.host;
    },
  });
  managers.push(made);
  await made.initialize();
  return { made, reportProblem };
}

const failing = () => {
  throw new Error('sentinel: its own words, with a path /Users/someone');
};
const failureOf = (install: Promise<unknown>): Promise<Error> =>
  install.then(() => { throw new Error('the install did not fail'); }, (error: Error) => error);

describe('a first install whose extension cannot start', () => {
  // Breaks: the extension stays installed, switched on and dead after "install" failed, and
  // comes back with the same failure at every launch.
  it('is taken back: no row, no folder, nothing at the next launch', async () => {
    const { made, reportProblem } = await manager({ activate: failing });

    const error = await failureOf(made.installExtension(source, { undoIfItCannotStart: true }));

    expect(made.getInstalledExtensions()).toEqual([]);
    expect(existsSync(join(base, 'extensions', 'summary'))).toBe(false);
    expect(readFileSync(join(base, 'extensions-state.json'), 'utf8')).not.toContain('summary');
    // Worded for the person who pressed Install, and never in the extension's words.
    expect(isUserFacingError(error)).toBe(true);
    expect(error.message).toMatch(new RegExp(`^${EXTENSION_COULD_NOT_START}`));
    expect(error.message).toMatch(/It was not installed\.$/);
    expect(error.message).not.toContain('sentinel');
    // The install dialog says it. A card would point at an extension that is not there.
    expect(reportProblem).not.toHaveBeenCalled();
  });

  // Breaks: the one sentence that says WHY (a missing Node API) is lost with the row it was on.
  it('says which Node API it needed', async () => {
    const { made } = await manager({ activate: () => { throw new UnsupportedNodeApiError('fs'); } });
    const error = await failureOf(made.installExtension(source, { undoIfItCannotStart: true }));

    expect(error.message).toContain('"fs"');
    expect(error.message).toMatch(/It was not installed\.$/);
  });

  // Breaks: trying again after a failed install says "already installed".
  it('can be installed again once the cause is gone', async () => {
    let broken = true;
    const { made } = await manager({ activate: () => { if (broken) failing(); } });
    await failureOf(made.installExtension(source, { undoIfItCannotStart: true }));
    broken = false;

    await expect(made.installExtension(source, { undoIfItCannotStart: true })).resolves.toMatchObject({ id: 'summary', enabled: true });
  });

  // Breaks: an extension is taken away because of the COMPUTER (no working sandbox, or a slow
  // start), though its panel and the scanning the app does for it would have worked.
  it.each([
    ['the host refuses to run it', new UserFacingError('This computer has no working sandbox.')],
    ['the sandbox is too slow', new TimeoutError('Extension sandbox did not start')],
  ])('stays installed when %s, and says so on a card', async (_case, refuse) => {
    const { made, reportProblem } = await manager({ refuse });
    await failureOf(made.installExtension(source, { undoIfItCannotStart: true }));

    expect(made.getRegistry().get('summary')).toMatchObject({ enabled: true });
    expect(existsSync(join(base, 'extensions', 'summary'))).toBe(true);
    expect(reportProblem).toHaveBeenCalledTimes(1);
  });

  // Breaks: a failed UPDATE takes the extension away. The caller asks for no undo then.
  it('stays installed when no undo was asked for', async () => {
    const { made, reportProblem } = await manager({ activate: failing });
    await failureOf(made.installExtension(source));

    expect(made.getRegistry().get('summary')).toMatchObject({ enabled: true });
    expect(made.getExtensionInfo('summary')?.error).toContain(EXTENSION_COULD_NOT_START);
    expect(reportProblem).toHaveBeenCalledTimes(1);
  });

  // Breaks: an undo that fails (a locked file on Windows) claims "It was not installed" about
  // an extension that is still in the list.
  it('does not claim it is gone when it could not be taken away', async () => {
    const { made } = await manager({ activate: failing });
    vi.spyOn(made.getRegistry(), 'uninstall').mockRejectedValue(new Error('EBUSY'));

    const error = await failureOf(made.installExtension(source, { undoIfItCannotStart: true }));

    expect(error.message).not.toContain('It was not installed');
    expect(made.getRegistry().get('summary')).toBeDefined();
    vi.restoreAllMocks();
  });

  // Breaks: a healthy install is undone, or reported as a problem.
  it('leaves an extension that starts alone', async () => {
    const { made, reportProblem } = await manager();
    await made.installExtension(source, { undoIfItCannotStart: true });

    expect(made.getExtensionInfo('summary')).toMatchObject({ state: 'active' });
    expect(reportProblem).not.toHaveBeenCalled();
  });

  // Breaks: the failure of an earlier install is remembered, so switching the extension on
  // later never shows a card again.
  it('shows a card again when it fails later, outside an install', async () => {
    let broken = false;
    const { made, reportProblem } = await manager({ activate: () => { if (broken) failing(); } });
    await made.installExtension(source, { undoIfItCannotStart: true });
    await made.disableExtension('summary');
    broken = true;
    await failureOf(made.enableExtension('summary'));

    expect(reportProblem).toHaveBeenCalledTimes(1);
    expect(made.getRegistry().get('summary')).toBeDefined();
  });
});
