// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReauthBanner } from '../../../../src/components/ReauthBanner';
import { cleanup, fire, render, settle, type Mounted } from '../../../helpers/render';

/**
 * The banner for the account on screen whose sign-in the server refused. What
 * breaks if this file fails: mail stops and nobody is asked for the new
 * password, an account that signs in through the browser is asked for a password
 * it does not have, or one account shows two red banners.
 */

const h = vi.hoisted(() => ({ state: {} as Record<string, any> }));
vi.mock('../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign(
    (select: (s: Record<string, unknown>) => unknown) => select(h.state),
    { getState: () => h.state },
  ),
}));

const PASSWORD = { id: 'acct-p', email: 'p@x.com', imapConfig: { authMethod: 'password' } };
const BROWSER = { id: 'acct-g', email: 'g@x.com', imapConfig: { authMethod: 'oauth2', oauthProvider: 'gmail', username: 'g@x.com' } };
const startFlow = vi.fn();
const onReconnect = vi.fn();
const onFix = vi.fn();
let view: Mounted;

const show = async (over: Record<string, unknown> = {}, expired: unknown[] = []) => {
  h.state = {
    needsReauth: true, connected: false, activeAccountId: PASSWORD.id, accounts: [PASSWORD, BROWSER],
    connect: vi.fn(async () => {}), runBackgroundSyncCycle: vi.fn(async () => {}), ...over,
  };
  (window as any).electronAPI = { oauth: { startFlow, cancel: vi.fn(async () => ({ success: true })), listReauthRequired: async () => ({ success: true, data: expired }) } };
  view = render(<ReauthBanner onReconnect={onReconnect} onFix={onFix} />);
  await settle();
};
const again = async (over: Record<string, unknown>) => {
  Object.assign(h.state, over);
  view.rerender(<ReauthBanner onReconnect={onReconnect} onFix={onFix} />);
  await settle();
};
const text = () => view.container.textContent ?? '';
const button = (label: string) => view.all('button').find((b) => b.textContent?.trim() === label) ?? null;

beforeEach(() => { startFlow.mockReset(); onReconnect.mockReset(); onFix.mockReset(); });
afterEach(() => { cleanup(); document.body.innerHTML = ''; });

describe('a password account', () => {
  it('says the password was rejected and offers the password form', async () => {
    await show();
    expect(text()).toContain('Password rejected for p@x.com.');
    expect(button('Sign in again')).toBeNull();
    fire(button('Reconnect')!, 'click');
    fire(button('Account settings')!, 'click');
    expect(onReconnect).toHaveBeenCalledOnce();
    expect(onFix).toHaveBeenCalledOnce();
  });

  it('shows nothing once the account is connected or was never refused', async () => {
    await show({ connected: true });
    expect(text()).toBe('');
    await again({ connected: false, needsReauth: false });
    expect(text()).toBe('');
  });

  // Breaks: dismissing it for one account hides the next account's rejection too.
  it('stays dismissed for this rejection only', async () => {
    await show();
    fire(view.all('button').at(-1)!, 'click');
    expect(text()).toBe('');
    await again({});
    expect(text()).toBe('');
    await again({ activeAccountId: BROWSER.id });
    expect(text()).toContain('g@x.com');
    fire(view.all('button').at(-1)!, 'click');
    await again({ needsReauth: false });
    await again({ needsReauth: true });
    expect(text()).toContain('g@x.com');
  });

  it('still speaks when the account has no row yet', async () => {
    await show({ activeAccountId: 'acct-gone' });
    expect(text()).toContain('Password rejected for this account.');
    expect(button('Reconnect')).not.toBeNull();
  });
});

describe('an account that signs in through the browser', () => {
  // Breaks: the password dialog opens for an account that has none.
  it('offers the browser sign-in and connects with it, with no password form', async () => {
    startFlow.mockResolvedValue({ success: true, data: { email: 'g@x.com', provider: 'gmail' } });
    await show({ activeAccountId: BROWSER.id });
    expect(text()).toContain('Sign in again to g@x.com.');
    expect(text().toLowerCase()).not.toContain('password');
    expect(button('Reconnect')).toBeNull();
    fire(button('Sign in again')!, 'click');
    await settle();
    expect(startFlow).toHaveBeenCalledExactlyOnceWith('gmail');
    expect(h.state.connect).toHaveBeenCalledExactlyOnceWith(BROWSER.imapConfig, { accountId: BROWSER.id });
    expect(onReconnect).not.toHaveBeenCalled();
  });

  // Breaks: the sign-in worked but the server still refuses, and nothing is said.
  it('says what went wrong when the connect after it fails', async () => {
    startFlow.mockResolvedValue({ success: true, data: { email: 'g@x.com', provider: 'gmail' } });
    await show({ activeAccountId: BROWSER.id, connect: vi.fn(async () => { throw new Error('The mail server did not accept the sign-in.'); }) });
    fire(button('Sign in again')!, 'click');
    await settle();
    expect(text()).toContain('The mail server did not accept the sign-in.');
  });

  // Breaks: an account removed while its sign-in tab was open is connected (and listed) again.
  it('does nothing for an account that was removed meanwhile', async () => {
    let finish!: (answer: unknown) => void;
    startFlow.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await show({ activeAccountId: BROWSER.id });
    fire(button('Sign in again')!, 'click');
    await settle();
    expect(button('Opening…')).not.toBeNull();
    expect(view.byLabel('Cancel sign-in')).not.toBeNull();
    h.state.accounts = [PASSWORD];
    finish({ success: true, data: { email: 'g@x.com', provider: 'gmail' } });
    await settle();
    expect(h.state.connect).not.toHaveBeenCalled();
    expect(h.state.runBackgroundSyncCycle).not.toHaveBeenCalled();
  });

  // Breaks: two red banners for one account. OAuthSessionBanner already asks.
  it('leaves an expired session to the banner that asks for it', async () => {
    await show({ activeAccountId: BROWSER.id }, [{ provider: 'gmail', email: 'G@x.com', reason: 'x', since: '2026-01-01T00:00:00Z' }]);
    expect(text()).toBe('');
  });

  // The other account's expired session is no reason to stay silent about this one.
  it('speaks when the expired session is another account\'s', async () => {
    await show({}, [{ provider: 'gmail', email: 'g@x.com', reason: 'x', since: '2026-01-01T00:00:00Z' }]);
    expect(text()).toContain('Password rejected for p@x.com.');
  });
});
