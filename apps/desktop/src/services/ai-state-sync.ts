// What the window tells the main process about AI at launch, after a reconnect,
// and each time AI Assist is switched.
//
// Two facts, kept apart on purpose:
//   - which AI provider there is. The Inbox Agent, Polish and summaries run on it
//     whenever the user starts them, so main gets it even while AI Assist is off;
//   - whether AI Assist is on, the one switch for everything that runs by itself
//     (pushAgentSettingsToBackend). Main keeps its own copy and asks it.
// They used to be mixed: with AI Assist off the window reported "no provider", main
// forgot its saved copy, and after the next launch the Inbox Agent had no AI at all.

import { syncAIProviderToMain } from './ai-service';
import { isOnboardingPending } from './onboarding-progress';
import { ensureSarvAiProvider } from './sarv-ai-auto-register';

/**
 * Give main the current provider and, only while AI Assist is on, register the
 * recommended Sarv model for a signed-in Sarv account (that asks for consent and
 * calls the catalog, so it is background AI setup, not something the user started).
 * `isCurrent` is asked after the wait: a later call or an unmount takes over.
 */
export async function syncAIStateToMain(aiAssistOn: boolean, isCurrent: () => boolean): Promise<void> {
  await syncAIProviderToMain();
  if (aiAssistOn && isCurrent() && !isOnboardingPending()) await ensureSarvAiProvider();
}
