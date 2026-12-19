// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountSwitcher } from '../../../../src/components/AccountSwitcher';
import { BackgroundSecurityBanner } from '../../../../src/components/BackgroundSecurityBanner';
import { ConnectionDialog } from '../../../../src/components/ConnectionDialog';
import { ConnectionSecurityBanner } from '../../../../src/components/ConnectionSecurityBanner';
import { ConnectionSecuritySelect } from '../../../../src/components/ConnectionSecuritySelect';
import { SmtpConfigForm } from '../../../../src/components/SmtpConfigForm';
import { SERVER_CHANGE_REFUSAL, SERVER_FIXED_HINT } from '../../../../src/store/helpers';
import { act as actAsync, fire, render, settle, typeInto, type Mounted } from '../../../helpers/render';

// The account forms for connection security (CASA M-5). STARTTLS now REQUIRES
// encryption, so a server without it only works with an explicit None — which
// therefore has to be offered, stored and kept everywhere. What breaks if this
// file fails: a user's None (or STARTTLS) is lost on save or re-auth, so the
// account stops connecting; None is chosen without being told what it means;
// or a refused STARTTLS is never explained.

const state: Record<string, unknown> = {};
vi.mock('../../../../src/store/email-store', () => ({
  useEmailStore: (select?: (s: Record<string, unknown>) => unknown) => (select ? select(state) : state),
}));

let mounted: Mounted | null = null;
const text = () => mounted!.container.textContent ?? '';
const setSelect = (element: Element | null, value: string) => {
  if (!element) throw new Error('missing select');
  act(() => {
    (element as HTMLSelectElement).value = value;
    element.dispatchEvent(new Event('change', { bubbles: true }));
  });
};
const submitForm = async () => {
  const form = mounted!.find('form');
  await act(async () => { form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  await settle();
};

beforeEach(() => {
  for (const key of Object.keys(state)) delete state[key];
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    secureCreds: { hasPassword: vi.fn(async () => ({ success: true, data: false })), available: vi.fn(async () => ({ success: true, data: true })) },
  };
});
afterEach(() => {
  mounted?.unmount();
  mounted = null;
  document.body.innerHTML = '';
});

describe('ConnectionSecuritySelect', () => {
  // Breaks: switching security leaves the port of the old mode (993 with
  // STARTTLS), so the connect fails for a reason the user cannot see.
  it('reports the choice with the matching default port for each server', () => {
    const onChange = vi.fn();
    mounted = render(<ConnectionSecuritySelect server="imap" host="mail.x.com" value="ssl" onChange={onChange} />);
    setSelect(mounted.byLabel('Incoming connection security'), 'starttls');
    expect(onChange).toHaveBeenLastCalledWith('starttls', 143);
    mounted.rerender(<ConnectionSecuritySelect server="smtp" host="127.0.0.1" value="ssl" onChange={onChange} />);
    setSelect(mounted.byLabel('Sending connection security'), 'none');
    expect(onChange).toHaveBeenLastCalledWith('none', 25);
  });

  // Breaks: None is picked without being told the password can go unencrypted.
  it('says what None means, and only for None', () => {
    mounted = render(<ConnectionSecuritySelect server="imap" host="127.0.0.1" value="starttls" onChange={vi.fn()} />);
    expect(text()).not.toContain('sent unencrypted');
    mounted.rerender(<ConnectionSecuritySelect server="imap" host="127.0.0.1" value="none" onChange={vi.fn()} />);
    expect(text()).toContain('Your password and mail are sent unencrypted unless the server offers encryption');
    expect(text()).toContain('allowed only for a mail server on this computer');
  });

  // CASA 4.1.2 (1.5.3). Breaks: None can be chosen for a remote server (main
  // then refuses every connect), or a local bridge cannot choose it at all.
  it('offers None only for a server on this computer', () => {
    const noneOption = () => mounted!.find('option[value="none"]') as HTMLOptionElement;
    mounted = render(<ConnectionSecuritySelect server="imap" host="mail.x.com" value="ssl" onChange={vi.fn()} />);
    expect(noneOption().disabled).toBe(true);
    expect(noneOption().textContent).toBe('None (only for a server on this computer)');
    for (const host of ['127.0.0.1', 'localhost', '::1', ' 127.0.0.1 ']) {
      mounted.rerender(<ConnectionSecuritySelect server="imap" host={host} value="ssl" onChange={vi.fn()} />);
      expect(noneOption().disabled, host).toBe(false);
      expect(noneOption().textContent, host).toBe('None (not recommended)');
    }
    for (const host of ['localhost.evil.example', '127.0.0.2', '']) {
      mounted.rerender(<ConnectionSecuritySelect server="smtp" host={host} value="ssl" onChange={vi.fn()} />);
      expect(noneOption().disabled, host).toBe(true);
    }
  });

  // A saved account from before 1.5.3 (or a host just changed away from this
  // computer). Breaks: the form shows None as if it will work, so the refusal
  // only appears after Save; or the warning for a local server is shown instead.
  it('says why a saved None for a remote server will not connect', () => {
    mounted = render(<ConnectionSecuritySelect server="smtp" host="smtp.x.com" value="none" onChange={vi.fn()} />);
    expect(mounted.find('[role="alert"]')?.textContent).toBe(
      "Sarv Inbox connects to remote mail servers only over SSL/TLS or STARTTLS. Choose one of those in the account's server settings.",
    );
    expect(text()).not.toContain('sent unencrypted');
    mounted.rerender(<ConnectionSecuritySelect server="smtp" host="smtp.x.com" value="starttls" onChange={vi.fn()} />);
    expect(mounted.find('[role="alert"]')).toBeNull();
  });
});

describe('SmtpConfigForm', () => {
  const connectSmtp = vi.fn(async () => {});
  beforeEach(() => {
    connectSmtp.mockClear();
    Object.assign(state, { imapConfig: { host: 'imap.x.com', username: 'me@x.com' }, connectSmtp, markSmtpConfigured: vi.fn(), activeAccountId: 'acct-1' });
  });

  // Breaks: a saved None reads back as STARTTLS (it was read from `secure`
  // alone) and the next save turns it into a required upgrade.
  // CASA 4.1.2 (1.5.3): a saved None for a remote server now also says why it
  // will not connect.
  it('shows the saved choice, None included, and a legacy secure:false as STARTTLS', () => {
    state.smtpConfig = { host: 'smtp.x.com', port: 25, secure: false, security: 'none', username: 'me@x.com' };
    mounted = render(<SmtpConfigForm onVerified={vi.fn()} />);
    expect((mounted.byLabel('Sending connection security') as HTMLSelectElement).value).toBe('none');
    expect(text()).toContain('Sarv Inbox connects to remote mail servers only over SSL/TLS or STARTTLS.');
    mounted.unmount();
    state.smtpConfig = { host: 'smtp.x.com', port: 587, secure: false, username: 'me@x.com' };
    mounted = render(<SmtpConfigForm onVerified={vi.fn()} />);
    expect((mounted.byLabel('Sending connection security') as HTMLSelectElement).value).toBe('starttls');
  });

  // Changed deliberately (CASA 4.1.2, 1.5.3): None is offered only for a
  // server on this computer, so this sends None to a local bridge.
  it('sends the choice itself, not just `secure`', async () => {
    state.smtpConfig = { host: '127.0.0.1', port: 465, secure: true, username: 'me@x.com' };
    mounted = render(<SmtpConfigForm onVerified={vi.fn()} />);
    setSelect(mounted.byLabel('Sending connection security'), 'none');
    typeInto(mounted.find('input[type="password"]'), 'pw');
    await submitForm();
    expect(connectSmtp).toHaveBeenCalledWith(expect.objectContaining({ security: 'none', secure: false, port: 25 }));
  });

  // Changed deliberately (certificate pinning, CASA 4.1.2): this used to pin
  // that the form offered "Allow self-signed / invalid certificates" to a
  // password account. The switch is retired — a server's own certificate is
  // shown by main to approve during the connect — so the form offers no
  // certificate setting, says how a self-signed server works, and sends nothing
  // certificate-related, even when a saved config still carries the old switch.
  it('offers no "allow self-signed" switch and never sends one, for password or OAuth', async () => {
    state.smtpConfig = { host: 'smtp.x.com', port: 465, secure: true, username: 'me@x.com', allowInsecureTLS: true };
    mounted = render(<SmtpConfigForm onVerified={vi.fn()} />);
    expect(text()).not.toContain('Allow self-signed');
    expect(mounted.container.querySelector('input[type="checkbox"]')).toBeNull();
    expect(text()).toContain('shows it to you to approve');
    typeInto(mounted.find('input[type="password"]'), 'pw');
    await submitForm();
    expect((connectSmtp.mock.calls.at(-1) as unknown[])[0]).not.toHaveProperty('allowInsecureTLS');
    mounted.unmount();
    state.imapConfig = { host: 'imap.gmail.com', username: 'me@gmail.com', authMethod: 'oauth2', oauthProvider: 'gmail' };
    state.smtpConfig = { host: 'smtp.gmail.com', port: 465, secure: true, username: 'me@gmail.com', authMethod: 'oauth2', allowInsecureTLS: true };
    mounted = render(<SmtpConfigForm onVerified={vi.fn()} />);
    expect(text()).not.toContain('shows it to you to approve');
    await submitForm();
    expect((connectSmtp.mock.calls.at(-1) as unknown[])[0]).not.toHaveProperty('allowInsecureTLS');
  });

  // CASA 4.1.2. Breaks: "Verify" on a self-signed sending server can never
  // ask (the form does not arm main's question), or an OAuth form arms it.
  it('arms main\'s certificate question for SMTP when the user verifies, and never for OAuth', async () => {
    const review = vi.fn(async () => ({ success: true, data: { armed: true } }));
    (window.electronAPI as unknown as { certificates: unknown }).certificates = { review };
    Object.assign(state, { activeAccountId: 'acct-a', smtpConfig: { host: 'smtp.x.com', port: 465, secure: true, username: 'me@x.com' } });
    mounted = render(<SmtpConfigForm onVerified={vi.fn()} />);
    typeInto(mounted.find('input[type="password"]'), 'pw');
    await submitForm();
    expect(review).toHaveBeenCalledWith('acct-a', 'smtp');
    expect(review.mock.invocationCallOrder[0]).toBeLessThan(connectSmtp.mock.invocationCallOrder.at(-1)!);
    mounted.unmount();
    review.mockClear();
    state.imapConfig = { host: 'imap.gmail.com', username: 'me@gmail.com', authMethod: 'oauth2', oauthProvider: 'gmail' };
    mounted = render(<SmtpConfigForm onVerified={vi.fn()} />);
    await submitForm();
    expect(review).not.toHaveBeenCalled();
  });
});

describe('ConnectionDialog (re-auth)', () => {
  const connect = vi.fn(async () => {});
  beforeEach(() => { connect.mockClear(); Object.assign(state, { connect, accounts: [], activeAccountId: null }); });

  // Breaks: re-entering a password turns a STARTTLS or None account into
  // implicit TLS on its old port (it sent `secure: true`), so it cannot
  // reconnect. Changed deliberately (certificate pinning, CASA 4.1.2): this
  // used to also keep the "allow self-signed" choice; the switch is retired, so
  // the re-auth no longer sends it (main applies an approved certificate itself).
  it('keeps the account\'s connection security, and drops the retired self-signed switch', async () => {
    state.imapConfig = { host: 'mail.x.com', port: 143, username: 'me@x.com', secure: false, security: 'none', allowInsecureTLS: true };
    mounted = render(<ConnectionDialog />);
    typeInto(mounted.find('input[type="password"]'), 'new-pw');
    await submitForm();
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ host: 'mail.x.com', port: 143, security: 'none', secure: false }));
    expect((connect.mock.calls.at(-1) as unknown[])[0]).not.toHaveProperty('allowInsecureTLS');
  });

  // CASA 4.1.2. Breaks: re-entering the password for a self-signed account can
  // never ask about its certificate, or arms an id the connect does not run as.
  it('arms main\'s certificate question for the account the connect runs as', async () => {
    const review = vi.fn(async () => ({ success: true, data: { armed: true } }));
    (window.electronAPI as unknown as { certificates: unknown }).certificates = { review };
    state.accounts = [{ id: 'acct-existing', email: 'me@x.com', imapConfig: { host: 'mail.x.com' } }];
    state.imapConfig = { host: 'mail.x.com', port: 993, username: 'me@x.com', secure: true };
    mounted = render(<ConnectionDialog />);
    typeInto(mounted.find('input[type="password"]'), 'new-pw');
    await submitForm();
    expect(review).toHaveBeenCalledWith('acct-existing', 'imap');
    expect(review.mock.invocationCallOrder[0]).toBeLessThan(connect.mock.invocationCallOrder.at(-1)!);
  });

  it('resolves a legacy account from `secure`', async () => {
    state.imapConfig = { host: 'imap.x.com', port: 993, username: 'me@x.com', secure: true };
    mounted = render(<ConnectionDialog />);
    typeInto(mounted.find('input[type="password"]'), 'new-pw');
    await submitForm();
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ security: 'ssl', secure: true }));
  });

  // 1.5.3. Breaks: re-authenticating with an edited server or user connects
  // the open mailbox to it and saves the account again under a NEW id (a
  // second account with an empty database after restart), or the dialog no
  // longer reconnects the account it was opened for.
  it('keeps the active account\'s user and server, and reconnects as its own id', async () => {
    const review = vi.fn(async () => ({ success: true, data: { armed: true } }));
    (window.electronAPI as unknown as { certificates: unknown }).certificates = { review };
    const me = { id: 'acct-me', email: 'me@x.com', imapConfig: { host: 'mail.x.com', port: 143, username: 'me@x.com', security: 'starttls' } };
    Object.assign(state, { accounts: [me], activeAccountId: me.id, imapConfig: null });
    mounted = render(<ConnectionDialog />);

    expect((mounted.byLabel('IMAP Server') as HTMLInputElement).readOnly).toBe(true);
    expect((mounted.byLabel('IMAP Server') as HTMLInputElement).value).toBe('mail.x.com');
    expect((mounted.byLabel('Email / Username') as HTMLInputElement).readOnly).toBe(true);
    expect(text()).toContain(SERVER_FIXED_HINT);

    typeInto(mounted.find('input[type="password"]'), 'new pw');
    await submitForm();
    expect(connect).toHaveBeenCalledWith(
      expect.objectContaining({ host: 'mail.x.com', port: 143, username: 'me@x.com', password: 'newpw', security: 'starttls' }),
      { accountId: 'acct-me' },
    );
    expect(review).toHaveBeenCalledWith('acct-me', 'imap');
  });

  // Breaks: a live config that names another server than the account's record
  // (a stale one) is sent anyway.
  it('refuses, before connecting, a server that is not the active account\'s', async () => {
    const me = { id: 'acct-me', email: 'me@x.com', imapConfig: { host: 'mail.x.com', port: 993, username: 'me@x.com' } };
    Object.assign(state, { accounts: [me], activeAccountId: me.id, imapConfig: { host: 'imap.elsewhere.example', port: 993, username: 'me@x.com' } });
    mounted = render(<ConnectionDialog />);
    typeInto(mounted.find('input[type="password"]'), 'pw');
    await submitForm();
    expect(connect).not.toHaveBeenCalled();
    expect(text()).toContain(SERVER_CHANGE_REFUSAL);
  });
});

describe('ConnectionSecurityBanner', () => {
  // Breaks: a refused STARTTLS leaves the user with "Disconnected" and no idea
  // why, or the banner lingers after the account reconnects.
  it('explains a refused STARTTLS and links to account settings until it connects', () => {
    const onFix = vi.fn();
    Object.assign(state, { connectionSecurityIssue: 'The incoming mail server x did not agree to encrypt this session (STARTTLS).', connected: false });
    mounted = render(<ConnectionSecurityBanner onFix={onFix} />);
    expect(text()).toContain('the mail server would not use encryption');
    expect(text()).toContain('did not agree to encrypt');
    fire([...mounted.container.querySelectorAll('button')].find((b) => b.textContent?.includes('Account settings'))!, 'click');
    expect(onFix).toHaveBeenCalledOnce();

    state.connected = true;
    mounted.rerender(<ConnectionSecurityBanner onFix={onFix} />);
    expect(text()).toBe('');
  });

  it('shows nothing without an issue', () => {
    Object.assign(state, { connectionSecurityIssue: null, smtpSecurityIssue: null, connected: false });
    mounted = render(<ConnectionSecurityBanner onFix={vi.fn()} />);
    expect(text()).toBe('');
  });

  // The sending server refused STARTTLS. Every caller but the settings form
  // swallows that error. Breaks: mail waits in the Outbox forever while the
  // account looks fine.
  it('explains a refused sending server even while incoming mail is connected', () => {
    Object.assign(state, { connectionSecurityIssue: null, smtpSecurityIssue: 'The outgoing mail server smtp.x did not agree to encrypt this session (STARTTLS).', connected: true });
    mounted = render(<ConnectionSecurityBanner onFix={vi.fn()} />);
    expect(text()).toContain("Can't send: the outgoing mail server would not use encryption.");
    expect(text()).toContain('smtp.x did not agree');
    expect(text()).toContain('wait in the Outbox');

    state.smtpSecurityIssue = null;
    mounted.rerender(<ConnectionSecurityBanner onFix={vi.fn()} />);
    expect(text()).toBe('');
  });

  it('leads with the incoming refusal and mentions sending when both are refused', () => {
    Object.assign(state, { connectionSecurityIssue: 'The incoming mail server x did not agree.', smtpSecurityIssue: 'The outgoing mail server y did not agree.', connected: false });
    mounted = render(<ConnectionSecurityBanner onFix={vi.fn()} />);
    expect(text()).toContain('Not connected: the mail server would not use encryption.');
    expect(text()).toContain('Sending is refused the same way.');
  });

  // CASA 4.1.2. Breaks: an untrusted certificate is headlined as "would not use
  // encryption" — sending the user to the wrong setting (None).
  it('headlines an untrusted certificate as such, for either server', () => {
    Object.assign(state, {
      connectionSecurityIssue: 'The incoming mail server x:993 presented a certificate Sarv Inbox does not trust …',
      connectionSecurityCode: 'CERTIFICATE_UNTRUSTED',
      smtpSecurityIssue: null,
      connected: false,
    });
    mounted = render(<ConnectionSecurityBanner onFix={vi.fn()} />);
    expect(text()).toContain("Not connected: the mail server's certificate is not trusted.");
    expect(text()).not.toContain('would not use encryption');
    mounted.unmount();
    Object.assign(state, { connectionSecurityIssue: null, smtpSecurityIssue: 'The outgoing mail server y:465 presented a certificate …', smtpSecurityCode: 'CERTIFICATE_UNTRUSTED', connected: true });
    mounted = render(<ConnectionSecurityBanner onFix={vi.fn()} />);
    expect(text()).toContain("Can't send: the outgoing mail server's certificate is not trusted.");
  });

  // CASA 4.1.2 (1.5.3). Breaks: a refused None for a remote server is
  // headlined as "would not use encryption" or a certificate problem — sending
  // the user to the wrong setting.
  it('headlines a refused None for a remote server as such, for either server', () => {
    const PLAIN = "Sarv Inbox connects to remote mail servers only over SSL/TLS or STARTTLS. Choose one of those in the account's server settings.";
    Object.assign(state, { connectionSecurityIssue: PLAIN, connectionSecurityCode: 'PLAINTEXT_NOT_ALLOWED', smtpSecurityIssue: null, connected: false });
    mounted = render(<ConnectionSecurityBanner onFix={vi.fn()} />);
    expect(text()).toContain('Not connected: this account is set to connect without encryption.');
    expect(text()).toContain(PLAIN);
    expect(text()).not.toContain('would not use encryption');
    mounted.unmount();
    Object.assign(state, { connectionSecurityIssue: null, smtpSecurityIssue: PLAIN, smtpSecurityCode: 'PLAINTEXT_NOT_ALLOWED', connected: true });
    mounted = render(<ConnectionSecurityBanner onFix={vi.fn()} />);
    expect(text()).toContain("Can't send: the outgoing mail server is set to connect without encryption.");
  });

  // Breaks: two different refusals on the two servers read as "the same way".
  it('spells out a sending refusal of a different kind', () => {
    Object.assign(state, {
      connectionSecurityIssue: 'incoming would not encrypt', connectionSecurityCode: 'STARTTLS_UNAVAILABLE',
      smtpSecurityIssue: 'outgoing certificate not approved', smtpSecurityCode: 'CERTIFICATE_UNTRUSTED', connected: false,
    });
    mounted = render(<ConnectionSecurityBanner onFix={vi.fn()} />);
    expect(text()).toContain('outgoing certificate not approved');
    expect(text()).not.toContain('Sending is refused the same way.');
  });

  // Breaks: dismissing one refusal hides a later, different one.
  it('comes back for a new refusal after being dismissed', () => {
    Object.assign(state, { connectionSecurityIssue: 'The incoming mail server x did not agree.', smtpSecurityIssue: null, connected: false });
    mounted = render(<ConnectionSecurityBanner onFix={vi.fn()} />);
    fire(mounted.container.querySelector('button[aria-label^="Dismiss"], button[title^="Dismiss"]') ?? [...mounted.container.querySelectorAll('button')].find((b) => !b.textContent?.includes('Account settings'))!, 'click');
    expect(text()).toBe('');
    state.smtpSecurityIssue = 'The outgoing mail server y did not agree.';
    mounted.rerender(<ConnectionSecurityBanner onFix={vi.fn()} />);
    expect(text()).toContain('Not connected');
  });
});

describe('an account not on screen that cannot connect securely (1.5.3)', () => {
  const accounts = [{ id: 'acct-a', email: 'a@x.com' }, { id: 'acct-b', email: 'b@y.com' }, { id: 'acct-c', email: 'c@z.com' }];
  const show = (marks: Record<string, string>, extra: Record<string, unknown> = {}) =>
    Object.assign(state, { accounts, activeAccountId: 'acct-a', accountUnread: {}, selectAccount: vi.fn(), backgroundSecurityRefusals: marks, ...extra });
  const settingsButton = () => [...mounted!.container.querySelectorAll('button')].find((b) => b.textContent?.includes('Account settings'))!;
  const dismissButton = () => [...mounted!.container.querySelectorAll('button')].find((b) => b !== settingsButton())!;

  // THE review finding. Breaks: nothing on screen says why the other account
  // stopped receiving mail until the user switches to it — or the notice
  // cannot take them to where it is fixed.
  it('names the account and why, and links to Settings → Accounts', () => {
    const onFix = vi.fn();
    show({ 'acct-b': 'PLAINTEXT_NOT_ALLOWED' });
    mounted = render(<BackgroundSecurityBanner onFix={onFix} />);
    expect(text()).toContain("b@y.com isn't receiving mail: it is set to connect without encryption.");
    expect(text()).toContain('Its existing mail is still available.');
    fire(settingsButton(), 'click');
    expect(onFix).toHaveBeenCalledOnce();
  });

  // Breaks: the account on screen is noticed twice (ConnectionSecurityBanner
  // already speaks for it), or a removed account's mark is shown.
  it('says nothing for the account on screen or an account that is gone', () => {
    show({ 'acct-a': 'CERTIFICATE_UNTRUSTED', 'acct-gone': 'PLAINTEXT_NOT_ALLOWED' });
    mounted = render(<BackgroundSecurityBanner onFix={vi.fn()} />);
    expect(text()).toBe('');
  });

  // Breaks: dismissing hides the notice for good, so a second account that
  // starts failing later is never mentioned.
  it('stays dismissed for the same accounts, and comes back when another is refused', () => {
    show({ 'acct-b': 'STARTTLS_UNAVAILABLE' });
    mounted = render(<BackgroundSecurityBanner onFix={vi.fn()} />);
    fire(dismissButton(), 'click');
    expect(text()).toBe('');
    mounted.rerender(<BackgroundSecurityBanner onFix={vi.fn()} />);
    expect(text()).toBe('');
    state.backgroundSecurityRefusals = { 'acct-b': 'STARTTLS_UNAVAILABLE', 'acct-c': 'CERTIFICATE_UNTRUSTED' };
    mounted.rerender(<BackgroundSecurityBanner onFix={vi.fn()} />);
    expect(text()).toContain("2 accounts aren't receiving mail because they can't connect securely: b@y.com, c@z.com.");
    expect(text()).toContain('Their existing mail is still available.');
  });

  // Breaks: the switcher shows only "unread mail" for an account that is
  // receiving none, or its mark has no tooltip (CLAUDE.md: every icon-only
  // control) saying why and where to fix it.
  it('marks the account in the switcher, with a tooltip, ahead of unread mail', async () => {
    show({ 'acct-b': 'CERTIFICATE_UNTRUSTED' }, { accountUnread: { 'acct-c': 2 } });
    mounted = render(<AccountSwitcher />);
    // Collapsed: the security mark outranks "unread mail in another account".
    expect(mounted.find('[aria-label="An account can\'t connect securely"]')).not.toBeNull();
    expect(mounted.find('[aria-label="Unread mail in another account"]')).toBeNull();
    fire(mounted.find('button')!, 'click');
    const mark = mounted.find('[aria-label="Can\'t connect securely"]')!;
    expect(mark).not.toBeNull();
    expect(mark.closest('button')!.textContent).toContain('b@y.com');
    expect(mounted.container.querySelectorAll('[aria-label="Can\'t connect securely"]')).toHaveLength(1);
    vi.useFakeTimers();
    try {
      await actAsync(async () => { mark.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
      await actAsync(async () => { vi.advanceTimersByTime(100); });
    } finally { vi.useRealTimers(); }
    expect(document.body.textContent).toContain("Not receiving mail: its mail server's certificate is not trusted. Open Settings → Accounts to change how it connects.");
  });

  // Breaks: the account on screen carries the mark as well as its banner.
  it('never marks the account on screen', () => {
    show({ 'acct-a': 'PLAINTEXT_NOT_ALLOWED' });
    mounted = render(<AccountSwitcher />);
    expect(mounted.find('[aria-label="An account can\'t connect securely"]')).toBeNull();
    fire(mounted.find('button')!, 'click');
    expect(mounted.find('[aria-label="Can\'t connect securely"]')).toBeNull();
  });
});
