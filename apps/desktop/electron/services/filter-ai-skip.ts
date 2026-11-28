/**
 * Whether a user filter keeps the background AI away from an email (the
 * filter's "Skip AI checks" option). The one check both AI paths run — the
 * per-email pipeline (categorizing, priority, the AI's spam verdict, automatic
 * actions and drafted replies) and the bulk categorizer — read from the
 * email's own account, so a filter on one account never affects another.
 *
 * Three answers, because an unreadable store and an empty one are opposite
 * facts: `unknown` (the rules could not be read) must neither send the email
 * to the AI nor mark it handled. The caller leaves it pending and the next
 * pass asks again.
 */
import { errorDiagnostic, filterSkipsAI, logger, type EmailRecord, type FilterRule } from '@sarvinbox/core';

export type FilterAiVerdict = 'skip' | 'run' | 'unknown';

interface FilterRuleSource { getEnabledFilterRules(): Promise<FilterRule[]> }

export async function filterAiVerdict(storage: FilterRuleSource, email: EmailRecord): Promise<FilterAiVerdict> {
  let rules: FilterRule[];
  try {
    rules = await storage.getEnabledFilterRules();
  } catch (error) {
    logger.warn('[Filters] could not read filter rules before AI processing; will retry', errorDiagnostic(error));
    return 'unknown';
  }
  return filterSkipsAI(email, rules) ? 'skip' : 'run';
}
