// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountSwitcher } from '../../../../src/components/AccountSwitcher';
import { BackgroundSecurityBanner } from '../../../../src/components/BackgroundSecurityBanner';
import { ConnectionDialog } from '../../../../src/components/ConnectionDialog';
import { ConnectionSecurityBanner } from '../../../../src/components/ConnectionSecurityBanner';
import { ConnectionSecuritySelect } from '../../../../src/components/ConnectionSecuritySelect';
import { SmtpConfigForm } from '../../../../src/components/SmtpConfigForm';
import { useActiveSignInRefusal } from '../../../../src/hooks/useRefusedAccounts';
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
  useEmailStore: Object.assign(
    (select?: (s: Record<string, unknown>) => unknown) => (select ? select(state) : state),
    { getState: () => state },
  ),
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
    mounted = render(<ConnectionSecuritySelect server="imap" host="mail.x.com" port="993" value="ssl" onChange={onChange} />);
    setSelect(mounted.byLabel('Incoming connection security'), 'starttls');
    expect(onChange).toHaveBeenLastCalledWith('starttls', '143');
    mounted.rerender(<ConnectionSecuritySelect server="smtp" host="127.0.0.1" port="" value="ssl" onChange={onChange} />);
    setSelect(mounted.byLabel('Sending connection security'), 'none');
    expect(onChange).toHaveBeenLastCalledWith('none', '25');
  });

  // Breaks: choosing another security throws away a port the user typed, and
  // the connect goes to a port their server does not use.
  it('keeps a port the user typed', () => {
    const onChange = vi.fn();
    mounted = render(<ConnectionSecuritySelect server="imap" host="mail.x.com" port="10143" value="ssl" onChange={onChange} />);
    setSelect(mounted.byLabel('Incoming connection security'), 'starttls');
    expect(onChange).toHaveBeenLastCalledWith('starttls', '10143');
  });

  // Breaks: None is picked without being told the password can go unencrypted.
  it('says what None means, and only for None', () => {
    mounted = render(<ConnectionSecuritySelect server="imap" host="127.0.0.1" port="" value="starttls" onChange={vi.fn()} />);
    expect(text()).not.toContain('sent unencrypted');
    mounted.rerender(<ConnectionSecuritySelect server="imap" host="127.0.0.1" port="" value="none" onChange={vi.fn()} />);
    expect(text()).toContain('Your password and mail are sent unencrypted unless the server offers encryption');
    expect(text()).toContain('allowed only for a mail server on this computer');
  });

  // CASA 4.1.2 (1.5.3). Breaks: None can be chosen for a remote server (main
  // then refuses every connect), or a local bridge cannot choose it at all.
  it('offers None only for a server on this computer', () => {
    const noneOption = () => mounted!.find('option[value="none"]') as HTMLOptionElement;
    mounted = render(<ConnectionSecuritySelect server="imap" host="mail.x.com" port="" value="ssl" onChange={vi.fn()} />);
    expect(noneOption().disabled).toBe(true);
    expect(noneOption().textContent).toBe('None (only for a server on this computer)');
    for (const host of ['127.0.0.1', 'localhost', '::1', ' 127.0.0.1 ']) {
      mounted.rerender(<ConnectionSecuritySelect server="imap" host={host} port="" value="ssl" onChange={vi.fn()} />);
      expect(noneOption().disabled, host).toBe(false);
      expect(noneOption().textContent, host).toBe('None (not recommended)');
    }
    for (const host of ['localhost.evil.example', '127.0.0.2', '']) {
      mounted.rerender(<ConnectionSecuritySelect server="smtp" host={host} port="" value="ssl" onChange={vi.fn()} />);
      expect(noneOption().disabled, host).toBe(true);
    }
  });

  // A saved account from before 1.5.3 (or a host just changed away from this
  // computer). Breaks: the form shows None as if it will work, so the refusal
  // only appears after Save; or the warning for a local server is shown instead.
  it('says why a saved None for a remote server will not connect', () => {
    mounted = render(<ConnectionSecuritySelect server="smtp" host="smtp.x.com" port="" value="none" onChange={vi.fn()} />);
    expect(mounted.find('[role="alert"]')?.textContent).toBe(
      "Sarv Inbox connects to remote mail servers only over SSL/TLS or STARTTLS. Choose one of those in the account's server settings.",
    );
    expect(text()).not.toContain('sent unencrypted');
    mounted.rerender(<ConnectionSecuritySelect server="smtp" host="smtp.x.com" port="" value="starttls" onChange={vi.fn()} />);
    expect(mounted.find('[role="alert"]')).toBeNull();
  });
});

describe('SmtpConfigForm', () => {
  const connectSmtp = vi.fn(async () => {});
  beforeEach(() => {
    connectSmtp.mockClear();
    Object.assign(state, { imapConfig: { host: 'imap.x.com', username: 'me@x.com' }, connectSmtp, markSmtpConfigured: vi.fn(), activeAccountId: 'acct-1', accounts: [] });
  });

  // Breaks: sending settings typed in the setup, whose check failed, are lost:
  // "Set up sending" starts from a guess again.
  it('starts from the settings the setup tried, when none have worked yet', () => {
    state.smtpConfig = null;
    state.accounts = [{ id: 'acct-1', smtpDraft: { host: 'smtp.typed.test', port: 10587, secure: false, security: 'starttls', username: 'me@x.com' } }];
    mounted = render(<SmtpConfigForm onVerified={vi.fn()} />);
    expect(mounted.all('input').map((input) => (input as HTMLInputElement).value)).toEqual(expect.arrayContaining(['smtp.typed.test', '10587']));
    expect((mounted.byLabel('Sending connection security') as HTMLSelectElement).value).toBe('starttls');
  });

  // The window is closed while the check runs, and "Set up sending" is open for
  // another account when it ends. Breaks: that window closes and what is typed in
  // it is lost, or its account is marked as able to send with someone else's
  // settings (which account a finished check marks is connectSmtp's to say).
  it('closes nothing once it is gone itself', async () => {
    state.smtpConfig = { host: 'smtp.x.com', port: 465, secure: true, username: 'me@x.com' };
    const onVerified = vi.fn();
    let finish!: () => void;
    connectSmtp.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    mounted = render(<SmtpConfigForm onVerified={onVerified} />);
    await submitForm();
    mounted.unmount();
    finish();
    await settle();
    expect(onVerified).not.toHaveBeenCalled();
    expect(state.markSmtpConfigured).not.toHaveBeenCalled();
    // One that is still there closes.
    mounted = render(<SmtpConfigForm onVerified={onVerified} />);
    await submitForm();
    expect(onVerified).toHaveBeenCalledOnce();
  });

  // Another account comes on screen (a notification is clicked) while the form
  // is open. Breaks: the server, name and password typed for the first account
  // are saved for the second one, whose mail then leaves through them.
  it('starts over when another account comes on screen', async () => {
    state.smtpConfig = null;
    mounted = render(<SmtpConfigForm onVerified={vi.fn()} />);
    const server = () => mounted!.find('input[placeholder="smtp.sarv.com"]') as HTMLInputElement;
    typeInto(server(), 'smtp.typed.test');
    typeInto(mounted.find('input[type="password"]'), 'pw-of-the-first');
    mounted.rerender(<SmtpConfigForm onVerified={vi.fn()} />);
    expect(server().value).toBe('smtp.typed.test');
    Object.assign(state, { activeAccountId: 'acct-2', imapConfig: { host: 'imap.y.com', username: 'you@y.com' } });
    mounted.rerender(<SmtpConfigForm onVerified={vi.fn()} />);
    await settle();
    expect(server().value).toBe('smtp.y.com');
    expect((mounted.find('input[type="password"]') as HTMLInputElement).value).toBe('');
    // One account that only gets its name later is the same account.
    const { accountIdFor } = await import('../../../../src/store/helpers');
    state.activeAccountId = null;
    mounted.rerender(<SmtpConfigForm onVerified={vi.fn()} />);
    typeInto(server(), 'smtp.typed.test');
    state.activeAccountId = accountIdFor('you@y.com', 'imap.y.com');
    mounted.rerender(<SmtpConfigForm onVerified={vi.fn()} />);
    expect(server().value).toBe('smtp.typed.test');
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

  const verifyButton = () => mounted!.all('button').find((b) => b.textContent === 'Verify & Continue') as HTMLButtonElement;
  const passwordSaved = (saved: boolean) => {
    (window.electronAPI.secureCreds.hasPassword as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ success: true, data: saved });
  };

  // Breaks: the form says "leave blank to keep it" and then cannot be saved
  // until the password is typed again.
  it('can be saved without the password when one is saved for this server', async () => {
    passwordSaved(true);
    state.smtpConfig = { host: 'smtp.x.com', port: 465, secure: true, username: 'me@x.com' };
    mounted = render(<SmtpConfigForm onVerified={vi.fn()} />);
    await settle();
    expect(text()).toContain('leave blank to keep it');
    expect(verifyButton().disabled).toBe(false);
    typeInto(mounted.find('input[type="number"]'), '10465');
    setSelect(mounted.byLabel('Sending connection security'), 'starttls');
    await submitForm();
    // Without a password main uses the saved one; the typed port is kept.
    expect(connectSmtp).toHaveBeenCalledWith(expect.objectContaining({ host: 'smtp.x.com', port: 10_465, security: 'starttls', password: '' }));
  });

  // Breaks: with another server the form offers to keep a password main will
  // not send there, so Verify fails without the user knowing why.
  it('asks for the password when the server is another one, and says why', async () => {
    passwordSaved(true);
    state.smtpConfig = { host: 'smtp.x.com', port: 465, secure: true, username: 'me@x.com' };
    mounted = render(<SmtpConfigForm onVerified={vi.fn()} />);
    await settle();
    typeInto(mounted.find('input[placeholder="smtp.sarv.com"]'), 'smtp.other.example');
    expect(text()).toContain('The saved password is for smtp.x.com. Enter the password for this server.');
    expect(text()).not.toContain('leave blank to keep it');
    expect((mounted.find('input[type="password"]') as HTMLInputElement).required).toBe(true);
    expect(verifyButton().disabled).toBe(true);
    typeInto(mounted.find('input[type="password"]'), 'pw');
    expect(verifyButton().disabled).toBe(false);
    // Upper case and spaces do not make it another server.
    typeInto(mounted.find('input[type="password"]'), '');
    typeInto(mounted.find('input[placeholder="smtp.sarv.com"]'), ' SMTP.X.com');
    expect(verifyButton().disabled).toBe(false);
  });

  // Sending was removed and is set up again: its password is still saved, and no
  // server is on record. Breaks: the form says the password is for another
  // server, although it was saved for the very one it shows.
  it('claims nothing about the saved password while no server is on record', async () => {
    passwordSaved(true);
    state.smtpConfig = null;
    mounted = render(<SmtpConfigForm onVerified={vi.fn()} />);
    await settle();
    expect(text()).toContain('Enter the password for this server.');
    expect(text()).not.toContain('The saved password is for');
    expect(text()).not.toContain('another server');
    expect(text()).not.toContain('leave blank to keep it');
    expect(verifyButton().disabled).toBe(true);
  });

  // Breaks: a first setup can be submitted without any password.
  it('still needs a password when none is saved', async () => {
    state.smtpConfig = { host: 'smtp.x.com', port: 465, secure: true, username: 'me@x.com' };
    mounted = render(<SmtpConfigForm onVerified={vi.fn()} />);
    await settle();
    expect(verifyButton().disabled).toBe(true);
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

// The server did not accept the sign-in of an account not on screen (its password
// was changed elsewhere, or access was taken back). What breaks: its mail stops
// with nothing on screen, or an account that signs in through the browser is
// sent to a password form.
describe('an account not on screen whose sign-in was refused', () => {
  const accounts = [
    { id: 'acct-a', email: 'a@x.com', imapConfig: { authMethod: 'password' } },
    { id: 'acct-p', email: 'p@y.com', imapConfig: { authMethod: 'password' } },
    { id: 'acct-g', email: 'g@z.com', imapConfig: { authMethod: 'oauth2', oauthProvider: 'gmail', username: 'g@z.com' } },
  ];
  const startFlow = vi.fn();
  const cancel = vi.fn(async () => ({ success: true }));
  const show = (marks: Record<string, string>, extra: Record<string, unknown> = {}) =>
    Object.assign(state, {
      accounts, activeAccountId: 'acct-a', accountUnread: {}, needsReauth: false, connected: true,
      selectAccount: vi.fn(), connect: vi.fn(async () => {}), runBackgroundSyncCycle: vi.fn(async () => {}),
      backgroundSecurityRefusals: marks, ...extra,
    });
  const button = (label: string) => mounted!.all('button').find((b) => b.textContent?.trim() === label) ?? null;
  const expired = (sessions: unknown[]) => {
    Object.assign((window as any).electronAPI, { oauth: { startFlow, cancel, listReauthRequired: async () => ({ success: true, data: sessions }) } });
  };
  beforeEach(() => { startFlow.mockReset(); cancel.mockClear(); expired([]); });

  it('says "Password rejected" in the switcher and the banner', async () => {
    show({ 'acct-p': 'AUTH_REFUSED' });
    mounted = render(<><AccountSwitcher /><BackgroundSecurityBanner onFix={vi.fn()} /></>);
    await settle();
    expect(text()).toContain('Password rejected for p@y.com');
    expect(button('Sign in again')).toBeNull();
    expect(mounted.byLabel("Password rejected: an account isn't receiving mail")).not.toBeNull();
    fire(mounted.find('button')!, 'click');
    const mark = mounted.byLabel('Password rejected')!;
    expect(mark.closest('button')!.textContent).toContain('p@y.com');
    expect(mark.closest('button')!.textContent).toContain('Password rejected');
  });

  // The switcher's list is where the user looks when mail stopped.
  it('marks the account on screen in the list too, never on the closed switcher', () => {
    show({}, { needsReauth: true, connected: false });
    mounted = render(<AccountSwitcher />);
    expect(mounted.byLabel("Password rejected: an account isn't receiving mail")).toBeNull();
    fire(mounted.find('button')!, 'click');
    expect(mounted.byLabel('Password rejected')!.closest('button')!.textContent).toContain('a@x.com');
  });

  // The bar at the foot of the folder list. Breaks: it says "Disconnected", as if
  // the server were down, while the password is what has to change.
  it('names the refused sign-in of the account on screen for the connection bar', () => {
    const Label = () => <>{String(useActiveSignInRefusal())}</>;
    show({}, { needsReauth: true, connected: false });
    mounted = render(<Label />);
    expect(text()).toBe('Password rejected');
    Object.assign(state, { activeAccountId: 'acct-g' });
    mounted.rerender(<Label key="browser" />);
    expect(text()).toBe('Sign in again');
    Object.assign(state, { connected: true });
    mounted.rerender(<Label key="connected" />);
    expect(text()).toBe('null');
  });

  it('offers a browser account its own sign-in, then checks its mail at once', async () => {
    startFlow.mockResolvedValue({ success: true, data: { email: 'G@z.com', provider: 'gmail' } });
    show({ 'acct-g': 'AUTH_REFUSED' });
    mounted = render(<BackgroundSecurityBanner onFix={vi.fn()} />);
    await settle();
    expect(text()).toContain('Sign in again to g@z.com');
    expect(text().toLowerCase()).not.toContain('password');
    fire(button('Sign in again')!, 'click');
    await settle();
    expect(startFlow).toHaveBeenCalledExactlyOnceWith('gmail');
    expect(state.runBackgroundSyncCycle).toHaveBeenCalledOnce();
    expect(state.connect).not.toHaveBeenCalled(); // it would fill the account on screen
  });

  // Breaks: signing in as somebody else reads as a fix, and this account stays silent.
  it.each([
    ['another address', { success: true, data: { email: 'other@z.com', provider: 'gmail' } }, 'Sign in as g@z.com'],
    ['a failed sign-in', { success: false, error: 'The sign-in was not finished.' }, 'The sign-in was not finished.'],
    ['a failure with no sentence', { success: false }, 'The sign-in did not finish'],
  ])('keeps asking after %s', async (_name, answer, sentence) => {
    startFlow.mockResolvedValue(answer);
    show({ 'acct-g': 'AUTH_REFUSED' });
    mounted = render(<BackgroundSecurityBanner onFix={vi.fn()} />);
    await settle();
    fire(button('Sign in again')!, 'click');
    await settle();
    expect(text()).toContain(sentence);
    expect(state.runBackgroundSyncCycle).not.toHaveBeenCalled();
  });

  // Breaks: closing the browser tab leaves "Opening…" with no way back.
  it('can give up on a sign-in that never answers', async () => {
    startFlow.mockReturnValue(new Promise(() => {}));
    show({ 'acct-g': 'AUTH_REFUSED' });
    mounted = render(<BackgroundSecurityBanner onFix={vi.fn()} />);
    await settle();
    fire(button('Sign in again')!, 'click');
    await settle();
    expect(button('Opening…')).not.toBeNull();
    fire(mounted.byLabel('Cancel sign-in')!, 'click');
    expect(button('Sign in again')).not.toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
  });

  // Breaks: an expired session shows two red banners for one account, and the
  // second one is not the one that fixes it.
  it('leaves an expired browser session to its own banner', async () => {
    expired([{ provider: 'gmail', email: 'g@z.com', reason: 'x', since: '2026-01-01T00:00:00Z' }]);
    show({ 'acct-g': 'AUTH_REFUSED' });
    mounted = render(<BackgroundSecurityBanner onFix={vi.fn()} />);
    await settle();
    expect(text()).toBe('');
  });

  // Breaks: a banner dismissed once hides the same account's next refusal, weeks later.
  it('comes back for an account that worked again in between', async () => {
    show({ 'acct-p': 'AUTH_REFUSED' });
    mounted = render(<BackgroundSecurityBanner onFix={vi.fn()} />);
    await settle();
    fire(mounted.all('button').find((b) => !b.textContent?.includes('Account settings'))!, 'click');
    expect(text()).toBe('');
    state.backgroundSecurityRefusals = {};
    mounted.rerender(<BackgroundSecurityBanner onFix={vi.fn()} />);
    state.backgroundSecurityRefusals = { 'acct-p': 'AUTH_REFUSED' };
    mounted.rerender(<BackgroundSecurityBanner onFix={vi.fn()} />);
    expect(text()).toContain('Password rejected for p@y.com');
  });
});
