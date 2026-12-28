// @vitest-environment happy-dom
import type { IMAPConfig } from '@sarvinbox/core';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountsTab } from '../../../../../src/components/settings/AccountsTab';
import { defaultSettings } from '../../../../../src/components/settings/types';
import { holdsUnsavedText } from '../../../../../src/hooks/useUnsavedText';
import { useEmailStore } from '../../../../../src/store/email-store';
import { ALL_INBOXES } from '../../../../../src/store/inbox-scope';
import { setQuietElectronAPI } from '../../../../helpers/mail-window';
import { act, cleanup, render, settle, typeInto } from '../../../../helpers/render';

/**
 * Which mailbox Mail shows after an account was added in Settings → Accounts.
 * The real tab, dialog and store; the setup step and the network are left out.
 *
 * What breaks if this file goes red: the account just added is not on screen,
 * and the user looks for it; or All Inboxes has gone back to one Inbox.
 */
const step = vi.hoisted(() => ({ finish: () => {} }));
vi.mock('../../../../../src/components/onboarding/EmailSetupStep', () => ({
  EmailSetupStep: ({ onConnected, addAgain }: { onConnected: () => void; addAgain?: { email: string } }) => { step.finish = onConnected; return <><input aria-label="A server" /><p>{addAgain ? `again ${addAgain.email}` : 'new'}</p></>; },
}));

const account = (name: string) => ({
  id: `acct-${name}-example-test--imap-example-test`, email: `${name}@example.test`, smtpConfig: null, smtpConfigured: false,
  imapConfig: { host: 'imap.example.test', port: 993, username: `${name}@example.test`, security: 'ssl', secure: true, password: 'x' },
});
const [WORK, HOME, CLUB] = ['work', 'home', 'club'].map(account);
const S = () => useEmailStore.getState();
const fresh = { ...S() };

/** What App does: the tab is on screen until the add is reported, then Mail is, unless something typed would go. */
function Shell({ openAddAccount = true, addAgainId, onCancelled }: { openAddAccount?: boolean; addAgainId?: string; onCancelled?: () => void }) {
  const [isMail, setIsMail] = useState(false);
  if (isMail) return <p>Mail</p>;
  return (
    <>
      <button onClick={() => setIsMail(true)}>Leave</button>
      <AccountsTab settings={defaultSettings} updateSetting={vi.fn()} openAddAccount={openAddAccount} addAgainId={addAgainId} onAddAccountCancelled={onCancelled} onAddAccountConsumed={vi.fn()} onAccountAdded={() => { if (!holdsUnsavedText()) setIsMail(true); }} />
    </>
  );
}
const press = async (find: (button: HTMLButtonElement) => boolean) => {
  await act(async () => { [...document.querySelectorAll('button')].find(find)!.click(); });
  await settle();
};
const leave = () => press((button) => button.textContent === 'Leave');
const add = async () => { await act(async () => { await S().addAccount(CLUB.imapConfig as IMAPConfig, { alreadyVerified: true }); }); };
const finish = async () => { await act(async () => { step.finish(); }); await settle(); };

const open = async (view: Record<string, unknown> = {}, shell = <Shell />) => {
  useEmailStore.setState({
    ...fresh, accounts: [WORK, HOME], activeAccountId: WORK.id, imapConfig: WORK.imapConfig,
    // The store's own connect() lists the new account; the network part is left out.
    connect: async (config: unknown) => {
      useEmailStore.setState((state) => ({ connected: true, connectionStatus: 'connected', accounts: [...state.accounts, { ...CLUB, id: state.activeAccountId, imapConfig: config }] }) as never);
    },
    ...view,
  } as never, true);
  render(shell);
  await settle();
};

beforeEach(() => { localStorage.clear(); setQuietElectronAPI({ accounts: { setActive: vi.fn(async () => ({ success: true })) } }); });
afterEach(cleanup);

describe('leaving Settings after an account was added', () => {
  // THE regression: Mail opened on the account that was on screen before, and All Inboxes was gone.
  it.each([['All Inboxes', ALL_INBOXES], ['an account\'s Inbox', null]])('shows the new account, from %s', async (_from, selectedVirtualFolder) => {
    await open({ selectedVirtualFolder });
    await add();
    await finish();
    expect(document.body.textContent).toBe('Mail');
    expect(S()).toMatchObject({ activeAccountId: CLUB.id, selectedVirtualFolder });
  });

  // Breaks: the same for an account added with the tab's own button, where the user leaves by hand later.
  it('shows it as well when the user stayed in Settings, and looked at another one', async () => {
    await open({}, <Shell openAddAccount={false} />);
    await press((button) => button.textContent?.trim() === 'Add account');
    await add();
    await finish();
    expect(document.body.textContent).not.toBe('Mail');
    await press((button) => button.textContent?.includes(HOME.email) === true);
    expect(S().activeAccountId).toBe(HOME.id);
    await leave();
    expect(S().activeAccountId).toBe(CLUB.id);
  });

  // Breaks: an account is added, and the user is asked whether to throw away its server's name.
  it('does not take the setup form for unsaved text once it is done', async () => {
    await open();
    typeInto(document.querySelector('input[aria-label="A server"]'), 'imap.example.test');
    expect(holdsUnsavedText()).toBe(true);
    await add();
    await finish();
    expect(document.body.textContent).toBe('Mail');
  });

  // Breaks: an account whose sending did not work yet, its dialog closed, is gone from the screen.
  it('shows it when the dialog was closed before the last step', async () => {
    await open({ selectedVirtualFolder: ALL_INBOXES });
    await add();
    await press((button) => button.getAttribute('aria-label') === 'Close setup');
    await leave();
    expect(S()).toMatchObject({ activeAccountId: CLUB.id, selectedVirtualFolder: ALL_INBOXES });
  });

  // Breaks: a look at another account, and "Add account" thought better of, changes the mailbox on screen.
  it('goes back to the old account when none was added', async () => {
    await open({}, <Shell openAddAccount={false} />);
    await press((button) => button.textContent?.includes(HOME.email) === true);
    act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    await press((button) => button.textContent?.trim() === 'Add account');
    await press((button) => button.getAttribute('aria-label') === 'Close setup');
    expect(S().activeAccountId).toBe(HOME.id);
    await leave();
    expect(S().activeAccountId).toBe(WORK.id);
  });
});

// THE fault (LT-108). Breaks: "Add account" chosen in Mail and thought better of
// leaves the user on a Settings page they never opened.
describe('closing the add form without an account', () => {
  const close = () => press((button) => button.getAttribute('aria-label') === 'Close setup');
  it('is reported when the form was asked for on another page, once', async () => {
    const onCancelled = vi.fn();
    await open({}, <Shell onCancelled={onCancelled} />);
    await close();
    expect(onCancelled).toHaveBeenCalledOnce();
    // Opened again with the tab's own button, it stays where it is.
    await press((button) => button.textContent?.trim() === 'Add account');
    await close();
    expect(onCancelled).toHaveBeenCalledOnce();
  });
  it('is not reported for an add that worked', async () => {
    const onCancelled = vi.fn();
    await open({}, <Shell onCancelled={onCancelled} />);
    await add();
    await finish();
    expect(document.body.textContent).toBe('Mail');
    expect(onCancelled).not.toHaveBeenCalled();
  });
});

// Breaks (LT-007): "Add this account again" opens an empty form, or the form of the
// one before.
describe('an account the app lost', () => {
  const lost = { ...CLUB, id: 'lost-club' };
  it('has the form that was asked for on another page filled in', async () => {
    await open({ accountsToAdd: [lost] }, <Shell addAgainId="lost-club" />);
    expect(document.body.textContent).toContain(`again ${CLUB.email}`);
  });
  it('has its form from the list on this page, and the next new account an empty one', async () => {
    await open({ accountsToAdd: [lost] }, <Shell openAddAccount={false} />);
    await press((button) => button.textContent?.includes('Add this account again') === true);
    expect(document.body.textContent).toContain(`again ${CLUB.email}`);
    await press((button) => button.getAttribute('aria-label') === 'Close setup');
    await press((button) => button.textContent?.trim() === 'Add account');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('new');
  });
});

// THE fault (LT-107). Breaks: All Inboxes is on screen, an account is removed in
// Settings, and Mail comes back on one account's Inbox.
describe('All Inboxes after an account was removed', () => {
  /** What a removal leaves behind: the next account, on its own Inbox. */
  const withdraw = async (id: string, next: string | null) => {
    await act(async () => {
      useEmailStore.setState((state) => ({
        accounts: state.accounts.filter((a) => a.id !== id), activeAccountId: next, selectedVirtualFolder: null, folders: [{ id: 'f-inbox', path: 'INBOX', name: 'INBOX' }], selectedFolderId: 'f-inbox',
      }) as never);
    });
  };
  it('is there again when Settings is left, while there is more than one account', async () => {
    await open({ accounts: [WORK, HOME, CLUB], selectedVirtualFolder: ALL_INBOXES }, <Shell openAddAccount={false} />);
    await withdraw(WORK.id, HOME.id);
    await leave();
    await settle();
    expect(S()).toMatchObject({ activeAccountId: HOME.id, selectedVirtualFolder: ALL_INBOXES });
  });
  // One account has no All Inboxes in its list of folders.
  it('is not, for the last one left', async () => {
    await open({ selectedVirtualFolder: ALL_INBOXES }, <Shell openAddAccount={false} />);
    await withdraw(WORK.id, HOME.id);
    await leave();
    await settle();
    expect(S().selectedVirtualFolder).toBeNull();
  });
  // Breaks: a search or a folder opened from Settings is replaced by All Inboxes a moment later.
  it('does not cover a search the user has started since', async () => {
    await open({ accounts: [WORK, HOME, CLUB], selectedVirtualFolder: ALL_INBOXES }, <Shell openAddAccount={false} />);
    await withdraw(WORK.id, HOME.id);
    act(() => useEmailStore.setState({ searchQuery: 'invoice' } as never));
    await leave();
    await settle();
    expect(S().selectedVirtualFolder).toBeNull();
  });
});
