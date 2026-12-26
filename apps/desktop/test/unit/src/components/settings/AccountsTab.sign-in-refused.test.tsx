// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountsTab } from '../../../../../src/components/settings/AccountsTab';
import { defaultSettings } from '../../../../../src/components/settings/types';
import { cleanup, fire, render, settle, type Mounted } from '../../../../helpers/render';

/**
 * Settings → Accounts for an account whose server refused the sign-in. What
 * breaks if this file fails: the account reads "Connected" or "Connecting…" for
 * ever while its mail has stopped, the user finds no way to enter the new
 * password, or an account that signs in through the browser gets a password form.
 */

const h = vi.hoisted(() => ({ state: {} as Record<string, any>, startOAuthSignIn: vi.fn() }));
vi.mock('../../../../../src/store/email-store', () => {
  const useEmailStore = Object.assign(
    (select?: (s: Record<string, unknown>) => unknown) => (select ? select(h.state) : h.state),
    { getState: () => h.state },
  );
  return { useEmailStore };
});
vi.mock('../../../../../src/hooks/useOAuthSignIn', () => ({
  useOAuthSignIn: () => ({ pending: null, start: h.startOAuthSignIn, cancel: vi.fn() }),
}));
vi.mock('../../../../../src/hooks/useReauthSessions', () => ({ useReauthSessions: () => [] }));

const account = (id: string, email: string, over: Record<string, unknown> = {}) => ({
  id, email, smtpConfig: null, smtpConfigured: false,
  imapConfig: { host: 'imap.example.org', port: 993, username: email, security: 'ssl', secure: true, authMethod: 'password', ...over },
});
const ME = account('acct-me', 'me@example.org');
const OTHER = account('acct-other', 'other@example.org');
const BROWSER = account('acct-browser', 'browser@example.org', { authMethod: 'oauth2', oauthProvider: 'gmail' });

let view: Mounted;
const mount = (over: Record<string, unknown> = {}) => {
  h.state = {
    connected: true, imapConfig: ME.imapConfig, connect: vi.fn(), addAccount: vi.fn(), disconnect: vi.fn(),
    connectionStatus: 'connected', smtpConfigured: false, smtpConfig: null, accounts: [ME, OTHER, BROWSER], activeAccountId: ME.id,
    selectAccount: vi.fn(async () => true), removeAccountById: vi.fn(), removeSmtp: vi.fn(), updateAccount: vi.fn(),
    deletingAccountIds: [], accountActionError: null, runBackgroundSyncCycle: vi.fn(), needsReauth: false, backgroundSecurityRefusals: {},
    ...over,
  };
  view = render(<AccountsTab settings={defaultSettings} updateSetting={vi.fn()} />);
};
const row = (email: string) => view.all('button').find((b) => b.textContent?.includes(email))!;
const button = (label: string) => view.all('button').find((b) => b.textContent?.trim() === label) ?? null;

beforeEach(() => {
  h.startOAuthSignIn.mockReset().mockResolvedValue(null);
  window.electronAPI = {
    oauth: { listProviders: vi.fn(async () => ({ success: true, data: [] })) },
    imap: { getSavedConfig: vi.fn(async () => ({ success: false })), clearSavedConfig: vi.fn() },
    secureCreds: { hasPassword: vi.fn(async () => ({ success: true, data: true })) },
    certificates: { list: vi.fn(async () => ({ success: true, data: {} })) },
    app: { openExternal: vi.fn() },
  } as unknown as typeof window.electronAPI;
});
afterEach(() => { cleanup(); document.body.innerHTML = ''; });

describe('the accounts list', () => {
  it('says which accounts were refused, and nothing about the others', async () => {
    mount({ backgroundSecurityRefusals: { 'acct-other': 'AUTH_REFUSED', 'acct-browser': 'AUTH_REFUSED' } });
    await settle();
    expect(row(OTHER.email).textContent).toContain('Password rejected');
    expect(row(BROWSER.email).textContent).toContain('Sign in again');
    expect(row(ME.email).textContent).not.toContain('rejected');
  });

  // A certificate problem is not a password problem: its own wording stays elsewhere.
  it('does not call a security refusal a rejected password', async () => {
    mount({ backgroundSecurityRefusals: { 'acct-other': 'CERTIFICATE_UNTRUSTED' } });
    await settle();
    expect(row(OTHER.email).textContent).not.toContain('rejected');
  });
});

describe('the account on screen, refused', () => {
  const refused = { connected: false, connectionStatus: 'disconnected', needsReauth: true };

  it('says so instead of "Connecting…", and opens the password form', async () => {
    mount(refused);
    await settle();
    fire(row(ME.email), 'click');
    await settle();
    expect(view.container.textContent).toContain('StatusPassword rejected');
    expect(view.container.textContent).not.toContain('Connecting…');
    fire(button('Enter the current password')!, 'click');
    await settle();
    expect(view.find('input[type="password"]')).not.toBeNull();
    expect(button('Save & reconnect')).not.toBeNull();
    // THE fault (LT-112): the button opened a form of six fields and left the user to find the one it is about.
    expect(document.activeElement).toBe(view.find('input[type="password"]'));
    view.find('input[type="number"]')!.focus();
    fire(button('Enter the current password')!, 'click');
    await settle();
    expect(document.activeElement).toBe(view.find('input[type="password"]'));
  });

  it('starts the browser sign-in for a browser account, with no password form', async () => {
    mount({ ...refused, activeAccountId: BROWSER.id, imapConfig: BROWSER.imapConfig });
    await settle();
    fire(row(BROWSER.email), 'click');
    await settle();
    expect(view.container.textContent).toContain('StatusSign in again');
    expect(view.find('input[type="password"]')).toBeNull();
    fire(button('Sign in through the browser')!, 'click');
    await settle();
    expect(h.startOAuthSignIn).toHaveBeenCalledExactlyOnceWith('gmail');
  });

  // The disconnected account's own form is shown instead when main still has its settings.
  it('says so on the reconnect form too', async () => {
    (window.electronAPI.imap.getSavedConfig as ReturnType<typeof vi.fn>).mockResolvedValue({ success: true, data: { ...ME.imapConfig } });
    mount(refused);
    await settle();
    fire(row(ME.email), 'click');
    await settle();
    expect(button('Reconnect')).not.toBeNull();
    expect(view.container.textContent).toContain('Password rejected');
    expect(view.container.textContent).not.toContain('Disconnected');
  });
});
