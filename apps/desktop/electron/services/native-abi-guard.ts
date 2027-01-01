/**
 * Boot guard: refuse to start on a native SQLite module this process cannot load.
 *
 * `better-sqlite3` dlopens lazily — nothing fails at import, only at the first
 * `new Database(...)` — and every core-DB read absorbs that throw and answers
 * with an empty result. An unreadable store and an empty store are the same
 * value and opposite facts, so the app boots looking like a fresh install: no
 * accounts, no folders, no mail, onboarding screen. On 2026-09-09 that read
 * cost two live mailbox databases, swept as orphans of accounts the registry
 * could no longer name.
 *
 * The sweeps are guarded now, but "looks like a fresh install" is still the
 * worst possible way to report a broken toolchain: it invites the user to add
 * their account again on top of data that is still there. So we provoke the
 * load ourselves before anything opens a real database, and stop with a named
 * error instead.
 *
 * The message builder is pure so it can be asserted on without an actually
 * broken binding — the text IS the feature.
 *
 * Who reads it decides what it says (CASA 6.2.1). A developer, who flipped
 * the ABI by running the tests, gets the rebuild command and the raw load
 * error in the box. A user of a release cannot run that command and gets a
 * fixed plain message ({@link ABI_FAILURE_RELEASE_MESSAGE}); the load error
 * (which names the install folder, and so the user on Windows and Linux) goes
 * to app.log only, with the home folder written as `~`.
 */

import { createLogger, failureCause } from '@sarvinbox/core';
import { describeNativeAbiFailure, probeBundledSqlite, type NativeSqliteProbe } from '@sarvinbox/storage-node';
import { app } from 'electron';

import { isReleaseBundle } from '../utils/dev-mode';
import { withoutHomeDir } from '../utils/log-path';
import { showStartupErrorBox } from '../utils/startup-dialog';

const logger = createLogger('native-abi-guard');

/** Title of the error dialog. Shown by name on all three platforms. */
export const ABI_FAILURE_TITLE = 'Sarv Inbox cannot open its databases';

/**
 * What a release's box says, whatever the cause: no command, no file path, no
 * error text. Still says that nothing was deleted (see abiFailureReport).
 */
export const ABI_FAILURE_RELEASE_MESSAGE = [
  'Sarv Inbox could not load a part it needs to open its databases, so it has stopped.',
  '',
  'Nothing has been read, changed or deleted: your accounts and mail are still on this computer.',
  '',
  'Install Sarv Inbox again, then start it.',
].join('\n');

/**
 * What the user (or the developer who flipped the ABI) is told.
 *
 * Deliberately says that nothing was deleted: the failure looks exactly like
 * data loss from the outside, and someone who believes their mail is gone does
 * destructive things to get it back.
 */
export function abiFailureReport(cause: unknown): string {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return [
    describeNativeAbiFailure(cause),
    '',
    'The native SQLite module is built for exactly ONE runtime at a time: the app',
    "needs Electron's, and running the test suite builds it for Node. Nothing has",
    'been read, written or deleted — the app is stopping here rather than starting',
    'up with no accounts and no mail, which is what an unreadable database looks',
    'like from the inside.',
    '',
    'Rebuild it for Electron, then start the app again:',
    '',
    '  node scripts/native-abi.mjs electron',
    '',
    `Underlying load error: ${detail}`,
  ].join('\n');
}

/**
 * The app.log line for a failed load in a release: which ABIs (numbers only),
 * the failure's code or class, and the load error with the home folder
 * written as `~` — what a bug report needs, and nothing the box shows. The
 * loader's message is the diagnosis (wrong ABI, wrong CPU, a missing
 * library); it carries a file path and the system's reason, never mail.
 */
export function abiFailureLogLine(cause: unknown, redactHome: (text: string) => string = withoutHomeDir): string {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return `${describeNativeAbiFailure(cause)} (${failureCause(cause)}) Load error: ${redactHome(detail)}`;
}

export interface NativeAbiGuardDeps {
  probe?: () => NativeSqliteProbe;
  showErrorBox?: (title: string, content: string) => void;
  quit?: () => void;
  log?: (message: string) => void;
  /** Whether this bundle was built for release (`isReleaseBundle()`): decides what the box says. */
  releaseBundle?: boolean;
}

/**
 * Provoke the addon load. Returns true when the app may continue; on failure it
 * reports, quits, and returns false — the caller must stop initializing.
 */
export function ensureNativeSqliteLoadable(deps: NativeAbiGuardDeps = {}): boolean {
  const {
    probe = probeBundledSqlite,
    showErrorBox = showStartupErrorBox,
    quit = () => app.quit(),
    log = (message: string) => logger.error(message),
    releaseBundle = isReleaseBundle(),
  } = deps;

  const result = probe();
  if (result.ok) return true;

  // The log first: a headless or auto-started run may never see the dialog, and
  // an error box the user dismisses leaves nothing behind to diagnose from.
  // A dev build logs the whole report, rebuild command included; a release
  // logs the diagnosis and shows a fixed message (CASA 6.2.1).
  const report = releaseBundle ? ABI_FAILURE_RELEASE_MESSAGE : abiFailureReport(result.cause);
  log(`[Main] ${ABI_FAILURE_TITLE}\n${releaseBundle ? abiFailureLogLine(result.cause) : report}`);
  // Best-effort — a dialog can fail on a Linux session with no display server,
  // and a guard that throws on the way to reporting a failure reports nothing.
  try {
    showErrorBox(ABI_FAILURE_TITLE, report);
  } catch (err) {
    log(`[Main] could not show the native-module error dialog (${failureCause(err)})`);
  }
  quit();
  return false;
}
