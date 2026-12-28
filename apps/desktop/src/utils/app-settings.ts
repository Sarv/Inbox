/**
 * Reading the persisted app settings from OUTSIDE React.
 *
 * The settings screen owns the blob through its own hook; everything else —
 * a Zustand slice, a bootstrap module, a plain function — has to read
 * localStorage itself. Doing that inline is how a setting ends up written by
 * the UI and read by nobody: `undoSendDelay` sat in the blob for months while
 * the send path used a hardcoded 5s, so choosing 30 seconds did nothing at all.
 *
 * One safe reader, one place to look for who consumes a setting.
 */
import { failureCause } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';

import { defaultSettings, type AppSettings } from '../components/settings/types';
import { SETTINGS_KEY } from '../config/inbox-types';

const log = createLogger('AppSettings');

/**
 * The stored settings merged over the defaults. Never throws: a corrupt or
 * absent blob reads as the defaults, because this runs on paths (sending mail)
 * where a parse error must not become a lost message.
 */
export function readAppSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return defaultSettings;
    const parsed = JSON.parse(raw) as Partial<AppSettings> | null;
    if (!parsed || typeof parsed !== 'object') return defaultSettings;
    return { ...defaultSettings, ...parsed, markReadOnOpen: markReadOnOpenOf(parsed) };
  } catch {
    return defaultSettings;
  }
}

/**
 * Whether opening a message marks it read. Older versions stored a number of
 * seconds nobody read (`markAsReadDelay`: 0, 1, 3, 5): every mail was marked at
 * once whatever it said, so those all mean on. The one choice among them that
 * asked for something else was "Never" (-1), which now means what it said. Pure.
 */
export function markReadOnOpenOf(settings: unknown): boolean {
  const { markReadOnOpen, markAsReadDelay } = (settings ?? {}) as { markReadOnOpen?: unknown; markAsReadDelay?: unknown };
  return typeof markReadOnOpen === 'boolean' ? markReadOnOpen : markAsReadDelay !== -1;
}

/**
 * Settings a settings screen carries a copy of but does NOT own. Each is
 * changed on its own surface and written the moment the reader chooses, so a
 * screen's copy — loaded when it opened — can be stale by the time its Save is
 * clicked, and writing it back would silently revert the reader's choice.
 *
 *  - `remoteImageMode`: Security → Remote images (`saveRemoteImageMode`).
 *  - `reputation`: Security → Blocklists (read by core's `readBlocklistPrefs`).
 *  - `categoryLabels`: Settings → General (`saveCategoryLabelChoice`).
 */
export const SETTINGS_OWNED_ELSEWHERE = ['remoteImageMode', 'reputation', 'categoryLabels'] as const satisfies readonly (keyof AppSettings)[];

/**
 * Keys an older version kept in the blob that no longer belong there. A
 * screen's working copy still carries one when the stored blob did (it is
 * loaded as `{...defaults, ...stored}`), so Save drops it.
 *
 *  - `crashReports`: the main process owns the crash-report answer (CASA L-8;
 *    services/crash-report-choice). A copy here is stale by definition, and it
 *    is exactly what used to overwrite main's answer on every launch.
 *  - `markAsReadDelay`: became `markReadOnOpen` (see `markReadOnOpenOf`).
 */
export const RETIRED_SETTINGS = ['crashReports', 'markAsReadDelay'] as const;

/**
 * The blob a settings screen's Save writes: its working copy, with every
 * setting another surface owns taken from what is stored NOW. A setting that is
 * not stored at all stays out, rather than being written from the screen's
 * defaults: that would look like a choice, and hide a legacy value the real
 * setting is still read from (the old `autoLoadRemoteImages` boolean). Retired
 * keys are dropped. Pure — `stored` is the parsed blob, or anything unreadable.
 */
export function settingsForSave(screen: AppSettings, stored: unknown): Record<string, unknown> {
  const next: Record<string, unknown> = { ...screen };
  for (const key of RETIRED_SETTINGS) delete next[key];
  const current = stored && typeof stored === 'object' && !Array.isArray(stored)
    ? (stored as Record<string, unknown>)
    : {};
  for (const key of SETTINGS_OWNED_ELSEWHERE) {
    if (Object.prototype.hasOwnProperty.call(current, key)) next[key] = current[key];
    else delete next[key];
  }
  return next;
}

/**
 * Write a settings screen's working copy (Settings, AI Settings) without
 * reverting a setting another surface owns — see {@link settingsForSave}.
 * An unreadable stored blob is replaced, as before: the screen could not have
 * loaded it either, so its copy is the defaults plus the reader's edits.
 */
export function saveSettingsFromScreen(screen: AppSettings): void {
  let stored: unknown = null;
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    stored = raw ? JSON.parse(raw) : null;
  } catch {
    stored = null;
  }
  // Never saved without a mirroring choice: the next launch would take a blob
  // that has none for an older version's, where that meant on.
  const { categoryLabels } = screen;
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({ categoryLabels, ...settingsForSave(screen, stored) }));
}

/** The stored settings as they are: empty when there are none, null when they cannot be read. */
function storedSettings(): Record<string, unknown> | null {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    const stored: unknown = raw ? JSON.parse(raw) : {};
    return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Whether the stored settings can be read. {@link readAppSettings} answers the defaults either way. */
export const canReadSettings = (): boolean => storedSettings() !== null;

/**
 * Put the default settings in the place of ones that cannot be read. Only when
 * the user asked for it: what was stored is gone afterwards. Settings that can
 * be read by now stay as they are. False when nothing could be written.
 */
export function replaceUnreadableSettings(): boolean {
  if (canReadSettings()) return true;
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(defaultSettings));
    return true;
  } catch (error) {
    log.warn(`Could not store the default settings: ${failureCause(error)}`);
    return false;
  }
}

/**
 * Store the settings the user just chose, and only those: every other setting
 * stays as it is stored NOW, whoever wrote it last, and one that another
 * surface owns is not written from here at all. False, with nothing written,
 * when the stored settings cannot be read or written: writing fresh ones over
 * them would lose every other setting, so the caller says that the choice was
 * not kept.
 */
export function saveSettingsPatch(patch: Partial<AppSettings>): boolean {
  const chosen = { ...patch };
  for (const key of SETTINGS_OWNED_ELSEWHERE) delete chosen[key];
  const stored = storedSettings();
  if (!stored) {
    log.warn('Could not store a setting: the stored settings cannot be read');
    return false;
  }
  try {
    // Never saved without a mirroring choice (see saveSettingsFromScreen).
    const next: Record<string, unknown> = {
      categoryLabels: defaultSettings.categoryLabels,
      markReadOnOpen: markReadOnOpenOf(stored),
      ...stored,
      ...chosen,
    };
    for (const key of RETIRED_SETTINGS) delete next[key];
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
    return true;
  } catch (error) {
    log.warn(`Could not store a setting: ${failureCause(error)}`);
    return false;
  }
}

/**
 * Whether r and Shift+R answer everyone (Settings → General → "Default reply
 * behavior"). Only a stored "Reply all" says so. Anything else, settings that
 * cannot be read too, means the sender alone: an answer to one person too few
 * is noticed, one to everybody cannot be taken back.
 */
export const repliesToAllByDefault = (): boolean => readAppSettings().defaultReplyBehavior === 'replyAll';

/** Widest undo window we honour, in seconds (5 minutes). The UI offers 5s-5m.
 *  A long window costs nothing in risk: the mail is persisted in the outbox
 *  before the window starts, so it survives a crash or quit either way — the
 *  window only decides WHEN it is transmitted. */
const MAX_UNDO_SEND_SECONDS = 300;

/**
 * The undo-send window in milliseconds, from the stored `undoSendDelay`
 * (seconds). Pure, so the clamp is testable without localStorage.
 *
 * A non-numeric or out-of-range value falls back to the default rather than
 * to zero: the hold is what makes the send durable before transmission, and a
 * NaN timeout would fire immediately, which is the one behaviour the undo
 * window exists to prevent.
 */
export function undoSendDelayMs(seconds: unknown): number {
  const value = typeof seconds === 'number' && Number.isFinite(seconds) ? seconds : defaultSettings.undoSendDelay;
  return Math.min(Math.max(Math.round(value), 1), MAX_UNDO_SEND_SECONDS) * 1000;
}

/** The configured undo-send window, in milliseconds. */
export function readUndoSendDelayMs(): number {
  return undoSendDelayMs(readAppSettings().undoSendDelay);
}
