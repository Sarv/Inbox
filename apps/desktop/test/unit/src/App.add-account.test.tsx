// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cleanup, render } from '../../helpers/render';

/**
 * What the real App itself decides about accounts, its screens left out (as in
 * App.ai-state.test.tsx): which page the user ends on after adding one, and what
 * it does with main's news about the connection.
 *
 * What breaks if this goes red: "Add account" in Mail leaves the user on
 * Settings → Accounts after the account was added, or a drop, a recovery or a
 * refusal main reports never reaches the status bar.
 */

type SettingsProps = { initialTab?: string; openAddAccount?: boolean; addAgainId?: string; onAddAccountConsumed: () => void; onAccountAdded: () => void; onAddAccountCancelled: () => void; onDirtyChange: (dirty: boolean) => void };
const h = vi.hoisted(() => ({
  settings: null as unknown,
  confirm: vi.fn(async () => false),
  prune: vi.fn(async (_accounts: { id: string }[]) => 0),
  connect: vi.fn(async (..._args: unknown[]) => {}),
  loadLabels: vi.fn(async () => {}),
  /** What main's list of accounts does to the window's own at the start. */
  hydrate: vi.fn(async () => {}),
  check: { start: vi.fn(() => () => {}), refresh: vi.fn(), confirmDrop: vi.fn(), dropped: vi.fn(), recovered: vi.fn(), refused: vi.fn() },
  /** What App listens to in main, by name: `imap.onReconnecting`. */
  heard: {} as Record<string, (...args: unknown[]) => void>,
  stopped: [] as string[],
  noteStoredBody: vi.fn(),
}));

const appSource = readFileSync(resolve(__dirname, '../../../src/App.tsx'), 'utf8');
for (const [, names, path] of appSource.matchAll(/^import \{([^}]+)\} from '\.\/(components\/[^']+)';$/gm)) {
  const parts = names.split(',').map((name) => name.trim()).filter((name) => !name.startsWith('type '));
  vi.doMock(`../../../src/${path}`, () => Object.fromEntries(parts.map((name) => [name, name === 'Settings'
    ? (props: unknown) => { h.settings = props; return <div data-page="settings" />; }
    : name === 'AppSidebar'
      ? ({ activeSection, onSectionChange }: { activeSection: string; onSectionChange: (next: string) => void }) => (
        <nav data-section={activeSection}><button onClick={() => onSectionChange('contacts')}>Contacts</button><button onClick={() => onSectionChange('settings')}>Settings</button></nav>
      )
      : name === 'NoAccountEmptyState' ? ({ purpose = '' }: { purpose?: string }) => <p>{`No account. ${purpose}`}</p>
      // The page itself is this one's children.
      : name === 'AssistantWorkspace' ? ({ children }: { children: unknown }) => children : () => null])));
}
vi.doMock('../../../src/services/connection-check', () => ({ createConnectionCheck: () => h.check }));
vi.doMock('../../../src/store/confirm-service', () => ({ requestConfirm: h.confirm }));
vi.doMock('../../../src/services/ai-service', () => ({
  syncAIProviderToMain: async () => {}, hydrateAiSecrets: async () => {}, pruneOrphanedOAuthProvidersAtStartup: h.prune, makeAICompletion: async () => '',
}));
vi.doMock('../../../src/services/sarv-ai-auto-register', () => ({ ensureSarvAiProvider: async () => {} }));
vi.doMock('../../../src/services/contact-enrichment-service', () => ({ installEnrichmentBatchListener: () => {} }));
vi.doMock('../../../src/services/first-split/job', () => ({ startFirstSplitJob: () => {}, removeFirstSplitJob: () => {} }));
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
      accounts: [{ id: 'acct-a', email: 'asha@first.test' }], activeAccountId: 'acct-a',
      connect: h.connect, loadFolders: nothing, loadLabels: h.loadLabels, checkConnection: async () => false, closeCompose: () => {}, accountsToAdd: [],
      noteStoredBody: h.noteStoredBody, handleDisconnection: () => {}, hydrateAccountsFromDb: h.hydrate, reconcileOAuthAccounts: nothing, clearRestoreDraft: () => {},
      compose: { isOpen: false }, viewMode: 'list', selectedEmailId: null, selectedVirtualFolder: null, restoreDraft: null,
    })),
  };
});

/** A preload where every call answers "nothing". A listener answers with its own "stop listening". */
const bridge = () => {
  const part = (group: string) => new Proxy({}, {
    get: (_target, name) => (String(name).startsWith('on')
      ? (listener: (...args: unknown[]) => void) => { h.heard[`${group}.${String(name)}`] = listener; return () => { h.stopped.push(`${group}.${String(name)}`); }; }
      : async () => ({ success: false })),
  });
  return new Proxy({}, { get: (_target, name) => part(String(name)) });
};

const { default: App } = await import('../../../src/App');
const { useEmailStore } = await import('../../../src/store/email-store');
const atFirst = { ...useEmailStore.getState() };

const section = () => document.querySelector('nav')!.getAttribute('data-section');
const settings = () => h.settings as SettingsProps;
const press = (label: string) => act(async () => { [...document.querySelectorAll('button')].find((item) => item.textContent === label)!.click(); });
const addAccount = (detail?: { accountId?: string }) => act(async () => { document.dispatchEvent(new CustomEvent('sarvinbox:add-account', { detail })); });
const start = async () => {
  render(<App />);
  await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
};

beforeEach(() => {
  h.settings = null;
  vi.clearAllMocks();
  useEmailStore.setState(atFirst, true);
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem('sarvinbox-onboarding-complete', 'true');
  (window as unknown as { electronAPI: unknown }).electronAPI = bridge();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('adding an account from another page', () => {
  // Breaks: the user adds an account from the switcher in Mail and is left on
  // Settings → Accounts, away from their mail.
  it.each([['mail', null], ['contacts', 'Contacts']] as const)('goes back to %s once the account was added', async (page, reach) => {
    await start();
    if (reach) await press(reach);
    await addAccount();
    expect(section()).toBe('settings');
    expect(settings()).toMatchObject({ initialTab: 'accounts', openAddAccount: true });
    await act(async () => { settings().onAccountAdded(); });
    expect(section()).toBe(page);
  });

  // Breaks: an account added inside Settings sends the user to the page an
  // earlier add was started on.
  it('stays in Settings for an add started there, also after an earlier one from Mail', async () => {
    await start();
    await addAccount();
    await act(async () => { settings().onAccountAdded(); });
    await press('Settings');
    await addAccount();
    await act(async () => { settings().onAccountAdded(); });
    expect(section()).toBe('settings');
  });

  // THE fault (LT-108). Breaks: "Add account" in Mail, and Escape: the user is left on Settings, Accounts.
  it('goes back as well when the form was closed without one', async () => {
    await start();
    await addAccount();
    await act(async () => { settings().onAddAccountCancelled(); });
    expect(section()).toBe('mail');
  });

  // Breaks (LT-007): "Add this account again" opens the form of no account in
  // particular, or a new account gets the form of the lost one.
  it('names the lost account the form is for, and the next time none', async () => {
    await start();
    await addAccount({ accountId: 'lost' });
    expect(settings()).toMatchObject({ openAddAccount: true, addAgainId: 'lost' });
    await act(async () => { settings().onAccountAdded(); });
    await addAccount();
    expect(settings().addAgainId).toBeUndefined();
  });

  // Breaks: going back throws away a settings change without asking.
  it('asks first when a settings change is not saved', async () => {
    await start();
    await addAccount();
    await act(async () => { settings().onDirtyChange(true); settings().onAccountAdded(); });
    expect(h.confirm).toHaveBeenCalledOnce();
    expect(section()).toBe('settings');
  });
});

describe('what main reports about the connection', () => {
  // Breaks: the status bar says "Live" through an outage, or "Reconnecting…"
  // after it, or keeps retrying a password the server refused.
  it('goes to the connection check, which decides what is shown', async () => {
    await start();
    h.heard['imap.onDisconnected']();
    h.heard['imap.onReconnecting']();
    expect(h.check.dropped.mock.calls).toEqual([[false], [true]]);
    h.heard['imap.onReconnected']();
    expect(h.check.recovered).toHaveBeenCalledOnce();
    h.heard['imap.onAuthError']();
    h.heard['imap.onSecurityError']('The certificate is not trusted.', 'CERTIFICATE_UNTRUSTED');
    h.heard['imap.onSecurityError']('The server does not encrypt.', undefined);
    expect(h.check.refused.mock.calls).toEqual([
      [{ needsReauth: true }],
      [{ connectionSecurityIssue: 'The certificate is not trusted.', connectionSecurityCode: 'CERTIFICATE_UNTRUSTED' }],
      [{ connectionSecurityIssue: 'The server does not encrypt.', connectionSecurityCode: 'STARTTLS_UNAVAILABLE' }],
    ]);
  });
});

describe('texts main has stored', () => {
  // Breaks (LT-038): new mail keeps an empty second line until the list is read again,
  // since nothing hears of a text the background download stored a moment later.
  it('are heard for as long as the window is open', async () => {
    h.stopped.length = 0;
    await start();
    h.heard['emails.onBodyFetched']({ id: 'm1', rawBody: 'x' });
    expect(h.noteStoredBody.mock.calls).toEqual([[{ id: 'm1', rawBody: 'x' }]]);
    expect(h.stopped).not.toContain('emails.onBodyFetched');
    cleanup();
    expect(h.stopped).toContain('emails.onBodyFetched');
  });
});

describe('without an account', () => {
  // THE fault (LT-106). Breaks: Contacts says "Contacts could not be loaded", as if something were broken.
  it('Contacts says what one is needed for', async () => {
    useEmailStore.setState({ accounts: [], activeAccountId: null } as never);
    await start();
    await press('Contacts');
    expect(document.body.textContent).toContain('No account. Contacts come from your mail. Add a mailbox to see them.');
  });

  // THE fault (LT-116). Breaks: every start without an account logs a refused question.
  it('asks for no labels until there is one', async () => {
    useEmailStore.setState({ accounts: [], activeAccountId: null } as never);
    await start();
    expect(h.loadLabels).not.toHaveBeenCalled();
    await act(async () => { useEmailStore.setState({ accounts: [{ id: 'acct-a', email: 'asha@first.test' }] } as never); });
    expect(h.loadLabels).toHaveBeenCalledOnce();
  });
});

describe('the first connection of a start', () => {
  const CONFIG = { host: 'imap.first.test', username: 'asha@first.test' };

  // THE fault (LT-044). Breaks: a window whose saved data was lost gets its accounts
  // back from main and connects none of them: it stands on "Disconnected".
  it('uses the settings that came back with the accounts', async () => {
    h.hydrate.mockImplementationOnce(async () => { useEmailStore.setState({ accounts: [{ id: 'acct-a', email: 'asha@first.test', imapConfig: CONFIG }], activeAccountId: 'acct-a' } as never); });
    useEmailStore.setState({ accounts: [], activeAccountId: null } as never);
    await start();
    expect(h.connect).toHaveBeenCalledExactlyOnceWith(CONFIG, { accountId: 'acct-a', automatic: true });
  });

  it('is not tried without any', async () => {
    useEmailStore.setState({ accounts: [], activeAccountId: null } as never);
    await start();
    expect(h.connect).not.toHaveBeenCalled();
  });

  // Breaks (LT-007): an account waits to be added again, and the AI that runs on its
  // sign-in is switched off meanwhile for want of a mailbox.
  it('leaves the AI of an account to be added again alone', async () => {
    useEmailStore.setState({ accountsToAdd: [{ id: 'lost', email: 'lost@first.test' }] } as never);
    await start();
    expect(h.prune.mock.calls[0]![0].map((account) => account.id)).toEqual(['acct-a', 'lost']);
  });
});

// THE fault (LT-046 c). Breaks: the window or the app is closed over a half-written
// signature or filter, and it is gone without a question.
describe('what main hears when it closes the window', () => {
  it('is whether a form in Settings holds text that is not saved', async () => {
    await start();
    const ask = h.heard['composeJournal.onAskUnsavedText'] as unknown as () => boolean;
    expect(ask()).toBe(false);
    await press('Settings');
    await act(async () => { settings().onDirtyChange(true); });
    expect(ask()).toBe(true);
    await act(async () => { settings().onDirtyChange(false); });
    expect(ask()).toBe(false);
  });
});
