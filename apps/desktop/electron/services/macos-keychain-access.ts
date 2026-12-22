import { execFile } from 'node:child_process';
import { basename, dirname, join } from 'node:path';

import { app } from 'electron';

const HELPER_FILENAME = 'Sarv Inbox Keychain';
const AUTHORIZATION_TIMEOUT_MS = 120_000;
// The state check never waits for a person, so a slow answer is a broken one.
const STATE_CHECK_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_BYTES = 1024;
const UNAVAILABLE_STATUS = -4; // errSecUnimplemented, also used when no native result was received.
// SecKeychainStatus bits (Security/SecKeychain.h).
const UNLOCKED_FLAG = 1; // kSecUnlockStateStatus
const READABLE_FLAG = 2; // kSecReadPermStatus

export interface MacKeychainAccessResult {
  status: number;
  /** "authorized" reports the native call only; callers must still prove a crypto round trip. */
  outcome: 'authorized' | 'cancelled' | 'unavailable';
}

export interface MacKeychainStateResult {
  /** OSStatus of the non-interactive status query. */
  status: number;
  /** The default keychain's SecKeychainStatus bits; 0 unless status is zero. */
  flags: number;
  /**
   * "open": unlocked AND readable, so asking macOS to unlock it again can only
   * fail or do nothing. Not proof that encryption works: the caller's
   * round-trip probe decides that. "locked": answered, but not both.
   */
  state: 'open' | 'locked' | 'unavailable';
}

function unavailable(): MacKeychainAccessResult {
  return { status: UNAVAILABLE_STATUS, outcome: 'unavailable' };
}

function stateUnavailable(): MacKeychainStateResult {
  return { status: UNAVAILABLE_STATUS, flags: 0, state: 'unavailable' };
}

const isInteger = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
const isOsStatus = (value: unknown): value is number => isInteger(value, -2_147_483_648, 2_147_483_647);

/**
 * The helper's one line, as an object with exactly these numeric fields, or null.
 * Arbitrary child output is rejected rather than exposed in UI, logs or diagnostics.
 */
function decodeFields(output: string, fields: readonly string[]): Record<string, unknown> | null {
  if (Buffer.byteLength(output, 'utf8') > MAX_OUTPUT_BYTES) return null;
  try {
    const value: unknown = JSON.parse(output);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const keys = Object.keys(value);
    if (keys.length !== fields.length || !fields.every(field => keys.includes(field))) return null;
    return value as Record<string, unknown>;
  } catch { return null; }
}

function decodeStatus(output: string): MacKeychainAccessResult {
  const status = decodeFields(output, ['status'])?.status;
  if (!isOsStatus(status)) return unavailable();
  return {
    status,
    outcome: status === 0 ? 'authorized'
      : status === -128 || status === -60006 ? 'cancelled' : 'unavailable',
  };
}

function decodeState(output: string): MacKeychainStateResult {
  const fields = decodeFields(output, ['status', 'flags']);
  const status = fields?.status; const flags = fields?.flags;
  if (!isOsStatus(status) || !isInteger(flags, 0, 0xffff_ffff)) return stateUnavailable();
  if (status !== 0) return { status, flags, state: 'unavailable' };
  const open = (flags & UNLOCKED_FLAG) !== 0 && (flags & READABLE_FLAG) !== 0;
  return { status, flags, state: open ? 'open' : 'locked' };
}

/**
 * Run the helper included in this app's signed Mac bundle with fixed arguments.
 * No renderer input, shell, password or Keychain item is passed to the child.
 */
function runHelper<T>(args: string[], timeout: number, decode: (output: string) => T, fallback: () => T): Promise<T> {
  if (process.platform !== 'darwin') return Promise.resolve(fallback());
  return new Promise<T>(resolve => {
    try {
      const directory = dirname(app.getPath('exe'));
      if (basename(directory) !== 'MacOS' || basename(dirname(directory)) !== 'Contents') {
        resolve(fallback());
        return;
      }
      execFile(join(directory, HELPER_FILENAME), args, {
        encoding: 'utf8',
        timeout,
        maxBuffer: MAX_OUTPUT_BYTES,
        killSignal: 'SIGTERM',
        // The unlock request is interactive (its UI belongs to macOS); neither call reads terminal input.
        windowsHide: true,
      }, (error, stdout) => {
        resolve(error ? fallback() : decode(stdout));
      });
    } catch { resolve(fallback()); }
  });
}

/**
 * Whether the default keychain is unlocked and readable, asked WITHOUT any
 * prompt: the helper's `--check` reads only its status bits. Every failure,
 * and any answer that is not exactly two numbers, is "unavailable".
 */
export function checkMacKeychainState(): Promise<MacKeychainStateResult> {
  return runHelper(['--check'], STATE_CHECK_TIMEOUT_MS, decodeState, stateUnavailable);
}

let inFlight: Promise<MacKeychainAccessResult> | undefined;

/**
 * Request OS-owned authorization once. A process-cached Electron failure still
 * needs a clean relaunch; native status zero does not establish that saved
 * data is readable.
 */
export function requestMacKeychainAccess(): Promise<MacKeychainAccessResult> {
  if (process.platform !== 'darwin') return Promise.resolve(unavailable());
  if (inFlight) return inFlight;
  const pending = runHelper([], AUTHORIZATION_TIMEOUT_MS, decodeStatus, unavailable);
  // One native prompt at a time, including callers in different recovery paths.
  inFlight = pending.finally(() => { inFlight = undefined; });
  return inFlight;
}
