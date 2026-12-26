// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { toldInNotices } from '../../../helpers/action-notices';
import { createMailWindow, mail, MAILBOX_FOLDERS } from '../../../helpers/mail-window';

/**
 * What a key or button acts on when things are not simple: no list on screen,
 * two accounts with the same thread, a row that is gone, a server that fails.
 *
 * What breaks if this file goes red: an action reaches mail of another account,
 * or guesses at a message the user is not looking at.
 */

let box = createMailWindow([]);
const { useEmailStore } = await import('../../../../src/store/email-store');
const selection = await import('../../../../src/store/selection-store');
const actions = await import('../../../../src/store/conversation-actions');
const { useConfirmStore } = await import('../../../../src/store/confirm-service');
const { useActionNoticeStore } = await import('../../../../src/store/action-notice');
const { buildThreads } = await import('../../../../src/utils/thread-utils');

const initial = { ...useEmailStore.getState() };
const seed = (messages: ReturnType<typeof mail>[], state: Record<string, unknown> = {}, onScreen = false) => {
  box = createMailWindow(messages);
  useEmailStore.setState({
    ...initial, activeAccountId: 'account-a', folders: MAILBOX_FOLDERS as never, inboxType: 'default', selectedFolderId: 'f-INBOX',
    selectedVirtualFolder: null, emails: messages, emailsTotal: messages.length, ...state,
  } as never);
  selection.setOnScreen(onScreen ? buildThreads(messages) : null);
};
const idsOf = (scope: ReturnType<typeof actions.currentScope>) => scope?.conversations.flatMap((c) => c.emails.map((e) => e.id)).sort();
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((done) => { setTimeout(done, 0); }); };

let told: Awaited<ReturnType<typeof toldInNotices>>;
beforeEach(async () => {
  localStorage.clear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  selection.useSelectionStore.setState({ ticked: new Set(), tickedIn: '', onScreen: null, leftovers: new Set(), leftoversIn: '' });
  useActionNoticeStore.setState({ notice: null });
  told = await toldInNotices();
});

describe('what is meant', () => {
  // Breaks: a key with nothing selected acts on the first mail of the list.
  it('is nothing with nothing open, highlighted or ticked', () => {
    seed([mail('a', 'A', '|INBOX|')]);
    expect(actions.keyScope()).toBeNull();
    expect(actions.openScope()).toBeNull();
    expect(actions.tickedScope()).toBeNull();
  });

  // Breaks: an email whose row is gone is replaced by a guess at its siblings.
  it('is nothing when the open email is not loaded', () => {
    seed([mail('a', 'A', '|INBOX|')], { selectedEmailId: 'gone' });
    expect(actions.keyScope()).toBeNull();
  });

  // Breaks: with the list on screen, a key acts on a row that is not in it.
  it('takes the highlighted row from the list on screen, and from the mail loaded without one', () => {
    const rows = [mail('a', 'A', '|INBOX|'), mail('a2', 'A', '|INBOX|')];
    seed(rows, { highlightedEmailId: 'a' }, true);
    expect(idsOf(actions.keyScope())).toEqual(['a', 'a2']);
    seed(rows, { highlightedEmailId: 'a' });
    expect(idsOf(actions.keyScope())).toEqual(['a', 'a2']);
    selection.setOnScreen([]);
    expect(actions.keyScope()).toBeNull();
    // A row the conversation list leaves out is still the one the user is on.
    seed(rows, { highlightedEmailId: 'a', getNavigationThreads: () => [] });
    expect(idsOf(actions.keyScope())).toEqual(['a']);
    seed(rows, { highlightedEmailId: 's', searchQuery: 'x', searchResults: [mail('s', 'S', '|Clients|')], getNavigationThreads: () => [] });
    expect(idsOf(actions.keyScope())).toEqual(['s']);
  });

  // THE multi-account case: thread ids repeat between accounts, and the thread
  // still loaded from the other one was deleted along.
  it('never mixes in a loaded thread of another account', () => {
    const own = mail('own', 'T', '|INBOX|', { accountId: 'account-a' } as never);
    const other = mail('other', 'T', '|INBOX|', { accountId: 'account-b' } as never);
    seed([own], { selectedEmailId: 'own', threadEmails: [other], threadAccountId: 'account-b' });
    expect(idsOf(actions.openScope())).toEqual(['own']);
    seed([own], { selectedEmailId: 'own', threadEmails: [mail('sibling', 'T', '|INBOX|')], threadAccountId: 'account-a' });
    expect(idsOf(actions.openScope())).toEqual(['own', 'sibling']);
    seed([own], { selectedEmailId: 'own', threadEmails: [mail('elsewhere', 'U', '|INBOX|')] });
    expect(idsOf(actions.openScope())).toEqual(['own']);
  });

  // Breaks: a cited email beside the chat takes the ticked rows or the inbox row behind it.
  it('a cited email stands alone', () => {
    const rows = [mail('a', 'A', '|INBOX|'), mail('a2', 'A', '|INBOX|')];
    seed(rows, { selectedEmailId: 'a', threadEmails: [rows[0]], threadAccountId: 'account-a' }, true);
    selection.tickOnly(['account-a::A', 'A']);
    expect(idsOf(actions.keyScope({ detached: true }))).toEqual(['a']);
    seed(rows, { selectedEmailId: 'a', threadEmails: [] }, true);
    expect(actions.keyScope({ detached: true })).toBeNull();
  });
});

describe('taking conversations out of the list', () => {
  const rows = () => [
    mail('a', 'A', '|INBOX|read|'), mail('mine', 'A', '|Sent|read|'), mail('b', 'B', '|INBOX|read|'), mail('c', 'C', '|INBOX|read|'),
  ];

  // Breaks: a refused archive leaves the conversation hidden for good.
  it('a refused archive brings everything back', async () => {
    seed(rows(), { highlightedEmailId: 'a' }, true);
    box.emails.bulkAction.mockResolvedValue({ success: false, error: 'NO' } as never);
    expect(actions.removeConversations('archive', actions.keyScope()!)).toBe(true);
    expect([...selection.useSelectionStore.getState().leftovers]).toEqual(['mine']);
    await flush();
    expect(selection.useSelectionStore.getState().leftovers.size).toBe(0);
    expect(useEmailStore.getState().emails.map((row) => row.id).sort()).toEqual(['a', 'b', 'c', 'mine']);
    expect(told).toHaveBeenCalled();
  });

  // Breaks: one conversation of one message loses its Undo, or is sent twice.
  it('an email on its own goes through its own action, once', async () => {
    for (const [action, call] of [['archive', 'archive'], ['spam', 'moveToSpam'], ['notspam', 'moveFromSpam']] as const) {
      seed(rows(), { highlightedEmailId: action === 'notspam' ? 'j' : 'b', ...(action === 'notspam' ? { selectedFolderId: 'f-Spam', emails: [mail('j', 'J', '|Spam|')] } : {}) });
      expect(actions.removeConversations(action, actions.keyScope()!)).toBe(true);
      await flush();
      expect(box.emails[call]).toHaveBeenCalledOnce();
      expect(box.emails.bulkAction).not.toHaveBeenCalled();
      // THE regression (KEYS-R1): the report was about this one mail, so main
      // blocked whoever answered and not who started the conversation.
      if (action === 'spam') expect(box.emails.moveToSpam).toHaveBeenCalledWith('b', expect.anything(), true);
    }
  });

  // Breaks: a row's button moves the highlight although another row was removed.
  it('a row removed elsewhere leaves the highlight and the open email alone', async () => {
    seed(rows(), { highlightedEmailId: 'c' }, true);
    const row = selection.navigableThreads().find((t) => t.emails.some((e) => e.id === 'b'))!;
    actions.removeConversations('delete', actions.rowScope(row));
    await flush();
    expect(useEmailStore.getState().highlightedEmailId).toBe('c');
    expect(box.where()).toMatchObject({ b: 'Trash', c: 'INBOX' });
  });

  // Breaks: in split view, removing the open conversation from its row leaves
  // the reader open on the Sent copy that stayed.
  it('closes the reader when its own row is removed', async () => {
    const all = rows();
    seed(all, { selectedEmailId: 'a', threadEmails: all.slice(0, 2) }, true);
    const row = selection.navigableThreads().find((t) => t.emails.some((e) => e.id === 'a'))!;
    actions.removeConversations('archive', actions.rowScope(row));
    expect(useEmailStore.getState().selectedEmailId).toBeNull();
    await flush();
    expect(box.where()).toMatchObject({ a: 'Archive', mine: 'Sent' });
  });

  // Breaks: nothing happens and nothing says why.
  it('answers no and says why when there is nothing to take', () => {
    seed([mail('mine', 'A', '|Sent|')], { highlightedEmailId: 'mine' });
    expect(actions.removeConversations('archive', actions.keyScope()!)).toBe(false);
    expect(useActionNoticeStore.getState().notice?.text).toMatch(/Nothing was archived/);
    expect(actions.fileConversations('move', { ...actions.keyScope()!, conversations: [] }, 'f-Clients')).toBe(false);
  });

  // Breaks: a failed move loses the mail from the screen until a restart.
  it('a failed move brings the mail back', async () => {
    seed(rows(), { highlightedEmailId: 'a' }, true);
    box.emails.moveToFolder.mockResolvedValue({ success: false, error: 'NO' } as never);
    expect(actions.fileConversations('move', actions.keyScope()!, 'f-Clients')).toBe(true);
    await flush();
    expect(useEmailStore.getState().emails.map((row) => row.id)).toContain('a');
    expect(selection.isLeftover({ emails: rows().slice(0, 2) }, selection.useSelectionStore.getState().leftovers)).toBe(false);
  });
});

// THE regression (5-34): "Cancel" in "Delete forever" left nothing ticked, so
// the choice of twenty rows had to be made again.
describe('the ticks of rows that are taken away', () => {
  const trash = () => [mail('a', 'A', '|Trash|read|'), mail('b', 'B', '|Trash|read|'), mail('c', 'C', '|Trash|read|')];
  const ticked = () => [...selection.useSelectionStore.getState().ticked].sort();
  const keys = () => selection.navigableThreads().map((t) => t.threadId).slice(0, 2).sort();
  const deleteTwo = () => {
    seed(trash(), { selectedFolderId: 'f-Trash' }, true);
    selection.tickOnly(keys());
    const chosen = ticked();
    expect(chosen).toHaveLength(2);
    actions.removeConversations('delete', actions.keyScope()!);
    return chosen;
  };
  const answer = async (yes: boolean) => { useConfirmStore.getState().resolve(yes); await flush(); };

  it('stay after Cancel, and while the question is open', async () => {
    const chosen = deleteTwo();
    expect(useConfirmStore.getState().current).not.toBeNull();
    expect(ticked()).toEqual(chosen);
    await answer(false);
    expect(ticked()).toEqual(chosen);
    // Something else changes later: the ticks are not taken along.
    useEmailStore.setState({ emails: [] });
    expect(ticked()).toEqual(chosen);
  });

  it('go with the rows after a yes, before the server has answered', async () => {
    deleteTwo();
    let done!: (value: unknown) => void;
    box.emails.bulkAction.mockImplementationOnce((() => new Promise((resolve) => { done = resolve; })) as never);
    await answer(true);
    expect(box.emails.bulkAction).toHaveBeenCalledOnce();
    expect(ticked()).toEqual([]);
    done({ success: true, data: {} });
    await flush();
  });

  it('go at once with rows that ask nothing, moved or archived', async () => {
    for (const act of [() => actions.removeConversations('archive', actions.keyScope()!), () => actions.fileConversations('move', actions.keyScope()!, 'f-Clients')]) {
      seed([mail('a', 'A', '|INBOX|'), mail('b', 'B', '|INBOX|')], {}, true);
      selection.tickOnly(keys());
      act();
      expect(ticked()).toEqual([]);
      await flush();
    }
  });

  // Breaks: a copy, which leaves the rows where they are, takes the choice away.
  it('stay after a copy', async () => {
    seed([mail('a', 'A', '|INBOX|'), mail('b', 'B', '|INBOX|')], {}, true);
    selection.tickOnly(keys());
    actions.fileConversations('copy', actions.keyScope()!, 'f-Clients');
    await flush();
    expect(ticked()).toHaveLength(2);
  });
});

describe('taking one draft of a conversation', () => {
  const draft = (id: string, threadId: string) => mail(id, threadId, '|Drafts|draft|read|');
  const onScreen = () => selection.navigableThreads().map((t) => t.threadId.split('::').pop());
  /** The server takes its time over the next call of `name`. */
  const slow = (name: 'bulkAction' | 'moveToFolder') => {
    let answer!: () => void;
    const real = box.emails[name].getMockImplementation() as (...args: unknown[]) => Promise<unknown>;
    box.emails[name].mockImplementationOnce((async (...args: unknown[]) => { await new Promise<void>((done) => { answer = done; }); return real(...args); }) as never);
    return () => answer();
  };

  // THE regression: delete an unsent reply, and the mail it answers was gone
  // from the Inbox for as long as the server took.
  it.each([['the Inbox', {}], ['All Email', { selectedFolderId: null, selectedVirtualFolder: 'virtual-all' }]])('leaves the conversation in %s while the server is busy, and after', async (_view, view) => {
    const rows = [mail('a', 'A', '|INBOX|read|'), mail('m', 'M', '|INBOX|read|'), draft('md', 'M'), mail('b', 'B', '|INBOX|read|')];
    seed(rows, { selectedEmailId: 'md', threadEmails: rows.slice(1, 3), ...view });
    const answer = slow('bulkAction');
    actions.removeConversations('delete', actions.openScope()!);
    await flush();
    expect(onScreen()).toEqual(['B', 'M', 'A']);
    answer();
    await flush();
    expect(onScreen()).toEqual(['B', 'M', 'A']);
    expect(box.where()).toMatchObject({ md: 'Trash', m: 'INBOX' });
  });

  // THE regression: of two drafts to the same person one was moved, and the
  // other was not in Drafts until the folder was opened again.
  it.each(['delete', 'move'] as const)('the other draft stays in Drafts (%s)', async (how) => {
    const rows = [draft('n', 'N'), mail('m', 'M', '|INBOX|read|'), draft('md1', 'M'), draft('md2', 'M')];
    seed(rows, { selectedFolderId: 'f-Drafts', selectedEmailId: 'md2', threadEmails: rows.slice(1) });
    if (how === 'delete') actions.removeConversations('delete', actions.openScope()!);
    else actions.fileConversations('move', actions.openScope()!, 'f-Clients');
    expect(onScreen()).toEqual(['M', 'N']);
    await flush();
    expect(onScreen()).toEqual(['M', 'N']);
    expect(box.where()).toMatchObject({ md1: 'Drafts', md2: how === 'delete' ? 'Trash' : 'Clients', m: 'INBOX' });
  });

  // Breaks: the last draft goes and the mail it answered is listed as a draft.
  it('the mail it answered does not show up in Drafts', async () => {
    const rows = [draft('n', 'N'), mail('m', 'M', '|INBOX|read|'), draft('md', 'M')];
    seed(rows, { selectedFolderId: 'f-Drafts', selectedEmailId: 'md', threadEmails: rows.slice(1) });
    actions.fileConversations('move', actions.openScope()!, 'f-Clients');
    await flush();
    expect(onScreen()).toEqual(['N']);
  });
});

describe('leftovers', () => {
  // Breaks: a new reply to an archived conversation stays invisible.
  it('hide a row only while it is nothing else', () => {
    seed([mail('mine', 'A', '|Sent|')]);
    const release = selection.hideLeftovers(['mine']);
    expect(selection.navigableThreads()).toEqual([]);
    useEmailStore.setState({ emails: [mail('mine', 'A', '|Sent|'), mail('new', 'A', '|INBOX|')] });
    expect(selection.navigableThreads()).toHaveLength(1);
    release();
    expect(selection.useSelectionStore.getState().leftovers.size).toBe(0);
  });

  // Breaks: rows hidden in one folder are missing from another, or a late
  // answer shows rows that a newer action has hidden.
  it('belong to their view', () => {
    seed([mail('mine', 'A', '|Sent|')]);
    const release = selection.hideLeftovers(['mine']);
    useEmailStore.setState({ selectedFolderId: 'f-Sent' });
    expect(selection.navigableThreads()).toHaveLength(1);
    selection.hideLeftovers(['other']);
    release();
    expect([...selection.useSelectionStore.getState().leftovers]).toEqual(['other']);
    expect(selection.hideLeftovers([])()).toBeUndefined();
  });
});

describe('ticks', () => {
  // Breaks: Cmd+A with no list eats the key, or ticks nothing and says it did.
  it('need a list with rows', () => {
    seed([]);
    expect(selection.setAllTicks()).toBe(false);
    selection.setOnScreen([]);
    expect(selection.setAllTicks()).toBe(false);
  });

  // Breaks: the key pressed right after a change of folder deletes what was
  // ticked in the folder before.
  it('count only in the view they were made in', () => {
    const rows = [mail('a', 'A', '|INBOX|'), mail('b', 'B', '|INBOX|')];
    seed(rows, {}, true);
    selection.setAllTicks();
    expect(idsOf(actions.tickedScope())).toEqual(['a', 'b']);
    useEmailStore.setState({ selectedFolderId: 'f-Clients' });
    expect(actions.tickedScope()).toBeNull();
    // A tick made here starts from nothing, not from the ones made there.
    selection.toggleTick(selection.navigableThreads()[0].threadId);
    expect(actions.tickedScope()!.conversations).toHaveLength(1);
    selection.toggleAllTicks();
    expect(actions.tickedScope()!.conversations).toHaveLength(2);
    selection.toggleAllTicks();
    expect(actions.tickedScope()).toBeNull();
  });

  // Breaks: ticks follow the user to a second page of a section, where the rows differ.
  it('end when a section turns its page', () => {
    const state = { sectionData: { one: { page: 0 } } };
    expect(selection.mailViewKey(state)).not.toBe(selection.mailViewKey({ sectionData: { one: { page: 1 } } }));
    expect(selection.mailViewKey(state)).toBe(selection.mailViewKey({}));
  });
});
