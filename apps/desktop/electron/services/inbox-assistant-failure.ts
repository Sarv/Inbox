/**
 * What a failed Inbox Agent request may tell the app window (CASA 6.2.1). Its
 * own module so the IPC handlers and the service share one rule without the
 * handlers importing the whole service.
 */
import { AI_REQUEST_TIMEOUT_CODE, classifyAIError } from '@sarvinbox/core';

import { publicFailure } from '../utils/ipc-failure';

import { aiProviderFailureSentence, isAIProviderError } from './ai-provider-failure';

/** What a failed Inbox Agent request says when nothing more specific may be said. */
export const INBOX_AGENT_FAILURE_MESSAGE = 'Inbox Agent could not complete the request.';

/**
 * What a failed Inbox Agent request may tell the window — in its answer, its
 * last activity line, and the run record saved in the chat (CASA 6.2.1). A
 * caught error's text never: a provider's reply, a mailbox's, a database's.
 *
 *  1. a sentence our code wrote for the user (`UserFacingError`: validation,
 *     "This conversation changed…", "Search took too long…");
 *  2. for a provider call that failed (noted where it was made, or it carries an
 *     HTTP status or the AI client's own timeout), the AI classifier's fixed
 *     sentence — before the generic classifiers, whose wording is about mail
 *     accounts and the internet connection;
 *  3. a fixed sentence for another recognised failure (offline, timed out);
 *  4. {@link INBOX_AGENT_FAILURE_MESSAGE}.
 */
export function inboxAgentFailureMessage(error: unknown): string {
  const failure = publicFailure(error, INBOX_AGENT_FAILURE_MESSAGE);
  if (failure.source === 'user-facing') return failure.message;
  const provider = isAIProviderError(error) ? aiProviderFailureSentence(error) : null;
  if (provider) return provider;
  const ai = classifyAIError(error);
  if (typeof ai.status === 'number' || (error as { code?: unknown } | null)?.code === AI_REQUEST_TIMEOUT_CODE) return ai.reason;
  return failure.message;
}
