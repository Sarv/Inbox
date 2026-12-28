// @vitest-environment happy-dom
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toldInNotices } from '../../../../helpers/action-notices';
import { createMailWindow, mail, MAILBOX_FOLDERS } from '../../../../helpers/mail-window';
import { act, cleanup, render, settle } from '../../../../helpers/render';

/**
 * Ticked rows, the highlight and the keys, with the real list, the real bar,
 * the real keys and the real store over one mailbox.
 *
 * What breaks if this file goes red: with rows ticked, a key deletes the
 * highlighted email instead; a tick made in one folder deletes mail from
 * another; or archiving a conversation takes the user's own reply out of Sent.
 */

/** The handlers a row was last drawn with. */
const rowActions = vi.hoisted(() => ({ current: null as any }));
vi.mock('../../../../../src/components/email-list/CategoryFilterBar', () => ({ CategoryFilterBar: () => null }));
vi.mock('../../../../../src/components/email-list/CompactThreadRow', () => ({
  CompactThreadRow: ({ thread, actions, uiState, showSnoozeDropdown }: any) => { rowActions.current = actions; return (
    <div
      data-row={thread.threadId.split('::').pop()}
      data-ticked={uiState.selectedThreadIds.has(thread.threadId)}
      data-highlighted={thread.emails.some((e: { id: string }) => e.id === uiState.highlightedEmailId)}
      data-snooze-menu={showSnoozeDropdown}
      onClick={() => actions.onThreadClick(thread)}
    >
      <button data-do="tick" onClick={(e) => actions.onToggleSelection(thread.threadId, e)} />
      <button data-do="archive" onClick={(e) => actions.onArchive(thread.latestEmail.id, e)} />
      <button data-do="delete" onClick={(e) => actions.onDelete(thread.latestEmail.id, e)} />
      {actions.onRestore && <button data-do="restore" onClick={(e) => actions.onRestore(thread.latestEmail.id, e)} />}
      <button data-do="star" onClick={(e) => actions.onToggleStar(thread.latestEmail.id, thread.isStarred, e)} />
      <button data-do="read" onClick={(e) => actions.onToggleRead(thread.latestEmail.id, !thread.hasUnread, e)} />
      <button data-do="snooze" onClick={(e) => actions.onSnooze(thread.latestEmail.id, 9_999_999_999, e)} />
      <button data-do="unsnooze" onClick={() => actions.onUnsnooze(thread.latestEmail.id)} />
    </div>
  ); },
}));
vi.mock('../../../../../src/components/SearchBar', () => ({
  SearchBar: ({ localSearchQuery, setLocalSearchQuery, onClear, below }: { localSearchQuery: string; setLocalSearchQuery: (v: string) => void; onClear: () => void; below?: ReactNode }) => (
    <form>
      <input aria-label="Search" value={localSearchQuery} onChange={(e) => setLocalSearchQuery(e.target.value)} />
      <button type="button" onClick={onClear}>Clear</button>{below}
    </form>
  ),
}));

vi.mock('../../../../../src/components/FolderPicker', () => ({
  FolderPicker: ({ title, onPick }: { title: string; onPick: (id: string) => void }) => <button aria-label={title} onClick={() => onPick('f-Clients')} />,
}));

let box = createMailWindow([]);
const { useEmailStore } = await import('../../../../../src/store/email-store');
const { useSelectionStore } = await import('../../../../../src/store/selection-store');
const { useActionNoticeStore } = await import('../../../../../src/store/action-notice');
const { useConfirmStore } = await import('../../../../../src/store/confirm-service');
const { EmailList } = await import('../../../../../src/components/email-list/EmailList');
const { ShortcutsHelpModal } = await import('../../../../../src/components/ShortcutsHelpModal');
const { useKeyboardShortcuts } = await import('../../../../../src/hooks/useKeyboardShortcuts');
const { entryEmailId, mailViewOf } = await import('../../../../../src/components/email-list/bulk-selection');
const { buildThreads } = await import('../../../../../src/utils/thread-utils');

const goTo = vi.fn();
function MailScreen({ mailActions = true, list = true }: { mailActions?: boolean; list?: boolean }) {
  useKeyboardShortcuts({ setActiveSection: goTo, focusSearch: vi.fn(), mailActions, allowListNavigation: mailActions });
  return <>{list && <EmailList />}<ShortcutsHelpModal /></>;
}

const press = async (key: string, init: KeyboardEventInit = {}, target: EventTarget = document.body) => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  await act(async () => { target.dispatchEvent(event); });
  await settle();
  return event;
};
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-row]')];
const names = () => rows().map((row) => row.dataset.row);
const ticked = () => rows().filter((row) => row.dataset.ticked === 'true').map((row) => row.dataset.row);
const highlighted = () => rows().filter((row) => row.dataset.highlighted === 'true').map((row) => row.dataset.row);
const doOn = async (row: string, action: string) => {
  await act(async () => { document.querySelector<HTMLElement>(`[data-row="${row}"] [data-do="${action}"]`)!.click(); });
  await settle();
};
/** The key goes down and stays down: one press, then what the system sends while it is held. */
const hold = async (key: string, init: KeyboardEventInit = {}) => {
  await press(key, init);
  for (let i = 0; i < 4; i++) await press(key, { ...init, repeat: true });
};
/** Press a button of the bar, or an entry of its open menu. */
const bar = async (name: string) => {
  const entry = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent === name);
  await act(async () => { (entry ?? document.querySelector<HTMLElement>(`[aria-label="${name}"]`))!.click(); });
  await settle();
};
const tick = async (...which: string[]) => { for (const row of which) await doOn(row, 'tick'); };
const notice = () => useActionNoticeStore.getState().notice?.text ?? null;
const highlight = (row: string) => act(() => {
  const thread = useSelectionStore.getState().onScreen!.find((t) => t.threadId.endsWith(row))!;
  useEmailStore.setState({ highlightedEmailId: entryEmailId(thread, mailViewOf(useEmailStore.getState())) });
});

/** Five conversations, newest first: E D C B A. B has your reply and an unsent one. */
const inbox = () => [
  mail('a1', 'A', '|INBOX|read|'),
  mail('b1', 'B', '|INBOX|read|'), mail('b-sent', 'B', '|Sent|read|'), mail('b-draft', 'B', '|Drafts|draft|read|'),
  mail('c1', 'C', '|INBOX|'), mail('c2', 'C', '|INBOX|'),
  mail('d1', 'D', '|INBOX|read|'),
  mail('e1', 'E', '|INBOX|read|'),
];

const fresh: Record<string, unknown> = { ...useEmailStore.getState() };
const open = async (messages = inbox(), view: Record<string, unknown> = { selectedFolderId: 'f-INBOX' }, element = <MailScreen />) => {
  box = createMailWindow(messages);
  const folder = MAILBOX_FOLDERS.find((f) => f.id === view.selectedFolderId);
  const shown = folder ? await box.emails.list(folder.id) : await box.emails.getAll();
  act(() => useEmailStore.setState({
    ...fresh, activeAccountId: 'account-a', folders: MAILBOX_FOLDERS as never, inboxType: 'default', viewMode: 'no-split',
    selectedFolderId: null, selectedVirtualFolder: null, emails: shown.data, emailsTotal: 5, loadingEmails: false, ...view,
  } as never));
  const mounted = render(element);
  await settle();
  return mounted;
};

let told: Awaited<ReturnType<typeof toldInNotices>>;
beforeEach(async () => {
  localStorage.clear();
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  useSelectionStore.setState({ ticked: new Set(), tickedIn: '', onScreen: null, leftovers: new Set(), leftoversIn: '' });
  useActionNoticeStore.setState({ notice: null });
  told = await toldInNotices();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ticked rows and the keys', () => {
  // THE regression (mail-list-10): with rows ticked, the bar showed "Archive (E)"
  // and E archived the highlighted row while the ticked ones stayed.
  it('e archives the three ticked conversations and highlights the next row', async () => {
    await open();
    highlight('E');
    await tick('D', 'C', 'B');
    await press('e');
    expect(box.emails.bulkAction).toHaveBeenCalledOnce();
    expect([...box.emails.bulkAction.mock.calls[0][0]].sort()).toEqual(['b1', 'c1', 'c2', 'd1']);
    expect(names()).toEqual(['E', 'A']);
    expect(highlighted()).toEqual(['A']);
    expect(ticked()).toEqual([]);
  });

  // THE regression (mail-list-8): your reply left Sent and your unsent reply left Drafts.
  it('archiving leaves your Sent copy and your draft where they are', async () => {
    await open();
    await tick('B');
    await press('e');
    expect(box.where()).toMatchObject({ b1: 'Archive', 'b-sent': 'Sent', 'b-draft': 'Drafts' });
  });

  // Breaks: while the server is busy the archived conversation stays in the list
  // as a row that is only your own reply, and the next key acts on it.
  it('hides what stays of an archived conversation until the list is read again', async () => {
    await open();
    let answer!: () => void;
    const archive = box.emails.bulkAction.getMockImplementation()!;
    box.emails.bulkAction.mockImplementationOnce(async (...args) => { await new Promise<void>((done) => { answer = done; }); return archive(...args); });
    highlight('B');
    await press('e');
    expect(names()).toEqual(['E', 'D', 'C', 'A']);
    expect(highlighted()).toEqual(['A']);
    await act(async () => { answer(); });
    await settle();
    expect(names()).toEqual(['E', 'D', 'C', 'A']);
    expect(useSelectionStore.getState().leftovers.size).toBe(0);
  });

  // Breaks: a server that cannot be reached makes the conversation vanish: the
  // mail is still in the Inbox and nothing on screen says so.
  it('shows the conversation again when the archive fails', async () => {
    await open();
    box.emails.bulkAction.mockRejectedValueOnce(new Error('connection lost'));
    await tick('B');
    await press('e');
    expect(names()).toEqual(['E', 'D', 'C', 'B', 'A']);
    expect(box.where()).toMatchObject({ b1: 'INBOX' });
    expect(told).toHaveBeenCalledOnce();
  });

  // Breaks: d, #, Backspace or ! ignores the ticks and takes the highlighted row.
  it.each([
    ['d', {}, 'delete'], ['#', { shiftKey: true }, 'delete'], ['Backspace', {}, 'delete'], ['Delete', {}, 'delete'], ['!', { shiftKey: true }, 'spam'],
  ] as const)('%s acts on the ticked rows alone', async (key, init, action) => {
    await open();
    highlight('E');
    await tick('C', 'A');
    await press(key, init);
    expect(box.emails.bulkAction.mock.calls.map(([ids, did]) => [[...ids].sort(), did])).toEqual([[['a1', 'c1', 'c2'], action]]);
    expect(names()).toEqual(['E', 'D', 'B']);
    expect(ticked()).toEqual([]);
  });

  // Breaks: with rows ticked, Shift+I, Shift+U or s changes the highlighted row.
  it.each([
    ['I', { shiftKey: true }, 'markRead', ['c1', 'c2']], ['U', { shiftKey: true }, 'markUnread', ['a1']], ['s', {}, 'star', ['a1', 'c2']],
  ] as const)('%s marks the ticked rows', async (key, init, action, ids) => {
    await open();
    highlight('E');
    await tick('C', 'A');
    const bulk = key === 's' ? 'bulkMarkStarred' : 'bulkMarkRead';
    const marked = vi.fn();
    act(() => useEmailStore.setState({ [bulk]: marked } as never));
    await press(key, init);
    expect(marked).toHaveBeenCalledOnce();
    expect(marked.mock.calls[0][1]).toBe(action !== 'markUnread');
    expect(marked.mock.calls[0][0]).toEqual(expect.arrayContaining([...ids]));
    expect(marked.mock.calls[0][0]).not.toContain('e1');
    expect(ticked()).toEqual([]);
  });

  // Breaks: s on a mixed selection takes the star off mail that had one.
  it('s stars all the ticked rows unless each has a star already', async () => {
    const starred = inbox().map((row) => (['a1', 'c2'].includes(row.id) ? { ...row, tags: `${row.tags}starred|` } : row));
    await open(starred);
    const marked = vi.fn();
    act(() => useEmailStore.setState({ bulkMarkStarred: marked } as never));
    await tick('C', 'A');
    await press('s');
    expect(marked).toHaveBeenLastCalledWith(['c1', 'c2', 'a1'], false);
    await tick('A', 'E');
    await press('s');
    expect(marked).toHaveBeenLastCalledWith(['e1', 'a1'], true);
  });

  // Breaks: + and - change the importance of the highlighted row, not the ticked ones.
  it('+ and - mark the ticked rows', async () => {
    await open();
    highlight('E');
    const markImportant = vi.fn(async (_id: string, _important: boolean) => {});
    act(() => useEmailStore.setState({ markImportant } as never));
    await tick('C', 'A');
    await press('+', { shiftKey: true });
    expect(markImportant.mock.calls).toEqual([['c2', true], ['a1', true]]);
    markImportant.mockClear();
    await tick('C');
    await press('-');
    expect(markImportant.mock.calls).toEqual([['c1', false], ['c2', false]]);
    expect(ticked()).toEqual([]);
  });

  // Breaks: b opens the snooze menu of the highlighted row while others are ticked.
  it('b opens the snooze menu of the bar when rows are ticked, else of the highlighted row', async () => {
    await open();
    highlight('D');
    await press('b');
    expect(rows().filter((row) => row.dataset.snoozeMenu === 'true').map((row) => row.dataset.row)).toEqual(['D']);
    cleanup();
    await open();
    highlight('D');
    await tick('B');
    await press('b');
    expect(rows().some((row) => row.dataset.snoozeMenu === 'true')).toBe(false);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  // Breaks: a key chosen in Settings is shown everywhere and does nothing.
  it('a key the user chose does the same', async () => {
    localStorage.setItem('sarvinbox-keyboard-shortcuts', JSON.stringify({ shortcuts: { ARCHIVE: ['Y'], MARK_READ: ['m'] } }));
    await open();
    const marked = vi.fn();
    act(() => useEmailStore.setState({ bulkMarkRead: marked } as never));
    await tick('C');
    await press('m');
    expect(marked).toHaveBeenCalledWith(['c1', 'c2'], true);
    await tick('A');
    await press('Y', { shiftKey: true });
    expect(box.where()).toMatchObject({ a1: 'Archive' });
  });

  // Breaks: a key takes a row the user scrolled away from the list or collapsed.
  it('does nothing when the highlighted row is not in the list', async () => {
    await open();
    act(() => useEmailStore.setState({ highlightedEmailId: 'gone' }));
    for (const key of ['e', 'd', 's', 'b', 'x']) await press(key);
    expect(box.emails.bulkAction).not.toHaveBeenCalled();
    expect(names()).toEqual(['E', 'D', 'C', 'B', 'A']);
  });

  // THE regression: half a second on Delete, e or ! removed one conversation
  // after another, because the highlight stands on the next one after each. No
  // question was asked, and conversations of several messages have no Undo.
  it.each([
    ['Delete', {}, 'Trash'], ['Backspace', {}, 'Trash'], ['d', {}, 'Trash'], ['#', { shiftKey: true }, 'Trash'], ['e', {}, 'Archive'], ['!', { shiftKey: true }, 'Spam'],
  ] as const)('%s held down takes the highlighted conversation and leaves its neighbours', async (key, init, folder) => {
    await open();
    highlight('C');
    await hold(key, init);
    expect(box.where()).toMatchObject({ c1: folder, c2: folder, a1: 'INBOX', b1: 'INBOX', d1: 'INBOX', e1: 'INBOX' });
    expect(names()).toEqual(['E', 'D', 'B', 'A']);
    // Let go and pressed again, it takes the next one: that is a new choice.
    await press(key, init);
    expect(box.where()).toMatchObject({ b1: folder, a1: 'INBOX', d1: 'INBOX', e1: 'INBOX' });
  });

  // Breaks: the same, with rows ticked: once they are gone the held key goes on
  // with the highlighted rows, which nobody ticked.
  it('a key held down takes the ticked rows and nothing after them', async () => {
    await open();
    highlight('E');
    await tick('C');
    await hold('Backspace');
    expect(box.where()).toMatchObject({ c1: 'Trash', c2: 'Trash', a1: 'INBOX', b1: 'INBOX', d1: 'INBOX', e1: 'INBOX' });
  });

  // Breaks: two fast presses send the same message to the server twice, and the
  // second answer brings back a row the first one removed.
  it('two presses in a row never take a message twice', async () => {
    await open();
    await tick('C');
    act(() => {
      for (let i = 0; i < 2; i++) document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
    });
    await settle();
    const taken = box.emails.bulkAction.mock.calls.flatMap(([ids]) => ids);
    expect(new Set(taken).size).toBe(taken.length);
    expect(box.where()).toMatchObject({ c1: 'Trash', c2: 'Trash' });
  });
});

describe('ticking rows', () => {
  // THE regression (mail-list-12): Escape went to the Inbox and Cmd+A selected the page's text.
  it('Cmd/Ctrl+A ticks the page and Escape unticks it first', async () => {
    await open(undefined, { selectedFolderId: 'f-INBOX', searchQuery: '' });
    const event = await press('a', { metaKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(ticked()).toEqual(['E', 'D', 'C', 'B', 'A']);
    await press('Escape');
    expect(ticked()).toEqual([]);
    expect(goTo).not.toHaveBeenCalled();
    await press('Escape');
    expect(goTo).toHaveBeenCalledWith('mail');
    await press('a', { ctrlKey: true });
    expect(ticked()).toHaveLength(5);
  });

  // Breaks: Cmd+A in a text field, a mail's own text or another section ticks mail.
  it('Cmd/Ctrl+A is left alone in a field, a mail body, with Shift, and outside Mail', async () => {
    const mounted = await open();
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    await press('a', { metaKey: true }, document.querySelector('input')!);
    await press('a', { metaKey: true }, frame);
    await press('a', { metaKey: true, shiftKey: true });
    expect(ticked()).toEqual([]);
    mounted.rerender(<MailScreen mailActions={false} />);
    expect((await press('a', { metaKey: true })).defaultPrevented).toBe(false);
    expect(ticked()).toEqual([]);
    frame.remove();
  });

  // Breaks: x ticks nothing, or its tick is not the one the bar shows.
  it('x ticks the highlighted row, and the checkbox at the top ticks and unticks all', async () => {
    const mounted = await open();
    highlight('C');
    await press('x');
    expect(ticked()).toEqual(['C']);
    await press('x');
    expect(ticked()).toEqual([]);
    act(() => mounted.byLabel('Select all')!.click());
    expect(ticked()).toHaveLength(5);
    act(() => mounted.byLabel('Deselect all')!.click());
    expect(ticked()).toEqual([]);
  });

  // THE regression (mail-list-10): a tick made in the Inbox was still there in
  // All Email, where Delete took it.
  it.each([
    ['folder', { selectedFolderId: 'f-Archive' }], ['account', { activeAccountId: 'account-b' }], ['search', { searchQuery: 'invoice' }],
    ['filter', { activeInboxFilter: 'unread' }], ['page', { emailsPage: 1 }], ['search page', { searchPage: 1 }],
    ['All Email', { selectedFolderId: null, selectedVirtualFolder: 'virtual-all' }], ['Snoozed', { viewingSnoozed: true }],
    ['category', { viewingAICategory: 'work' }], ['section', { viewingSection: 'section-1' }],
  ])('another %s starts with no ticks, and coming back does not bring them back', async (_what, change) => {
    await open();
    await tick('C', 'A');
    const before = Object.fromEntries(Object.keys(change).map((key) => [key, (useEmailStore.getState() as any)[key]]));
    act(() => useEmailStore.setState(change as never));
    expect(ticked()).toEqual([]);
    expect(useSelectionStore.getState().ticked.size).toBe(0);
    act(() => useEmailStore.setState(before as never));
    expect(ticked()).toEqual([]);
  });

  // Breaks: a tick made in the search of one folder still counts once "All mail" is
  // chosen beside the search box, or the same words are searched in another folder.
  it.each([
    ['All mail', () => useEmailStore.getState().chooseSearchRange('all')],
    ['another folder', () => useEmailStore.setState({ searchFolderId: 'f-Archive' } as never)],
  ])('a search moved to %s starts with no ticks', async (_what, move) => {
    await open();
    act(() => useEmailStore.setState((state) => ({ searchQuery: 'invoice', searchFolderId: 'f-INBOX', searchResults: state.emails }) as never));
    await tick('C');
    expect(ticked()).toEqual(['C']);
    act(() => move());
    expect(ticked()).toEqual([]);
  });

  // Breaks: ticks survive the list being closed for an email that fills the window.
  it('ticks end when the list leaves the screen', async () => {
    const mounted = await open();
    await tick('C');
    mounted.rerender(<MailScreen list={false} />);
    expect(useSelectionStore.getState()).toMatchObject({ onScreen: null });
    expect(useSelectionStore.getState().ticked.size).toBe(0);
  });

  // Breaks: a ticked row that left the list (new mail read elsewhere, a sync) is
  // still counted and still acted on.
  it('a ticked row that is no longer listed is not acted on', async () => {
    await open();
    await tick('C', 'A');
    act(() => useEmailStore.setState((state) => ({ emails: state.emails.filter((row) => row.threadId !== 'C') })));
    await press('d');
    expect(box.emails.bulkAction.mock.calls.map(([ids]) => ids)).toEqual([['a1']]);
  });
});

describe('the bar and the row buttons', () => {
  // Breaks: the button and its key take different messages.
  it('the bar archives what the key archives', async () => {
    await open();
    await tick('B', 'C');
    await bar('Archive');
    expect([...box.emails.bulkAction.mock.calls[0][0]].sort()).toEqual(['b1', 'c1', 'c2']);
    expect(box.where()).toMatchObject({ 'b-sent': 'Sent', 'b-draft': 'Drafts' });
    expect(ticked()).toEqual([]);
  });

  // Breaks: a button of the bar does something else than its key, or leaves the
  // ticks for the next press.
  it.each([['Delete', 'delete'], ['Report spam', 'spam']])('the bar: %s takes the ticked rows', async (name, action) => {
    await open();
    await tick('C');
    await bar(name);
    expect(box.emails.bulkAction.mock.calls.map(([ids, did]) => [[...ids].sort(), did])).toEqual([[['c1', 'c2'], action]]);
    expect(names()).toEqual(['E', 'D', 'B', 'A']);
    expect(ticked()).toEqual([]);
  });
  it('the bar marks, stars and snoozes the ticked rows', async () => {
    await open();
    const calls: unknown[] = [];
    const note = (name: string) => vi.fn((...args: unknown[]) => { calls.push([name, ...args]); });
    act(() => useEmailStore.setState({ bulkMarkStarred: note('star'), bulkMarkRead: note('read'), snoozeEmails: note('snooze') } as never));
    for (const step of [['Mark as read'], ['More', 'Mark as unread'], ['More', 'Add star'], ['More', 'Remove star']]) {
      await tick('C');
      for (const name of step) await bar(name);
      expect(ticked()).toEqual([]);
    }
    await tick('C');
    await bar('Snooze');
    const until = [...document.querySelectorAll<HTMLElement>('[role="dialog"] button')].find((el) => /tomorrow/i.test(el.textContent ?? ''))!;
    await act(async () => { until.click(); });
    await settle();
    expect(calls).toEqual([
      ['read', ['c1', 'c2'], true], ['read', ['c2'], false], ['star', ['c2'], true], ['star', ['c1', 'c2'], false],
      ['snooze', ['c1', 'c2'], expect.any(Number)],
    ]);
    expect(ticked()).toEqual([]);
  });

  // Breaks: ticked rows that are bold, because I answered an unread mail, offer
  // "Mark as unread": the one thing they already are.
  it('the bar offers what the ticked rows are not', async () => {
    await open([mail('q1', 'Q', '|INBOX|'), mail('q2', 'Q', '|Sent|read|'), mail('r1', 'R', '|INBOX|read|')]);
    await tick('Q');
    expect(document.querySelector('[aria-label="Mark as read"]')).not.toBeNull();
    await tick('Q', 'R');
    expect(document.querySelector('[aria-label="Mark as unread"]')).not.toBeNull();
  });

  // Breaks: the second click of a double click, when the ticks are gone, acts on
  // the highlighted or the open mail instead.
  it.each([
    ['f-INBOX', ['Archive', 'Delete', 'Report spam', 'Mark as read', 'Move to folder', 'Copy to folder']],
    ['f-Trash', ['Restore from Trash']],
  ])('a button of the bar does nothing once the ticks are gone (%s)', async (selectedFolderId, buttons) => {
    await open([mail('x', 'X', '|INBOX|'), mail('y', 'Y', '|Trash|')], { selectedFolderId });
    const row = names()[0]!;
    highlight(row);
    const calls = vi.fn();
    act(() => useEmailStore.setState({ bulkRemoveEmails: calls, bulkMarkRead: calls, bulkMoveToFolder: calls, bulkCopyToFolder: calls, restoreFromTrash: calls } as never));
    for (const name of buttons) {
      await tick(row);
      const button = document.querySelector<HTMLElement>(`[aria-label="${name}"]`)!;
      await act(async () => { useSelectionStore.setState({ ticked: new Set() }); button.click(); });
      await settle();
    }
    expect(calls).not.toHaveBeenCalled();
  });

  // Breaks: "Select unread" ticks a row that is shown as read.
  it.each([
    ['All', ['E', 'D', 'C', 'B', 'A']], ['None', []], ['Read', ['E', 'D', 'B', 'A']], ['Unread', ['C']], ['Starred', ['D']], ['Unstarred', ['E', 'C', 'B', 'A']],
  ])('Select by state: %s', async (name, expected) => {
    await open(inbox().map((row) => (row.id === 'd1' ? { ...row, tags: '|INBOX|read|starred|' } : row)));
    await tick('E');
    await bar('Select by state');
    await bar(name);
    expect(ticked()).toEqual(expected);
  });

  // Breaks: a row's own archive button takes the ticked rows, or your Sent copy.
  it('a row button acts on its row, ticks or not', async () => {
    await open();
    await tick('E');
    await doOn('B', 'archive');
    expect(box.emails.bulkAction.mock.calls.map(([ids, action]) => [ids, action])).toEqual([[['b1'], 'archive']]);
    await doOn('A', 'delete');
    expect(box.where()).toMatchObject({ a1: 'Trash', e1: 'INBOX' });
  });

  // Breaks: Delete stops taking your Sent copies, which it does on purpose, or
  // throws away the answer you have not sent yet.
  it('Delete takes your Sent copy along and leaves your unsent reply in Drafts', async () => {
    await open();
    await doOn('B', 'delete');
    expect(box.where()).toMatchObject({ b1: 'Trash', 'b-sent': 'Trash', 'b-draft': 'Drafts' });
  });

  // Breaks: the hover star, read and snooze buttons act on the wrong messages.
  it('a row button stars the latest message, marks and snoozes the conversation', async () => {
    await open();
    const calls: unknown[] = [];
    const note = (name: string) => vi.fn((...args: unknown[]) => { calls.push([name, ...args]); });
    act(() => useEmailStore.setState({
      bulkMarkStarred: note('star'), bulkMarkRead: note('read'), snoozeEmails: note('snooze'), unsnoozeEmails: note('unsnooze'),
    } as never));
    for (const action of ['star', 'read', 'snooze', 'unsnooze']) await doOn('C', action);
    expect(calls).toEqual([
      ['star', ['c2'], true], ['read', ['c1', 'c2'], true],
      ['snooze', ['c1', 'c2'], 9_999_999_999], ['unsnooze', ['c1', 'c2']],
    ]);
  });

  // Breaks: a click that lands just after a sync took the row away acts on the
  // one message it names, outside every rule.
  it('a click on a row that has just left the list does nothing', async () => {
    await open();
    const calls = vi.fn();
    act(() => useEmailStore.setState({
      emails: [], bulkMarkStarred: calls, bulkMarkRead: calls, snoozeEmails: calls, unsnoozeEmails: calls, bulkRemoveEmails: calls,
    } as never));
    const click = { stopPropagation: vi.fn() };
    const on = rowActions.current;
    await act(async () => {
      on.onArchive('a1', click); on.onDelete('a1', click); on.onToggleStar('a1', false, click); on.onToggleRead('a1', true, click);
      await on.onSnooze('a1', 9_999_999_999, click); await on.onUnsnooze('a1');
    });
    expect(calls).not.toHaveBeenCalled();
    expect(names()).toEqual([]);
  });

  // Breaks: Move and Copy from the bar take your Sent copy out of Sent.
  it('Move takes the received mail of this folder; Copy keeps the ticks', async () => {
    await open();
    await tick('B');
    await bar('Copy to folder');
    expect(box.emails.copyToFolder).toHaveBeenCalledWith('b1', 'f-Clients', 'account-a');
    expect(ticked()).toEqual(['B']);
    await bar('Move to folder');
    expect(box.where()).toMatchObject({ b1: 'Clients', 'b-sent': 'Sent', 'b-draft': 'Drafts' });
    // What stayed is not a row of its own in the Inbox.
    expect(names()).toEqual(['E', 'D', 'C', 'A']);
  });
});

describe('Trash, Spam, Drafts and Sent', () => {
  const mixed = () => [
    mail('live', 'M', '|INBOX|read|'), mail('mine', 'M', '|Sent|read|'), mail('gone', 'M', '|Trash|read|'), mail('draft', 'M', '|Drafts|draft|read|'),
  ];

  // THE regression (mail-list-2): e in Trash archived the deleted message and
  // the live ones, and Delete forever expunged mail still in the Inbox.
  it('in Trash, keys take only the messages in Trash, and ask before deleting for good', async () => {
    await open(mixed(), { selectedFolderId: 'f-Trash' });
    highlight('M');
    await press('d');
    expect(box.emails.bulkAction).not.toHaveBeenCalled();
    expect(useConfirmStore.getState().current).not.toBeNull();
    // Nothing moved while the question was open.
    expect(names()).toEqual(['M']);
    await act(async () => { useConfirmStore.getState().resolve(false); });
    await settle();
    expect(names()).toEqual(['M']);
    expect(box.box.messages).toHaveLength(4);
    await press('d');
    await act(async () => { useConfirmStore.getState().resolve(true); });
    await settle();
    expect(box.emails.bulkAction.mock.calls.map(([ids]) => ids)).toEqual([['gone']]);
    expect(box.where()).toEqual({ live: 'INBOX', mine: 'Sent', draft: 'Drafts' });
  });

  // Breaks: Restore moves mail that was never deleted into the Inbox, your Sent copy included.
  it('Restore takes only what is in Trash, and says when some of it stayed there', async () => {
    const mounted = await open([...mixed(), mail('x', 'X', '|Trash|read|')], { selectedFolderId: 'f-Trash' });
    await tick('M', 'X');
    box.emails.restoreFromTrash.mockResolvedValueOnce({ success: true, data: { restoredIds: ['gone'] } });
    await act(async () => { mounted.byLabel('Restore from Trash')!.click(); });
    await settle();
    expect([...box.emails.restoreFromTrash.mock.calls[0][0]].sort()).toEqual(['gone', 'x']);
    expect(told).toHaveBeenCalledWith(expect.stringContaining('Could not restore 1 message'));
  });

  // Breaks: a failed restore says nothing, and the user thinks the mail is back.
  it('says so when nothing could be restored', async () => {
    await open([mail('x', 'X', '|Trash|read|')], { selectedFolderId: 'f-Trash' });
    const failing = vi.fn(async () => { throw new Error('connection lost'); });
    act(() => useEmailStore.setState({ restoreFromTrash: failing } as never));
    await tick('X');
    await bar('Restore from Trash');
    expect(told).toHaveBeenCalledWith(expect.stringContaining('They remain in Trash'));
  });

  // Breaks: the row's own Restore moves live mail or other rows, unticks what was
  // ticked, or fails without a word; or a row outside Trash offers it.
  it('a row in Trash restores its own deleted messages, and says when it could not', async () => {
    await open([...mixed(), mail('x', 'X', '|Trash|read|')], { selectedFolderId: 'f-Trash' });
    const calls = vi.fn(async (ids: string[]) => ids);
    act(() => useEmailStore.setState({ restoreFromTrash: calls } as never));
    await tick('X');
    await doOn('M', 'restore');
    expect(calls.mock.calls).toEqual([[['gone']]]);
    expect(ticked()).toEqual(['X']);
    expect(told).not.toHaveBeenCalled();
    calls.mockResolvedValueOnce([]);
    await doOn('M', 'restore');
    expect(told).toHaveBeenLastCalledWith(expect.stringContaining('Could not restore 1 message. It remains in Trash.'));
    calls.mockRejectedValueOnce(new Error('connection lost'));
    await doOn('M', 'restore');
    expect(told).toHaveBeenLastCalledWith(expect.stringContaining('They remain in Trash'));
    cleanup();
    await open();
    expect(document.querySelector('[data-do="restore"]')).toBeNull();
  });

  // Breaks: Not spam moves the rest of the conversation too.
  it('Not spam takes only what is in Spam', async () => {
    const mounted = await open([mail('real', 'S', '|Clients|read|'), mail('junk', 'S', '|Spam|read|')], { selectedFolderId: 'f-Spam' });
    await tick('S');
    await act(async () => { mounted.byLabel('Not spam — move to Inbox')!.click(); });
    await settle();
    expect(box.emails.bulkAction.mock.calls.map(([ids, action]) => [ids, action])).toEqual([[['junk'], 'notspam']]);
  });

  // THE regression (mail-list-8): deleting a draft in Drafts deleted the mail it answers.
  it('in Drafts, a row is the draft', async () => {
    await open(mixed(), { selectedFolderId: 'f-Drafts' });
    highlight('M');
    await press('d');
    expect(box.where()).toMatchObject({ draft: 'Trash', live: 'INBOX', mine: 'Sent' });
  });

  // Breaks: a key that has nothing to do looks broken and is pressed again.
  it('says why nothing happened, and keeps the ticks', async () => {
    const mounted = await open([mail('mine', 'M', '|Sent|read|')], { selectedFolderId: 'f-Sent' });
    await tick('M');
    await press('e');
    expect(box.emails.bulkAction).not.toHaveBeenCalled();
    expect(notice()).toMatch(/Nothing was archived/);
    expect(mounted.find('[role="status"]')?.textContent).toMatch(/Nothing was archived/);
    expect(ticked()).toEqual(['M']);
  });
});

describe('the highlight after a removal', () => {
  // THE regression (mail-list-12): the highlight vanished, so j started again at the top.
  it('goes to the next row, and to the one before at the end of the list', async () => {
    await open();
    highlight('C');
    await press('e');
    expect(highlighted()).toEqual(['B']);
    highlight('A');
    await press('d');
    expect(highlighted()).toEqual(['B']);
  });

  // Breaks: ticking rows far from the highlight throws the user back to it, or to the top.
  it('follows the ticked rows when they were not the highlighted one', async () => {
    await open();
    await tick('D', 'C');
    await press('d');
    expect(highlighted()).toEqual(['B']);
  });

  // Breaks: a large selection moves the highlight before the user said yes.
  it('stays put while a large removal waits for a yes, and when it is refused', async () => {
    const many = Array.from({ length: 60 }, (_, i) => mail(`m${i}`, `T${i}`, '|INBOX|read|'));
    await open(many);
    expect(rows()).toHaveLength(50);
    highlight('T59');
    await press('a', { metaKey: true });
    await press('d');
    expect(useConfirmStore.getState().current).not.toBeNull();
    expect(highlighted()).toEqual(['T59']);
    await act(async () => { useConfirmStore.getState().resolve(false); });
    await settle();
    expect(highlighted()).toEqual(['T59']);
    expect(rows()).toHaveLength(50);
    expect(box.emails.bulkAction).not.toHaveBeenCalled();
  });
});

describe('the highlight after a large removal', () => {
  // Breaks: after the user said yes, the highlight is on nothing and j starts at the top.
  it('goes to the row after the ticked ones once the user said yes', async () => {
    await open(Array.from({ length: 60 }, (_, i) => mail(`m${i}`, `T${i}`, '|INBOX|read|')));
    highlight('T59');
    await press('a', { metaKey: true });
    await tick('T12');
    await press('d');
    await act(async () => { useConfirmStore.getState().resolve(true); });
    await settle();
    expect(box.where()).toMatchObject({ m59: 'Trash', m13: 'Trash', m12: 'INBOX', m9: 'INBOX' });
    expect(highlighted()).toEqual(['T12']);
  });
});

describe('the rows the keys walk through', () => {
  const sections = [
    { id: 'one', filter: 'unread', maxItems: 5, hideWhenEmpty: false },
    { id: 'two', filter: 'everything_else', maxItems: 5, hideWhenEmpty: false },
  ];

  // Breaks: Cmd+A then d deletes conversations hidden in a collapsed section.
  it('leaves out a collapsed section', async () => {
    localStorage.setItem('sarvinbox-collapsed-sections', JSON.stringify(['one']));
    const all = inbox();
    const section = (...threads: string[]) => {
      const emails = all.filter((row) => threads.includes(row.threadId!));
      return { emails, threads: buildThreads(emails), total: threads.length, page: 0, offset: 0, hasMore: false };
    };
    await open(all, {
      selectedFolderId: 'f-INBOX', inboxType: 'unread_first', inboxSections: sections,
      sectionData: {
        one: section('C'),
        two: section('A', 'D'),
      },
    });
    expect(names()).toEqual(['D', 'A']);
    expect(useSelectionStore.getState().onScreen!.map((t) => t.threadId.split('::').pop())).toEqual(names());
    await press('a', { metaKey: true });
    await press('d');
    expect(box.where()).toMatchObject({ a1: 'Trash', d1: 'Trash', c1: 'INBOX', c2: 'INBOX' });
  });

  // Breaks: the same while the sections are still being read from the database
  // and are made from the page instead.
  it('leaves out a collapsed section made from the page', async () => {
    localStorage.setItem('sarvinbox-collapsed-sections', JSON.stringify(['one']));
    await open(inbox(), { selectedFolderId: 'f-INBOX', inboxType: 'unread_first', inboxSections: sections, sectionData: {} });
    expect(names()).toEqual(['E', 'D', 'B', 'A']);
    expect(useSelectionStore.getState().onScreen!.map((t) => t.threadId.split('::').pop())).toEqual(names());
  });

  // Breaks: j and k skip a row, stop, or open mail while only the list is up.
  it('j, k and the arrows walk through the rows on screen and stop at the ends', async () => {
    await open();
    const walked: unknown[] = [];
    for (const key of ['j', 'ArrowDown', 'j', 'j', 'j', 'j', 'k', 'ArrowUp']) { await press(key); walked.push(...highlighted()); }
    expect(walked).toEqual(['E', 'D', 'C', 'B', 'A', 'A', 'B', 'C']);
    expect(useEmailStore.getState().selectedEmailId).toBeNull();
    act(() => useEmailStore.setState({ highlightedEmailId: null }));
    await press('k');
    expect(highlighted()).toEqual(['A']);
  });

  // Breaks: holding j or the arrow moves one row and stops.
  it('j and the arrow keep walking while they are held', async () => {
    await open();
    await hold('j');
    expect(highlighted()).toEqual(['A']);
    await hold('ArrowUp');
    expect(highlighted()).toEqual(['E']);
  });

  // Breaks: Enter opens a mail that is not on screen, or nothing at all.
  it('Enter and o open the highlighted row, or the first when none is', async () => {
    await open();
    const selectEmail = vi.fn();
    act(() => useEmailStore.setState({ selectEmail } as never));
    highlight('B');
    await press('Enter');
    act(() => useEmailStore.setState({ highlightedEmailId: 'gone' }));
    await press('o');
    act(() => useEmailStore.setState({ highlightedEmailId: null }));
    await press('o');
    // B opens on its latest message, which is your reply, never on the unsent one.
    expect(selectEmail.mock.calls).toEqual([['b-sent'], ['e1'], ['e1']]);
  });

  // Breaks: Right at the last mail of a page does nothing, or lands on the
  // wrong mail of the next page; a held arrow loads mail without end.
  it('Right and Left walk through the open mail, across pages, one per press', async () => {
    await open();
    const selectEmail = vi.fn((id: string) => { useEmailStore.setState({ selectedEmailId: id }); });
    const goToEmailPage = vi.fn(async (page: number) => {
      const rows = page === 1 ? [mail('z1', 'Z', '|INBOX|read|')] : inbox();
      useEmailStore.setState({ emailsPage: page, emails: rows, hasMoreEmails: page === 0 });
    });
    act(() => useEmailStore.setState({ selectEmail, goToEmailPage, selectedEmailId: 'b1', hasMoreEmails: true, emailsPage: 0 } as never));
    await press('ArrowRight');
    await press('ArrowRight');
    expect(goToEmailPage).toHaveBeenLastCalledWith(1);
    await press('ArrowRight');
    await press('ArrowRight', { repeat: true });
    await press('ArrowLeft');
    expect(goToEmailPage).toHaveBeenLastCalledWith(0);
    await press('ArrowLeft', { repeat: true });
    expect(selectEmail.mock.calls.map(([id]) => id)).toEqual(['a1', 'z1', 'a1']);
  });

  // Breaks: while a page loads, a key acts on rows of the page before it.
  it('is empty while the list shows its spinner', async () => {
    await open();
    highlight('D');
    act(() => useEmailStore.setState({ loadingEmails: true }));
    expect(useSelectionStore.getState().onScreen).toEqual([]);
    await press('a', { metaKey: true });
    await press('d');
    expect(box.emails.bulkAction).not.toHaveBeenCalled();
  });
});

describe('opening a row', () => {
  // Breaks: a row in Drafts or Trash opens on a message of another folder, and
  // Delete in the reader then means that one.
  it.each([['f-Trash', 'gone'], ['f-Drafts', 'draft'], ['f-INBOX', 'live']])('in %s it opens on %s', async (folder, id) => {
    await open([
      mail('live', 'M', '|INBOX|'), mail('mine', 'M', '|Sent|read|'), mail('gone', 'M', '|Trash|read|'), mail('draft', 'M', '|Drafts|draft|read|'),
    ], { selectedFolderId: folder });
    const selectEmail = vi.fn();
    act(() => useEmailStore.setState({ selectEmail } as never));
    act(() => rows()[0].click());
    expect(selectEmail).toHaveBeenCalledWith(id);
  });
});

describe('Escape in the search box', () => {
  const box$ = () => document.querySelector<HTMLInputElement>('input[aria-label="Search"]')!;

  // THE regression (ui-consistency-8): Escape in the search box also closed the
  // open email, or left for the Inbox.
  it('clears the search and goes no further', async () => {
    await open();
    const clearSearch = vi.fn();
    act(() => useEmailStore.setState({ clearSearch, searchQuery: 'invoice', searchResults: useEmailStore.getState().emails } as never));
    box$().focus();
    const event = await press('Escape', {}, box$());
    expect(event.defaultPrevented).toBe(true);
    expect(clearSearch).toHaveBeenCalledOnce();
    expect(goTo).not.toHaveBeenCalled();
  });

  it('leaves the box when there is nothing to clear, and other keys pass', async () => {
    await open();
    box$().focus();
    expect((await press('e', {}, box$())).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(box$());
    await press('Escape', {}, box$());
    expect(document.activeElement).not.toBe(box$());
    expect(goTo).not.toHaveBeenCalled();
  });
});
