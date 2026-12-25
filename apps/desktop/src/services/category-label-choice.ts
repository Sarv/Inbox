/**
 * The mirror choice in Settings → General ("Mirror AI categories to my
 * mailbox"): stored the moment it is made, together with telling main.
 *
 * Main acts on it at once, so it cannot be a part of the Settings screen's
 * unsaved copy: leaving with "Discard" threw the stored choice away while main
 * went on with the new one, and the next launch turned mirroring back on.
 */
import { failureCause } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';
import { useSyncExternalStore } from 'react';

import { NEW_PROFILE_CATEGORY_LABELS, storedCategoryLabelChoice, type CategoryLabelChoice } from '../config/category-label-choice';
import { SETTINGS_KEY, SETTINGS_WRITTEN_EVENT } from '../config/inbox-types';

import { AI_ASSIST_CHANGED_EVENT, isAIAssistEnabled, pushCategoryLabelSetting } from './agent-settings';

const log = createLogger('category-label-choice');

/**
 * Store the choice, keeping every other setting in the blob, and tell main.
 * False, with nothing written or sent, when the stored settings cannot be read
 * or written: writing fresh ones over them would lose every other setting.
 */
export function saveCategoryLabelChoice(choice: CategoryLabelChoice): boolean {
  try {
    const stored = localStorage.getItem(SETTINGS_KEY);
    const blob: unknown = stored ? JSON.parse(stored) : {};
    if (!blob || typeof blob !== 'object' || Array.isArray(blob)) return false;
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...blob, categoryLabels: choice }));
  } catch (error) {
    log.warn(`Could not save the category mirroring choice: ${failureCause(error)}`);
    return false;
  }
  window.dispatchEvent(new Event(SETTINGS_WRITTEN_EVENT));
  pushCategoryLabelSetting();
  return true;
}

function subscribe(listener: () => void): () => void {
  const events = [SETTINGS_WRITTEN_EVENT, AI_ASSIST_CHANGED_EVENT, 'storage'];
  for (const event of events) window.addEventListener(event, listener);
  return () => { for (const event of events) window.removeEventListener(event, listener); };
}

const storedSettings = (): string => localStorage.getItem(SETTINGS_KEY) ?? 'null';

/** The stored choice, kept current, and whether AI Assist (which it depends on) is on. */
export function useCategoryLabelChoice(): CategoryLabelChoice & { aiAssist: boolean } {
  const raw = useSyncExternalStore(subscribe, storedSettings);
  const aiAssist = useSyncExternalStore(subscribe, isAIAssistEnabled);
  let settings: unknown = null;
  try { settings = JSON.parse(raw); } catch { /* unreadable settings: shown as off, which is what main does */ }
  return { ...(storedCategoryLabelChoice(settings) ?? NEW_PROFILE_CATEGORY_LABELS), aiAssist };
}
