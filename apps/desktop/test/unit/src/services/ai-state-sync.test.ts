import { beforeEach, describe, expect, it, vi } from 'vitest';

// What the window tells main about AI at launch and when AI Assist is switched. What
// breaks if this goes red: with AI Assist off the Inbox Agent, Polish and summaries have
// no AI after a restart ("no provider" was reported instead of "off"), or a Sarv model is
// registered behind the back of a user who switched AI Assist off.

const h = vi.hoisted(() => ({ calls: [] as string[], onboarding: false }));
vi.mock('../../../../src/services/ai-service', () => ({ syncAIProviderToMain: async () => { h.calls.push('provider'); } }));
vi.mock('../../../../src/services/sarv-ai-auto-register', () => ({ ensureSarvAiProvider: async () => { h.calls.push('register'); } }));
vi.mock('../../../../src/services/onboarding-progress', () => ({ isOnboardingPending: () => h.onboarding }));

import { syncAIStateToMain } from '../../../../src/services/ai-state-sync';

beforeEach(() => { h.calls.length = 0; h.onboarding = false; });

describe('syncAIStateToMain', () => {
  // Regression: AI Assist off reported "no provider" and main deleted its saved copy.
  it('hands main the provider while AI Assist is off, and registers nothing', async () => {
    await syncAIStateToMain(false, () => true);
    expect(h.calls).toEqual(['provider']);
  });

  it('also registers the recommended Sarv model while it is on', async () => {
    await syncAIStateToMain(true, () => true);
    expect(h.calls).toEqual(['provider', 'register']);
  });

  // Breaks: a run that was overtaken (the switch turned off meanwhile, onboarding opened)
  // still asks the user for consent and registers a provider.
  it('registers nothing once it is no longer current, or while onboarding is open', async () => {
    await syncAIStateToMain(true, () => false);
    h.onboarding = true;
    await syncAIStateToMain(true, () => true);
    expect(h.calls).toEqual(['provider', 'provider']);
  });
});
