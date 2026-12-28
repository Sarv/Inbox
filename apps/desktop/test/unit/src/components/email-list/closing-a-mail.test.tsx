// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMailWindow, mail, MAILBOX_FOLDERS } from '../../../../helpers/mail-window';
import { act, cleanup, render, settle } from '../../../../helpers/render';

/**
 * What is there once an open mail is closed, without a split view: the reader
 * takes the list's place, and the list is built again when it goes. The real
 * list, keys and store.
 *
 * What breaks if this file goes red: closing a mail throws the list to the top
 * with no row marked, so the user looks for the place again and the next key
 * does nothing; or Escape in a mail found by a search drops the search.
 */
vi.mock('../../../../../src/components/email-list/CategoryFilterBar', () => ({ CategoryFilterBar: () => null }));
vi.mock('../../../../../src/components/SearchBar', () => ({ SearchBar: () => null }));

let box = createMailWindow([]);
const { useEmailStore } = await import('../../../../../src/store/email-store');
const { useSelectionStore } = await import('../../../../../src/store/selection-store');
const { EmailList } = await import('../../../../../src/components/email-list/EmailList');
const { useKeyboardShortcuts } = await import('../../../../../src/hooks/useKeyboardShortcuts');
const { rowOfOpenMail } = await import('../../../../../src/store/list-rows');
const { wasPicked } = await import('../../../../../src/store/reader-walk');

const S = () => useEmailStore.getState();
/** As the window without a split view: the open mail or the list, never both. */
function MailScreen({ elsewhere = false }: { elsewhere?: boolean }) {
  useKeyboardShortcuts({ setActiveSection: vi.fn(), focusSearch: vi.fn(), mailActions: true, allowListNavigation: true });
  const openMail = useEmailStore((s) => s.selectedEmailId);
  if (elsewhere) return <p>Contacts</p>;
  return openMail ? <p>The open mail</p> : <EmailList />;
}
const list = () => document.querySelector<HTMLElement>('.overflow-y-auto')!;
const row = (name: string) => document.querySelector<HTMLElement>(`[data-thread-id="${name}"]`)!;
const marked = () => [...document.querySelectorAll<HTMLElement>('[data-thread-id]')].filter((el) => el.className.includes('ring-inset')).map((el) => el.dataset.threadId);
const press = async (key: string) => { await act(async () => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); }); await settle(); };
const click = async (name: string) => { await act(async () => { row(name).click(); }); await settle(); };
const inView = vi.fn();
/** The scrolling waits for the next frame. */
const frame = () => act(async () => { await new Promise((done) => { requestAnimationFrame(done); }); });

const fresh: Record<string, unknown> = { ...useEmailStore.getState() };
const open = async (view: Record<string, unknown> = {}) => {
  box = createMailWindow('ABCDEF'.split('').map((name) => mail(name.toLowerCase(), name, '|INBOX|read|')));
  const shown = await box.emails.list('f-INBOX');
  act(() => useEmailStore.setState({
    ...fresh, activeAccountId: 'account-a', folders: MAILBOX_FOLDERS as never, inboxType: 'default', viewMode: 'no-split',
    selectedFolderId: 'f-INBOX', emails: shown.data, emailsTotal: 6, ...view,
  } as never));
  const mounted = render(<MailScreen />);
  await settle();
  await frame();
  inView.mockClear();
  return mounted;
};

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  useSelectionStore.setState({ ticked: new Set(), tickedIn: '', onScreen: null, leftovers: new Set(), leftoversIn: '' });
  HTMLElement.prototype.scrollIntoView = function scrolled(this: HTMLElement) { inView(this.dataset.threadId); };
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('opening a mail from the list', () => {
  // Breaks: a draft is clicked, or opened with Enter, and what the user types goes
  // nowhere; or it opens after a delete and takes the u that was for Undo.
  it.each([
    ['a click on its row', true, () => click('C')],
    ['Enter on its row', true, () => press('Enter')],
    ['a delete of the mail before', false, async () => { await click('D'); await press('d'); }],
    ['Older', false, async () => { await click('D'); await press('ArrowRight'); }],
  ])('%s, the user asked for this very mail: %s', async (_how, asked, openIt) => {
    await open({ highlightedEmailId: 'c' });
    await openIt();
    expect(S().selectedEmailId).toBe('c');
    expect(wasPicked('c')).toBe(asked);
  });
});

describe('closing a mail without a split view', () => {
  // Breaks: the list is at the top and the mail just read has to be found again.
  it.each([
    ['Escape', () => press('Escape')],
    ['the Back button', async () => { act(() => S().clearSelectedEmail()); await settle(); }],
  ])('%s brings the list back where it was, with the row marked, and d acts on it', async (_how, close) => {
    await open();
    list().scrollTop = 1331;
    await click('C');
    expect(list()).toBeNull();
    await close();
    await frame();
    expect(list().scrollTop).toBe(1331);
    expect(marked()).toEqual(['C']);
    expect(inView).not.toHaveBeenCalled();
    await press('d');
    expect(box.emails.moveToTrash.mock.calls.map(([id]) => id)).toEqual(['c']);
  });

  // Breaks: after going on to other mails in the reader, the list shows the place
  // of the first one, with the last one out of sight.
  it('shows the row of the mail read last', async () => {
    await open();
    list().scrollTop = 40;
    await click('E');
    act(() => S().selectEmail('b'));
    await settle();
    await press('Escape');
    await frame();
    expect(marked()).toEqual(['B']);
    expect(inView.mock.calls).toEqual([['B']]);
  });

  // Breaks: another folder opens as far down as the one before was.
  it('is only for the list that was left', async () => {
    await open();
    list().scrollTop = 900;
    await click('C');
    act(() => useEmailStore.setState({ selectedFolderId: 'f-Clients', selectedEmailId: null, highlightedEmailId: null }));
    await settle();
    expect(list().scrollTop).toBe(0);
  });

  // Breaks: "Inbox" is clicked with another folder scrolled down, and the newest
  // mail is out of sight; or the next page opens at its end.
  it.each([
    ['another folder', { selectedFolderId: 'f-Clients' }],
    ['the next page', { emailsPage: 1 }],
    ['a search', { searchQuery: 'offer' }],
  ])('%s starts at its first mail while the list stays on screen', async (_what, change) => {
    await open();
    list().scrollTop = 900;
    act(() => useEmailStore.setState(change as never));
    await settle();
    expect(list().scrollTop).toBe(0);
  });

  // Breaks: the pager of a section far down is pressed, and the list jumps away from it.
  it('a section that turns its page stays where it is', async () => {
    await open();
    list().scrollTop = 900;
    const { sectionData } = S();
    act(() => useEmailStore.setState({ sectionData: { ...sectionData, 'section-3': { ...sectionData['section-3'], emails: [], page: 1 } } as never }));
    await settle();
    expect(list().scrollTop).toBe(900);
  });

  // Breaks: a look at the contacts moves the list back to a row marked long ago.
  it('stays where it was after a visit to another section', async () => {
    const mounted = await open();
    act(() => useEmailStore.setState({ highlightedEmailId: 'a' }));
    await frame();
    inView.mockClear();
    list().scrollTop = 700;
    mounted.rerender(<MailScreen elsewhere />);
    mounted.rerender(<MailScreen />);
    await frame();
    expect(list().scrollTop).toBe(700);
    expect(inView).not.toHaveBeenCalled();
    // The mark moves on: now the list follows it.
    act(() => useEmailStore.setState({ highlightedEmailId: 'f' }));
    await frame();
    act(() => useEmailStore.setState({ highlightedEmailId: 'a' }));
    await frame();
    expect(inView.mock.calls).toEqual([['F'], ['A']]);
  });
});

describe('Escape in a mail found by a search', () => {
  // Breaks: the results are gone and the mail is still open.
  it('closes the mail, then clears the search', async () => {
    await open({ searchQuery: 'words', searchResults: [mail('r1', 'R1', '|INBOX|read|'), mail('r2', 'R2', '|INBOX|read|')], searchTotal: 2 });
    await click('R1');
    await press('Escape');
    expect(S()).toMatchObject({ selectedEmailId: null, searchQuery: 'words' });
    expect(marked()).toEqual(['R1']);
    await press('Escape');
    expect(S().searchQuery).toBe('');
    // The row is not in the list behind the search.
    expect(marked()).toEqual([]);
  });
});

describe('the row of the open mail', () => {
  const rows = [
    { id: 'm1', threadId: 't', accountId: 'work' }, { id: 'h1', threadId: 't', accountId: 'home' }, { id: 'x', threadId: 'x' },
  ] as never[];
  const state = { selectedEmailId: 'reply', viewAccountId: 'home', emails: rows, threadEmails: [{ id: 'reply', threadId: 't' }] as never[], highlightedEmailId: 'x' };

  // Breaks: closing a mail of one account marks the same conversation of another,
  // or a mail that has left the list takes the mark with it.
  it('is its own, else its conversation\'s in that account, else the mark stays', () => {
    expect(rowOfOpenMail({ ...state, selectedEmailId: 'm1' })).toBe('m1');
    expect(rowOfOpenMail(state)).toBe('h1');
    expect(rowOfOpenMail({ ...state, viewAccountId: null })).toBe('x');
    expect(rowOfOpenMail({ ...state, threadEmails: [] })).toBe('x');
    expect(rowOfOpenMail({ ...state, selectedEmailId: null })).toBe('x');
    // A search shows its own rows.
    expect(rowOfOpenMail({ ...state, selectedEmailId: 'm1', searchQuery: 'words', searchResults: [] })).toBe('x');
    expect(rowOfOpenMail({ selectedEmailId: 'm1' })).toBeNull();
  });
});
