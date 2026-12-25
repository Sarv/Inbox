// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountsToAddBanner } from '../../../../src/components/AccountsToAddBanner';
import { AccountSwitcher } from '../../../../src/components/AccountSwitcher';
import { AddAccountModal } from '../../../../src/components/AddAccountModal';
import { NoAccountEmptyState } from '../../../../src/components/NoAccountEmptyState';
import { AccountsToAdd } from '../../../../src/components/settings/AccountsToAdd';
import { SmtpNotConfiguredBanner } from '../../../../src/components/SmtpNotConfiguredBanner';
import { useConfirmStore } from '../../../../src/store/confirm-service';
import { useEmailStore } from '../../../../src/store/email-store';
import type { StoredAccount } from '../../../../src/store/types';
import { setQuietElectronAPI } from '../../../helpers/mail-window';
import { act, cleanup, fire, render, settle, type Mounted } from '../../../helpers/render';

/**
 * Every place that shows an account the app lost with its saved data (LT-007),
 * or that there is no account at all, with the real store and form.
 *
 * What breaks if this file goes red: an account is gone and nothing says so, or
 * there is no way to have it back but to type its servers again.
 */
const lost = (name: string, over: Partial<StoredAccount> = {}): StoredAccount => ({
  id: `id-${name}`, email: `${name}@acme.example`, smtpConfigured: true,
  imapConfig: { host: `imap.${name}.example`, port: 1143, username: `${name}-login`, security: 'starttls', authMethod: 'password' },
  smtpConfig: { host: `smtp.${name}.example`, port: 2587, username: `${name}-login`, security: 'starttls', secure: false } as never,
  ...over,
});
const fresh = { ...useEmailStore.getState() };
let opened: [string, unknown][];
let view: Mounted;
const note = (event: Event) => { opened.push([event.type, (event as CustomEvent).detail]); };
const EVENTS = ['sarvinbox:add-account', 'sarvinbox:open-settings', 'sarvinbox:open-smtp-setup'];
const have = (accountsToAdd: StoredAccount[], over: Record<string, unknown> = {}) => act(() => useEmailStore.setState({ ...fresh, accountsToAdd, ...over } as never, true));
const button = (text: string) => view.all('button').find((one) => one.textContent?.includes(text) || one.getAttribute('aria-label') === text) ?? null;
const press = async (text: string) => { fire(button(text), 'click'); await settle(); };

beforeEach(() => {
  localStorage.clear();
  opened = [];
  setQuietElectronAPI({});
  for (const name of EVENTS) document.addEventListener(name, note);
});
afterEach(() => {
  cleanup();
  for (const name of EVENTS) document.removeEventListener(name, note);
  act(() => useEmailStore.setState(fresh, true));
  useConfirmStore.setState({ current: null });
});

describe('the banner', () => {
  // Breaks: the mail of a lost account just does not arrive any more, without a word.
  it('names the one that is gone and opens its form', async () => {
    have([lost('asha')]);
    view = render(<AccountsToAddBanner />);
    expect(view.container.textContent).toContain('asha@acme.example is no longer set up in Sarv Inbox. Add it again to receive and send mail; its mail on this computer comes back.');
    await press('Add this account again');
    expect(opened).toEqual([['sarvinbox:add-account', { accountId: 'id-asha' }]]);
  });

  it('names several and opens the list of them', async () => {
    have([lost('asha'), lost('club')]);
    view = render(<AccountsToAddBanner />);
    expect(view.container.textContent).toContain('asha@acme.example, club@acme.example are no longer set up');
    await press('Add them again');
    expect(opened).toEqual([['sarvinbox:open-settings', { tab: 'accounts' }]]);
  });

  // Breaks: it cannot be put away, or once it is, the next lost account is not told.
  it('is gone when dismissed, until another account is lost', async () => {
    have([lost('asha')]);
    view = render(<AccountsToAddBanner />);
    fire(view.all('button').find((one) => one.textContent === '')!, 'click');
    expect(view.container.textContent).toBe('');
    have([lost('asha'), lost('club')]);
    expect(view.container.textContent).toContain('club@acme.example');
  });

  it('is not there while no account is lost', () => {
    have([]);
    view = render(<AccountsToAddBanner />);
    expect(view.container.textContent).toBe('');
  });
});

describe('the account switcher', () => {
  // Breaks: a lost account can be switched to, which shows another one's mail.
  it('lists a lost account apart, to be added again', async () => {
    const selectAccount = vi.fn(async () => true);
    have([lost('asha')], { accounts: [lost('work')], activeAccountId: 'id-work', selectAccount });
    view = render(<AccountSwitcher />);
    await press('work@acme.example');
    await press('Add this account again');
    expect(opened).toEqual([['sarvinbox:add-account', { accountId: 'id-asha' }]]);
    expect(selectAccount).not.toHaveBeenCalled();
    await press('work@acme.example');
    await press('Add account');
    expect(opened.at(-1)).toEqual(['sarvinbox:add-account', { accountId: undefined }]);
  });
});

describe('a page that needs an account', () => {
  it('lists the lost ones, and says what one is for', async () => {
    have([lost('asha')]);
    view = render(<NoAccountEmptyState purpose="Contacts come from your mail." />);
    expect(view.container.textContent).toContain('No account connected');
    expect(view.container.textContent).toContain('Contacts come from your mail.');
    await press('asha@acme.example');
    await press('Add account');
    expect(opened).toEqual([['sarvinbox:add-account', { accountId: 'id-asha' }], ['sarvinbox:add-account', { accountId: undefined }]]);
  });

  // THE fault (LT-105). Breaks: with no account a composer promises that the message
  // will wait in an Outbox that does not exist, and offers to set up sending for nobody.
  it('is a composer as well', async () => {
    have([], { accounts: [], smtpConfigured: false });
    view = render(<SmtpNotConfiguredBanner />);
    expect(view.container.textContent).toContain('Add an account to send this message.');
    expect(view.container.textContent).not.toContain('Outbox');
    await press('Add account');
    expect(opened).toEqual([['sarvinbox:add-account', { accountId: undefined }]]);
    // Not even when the sending of an account removed since had worked.
    have([], { accounts: [], smtpConfigured: true });
    expect(view.container.textContent).toContain('Add an account to send this message.');
  });
  it('offers to set up sending once there is one', async () => {
    have([], { accounts: [lost('work')], smtpConfigured: false });
    view = render(<SmtpNotConfiguredBanner />);
    expect(view.container.textContent).toContain('This message will be saved to your Outbox');
    await press('Set up sending');
    expect(opened.map(([name]) => name)).toEqual(['sarvinbox:open-smtp-setup']);
    have([], { accounts: [lost('work')], smtpConfigured: true });
    expect(view.container.textContent).toBe('');
  });
});

describe('Settings, Accounts', () => {
  const remove = 'Remove asha@acme.example for good';
  const answer = async (yes: boolean) => { act(() => useConfirmStore.getState().current!.resolve(yes)); await settle(); };

  it('opens the form of the one that is chosen', async () => {
    const onAddAgain = vi.fn();
    have([lost('asha'), lost('club')]);
    view = render(<AccountsToAdd onAddAgain={onAddAgain} />);
    fire(view.all('button').filter((one) => one.textContent?.includes('Add this account again'))[1]!, 'click');
    expect(onAddAgain).toHaveBeenCalledExactlyOnceWith(lost('club'));
    have([]);
    expect(view.container.textContent).toBe('');
  });

  // Breaks: one slip of the mouse deletes the last copy of labels and drafts on this computer.
  it('asks before one is removed for good', async () => {
    const removeAccountToAdd = vi.fn(async () => {});
    have([lost('asha')], { removeAccountToAdd });
    view = render(<AccountsToAdd onAddAgain={vi.fn()} />);
    await press(remove);
    expect(removeAccountToAdd).not.toHaveBeenCalled();
    await answer(false);
    expect(removeAccountToAdd).not.toHaveBeenCalled();
    await press(remove);
    await answer(true);
    expect(removeAccountToAdd).toHaveBeenCalledExactlyOnceWith('id-asha');
  });

  // Breaks: a removal that failed looks like one that is still running, or like one that worked.
  it('says when it could not be removed, and can be asked again', async () => {
    const removeAccountToAdd = vi.fn(async () => { throw new Error('In use.'); });
    have([lost('asha')], { removeAccountToAdd });
    view = render(<AccountsToAdd onAddAgain={vi.fn()} />);
    await press(remove);
    await answer(true);
    expect(view.find('[role="alert"]')?.textContent).toBe('The account could not be removed. Try again.');
    expect((button(remove) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('the form of an account that is added again', () => {

  // THE point of LT-007. Breaks: the user has to know the servers and ports of an
  // account that worked yesterday.
  it('has its address and servers, and only the password is missing', async () => {
    have([]);
    view = render(<AddAccountModal onClose={vi.fn()} again={lost('asha')} />);
    await settle();
    expect(view.all('input, select').map((one) => (one as HTMLInputElement).value)).toEqual(expect.arrayContaining([
      'asha@acme.example', 'asha-login', 'imap.asha.example', '1143', 'smtp.asha.example', '2587', 'starttls',
    ]));
    expect((view.find('input[type="password"]') as HTMLInputElement).value).toBe('');
  });

  // Breaks: an account that signs in through the browser gets a password form that can never work.
  it('is the browser sign-in for an account that had one', async () => {
    have([]);
    view = render(<AddAccountModal onClose={vi.fn()} again={lost('asha', { imapConfig: { host: 'imap.gmail.com', port: 993, username: 'asha@acme.example', authMethod: 'oauth2', oauthProvider: 'gmail' }, smtpConfig: null })} />);
    await settle();
    expect(view.find('input[type="password"]')).toBeNull();
    expect(view.container.ownerDocument.body.textContent).toContain('Google');
  });

  it('starts at the choice of a provider for any other account', async () => {
    have([]);
    view = render(<AddAccountModal onClose={vi.fn()} />);
    await settle();
    expect(view.find('[aria-current="step"]')?.textContent).toBe('1Provider');
  });
});
