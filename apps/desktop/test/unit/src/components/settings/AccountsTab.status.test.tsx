// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoreApi, UseBoundStore } from 'zustand';

import { AccountsTab } from '../../../../../src/components/settings/AccountsTab';
import { defaultSettings } from '../../../../../src/components/settings/types';
import { cleanup, fire, render, settle, toggle, typeInto, type Mounted } from '../../../../helpers/render';

/**
 * Settings → Accounts, one account's page: whether it can receive and send,
 * what it looks like and where it shows up.
 *
 * What breaks if this file goes red: "Connected" in green for an account that
 * cannot send, an account that is removed without a question, a disconnected
 * account with no way to connect again, or a raw server answer on the screen.
 */
const h = vi.hoisted(() => ({
  store: null as unknown as UseBoundStore<StoreApi<Record<string, any>>>,
  reauth: [] as { provider: string; email: string; reason: string }[],
}));
vi.mock('../../../../../src/store/email-store', async () => {
  const { create } = await import('zustand');
  h.store = create<Record<string, any>>()(() => ({}));
  return { useEmailStore: h.store };
});
vi.mock('../../../../../src/hooks/useOAuthSignIn', () => ({ useOAuthSignIn: () => ({ pending: null, start: vi.fn(), cancel: vi.fn() }) }));
vi.mock('../../../../../src/hooks/useReauthSessions', () => ({ useReauthSessions: () => h.reauth }));

const SMTP = { host: 'smtp.example.org', port: 465, username: 'home@example.org' };
const account = (id: string, over: Record<string, unknown> = {}) => ({
  id, email: `${id}@example.org`, smtpConfig: { ...SMTP, username: `${id}@example.org` }, smtpConfigured: true,
  imapConfig: { host: 'imap.example.org', port: 993, username: `${id}@example.org`, security: 'ssl', secure: true, authMethod: 'password' }, ...over,
});
const HOME = account('home');
const WORK = account('work');
const BROWSER = account('browser', { imapConfig: { host: 'imap.gmail.com', port: 993, username: 'browser@example.org', authMethod: 'oauth2', oauthProvider: 'gmail' } });

const armed = vi.fn(async () => ({ success: true }));
const getSavedConfig = vi.fn();
const listAccounts = vi.fn();
let view: Mounted;
const state = () => h.store.getState();
const updateSetting = vi.fn();

const mount = async (over: Record<string, unknown> = {}, settings = {}) => {
  h.store.setState({
    connected: true, connectionStatus: 'connected', syncTrouble: false, imapConfig: HOME.imapConfig,
    smtpConfigured: true, smtpConfig: SMTP, smtpConnected: false, smtpError: null,
    accounts: [HOME, WORK, BROWSER], activeAccountId: 'home', deletingAccountIds: [], accountActionError: null, needsReauth: false, backgroundSecurityRefusals: {},
    connect: vi.fn(async () => undefined), addAccount: vi.fn(), disconnect: vi.fn(), reconnect: vi.fn(async () => undefined), connectSmtp: vi.fn(async () => undefined),
    selectAccount: vi.fn(async (id: string) => { h.store.setState({ activeAccountId: id }); return true; }),
    removeAccountById: vi.fn(async () => undefined), removeSmtp: vi.fn(), showOutbox: vi.fn(), runBackgroundSyncCycle: vi.fn(),
    updateAccount: vi.fn((id: string, changes: object) => h.store.setState((s) => ({ accounts: s.accounts.map((a: { id: string }) => (a.id === id ? { ...a, ...changes } : a)) }))),
    ...over,
  }, true);
  view = render(<AccountsTab settings={{ ...defaultSettings, ...settings }} updateSetting={updateSetting} />);
  await settle();
};
const button = (text: string) => view.all('button').find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined;
const openAccount = async (id: string) => { fire(view.all('button').find((b) => b.textContent?.includes(`${id}@example.org`))!, 'click'); await settle(); };
/** The word beside "Status" under Sending (or Receiving). */
const status = (heading: 'IMAP (Incoming)' | 'SMTP (Sending)') =>
  [...view.all('h3').find((el) => el.textContent === heading)!.parentElement!.querySelectorAll('span')].find((el) => el.textContent === 'Status')?.nextElementSibling as HTMLElement | undefined;
const checkbox = (text: string) => view.all('label').find((l) => l.textContent?.startsWith(text))?.querySelector('input') as HTMLInputElement | undefined;

beforeEach(() => {
  localStorage.clear();
  h.reauth = [];
  vi.clearAllMocks();
  getSavedConfig.mockReset().mockResolvedValue({ success: false });
  listAccounts.mockReset().mockResolvedValue({ success: true, data: [] });
  window.electronAPI = {
    oauth: { listProviders: vi.fn(async () => ({ success: true, data: [] })), listAccounts },
    imap: { getSavedConfig },
    accounts: { removalImpact: vi.fn(async () => ({ success: true, data: { waiting: 0, scheduled: 0, failed: 0, unfinished: 0, localDrafts: 0, filters: 0, labels: 0, snoozes: 0, followUps: 0 } })) },
    secureCreds: { hasPassword: vi.fn(async () => ({ success: true, data: true })) },
    certificates: { list: vi.fn(async () => ({ success: true, data: {} })), review: armed },
    app: { openExternal: vi.fn() },
  } as unknown as typeof window.electronAPI;
});
afterEach(() => { cleanup(); document.body.innerHTML = ''; });

describe('Receiving', () => {
  // THE fault (LT-043). Breaks: with the server down the page says "Connected" in green
  // for as long as the outage lasts, and has no Reconnect button.
  it('says that it is reconnecting, with a way to try at once, while the connection is down', async () => {
    await mount({ connectionStatus: 'reconnecting' });
    await openAccount('home');
    expect(status('IMAP (Incoming)')?.textContent).toBe('Reconnecting…');
    fire(button('Reconnect')!, 'click');
    await settle();
    expect(state().reconnect).toHaveBeenCalledOnce();
    // Back again: nothing left to press.
    h.store.setState({ connectionStatus: 'connected' });
    await settle();
    expect(status('IMAP (Incoming)')?.textContent).toBe('Connected');
    expect(button('Reconnect')).toBeUndefined();
  });
});

describe('Sending', () => {
  // Breaks: the page says "Connected" in green although nobody asked the server.
  it('is not called connected before it was checked', async () => {
    await mount();
    await openAccount('home');
    expect(status('IMAP (Incoming)')?.textContent).toBe('Connected');
    expect(status('SMTP (Sending)')?.textContent).toBe('Not checked yet');
    expect(status('SMTP (Sending)')?.className).not.toContain('green');
  });

  // Breaks: "Check sending" does nothing visible, or checks another account.
  it('is checked when the user asks, and then says that it works', async () => {
    await mount();
    let done!: () => void;
    h.store.setState({ connectSmtp: vi.fn(() => new Promise<void>((resolve) => { done = () => { h.store.setState({ smtpConnected: true }); resolve(); }; })) });
    await openAccount('home');
    fire(button('Check sending')!, 'click');
    await settle();
    expect(status('SMTP (Sending)')?.textContent).toBe('Checking…');
    expect(button('Check sending')!.disabled).toBe(true);
    // The user asked, so main may ask them about an unknown certificate.
    expect(armed).toHaveBeenCalledExactlyOnceWith('home', 'smtp');
    expect(state().connectSmtp).toHaveBeenCalledExactlyOnceWith();
    done();
    await settle();
    expect(status('SMTP (Sending)')?.textContent).toBe('Connected');
    expect(button('Check sending')!.disabled).toBe(false);
  });

  // Breaks: a refused check looks like "Not checked yet", or shows the server's raw words.
  it('says why it cannot send, in the store’s own sentence', async () => {
    await mount({ connectSmtp: vi.fn(async () => { h.store.setState({ smtpError: 'The password was not accepted.' }); throw new Error('535 5.7.8 raw answer'); }) });
    await openAccount('home');
    fire(button('Check sending')!, 'click');
    await settle();
    expect(status('SMTP (Sending)')?.textContent).toBe('Cannot send');
    expect(view.container.textContent).toContain('The password was not accepted.');
    expect(view.container.textContent).not.toContain('535');
  });

  // Breaks: the trust question of main is opened for an account that signs in through the browser.
  it('never prepares a certificate question for a browser sign-in', async () => {
    await mount({ activeAccountId: 'browser', imapConfig: BROWSER.imapConfig });
    await openAccount('browser');
    fire(button('Check sending')!, 'click');
    await settle();
    expect(state().connectSmtp).toHaveBeenCalledOnce();
    expect(armed).not.toHaveBeenCalled();
  });

  // Breaks: an account without sending settings says "Not checked yet" and offers a check that must fail.
  it('offers no check where nothing is set up', async () => {
    await mount({ smtpConfigured: false, smtpConfig: null });
    await openAccount('home');
    expect(button('Check sending')).toBeUndefined();
    expect(button('Set up')).toBeDefined();
  });
});

describe('an account that is not open yet', () => {
  // Breaks: it shows the green "Connected" of the account that was open before, or
  // "Connecting…" for ever after main refused to open it.
  it('says "Opening…", then its own state, or that it could not be opened', async () => {
    let land!: (opened: boolean) => void;
    await mount({ smtpConnected: true, selectAccount: vi.fn((id: string) => new Promise<boolean>((resolve) => {
      land = (opened) => { if (opened) h.store.setState({ activeAccountId: id, imapConfig: WORK.imapConfig, smtpConnected: false }); resolve(opened); };
    })) });
    await openAccount('work');
    expect(status('IMAP (Incoming)')?.textContent).toBe('Opening…');
    expect(status('SMTP (Sending)')?.textContent).toBe('Opening…');
    expect(button('Check sending')).toBeUndefined();
    land(true);
    await settle();
    expect(status('IMAP (Incoming)')?.textContent).toBe('Connected');
    expect(status('SMTP (Sending)')?.textContent).toBe('Not checked yet');
    cleanup();

    await mount({ selectAccount: vi.fn(async () => false) });
    await openAccount('work');
    expect(status('IMAP (Incoming)')?.textContent).toBe('This account could not be opened');
    cleanup();

    await mount({ selectAccount: vi.fn(async () => { throw new Error('ipc secret'); }) });
    await openAccount('work');
    expect(status('IMAP (Incoming)')?.textContent).toBe('This account could not be opened');
    expect(view.container.textContent).not.toContain('ipc secret');
  });
});

describe('an account without a connection', () => {
  const offline = { connected: false, connectionStatus: 'disconnected' };

  // Breaks: the only way back is to remove the account and add it again.
  it('offers Reconnect', async () => {
    await mount(offline);
    await openAccount('home');
    expect(status('IMAP (Incoming)')?.className).toContain('destructive');
    fire(button('Reconnect')!, 'click');
    expect(state().reconnect).toHaveBeenCalledOnce();
  });

  // Breaks: "Reconnect" is offered where only a new sign-in can help.
  it('offers the sign-in instead where the sign-in ended, in one fixed sentence', async () => {
    h.reauth = [{ provider: 'gmail', email: 'browser@example.org', reason: 'Token refresh failed (400): invalid_grant' }];
    await mount({ ...offline, activeAccountId: 'browser', imapConfig: null });
    await openAccount('browser');
    expect(button('Reconnect')).toBeUndefined();
    expect(button('Sign in again')).toBeDefined();
    expect(view.container.textContent).toContain('The saved sign-in for this account ended. New mail will not arrive until you sign in again.');
    expect(view.container.textContent).not.toMatch(/invalid_grant|Token refresh/);
  });

  // Breaks: one click on "Forget" deletes the account's mail, drafts and Outbox without a word.
  it('asks the one question before the account is removed from the reconnect form too', async () => {
    getSavedConfig.mockResolvedValue({ success: true, data: { ...HOME.imapConfig } });
    await mount(offline);
    await openAccount('home');
    expect(button('Reconnect')).toBeDefined();
    fire(button('Remove')!, 'click');
    await settle();
    const question = view.all('[role="dialog"]').find((d) => d.textContent?.includes('Remove account?'))!;
    expect(question.textContent).toContain('This removes home@example.org from Sarv Inbox, with its settings and the copy of its mail on this computer. The mail on its server stays.');
    expect(state().removeAccountById).not.toHaveBeenCalled();
    fire([...question.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Remove')!, 'click');
    await settle();
    expect(state().removeAccountById).toHaveBeenCalledExactlyOnceWith('home');
  });

  // Breaks: a name, a color or the notifications cannot be changed while the server is away.
  it('still shows the account’s own details', async () => {
    getSavedConfig.mockResolvedValue({ success: true, data: { ...HOME.imapConfig } });
    await mount(offline);
    await openAccount('home');
    expect(view.byLabel('Account color')).not.toBeNull();
    expect(checkbox('Notifications')).toBeDefined();
    expect(view.container.textContent).toContain('Name shown to recipients');
  });
});

describe('without any account', () => {
  const offer = (...providers: [id: string, label: string, configured: boolean][]) => {
    vi.mocked(window.electronAPI.oauth.listProviders).mockResolvedValue({
      success: true, data: providers.map(([id, label, configured]) => ({ id, label, configured, purpose: 'email' })),
    } as never);
  };

  // Breaks: a grey button that can never be pressed points the user to a file for developers.
  it('offers only the sign-ins that work', async () => {
    offer(['gmail', 'Gmail', true], ['yahoo', 'Yahoo', false]);
    await mount({ accounts: [], activeAccountId: null, connected: false, imapConfig: null });
    expect(view.all('button').filter((b) => b.textContent?.startsWith('Sign in with')).map((b) => b.textContent)).toEqual(['Sign in with Gmail']);
    expect(view.container.innerHTML).not.toMatch(/not configured|OAUTH_SETUP/i);
    expect(view.container.textContent).toContain('Sign in with your provider, or use "Add account".');
  });

  // Breaks: the page tells the user to sign in with a provider and shows none.
  it('names "Add account" when there is none', async () => {
    offer(['gmail', 'Gmail', false]);
    await mount({ accounts: [], activeAccountId: null, connected: false, imapConfig: null });
    expect(view.container.textContent).toContain('Use "Add account" to connect one.');
    expect(view.container.textContent).not.toContain('Sign in with');
  });
});

describe('In Sarv Inbox: color, All Inboxes, notifications', () => {
  // Breaks: a choice is saved on the account that is open instead of the one on the page.
  it('saves each choice at once, on the account shown', async () => {
    await mount({ selectAccount: vi.fn(async () => false) }); // "home" stays open
    await openAccount('work');
    toggle(checkbox('Show in All Inboxes')!);
    toggle(checkbox('Notifications')!);
    fire(view.byLabel('Account color')!, 'click');
    fire(view.byLabel('Red') ?? view.all('[aria-label]').find((el) => /^#?[0-9a-f]{6}$/i.test(el.getAttribute('aria-label') ?? ''))!, 'click');
    expect(state().updateAccount.mock.calls.slice(0, 2)).toEqual([['work', { includeInUnified: false }], ['work', { notify: false }]]);
    expect(state().updateAccount.mock.calls[2]).toEqual(['work', { color: expect.stringMatching(/^#[0-9a-f]{6}$/i) }]);
    expect(checkbox('Show in All Inboxes')!.checked).toBe(false);
    expect(checkbox('Notifications')!.checked).toBe(false);
  });

  // Breaks: a second address of the user is added to another account, and mail goes out from the wrong one.
  it('saves a send-as address on the account shown', async () => {
    await mount();
    await openAccount('home');
    typeInto(view.byLabel('New send-as address'), 'sales@example.org');
    fire(view.byLabel('Add send-as address')!, 'click');
    expect(state().updateAccount).toHaveBeenCalledExactlyOnceWith('home', { identities: expect.arrayContaining(['sales@example.org']) });
  });

  // Breaks: All Inboxes can be emptied, and then shows nothing with no reason.
  it('keeps the last account in All Inboxes, and says why', async () => {
    await mount({ accounts: [HOME, { ...WORK, includeInUnified: false }] });
    await openAccount('home');
    expect(checkbox('Show in All Inboxes')!.disabled).toBe(true);
    expect(view.container.textContent).toContain('All Inboxes needs at least one account, and this is the only one in it.');
    await openAccount('work');
    expect(checkbox('Show in All Inboxes')!.disabled).toBe(false);
  });

  // Breaks: somebody with one account is asked about a list they do not have.
  it('says nothing about All Inboxes with a single account', async () => {
    await mount({ accounts: [HOME] });
    await openAccount('home');
    expect(checkbox('Show in All Inboxes')).toBeUndefined();
    expect(checkbox('Notifications')!.checked).toBe(true);
  });
});

describe('About you', () => {
  const offer = () => view.all('button').find((b) => b.textContent?.startsWith('Fill in'));

  // Breaks: Full Name stays empty and mail goes out without a name, or nobody knows what the field is for.
  it('says what the name is for and offers what the account knows', async () => {
    await mount({ accounts: [{ ...HOME, name: 'Asha Rao' }, WORK] });
    expect(view.container.textContent).toContain('People see your Full Name beside your address in the mail you send');
    expect(offer()!.textContent).toBe('Fill in “Asha Rao” and “home@example.org” from your account');
    expect(updateSetting).not.toHaveBeenCalled(); // never by itself: it goes out with every mail
    fire(offer()!, 'click');
    expect(updateSetting.mock.calls).toEqual([['profileName', 'Asha Rao'], ['profileEmail', 'home@example.org']]);
    expect(view.container.textContent).not.toMatch(/import/i);
  });

  // Breaks: the name of the browser sign-in is not used, or another account's name is offered.
  it('uses the name of the browser sign-in for this address only', async () => {
    listAccounts.mockResolvedValue({ success: true, data: [{ email: 'Other@example.org', displayName: 'Someone Else' }, { email: 'HOME@example.org', displayName: ' Asha R ' }] });
    await mount({}, { profileEmail: 'asha@example.org' });
    expect(offer()!.textContent).toBe('Fill in “Asha R” from your account');
  });

  // Breaks: what the user typed is offered to be replaced, or a failed lookup takes the page down.
  it('offers nothing over what is there, and works without the lookup', async () => {
    await mount({ accounts: [{ ...HOME, name: 'Asha Rao' }] }, { profileName: 'A. Rao', profileEmail: 'asha@example.org' });
    expect(offer()).toBeUndefined();
    cleanup();
    listAccounts.mockRejectedValue(new Error('not ready'));
    await mount();
    expect(offer()!.textContent).toBe('Fill in “home@example.org” from your account');
    cleanup();
    await mount({ accounts: [], activeAccountId: null });
    expect(offer()).toBeUndefined();
  });
});
