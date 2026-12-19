// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountsTab } from '../../../../../src/components/settings/AccountsTab';
import { defaultSettings } from '../../../../../src/components/settings/types';
import { SERVER_CHANGE_REFUSAL, SERVER_FIXED_HINT } from '../../../../../src/store/helpers';
import { cleanup, fire, render, settle, typeInto, type Mounted } from '../../../../helpers/render';

/**
 * Settings → Accounts: editing an account's incoming server (1.5.3).
 *
 * What breaks if this file fails: "Save & reconnect" (or the disconnected
 * account's "Reconnect") with another IMAP server connects the open mailbox to
 * that server and saves the account again under a NEW id — a second account,
 * whose database is empty after a restart, while the old one stays listed.
 * Now the server of an existing account is shown read-only (another server is
 * added as a new account), an edit connects as the account's own id, and a
 * sign-in to a new address goes through the add flow instead of a bare connect.
 */

const h = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  connect: vi.fn(),
  addAccount: vi.fn(),
  startOAuthSignIn: vi.fn(),
  runBackgroundSyncCycle: vi.fn(),
  reauth: [] as Array<{ provider: string; email: string; reason: string; since: string }>,
}));

vi.mock('../../../../../src/store/email-store', () => {
  const useEmailStore = Object.assign(() => h.state, { getState: () => h.state });
  return { useEmailStore };
});
vi.mock('../../../../../src/hooks/useOAuthSignIn', () => ({
  useOAuthSignIn: () => ({ pending: null, start: h.startOAuthSignIn, cancel: vi.fn() }),
}));
vi.mock('../../../../../src/hooks/useReauthSessions', () => ({ useReauthSessions: () => h.reauth }));

const ME = {
  id: 'acct-me', email: 'me@example.org',
  imapConfig: { host: 'imap.example.org', port: 993, username: 'me@example.org', security: 'ssl', secure: true, authMethod: 'password' },
  smtpConfig: null, smtpConfigured: false,
};

let view: Mounted;

function mount(over: Record<string, unknown> = {}): Mounted {
  h.state = {
    connected: true, imapConfig: ME.imapConfig, connect: h.connect, addAccount: h.addAccount, disconnect: vi.fn(),
    connectionStatus: 'connected', smtpConfigured: false, smtpConfig: null, accounts: [ME], activeAccountId: ME.id,
    selectAccount: vi.fn(async () => true), removeAccountById: vi.fn(), removeSmtp: vi.fn(),
    setAccountIdentities: vi.fn(), deletingAccountIds: [], accountActionError: null,
    runBackgroundSyncCycle: h.runBackgroundSyncCycle,
    ...over,
  };
  view = render(<AccountsTab settings={defaultSettings} updateSetting={vi.fn()} />);
  return view;
}

const button = (text: string) => view.all('button').find((b) => b.textContent?.trim() === text) ?? null;
const serverInput = () => view.byLabel('IMAP server') as HTMLInputElement | null;

async function openDetails(): Promise<void> {
  await settle();
  fire(view.all('button').find((b) => b.textContent?.includes(ME.email))!, 'click');
  await settle();
}

beforeEach(() => {
  h.connect.mockReset().mockResolvedValue(undefined);
  h.addAccount.mockReset().mockResolvedValue(undefined);
  h.startOAuthSignIn.mockReset();
  h.runBackgroundSyncCycle.mockReset().mockResolvedValue(undefined);
  h.reauth = [];
  window.electronAPI = {
    oauth: { listProviders: vi.fn(async () => ({ success: true, data: [{ id: 'gmail', label: 'Google', purpose: 'email', configured: true }] })) },
    imap: { getSavedConfig: vi.fn(async () => ({ success: false })), clearSavedConfig: vi.fn() },
    secureCreds: { hasPassword: vi.fn(async () => ({ success: true, data: true })) },
    certificates: { review: vi.fn(async () => ({ success: true, data: { armed: true } })) },
    app: { openExternal: vi.fn() },
  } as unknown as typeof window.electronAPI;
});
afterEach(() => { cleanup(); document.body.innerHTML = ''; });

describe('editing the incoming server of an existing account', () => {
  // THE bug. Breaks: the edit runs as an id minted from the settings (a second
  // account), or the server can be typed over.
  it('shows the server read-only and reconnects as the account\'s own id', async () => {
    mount();
    await openDetails();
    fire(view.byLabel('Edit incoming (IMAP)')!, 'click');
    await settle();

    expect(serverInput()?.readOnly).toBe(true);
    expect(serverInput()?.value).toBe('imap.example.org');
    expect(view.container.textContent).toContain(SERVER_FIXED_HINT);

    typeInto(view.find('input[type="number"]'), '143');
    typeInto(view.find('input[type="password"]'), 'typed-pw');
    fire(button('Save & reconnect')!, 'click');
    await settle();

    expect(h.connect).toHaveBeenCalledWith(
      expect.objectContaining({ host: 'imap.example.org', port: 143, password: 'typed-pw' }),
      { accountId: 'acct-me' },
    );
    expect(window.electronAPI.certificates.review).toHaveBeenCalledWith('acct-me', 'imap');
  });

  // Breaks: the disconnected account's Reconnect form sends another server —
  // main's last-good settings can be another provider's for the same address.
  it('refuses, before connecting, a reconnect with another server than the account\'s', async () => {
    (window.electronAPI.imap.getSavedConfig as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true, data: { host: 'imap.other-provider.example', port: 993, username: ME.email, authMethod: 'password' },
    });
    mount({ connected: false, connectionStatus: 'disconnected' });
    await openDetails();

    expect(serverInput()?.readOnly).toBe(true);
    fire(button('Reconnect')!, 'click');
    await settle();

    expect(h.connect).not.toHaveBeenCalled();
    expect(view.container.textContent).toContain(SERVER_CHANGE_REFUSAL);
  });

  // Breaks: reconnecting the disconnected account with its own server stops
  // working, or runs as another id.
  it('reconnects the disconnected account with its own server as its own id', async () => {
    (window.electronAPI.imap.getSavedConfig as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true, data: { ...ME.imapConfig },
    });
    mount({ connected: false, connectionStatus: 'disconnected' });
    await openDetails();
    fire(button('Reconnect')!, 'click');
    await settle();

    expect(h.connect).toHaveBeenCalledWith(expect.objectContaining({ host: 'imap.example.org' }), { accountId: 'acct-me' });
  });
});

describe('signing in with a provider from Settings → Accounts', () => {
  // Breaks: a NEW address signed in here is connected into whatever mailbox is
  // open and saved under an id main never registered (no sign-in proof).
  it('adds a new address through the add flow', async () => {
    h.startOAuthSignIn.mockResolvedValue({ success: true, data: { email: 'new@gmail.com', imap: { host: 'imap.gmail.com', port: 993, secure: true } } });
    mount({ accounts: [], activeAccountId: null, connected: false, imapConfig: null });
    await settle();
    fire(view.all('button').find((b) => b.textContent?.includes('Google'))!, 'click');
    await settle();

    expect(h.addAccount).toHaveBeenCalledWith(expect.objectContaining({ username: 'new@gmail.com', host: 'imap.gmail.com', authMethod: 'oauth2', oauthProvider: 'gmail' }));
    expect(h.connect).not.toHaveBeenCalled();
  });
});

describe('"Sign in again" for an account whose sign-in expired', () => {
  const GMAIL_IMAP = { host: 'imap.gmail.com', port: 993, secure: true };
  const B = {
    id: 'acct-b', email: 'b@gmail.com',
    imapConfig: { ...GMAIL_IMAP, username: 'b@gmail.com', authMethod: 'oauth2', oauthProvider: 'gmail' },
    smtpConfig: null, smtpConfigured: false,
  };

  /** Settings → Accounts with ME open and B needing a sign-in; B's details popup is shown. */
  async function showB(over: Record<string, unknown> = {}): Promise<void> {
    h.reauth = [{ provider: 'gmail', email: B.email, reason: 'expired', since: '2026-12-01' }];
    mount({ accounts: [ME, B], ...over });
    await settle();
    fire(view.all('button').find((b) => b.textContent?.includes(B.email))!, 'click');
    await settle();
  }

  // Finding 4 (1.5.3 review). The popup shows the CLICKED account before the
  // switch to it lands — or when main refused it — and imap:connect only ever
  // fills the OPEN account's mailbox (connect-owner.ts). Breaks: the new
  // sign-in is "connected" into ME's runtime, main refuses it, and the user is
  // told the sign-in failed though the token was saved.
  it('does not connect another account as the open one; its background connection takes the new sign-in', async () => {
    h.startOAuthSignIn.mockResolvedValue({ success: true, data: { email: B.email, imap: GMAIL_IMAP } });
    await showB();
    fire(button('Sign in again')!, 'click');
    await settle();

    expect(h.connect).not.toHaveBeenCalled();
    expect(h.addAccount).not.toHaveBeenCalled();
    expect(h.runBackgroundSyncCycle).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).not.toMatch(/failed/i);
  });

  // Breaks: signing in again to the OPEN account no longer reconnects it.
  it('reconnects the open account as its own id', async () => {
    h.startOAuthSignIn.mockResolvedValue({ success: true, data: { email: B.email, imap: GMAIL_IMAP } });
    await showB({ activeAccountId: B.id, imapConfig: B.imapConfig });
    fire(button('Sign in again')!, 'click');
    await settle();

    expect(h.connect).toHaveBeenCalledWith(expect.objectContaining({ username: B.email, oauthProvider: 'gmail' }), { accountId: B.id });
    expect(h.runBackgroundSyncCycle).not.toHaveBeenCalled();
  });

  // Breaks: the decision uses the account that was open when the button was
  // pressed, though the browser sign-in took long enough for the switch to land.
  it('decides by the account open when the sign-in finishes', async () => {
    h.startOAuthSignIn.mockImplementation(async () => {
      h.state.activeAccountId = B.id; // the switch to B landed while the browser was open
      return { success: true, data: { email: B.email, imap: GMAIL_IMAP } };
    });
    await showB();
    fire(button('Sign in again')!, 'click');
    await settle();

    expect(h.connect).toHaveBeenCalledWith(expect.anything(), { accountId: B.id });
    expect(h.runBackgroundSyncCycle).not.toHaveBeenCalled();
  });
});
