/**
 * The window's side of the web search key (AI → Email Agent → "Web search while
 * drafting"): it can save one, remove it, and learn THAT one is saved. The key itself
 * stays in main's protected AI key store (config/web-search-key.ts).
 */
import { failureCause } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';

import { WEB_SEARCH_KEY_ID, WEB_SEARCH_URL } from '../config/web-search-key';

import { AGENT_CONFIG_KEY, loadAgentSettings, saveAgentSettings } from './agent-settings';

const log = createLogger('WebSearchKey');

const SAVE_FAILED = 'The key could not be saved. Try again.';
const REMOVE_FAILED = 'The key could not be removed. Try again.';

type Outcome = { ok: true } | { ok: false; error: string };

/** Ask main's key store; every failure is an outcome with a sentence for the user. */
async function ask(request: () => Promise<{ success: boolean; error?: string }> | undefined, failed: string): Promise<Outcome> {
  try {
    const answer = await request();
    return answer?.success ? { ok: true } : { ok: false, error: answer?.error || failed };
  } catch (error) {
    log.warn('the key store did not answer:', failureCause(error));
    return { ok: false, error: failed };
  }
}

/** Whether main holds a key; null when it cannot be told. */
export async function isWebSearchKeySaved(): Promise<boolean | null> {
  try {
    const answer = await window.electronAPI.aiSecrets.list();
    return answer.success && answer.data ? answer.data.includes(WEB_SEARCH_KEY_ID) : null;
  } catch (error) {
    log.warn('could not ask for a saved key:', failureCause(error));
    return null;
  }
}

export const saveWebSearchKey = (key: string): Promise<Outcome> =>
  ask(() => window.electronAPI?.aiSecrets?.set?.(WEB_SEARCH_KEY_ID, key, WEB_SEARCH_URL), SAVE_FAILED);

export const removeWebSearchKey = (): Promise<Outcome> =>
  ask(() => window.electronAPI?.aiSecrets?.delete?.(WEB_SEARCH_KEY_ID), REMOVE_FAILED);

/**
 * Versions up to 1.5.4 kept the key in the window's settings, readable by anything that
 * can read the app's folder. Move it over, and take it out of the settings only once
 * main says it is stored: where main cannot store it (a Linux computer without a
 * keyring) it stays where it was, web search keeps working, and the settings page says so.
 */
export async function moveWebSearchKeyOnce(): Promise<void> {
  // Asked before loading: an install that never stored settings gets none written here.
  if (!localStorage.getItem(AGENT_CONFIG_KEY)?.includes('tavilyApiKey')) return;
  const key = loadAgentSettings().tavilyApiKey;
  if (!key) return;
  const moved = await saveWebSearchKey(key);
  if (!moved.ok) {
    log.warn('the web search key could not be moved to protected storage; it stays in the settings');
    return;
  }
  // Read again: the user may have changed a setting, or the key, meanwhile.
  const now = loadAgentSettings();
  if (now.tavilyApiKey === key) saveAgentSettings({ ...now, tavilyApiKey: '' });
}
