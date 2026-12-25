// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cleanup, render } from '../../helpers/render';

/**
 * What the window tells main about AI when it starts, asked of the real App with its
 * screens left out.
 *
 * What breaks if this goes red: with AI Assist off the Inbox Agent, Polish and summaries
 * have no AI after a restart; mail that arrives while the window connects is closed as
 * "AI off" and never sorted; or one account's mail is learned and answered under the
 * address of another.
 */

const h = vi.hoisted(() => ({ calls: [] as string[], configs: [] as Record<string, unknown>[], searchMail: (_query: string) => {} }));

// Every screen App composes is left out: only App's own effects are under test. The list
// comes from App's imports, so a new screen needs no line here.
const appSource = readFileSync(resolve(__dirname, '../../../src/App.tsx'), 'utf8');
for (const [, names, path] of appSource.matchAll(/^import \{([^}]+)\} from '\.\/(components\/[^']+)';$/gm)) {
  const parts = names.split(',').map((name) => name.trim()).filter((name) => !name.startsWith('type '));
  vi.doMock(`../../../src/${path}`, () => Object.fromEntries(parts.map((name) => [name, () => null])));
}
vi.doMock('../../../src/components/assistant/AssistantWorkspace', () => ({ AssistantWorkspace: ({ children }: { children: React.ReactNode }) => children }));
vi.doMock('../../../src/components/Contacts', () => ({
  Contacts: ({ onSearchMail }: { onSearchMail: typeof h.searchMail }) => { h.searchMail = onSearchMail; return null; },
}));
vi.doMock('../../../src/services/ai-service', () => ({
  syncAIProviderToMain: async () => { h.calls.push('provider'); },
  hydrateAiSecrets: async () => {},
  pruneOrphanedOAuthProvidersAtStartup: async () => 0,
  makeAICompletion: async () => '',
}));
vi.doMock('../../../src/services/sarv-ai-auto-register', () => ({ ensureSarvAiProvider: async () => { h.calls.push('register'); } }));
vi.doMock('../../../src/services/contact-enrichment-service', () => ({ installEnrichmentBatchListener: () => {} }));
vi.doMock('../../../src/services/first-split/job', () => ({ startFirstSplitJob: () => {}, removeFirstSplitJob: () => {} }));
vi.doMock('../../../src/services/onboarding-ai-choice', () => ({ suspendOnboardingAI: () => { h.calls.push('onboarding'); } }));
vi.doMock('../../../src/store/helpers', () => ({
  migrateCredentialsToVault: async () => {}, canonicalizeAccountIds: async () => null, isSignInRefused: () => false,
}));
vi.doMock('../../../src/store/slices/sync-slice', () => ({ refreshVisibleViewForFolder: () => {} }));
vi.doMock('../../../src/hooks/useKeyboardShortcuts', () => ({ useKeyboardShortcuts: () => {} }));
vi.doMock('../../../src/hooks/useNotificationBridge', () => ({ useNotificationBridge: () => {} }));
vi.doMock('../../../src/hooks/useAssistantShortcutGate', () => ({ useAssistantShortcutGate: () => ({ setAssistantFocused: () => {} }) }));
vi.doMock('../../../src/utils/remote-images', () => ({ setImageTrustAccount: () => {} }));
vi.doMock('../../../src/store/email-store', async () => {
  const { create } = await import('zustand');
  const nothing = async () => {};
  return {
    useEmailStore: create(() => ({
      connected: false, imapConfig: null, needsReauth: false, smtpConfigured: true, checkingConnection: false,
      accounts: [{ id: 'acct-a', email: 'asha@first.test' }, { id: 'acct-b', email: 'ben@second.test' }], activeAccountId: 'acct-b',
      connect: nothing, loadFolders: nothing, loadLabels: nothing, checkConnection: async () => false, closeCompose: () => {},
      handleDisconnection: () => {}, hydrateAccountsFromDb: nothing, reconcileOAuthAccounts: nothing, clearRestoreDraft: () => {},
      compose: { isOpen: false }, viewMode: 'list', selectedEmailId: null, selectedVirtualFolder: null, restoreDraft: null,
    })),
  };
});

/** A preload where every call answers "nothing", except the AI settings, which are kept. */
const bridge = () => {
  const agent = new Proxy({}, {
    get: (_target, name) => (name === 'setConfig'
      ? async (config: Record<string, unknown>) => { h.configs.push(config); return { success: true }; }
      : async () => ({ success: false })),
  });
  // A listener answers with its own "stop listening".
  const listening = new Proxy({}, { get: (_target, name) => (String(name).startsWith('on') ? () => () => {} : async () => ({ success: false })) });
  return new Proxy({}, { get: (_target, name) => (name === 'agent' ? agent : listening) });
};

const { default: App } = await import('../../../src/App');
const { useEmailStore } = await import('../../../src/store/email-store');
const { AGENT_CONFIG_KEY } = await import('../../../src/services/agent-settings');
const { persistActiveSection, restoreActiveSection } = await import('../../../src/utils/active-section-storage');

const start = async () => {
  render(<App />);
  await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
};
const aiAssist = (enabled: boolean) => localStorage.setItem(AGENT_CONFIG_KEY, JSON.stringify({ enabled }));

beforeEach(() => {
  h.calls.length = 0;
  h.configs.length = 0;
  localStorage.clear();
  localStorage.setItem('sarvinbox-onboarding-complete', 'true');
  (window as unknown as { electronAPI: unknown }).electronAPI = bridge();
  useEmailStore.setState({ checkingConnection: false } as never);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('App tells main about AI', () => {
  // Breaks: the provider reaches main only while AI Assist is on, so with it off the Inbox
  // Agent the user opens says that no AI is set up.
  it('hands over the provider while AI Assist is off, and registers no model', async () => {
    aiAssist(false);
    await start();
    expect(h.calls).toEqual(['provider']);
    expect(h.configs.filter((config) => 'enabled' in config).map((config) => config.enabled)).toEqual([false]);
  });

  // Breaks: "off" is sent while the window is still connecting. Main closes the mail that
  // arrives meanwhile, and it is never sorted.
  it('says "wait", never "off", while it is still connecting', async () => {
    aiAssist(true);
    useEmailStore.setState({ checkingConnection: true } as never);
    await start();
    expect(h.configs.filter((config) => 'assistReady' in config)).toEqual([{ assistReady: false }]);
    expect(h.configs.some((config) => 'enabled' in config)).toBe(false);
    expect(h.calls).toEqual([]);

    await act(async () => { useEmailStore.setState({ checkingConnection: false } as never); });
    expect(h.configs.filter((config) => 'enabled' in config).map((config) => config.enabled)).toEqual([true]);
    expect(h.calls).toEqual(['provider', 'register']);
  });

  // Breaks: the one address in the user's profile is sent for whichever account is open, so
  // mail to the second account is judged, and answered, as somebody else's.
  it('names the account on screen, not the address in the profile', async () => {
    localStorage.setItem('sarvinbox-settings', JSON.stringify({ profileEmail: 'asha@first.test', profileName: 'Asha' }));
    await start();
    expect(h.configs.filter((config) => 'userEmail' in config).map((config) => config.userEmail)).toEqual(['ben@second.test']);
  });
});

describe('App opens the results of "Search mail" on a contact', () => {
  // Breaks: without a split view the mail that was open lies over the results.
  it('closes the open mail, searches, and goes to the mail', async () => {
    persistActiveSection('contacts');
    const openAtSearch: unknown[] = [];
    const search = vi.fn(async () => { openAtSearch.push(useEmailStore.getState().selectedEmailId); });
    useEmailStore.setState({ selectedEmailId: 'open', highlightedEmailId: 'open', search } as never);
    await start();
    await act(async () => { h.searchMail('ann@example.test'); });
    expect(search).toHaveBeenCalledExactlyOnceWith('ann@example.test');
    expect(openAtSearch).toEqual([null]);
    expect(restoreActiveSection()).toBe('mail');
  });
});
