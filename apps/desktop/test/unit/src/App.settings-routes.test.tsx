// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cleanup, render, typeInto, type Mounted } from '../../helpers/render';

/**
 * The ways into and out of Settings, asked of the real App with its screens left out
 * (and, where the way out depends on it, with the real Accounts tab).
 *
 * What breaks if this goes red: a signature the user was writing is gone because a
 * notification or a banner took them away without a question; a message opens behind a
 * screen they chose to stay on; or a link to a Settings tab does nothing while Settings
 * is open.
 */

type Props = Record<string, any>;
const h = vi.hoisted(() => ({ props: {} as Record<string, Record<string, any>>, reauthClick: null as null | (() => void), ask: null as unknown as ReturnType<typeof vi.fn>, accountsTab: null as null | (() => ReactNode) }));
/** A screen that shows its name (and what App puts inside it) and remembers what App gave it. */
const screen = (name: string) => (props: Props) => { h.props[name] = props; return <div>{`[${name}]`}{props.children}{name === 'Settings' && h.accountsTab?.()}</div>; };

const appSource = readFileSync(resolve(__dirname, '../../../src/App.tsx'), 'utf8');
for (const [, names, path] of appSource.matchAll(/^import \{([^}]+)\} from '\.\/(components\/[^']+)';$/gm)) {
  const parts = names.split(',').map((name) => name.trim()).filter((name) => !name.startsWith('type '));
  vi.doMock(`../../../src/${path}`, () => Object.fromEntries(parts.map((name) => [name, name.startsWith('use') ? () => ({}) : screen(name)])));
}
h.ask = vi.fn();
vi.doMock('../../../src/store/confirm-service', () => ({ requestConfirm: h.ask }));
vi.doMock('../../../src/services/ai-service', () => ({
  syncAIProviderToMain: async () => {}, hydrateAiSecrets: async () => {}, pruneOrphanedOAuthProvidersAtStartup: async () => 0, makeAICompletion: async () => '',
}));
vi.doMock('../../../src/services/sarv-ai-auto-register', () => ({ ensureSarvAiProvider: async () => {} }));
vi.doMock('../../../src/services/contact-enrichment-service', () => ({ installEnrichmentBatchListener: () => {} }));
vi.doMock('../../../src/services/first-split/job', () => ({ startFirstSplitJob: () => {}, removeFirstSplitJob: () => {} }));
vi.doMock('../../../src/services/onboarding-ai-choice', () => ({ suspendOnboardingAI: () => {} }));
vi.doMock('../../../src/store/helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/store/helpers')>()), migrateCredentialsToVault: async () => {}, canonicalizeAccountIds: async () => null,
}));
vi.doMock('../../../src/store/slices/sync-slice', () => ({ refreshVisibleViewForFolder: () => {} }));
vi.doMock('../../../src/hooks/useKeyboardShortcuts', () => ({ useKeyboardShortcuts: () => {} }));
vi.doMock('../../../src/hooks/useNotificationBridge', () => ({ useNotificationBridge: () => {} }));
vi.doMock('../../../src/hooks/useAssistantShortcutGate', () => ({ useAssistantShortcutGate: () => ({ setAssistantFocused: () => {} }) }));
vi.doMock('../../../src/utils/remote-images', () => ({ setImageTrustAccount: () => {} }));
const store = vi.hoisted(() => ({ selectAccount: vi.fn(async (_id?: string) => true), selectEmail: vi.fn(), openThread: vi.fn() }));
vi.doMock('../../../src/store/email-store', async () => {
  const { create } = await import('zustand');
  const nothing = async () => {};
  return {
    useEmailStore: create(() => ({
      connected: true, imapConfig: null, needsReauth: false, smtpConfigured: true, checkingConnection: false,
      accounts: [{ id: 'acct-a', email: 'asha@first.test' }, { id: 'acct-b', email: 'ben@second.test' }], activeAccountId: 'acct-a',
      connect: nothing, connectSmtp: nothing, loadFolders: nothing, loadLabels: nothing, checkConnection: async () => true, closeCompose: () => {},
      handleDisconnection: () => {}, hydrateAccountsFromDb: nothing, reconcileOAuthAccounts: nothing, clearRestoreDraft: () => {},
      compose: { isOpen: false }, viewMode: 'list', selectedEmailId: null, selectedVirtualFolder: null, restoreDraft: null, ...store,
    })),
  };
});

const { default: App } = await import('../../../src/App');
const { openEmailFromNotification } = await import('../../../src/utils/open-email-from-notification');
const { openMailScreen } = await import('../../../src/utils/open-mail-screen');
const { useEmailStore } = await import('../../../src/store/email-store');
const { AccountsTab } = await import('../../../src/components/settings/AccountsTab');
const { defaultSettings } = await import('../../../src/components/settings/types');

/** A preload where every call answers "nothing", and the "Sign in again" notification can be clicked. */
const bridge = () => {
  const listening = new Proxy({}, { get: (_target, name) => (String(name).startsWith('on') ? () => () => {} : async () => ({ success: false })) });
  const notifications = new Proxy({}, {
    get: (_target, name) => {
      if (name === 'onReauthOpenSettings') return (click: () => void) => { h.reauthClick = click; return () => {}; };
      return String(name).startsWith('on') ? () => () => {} : async () => ({ success: false });
    },
  });
  return new Proxy({}, { get: (_target, name) => (name === 'notifications' ? notifications : listening) });
};

let view: Mounted;
const shows = (name: string) => view.container.textContent!.includes(`[${name}]`);
const settled = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const go = async (step: () => void) => { act(step); await settled(); };
const goTo = (section: string) => go(() => h.props.AppSidebar!.onSectionChange(section));
/** Text typed on a settings screen, not saved. */
const typeSomething = (name = 'Settings') => go(() => h.props[name]!.onDirtyChange(true));
const settingsLink = (tab?: string) => go(() => { document.dispatchEvent(new CustomEvent('sarvinbox:open-settings', { detail: { tab } })); });
const clickNotification = () => go(() => openEmailFromNotification('mail-9', 'acct-b', 'thread-9'));

beforeEach(async () => {
  h.props = {};
  h.reauthClick = null;
  h.ask.mockReset().mockResolvedValue(false);
  for (const action of Object.values(store)) action.mockClear();
  localStorage.clear();
  localStorage.setItem('sarvinbox-onboarding-complete', 'true');
  (window as unknown as { electronAPI: unknown }).electronAPI = bridge();
  for (const level of ['log', 'warn'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  view = render(<App />);
  await settled();
});
afterEach(() => {
  cleanup();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('a click on a new-mail notification while something typed is not saved', () => {
  // Breaks: the text is lost without a word, or the user chose to stay and the app
  // changes the account and opens the mail behind the screen all the same.
  it('asks first; "Cancel" keeps the screen and opens nothing', async () => {
    await goTo('settings');
    await typeSomething();
    await clickNotification();
    expect(h.ask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: 'Discard changes?' }));
    expect(shows('Settings')).toBe(true);
    expect(store.selectAccount).not.toHaveBeenCalled();
    expect(store.openThread).not.toHaveBeenCalled();
  });

  // Breaks: after "Discard" the user lands on the list without the mail they clicked, or is asked twice.
  it('opens the mail after "Discard"', async () => {
    h.ask.mockResolvedValue(true);
    await goTo('settings');
    await typeSomething();
    await clickNotification();
    expect(shows('Settings')).toBe(false);
    expect(store.selectAccount).toHaveBeenCalledExactlyOnceWith('acct-b');
    expect(store.openThread).toHaveBeenCalledExactlyOnceWith('mail-9', 'thread-9', 'acct-b');
    await goTo('settings');
    await goTo('mail');
    expect(h.ask).toHaveBeenCalledOnce();
  });

  // Breaks: everybody who clicks a notification is asked a question about nothing.
  it('goes straight there when nothing waits', async () => {
    await goTo('settings');
    await clickNotification();
    expect(h.ask).not.toHaveBeenCalled();
    expect(shows('Settings')).toBe(false);
    expect(store.openThread).toHaveBeenCalledOnce();
  });
});

describe('a reply that comes back while the user is somewhere else', () => {
  const undone = { to: 'uma@x.example', cc: '', htmlContent: '<p>hi</p>', attachments: [], replyToEmail: { id: 'mail-3', threadId: 'thread-3' }, mode: 'reply', isInline: true, accountId: 'acct-a' };
  const comesBack = (message: unknown) => go(() => { useEmailStore.setState({ restoreDraft: message } as never); });
  afterEach(() => useEmailStore.setState({ restoreDraft: null }));

  // Breaks: Undo from Settings or another folder shows nothing, and the text is lost.
  it('opens its conversation on the Mail screen', async () => {
    await goTo('settings');
    await comesBack(undone);
    expect(shows('Settings')).toBe(false);
    expect(store.openThread).toHaveBeenCalledExactlyOnceWith('mail-3', 'thread-3', 'acct-a');
  });

  // Breaks: a message undone in the popup throws the user out of the screen they are on.
  it('stays where it is for the popup', async () => {
    await goTo('settings');
    await comesBack({ ...undone, isInline: false });
    expect(shows('Settings')).toBe(true);
    expect(store.openThread).not.toHaveBeenCalled();
  });
});

describe('a form with typed text in another section', () => {
  // Breaks: a half-written event, blocked sender or contact's name is gone without a word: only Settings was asked about.
  it('is asked about on every way out, and only while it holds text', async () => {
    const { useUnsavedText } = await import('../../../src/hooks/useUnsavedText');
    const Form = ({ typed }: { typed: boolean }) => { useUnsavedText(typed); return null; };
    for (const section of ['Calendar', 'Contacts', 'Security']) {
      const form = render(<Form typed={false} />);
      await goTo(section.toLowerCase());
      expect(shows(section)).toBe(true);
      h.ask.mockClear().mockResolvedValue(false);
      form.rerender(<Form typed />);
      await goTo('mail');
      await clickNotification();
      expect([h.ask.mock.calls.length, shows(section)]).toEqual([2, true]);
      h.ask.mockResolvedValue(true);
      await goTo('mail');
      expect(shows(section)).toBe(false);
      form.unmount(); // as the section's own form does
      await goTo('contacts');
      expect(h.ask).toHaveBeenCalledTimes(3);
    }
  });

  // Breaks: "Save Changes" left waiting in Settings is asked about again in every section after "Discard".
  it('is not mixed up with what waited in Settings', async () => {
    await goTo('settings');
    await typeSomething();
    h.ask.mockResolvedValue(true);
    await goTo('calendar');
    await goTo('mail');
    expect(h.ask).toHaveBeenCalledOnce();
  });
});

describe('a click on a notification while a form on a tab holds typed text', () => {
  // THE regression: only text typed on the screen itself was asked about, so a
  // half-written filter was gone without a word. The real Settings, all of it.
  it('asks first; "Cancel" keeps the form, "Discard" opens the mail and is not asked for again', async () => {
    const { Settings } = await vi.importActual<typeof import('../../../src/components/settings/Settings')>('../../../src/components/settings/Settings');
    useEmailStore.setState({ folders: [], labels: [] } as never);
    h.accountsTab = () => <Settings initialTab="filters" onDirtyChange={h.props.Settings!.onDirtyChange as (dirty: boolean) => void} />;
    const name = () => document.querySelector<HTMLInputElement>('input[placeholder="Filter name"]');
    try {
      await goTo('settings');
      await go(() => { [...view.container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'New filter')!.click(); });
      await clickNotification(); // an empty form asks nothing
      expect([h.ask.mock.calls.length, shows('Settings')]).toEqual([0, false]);
      await goTo('settings');
      await go(() => { [...view.container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'New filter')!.click(); });
      typeInto(name(), 'Bills');
      store.openThread.mockClear();
      await clickNotification();
      expect(h.ask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: 'Discard changes?' }));
      expect(name()?.value).toBe('Bills');
      expect(store.openThread).not.toHaveBeenCalled();
      h.ask.mockResolvedValue(true);
      await clickNotification();
      expect(name()).toBeNull();
      expect(store.openThread).toHaveBeenCalledOnce();
      await goTo('settings');
      await goTo('mail');
      expect(h.ask).toHaveBeenCalledTimes(2);
    } finally { h.accountsTab = null; }
  });
});

describe('a click on a notification while Settings, Accounts shows another account', () => {
  // The Accounts tab opens the account whose details are shown, and puts the user's own
  // one back when it closes. Every switch of the account closes the open message.
  let switching = 0;
  const landed = async () => { do await settled(); while (switching > 0); };
  const onScreen = () => { const { activeAccountId, selectedEmailId } = useEmailStore.getState(); return [activeAccountId, selectedEmailId]; };
  beforeEach(async () => {
    store.selectAccount.mockImplementation(async (id?: string) => {
      switching += 1;
      await new Promise((done) => setTimeout(done, 5));
      useEmailStore.setState({ activeAccountId: id, selectedEmailId: null });
      switching -= 1;
      return true;
    });
    for (const open of [store.selectEmail, store.openThread]) open.mockImplementation((id: string) => { useEmailStore.setState({ selectedEmailId: id }); });
    useEmailStore.setState({
      accounts: ['a', 'b', 'c'].map((id) => ({ id: `acct-${id}`, email: `${id}@mail.test`, imapConfig: { host: 'imap.mail.test' } })),
      activeAccountId: 'acct-a', selectedEmailId: null, deletingAccountIds: [], accountActionError: null, connectionStatus: 'connected',
    } as never);
    h.accountsTab = () => <AccountsTab settings={defaultSettings} updateSetting={() => {}} />;
    await goTo('settings');
    await go(() => { [...view.container.querySelectorAll('button')].find((b) => b.textContent?.includes('b@mail.test'))!.click(); });
    await landed();
    expect(onScreen()).toEqual(['acct-b', null]);
  });
  afterEach(() => {
    h.accountsTab = null;
    store.selectAccount.mockReset().mockResolvedValue(true);
    store.selectEmail.mockReset();
    store.openThread.mockReset();
  });
  // Breaks: the user clicks a new mail and ends in another account's inbox, or the
  // mail opens and closes again at once.
  it.each([['the account shown', 'acct-b'], ['the user’s own account', 'acct-a'], ['a third account', 'acct-c']])('shows the mail, in %s', async (_which, accountId) => {
    await go(() => openEmailFromNotification('mail-9', accountId));
    await landed();
    expect(shows('Settings')).toBe(false);
    expect(onScreen()).toEqual([accountId, 'mail-9']);
  });

  // Breaks: a message taken up again (a banner's Restore) or the Outbox opens in the
  // account that was only looked at, or closes at once.
  it('puts the user’s own account back before anything else opens', async () => {
    await go(() => openMailScreen(() => { useEmailStore.setState({ selectedEmailId: 'restored' }); }));
    await landed();
    expect(onScreen()).toEqual(['acct-a', 'restored']);
    expect(store.selectAccount).toHaveBeenCalledTimes(2); // to look at b, and back
  });

  // Breaks: the account changes behind the page although the user chose to stay.
  it('changes nothing when the user stays to save what they typed', async () => {
    await typeSomething();
    await go(() => openEmailFromNotification('mail-9', 'acct-c'));
    await landed();
    expect(h.ask).toHaveBeenCalledOnce();
    expect(shows('Settings')).toBe(true);
    expect(onScreen()).toEqual(['acct-b', null]);
    await go(() => h.props.Settings!.onDirtyChange(false));
    await goTo('contacts');
    await landed();
    expect(onScreen()).toEqual(['acct-a', null]); // left in the ordinary way
  });
});

describe('leaving the AI screen for Settings with something not saved', () => {
  const ways: [string, () => void][] = [
    ['the "Sign in again" notification', () => h.reauthClick!()],
    ['a banner about the sign-in', () => h.props.OAuthSessionBanner!.onFix()],
    ['a banner about the password', () => h.props.ReauthBanner!.onFix()],
    ['a banner about the server', () => h.props.ConnectionSecurityBanner!.onFix()],
    ['a banner about another account', () => h.props.BackgroundSecurityBanner!.onFix()],
    ['a link to a tab', () => { document.dispatchEvent(new CustomEvent('sarvinbox:open-settings', { detail: { tab: 'accounts' } })); }],
  ];

  // Breaks: a number typed on the AI screen is lost because a banner's button was pressed.
  it.each(ways)('asks first: %s', async (_what, leave) => {
    await goTo('ai-settings');
    await typeSomething('AISettings');
    await go(leave);
    expect(h.ask).toHaveBeenCalledOnce();
    expect(shows('AISettings')).toBe(true);
    h.ask.mockResolvedValue(true);
    await go(leave);
    expect(shows('Settings')).toBe(true);
    expect(h.props.Settings!.initialTab).toBe('accounts');
  });
});

describe('a link to a Settings tab', () => {
  // Breaks: "Manage Inbox settings", "Create filter" or a banner's button does nothing
  // while Settings is open on another tab.
  it('is followed while Settings is open, each time, without a question', async () => {
    await settingsLink('filters');
    expect(h.props.Settings).toMatchObject({ initialTab: 'filters' });
    const first = h.props.Settings!.tabRequestId;
    await typeSomething(); // still on the screen, so nothing is lost
    await settingsLink('filters');
    expect(h.props.Settings!.tabRequestId).not.toBe(first);
    await settingsLink();
    expect(h.props.Settings!.initialTab).toBe('inbox');
    expect(h.ask).not.toHaveBeenCalled();
  });

  // Breaks: the gear opens the tab of the last link instead of General.
  it('is forgotten when the user goes to Settings by themselves', async () => {
    await settingsLink('filters');
    await goTo('mail');
    await goTo('settings');
    expect(h.props.Settings!.initialTab).toBeUndefined();
  });

  // Breaks: "Add account" shows the account list and no form.
  it('opens the add-account form where "Add account" was pressed', async () => {
    await go(() => { document.dispatchEvent(new CustomEvent('sarvinbox:add-account')); });
    expect(h.props.Settings).toMatchObject({ initialTab: 'accounts', openAddAccount: true });
    await go(() => h.props.Settings!.onAddAccountConsumed());
    expect(h.props.Settings!.openAddAccount).toBe(false);
  });
});

describe('from Settings to the calendar preferences', () => {
  // Breaks: the link shows the calendar and the user has to look for its settings, or
  // the preferences open again on every later visit.
  it('opens them once', async () => {
    await goTo('settings');
    await go(() => h.props.Settings!.onOpenCalendarPreferences());
    expect(shows('Calendar')).toBe(true);
    expect(h.props.Calendar!.openPreferences).toBe(true);
    await go(() => h.props.Calendar!.onPreferencesOpened());
    expect(h.props.Calendar!.openPreferences).toBe(false);
    await goTo('settings');
    await go(() => h.props.Settings!.onOpenCalendarPreferences());
    await goTo('mail'); // left before the calendar was loaded
    await goTo('calendar');
    expect(h.props.Calendar!.openPreferences).toBe(false);
  });
});
