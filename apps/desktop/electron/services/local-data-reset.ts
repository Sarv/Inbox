import { resolve, join } from 'node:path';

import { FAILURE_CODES, UserFacingError } from '@sarvinbox/core';
import { app, dialog, type BrowserWindow } from 'electron';

import { assertNoProfileReset, eraseProfile, getResetProfiles } from '../../../../scripts/lib/profile-reset.mjs';
import type { LocalDataEraseRequest, LocalDataProfileId, LocalDataProfiles } from '../../src/types/local-data';
import { errorBoxText } from '../utils/error-box-text';

import { consumeLocalDataResetTicket, createLocalDataResetTicket, LOCAL_DATA_RESET_ENV } from './local-data-reset-ticket';

let erasing = false;
let restarting = false;

const labels = { production: 'Sarv Inbox', development: 'Sarv Inbox Dev' } as const;

function identity(requireStandard = true): { profile: LocalDataProfileId; baseDir: string; directory: string; standard: boolean } {
  const name = app.getName();
  const profile = name === labels.production ? 'production' : name === labels.development ? 'development' : null;
  if (!profile) throw new UserFacingError('This application profile cannot be reset.');
  const baseDir = app.getPath('appData');
  const directory = join(baseDir, labels[profile]);
  const comparable = (value: string) => process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value);
  const standard = comparable(app.getPath('userData')) === comparable(directory);
  if (requireStandard && !standard) {
    throw new UserFacingError('A custom data directory is in use. Reset is available only for the standard production and development profiles.');
  }
  return { profile, baseDir, directory, standard };
}

/** Metadata only. Renderer callers can select an enum, never a filesystem path. */
export function getLocalDataProfiles(): LocalDataProfiles {
  const current = identity();
  return {
    currentProfile: current.profile,
    profiles: getResetProfiles({ baseDir: current.baseDir, ignorePid: process.pid }).map(profile => ({
      id: profile.id,
      label: `${profile.label} (${profile.id})`,
      current: profile.id === current.profile,
      exists: profile.exists,
      running: profile.id === current.profile || profile.running,
      path: profile.dir,
      ...(profile.blockedReason ? { blockedReason: profile.blockedReason } : {}),
    })),
  };
}

function validateRequest(value: unknown): LocalDataEraseRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UserFacingError('Choose a profile and confirm the reset.');
  const request = value as Partial<LocalDataEraseRequest>;
  if ((request.profile !== 'production' && request.profile !== 'development')
    || request.confirmation !== `ERASE ${request.profile}`
    || Object.keys(value).some(key => key !== 'profile' && key !== 'confirmation')) {
    throw new UserFacingError('Type the exact confirmation for the selected production or development profile.');
  }
  return request as LocalDataEraseRequest;
}

/**
 * What the window is told when profile-reset refused or failed an erase
 * (CASA 6.2.1): fixed words chosen by its ProfileResetError CODE, never its
 * message — and any other error as it is, for the handler's fixed fallback.
 * Told apart by name and code, not `instanceof`: the class lives in a script
 * module the tests replace.
 */
export function profileResetRefusal(error: unknown, label: string): unknown {
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
  if (name !== 'ProfileResetError' || typeof code !== 'string') return error;
  const refusal = Object.prototype.hasOwnProperty.call(PROFILE_RESET_REFUSALS, code)
    ? PROFILE_RESET_REFUSALS[code]
    : undefined;
  // UNSAFE_PATH, INVALID_RECORD, PROCESS_CHECK_FAILED, INVALID_PROFILE: all
  // refused before anything was removed.
  return refusal?.(label)
    ?? new UserFacingError('The selected profile could not be checked safely, so its local data was not erased.');
}

/**
 * The ProfileResetError codes that get their own sentence. Unquoted keys: the
 * release-debug source guard reads a quoted all-caps name containing PROFIL
 * as an environment variable, and these are error codes, not variables.
 */
const PROFILE_RESET_REFUSALS: Readonly<Record<string, (label: string) => UserFacingError>> = {
  PROFILE_RUNNING: (label) => new UserFacingError(`Quit ${label} before erasing its local data.`),
  RESET_IN_PROGRESS: () =>
    new UserFacingError('A local data reset is already in progress.', { code: FAILURE_CODES.ALREADY_IN_PROGRESS }),
  DELETE_FAILED: (label) =>
    new UserFacingError(`The ${label} profile could not be fully removed. Close the app and try again; the reset is incomplete.`),
};

/** Native confirmation is independent of the renderer's typed confirmation. */
export async function eraseLocalData(value: unknown, parent: BrowserWindow): Promise<{ restarting: boolean; requiresManualStart?: boolean }> {
  const request = validateRequest(value);
  if (erasing || restarting) throw new UserFacingError('A local data reset is already in progress.', { code: FAILURE_CODES.ALREADY_IN_PROGRESS });
  erasing = true;
  try {
    const current = identity();
    const selected = getResetProfiles({ baseDir: current.baseDir, ignorePid: process.pid }).find(profile => profile.id === request.profile);
    if (!selected) throw new UserFacingError('The selected profile is unavailable.');
    // `blockedReason` is profile-reset's own fixed sentence (a ProfileResetError
    // message, or its "could not be checked safely"), the one getProfiles
    // already shows on the row; `label` is the profile's fixed name.
    if (selected.running || selected.blockedReason) throw new UserFacingError(selected.blockedReason || `Quit ${selected.label} before erasing its local data.`);
    if (!selected.exists) throw new UserFacingError('The selected profile has no local data to erase.');
    const isCurrent = current.profile === request.profile;
    const developmentQuit = isCurrent && request.profile === 'development';
    const answer = await dialog.showMessageBox(parent, {
      type: 'warning',
      title: 'Erase all local data',
      message: `Erase all local data for ${selected.label} (${request.profile})?`,
      detail: 'This permanently removes local mail, attachments, accounts, saved passwords and tokens, drafts, Outbox messages, assistant chats, contacts, local calendars and settings. Local-only items cannot be recovered.\n\n'
        + 'Mail on your email servers and the other Inbox profile are not changed. Your browser sign-ins and the OS Keychain encryption master remain; neither restores the deleted Inbox account tokens.\n\n'
        + (developmentQuit ? 'Inbox will quit to finish the reset. Restart your development server afterward.' : isCurrent ? 'Inbox will restart to finish the reset and show onboarding.' : 'The selected profile must remain closed until the reset finishes.'),
      buttons: ['Cancel', developmentQuit ? 'Erase and quit' : isCurrent ? 'Erase and restart' : 'Erase local data'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (answer.response !== 1) throw new UserFacingError('Reset cancelled. No local data was erased.', { code: FAILURE_CODES.CANCELLED });
    if (parent.isDestroyed()) throw new UserFacingError('The confirmation window closed. No local data was erased.');
    if (!isCurrent) {
      // Rechecks paths, liveness and the operation lock after the user confirms.
      try {
        eraseProfile({ profile: request.profile, baseDir: current.baseDir, ignorePid: process.pid });
      } catch (error) {
        throw profileResetRefusal(error, selected.label);
      }
      return { restarting: false };
    }
    const ticket = createLocalDataResetTicket(current.directory, current.profile);
    const previous = process.env[LOCAL_DATA_RESET_ENV];
    const previousKeychain = process.env.SARVINBOX_KEYCHAIN_RELAUNCH;
    process.env[LOCAL_DATA_RESET_ENV] = ticket.token;
    delete process.env.SARVINBOX_KEYCHAIN_RELAUNCH;
    try {
      // Do not replay old mailto URLs, calendar files or open-request arguments
      // into a freshly erased profile. Dev retains only its compiled entrypoint.
      // The renamed development Electron can report isPackaged=true while it
      // still needs '.'/the main entry. The configured profile is authoritative.
      const args = current.profile === 'development' ? process.argv.slice(1, 2) : [];
      if ((app.relaunch as (options: { args: string[] }) => unknown)({ args }) === false) throw new Error('Relaunch was declined');
    } catch {
      ticket.cleanup();
      if (previous === undefined) delete process.env[LOCAL_DATA_RESET_ENV]; else process.env[LOCAL_DATA_RESET_ENV] = previous;
      if (previousKeychain === undefined) delete process.env.SARVINBOX_KEYCHAIN_RELAUNCH; else process.env.SARVINBOX_KEYCHAIN_RELAUNCH = previousKeychain;
      throw new UserFacingError('Inbox could not schedule the reset. No local data was erased.');
    }
    restarting = true;
    setTimeout(() => app.quit(), 150);
    return { restarting: true, ...(developmentQuit ? { requiresManualStart: true } : {}) };
  } finally {
    erasing = false;
  }
}

/** Called at module startup after app identity, before Sentry/logging/DB/session I/O. */
export function initializeLocalDataReset(): { erased: boolean } {
  const token = process.env[LOCAL_DATA_RESET_ENV];
  delete process.env[LOCAL_DATA_RESET_ENV];
  const current = identity(token !== undefined);
  if (token !== undefined) {
    delete process.env.SARVINBOX_KEYCHAIN_RELAUNCH;
    consumeLocalDataResetTicket(current.directory, token, current.profile);
    eraseProfile({ profile: current.profile, baseDir: current.baseDir, ignorePid: process.pid });
    return { erased: true };
  }
  if (current.standard) assertNoProfileReset({ profile: current.profile, baseDir: current.baseDir });
  return { erased: false };
}

export function isLocalDataResetRestarting(): boolean { return restarting; }

/** The title of the box a launch shows when the reset it was started for failed. */
export const LOCAL_DATA_RESET_ERROR_TITLE = 'Local data reset could not be completed';

/**
 * What a release's box says, whatever went wrong (CASA 6.2.1): fixed plain
 * text, never the error's, which can name a folder in the user's profile.
 * Still says what the dev text says: nothing was opened, retry, and the
 * erase may be partial.
 */
export const LOCAL_DATA_RESET_ERROR_MESSAGE = [
  'Sarv Inbox could not finish resetting its data, so it has stopped before opening any of it.',
  '',
  'Close any other Sarv Inbox windows, then try the reset again. Part of the data may already have been erased: do not assume all of it was.',
].join('\n');

/** What a dev build's box says after the error's own text (unchanged from before 1.5.4). */
const LOCAL_DATA_RESET_DEV_ADVICE = 'Inbox has stopped before opening your data. Close other Inbox instances and retry the reset. A failed deletion may be incomplete; do not assume the profile has been erased.';

/**
 * The box for a reset that failed at startup (initializeLocalDataReset threw).
 * A release always shows {@link LOCAL_DATA_RESET_ERROR_MESSAGE}; a dev build
 * shows the error's own text, then the same advice.
 */
export function localDataResetErrorBox(error: unknown, releaseBundle: boolean): { title: string; message: string } {
  if (releaseBundle) return { title: LOCAL_DATA_RESET_ERROR_TITLE, message: LOCAL_DATA_RESET_ERROR_MESSAGE };
  const cause = errorBoxText(error, { releaseBundle, fixed: 'Local data reset could not be completed.' });
  return { title: LOCAL_DATA_RESET_ERROR_TITLE, message: `${cause}\n\n${LOCAL_DATA_RESET_DEV_ADVICE}` };
}
