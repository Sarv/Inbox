// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FoldersTab } from '../../../../../src/components/settings/FoldersTab';
import { cleanup, fire, render, settle, type Mounted } from '../../../../helpers/render';

/**
 * Settings → Folders.
 *
 * What breaks if this file goes red: a folder's choice looks kept and is not, a
 * folder nobody chose for claims to download whole messages, the Inbox offers
 * "Don't sync", or a list that could not be loaded reads as an account without
 * folders.
 */
const h = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));
vi.mock('../../../../../src/store/email-store', () => ({ useEmailStore: (select: (s: unknown) => unknown) => select(h.state) }));

type Row = { id: string; path: string; name: string; specialUse?: string; syncEnabled?: boolean; syncMode?: 'full' | 'headers' | null };
const INBOX: Row = { id: 'f-inbox', path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' };
const list = vi.fn<() => Promise<{ success: boolean; data?: Row[] }>>();
const setSyncPolicy = vi.fn<(id: string, policy: object) => Promise<{ success: boolean; error?: string }>>();
const getCategoryDefinitions = vi.fn(async () => ({ success: true, data: [{ slug: 'promotions', name: 'Promotions', system: true }] }));
const account = (id: string, host = 'imap.example.org') => ({ id, email: `${id}@example.org`, imapConfig: { host } });
let view: Mounted;

const mount = async () => { view = render(<FoldersTab />); await settle(); };
const chooser = (label: string) => view.byLabel(`Sync setting for ${label}`) as HTMLSelectElement;
const choices = (label: string) => [...chooser(label).options].map((option) => option.value);
const choose = async (label: string, value: string) => { chooser(label).value = value; fire(chooser(label), 'change'); await settle(); };
const alert = () => view.find('[role="alert"]')?.textContent ?? null;

beforeEach(() => {
  h.state = { accounts: [account('home'), account('work')], activeAccountId: 'home' };
  list.mockReset().mockResolvedValue({ success: true, data: [
    INBOX,
    { id: 'f-news', path: 'News', name: 'News', syncMode: 'headers' },
    { id: 'f-work', path: 'Work', name: 'Work', syncMode: 'full' },
    { id: 'f-old', path: 'Old', name: 'Old', syncEnabled: false },
  ] });
  setSyncPolicy.mockReset().mockResolvedValue({ success: true });
  getCategoryDefinitions.mockClear();
  window.electronAPI = { folders: { list, setSyncPolicy }, ai: { getCategoryDefinitions } } as unknown as typeof window.electronAPI;
});
afterEach(cleanup);

describe('Settings → Folders', () => {
  // Breaks: a folder without a choice reads as "Whole messages", which it is not.
  it('shows what is stored, and "Default" where nobody chose', async () => {
    await mount();
    expect(['Inbox', 'News', 'Work', 'Old'].map((label) => chooser(label).value)).toEqual(['default', 'headers', 'full', 'off']);
    expect(chooser('Inbox').selectedOptions[0]!.textContent).toBe('Default');
    expect(view.container.textContent).toContain('for home@example.org');
  });

  // Breaks: "Headers only" leaves people afraid that a mail can never be read, or
  // "Don't sync" makes a folder vanish from the user's phone without a warning.
  it('says what each choice does', async () => {
    await mount();
    expect(view.container.textContent).toContain('Headers only: Only the sender, subject and date come first. The text is downloaded when you open a mail, or later in the background.');
    expect(view.container.textContent).toContain('Don’t sync: No new mail is downloaded for this folder. Your other mail apps may stop showing it too.');
    for (const label of ['Default:', 'Whole messages:']) expect(view.container.textContent).toContain(label);
  });

  // Breaks: a choice never reaches main, or arrives as another one.
  it('stores each choice at once', async () => {
    await mount();
    await choose('News', 'full');
    await choose('News', 'headers');
    await choose('News', 'off');
    await choose('News', 'default');
    expect(setSyncPolicy.mock.calls).toEqual([
      ['f-news', { syncEnabled: true, syncMode: 'full' }],
      ['f-news', { syncEnabled: true, syncMode: 'headers' }],
      ['f-news', { syncEnabled: false, syncMode: null }],
      ['f-news', { syncEnabled: true, syncMode: null }],
    ]);
    expect(chooser('News').value).toBe('default');
    expect(alert()).toBeNull();
  });

  // Breaks: the Inbox can be switched off here, and new mail silently stops arriving.
  it('offers no "Don\'t sync" for the Inbox', async () => {
    await mount();
    expect(choices('Inbox')).toEqual(['default', 'full', 'headers']);
    expect(choices('News')).toEqual(['default', 'full', 'headers', 'off']);
    expect(view.container.textContent).toContain('The Inbox always syncs.');
  });

  // Breaks: an Inbox an older version switched off shows a choice it does not have, with no way to switch it on.
  it('shows an Inbox that is off as off, and lets it be switched on', async () => {
    list.mockResolvedValue({ success: true, data: [{ ...INBOX, syncEnabled: false }] });
    await mount();
    expect(chooser('Inbox').value).toBe('off');
    await choose('Inbox', 'full');
    expect(setSyncPolicy).toHaveBeenCalledWith('f-inbox', { syncEnabled: true, syncMode: 'full' });
    expect(choices('Inbox')).toEqual(['default', 'full', 'headers']);
  });

  // Breaks: a refusal hides the reason main gave for it.
  it('says the reason main gives', async () => {
    setSyncPolicy.mockResolvedValue({ success: false, error: 'The Inbox always syncs.' });
    await mount();
    await choose('Inbox', 'headers');
    expect(chooser('Inbox').value).toBe('default');
    expect(alert()).toBe('The Inbox always syncs.');
  });

  // Breaks: a choice that was refused goes on showing as made.
  it.each([
    ['refused', async () => ({ success: false })],
    ['never answered', async () => { throw new Error('ipc secret'); }],
  ])('puts the stored choice back and says so when a change was %s', async (_how, answer) => {
    setSyncPolicy.mockImplementation(answer);
    await mount();
    await choose('News', 'off');
    expect(chooser('News').value).toBe('headers');
    expect(alert()).toBe('That choice could not be saved. The list shows what is stored.');
    expect(list).toHaveBeenCalledTimes(2);
  });

  // Breaks: the mailbox cannot be read or written for a moment, and the refused choice stays on screen as if made.
  it('puts the stored choice back even when the list cannot be read again', async () => {
    setSyncPolicy.mockResolvedValue({ success: false });
    await mount();
    list.mockResolvedValue({ success: false });
    await choose('News', 'off');
    expect(chooser('News').value).toBe('headers');
    expect(alert()).toBe('That choice could not be saved. The list shows what is stored.');
  });

  // Breaks: a mailbox that is locked for a moment reads as "No folders found", with no way to ask again.
  it('says that the folders could not be loaded, and tries again', async () => {
    for (const answer of [async () => ({ success: false }), async () => { throw new Error('ipc secret'); }]) {
      list.mockImplementationOnce(answer);
      await mount();
      expect(alert()).toContain('Your folders could not be loaded.');
      expect(view.container.textContent).not.toMatch(/No folders found|ipc secret/);
      fire(view.all('button').find((b) => b.textContent === 'Try again')!, 'click');
      await settle();
      expect(alert()).toBeNull();
      expect(chooser('News').value).toBe('headers');
      cleanup();
    }
  });

  // Breaks: an account that really has none shows an error, or a spinner for ever.
  it('says when there are none', async () => {
    list.mockResolvedValue({ success: true, data: [] });
    await mount();
    expect(view.container.textContent).toContain('No folders found.');
    expect(alert()).toBeNull();
  });

  // Breaks: thirty folders in one flat list, or the AI's category folders among the user's own.
  it('groups the folders; category folders by name on Sarv’s server only', async () => {
    const promotions = [INBOX, { id: 'f-p', path: 'Promotions', name: 'Promotions' }];
    const groups = () => view.all('section').map((section) => section.getAttribute('aria-label'));
    list.mockResolvedValue({ success: true, data: promotions });
    await mount();
    expect(groups()).toEqual(['Mail folders', 'Your folders']);
    expect(getCategoryDefinitions).not.toHaveBeenCalled();
    cleanup();

    h.state = { accounts: [account('home', 'imap.sarv.com')], activeAccountId: 'home' };
    await mount();
    expect(groups()).toEqual(['Mail folders', 'AI category folders']);
    cleanup();

    getCategoryDefinitions.mockRejectedValueOnce(new Error('not ready'));
    await mount();
    expect(groups()).toEqual(['Mail folders', 'Your folders']);
  });

  // Breaks: leaving the Accounts tab puts the home account back while this one
  // opens; the slower, older answer then shows another account's folders under
  // this account's address, and a choice made there is stored nowhere.
  it('shows the open account’s folders, whichever answer comes last', async () => {
    let answerOld!: (value: { success: boolean; data: Row[] }) => void;
    h.state = { ...h.state, activeAccountId: 'work' };
    list.mockImplementationOnce(() => new Promise((resolve) => { answerOld = resolve; }));
    await mount();
    h.state = { ...h.state, activeAccountId: 'home' };
    view.rerender(<FoldersTab />);
    await settle();
    expect(chooser('News')).not.toBeNull();
    answerOld({ success: true, data: [{ id: 'w-1', path: 'Invoices', name: 'Invoices' }] });
    await settle();
    expect(chooser('News')).not.toBeNull();
    expect(chooser('Invoices')).toBeNull();
    expect(view.container.textContent).toContain('for home@example.org');
  });
});
