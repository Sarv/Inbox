/**
 * Whether a user filter keeps the background AI away from an email (the
 * filter's "Skip AI checks" option). The one check every background AI path
 * runs — the per-email pipeline (categorizing, priority, the AI's spam verdict,
 * automatic actions and drafted replies), the bulk categorizer, the background
 * split of a quoted conversation and the reading of a contact's signature —
 * read from the email's own account, so a filter on one account never affects
 * another.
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

export interface StoredMailSource extends FilterRuleSource {
  getRepositories(): { email: { getByIdsSync(ids: string[]): EmailRecord[] } };
}

/**
 * The same question for stored mail, asked by id: the rules are read once, now,
 * and the answer is synchronous, so it can be given inside a scan. An email whose
 * text is not here yet is `unknown` while any filter skips the AI: what a filter
 * says about a text can only be known once there is one.
 *
 * THROWS when the rules cannot be read: the caller sends nothing and asks again.
 */
export async function storedAiVerdicts(storage: StoredMailSource): Promise<(id: string) => FilterAiVerdict> {
  const rules = await storage.getEnabledFilterRules();
  if (!rules.some((rule) => rule.actions.some((action) => action.type === 'skipAI'))) return () => 'run';
  return (id) => {
    const [email] = storage.getRepositories().email.getByIdsSync([id]);
    if (!email || (!email.cleanBody?.trim() && !email.rawBody?.trim())) return 'unknown';
    return filterSkipsAI(email, rules) ? 'skip' : 'run';
  };
}
