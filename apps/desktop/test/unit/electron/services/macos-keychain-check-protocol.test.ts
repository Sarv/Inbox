import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const exe = vi.hoisted(() => ({ path: '' }));
vi.mock('electron', () => ({ app: { getPath: () => exe.path } }));

import { checkMacKeychainState } from '../../../../electron/services/macos-keychain-access';

const require = createRequire(import.meta.url);
const { buildKeychainHelper } = require('../../../../build/keychain-helper.js') as {
  buildKeychainHelper: (options: { directory: string; arch: string }) => Promise<string>;
};
// Compiling with clang is a fixed cost, not one that grows with input; CI Macs are slower.
const BUILD_TIMEOUT_MS = 180_000;

// The helper's --check answer and the app's decoder are written in two
// languages; if they drift, every check reads "unavailable" and startup goes
// back to the unlock request an out-of-sync keychain refuses (the 1.5.3
// launch failure), with every mocked test still green. This compiles the
// real source and reads its real answer. It runs ONLY --check, which reads the
// default keychain's status bits and never unlocks, prompts or reads an item.
describe.runIf(process.platform === 'darwin')('the real Keychain helper and the app agree on --check', () => {
  let root = '';
  let helper = '';
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'inbox-keychain-check-'));
    const directory = join(root, 'Sarv Inbox.app', 'Contents', 'MacOS');
    await mkdir(directory, { recursive: true });
    helper = await buildKeychainHelper({ directory, arch: process.arch });
    exe.path = join(directory, 'Sarv Inbox');
  }, BUILD_TIMEOUT_MS);
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  it('prints exactly a status and flags, and the app decodes that same answer', async () => {
    const { stdout } = await promisify(execFile)(helper, ['--check'], { encoding: 'utf8', timeout: 15_000 });
    expect(stdout).toMatch(/^\{"status":-?\d+,"flags":\d+\}\n$/);
    const answer = JSON.parse(stdout) as { status: number; flags: number };
    const decoded = await checkMacKeychainState();
    // Whatever this Mac's keychain is like, the decoder must read the answer, not fall back.
    expect({ status: decoded.status, flags: decoded.flags }).toEqual(answer);
    expect(decoded.state).toBe(answer.status !== 0 ? 'unavailable' : (answer.flags & 3) === 3 ? 'open' : 'locked');
  });
});
