// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountsTab } from '../../../../../src/components/settings/AccountsTab';
import { defaultSettings } from '../../../../../src/components/settings/types';
import { act, cleanup, fire, render, settle, typeInto, type Mounted } from '../../../../helpers/render';

/**
 * Settings → Accounts: an account whose connection drops, or whose change fails,
 * while its window is open.
 *
 * What breaks if this file fails: the typed port or password is thrown away by a
 * failed try or a dropped connection, the window says "Connecting…" for an
 * account that is off and offers no way back, an error of one account stands
 * under another, or a text selection that ends beside the window closes it.
 */
const h = vi.hoisted(() => ({
  state: {} as Record<string, any>,
  connect: vi.fn(),
  reconnect: vi.fn(),
  saved: vi.fn(),
}));
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign((select?: (s: unknown) => unknown) => (select ? select(h.state) : h.state), { getState: () => h.state }),
}));
vi.mock('../../../../../src/hooks/useOAuthSignIn', () => ({ useOAuthSignIn: () => ({ pending: null, start: vi.fn(), cancel: vi.fn() }) }));
vi.mock('../../../../../src/hooks/useReauthSessions', () => ({ useReauthSessions: () => [] }));

// The setup itself has its own tests; `finish` is its "account connected".
const setUp = vi.hoisted(() => ({ finish: null as (() => void) | null }));
vi.mock('../../../../../src/components/onboarding/EmailSetupStep', () => ({
  EmailSetupStep: ({ onConnected }: { onConnected: () => void }) => { setUp.finish = onConnected; return null; },
}));

const account = (name: string) => ({
  id: `acct-${name}`, email: `${name}@example.org`, smtpConfig: null as Record<string, unknown> | null, smtpConfigured: false,
  imapConfig: { host: 'imap.example.org', port: 993, username: `${name}@example.org`, security: 'ssl', secure: true, authMethod: 'password' },
});
const ME = account('me');
const CLUB = account('club');

let view: Mounted;
const tab = () => <AccountsTab settings={defaultSettings} updateSetting={vi.fn()} />;
/** The store changed: show it, as the real hook would. */
const now = async (patch: Record<string, unknown>) => { Object.assign(h.state, patch); view.rerender(tab()); await settle(); };
const mount = (over: Record<string, unknown> = {}) => { Object.assign(h.state, over); view = render(tab()); };
const text = () => view.container.textContent ?? '';
const button = (label: string) => view.all('button').find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
const port = () => view.find('input[type="number"]') as HTMLInputElement;
const password = () => view.find('input[type="password"]') as HTMLInputElement;
const windowOf = (title: string) => view.all('[role="dialog"]').find((d) => d.textContent?.includes(title));
const clickOn = (element: Element | null | undefined) => { fire(element ?? null, 'mousedown'); fire(element ?? null, 'click'); };
const open = async (email = ME.email) => {
  await settle();
  fire(view.all('button').find((b) => b.textContent?.includes(email))!, 'click');
  await settle();
};
const edit = async () => { fire(view.byLabel('Edit incoming (IMAP)'), 'click'); await settle(); };
const DOWN = { connected: false, connectionStatus: 'disconnected' };

beforeEach(() => {
  h.connect.mockReset().mockResolvedValue(undefined);
  h.reconnect.mockReset().mockResolvedValue(undefined);
  h.saved.mockReset().mockResolvedValue({ success: false });
  h.state = {
    connected: true, connectionStatus: 'connected', imapConfig: ME.imapConfig, connect: h.connect, reconnect: h.reconnect, disconnect: vi.fn(),
    smtpConfigured: false, smtpConfig: null, smtpConnected: false, accounts: [ME, CLUB], activeAccountId: ME.id,
    selectAccount: vi.fn(async (id: string) => { h.state.activeAccountId = id; return true; }), removeAccountById: vi.fn(), removeSmtp: vi.fn(),
    setAccountIdentities: vi.fn(), setAccountName: vi.fn(), deletingAccountIds: [], accountActionError: null, runBackgroundSyncCycle: vi.fn(),
    needsReauth: false, backgroundSecurityRefusals: {}, connectionSecurityIssue: null,
  };
  window.electronAPI = {
    oauth: { listProviders: vi.fn(async () => ({ success: true, data: [
      { id: 'gmail', label: 'Google', purpose: 'email', configured: true }, { id: 'microsoft', label: 'Outlook', purpose: 'email', configured: false },
    ] })) },
    imap: { getSavedConfig: h.saved, clearSavedConfig: vi.fn() },
    secureCreds: { hasPassword: vi.fn(async () => ({ success: true, data: true })) },
    certificates: { review: vi.fn(async () => ({ success: true, data: { armed: true } })), list: vi.fn(async () => ({ success: true, data: {} })) },
    app: { openExternal: vi.fn() },
  } as unknown as typeof window.electronAPI;
});
afterEach(() => { cleanup(); document.body.innerHTML = ''; });

describe('what was typed in the incoming form', () => {
  // Breaks: a refused port empties the form (the store's settings are written
  // into it again), so the user has to type everything once more.
  it('stays when the try fails, with the reason beside it', async () => {
    h.connect.mockRejectedValue(new Error('The server refused the connection.'));
    mount();
    await open();
    await edit();
    typeInto(port(), '10143');
    typeInto(password(), 'typed-pw');
    fire(button('Save & reconnect')!, 'click');
    // The store hands out its settings again, as it does after any connect.
    await now({ imapConfig: { ...ME.imapConfig } });

    expect(port().value).toBe('10143');
    expect(password().value).toBe('typed-pw');
    expect(text()).toContain('The server refused the connection.');
    expect(button('Save & reconnect')!.disabled).toBe(false);
  });

  // Breaks: the connection drops while the user is typing, and the "Disconnected"
  // panel with its own, freshly filled form takes the place of theirs.
  it('stays when the connection drops, and when it comes back', async () => {
    h.saved.mockResolvedValue({ success: true, data: { ...ME.imapConfig } });
    mount();
    await open();
    await edit();
    typeInto(port(), '10143');
    await now(DOWN);
    expect(button('Save & reconnect')).toBeDefined();
    expect(port().value).toBe('10143');
    await now({ connected: true, connectionStatus: 'connected' });
    expect(port().value).toBe('10143');
  });

  // The same in the panel of a disconnected account.
  it('stays in the reconnect panel when the app reconnects by itself with the saved settings', async () => {
    h.saved.mockResolvedValue({ success: true, data: { ...ME.imapConfig } });
    mount(DOWN);
    await open();
    typeInto(password(), 'new-pw');
    await now({ connected: true, connectionStatus: 'connected' });
    expect(text()).toContain('Connected with the saved settings');
    expect(password().value).toBe('new-pw');
    // Saved: nothing is left to keep, and the live window takes over.
    fire(button('Reconnect')!, 'click');
    await settle();
    expect(h.connect).toHaveBeenCalledWith(expect.objectContaining({ password: 'new-pw' }), { accountId: ME.id });
    expect(text()).toContain('StatusConnected');
  });

  it('is dropped by Cancel, and the form opens with the saved settings again', async () => {
    mount();
    await open();
    await edit();
    typeInto(port(), '10143');
    fire(button('Cancel')!, 'click');
    expect(port()).toBeNull();
    await edit();
    expect(port().value).toBe('993');
    // The pencil closes the form too.
    await edit();
    expect(port()).toBeNull();
  });

  // Breaks: a failed try leaves the sending form's typed values the same way.
  it('does not go when the connection drops while the sending form is open', async () => {
    h.saved.mockResolvedValue({ success: true, data: { ...ME.imapConfig } });
    mount();
    await open();
    fire(button('Set up')!, 'click');
    await settle();
    typeInto(view.find('input[placeholder="smtp.sarv.com"]'), 'smtp.typed.example');
    await now(DOWN);
    expect((view.find('input[placeholder="smtp.sarv.com"]') as HTMLInputElement).value).toBe('smtp.typed.example');
  });
});

describe('the status of the account shown', () => {
  // Breaks: an account that is off reads "Connecting…" forever, with no way back.
  it.each([
    ['disconnected', 'Disconnected'],
    ['reconnecting', 'Reconnecting…'],
    ['waiting', 'Waiting for the network'],
  ])('%s reads "%s", and offers Reconnect', async (connectionStatus, words) => {
    mount({ connected: false, connectionStatus });
    await open();
    expect(text()).toContain(`Status${words}`);
    expect(text()).not.toContain('Connecting…');
    fire(button('Reconnect')!, 'click');
    await settle();
    expect(h.reconnect).toHaveBeenCalledOnce();
  });

  it('offers no Reconnect while connected', async () => {
    mount();
    await open();
    expect(text()).toContain('StatusConnected');
    expect(button('Reconnect')).toBeUndefined();
  });

  // Breaks: a Reconnect that failed looks as if nothing had been pressed.
  it('says when a Reconnect did not work: the server\'s reason, else that the app goes on', async () => {
    mount(DOWN);
    await open();
    fire(button('Reconnect')!, 'click');
    await settle();
    expect(text()).toContain('Could not connect to the mail server. The app keeps trying in the background.');
    h.state.connectionSecurityIssue = 'The certificate is not approved.';
    fire(button('Reconnect')!, 'click');
    await settle();
    expect(text()).toContain('The certificate is not approved.');
    expect(text()).not.toContain('keeps trying');
    // A refused password has its own words and its own button.
    h.state.needsReauth = true;
    fire(button('Reconnect')!, 'click');
    await settle();
    expect(text()).not.toContain('The certificate is not approved.');
    expect(text()).toContain('StatusPassword rejected');
  });

  it('says nothing more once the Reconnect worked', async () => {
    h.reconnect.mockImplementation(async () => { Object.assign(h.state, { connected: true, connectionStatus: 'connected' }); });
    mount(DOWN);
    await open();
    fire(button('Reconnect')!, 'click');
    await settle();
    expect(text()).toContain('StatusConnected');
    expect(text()).not.toContain('Could not connect');
  });

  // Breaks: sending reads "Connected" (or "Connecting…") when no connection was made.
  it('says how sending stands', async () => {
    const smtpConfig = { host: 'smtp.example.org', port: 465, username: ME.email };
    mount({ smtpConfigured: true, smtpConfig });
    await open();
    expect(text()).toContain('StatusNot checked yet');
    await now({ smtpConnected: true });
    expect(text()).not.toContain('Not checked yet');
  });
});

describe('an error belongs to the account it happened on', () => {
  // Breaks: the club account opens in edit mode with the home account's error.
  it('is gone when the window closes or another account opens', async () => {
    h.connect.mockRejectedValue(new Error('The mail server did not agree to encrypt the connection.'));
    mount();
    await open();
    await edit();
    fire(button('Save & reconnect')!, 'click');
    await settle();
    expect(text()).toContain('did not agree to encrypt');
    fire(view.byLabel('Close'), 'click');
    await open(CLUB.email);
    await now({ imapConfig: CLUB.imapConfig });
    expect(text()).not.toContain('did not agree to encrypt');
    expect(button('Save & reconnect')).toBeUndefined();
  });

  // Breaks: a try that ends after the window closed reports its failure under the next account.
  it('is not shown when the try ends after the user moved on', async () => {
    let fail!: (error: Error) => void;
    h.connect.mockReturnValue(new Promise((_resolve, reject) => { fail = reject; }));
    let answered!: () => void;
    h.reconnect.mockReturnValue(new Promise<void>((resolve) => { answered = resolve; }));
    mount(DOWN);
    await open();
    fire(button('Reconnect')!, 'click');
    await edit();
    fire(button('Save & reconnect')!, 'click');
    fire(view.byLabel('Close'), 'click');
    await open(CLUB.email);
    await edit();
    fail(new Error('The server refused the connection.'));
    answered();
    await settle();
    expect(text()).not.toContain('The server refused the connection.');
    expect(text()).not.toContain('Could not connect to the mail server');
    expect(button('Save & reconnect')!.disabled).toBe(false);
  });
});

describe('closing the account window', () => {
  // Breaks: selecting the text of a field and letting go outside closes it.
  it('not by a text selection that ends beside it, nor beside an open form', async () => {
    mount();
    await open();
    const details = () => windowOf('IMAP (Incoming)');
    fire(view.find('input[type="text"]'), 'mousedown');
    fire(details()!, 'click');
    expect(details()).toBeDefined();
    await edit();
    typeInto(port(), '10143');
    clickOn(details());
    expect(port().value).toBe('10143');
    fire(button('Cancel')!, 'click');
    fire(button('Set up')!, 'click');
    clickOn(details());
    expect(details()).toBeDefined();
    fire(button('Cancel')!, 'click');
    clickOn(details());
    expect(details()).toBeUndefined();
  });

  // Breaks: Escape closes neither window, or the one below before the question on top.
  it('by Escape, the question on top first', async () => {
    mount({ smtpConfigured: true, smtpConfig: { host: 'smtp.example.org', port: 465, username: ME.email } });
    await open();
    for (const [label, question] of [['Remove account', 'Remove account?'], ['Remove sending (SMTP)', 'Remove sending (SMTP)?']]) {
      fire(view.byLabel(label), 'click');
      expect(windowOf(question)).toBeDefined();
      fire(document.body, 'keydown', { key: 'Escape' });
      expect(windowOf(question)).toBeUndefined();
      expect(windowOf('IMAP (Incoming)')).toBeDefined();
      // A click beside the question closes only the question too.
      fire(view.byLabel(label), 'click');
      clickOn(windowOf(question));
      expect(windowOf(question)).toBeUndefined();
      expect(windowOf('IMAP (Incoming)')).toBeDefined();
    }
    fire(document.body, 'keydown', { key: 'Escape' });
    expect(windowOf('IMAP (Incoming)')).toBeUndefined();
  });
});

describe('small texts', () => {
  // Breaks: a sign-in this build cannot do is offered with "(not configured)".
  it('offers only the sign-ins that work in this build', async () => {
    mount({ accounts: [], activeAccountId: null, imapConfig: null, ...DOWN });
    await settle();
    expect(button('Sign in with Google')).toBeDefined();
    expect(text()).not.toContain('Outlook');
  });

  it('says where to type a name in the window itself, and shows the sending note in full', async () => {
    mount();
    await open();
    expect(text()).toContain('Recipients see only the address. Type a name above.');
    const note = view.all('div').find((d) => d.textContent === 'Outgoing mail stays queued until you set this up.')!;
    expect(note.className).not.toContain('truncate');
  });
});

describe('the add-account window and the page it was asked for on', () => {
  const added = vi.fn();
  const show = async (openAddAccount: boolean) => {
    Object.assign(window, { electronAPI: { ...window.electronAPI, oauth: { ...window.electronAPI?.oauth, listProviders: vi.fn(async () => ({ success: true, data: [] })), listAccounts: vi.fn(async () => ({ success: true, data: [] })) } } });
    view = render(<AccountsTab settings={defaultSettings} updateSetting={vi.fn()} openAddAccount={openAddAccount} onAddAccountConsumed={vi.fn()} onAccountAdded={added} />);
    await settle();
  };
  beforeEach(() => { added.mockClear(); setUp.finish = null; });

  // Breaks: an account added from Mail does not lead back there.
  it('reports a successful add that was started elsewhere, and closes', async () => {
    await show(true);
    act(() => setUp.finish!());
    expect(added).toHaveBeenCalledOnce();
    expect(windowOf('Add account')).toBeUndefined();
  });

  // Breaks: closing the window without adding sends the user away, and the next
  // add, started here, does too.
  it('reports nothing for a window that was closed, nor for an add started here', async () => {
    await show(true);
    fire(view.byLabel('Close setup'), 'click');
    expect(added).not.toHaveBeenCalled();
    fire(button('Add account')!, 'click');
    act(() => setUp.finish!());
    expect(added).not.toHaveBeenCalled();
  });
});
