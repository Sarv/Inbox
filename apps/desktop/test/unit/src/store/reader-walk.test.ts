// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { fileConversations, openScope, removeConversations } from '../../../../src/store/conversation-actions';
import { useEmailStore } from '../../../../src/store/email-store';
import { needsReaderPage, readerPlace, turnReaderPage } from '../../../../src/store/reader-place';
import { forgetReadRows, pickMail, readOn, wasPicked } from '../../../../src/store/reader-walk';
import { placedSections } from '../../../../src/store/section-rows';
import { useSelectionStore } from '../../../../src/store/selection-store';
import { createMailWindow, mail, MAILBOX_FOLDERS } from '../../../helpers/mail-window';

// Room for a slow CI runner, never a bound on the work: see heavy-test-timeout.ts.
vi.setConfig({ testTimeout: heavyTestTimeout(700) });

/**
 * Reading on with Older through an inbox in sections, or a list of unread mail,
 * and the list the user comes back to: the real store over a small mailbox.
 *
 * What breaks if this file goes red: mail that nobody opened is passed over, or
 * is gone from the Inbox once the reader closes ("26-50 of 98", "No unread
 * emails"), and with it all new mail.
 */
const fresh = { ...useEmailStore.getState() };
const S = () => useEmailStore.getState();
type Box = ReturnType<typeof createMailWindow>;
let main: Box;

const TYPES = {
  unread: { inboxType: 'unread_first', inboxSections: [{ id: 's1', filter: 'unread', maxItems: 25, hideWhenEmpty: false }, { id: 's2', filter: 'everything_else', maxItems: 25, hideWhenEmpty: false }] },
  priority: { inboxType: 'priority_first', inboxSections: [{ id: 's1', filter: 'important_unread', maxItems: 10, hideWhenEmpty: true }, { id: 's2', filter: 'everything_else', maxItems: 25, hideWhenEmpty: false }] },
} as const;
/** `count` conversations, the newest first: a0, a1, … */
const many = (name: string, count: number, tags: string) => Array.from({ length: count }, (_, i) => mail(`${name}${count - 1 - i}`, `t-${name}${count - 1 - i}`, tags));
const names = (name: string, from: number, to: number) => Array.from({ length: to - from }, (_, i) => `${name}${from + i}`);
const listed = (id: string) => S().sectionData[id].emails.map((email) => email.id);
/** What the list shows in a section, and the numbers in its header. */
const shown = (id: string) => placedSections(S()).find(({ section }) => section.id === id)!;
const rowsIn = (id: string) => shown(id).threads.map((thread) => thread.emails[0].id);

const open = async (rows: ReturnType<typeof mail>[], view: Record<string, unknown>) => {
  main = createMailWindow(rows);
  (window.electronAPI.emails as unknown as Record<string, unknown>).markRead = vi.fn(async (id: string) => {
    main.box.messages = main.box.messages.map((row) => (row.id === id ? { ...row, tags: `${row.tags}read|` } : row));
    return { success: true };
  });
  useEmailStore.setState({ ...fresh, activeAccountId: 'account-a', folders: MAILBOX_FOLDERS as never, viewMode: 'no-split', emails: [], sectionData: {}, sectionScope: null, ...view } as never, true);
  S().selectFolder('f-INBOX');
  await settled();
};
/** Everything asked for has been answered. */
const settled = async () => { for (let i = 0; i < 4; i++) await new Promise((done) => { setTimeout(done, 0); }); };
/** Open a mail with a click: the reader marks it read. */
const show = async (id: string) => { S().selectEmail(id); await S().markAsRead(id, true); await settled(); };
/** The reader's Older and Newer. */
const step = async (by: 1 | -1) => {
  const walk = S().getNavigationThreads();
  const at = walk.findIndex((thread) => thread.emails.some((email) => email.id === S().selectedEmailId));
  const next = needsReaderPage(by, walk) ? await turnReaderPage(by, walk) : walk[at + by];
  if (next) {
    readOn(() => S().selectEmail(next.emails[0].id));
    await show(next.emails[0].id);
  }
  return next ? S().selectedEmailId : null;
};
const place = () => { const at = readerPlace(S())!; return `${at.position} of ${at.total}`; };

beforeEach(() => { localStorage.clear(); });

describe('which mail the user asked for', () => {
  const pick = async (id: string) => { pickMail(() => S().selectEmail(id)); await settled(); };

  // Breaks: a draft that Older or Newer came by takes the cursor, or one that was
  // clicked does not.
  it.each(['no-split', 'vertical'])('the clicked one, and none that the reader went on to (%s)', async (viewMode) => {
    await open(many('e', 5, '|INBOX|read|'), { ...TYPES.priority, viewMode });
    expect(wasPicked(null)).toBe(false);
    await pick('e1');
    expect([wasPicked('e1'), wasPicked('e2')]).toEqual([true, false]);
    await step(1);
    expect([wasPicked('e1'), wasPicked('e2')]).toEqual([false, false]);
    await pick('e3');
    expect(wasPicked('e3')).toBe(true);
    S().selectEmail(null as never);
    await settled();
    expect([wasPicked('e3'), wasPicked(null)]).toEqual([false, false]);
  });

  // THE regression, seen in the running app only: the d on a draft closes the
  // reader for a moment and then goes on. The draft it went on to counted as
  // clicked, took the cursor, and the u was typed into its To. Undo opens the
  // deleted one again, and that was no click either.
  it('neither the one after a delete nor the one Undo brings back', async () => {
    await open(many('e', 5, '|INBOX|read|'), TYPES.priority);
    await pick('e1');
    S().selectEmail(null as never);
    readOn(() => S().selectEmail('e2'));
    expect(wasPicked('e2')).toBe(false);
    S().selectEmail(null as never);
    await pick('e1');
    removeConversations('delete', openScope()!);
    await settled();
    expect([S().selectedEmailId, wasPicked('e2')]).toEqual(['e2', false]);
    await S().undoDelete();
    await settled();
    expect([S().selectedEmailId, wasPicked('e1')]).toEqual(['e1', false]);
  });
});

describe('reading on through a section', () => {
  // THE regression (LT-001 C): "25 of 88", then "26 of 63" and 25 unread mails never shown, and at the
  // end "No unread emails" above 38 of them. A sync in between must change nothing.
  // Beside the list Older went round in a circle at the end of what was loaded.
  it.each([
    ['no-split', false], ['no-split', true], ['vertical', false], ['vertical', true], ['horizontal', true],
  ])('opens every unread mail once (%s, whatever is read again meanwhile: %s)', async (viewMode, syncs) => {
    await open([...many('old', 30, '|INBOX|read|'), ...many('u', 88, '|INBOX|')], { ...TYPES.unread, viewMode });
    await show('u0');
    const seen = ['u0'];
    const places = [place()];
    while (seen.length < 88) {
      const id = await step(1);
      if (!id) break;
      seen.push(id);
      places.push(place());
      if (syncs && seen.length % 7 === 0) { await S().refreshInboxView(); await settled(); }
    }
    expect(seen).toEqual(names('u', 0, 88));
    expect(places).toEqual(Array.from({ length: 88 }, (_, i) => `${i + 1} of 88`));
    // Then the next section, from its beginning; and back.
    expect(await step(1)).toBe('old0');
    expect(await step(-1)).toBe('u87');
    expect(await step(-1)).toBe('u86');
  });

  // THE regression (LT-001 A): the first ten of "Important and unread" were read, and the section was gone
  // from the Inbox with 30 mails in it.
  it('leaves the rest of the section in the list', async () => {
    await open([...many('old', 5, '|INBOX|read|'), ...many('i', 40, '|INBOX|important|')], TYPES.priority);
    await show('i0');
    for (let i = 0; i < 9; i++) await step(1);
    expect(S().selectedEmailId).toBe('i9');
    S().selectEmail(null as never);
    await settled();
    expect(listed('s1')).toEqual(names('i', 10, 20));
    expect(S().sectionData.s1).toMatchObject({ page: 0, total: 30, hasMore: true });
  });

  // THE regression (LT-001 B): the 25th mail and one more, and the Inbox stayed "26-50 of 98" for good:
  // the newest 25, and every new mail, were in no list.
  it.each([
    ['Escape', () => S().selectEmail(null as never)], ['the Back button', () => S().clearSelectedEmail()],
  ])('gives the list back at its newest mail, closed with %s', async (_how, close) => {
    await open(many('e', 98, '|INBOX|read|'), TYPES.priority);
    await show('e24');
    expect(await step(1)).toBe('e25');
    expect(place()).toBe('26 of 98');
    // The list is as long as it was, not as deep as the reader went.
    close();
    await settled();
    expect(listed('s2')).toEqual(names('e', 0, 25));
    expect(S().sectionData.s2).toMatchObject({ page: 0, total: 98, hasMore: true });
    main.box.messages.push(mail('new', 't-new', '|INBOX|read|'));
    await S()._reloadCurrentView();
    expect(listed('s2')[0]).toBe('new');
  });

  // Breaks: "Show more" was pressed, one mail is read, and the list is short again.
  it('keeps what "Show more" had loaded before', async () => {
    await open(many('e', 98, '|INBOX|read|'), TYPES.priority);
    await S().loadMoreSectionEmails('s2');
    await show('e49');
    await step(1);
    S().selectEmail(null as never);
    await settled();
    expect(listed('s2')).toEqual(names('e', 0, 50));
  });

  // Breaks: one mail is looked at and closed, and the whole Inbox is read again, its rows jumping about.
  it('reads nothing again when one mail was opened and closed', async () => {
    await open(many('u', 60, '|INBOX|'), TYPES.unread);
    await show('u3');
    main.emails.listBySection.mockClear();
    S().selectEmail(null as never);
    await settled();
    expect(main.emails.listBySection).not.toHaveBeenCalled();
    expect(listed('s1')).toEqual(names('u', 0, 25));
  });

  // Breaks: Newer into the section above leaves it on its last page when the reader closes.
  it('opens the section above at its end, and gives it back from its beginning', async () => {
    await open([...many('old', 30, '|INBOX|read|'), ...many('i', 33, '|INBOX|important|')], TYPES.priority);
    await show('old0');
    expect(await step(-1)).toBe('i32');
    expect(place()).toBe('33 of 33');
    S().selectEmail(null as never);
    await settled();
    // One of them was read.
    expect(listed('s1')).toEqual(names('i', 0, 10));
    expect(S().sectionData.s1).toMatchObject({ page: 0, total: 32 });
  });

  // Breaks: the rest of the section above was read on the phone, its last page is empty, and Newer is dead.
  it('goes to the last page there still is of the section above', async () => {
    await open([...many('old', 30, '|INBOX|read|'), ...many('i', 33, '|INBOX|important|')], TYPES.priority);
    await show('old0');
    main.box.messages = main.box.messages.map((row) => (Number(row.id.slice(1)) > 14 && row.id.startsWith('i') ? { ...row, tags: '|INBOX|important|read|' } : row));
    expect(await step(-1)).toBe('i14');
  });

  // Breaks: a page cannot be read (the store is locked for a moment) and the reader passes over what is on it.
  it('stays where it is while the mail cannot be read, and goes on afterwards', async () => {
    await open([...many('old', 5, '|INBOX|read|'), ...many('u', 40, '|INBOX|')], TYPES.unread);
    await show('u24');
    main.emails.listBySection.mockResolvedValueOnce({ success: false } as never);
    expect(await step(1)).toBeNull();
    expect(S().selectedEmailId).toBe('u24');
    expect(await step(1)).toBe('u25');
  });
});

describe('choosing the Inbox again', () => {
  // THE regression (LT-001 B): a click on Inbox, "i" and Refresh left the section on its second page.
  it.each([
    ['a click on Inbox', () => S().selectFolder('f-INBOX')], ['Refresh', () => S()._reloadCurrentView()],
    ['another folder and back', async () => { S().selectFolder('f-Sent'); await settled(); S().selectFolder('f-INBOX'); }],
  ])('shows its newest mail (%s)', async (_what, choose) => {
    await open(many('e', 98, '|INBOX|read|'), TYPES.priority);
    await S().goToSectionPage('s2', 1);
    expect(listed('s2')[0]).toBe('e25');
    await choose();
    await settled();
    expect(listed('s2')).toEqual(names('e', 0, 25));
  });

  // Breaks: the same in All Inboxes.
  it('shows the newest mail of All Inboxes', async () => {
    const page = many('e', 60, '|INBOX|read|').sort((a, b) => b.date - a.date);
    await open([], TYPES.priority);
    Object.assign(window.electronAPI.accounts, {
      unifiedSection: vi.fn(async ({ filter, limit, offset }: { filter: string; limit: number; offset: number }) => ({ success: true, data: filter === 'everything_else' ? page.slice(offset, offset + limit) : [] })),
      unifiedSectionCounts: vi.fn(async () => ({ success: true, data: { important_unread: 0, everything_else: 60 } })),
    });
    useEmailStore.setState({ accounts: [{ id: 'account-a' }, { id: 'account-b' }] as never });
    S().selectUnifiedInbox();
    await settled();
    await S().goToSectionPage('s2', 1);
    expect(listed('s2')[0]).toBe('e25');
    S().selectUnifiedInbox();
    await settled();
    expect(listed('s2')[0]).toBe('e0');
  });
});

describe('reading on through one list of unread mail', () => {
  // Breaks: 25 unread mails are passed over after every page read ("Filtered: Unread", or a section
  // opened full size), and the list the reader comes back to is empty.
  it.each([
    ['Filtered: Unread', { inboxType: 'default', inboxSections: [] }, () => S().setInboxFilter({ isUnread: true }, 'Unread')],
    ['a section opened full size', TYPES.unread, () => S().openSectionFullPage('unread', 'Unread')],
  ])('opens every mail once (%s)', async (_what, type, narrow) => {
    await open([...many('old', 5, '|INBOX|read|'), ...many('u', 120, '|INBOX|')], type);
    await narrow();
    await settled();
    const total = S().emailsTotal;
    expect(total).toBe(120);
    await show('u0');
    const seen = ['u0'];
    for (let id = await step(1); id && seen.length < 130; id = await step(1)) seen.push(id);
    expect(seen).toEqual(names('u', 0, 120));
    expect(place()).toMatch(/ of 120$/);
    // A new mail came in: it, and nothing that was read, is in the list.
    main.box.messages.push(mail('new', 't-new', '|INBOX|'));
    S().selectEmail(null as never);
    await settled();
    expect(S().emails.map((email) => email.id)).toEqual(['new']);
  });
});

describe('reading beside the list', () => {
  const beside = { viewMode: 'vertical' };

  // THE regression: a mail that was read already stands in "Everything else". A click on it moved the
  // row up into "Unread", where it had been when the list was read, and Older went on from there.
  it('leaves a mail that is clicked again where it is', async () => {
    await open([...many('old', 5, '|INBOX|read|'), ...many('u', 10, '|INBOX|')], { ...TYPES.unread, ...beside });
    await show('u3');
    expect(rowsIn('s1')).toEqual(names('u', 0, 10));
    await show('u5');
    expect(rowsIn('s1')).not.toContain('u3');
    expect(rowsIn('s2')).toEqual(['u3', ...names('old', 0, 5)]);
    await show('u3');
    expect(rowsIn('s1')).toEqual(names('u', 0, 10).filter((id) => !['u3', 'u5'].includes(id)));
    expect(rowsIn('s2')).toEqual(['u3', 'u5', ...names('old', 0, 5)]);
    expect([shown('s1').total, shown('s2').total, place()]).toEqual([8, 7, '1 of 7']);
    // Also when the list is read again while it is open.
    await S().refreshInboxView();
    expect(rowsIn('s2')).toEqual(['u3', 'u5', ...names('old', 0, 5)]);
    expect([shown('s1').total, shown('s2').total, place()]).toEqual([8, 7, '1 of 7']);
    expect(await step(1)).toBe('u5');
  });

  // THE regression: after Older, Newer did nothing: the mail just read had left the section above it.
  it.each([false, true])('goes back to the mail just read (list read again meanwhile: %s)', async (syncs) => {
    await open([...many('old', 5, '|INBOX|read|'), ...many('u', 40, '|INBOX|')], { ...TYPES.unread, ...beside });
    await show('u0');
    for (const id of ['u1', 'u2']) expect(await step(1)).toBe(id);
    if (syncs) await S().refreshInboxView();
    expect(place()).toBe('3 of 40');
    for (const id of ['u1', 'u0']) expect(await step(-1)).toBe(id);
    expect(place()).toBe('1 of 40');
    expect(await step(-1)).toBeNull();
  });

  // Breaks: "Unread" fills up with read mail for as long as the reader is open beside it.
  it.each([['another mail is picked in the list', () => show('u9')], ['Refresh is pressed', async () => { forgetReadRows(); await S()._reloadCurrentView(); }]])(
    'lets the mail go that was read when %s', async (_when, act) => {
      await open([...many('old', 5, '|INBOX|read|'), ...many('u', 40, '|INBOX|')], { ...TYPES.unread, ...beside });
      await show('u0');
      for (let i = 0; i < 3; i++) await step(1);
      await S().refreshInboxView();
      expect(rowsIn('s1').slice(0, 5)).toEqual(names('u', 0, 5));
      await act();
      await settled();
      const open_ = S().selectedEmailId!;
      expect(rowsIn('s1')).not.toContain('u0');
      expect(rowsIn('s1')).toContain(open_);
      expect(rowsIn('s2')).toEqual(expect.arrayContaining(['u0', 'u1', 'u2']));
      expect(shown('s1').total).toBe(open_ === 'u9' ? 36 : 37);
    });

  // Breaks: one unread mail after the other is clicked, and "Unread" says "No unread emails" above 15 of them.
  it.each(['vertical', 'no-split'])('fills a section up again that clicks have emptied (%s)', async (viewMode) => {
    await open([...many('old', 5, '|INBOX|read|'), ...many('u', 40, '|INBOX|')], { ...TYPES.unread, viewMode });
    for (const id of names('u', 0, 25)) {
      await show(id);
      if (viewMode === 'no-split') { S().selectEmail(null as never); await settled(); }
      await vi.waitFor(() => expect(rowsIn('s1').filter((row) => row !== id).length).toBeGreaterThan(5));
    }
    S().selectEmail(null as never);
    await settled();
    expect(rowsIn('s1')).toEqual(names('u', 25, 25 + rowsIn('s1').length));
    expect(shown('s1').total).toBe(15);
  });

  // THE regression: Newer into the section above put its last page in place of its first: its newest mail and
  // all new mail were gone from the list on screen, and Refresh did not bring them back.
  it('keeps the newest mail of the section above on screen', async () => {
    await open([...many('old', 30, '|INBOX|read|'), ...many('i', 33, '|INBOX|important|')], { ...TYPES.priority, ...beside });
    await show('old0');
    expect(await step(-1)).toBe('i32');
    expect(place()).toBe('33 of 33');
    expect(rowsIn('s1')).toEqual(names('i', 0, 33));
    main.box.messages.push(mail('new', 't-new', '|INBOX|important|'));
    await S()._reloadCurrentView();
    expect(rowsIn('s1').slice(0, 2)).toEqual(['new', 'i0']);
    expect(await step(-1)).toBe('i31');
    for (const id of ['i32', 'old0']) expect(await step(1)).toBe(id);
  });

  // Breaks: a section of hundreds above is loaded whole into the list for one press of Newer.
  it('goes to the row above when the rest of that section is long', async () => {
    await open([...many('old', 30, '|INBOX|read|'), ...many('i', 140, '|INBOX|important|')], { ...TYPES.priority, ...beside });
    await show('old0');
    expect(needsReaderPage(-1)).toBe(false);
    expect(await step(-1)).toBe('i9');
    expect(place()).toBe('10 of 140');
    // On from there with the next of that section.
    expect(await step(1)).toBe('i10');
  });

  // Breaks: a mail was opened from a later page of a section, the list is shown beside it, and stays on that
  // page: no new mail, and Refresh changes nothing.
  it('shows the newest mail when the list comes on screen beside a mail of a later page', async () => {
    await open([...many('old', 90, '|INBOX|read|'), ...many('i', 5, '|INBOX|important|')], TYPES.priority);
    await S().goToSectionPage('s2', 2);
    await show('old60');
    expect(place()).toBe('61 of 90');
    S().setViewMode('vertical');
    await settled();
    expect(rowsIn('s2')).toEqual([...names('old', 0, 25), 'old60']);
    expect(place()).toBe('61 of 90');
    main.box.messages.push(mail('new', 't-new', '|INBOX|read|'));
    await S()._reloadCurrentView();
    expect(rowsIn('s2').slice(0, 2)).toEqual(['new', 'old0']);
    expect(place()).toBe('62 of 91');
    // The mail between them is loaded before the reader goes on, in either direction.
    expect(await step(-1)).toBe('old59');
    for (const id of ['old60', 'old61']) expect(await step(1)).toBe(id);
    expect(rowsIn('s2')).toEqual(['new', ...names('old', 0, rowsIn('s2').length - 1)]);
  });
});

describe('a mail far down a section', () => {
  // THE regression: the list is read again to its 100th mail while the reader is on the 120th. The next
  // part was read from the 101st on, and one mail (the 100th) was in no list and never opened.
  it.each(['vertical', 'no-split'])('passes nothing over when the list is read again to its limit (%s)', async (viewMode) => {
    await open(many('e', 180, '|INBOX|read|'), { ...TYPES.priority, viewMode });
    for (let i = 0; i < 4; i++) await S().loadMoreSectionEmails('s2');
    expect(rowsIn('s2')).toHaveLength(125);
    await show('e119');
    main.box.messages.push(mail('new', 't-new', '|INBOX|read|'));
    await S().refreshInboxView();
    expect(rowsIn('s2')).toHaveLength(101);
    expect(place()).toBe('121 of 181');
    expect(await step(1)).toBe('e120');
    expect(place()).toBe('122 of 181');
    expect(rowsIn('s2')).toEqual(['new', ...names('e', 0, rowsIn('s2').length - 1)]);
    expect(rowsIn('s2').length).toBeGreaterThan(121);
    // And back, after the list was read again.
    await S().refreshInboxView();
    expect(place()).toBe('122 of 181');
    const seen: (string | null)[] = [];
    for (let i = 0; i < 25; i++) seen.push(await step(-1));
    expect(seen).toEqual(names('e', 95, 120).reverse());
  });

  // Breaks: what is between cannot be read for a moment, and the reader jumps over 20 mails.
  it('stays while the mail in between cannot be read', async () => {
    await open(many('e', 180, '|INBOX|read|'), { ...TYPES.priority, viewMode: 'vertical' });
    for (let i = 0; i < 4; i++) await S().loadMoreSectionEmails('s2');
    await show('e119');
    await S().refreshInboxView();
    main.emails.listBySection.mockResolvedValueOnce({ success: false } as never);
    expect(await step(-1)).toBeNull();
    expect(await step(-1)).toBe('e118');
  });
});

describe('filing the last loaded mail of a section', () => {
  const file = async (action: 'archive' | 'delete') => { removeConversations(action, openScope()!); await settled(); };

  // THE regression: Archive and Delete on the last loaded mail of "Unread" opened the first of "Everything
  // else": the unread mail that was not loaded yet was passed over.
  it.each([['archive', 'no-split'], ['delete', 'no-split'], ['archive', 'vertical'], ['delete', 'vertical']] as const)(
    'goes on with the next of the section (%s, %s)', async (action, viewMode) => {
      await open([...many('old', 5, '|INBOX|read|'), ...many('u', 40, '|INBOX|')], { ...TYPES.unread, viewMode });
      await show('u24');
      await file(action);
      expect(S().selectedEmailId).toBe('u25');
      expect(main.where().u24).toBe(action === 'archive' ? 'Archive' : 'Trash');
      expect(place()).toBe('25 of 39');
    });

  // Breaks: a second press of the key while the next mail is read files the mail twice, or the next one too.
  it('files it once, however often the key is pressed', async () => {
    await open([...many('old', 5, '|INBOX|read|'), ...many('u', 40, '|INBOX|')], TYPES.unread);
    await show('u24');
    removeConversations('archive', openScope()!);
    await file('archive');
    expect(main.emails.archive.mock.calls.map(([id]) => id)).toEqual(['u24']);
    expect(S().selectedEmailId).toBe('u25');
  });

  // Breaks: the same for a mail moved to a folder.
  it('moves it once, and goes on with the next of the section', async () => {
    await open([...many('old', 5, '|INBOX|read|'), ...many('u', 40, '|INBOX|')], TYPES.unread);
    await show('u24');
    fileConversations('move', openScope()!, 'f-Clients');
    fileConversations('move', openScope()!, 'f-Clients');
    await settled();
    expect(main.emails.moveToFolder.mock.calls.map(([id]) => id)).toEqual(['u24']);
    expect(main.where().u24).toBe('Clients');
    expect(S().selectedEmailId).toBe('u25');
  });

  // Breaks: the second press shows your own reply as a row of the inbox until the archive is done.
  it('keeps your reply out of the list while the next mail is read, however often the key is pressed', async () => {
    const rows = [...many('old', 5, '|INBOX|read|'), ...many('u', 40, '|INBOX|'), mail('reply', 't-u24', '|Sent|read|', { date: 1_700_000_000 })];
    await open(rows, TYPES.unread);
    await show('u24');
    let answer = () => {};
    const { listBySection } = main.emails;
    const read = listBySection.getMockImplementation()!;
    listBySection.mockImplementationOnce(async (...args) => { await new Promise<void>((done) => { answer = done; }); return read(...args); });
    removeConversations('archive', openScope()!);
    removeConversations('archive', openScope()!);
    await settled();
    expect([...useSelectionStore.getState().leftovers]).toEqual(['reply']);
    answer();
    await settled();
    expect(main.emails.bulkAction.mock.calls.concat(main.emails.archive.mock.calls as never)).toHaveLength(1);
    expect(main.where()).toMatchObject({ u24: 'Archive', reply: 'Sent' });
    expect(S().selectedEmailId).toBe('u25');
  });

  // Breaks: the next mail cannot be read, and the reader opens one of another section as if there were none.
  it('closes the reader when the next one could not be read, and still files the mail', async () => {
    await open([...many('old', 5, '|INBOX|read|'), ...many('u', 40, '|INBOX|')], TYPES.unread);
    await show('u24');
    main.emails.listBySection.mockResolvedValueOnce({ success: false } as never);
    await file('archive');
    expect(S().selectedEmailId).toBeNull();
    expect(main.where().u24).toBe('Archive');
  });

  // Breaks: the user opens another mail in that moment, and the reader is taken from them.
  it('leaves the reader where the user went meanwhile', async () => {
    await open([...many('old', 5, '|INBOX|read|'), ...many('u', 40, '|INBOX|')], { ...TYPES.unread, viewMode: 'vertical' });
    await show('u24');
    removeConversations('archive', openScope()!);
    S().selectEmail('u3');
    await settled();
    expect(S().selectedEmailId).toBe('u3');
    expect(main.where().u24).toBe('Archive');
  });

  // Breaks: the user opens another account in that moment, and the mail is archived there, where it is not:
  // "Could not archive the email", and it stays in the Inbox.
  it.each(['archive', 'delete'] as const)('asks the account the mail is in, whichever is open by then (%s)', async (action) => {
    await open([...many('old', 5, '|INBOX|read|'), ...many('u', 40, '|INBOX|')], TYPES.unread);
    await show('u24');
    removeConversations(action, openScope()!);
    useEmailStore.setState({ activeAccountId: 'account-b', emails: [], sectionData: {}, sectionScope: null, selectedEmailId: null, threadEmails: [] } as never);
    await settled();
    expect((action === 'archive' ? main.emails.archive : main.emails.moveToTrash).mock.calls.map(([id, account]) => [id, account])).toEqual([['u24', 'account-a']]);
    // Noted for this one action only.
    expect(S()._accountIdFor('u24')).toBe('account-b');
  });

  // Breaks: a section that says it has more, and has none, closes the reader above a full next section.
  it('goes on to the next section when there is nothing more in this one', async () => {
    await open([...many('old', 5, '|INBOX|read|'), ...many('u', 26, '|INBOX|')], TYPES.unread);
    await show('u24');
    main.box.messages = main.box.messages.filter((row) => row.id !== 'u25');
    await file('archive');
    expect(S().selectedEmailId).toBe('old0');
  });
});
