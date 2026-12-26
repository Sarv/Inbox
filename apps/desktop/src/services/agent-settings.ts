// Agent (AI Assist) settings — storage contract + main-process push.
//
// Single source of truth shared by the Email Agent settings tab and the app
// boot sequence. The renderer persists these to localStorage; the main-process
// UnifiedPipeline only learns them via `agent:setConfig`. Pushing at BOOT (not
// only when the settings tab mounts) is what makes AI Assist actually run after
// a restart — otherwise the pipeline sits at its boot default (off) until the
// user happens to open the tab. The main process ALSO persists what it receives
// (agent-config.json), so this push is what seeds that file on an existing
// install whose enable-state lived only in renderer localStorage.

import { failureCause } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';

import { storedCategoryLabelChoice } from '../config/category-label-choice';

const log = createLogger('AgentSettings');
export const AGENT_CONFIG_KEY = 'sarvinbox-agent-config';
export const AI_ASSIST_CHANGED_EVENT = 'sarvinbox:ai-assist-changed';
/**
 * 4: newest first for everybody, once. Priority order was on by default before
 *    "Sort by" existed, so a `true` stored under an older version was never the
 *    user's choice, yet it reordered their mail: All Inboxes read 4:08 PM,
 *    12:10 PM, 3:26 PM with the newest mail out of sight.
 * 3: automatic mark-as-read off for everybody, once. It was on by default and
 *    learned from the user simply opening mail; from here on a stored `true` is
 *    the user's own choice.
 *
 * 2 used to turn a stored AI Assist "off" back on, once, taking it for an old
 * default. No public release ever wrote that default, but the Email Agent tab
 * wrote the user's own "off" without this stamp, so all the flip ever did was
 * undo that choice at the next launch. A stored "off" is now always kept.
 */
const AGENT_CONFIG_VERSION = 4;
const AGENT_CONFIG_VERSION_KEY = 'sarvinbox-agent-config-version';
/** The first version whose `autoRead` / `autoPrioritize` the user set themselves. */
const AUTO_READ_CHOSEN_SINCE = 3;
const ORDER_CHOSEN_SINCE = 4;

const storedVersion = (): number => Number(localStorage.getItem(AGENT_CONFIG_VERSION_KEY) || '1');

/**
 * Whether the stored list order is the user's choice, not an old default. Asked
 * wherever the stored order is read directly, so a list drawn before the
 * settings were migrated is not in an order nobody chose. Throws when storage does.
 */
export const isStoredOrderChosen = (): boolean => storedVersion() >= ORDER_CHOSEN_SINCE;

export interface AgentSettings {
  enabled: boolean;
  autoActThreshold: number;
  suggestThreshold: number;
  autoTriage: boolean;
  autoRead: boolean;
  draftReplies: boolean;
  autoReply: boolean;
  autoPrioritize: boolean;
  neverAutoDeleteFrom: string; // comma-separated in storage, array over IPC
  neverAutoReplyTo: string;
  maxAutoActionsPerHour: number;
  searchWebEnabled: boolean;
  /** Only a key an older version stored here and that could not be moved to main's protected store yet (web-search-key.ts). */
  tavilyApiKey: string;
  testMode: boolean;
}

export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  // Default ON — keep in sync with UnifiedPipeline DEFAULT_CONFIG. Only the
  // passive surface (categorize / prioritize / draft) turns on; the autonomous-
  // action toggles below stay off, so nothing is sent or deleted without
  // explicit opt-in.
  enabled: true,
  autoActThreshold: 0.85,
  suggestThreshold: 0.5,
  autoTriage: false,
  autoRead: false,
  draftReplies: true,
  autoReply: false,
  // Newest first until the user asks for priority order (Settings → Inbox →
  // Sort by). A saved record keeps the order it holds.
  autoPrioritize: false,
  neverAutoDeleteFrom: '',
  neverAutoReplyTo: '',
  maxAutoActionsPerHour: 50,
  searchWebEnabled: false,
  tavilyApiKey: '',
  testMode: false,
};

/**
 * What an UNREADABLE stored config loads as: the defaults with AI Assist OFF.
 * AI Assist is the one switch for automatic sorting, so an "off" that can no
 * longer be read must not come back as the default "on" and quietly resume
 * sending new mail to the AI provider. Turning it on again rewrites the store.
 */
const UNREADABLE_AGENT_SETTINGS: AgentSettings = { ...DEFAULT_AGENT_SETTINGS, enabled: false };

function unreadable(reason: string): AgentSettings {
  log.warn(`Stored AI Assist settings are unreadable (${reason}) — AI Assist stays OFF until it is turned on again`);
  return UNREADABLE_AGENT_SETTINGS;
}

/**
 * Load agent settings from localStorage, turning automatic mark-as-read and
 * priority order off once each (AGENT_CONFIG_VERSION).
 *
 * Nothing stored (a fresh install) is NOT the same as something stored that
 * cannot be read. Nothing stored loads the defaults, AI Assist on: connecting an
 * AI provider is the user's opt-in to sorting. A value that is present but
 * unreadable (corrupt JSON, not an object, a non-boolean `enabled`, storage that
 * throws) loads with AI Assist OFF, and nothing is written back over it.
 */
export function loadAgentSettings(): AgentSettings {
  let raw: string | null;
  try {
    raw = localStorage.getItem(AGENT_CONFIG_KEY);
  } catch {
    return unreadable('storage unavailable');
  }
  if (raw === null) return DEFAULT_AGENT_SETTINGS;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return unreadable('not JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return unreadable('not an object');
  const stored = parsed as Record<string, unknown>;
  if (stored.enabled !== undefined && typeof stored.enabled !== 'boolean') return unreadable('enabled is not true/false');

  const merged: AgentSettings = { ...DEFAULT_AGENT_SETTINGS };
  for (const key of Object.keys(DEFAULT_AGENT_SETTINGS) as (keyof AgentSettings)[]) {
    if (stored[key] !== undefined && typeof stored[key] === typeof DEFAULT_AGENT_SETTINGS[key]) {
      (merged as unknown as Record<string, unknown>)[key] = stored[key];
    }
  }
  // Old defaults off, once each (see AGENT_CONFIG_VERSION). The switch for AI
  // Assist itself is never changed here: what is stored is the user's choice.
  try {
    const version = storedVersion();
    if (version < AGENT_CONFIG_VERSION) {
      if (version < AUTO_READ_CHOSEN_SINCE) merged.autoRead = false;
      if (version < ORDER_CHOSEN_SINCE) merged.autoPrioritize = false;
      // The settings first: a stamp without them would keep an old `true`.
      localStorage.setItem(AGENT_CONFIG_KEY, JSON.stringify(merged));
      localStorage.setItem(AGENT_CONFIG_VERSION_KEY, String(AGENT_CONFIG_VERSION));
    }
  } catch { /* storage full / unavailable — the migration retries next load */ }
  return merged;
}

/**
 * Whether AI Assist is on — the ONE switch for automatic sorting (Settings → AI
 * → Email Agent). Every renderer path that decides whether mail may be sent to
 * the AI provider for sorting asks this, never a separate per-feature toggle.
 */
export function isAIAssistEnabled(): boolean {
  return loadAgentSettings().enabled;
}

/** Persist agent settings to localStorage. */
export function saveAgentSettings(s: AgentSettings, options: { strict?: boolean } = {}): void {
  try {
    // This is an explicit user choice, not the historical default. Stamp the
    // version first so a saved "off" cannot be migrated back to "on" later.
    localStorage.setItem(AGENT_CONFIG_VERSION_KEY, String(AGENT_CONFIG_VERSION));
    localStorage.setItem(AGENT_CONFIG_KEY, JSON.stringify(s));
  } catch (error) {
    if (options.strict) throw error;
    // Best-effort callers retain their existing non-fatal storage behavior.
  }
  (globalThis as { window?: Window }).window?.dispatchEvent?.(new Event(AI_ASSIST_CHANGED_EVENT));
}

/**
 * Push settings to the main-process pipeline (comma lists become arrays). Main
 * mirrors them to disk so they survive the next restart. Defaults to the stored
 * settings, so `pushAgentSettingsToBackend()` at boot restores the user's state.
 */
/**
 * Push the category-label mirroring setting (from the app settings blob) to the
 * pipeline. Called at boot, whenever the choice changes, and (from the first
 * call on) whenever AI Assist does: with AI Assist off nothing is mirrored.
 * Only a stored "on" turns it on; an existing profile has one, written once by
 * bootstrap/app-settings-sync. Silently no-ops if the bridge isn't ready.
 */
export function pushCategoryLabelSetting(): void {
  // The same function, so the listener is added once however often this runs.
  (globalThis as { window?: Window }).window?.addEventListener?.(AI_ASSIST_CHANGED_EVENT, pushCategoryLabelSetting);
  try {
    const choice = storedCategoryLabelChoice(JSON.parse(localStorage.getItem('sarvinbox-settings') ?? 'null'));
    void window.electronAPI?.agent?.setCategoryLabels?.({
      enabled: choice?.enabled === true && isAIAssistEnabled(),
      folderMode: choice?.folderMode ?? 'copy',
    })?.catch?.(() => {});
  } catch { /* unreadable settings: main keeps mirroring off, its own default */ }
}

function backendConfig(s: AgentSettings) {
  const toList = (v: string) => v.split(',').map((x) => x.trim()).filter(Boolean);
  // `assistReady`: these settings are the user's answer, so main may act on them.
  // It ends the wait `pushAgentSettingsNotReady` started.
  return { ...s, neverAutoDeleteFrom: toList(s.neverAutoDeleteFrom), neverAutoReplyTo: toList(s.neverAutoReplyTo), assistReady: true };
}

/**
 * The window is starting or reconnecting: tell main to WAIT, which is not "off".
 * Main sends nothing to the AI and leaves new mail waiting; an "off" here made it
 * close the mail that arrived meanwhile as "AI off", never to be sorted. The
 * switch itself is not mentioned, so main keeps its own copy of the user's choice.
 */
export function pushAgentSettingsNotReady(): void {
  const api = window.electronAPI?.agent?.setConfig;
  if (typeof api !== 'function') return;
  api({ assistReady: false }).catch((error: unknown) => log.warn('could not tell the app to wait for the AI settings', failureCause(error)));
}

/** Confirm the native pipeline has accepted an explicit onboarding choice. */
export async function pushAgentSettingsToBackendStrict(s: AgentSettings): Promise<void> {
  const api = (globalThis as { window?: Window }).window?.electronAPI?.agent?.setConfig;
  if (typeof api !== 'function') throw new Error('AI settings could not be saved because the native app connection is unavailable.');
  const response = await api(backendConfig(s));
  if (!response?.success) throw new Error(response?.error || 'The native app could not save AI settings.');
}

export function pushAgentSettingsToBackend(s: AgentSettings = loadAgentSettings()): void {
  const api = window.electronAPI?.agent?.setConfig;
  // Loud, unmissable log so it's obvious in DevTools whether the boot push
  // actually fired and whether the IPC bridge is present.
  log.info('Pushing to backend — enabled:', s.enabled, 'setConfig present:', typeof api === 'function');
  if (typeof api !== 'function') {
    log.warn('window.electronAPI.agent.setConfig is NOT available — preload may be stale/broken');
    return;
  }
  api(backendConfig(s))
    .then(() => log.info('Backend accepted config (enabled:', s.enabled, ')'))
    .catch((e) => log.warn('setConfig failed:', failureCause(e)));
}

/** Turn the AI Assist switch from another page than its own: stored, announced and sent to main as there. */
export function setAIAssistEnabled(enabled: boolean): void {
  const settings = { ...loadAgentSettings(), enabled };
  saveAgentSettings(settings);
  pushAgentSettingsToBackend(settings);
}
