// @vitest-environment happy-dom
import type { EmailRecord } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EmailDetailContext } from '../../../../../src/components/email-detail/types';
import { toldInNotices } from '../../../../helpers/action-notices';
import { createMailWindow, mail, MAILBOX_FOLDERS } from '../../../../helpers/mail-window';
import { act, cleanup, render, settle } from '../../../../helpers/render';

/**
 * The reader's toolbar, its label chips and the keys on an open email, with the
 * real reader hook, toolbar, keys and store over one mailbox.
 *
 * What breaks if this file goes red: Delete on an open draft sends the mail it
 * answers to Trash and keeps the draft; Archive takes your own reply out of
 * Sent; Move and Copy take only the oldest message; or the button and its key
 * do different things.
 */

vi.mock('../../../../../src/services/ai-service', () => ({
  getDefaultProvider: () => null, getAIHealth: () => ({ healthy: true, reason: '' }), getCurrentUserEmail: () => 'me@example.test',
  buildPolishThreadContext: () => '', detectSignature: vi.fn(), makeAICompletion: vi.fn(), loadAIFeatures: () => [],
}));
vi.mock('../../../../../src/services/ai-features', () => ({
  isConversationModeEnabled: () => false, isAutoChatViewEnabled: () => false, isAutoChatExtractEnabled: () => false,
}));
vi.mock('../../../../../src/components/email-list/SnoozeDropdown', () => ({
  SnoozeDropdown: ({ onSnooze, onUnsnooze }: any) => (
    <div data-snooze-menu>
      <button onClick={(e) => onSnooze('', 9_999_999_999, e)}>Tomorrow</button>
      <button onClick={() => onUnsnooze('')}>Unsnooze</button>
    </div>
  ),
}));
vi.mock('../../../../../src/components/FolderPicker', () => ({
  FolderPicker: ({ title, onPick }: { title: string; onPick: (id: string) => void }) => <button aria-label={title} onClick={() => onPick('f-Clients')} />,
}));
vi.mock('../../../../../src/components/LabelMenu', () => ({
  LabelMenu: ({ onToggle }: { onToggle: (name: string, on: boolean) => void }) => (
    <><button aria-label="Add label" onClick={() => onToggle('Work', true)} /><button aria-label="Remove label" onClick={() => onToggle('Work', false)} /></>
  ),
}));
// What EmailDetail draws around the toolbar and the labels.
vi.mock('../../../../../src/components/email-detail/EmailCard', () => ({ EmailCard: () => null }));
vi.mock('../../../../../src/components/email-detail/ThreadList', () => ({ ThreadList: () => null }));
vi.mock('../../../../../src/components/email-detail/FollowUpBanner', () => ({ FollowUpBanner: () => null }));
vi.mock('../../../../../src/components/ThreadSummary', () => ({ ThreadSummary: () => null }));
vi.mock('../../../../../src/components/InlineReply', () => ({ InlineReply: () => null }));
vi.mock('../../../../../src/components/InlineForward', () => ({ InlineForward: () => null }));
vi.mock('../../../../../src/components/email-detail/EmailMenu', () => ({ EmailMenu: () => null }));

let box = createMailWindow([]);
const { useEmailStore } = await import('../../../../../src/store/email-store');
const { useSelectionStore } = await import('../../../../../src/store/selection-store');
const { useActionNoticeStore } = await import('../../../../../src/store/action-notice');
const { onMessagesDeleted } = await import('../../../../../src/store/deleted-drafts');
const { useConfirmStore } = await import('../../../../../src/store/confirm-service');
const { useEmailDetail } = await import('../../../../../src/components/email-detail/hooks/useEmailDetail');
const { EmailDetail } = await import('../../../../../src/components/email-detail/EmailDetail');
const { MailDetailWithPanels } = await import('../../../../../src/components/extensions/MailDetailWithPanels');
const { EmailToolbar } = await import('../../../../../src/components/email-detail/EmailToolbar');
const { useKeyboardShortcuts } = await import('../../../../../src/hooks/useKeyboardShortcuts');

let ctx: EmailDetailContext | null = null;
function Reader({ cited = false }: { cited?: boolean }) {
  ctx = useEmailDetail(cited ? { threadOnly: true } : {});
  useKeyboardShortcuts({ setActiveSection: vi.fn(), focusSearch: vi.fn(), allowListNavigation: !cited });
  return ctx ? <EmailToolbar ctx={ctx} /> : null;
}

const key = async (name: string, init: KeyboardEventInit = {}) => {
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init })); });
  await settle();
};
const click = async (label: string) => {
  await act(async () => { document.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.click(); });
  await settle();
};
const openId = () => useEmailStore.getState().selectedEmailId;
const notice = () => useActionNoticeStore.getState().notice?.text ?? null;

/** B, then the conversation under test, then A. The open one has mail everywhere. */
const mailbox = () => [
  mail('a1', 'A', '|INBOX|read|'),
  mail('first', 'M', '|INBOX|read|Work|'), mail('filed', 'M', '|Clients|read|'), mail('mine', 'M', '|Sent|read|'),
  mail('latest', 'M', '|INBOX|read|Work|'), mail('gone', 'M', '|Trash|read|'), mail('draft', 'M', '|Drafts|draft|read|'),
  mail('b1', 'B', '|INBOX|read|'),
];

const initial = { ...useEmailStore.getState() };
async function openMail(id: string, { rows = mailbox(), view = { selectedFolderId: 'f-INBOX' } as Record<string, unknown>, cited = false, thread }: {
  rows?: EmailRecord[]; view?: Record<string, unknown>; cited?: boolean; thread?: EmailRecord[];
} = {}) {
  box = createMailWindow(rows);
  const shown = await box.emails.list(typeof view.selectedFolderId === 'string' ? view.selectedFolderId : 'f-INBOX');
  const open = rows.find((row) => row.id === id)!;
  const siblings = rows.filter((row) => row.threadId === open.threadId);
  const live = siblings.filter((row) => !row.tags!.includes('|Trash|'));
  act(() => useEmailStore.setState({
    ...initial, activeAccountId: 'account-a', folders: MAILBOX_FOLDERS as never, inboxType: 'default', viewMode: 'no-split',
    selectedFolderId: null, selectedVirtualFolder: null, emails: shown.data, emailsTotal: 3, loadingEmails: false,
    selectedEmailId: id, threadEmails: thread ?? (live.length > 0 ? live : siblings), ...(cited ? { threadAccountId: 'account-a' } : {}), ...view,
  } as never));
  const mounted = render(<Reader cited={cited} />);
  await settle();
  return mounted;
}

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  useSelectionStore.setState({ ticked: new Set(), tickedIn: '', onScreen: null, leftovers: new Set(), leftoversIn: '' });
  useActionNoticeStore.setState({ notice: null });
  window.alert = vi.fn();
});
afterEach(() => {
  cleanup();
  useConfirmStore.setState({ current: null });
  vi.restoreAllMocks();
});

describe('an open draft', () => {
  // THE regression (mail-list-2): the toolbar sent the received mail to Trash
  // and left the draft; the key took the whole conversation.
  it.each([['the button', () => click('Delete')], ['the key', () => key('d')]])('%s deletes the draft and keeps the mail it answers', async (_by, remove) => {
    await openMail('draft');
    await remove();
    expect(box.where()).toMatchObject({ draft: 'Trash', first: 'INBOX', latest: 'INBOX', filed: 'Clients', mine: 'Sent' });
    // The reader does not stay on, or open, the mail that was answered.
    expect(['first', 'filed', 'mine', 'latest', 'draft']).not.toContain(openId());
  });

  // Breaks: the composer of the deleted draft does not learn of it and writes the draft again as it closes;
  // or the one of an answer that stays in Drafts throws away what was typed since its last save.
  it.each([
    ['the open draft', 'draft', () => key('d'), ['<draft@example.test>']],
    ['a conversation, but not the draft in it', 'latest', () => key('d'), ['<first@example.test>', '<filed@example.test>', '<mine@example.test>', '<latest@example.test>']],
    ['nothing: it is archived', 'latest', () => key('e'), null],
  ])('tells the open composers what was deleted: %s', async (_what, open, press, expected) => {
    const told = vi.fn();
    const stop = onMessagesDeleted(told);
    await openMail(open);
    await press();
    stop();
    // One announcement per message: each delete can end differently.
    expect(told.mock.calls.flatMap(([ids]) => [...ids]).sort()).toEqual([...(expected ?? [])].sort());
  });

  // Breaks: Move files the received mail with the draft.
  it('Move and Copy take the draft alone', async () => {
    await openMail('draft');
    await click('Copy to folder');
    expect(box.emails.copyToFolder.mock.calls.map(([id]) => id)).toEqual(['draft']);
    await click('Move to folder');
    expect(box.where()).toMatchObject({ draft: 'Clients', latest: 'INBOX', mine: 'Sent' });
  });

  // Breaks: Archive on a draft archives the mail it answers.
  it('cannot be archived or reported, and says so', async () => {
    await openMail('draft', { view: { selectedFolderId: 'f-Drafts' } });
    await key('e');
    expect(notice()).toBe('A draft cannot be archived.');
    await click('Report spam');
    expect(notice()).toBe('A draft cannot be reported as spam.');
    expect(box.emails.bulkAction).not.toHaveBeenCalled();
    expect(openId()).toBe('draft');
  });

  // Breaks: autosave replaces the draft's row while it is open; Delete in that
  // moment took the received mail, because the draft's id was gone.
  it('is still the only target right after it was saved again', async () => {
    await openMail('draft');
    const resaved = { ...box.box.messages.find((row) => row.id === 'draft')!, id: 'draft-2' };
    box.box.messages = [...box.box.messages.filter((row) => row.id !== 'draft'), resaved];
    act(() => useEmailStore.setState((state) => ({
      emails: state.emails.map((row) => (row.id === 'draft' ? resaved : row)),
      threadEmails: state.threadEmails.map((row) => (row.id === 'draft' ? resaved : row)),
    })));
    await settle();
    await click('Delete');
    expect(box.where()).toMatchObject({ 'draft-2': 'Trash', latest: 'INBOX', first: 'INBOX' });
  });

  // Breaks: with the new row not there yet, Delete guesses and takes received mail.
  it('takes nothing while its row is being replaced', async () => {
    await openMail('draft');
    act(() => useEmailStore.setState((state) => ({
      emails: state.emails.filter((row) => row.id !== 'draft'), threadEmails: state.threadEmails.filter((row) => row.id !== 'draft'),
    })));
    await settle();
    if (document.querySelector('[aria-label="Delete"]')) await click('Delete');
    await key('d');
    expect(box.emails.bulkAction).not.toHaveBeenCalled();
    expect(box.emails.moveToTrash).not.toHaveBeenCalled();
    expect(box.where()).toMatchObject({ first: 'INBOX', latest: 'INBOX', draft: 'Drafts' });
  });
});

describe('an open conversation', () => {
  // THE regression (mail-list-8, reader-6): your reply left Sent, your draft
  // left Drafts, and mail filed elsewhere came along.
  it.each([['the button', () => click('Archive')], ['the key', () => key('e')]])('%s archives the received mail in the Inbox and opens the next one', async (_by, archive) => {
    await openMail('latest');
    await archive();
    expect(box.where()).toMatchObject({ first: 'Archive', latest: 'Archive', filed: 'Clients', mine: 'Sent', draft: 'Drafts', gone: 'Trash' });
    expect(openId()).toBe('a1');
  });

  // THE regression: with the next email opening by itself, a key held for half
  // a second archived, reported or deleted one unread email after another.
  it.each([['e', {}, 'Archive'], ['d', {}, 'Trash'], ['!', { shiftKey: true }, 'Spam']] as const)('%s held down takes the open conversation alone', async (name, init, folder) => {
    await openMail('b1', { rows: [mail('a1', 'A', '|INBOX|read|'), mail('m1', 'M', '|INBOX|read|'), mail('m2', 'M', '|INBOX|read|'), mail('b1', 'B', '|INBOX|read|'), mail('b2', 'B', '|INBOX|read|')] });
    await key(name, init);
    for (let i = 0; i < 4; i++) await key(name, { ...init, repeat: true });
    expect(box.where()).toEqual({ b1: folder, b2: folder, m1: 'INBOX', m2: 'INBOX', a1: 'INBOX' });
  });

  // Breaks: a long conversation opened on your own reply stays open on that
  // reply after it was archived, or closes although the user said no.
  it('a long conversation closes once the user said yes, and only then', async () => {
    const rows = [
      ...Array.from({ length: 25 }, (_, i) => mail(`r${i}`, 'M', '|INBOX|read|')), mail('mine', 'M', '|Sent|read|'), mail('a1', 'A', '|INBOX|read|'),
    ];
    await openMail('mine', { rows });
    for (const [answer, open] of [[false, 'mine'], [true, null]] as const) {
      await click('Archive');
      expect(openId()).toBe('mine');
      await act(async () => { useConfirmStore.getState().resolve(answer); });
      await settle();
      expect(openId()).toBe(open);
    }
    expect(box.where()).toMatchObject({ r0: 'Archive', r24: 'Archive', mine: 'Sent', a1: 'INBOX' });
  });

  // Breaks: at the end of the list the reader stays on the archived mail, or
  // jumps back to one the user has read.
  it('closes at the end of the list', async () => {
    await openMail('a1');
    await click('Archive');
    expect(box.where()).toMatchObject({ a1: 'Archive' });
    expect(openId()).not.toBe('a1');
  });

  // Breaks: deleting one email can no longer be undone.
  it.each([['the button', () => click('Delete')], ['the key', () => key('d')]])('an email on its own keeps its Undo (%s)', async (_by, remove) => {
    await openMail('b1');
    await remove();
    expect(box.emails.bulkAction).not.toHaveBeenCalled();
    expect(useEmailStore.getState().pendingDeletes.map((entry) => entry.emailId)).toEqual(['b1']);
    expect(useEmailStore.getState().emails.some((row) => row.id === 'b1')).toBe(false);
    await act(async () => { await useEmailStore.getState().undoDelete(); });
    expect(useEmailStore.getState().emails.some((row) => row.id === 'b1')).toBe(true);
    expect(box.where()).toMatchObject({ b1: 'INBOX' });
  });

  // Breaks: Delete leaves your copy in Sent, takes what is already in Trash again, or
  // takes the answer you have not sent yet along: that one stays in Drafts.
  it('Delete takes everything that is not in Trash yet, but no unsent draft', async () => {
    await openMail('latest');
    await click('Delete');
    expect([...box.emails.bulkAction.mock.calls[0][0]].sort()).toEqual(['filed', 'first', 'latest', 'mine']);
    expect(box.where()).toMatchObject({ draft: 'Drafts' });
    expect(openId()).toBe('a1');
  });

  // THE regression (reader-6): Move and Copy took only the oldest message.
  it('Move and Copy take the received mail of this folder', async () => {
    await openMail('latest');
    await click('Copy to folder');
    expect(box.emails.bulkCopyToFolder.mock.calls.map(([ids, folder]) => [ids, folder])).toEqual([[['first', 'latest'], 'f-Clients']]);
    expect(openId()).toBe('latest');
    await click('Move to folder');
    expect(box.where()).toMatchObject({ first: 'Clients', latest: 'Clients', mine: 'Sent', draft: 'Drafts' });
    expect(openId()).toBe('a1');
  });

  // THE regression (reader-6): the label came off the oldest message only, so
  // the conversation stayed in the label.
  it('a label goes on the messages, and comes off every copy', async () => {
    await openMail('latest');
    const setEmailLabel = vi.fn(async (_id: string, _name: string, _on: boolean) => {});
    act(() => useEmailStore.setState({ setEmailLabel } as never));
    await settle();
    await click('Remove label');
    expect(setEmailLabel.mock.calls.map(([id]) => id).sort()).toEqual(['draft', 'filed', 'first', 'latest', 'mine']);
    setEmailLabel.mockClear();
    await click('Add label');
    expect(setEmailLabel.mock.calls.map(([id]) => id).sort()).toEqual(['filed', 'first', 'latest', 'mine']);
  });

  // THE regression (reader-6): the x of a label chip took it off one message.
  it('the x of a label takes it off the whole conversation', async () => {
    const mounted = await openMail('latest');
    mounted.unmount();
    const setEmailLabel = vi.fn(async (_id: string, _name: string, _on: boolean) => {});
    act(() => useEmailStore.setState({ setEmailLabel, labels: [{ id: 'l1', name: 'Work', color: '#2563eb' }] } as never));
    render(<EmailDetail />);
    await settle();
    await click('Remove label Work');
    expect(setEmailLabel.mock.calls.map(([id, name, on]) => [id, name, on]).sort()).toEqual(
      ['draft', 'filed', 'first', 'latest', 'mine'].map((id) => [id, 'Work', false]),
    );
  });

  // Breaks: snooze sends your own draft to sleep, or misses a message.
  it('snoozes the messages from the menu its key opens', async () => {
    await openMail('latest');
    const snoozeEmails = vi.fn(async (_ids: readonly string[], _until: number) => {});
    const unsnoozeEmails = vi.fn(async (_ids: readonly string[]) => {});
    act(() => useEmailStore.setState({ snoozeEmails, unsnoozeEmails } as never));
    await key('b');
    const menu = [...document.querySelectorAll<HTMLElement>('[data-snooze-menu] button')];
    expect(menu).toHaveLength(2);
    await act(async () => { menu[1].click(); });
    await act(async () => { menu[0].click(); });
    await settle();
    expect(snoozeEmails.mock.calls.map(([ids]) => [...ids].sort())).toEqual([['filed', 'first', 'latest', 'mine']]);
    expect(unsnoozeEmails.mock.calls.map(([ids]) => [...ids].sort())).toEqual([['draft', 'filed', 'first', 'latest', 'mine']]);
  });

  // THE regression (review of LT-001): Snooze on the last loaded mail of a section went on with the next section,
  // past the mail of this one that was not loaded yet. And it asks the mail's own account, whichever is open by then.
  it.each([false, true])('goes on with the rest of the section after a snooze (another account opened meanwhile: %s)', async (leaves) => {
    const rows = [...Array.from({ length: 3 }, (_, i) => mail(`old${i}`, `old${i}`, '|INBOX|read|')), ...Array.from({ length: 9 }, (_, i) => mail(`u${8 - i}`, `u${8 - i}`, '|INBOX|'))];
    await openMail('u4', { rows, view: {
      selectedFolderId: 'f-INBOX', inboxType: 'unread_first',
      inboxSections: [{ id: 's1', filter: 'unread', maxItems: 5, hideWhenEmpty: false }, { id: 's2', filter: 'everything_else', maxItems: 5, hideWhenEmpty: false }],
    } });
    const set = vi.fn(async (_id: string, _until: number, _account?: string) => ({ success: true }));
    window.electronAPI.snooze = { ...window.electronAPI.snooze, set } as never;
    await act(async () => { await useEmailStore.getState().refreshInboxView(); });
    await settle();
    expect(useEmailStore.getState().sectionData.s1.emails.map((row) => row.id)).toEqual(['u0', 'u1', 'u2', 'u3', 'u4']);
    await act(async () => {
      void ctx!.handleSnoozeThread(9_999_999_999);
      if (leaves) useEmailStore.setState({ activeAccountId: 'account-b', emails: [], sectionData: {}, sectionScope: null, selectedEmailId: null, threadEmails: [] } as never);
    });
    for (let i = 0; i < 4; i++) await act(async () => { await new Promise((done) => { setTimeout(done, 0); }); });
    expect(set.mock.calls).toEqual([['u4', 9_999_999_999, 'account-a']]);
    expect(openId()).toBe(leaves ? null : 'u5');
  });

  // Breaks: beside the list, b for a ticked or highlighted row opens the reader's menu.
  it('does not open its snooze menu for a row of the list', async () => {
    await openMail('latest');
    act(() => { document.dispatchEvent(new CustomEvent('sarvinbox:open-snooze', { detail: { kind: 'highlighted', threadId: 'A' } })); });
    expect(document.querySelector('[data-snooze-menu]')).toBeNull();
  });

  // Breaks: Mark as unread leaves the conversation read, stays on it, or marks
  // the user's own reply in Sent as unread too.
  it('Mark as unread marks the newest received message and leaves', async () => {
    await openMail('latest');
    const marked = vi.fn(async (_id: string, _read: boolean) => {});
    act(() => useEmailStore.setState({ markAsRead: marked } as never));
    await settle();
    await click('Mark as unread');
    expect(marked.mock.calls.filter(([, read]) => !read).map(([id]) => id)).toEqual(['latest']);
  });

  // Breaks: Shift+U leaves the mail open, where it is marked read again at once;
  // Shift+I closes it.
  it('Shift+U marks the open mail unread and closes it, Shift+I keeps it open', async () => {
    await openMail('latest');
    const bulkMarkRead = vi.fn();
    act(() => useEmailStore.setState({ bulkMarkRead } as never));
    await key('I', { shiftKey: true });
    expect(openId()).toBe('latest');
    await key('U', { shiftKey: true });
    expect(openId()).toBeNull();
    expect(bulkMarkRead.mock.calls.map(([ids, read]) => [[...ids].sort(), read])).toEqual([
      [['draft', 'filed', 'first', 'latest', 'mine'], true], [['latest'], false],
    ]);
  });

  // Breaks: the next email opens on a message of another folder.
  it('next and previous open the message the view lists', async () => {
    const rows = [
      mail('old', 'O', '|Trash|read|'), mail('live', 'M', '|INBOX|read|'), mail('gone', 'M', '|Trash|read|'), mail('new', 'N', '|Trash|read|'),
    ];
    await openMail('new', { rows, view: { selectedFolderId: 'f-Trash' } });
    act(() => ctx!.handleNextEmail());
    expect(openId()).toBe('gone');
    await settle();
    act(() => ctx!.handlePreviousEmail());
    expect(openId()).toBe('new');
  });
});

describe('Trash and Spam', () => {
  // THE regression (mail-list-2): the toolbar in Trash restored or deleted live mail.
  it('Restore takes the message in Trash, and the reader moves on', async () => {
    await openMail('gone', { view: { selectedFolderId: 'f-Trash' }, thread: mailbox().filter((row) => row.id === 'gone') });
    await click('Restore');
    expect(box.emails.restoreFromTrash.mock.calls.map(([ids]) => ids)).toEqual([['gone']]);
  });

  // Breaks: a refused Restore sends the user to look at a connection that is fine, or leaves one offline without the hint.
  it.each([
    ['connected', false, 'Could not restore 1 message. It remains in Trash. Try again.'],
    ['disconnected', false, 'Could not restore 1 message. It remains in Trash. Check your connection and try again.'],
    ['connected', true, 'Could not restore the message. It remains in Trash. Try again.'],
  ])('says that Restore did not work (%s, failed outright: %s)', async (connectionStatus, isThrown, text) => {
    await openMail('gone', { view: { selectedFolderId: 'f-Trash', connectionStatus }, thread: mailbox().filter((row) => row.id === 'gone') });
    if (isThrown) act(() => useEmailStore.setState({ restoreFromTrash: async () => { throw new Error('no window'); } } as never));
    else box.emails.restoreFromTrash.mockResolvedValueOnce({ success: false, data: { restoredIds: [] } });
    const told = await toldInNotices();
    await click('Restore');
    expect(told).toHaveBeenCalledExactlyOnceWith(text);
  });

  // Breaks: Delete in Trash expunges mail that is still in the Inbox.
  it('Delete in Trash asks, and takes only the message in Trash', async () => {
    const rows = mailbox();
    await openMail('gone', { rows, view: { selectedFolderId: 'f-Trash' }, thread: rows.filter((row) => row.threadId === 'M') });
    await key('d');
    expect(useConfirmStore.getState().current).not.toBeNull();
    expect(openId()).toBe('gone');
    await act(async () => { useConfirmStore.getState().resolve(true); });
    await settle();
    expect(box.where()).toEqual({ a1: 'INBOX', b1: 'INBOX', first: 'INBOX', latest: 'INBOX', filed: 'Clients', mine: 'Sent', draft: 'Drafts' });
  });

  // Breaks: nothing in the reader's toolbar deletes for good, or it does so without asking.
  it('has a Delete forever button that asks first, and only in Trash', async () => {
    const rows = mailbox();
    await openMail('gone', { rows, view: { selectedFolderId: 'f-Trash' }, thread: rows.filter((row) => row.id === 'gone') });
    expect(document.querySelector('[aria-label="Delete"]')).toBeNull();
    await click('Delete forever');
    expect(useConfirmStore.getState().current).not.toBeNull();
    expect(box.where().gone).toBe('Trash');
    await act(async () => { useConfirmStore.getState().resolve(true); });
    await settle();
    expect(box.where()).not.toHaveProperty('gone');
    cleanup();
    await openMail('b1');
    expect(document.querySelector('[aria-label="Delete forever"]')).toBeNull();
  });

  // Breaks: Not spam moves mail of the same conversation that was never in Spam.
  it('Not spam takes the message in Spam', async () => {
    const rows = [mail('real', 'S', '|Clients|read|'), mail('junk', 'S', '|Spam|read|')];
    await openMail('junk', { rows, view: { selectedFolderId: 'f-Spam' } });
    await click('Not spam');
    expect(box.where()).toMatchObject({ junk: 'INBOX', real: 'Clients' });
  });
});

describe('a cited email beside the Inbox Agent', () => {
  // Breaks: the button acts on the mailbox behind the chat, or moves it.
  it('acts on the cited conversation and closes', async () => {
    await openMail('latest', { cited: true, view: { selectedFolderId: 'f-Drafts' } });
    await click('Archive');
    expect(box.where()).toMatchObject({ first: 'Archive', latest: 'Archive', mine: 'Sent', draft: 'Drafts', a1: 'INBOX' });
    expect(openId()).toBeNull();
  });
});

describe('a mail opened from a search', () => {
  const searchView = (selectedFolderId: string, over: Record<string, unknown> = {}) => ({ selectedFolderId, searchQuery: 'elm', searchFolderId: null, searchRange: null, ...over });
  const has = (label: string) => document.querySelector(`[aria-label="${label}"]`) !== null;

  // Breaks: with Trash (or Spam) open behind a search in all mail, a mail that is in the Inbox can only
  // be "restored", which answers that it is no longer in Trash; or it is offered as "Not spam".
  it.each(['f-Trash', 'f-Spam'])('has the actions of its own folder, not of %s behind the search', async (folderId) => {
    const rows = mailbox();
    await openMail('b1', { rows, view: { ...searchView(folderId), searchResults: rows } });
    expect([has('Archive'), has('Delete'), has('Report spam'), has('Restore'), has('Not spam')]).toEqual([true, true, true, false, false]);
    await click('Archive');
    expect(box.where()).toMatchObject({ b1: 'Archive' });
  });

  // Breaks: a mail found in Trash from a search is offered Archive and Delete, and cannot be restored.
  it('can be restored when the search found it in Trash', async () => {
    const rows = mailbox();
    await openMail('gone', { rows, thread: rows.filter((row) => row.id === 'gone'), view: { ...searchView('f-INBOX'), searchResults: rows } });
    expect([has('Restore'), has('Archive')]).toEqual([true, false]);
  });

  const inEveryTrash = () => searchView('f-INBOX', {
    selectedFolderId: null, selectedVirtualFolder: 'virtual-unified', searchQuery: 'in:trash elm',
    // What main answers for All Inboxes: the folder without an id, because each account has its own.
    searchRange: { kind: 'folder', folder: { path: 'Trash', name: 'Trash', specialUse: '\\Trash' }, named: ['trash'] },
  });
  const answer = async (yes: boolean) => { await act(async () => { useConfirmStore.getState().resolve(yes); }); await settle(); };
  const LIVE = { first: 'INBOX', latest: 'INBOX', filed: 'Clients', mine: 'Sent', draft: 'Drafts', a1: 'INBOX', b1: 'INBOX' };

  // THE regression (5-35): "Delete forever" on a mail found in Trash moved the live mail of its
  // conversation to Trash without asking, and left the mail itself where it was.
  it.each([['the button', () => click('Delete forever')], ['the key', () => key('d')]])('found in Trash from All Inboxes, %s deletes that mail alone, after a question', async (_by, remove) => {
    const rows = mailbox();
    await openMail('gone', { rows, view: { ...inEveryTrash(), searchResults: rows.filter((row) => row.id === 'gone') } });
    await remove();
    expect(useConfirmStore.getState().current?.message).toMatch(/Permanently delete 1 message/);
    expect(box.where()).toEqual({ ...LIVE, gone: 'Trash' });
    await answer(false);
    expect(box.where()).toEqual({ ...LIVE, gone: 'Trash' });
    await remove();
    await answer(true);
    expect(box.where()).toEqual(LIVE);
    expect(notice()).toBeNull();
  });

  // Breaks: "This mail is already in Trash. Open Trash to delete it forever", under a button that says
  // Delete forever: in All Inboxes, for another account's Trash too, and beside the Inbox Agent.
  it.each<[string, string, boolean, Record<string, unknown>]>([
    ['All Inboxes', 'Trash', false, {}], ['All Inboxes, for a Gmail account that is not the open one', '[Gmail]/Trash', false, { accountId: 'account-g' }],
    ['the reader beside the Inbox Agent', 'Trash', true, {}],
  ])('a conversation that is only in Trash can be deleted forever from %s', async (_where, folder, cited, more) => {
    const rows = [mail('g1', 'G', `|${folder}|read|`, more), mail('g2', 'G', `|${folder}|read|`, more), mail('a1', 'A', '|INBOX|read|')];
    await openMail('g1', { rows, cited, view: cited ? { selectedFolderId: 'f-INBOX' } : { ...inEveryTrash(), searchResults: rows.slice(0, 2) } });
    await click('Delete forever');
    expect(notice()).toBeNull();
    expect(useConfirmStore.getState().current?.message).toMatch(/Permanently delete 2 messages/);
    await answer(true);
    expect(box.where()).toEqual({ a1: 'INBOX' });
  });

  // Breaks: a live mail opened from a notification while Trash is the open folder has a "Delete
  // forever" that moves it to Trash at once, and a Restore for mail that was never deleted.
  it('a live mail has the buttons of a live mail while Trash is open behind it', async () => {
    await openMail('b1', { view: { selectedFolderId: 'f-Trash' } });
    expect([has('Delete'), has('Archive'), has('Restore'), has('Delete forever')]).toEqual([true, true, false, false]);
  });
});

describe('the place of the open mail in its list', () => {
  const many = () => Array.from({ length: 30 }, (_, i) => mail(`p${29 - i}`, `P${29 - i}`, '|Clients|read|')).reverse();
  const counter = () => /[\d,]+ of [\d,]+/.exec(document.body.textContent ?? '')?.[0] ?? null;

  // THE regression (R-11): at the last mail of a page Older is switched off, or its button and its key
  // disagree; and the first mail of page 2 is called "1 of 30".
  it.each([
    ['the buttons', () => click('Older'), () => click('Newer')], ['the keys', () => key('ArrowRight'), () => key('ArrowLeft')],
  ])('%s go on to the next page, and back', async (_by, older, newer) => {
    const rows = many();
    await openMail('p24', { rows, view: { selectedFolderId: 'f-Clients', emails: rows.slice(0, 25), emailsPage: 0, emailsTotal: 30, hasMoreEmails: true } });
    act(() => useEmailStore.setState({ folders: MAILBOX_FOLDERS.map((folder) => (folder.path === 'Clients' ? { ...folder, totalCount: 30 } : folder)) as never }));
    expect(counter()).toBe('25 of 30');
    await older();
    expect([openId(), counter()]).toEqual(['p25', '26 of 30']);
    await newer();
    expect([openId(), counter()]).toEqual(['p24', '25 of 30']);
  });

  // THE regression (R-11, sections): the last loaded mail of a section is followed by one of the next
  // section, and the rest of its own ("2 of 3") is never shown; or the button and its key disagree.
  it.each([
    ['the buttons', () => click('Older'), () => click('Newer')], ['the keys', () => key('ArrowRight'), () => key('ArrowLeft')],
  ])('%s finish a section before the next one, and the same way back', async (_by, older, newer) => {
    const rows = [...['e3', 'e2', 'e1'].map((id) => mail(id, id, '|INBOX|read|')), ...['s3', 's2', 's1'].map((id) => mail(id, id, '|INBOX|read|starred|'))];
    await openMail('s1', { rows, view: {
      selectedFolderId: 'f-INBOX', inboxType: 'custom', sectionData: {}, sectionScope: null, selectedEmailId: null,
      inboxSections: [{ id: 'one', filter: 'starred', maxItems: 2 }, { id: 'two', filter: 'everything_else', maxItems: 2 }],
    } });
    await act(async () => { await useEmailStore.getState().loadAllSections(); });
    act(() => useEmailStore.getState().selectEmail('s1'));
    await settle();
    const seen = [[openId(), counter()]];
    for (const [go, times] of [[older, 6], [newer, 6]] as const) {
      for (let i = 0; i < times; i++) { await go(); seen.push([openId(), counter()]); }
    }
    const down = [['s1', '1 of 3'], ['s2', '2 of 3'], ['s3', '3 of 3'], ['e1', '1 of 3'], ['e2', '2 of 3'], ['e3', '3 of 3']];
    expect(seen).toEqual([...down, down[5], ...[...down].reverse().slice(1), down[0]]);
  });

  // THE regression (LT-037): the open mail is moved to another folder on the phone, and Older and
  // Newer do nothing, or open the top of the list.
  it.each([
    ['the buttons', () => click('Older'), () => click('Newer')], ['the keys', () => key('ArrowRight'), () => key('ArrowLeft')],
  ])('%s go on from the place of a mail that has left the list', async (_by, older, newer) => {
    const rows = many().slice(0, 5);
    const leave = (id: string) => act(() => useEmailStore.setState((state) => ({ emails: state.emails.filter((row) => row.id !== id), emailsTotal: 4 })));
    for (const [go, next] of [[older, 'p3'], [newer, 'p1']] as const) {
      const mounted = await openMail('p2', { rows, view: { selectedFolderId: 'f-Clients', emails: rows, emailsTotal: 5 } });
      expect(counter()).toBe('3 of 5');
      leave('p2');
      await settle();
      expect([openId(), counter()]).toEqual(['p2', '3 of 4']);
      await go();
      expect(openId()).toBe(next);
      mounted.unmount();
    }
  });

  // THE regression (5-39): "0 of 25", with arrows that do nothing, for a mail opened from Follow-ups.
  it('is not shown for a mail that is not in the list', async () => {
    const rows = [...mailbox(), mail('other', 'O', '|Clients|read|')];
    await openMail('other', { rows });
    expect(document.querySelector('[aria-label="Delete"]')).not.toBeNull();
    expect([counter(), document.querySelector('[aria-label="Older"]'), document.querySelector('[aria-label="Newer"]')]).toEqual([null, null, null]);
  });
});

describe('the keys that scroll an opened mail', () => {
  const scroller = () => document.querySelector('[data-email-detail-scroll]');
  const openReader = async (id: string) => {
    act(() => useEmailStore.setState({ selectedEmailId: id, threadEmails: box.box.messages.filter((row) => row.id === id) }));
    await settle();
  };

  // THE regression (R-33): Space, End and Page Down do nothing until the text was clicked.
  it('go to the mail that was opened, and to the next one', async () => {
    (await openMail('b1')).unmount();
    render(<EmailDetail />);
    await settle();
    expect(document.activeElement).toBe(scroller());
    act(() => (document.activeElement as HTMLElement).blur());
    await openReader('a1');
    expect(document.activeElement).toBe(scroller());
  });

  // THE regression (LT-036): a click on a row of the list leaves the focus on the app's outermost
  // element, and Space, End, Home and Page Down do nothing until the mail is clicked too.
  it('go to a mail that was opened by a click in the list', async () => {
    (await openMail('b1')).unmount();
    render(<div tabIndex={-1} data-app><div data-list>row</div><EmailDetail /></div>);
    act(() => document.querySelector<HTMLElement>('[data-app]')!.focus());
    await openReader('a1');
    expect(document.activeElement).toBe(scroller());
  });

  // Breaks: a mail that opens under a dialog takes the keys away from it.
  it('are left to a dialog beside the mail', async () => {
    (await openMail('b1')).unmount();
    render(<><EmailDetail /><div role="dialog" tabIndex={-1}>Question</div></>);
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    act(() => dialog.focus());
    await openReader('a1');
    expect(document.activeElement).toBe(dialog);
  });

  // Breaks: a mail that opens beside a half-written answer takes the next letters.
  it('are left to the field that is being written in', async () => {
    (await openMail('b1')).unmount();
    render(<><input aria-label="Search" /><EmailDetail /></>);
    const field = document.querySelector('input')!;
    act(() => field.focus());
    await openReader('a1');
    expect(document.activeElement).toBe(field);
  });
});

describe('where an opened mail starts', () => {
  // THE regression of MAIL-07 with "Older": the next conversation showed at the place the
  // one before was left at, far below its first message, which was marked read unseen.
  it('is its top, and a message that joins it moves nothing', async () => {
    (await openMail('b1')).unmount();
    render(<EmailDetail />);
    await settle();
    const pane = document.querySelector('[data-email-detail-scroll]')!;
    const show = async (id: string, thread: string) => {
      act(() => useEmailStore.setState({ selectedEmailId: id, threadEmails: box.box.messages.filter((row) => row.threadId === thread) }));
      await settle();
    };
    const { threadId } = box.box.messages.find((row) => row.id === 'a1')!;
    pane.scrollTop = 900;
    await show('a1', threadId);
    expect(document.querySelector('[data-email-detail-scroll]')).toBe(pane);
    expect(pane.scrollTop).toBe(0);
    pane.scrollTop = 300;
    act(() => useEmailStore.setState({ threadEmails: [{ ...mail('a0', 'A', '|INBOX|read|'), threadId, date: 1 }, ...useEmailStore.getState().threadEmails] }));
    await settle();
    expect(pane.scrollTop).toBe(300);
  });
});

describe('a mail the user sent encrypted', () => {
  // Breaks: Chat view, Print and "Translate" of one's own encrypted mail show
  // its headers and thousands of characters of PGP text.
  it('reaches no view with its source', async () => {
    const source = 'Subject: plan\r\n\r\n-----BEGIN PGP MESSAGE-----';
    const row = (id: string) => ({ ...mail(id, 'A', '|INBOX|read|'), pgpStatus: 'encrypted' as const, contentType: 'text' as const, rawBody: source, cleanBody: 'Encrypted message' });
    await openMail('a1', { rows: [row('a1'), row('a2')] });
    expect(ctx!.threadEmails.length).toBeGreaterThan(0);
    for (const shown of [...ctx!.threadEmails, ctx!.displayEmail]) expect(shown.rawBody).toBe('Encrypted message');
    // The store's own rows are main's, and stay.
    expect(useEmailStore.getState().emails.every((stored) => stored.rawBody === source)).toBe(true);
    // The moment a click opens it, before its conversation is read, the reader has the list's row alone.
    act(() => useEmailStore.setState({ threadEmails: [] }));
    await settle();
    expect(ctx!.threadEmails).toEqual([]);
    expect(ctx!.displayEmail.rawBody).toBe('Encrypted message');
  });
});

describe('the read mark of an opened mail', () => {
  /** Main's side of it: the mark is stored a little later than the window shows it. */
  function markable({ fails = 0 } = {}) {
    let refusals = fails;
    const markRead = vi.fn(async (id: string, read: boolean, _account?: string) => {
      if (refusals-- > 0) return { success: false, error: 'Could not change the read state of this email.' };
      box.box.messages = box.box.messages.map((row) => (row.id === id ? { ...row, tags: read ? `${row.tags}read|` : row.tags!.replace('read|', '') } : row));
      return { success: true };
    });
    const get = vi.fn(async (id: string, _account?: string) => ({ success: true, data: box.box.messages.find((row) => row.id === id) }));
    Object.assign(window.electronAPI.emails, { markRead, get });
    return { markRead, get };
  }
  const unread = () => [mail('a1', 'A', '|INBOX|read|'), mail('u1', 'U', '|INBOX|')];
  const isRead = () => useEmailStore.getState().emails.find((row) => row.id === 'u1')!.tags!.includes('|read|');
  /** The marks go out on timers of 0 ms, one after the other's answer. */
  const timers = async () => { for (let turn = 0; turn < 8; turn++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
  /** The list as it was read a moment before the mark was stored. */
  const staleList = async (stale: EmailRecord[]) => {
    act(() => useEmailStore.setState({ emails: stale }));
    await timers();
  };
  const openUnread = async (calls: { fails?: number } = {}) => {
    (await openMail('a1', { rows: unread() })).unmount();
    const stale = useEmailStore.getState().emails;
    const main = markable(calls);
    act(() => useEmailStore.setState({ selectedEmailId: 'u1', threadEmails: box.box.messages.filter((row) => row.id === 'u1') }));
    render(<Reader />);
    await timers();
    return { ...main, stale };
  };

  // THE regression (5-40): after a delete the next mail's mark goes to the server two or three times.
  it('is sent once, also when an older list brings the mail back as unread', async () => {
    const { markRead, stale } = await openUnread();
    expect(markRead).toHaveBeenCalledTimes(1);
    await staleList(stale);
    await staleList(stale);
    expect(markRead).toHaveBeenCalledTimes(1);
    expect(isRead()).toBe(true);
  });

  // THE regression (LT-032): the list of extension panels comes a moment after the mail, the reader
  // was built a second time to make room for them, and that one marked the mail again.
  it('is sent once when an extension panel comes beside the mail', async () => {
    (await openMail('a1', { rows: unread() })).unmount();
    const stale = useEmailStore.getState().emails;
    const { markRead } = markable();
    let panels = (_answer: unknown) => {};
    Object.assign(window.electronAPI, { extensions: { listPanels: () => new Promise((resolve) => { panels = resolve; }) } });
    act(() => useEmailStore.setState({ selectedEmailId: 'u1', threadEmails: box.box.messages.filter((row) => row.id === 'u1') }));
    render(<MailDetailWithPanels />);
    await timers();
    const reader = document.querySelector('[data-email-detail-scroll]');
    expect(reader).not.toBeNull();
    act(() => useEmailStore.setState({ emails: stale }));
    await act(async () => {
      panels({ success: true, data: [{ extensionId: 'scan', extensionName: 'Scan', panel: { id: 'p', title: 'Scan', surface: 'modal' } }] });
    });
    await timers();
    // The panel is there, beside the same reader.
    expect(document.querySelector('[aria-label="Scan, from Scan"]')).not.toBeNull();
    expect(document.querySelector('[data-email-detail-scroll]')).toBe(reader);
    expect(markRead).toHaveBeenCalledTimes(1);
  });

  // Breaks: a mail is called read that nobody could look up; or a mark that was stored is sent again.
  it('is not sent again when the stored mail cannot be looked up, and the row stays as the list says', async () => {
    const { markRead, get, stale } = await openUnread();
    get.mockResolvedValue({ success: false, error: 'Could not load this email.' } as never);
    for (let turn = 0; turn < 3; turn++) await staleList(stale);
    expect(markRead).toHaveBeenCalledTimes(1);
    expect(isRead()).toBe(false);
  });

  // Breaks: "Mark as unread" on the phone lasts until this computer, where the
  // mail is still open, marks it read again.
  it('is not sent again when another device marked the open mail unread', async () => {
    const { markRead } = await openUnread();
    box.box.messages = box.box.messages.map((row) => (row.id === 'u1' ? { ...row, tags: '|INBOX|' } : row));
    act(() => useEmailStore.setState({ emails: box.box.messages, threadEmails: box.box.messages.filter((row) => row.id === 'u1') }));
    await timers();
    expect(markRead).toHaveBeenCalledTimes(1);
    expect(isRead()).toBe(false);
  });

  // Breaks: a mark that main refused is shown as read, and the badge disagrees with the list.
  it('leaves the mail unread when it was refused', async () => {
    const { markRead } = await openUnread({ fails: 9 });
    expect(markRead).toHaveBeenCalledTimes(1);
    expect(isRead()).toBe(false);
  });

  // Breaks: "Mark as unread" on the open mail is undone by the answer to a question asked before it.
  it('leaves a mail alone that the user marked unread meanwhile', async () => {
    const { markRead, get, stale } = await openUnread();
    let answer = (_value: unknown) => {};
    get.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve as never; }));
    await staleList(stale);
    act(() => useEmailStore.setState({ manuallyMarkedUnreadId: 'u1' }));
    await act(async () => { answer({ success: true, data: box.box.messages.find((row) => row.id === 'u1') }); });
    await timers();
    expect(isRead()).toBe(false);
    expect(markRead).toHaveBeenCalledTimes(1);
  });
});
