import { failureCause } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';

import type { CategoryDefinition } from '../../aibox/types';
import { clearCategoryBadgeCache } from '../../email-list/CategoryBadges';

const log = createLogger('Categories');

type Answer = { success: boolean; data?: unknown; error?: string };

/** What main answered to a change of the categories, or the sentence that says why it was not made. */
export async function ipcRefusal(request: () => Promise<Answer>, failed: string): Promise<{ data?: unknown; error?: undefined } | { error: string }> {
  try {
    const answer = await request();
    if (!answer?.success) return { error: answer?.error || failed };
    // The pills in the mail list read the names and looks again.
    clearCategoryBadgeCache();
    return { data: answer.data };
  } catch (error) {
    log.warn('a category change did not reach main:', failureCause(error));
    return { error: failed };
  }
}

const PROMPT_NOT_SAVED = 'Could not save the category.';

/** Store one category's instructions, on top of what is stored now. The sentence to show when it failed. */
export async function saveCategoryPrompt(slug: string, prompt: string): Promise<string | undefined> {
  const { error } = await ipcRefusal(async () => {
    const stored = await window.electronAPI.ai.getCategoryDefinitions();
    if (!stored.success) return stored;
    const def = (stored.data as CategoryDefinition[] | undefined)?.find((one) => one.slug === slug);
    return def ? window.electronAPI.ai.upsertCategoryDefinition({ ...def, prompt }) : { success: false, error: 'This category no longer exists.' };
  }, PROMPT_NOT_SAVED);
  return error;
}
