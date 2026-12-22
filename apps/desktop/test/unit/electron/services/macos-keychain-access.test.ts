import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({ exec: vi.fn(), getPath: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile: native.exec }));
vi.mock('electron', () => ({ app: { getPath: native.getPath } }));

import { checkMacKeychainState, requestMacKeychainAccess } from '../../../../electron/services/macos-keychain-access';
import { asPlatformAsync } from '../../../helpers/as-platform';

type NativeCallback = (error: Error | null, stdout: string) => void;
const executableDirectory = '/Applications/Sarv Inbox.app/Contents/MacOS';
const unavailable = { outcome: 'unavailable', status: -4 };

beforeEach(() => {
  vi.resetAllMocks();
  native.getPath.mockReturnValue(join(executableDirectory, 'Sarv Inbox'));
  native.exec.mockImplementation((_file, _args, _options, callback: NativeCallback) => {
    callback(null, '{"status":0}\n');
  });
});

describe('macOS native Keychain authorization', () => {
  it('runs only the helper in this Mac bundle, with no arguments, password, shell or renderer input', async () => {
    await asPlatformAsync('darwin', async () => {
      expect(await requestMacKeychainAccess()).toEqual({ outcome: 'authorized', status: 0 });
    });
    expect(native.getPath).toHaveBeenCalledExactlyOnceWith('exe');
    expect(native.exec).toHaveBeenCalledExactlyOnceWith(
      join(executableDirectory, 'Sarv Inbox Keychain'), [],
      { encoding: 'utf8', timeout: 120_000, maxBuffer: 1024, killSignal: 'SIGTERM', windowsHide: true },
      expect.any(Function),
    );
  });

  it.each(['win32', 'linux', 'freebsd'] as const)('never executes a helper or checks bundle paths on %s', async platform => {
    expect(await asPlatformAsync(platform, requestMacKeychainAccess)).toEqual(unavailable);
    expect(native.exec).not.toHaveBeenCalled(); expect(native.getPath).not.toHaveBeenCalled();
  });

  it.each([
    [0, 'authorized'], [-128, 'cancelled'], [-60006, 'cancelled'],
    [-25337, 'unavailable'], [-2147416032, 'unavailable'], [-4, 'unavailable'],
    [-2_147_483_648, 'unavailable'], [2_147_483_647, 'unavailable'],
  ] as const)('returns only the numeric native status %s with outcome %s', async (status, outcome) => {
    native.exec.mockImplementation((_file, _args, _options, callback: NativeCallback) => {
      callback(null, JSON.stringify({ status }));
    });
    expect(await asPlatformAsync('darwin', requestMacKeychainAccess)).toEqual({ status, outcome });
  });

  it.each([
    '', 'secret-raw-error', '{}', 'null', '[]', '0', '{"status":"0"}',
    '{"status":1.2}', '{"status":2147483648}', '{"status":-2147483649}',
    '{"status":0,"password":"secret-raw-error"}', '{"status":null}',
    `${' '.repeat(1024)}{"status":0}`, '{"status":0}\nsecret-raw-error',
  ])('rejects malformed, oversized or unexpected native output %j without exposing it', async output => {
    native.exec.mockImplementation((_file, _args, _options, callback: NativeCallback) => {
      callback(null, output);
    });
    const result = await asPlatformAsync('darwin', requestMacKeychainAccess);
    expect(result).toEqual(unavailable);
    expect(JSON.stringify(result)).not.toContain('secret-raw-error');
  });

  it('coalesces concurrent calls into one OS authorization prompt and resets after completion', async () => {
    let finish!: NativeCallback;
    native.exec.mockImplementation((_file, _args, _options, callback: NativeCallback) => { finish = callback; });
    await asPlatformAsync('darwin', async () => {
      const first = requestMacKeychainAccess(); const second = requestMacKeychainAccess();
      expect(first).toBe(second); expect(native.exec).toHaveBeenCalledOnce();
      finish(null, '{"status":-128}');
      expect(await first).toEqual({ status: -128, outcome: 'cancelled' });
      expect(await second).toEqual({ status: -128, outcome: 'cancelled' });
      const third = requestMacKeychainAccess();
      expect(third).not.toBe(first); expect(native.exec).toHaveBeenCalledTimes(2);
      finish(null, '{"status":0}'); expect(await third).toEqual({ status: 0, outcome: 'authorized' });
    });
  });

  it.each(['ENOENT', 'EACCES', 'ETIMEDOUT', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'])('sanitizes %s and never retries automatically', async code => {
    native.exec.mockImplementation((_file, _args, _options, callback: NativeCallback) => {
      callback(Object.assign(new Error('secret in native stderr or path'), { code, killed: true }), '{"status":0}');
    });
    expect(await asPlatformAsync('darwin', requestMacKeychainAccess)).toEqual(unavailable);
    expect(native.exec).toHaveBeenCalledOnce();
  });

  it('sanitizes synchronous spawn/path failures and allows an explicit later attempt', async () => {
    await asPlatformAsync('darwin', async () => {
      native.getPath.mockImplementationOnce(() => { throw new Error('private profile path'); });
      expect(await requestMacKeychainAccess()).toEqual(unavailable); expect(native.exec).not.toHaveBeenCalled();
      native.exec.mockImplementationOnce(() => { throw new Error('private child error'); });
      expect(await requestMacKeychainAccess()).toEqual(unavailable);
      expect(await requestMacKeychainAccess()).toEqual({ status: 0, outcome: 'authorized' });
    });
  });

  it.each(['/usr/bin/electron', '/Applications/Sarv Inbox.app/Resources/Sarv Inbox'])('refuses a helper outside the application bundle: %s', async executable => {
    native.getPath.mockReturnValue(executable);
    expect(await asPlatformAsync('darwin', requestMacKeychainAccess)).toEqual(unavailable);
    expect(native.exec).not.toHaveBeenCalled();
  });
});

// The non-interactive state check decides whether startup may skip the unlock
// prompt. If it ran anything but --check, it could raise a prompt by itself; if
// it trusted loose output, a stray "open" could skip an unlock a locked keychain needs.
describe('macOS native Keychain state check', () => {
  const stateUnavailable = { state: 'unavailable', status: -4, flags: 0 };
  const answer = (output: string) => native.exec.mockImplementation((_file, _args, _options, callback: NativeCallback) => { callback(null, output); });

  it('runs only the bundled helper with --check, a short timeout and no input', async () => {
    answer('{"status":0,"flags":7}\n');
    expect(await asPlatformAsync('darwin', checkMacKeychainState)).toEqual({ state: 'open', status: 0, flags: 7 });
    expect(native.exec).toHaveBeenCalledExactlyOnceWith(
      join(executableDirectory, 'Sarv Inbox Keychain'), ['--check'],
      { encoding: 'utf8', timeout: 15_000, maxBuffer: 1024, killSignal: 'SIGTERM', windowsHide: true },
      expect.any(Function),
    );
  });

  // Open means unlocked AND readable (kSecUnlockStateStatus | kSecReadPermStatus);
  // anything less must keep the authorize-first path. Other bits are ignored.
  it.each([
    [7, 'open'], [3, 'open'], [0xffff_ffff, 'open'], [0x103, 'open'],
    [0, 'locked'], [1, 'locked'], [2, 'locked'], [4, 'locked'], [5, 'locked'], [6, 'locked'],
  ] as const)('reads flags %s as %s', async (flags, state) => {
    answer(JSON.stringify({ status: 0, flags }));
    expect(await asPlatformAsync('darwin', checkMacKeychainState)).toEqual({ state, status: 0, flags });
  });

  // A failed status query says nothing about the keychain, whatever flags came with it.
  it.each([[-25307, 0], [-25294, 7], [-50, 0]] as const)('treats native status %s as unavailable, never open', async (status, flags) => {
    answer(JSON.stringify({ status, flags }));
    expect(await asPlatformAsync('darwin', checkMacKeychainState)).toEqual({ state: 'unavailable', status, flags });
  });

  it.each([
    '', 'secret-raw-error', '{}', 'null', '[]', '7', '{"status":0}', '{"flags":7}',
    '{"status":"0","flags":7}', '{"status":0,"flags":"7"}', '{"status":0,"flags":-1}', '{"status":0,"flags":4294967296}',
    '{"status":0,"flags":7.5}', '{"status":0.5,"flags":7}', '{"status":2147483648,"flags":7}', '{"status":0,"flags":null}',
    '{"status":0,"flags":7,"password":"secret-raw-error"}', '{"status":0,"state":"open"}',
    `${' '.repeat(1024)}{"status":0,"flags":7}`, '{"status":0,"flags":7}\nsecret-raw-error',
  ])('rejects malformed, oversized or unexpected check output %j without exposing it', async output => {
    answer(output);
    const result = await asPlatformAsync('darwin', checkMacKeychainState);
    expect(result).toEqual(stateUnavailable);
    expect(JSON.stringify(result)).not.toContain('secret-raw-error');
  });

  // The unlock answer must not be read as a state answer, nor the reverse: a
  // stale helper that ignores --check answers {"status":0} and must stay "unavailable".
  it('keeps the two answers apart', async () => {
    answer('{"status":0}');
    expect(await asPlatformAsync('darwin', checkMacKeychainState)).toEqual(stateUnavailable);
    answer('{"status":0,"flags":7}');
    expect(await asPlatformAsync('darwin', requestMacKeychainAccess)).toEqual(unavailable);
  });

  it.each(['ENOENT', 'EACCES', 'ETIMEDOUT', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'])('sanitizes %s as unavailable', async code => {
    native.exec.mockImplementation((_file, _args, _options, callback: NativeCallback) => {
      callback(Object.assign(new Error('secret in native stderr or path'), { code, killed: true }), '{"status":0,"flags":7}');
    });
    expect(await asPlatformAsync('darwin', checkMacKeychainState)).toEqual(stateUnavailable);
  });

  it('sanitizes synchronous path and spawn failures', async () => {
    await asPlatformAsync('darwin', async () => {
      native.getPath.mockImplementationOnce(() => { throw new Error('private profile path'); });
      expect(await checkMacKeychainState()).toEqual(stateUnavailable); expect(native.exec).not.toHaveBeenCalled();
      native.exec.mockImplementationOnce(() => { throw new Error('private child error'); });
      expect(await checkMacKeychainState()).toEqual(stateUnavailable);
    });
  });

  it.each(['win32', 'linux', 'freebsd'] as const)('never executes a helper on %s', async platform => {
    expect(await asPlatformAsync(platform, checkMacKeychainState)).toEqual(stateUnavailable);
    expect(native.exec).not.toHaveBeenCalled(); expect(native.getPath).not.toHaveBeenCalled();
  });

  it.each(['/usr/bin/electron', '/Applications/Sarv Inbox.app/Resources/Sarv Inbox'])('refuses a helper outside the application bundle: %s', async executable => {
    native.getPath.mockReturnValue(executable);
    expect(await asPlatformAsync('darwin', checkMacKeychainState)).toEqual(stateUnavailable);
    expect(native.exec).not.toHaveBeenCalled();
  });

  // A check is not an authorization: it must not take the one-prompt slot, or
  // a state check during a pending prompt would hand back the prompt's answer.
  it('runs beside a pending authorization without sharing its result', async () => {
    const callbacks: NativeCallback[] = [];
    native.exec.mockImplementation((_file, _args, _options, callback: NativeCallback) => { callbacks.push(callback); });
    await asPlatformAsync('darwin', async () => {
      const authorization = requestMacKeychainAccess(); const check = checkMacKeychainState();
      expect(native.exec).toHaveBeenCalledTimes(2);
      expect(native.exec.mock.calls.map(call => call[1])).toEqual([[], ['--check']]);
      callbacks[1]!(null, '{"status":0,"flags":0}'); callbacks[0]!(null, '{"status":-128}');
      expect(await check).toEqual({ state: 'locked', status: 0, flags: 0 });
      expect(await authorization).toEqual({ status: -128, outcome: 'cancelled' });
    });
  });
});
