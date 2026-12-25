// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountsTab } from '../../../../../src/components/settings/AccountsTab';
import { defaultSettings } from '../../../../../src/components/settings/types';
import { cleanup, fire, render, settle, typeInto, type Mounted } from '../../../../helpers/render';

/**
 * Settings → Accounts, one account's details: the name recipients see, and what
 * is lost when the account is removed.
 *
 * What breaks if this file fails: a name is saved on another account, scheduled
 * messages are deleted with the account and nothing said so, a count that failed
 * reads as "nothing to lose", or a mailbox whose database is broken cannot be
 * removed any more.
 */
const h = vi.hoisted(() => ({
  state: {} as Record<string, any>,
  impact: vi.fn<(id: string) => Promise<unknown>>(),
  order: [] as string[],
}));
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign(() => h.state, { getState: () => h.state }),
}));
vi.mock('../../../../../src/hooks/useOAuthSignIn', () => ({ useOAuthSignIn: () => ({ pending: null, start: vi.fn(), cancel: vi.fn() }) }));
vi.mock('../../../../../src/hooks/useReauthSessions', () => ({ useReauthSessions: () => [] }));

const NOTHING = { waiting: 0, scheduled: 0, failed: 0, unfinished: 0, localDrafts: 0, filters: 0, labels: 0, snoozes: 0, followUps: 0 };
const account = (id: string) => ({
  id, email: `${id}@example.com`, imapConfig: { host: 'imap.example', port: 993, username: `${id}@example.com` }, smtpConfig: null, smtpConfigured: false,
});
let view: Mounted;
const button = (text: string) => view.all('button').find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined;
const dialog = () => view.all('[role="dialog"]').find((d) => d.textContent?.includes('Remove account?'))!;

async function openRemoveDialog(id = 'work') {
  await settle();
  fire(view.all('button').find((b) => b.textContent?.includes(`${id}@example.com`))!, 'click');
  fire(view.byLabel('Remove account')!, 'click');
}

const openMail = () => h.order.push('open-mail');
beforeEach(() => {
  h.order.length = 0;
  h.impact.mockReset().mockResolvedValue({ success: true, data: NOTHING });
  h.state = {
    connected: false, imapConfig: null, connect: vi.fn(), disconnect: vi.fn(), connectionStatus: 'disconnected',
    smtpConfigured: false, smtpConfig: null, accounts: [account('home'), account('work')], activeAccountId: 'home',
    selectAccount: vi.fn(async (id: string) => { h.order.push(`select ${id}`); h.state.activeAccountId = id; return true; }),
    removeAccountById: vi.fn(async () => undefined), removeSmtp: vi.fn(), updateAccount: vi.fn(),
    reconnect: vi.fn(), connectSmtp: vi.fn(async () => undefined), syncTrouble: false, smtpConnected: false, smtpError: null,
    showOutbox: vi.fn(() => h.order.push('outbox')), deletingAccountIds: [], accountActionError: null,
  };
  localStorage.clear();
  window.electronAPI = {
    oauth: { listProviders: vi.fn(async () => ({ success: true, data: [] })) },
    imap: { getSavedConfig: vi.fn(async () => ({ success: false })) },
    accounts: { removalImpact: h.impact },
  } as unknown as typeof window.electronAPI;
  document.addEventListener('sarvinbox:open-mail', openMail);
  view = render(<AccountsTab settings={defaultSettings} updateSetting={vi.fn()} />);
});
afterEach(() => {
  document.removeEventListener('sarvinbox:open-mail', openMail);
  cleanup();
  document.body.innerHTML = '';
});

describe('"Name shown to recipients"', () => {
  it('is the shown account\'s, and is saved on that one', async () => {
    h.state.accounts[1].name = 'Asha at Work';
    await settle();
    fire(view.all('button').find((b) => b.textContent?.includes('work@example.com'))!, 'click');
    const label = view.all('label').find((l) => l.textContent === 'Name shown to recipients') as HTMLLabelElement;
    const input = document.getElementById(label.htmlFor) as HTMLInputElement;
    expect(input.value).toBe('Asha at Work');
    typeInto(input, 'Asha Rao');
    fire(input, 'focusout');
    expect(h.state.updateAccount.mock.calls).toEqual([['work', { name: 'Asha Rao' }]]);
  });
});

describe('what the remove dialog says is lost', () => {
  it('names the unsent messages, and what the user set up, of the account shown', async () => {
    h.impact.mockResolvedValue({ success: true, data: { waiting: 1, scheduled: 2, failed: 0, unfinished: 1, localDrafts: 0, filters: 1, labels: 3, snoozes: 1, followUps: 2 } });
    await openRemoveDialog();
    await settle();
    expect(h.impact.mock.calls).toEqual([['work']]);
    expect(dialog().textContent).toContain('Messages that will be deleted and not sent: 2 scheduled, 1 waiting, 1 not finished.');
    expect(dialog().textContent).toContain('Also deleted from this device: 1 filter, 3 labels, 1 snoozed conversation, 2 follow-ups.');
  });

  // Breaks: "Open Outbox" sends the user to an empty Outbox to look for a message that
  // is still open in its own window.
  it('names a message still being written, which no Outbox holds', async () => {
    h.impact.mockResolvedValue({ success: true, data: { ...NOTHING, unfinished: 1 } });
    await openRemoveDialog();
    await settle();
    expect(dialog().textContent).toContain('Messages that will be deleted and not sent: 1 not finished.');
    expect(button('Open Outbox')).toBeUndefined();
  });

  // Breaks: the account goes, and with it a draft written offline that the question never named.
  it.each([
    [{ scheduled: 1, localDrafts: 1 }, '1 scheduled, 1 draft that is only on this computer', true],
    [{ localDrafts: 2 }, '2 drafts that are only on this computer', false],
  ])('names the drafts no server has, which no Outbox holds either: %j', async (lost, text, outbox) => {
    h.impact.mockResolvedValue({ success: true, data: { ...NOTHING, ...lost } });
    await openRemoveDialog(); await settle();
    expect(dialog().textContent).toContain(`Messages that will be deleted and not sent: ${text}.`);
    expect(!!button('Open Outbox')).toBe(outbox);
  });

  it('says nothing when nothing is lost', async () => {
    await openRemoveDialog();
    await settle();
    expect(dialog().textContent).not.toContain('eleted and not sent');
    expect(dialog().textContent).not.toContain('Also deleted');
    expect(button('Open Outbox')).toBeUndefined();
  });

  // Unreadable is not zero, and it must not lock a broken account in.
  it.each([
    ['main could not count', async () => ({ success: false, error: 'Could not check what removing this account deletes.' })],
    ['main did not answer', async () => { throw new Error('IPC down'); }],
  ])('says it could not check when %s, and still lets the user remove', async (_what, answer) => {
    h.impact.mockImplementation(answer);
    await openRemoveDialog();
    await settle();
    expect(dialog().textContent).toContain('could not check what else is lost');
    expect(dialog().textContent).toContain('scheduled, waiting to be sent or not finished will be deleted and not sent');
    expect(dialog().textContent).toContain('its drafts that are only on this computer');
    expect(button('Open Outbox')).toBeDefined();
    fire(button('Remove')!, 'click');
    await settle();
    expect(h.state.removeAccountById).toHaveBeenCalledExactlyOnceWith('work');
  });

  it('waits for the count before Remove works', async () => {
    let answer!: (value: unknown) => void;
    h.impact.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    await openRemoveDialog();
    expect(dialog().textContent).toContain('Checking for messages that have not been sent');
    expect(button('Remove')!.disabled).toBe(true);
    answer({ success: true, data: { ...NOTHING, scheduled: 1 } });
    await settle();
    expect(dialog().textContent).toContain('1 scheduled');
    expect(button('Remove')!.disabled).toBe(false);
  });

  // Several accounts: a slow answer for one is not shown for the next.
  it('ignores the answer for an account whose dialog was closed', async () => {
    let answer!: (value: unknown) => void;
    h.impact.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    await openRemoveDialog();
    fire(button('Cancel')!, 'click');
    fire(view.byLabel('Remove account')!, 'click');
    await settle();
    answer({ success: true, data: { ...NOTHING, scheduled: 9 } });
    await settle();
    expect(h.impact).toHaveBeenCalledTimes(2);
    expect(dialog().textContent).not.toContain('9 scheduled');
  });
});

describe('Open Outbox', () => {
  // Breaks: leaving Settings puts the home account back, which closes the Outbox
  // the user just asked for and shows an inbox instead.
  it('goes there without removing anything, once the home account is back', async () => {
    h.impact.mockResolvedValue({ success: true, data: { ...NOTHING, failed: 1 } });
    await openRemoveDialog();
    await settle();
    expect(dialog().textContent).toContain('not sent: 1 failed.');
    view.rerender(<AccountsTab settings={defaultSettings} updateSetting={vi.fn()} />); // the switch to the account shown has landed
    fire(button('Open Outbox')!, 'click');
    await settle();
    expect(dialog()).toBeUndefined();
    view.unmount();
    // Changed on purpose: the home account comes back once the Mail screen opens, no
    // longer before the app was asked to open it (it may ask about unsaved text first).
    expect(h.order).toEqual(['select work', 'open-mail', 'select home', 'outbox']);
    expect(h.state.removeAccountById).not.toHaveBeenCalled();
  });
});
