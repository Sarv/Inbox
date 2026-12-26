/**
 * App-settings durability bootstrap — MUST be the very first import in main.tsx,
 * before the store/App (and every synchronous `localStorage` settings reader)
 * loads.
 *
 * Common app-level settings (the `sarvinbox-settings` blob incl. signatures,
 * view mode, AI config, UI prefs) historically lived ONLY in localStorage, so a
 * cleared/corrupt profile silently wiped them — "my signature is gone". This
 * module makes the core DB (`sarvinbox-core.db`, main-owned) the durable source
 * of truth for those settings while keeping localStorage as the fast, synchronous
 * read cache the rest of the app already uses:
 *
 *   1. RESTORE  — on boot, any managed key missing from localStorage, or damaged
 *      there (see expectedShape), but present in the DB is written back into
 *      localStorage (byte-for-byte), so the existing sync readers just work.
 *   2. MIGRATE  — any managed key present in localStorage but not yet in the DB
 *      is pushed to the DB (first-run migration for existing users).
 *   3. SEED     — on a truly fresh profile (no settings anywhere) the default
 *      settings blob is written to BOTH, so the DB is created with sane defaults.
 *      A profile from before the category mirroring default changed gets the
 *      choice it had until then written down once (keepMirrorChoice).
 *   4. MIRROR   — `localStorage.setItem`/`removeItem` are wrapped so every future
 *      write to a managed key is mirrored to the DB automatically (single point,
 *      covers every writer without touching call sites).
 *
 * Secrets and the account registry are handled elsewhere (vault / account_registry)
 * and are deliberately NOT managed here.
 */
import { createLogger } from '@sarvinbox/core/logger';
import { senderIdentityPolicyFromSettings } from '@sarvinbox/core/sender-identity-policy';

import { defaultSettings } from '../components/settings/types';
import { categoryLabelsOfOlderVersion, storedCategoryLabelChoice } from '../config/category-label-choice';
import { SETTINGS_KEY, SETTINGS_WRITTEN_EVENT } from '../config/inbox-types';
import { MANAGED_APP_SETTING_KEYS, isManagedAppSettingKey } from '../config/managed-app-settings';
import { warnIfNotStored } from '../utils/durable-mirror';

const log = createLogger('AppSettingsSync');

// The durable settings (and what is deliberately left out) are listed in
// config/managed-app-settings.ts — main refuses every other key.

type SettingsApi = {
  getAllSync: () => Record<string, string>;
  set: (key: string, value: string) => Promise<unknown>;
  delete: (key: string) => Promise<unknown>;
};

function getApi(): SettingsApi | null {
  const api = (window as any)?.electronAPI?.appSettings;
  return api && typeof api.getAllSync === 'function' ? (api as SettingsApi) : null;
}

/** Whether someone has used this profile before: it has accounts, or any setting of its own. */
function isUsedProfile(dbValues: Record<string, string>): boolean {
  return localStorage.getItem('sarvinbox-accounts') != null
    || MANAGED_APP_SETTING_KEYS.some((key) => localStorage.getItem(key) != null || dbValues[key] != null);
}

/**
 * The settings with the mirroring choice written down, for a profile that has
 * none: until now "nothing stored" meant ON, and it means OFF for new profiles,
 * so leaving it out would switch an existing user's mirroring off in silence.
 * Null when there is nothing to do, and for settings that cannot be read: those
 * are never overwritten.
 */
function keepMirrorChoice(stored: string): Record<string, unknown> | null {
  let settings: unknown;
  try { settings = JSON.parse(stored); } catch { return null; }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return null;
  if (storedCategoryLabelChoice(settings)) return null;
  return { ...settings, categoryLabels: categoryLabelsOfOlderVersion(settings) };
}

/** What a stored text holds: an object, a list, or neither (plain text, or damaged). */
function shapeOf(text: string): 'object' | 'list' | null {
  try {
    const value: unknown = JSON.parse(text);
    if (Array.isArray(value)) return 'list';
    return value && typeof value === 'object' ? 'object' : null;
  } catch { return null; }
}

/**
 * What a setting must hold: the settings blob is always an object, any other
 * setting what its copy in the DB holds (null when nothing can be said). The
 * window's copy is damaged when it holds something else. A damaged copy is never
 * sent to the DB: it would take the good one there with it.
 */
const expectedShape = (key: string, inDb: string | undefined): 'object' | 'list' | null =>
  key === SETTINGS_KEY ? 'object' : inDb == null ? null : shapeOf(inDb);

/** Reconcile localStorage <-> DB once, then install the write mirror. */
function initAppSettingsSync(): void {
  const api = getApi();
  if (!api) return; // web build / API unavailable → localStorage-only, as before.

  // Native setters, captured BEFORE we wrap them, so restore/migrate below don't
  // recurse through the mirror.
  const nativeSet = localStorage.setItem.bind(localStorage);
  const nativeRemove = localStorage.removeItem.bind(localStorage);

  let dbValues: Record<string, string> = {};
  try { dbValues = api.getAllSync() || {}; } catch { dbValues = {}; }

  for (const key of MANAGED_APP_SETTING_KEYS) {
    const lsVal = localStorage.getItem(key);
    const dbVal = dbValues[key];
    if (lsVal === dbVal) continue;
    const expected = expectedShape(key, dbVal);

    if (lsVal == null && dbVal != null) {
      // RESTORE: localStorage lost it, the DB still has it.
      try { nativeSet(key, dbVal); } catch { /* ignore */ }
    } else if (expected && lsVal != null && shapeOf(lsVal) !== expected) {
      // RESTORE: localStorage's copy is damaged. Without a good one in the DB it
      // stays as it is, and Settings says so.
      const good = dbVal != null && shapeOf(dbVal) === expected ? dbVal : null;
      log.warn(`The stored ${key} cannot be read${good ? ', so the copy in the database was put back' : ''}`);
      if (good) { try { nativeSet(key, good); } catch { /* ignore */ } }
    } else if (lsVal != null && dbVal == null) {
      // MIGRATE: existing user's localStorage value → durable DB.
      warnIfNotStored('A setting', api.set(key, lsVal));
    } else if (lsVal != null && dbVal != null) {
      // Both present but diverged (e.g. a DB write failed on a prior run).
      // localStorage is what the user last saw at runtime — treat it as
      // authoritative and re-push so the DB catches up.
      warnIfNotStored('A setting', api.set(key, lsVal));
    }
  }

  // SEED defaults on a fresh profile: no settings blob anywhere → create it in
  // both, so the core DB is created with sane defaults. An existing profile gets
  // the one default that changed since written down as it was.
  const stored = localStorage.getItem('sarvinbox-settings');
  const seed = stored == null
    ? (dbValues['sarvinbox-settings'] == null
      ? { ...defaultSettings, ...(isUsedProfile(dbValues) ? { categoryLabels: categoryLabelsOfOlderVersion(null) } : {}) }
      : null)
    : keepMirrorChoice(stored);
  if (seed) {
    try {
      const raw = JSON.stringify(seed);
      nativeSet('sarvinbox-settings', raw);
      warnIfNotStored('A setting', api.set('sarvinbox-settings', raw));
    } catch { /* ignore */ }
  }

  // MIRROR every future write to a managed key into the DB. One interception
  // point covers all writers (Settings tabs, EmailList, onboarding, …).
  localStorage.setItem = function patchedSetItem(key: string, value: string): void {
    nativeSet(key, value);
    // A write main did not store is logged; the next boot pushes the value
    // again (it then differs from the DB's copy).
    if (isManagedAppSettingKey(key)) { try { warnIfNotStored('A setting', api.set(key, value)); } catch { /* ignore */ } }
    if (key === 'sarvinbox-settings') {
      pushBacklogCap(value); pushSenderIdentityPolicy(value);
      // Readers holding a parsed copy (the remote-image mode) re-read it.
      try { window.dispatchEvent(new Event(SETTINGS_WRITTEN_EVENT)); } catch { /* ignore */ }
    }
  };
  localStorage.removeItem = function patchedRemoveItem(key: string): void {
    nativeRemove(key);
    if (isManagedAppSettingKey(key)) { try { warnIfNotStored('A setting deletion', api.delete(key)); } catch { /* ignore */ } }
  };
}

/**
 * Mirror the user's "AI Processing Limit" into the main process.
 *
 * The background AI poll runs in main and needs this number to size its
 * newest-N window, but the setting lives here in localStorage. Without this
 * push the window stayed at its hardcoded default: a user who raised the limit
 * to "All" saw the manual run's batch size change and nothing else, while
 * hundreds of fully-eligible older emails stayed outside a window their setting
 * could not move.
 *
 * Fired from the setItem mirror (so every writer is covered) and once at boot.
 * Best-effort — a failed push just leaves the last persisted value in place.
 */
function pushBacklogCap(rawSettings: string | null): void {
  try {
    const cap = rawSettings ? JSON.parse(rawSettings)?.maxAIProcessingEmails : undefined;
    if (typeof cap !== 'number') return;
    void (window as any)?.electronAPI?.ai?.setBacklogCap?.(cap);
  } catch { /* a malformed settings blob must not break boot */ }
}

/**
 * Mirror the sender-identity toggles (BIMI logos, domain favicons, Gravatar
 * contact photos) into main,
 * which owns the lookups and the cache. Off must mean off — no fetch, and
 * nothing cached shown — so main has to know, and the renderer's own identity
 * cache is cleared once main has acknowledged the change.
 *
 * BIMI logos and favicons default on, while Gravatar contact photos
 * require an explicit opt-in. The same core function supplies the General
 * tab's checkboxes and main's own fallback. An unreadable blob pushes nothing: main keeps
 * the reader's last pushed choice rather than a guess.
 */
function pushSenderIdentityPolicy(rawSettings: string | null): void {
  try {
    const parsed = rawSettings ? JSON.parse(rawSettings) : null;
    if (!parsed || typeof parsed !== 'object') return;
    const api = (window as any)?.electronAPI?.identity;
    if (!api?.setPolicy) return;
    void Promise.resolve(api.setPolicy(senderIdentityPolicyFromSettings(parsed))).then(() => {
      window.dispatchEvent(new Event('sarvinbox:identity-policy-changed'));
    }).catch(() => { /* best-effort */ });
  } catch { /* a malformed settings blob must not break boot */ }
}

// "Send crash reports" is deliberately NOT mirrored from here (CASA L-8). Main
// owns that answer, and a push from this blob used to overwrite it on every
// launch with the blob's default (on) — so nobody could ever be "not yet
// asked". The consent dialog and Settings → General read and write main's
// answer directly (services/crash-report-choice).

initAppSettingsSync();
// Boot push: main persists the cap, but a profile restored from the DB (or a
// value changed while main was down) would otherwise not reach it until the
// next time the user opened Settings.
try { pushBacklogCap(localStorage.getItem('sarvinbox-settings')); } catch { /* ignore */ }
try { pushSenderIdentityPolicy(localStorage.getItem('sarvinbox-settings')); } catch { /* ignore */ }
