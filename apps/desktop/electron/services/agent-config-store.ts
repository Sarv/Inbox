/**
 * Agent config store (main process)
 *
 * Persists the UnifiedPipeline's user-facing config — most importantly the
 * `enabled` master switch (AI Assist) — so it SURVIVES A RESTART. Previously the
 * pipeline booted with `enabled:false` every launch and only learned the real
 * value when the renderer's AI/Agent settings tab happened to mount, so
 * auto-categorization silently didn't run until the user visited that tab.
 *
 * Source of truth stays the renderer (localStorage drives the settings UI); this
 * is a main-side mirror written on every `agent:setConfig` / `agent:setEnabled`
 * and read once at boot. Default is OFF.
 *
 * Storage moved from a standalone `agent-config.json` file INTO the core DB
 * (`core_blobs` row, key `agent-config`) so all main-process settings live in one
 * place. Plain JSON in the blob — these are feature toggles, not secrets, and the
 * core DB itself is encrypted at rest (ChaCha20-Poly1305). The legacy file is migrated on
 * first read (write-to-DB FIRST) and removed later by the startup cleanup.
 */

import { readFileSync, renameSync } from 'fs';
import { join } from 'path';

import { createLogger, errorDiagnostic, stringifyBounded } from '@sarvinbox/core';
import { app } from 'electron';

import { readBlob, writeBlob } from './core-db';
import { isAIAssistOn } from './pipeline-init-config';

const logger = createLogger('agent-config-store');

const LEGACY_FILE_NAME = 'agent-config.json';
const BLOB_KEY = 'agent-config';

export interface PersistedAgentConfig {
  enabled?: boolean;
  [key: string]: unknown;
}

let cache: PersistedAgentConfig | null = null;
/**
 * What the window sent while the store could not be read. Kept in memory so this
 * session follows it; written with the first save that can read the store again.
 */
let unsaved: PersistedAgentConfig = {};

/**
 * The web search key, which versions up to 1.5.4 kept here in readable form. It lives in
 * the protected AI key store now (services/web-search.ts) and is neither read from nor
 * written to this copy: the window, whose settings it came from, moves it over.
 */
const WEB_SEARCH_KEY = 'tavilyApiKey';

/**
 * Since when answers go out by themselves (seconds), written here and nowhere else: mail
 * that came before that moment never gets one, see {@link autoSendSince}.
 */
const AUTO_SEND_SINCE = 'autoSendSince';

/** Whether, with these settings, an answer may leave without the user looking at it. */
function sendsByItself(config: PersistedAgentConfig): boolean {
  return isAIAssistOn(config.enabled) && config.autoReply === true && config.draftReplies !== false;
}

/**
 * `next` with the moment automatic sending began: now, when `before` did not send or never
 * said since when (settings from a version that did not note it, a clock set back). A
 * config that sends nothing carries none, so switching any of it on again starts afresh.
 */
function withAutoSendSince(before: PersistedAgentConfig, next: PersistedAgentConfig): PersistedAgentConfig {
  const { [AUTO_SEND_SINCE]: _old, ...config } = next;
  if (!sendsByItself(config)) return AUTO_SEND_SINCE in next ? config : next;
  const now = Math.floor(Date.now() / 1000);
  const since = sendsByItself(before) ? before[AUTO_SEND_SINCE] : undefined;
  return { ...config, [AUTO_SEND_SINCE]: typeof since === 'number' && since <= now ? since : now };
}

/**
 * Facts about the window right now, not settings: `assistReady: false` means "the
 * window is still starting or reconnecting, my switch is not decided yet" (see
 * UnifiedPipelineConfig.assistReady). Never stored, or the next launch would
 * start out waiting for a window that has not said so. Nor is a secret.
 */
const NOT_SETTINGS: readonly string[] = ['assistReady', WEB_SEARCH_KEY, AUTO_SEND_SINCE];

/**
 * "Auto-mark as read" was on by default and learned from the user simply opening
 * mail, so a stored `autoRead: true` WITHOUT this stamp is that old default, never
 * a choice: it reads as off. The window does the same once to its own copy
 * (AGENT_CONFIG_VERSION in src/services/agent-settings.ts), so a `true` it sends
 * from then on is the user's own choice, and is stored with the stamp. Needed here
 * too, because main acts on this copy at launch, before the window has spoken.
 */
const AUTO_READ_CHOSEN = 'autoReadChosen';

function withoutOldAutoRead(config: PersistedAgentConfig): PersistedAgentConfig {
  return config.autoRead === true && config[AUTO_READ_CHOSEN] !== true ? { ...config, autoRead: false } : config;
}

/** A stored config as this version keeps it; the same object when there is nothing to put right. */
function upgraded(stored: PersistedAgentConfig): PersistedAgentConfig {
  let config = withoutOldAutoRead(stored);
  if (sendsByItself(config) && typeof config[AUTO_SEND_SINCE] !== 'number') config = withAutoSendSince(config, config);
  if (!(WEB_SEARCH_KEY in config)) return config;
  const { [WEB_SEARCH_KEY]: _key, ...rest } = config;
  return rest;
}

/** Whether the store holds exactly `cache`: false after a write that failed, so the next save writes again. */
let cacheIsStored = false;

function legacyPath(): string {
  return join(app.getPath('userData'), LEGACY_FILE_NAME);
}

/**
 * Parse a stored config, THROWING unless it is a JSON object. Valid JSON that is
 * not an object (`null`, an array, a string) is as unreadable as broken JSON:
 * `null` used to reach the boot path as the config itself and throw on
 * `.enabled`. Callers turn the throw into the empty (AI Assist OFF) config.
 */
function parseConfig(text: string): PersistedAgentConfig {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`agent config is not an object (${parsed === null ? 'null' : Array.isArray(parsed) ? 'array' : typeof parsed})`);
  }
  return parsed as PersistedAgentConfig;
}

/**
 * Read the persisted agent config (sync — small blob, read once at boot).
 *
 * A store that cannot be READ (locked, broken) is not an empty one: it answers
 * with no switch, which is AI Assist OFF, and is asked again next time instead of
 * being remembered as empty.
 */
export function loadAgentConfig(): PersistedAgentConfig {
  if (cache) return cache;

  let blob: Buffer | null;
  try {
    blob = readBlob(BLOB_KEY);
  } catch (error) {
    logger.error('[AgentConfigStore] could not read the agent config; AI Assist counts as off:', errorDiagnostic(error));
    return { ...unsaved };
  }
  if (blob) {
    try {
      // What the window sent while the store could not be read wins over what is stored.
      const stored = parseConfig(blob.toString('utf8'));
      const config = upgraded(stored);
      cache = { ...config, ...unsaved };
      cacheIsStored = config === stored && Object.keys(unsaved).length === 0;
      return cache;
    } catch (error) {
      logger.error('[AgentConfigStore] blob decode failed:', errorDiagnostic(error));
      cache = { ...unsaved };
      return cache;
    }
  }

  // No blob yet → migrate a legacy JSON file if present. Seed the blob FIRST (the
  // data is now safely in the core DB), then rename the file aside so the startup
  // cleanup can remove it once it confirms the blob exists.
  try {
    cache = { ...upgraded(parseConfig(readFileSync(legacyPath(), 'utf8'))), ...unsaved };
  } catch {
    // Missing / unreadable / malformed → default to empty (AI Assist OFF).
    cache = { ...unsaved };
    return cache;
  }
  try {
    writeBlob(BLOB_KEY, Buffer.from(JSON.stringify(cache), 'utf8'));
    cacheIsStored = true;
    try { renameSync(legacyPath(), `${legacyPath()}.premigrated`); } catch { /* keep original */ }
    logger.info('[AgentConfigStore] migrated agent-config.json into the core DB');
  } catch (error) {
    // The file stays where it is, and the next save writes the blob.
    logger.error('[AgentConfigStore] could not move the agent config into the core DB:', errorDiagnostic(error));
  }
  return cache;
}

/**
 * Whether anything may be sent to the AI provider without the user asking for it:
 * the ONE question every background AI path in main asks (sorting, automatic
 * drafts and actions, the first-email split). It is the AI Assist switch, read
 * from main's own copy, and an unreadable one is off. What the user starts
 * themselves (the Inbox Agent, Polish, a summary) never asks it.
 */
export function isBackgroundAIAllowed(): boolean {
  return isAIAssistOn(loadAgentConfig().enabled);
}

/**
 * Since when the user lets answers go out by themselves (seconds), or null while they do
 * not, or while that cannot be told: Auto-send answers only mail that came after it.
 */
export function autoSendSince(): number | null {
  const config = loadAgentConfig();
  const since = config[AUTO_SEND_SINCE];
  return sendsByItself(config) && typeof since === 'number' ? since : null;
}

/** The patch without what is not a setting. */
function settingsOf(partial: PersistedAgentConfig): PersistedAgentConfig {
  return Object.fromEntries(Object.entries(partial).filter(([key]) => !NOT_SETTINGS.includes(key)));
}

/** Whether every field of `patch` already has this value in `current` (settings are flat values and lists of text). */
function alreadyStored(current: PersistedAgentConfig, patch: PersistedAgentConfig): boolean {
  return Object.entries(patch).every(([key, value]) => {
    const now = current[key];
    if (Object.is(now, value)) return true;
    return Array.isArray(now) && Array.isArray(value)
      && now.length === value.length && now.every((item, index) => Object.is(item, value[index]));
  });
}

/**
 * Merge `partial` into the stored config and persist. Called on every
 * agent:setConfig / agent:setEnabled so the on-disk copy tracks the user's latest
 * settings. Writes nothing when nothing changed: the window sends its settings at
 * every launch and reconnect. Never throws — a persistence failure must not break
 * the live update.
 */
export function saveAgentConfig(partial: PersistedAgentConfig): void {
  const patch = settingsOf(partial);
  const current = loadAgentConfig();
  // `cache` is only empty here when the store could not be read. What it holds is
  // unknown, so it is not overwritten; this session still follows the window.
  if (!cache) {
    unsaved = withAutoSendSince(unsaved, { ...unsaved, ...patch });
    logger.warn('[AgentConfigStore] The agent config cannot be read right now, so it was not replaced');
    return;
  }
  if (cacheIsStored && alreadyStored(current, patch)) return;
  const merged = withAutoSendSince(current, { ...current, ...patch });
  if (merged.autoRead === true) merged[AUTO_READ_CHOSEN] = true;
  // The patch is whatever the renderer sent with agent:setConfig, unchecked, and the
  // renderer shows email HTML: a value large enough to end the app when stringified
  // (see MAX_MESSAGE_BYTES in @sarvinbox/core) is refused whole, the saved settings
  // kept as they were. No real setting comes near the limit.
  const json = stringifyBounded(merged);
  if (json === null) {
    logger.warn('[AgentConfigStore] Refused to persist an agent config too large to be settings');
    return;
  }
  cache = merged;
  unsaved = {};
  try {
    writeBlob(BLOB_KEY, Buffer.from(json, 'utf8'));
    cacheIsStored = true;
    logger.info('[AgentConfigStore] persisted agent config (enabled:', merged.enabled, ')');
  } catch (error) {
    cacheIsStored = false;
    logger.error('[AgentConfigStore] Failed to persist agent config:', errorDiagnostic(error));
  }
}
