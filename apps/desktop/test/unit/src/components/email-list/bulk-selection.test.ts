import { describe, it, expect } from 'vitest';

import {
  mailViewOf, messagesFor, selectedMessagesFor, type MailView, type MessageAction,
} from '../../../../../src/components/email-list/bulk-selection';

/**
 * What a bulk action in the list acts on.
 *
 * THE incident this pins: a user opened Drafts, selected all, and pressed
 * Delete to clear out unsent replies. Every selection resolved to the whole
 * CONVERSATION, so the received mail each draft was replying to went to Trash
 * with it — including a "Happy Ganesh Chaturthi!" message the user had never
 * touched. In the Drafts view those siblings are not even on screen, so there
 * was no way to see what was about to be deleted.
 *
 * The asymmetry is deliberate and both halves matter:
 *   - everywhere else, a selection means the whole thread (acting on only the
 *     representative left siblings unread and the row stubbornly bold), and
 *   - in Drafts, a row IS the draft, so it must narrow to the drafts alone.
 * Collapsing either half back into the other reintroduces a real bug — one
 * cosmetic, one destroying received mail.
 */

type Row = { id: string; tags: string };

// These cases were written against `selectedEmailIdsFor`, `actionableEmailIds`
// and `selectedStarTargetIdsFor`, which took flags instead of a view and an
// action. They keep their words and their expected ids; only the call changed.
interface OldInput {
  visibleThreads: never[];
  selectedThreadIds: Set<string>;
  viewIsDrafts: boolean;
  trashFolderPaths?: string[];
  conversationFolders?: { draftPaths: string[]; sentPaths: string[] } | null;
}
const viewOf = ({ viewIsDrafts, trashFolderPaths, conversationFolders }: Omit<OldInput, 'visibleThreads' | 'selectedThreadIds'>): MailView => ({
  ...mailViewOf({}),
  kind: trashFolderPaths ? 'trash' : viewIsDrafts ? 'drafts' : 'folder',
  paths: trashFolderPaths ?? (viewIsDrafts ? conversationFolders?.draftPaths ?? ['Drafts'] : ['INBOX']),
  ...(trashFolderPaths ? { trashPaths: trashFolderPaths } : {}),
  conversationFolders: conversationFolders ?? null,
});
const idsFor = (action: MessageAction, input: OldInput) =>
  selectedMessagesFor(action, input.visibleThreads, input.selectedThreadIds, viewOf(input)).map((row) => row.id);
const selectedEmailIdsFor = (input: OldInput) => idsFor('delete', input);
const selectedStarTargetIdsFor = (input: OldInput, starring: boolean) => idsFor(starring ? 'star' : 'unstar', input);
const actionableEmailIds = (emails: never[], viewIsDrafts: boolean, conversationFolders?: OldInput['conversationFolders'], trashFolderPaths?: string[]) =>
  messagesFor('delete', emails, viewOf({ viewIsDrafts, conversationFolders, trashFolderPaths })).map((row) => row.id);
const email = (id: string, tags: string) => ({ id, tags }) as never;
const thread = (threadId: string, emails: Row[]) =>
  ({ threadId, emails: emails.map((e) => email(e.id, e.tags)) }) as never;

/** The account's folder roles, as the list computes them (`conversationFoldersOf`). */
const DRAFT_FOLDERS = { draftPaths: ['Drafts'], sentPaths: [] };

/** A reply-in-progress plus the message it answers — the shape that broke. */
const draftThread = thread('t1', [
  { id: 'received-1', tags: '|INBOX|read|' },
  { id: 'draft-1', tags: '|Drafts|draft|' },
]);

describe('selectedEmailIdsFor — outside Drafts', () => {
  // Narrowing here would leave a thread's older messages unread while the row
  // showed as read — the bug the thread-wide rule was introduced to fix.
  // The answer still being written is the one exception: deleting mail must not
  // throw away text nobody has sent.
  it('acts on every message in a selected thread, but not on an unsent answer', () => {
    expect(
      selectedEmailIdsFor({
        visibleThreads: [draftThread],
        selectedThreadIds: new Set(['t1']),
        viewIsDrafts: false,
        conversationFolders: DRAFT_FOLDERS,
      }),
    ).toEqual(['received-1']);
  });

  it('ignores threads that are not selected', () => {
    const other = thread('t2', [{ id: 'x', tags: '|INBOX|' }]);
    expect(
      selectedEmailIdsFor({
        visibleThreads: [draftThread, other],
        selectedThreadIds: new Set(['t2']),
        viewIsDrafts: false,
      }),
    ).toEqual(['x']);
  });

  it('returns nothing when the selection is empty', () => {
    expect(
      selectedEmailIdsFor({
        visibleThreads: [draftThread],
        selectedThreadIds: new Set(),
        viewIsDrafts: false,
      }),
    ).toEqual([]);
  });
});

describe('selectedEmailIdsFor — in Drafts', () => {
  // THE regression. If this fails, deleting a draft deletes the mail it replies
  // to, and that mail is not recoverable from the Drafts view.
  it('acts ONLY on the draft, never the message it replies to', () => {
    const ids = selectedEmailIdsFor({
      visibleThreads: [draftThread],
      selectedThreadIds: new Set(['t1']),
      viewIsDrafts: true,
      conversationFolders: DRAFT_FOLDERS,
    });

    expect(ids).toEqual(['draft-1']);
    expect(ids).not.toContain('received-1');
  });

  // Select-all is how the incident happened — every received sibling across
  // every selected thread has to survive it.
  it('keeps every received message safe under select-all', () => {
    const threads = [
      draftThread,
      thread('t2', [
        { id: 'received-2', tags: '|INBOX|' },
        { id: 'draft-2', tags: '|Drafts|draft|' },
      ]),
    ];

    expect(
      selectedEmailIdsFor({
        visibleThreads: threads,
        selectedThreadIds: new Set(['t1', 't2']),
        viewIsDrafts: true,
        conversationFolders: DRAFT_FOLDERS,
      }),
    ).toEqual(['draft-1', 'draft-2']);
  });

  // A provider path (INBOX.Drafts, [Gmail]/Drafts) with no local `|draft|`
  // marker is still a draft — an IMAP-synced draft comes back tagged only with
  // its folder. Missing it would make Delete a no-op on exactly those rows.
  it('recognises an IMAP-synced draft by its folder path alone', () => {
    const synced = thread('t3', [
      { id: 'received-3', tags: '|INBOX|' },
      { id: 'draft-3', tags: '|INBOX.Drafts|' },
    ]);

    expect(
      selectedEmailIdsFor({
        visibleThreads: [synced],
        selectedThreadIds: new Set(['t3']),
        viewIsDrafts: true,
        conversationFolders: { draftPaths: ['INBOX.Drafts'], sentPaths: [] },
      }),
    ).toEqual(['draft-3']);
  });

  // A sent copy keeps a stale `|draft|` tag. Treating it as a live draft would
  // delete sent mail from the Drafts view — the same class of loss, one folder
  // over. `isDraftEmail` already rules this out; the point is that this path
  // uses it rather than a hand-rolled tag check that would not.
  it('does not treat a sent copy with a stale draft tag as a draft', () => {
    const sent = thread('t4', [{ id: 'sent-1', tags: '|Sent|draft|' }]);

    expect(
      selectedEmailIdsFor({
        visibleThreads: [sent],
        selectedThreadIds: new Set(['t4']),
        viewIsDrafts: true,
        conversationFolders: DRAFT_FOLDERS,
      }),
    ).toEqual([]);
  });

  // Likewise a draft already in Trash — acting on it again would be a
  // permanent expunge of a row the user already discarded once.
  it('does not treat a trashed draft as a live draft', () => {
    const trashed = thread('t5', [{ id: 'trashed-1', tags: '|Trash|draft|' }]);

    expect(
      selectedEmailIdsFor({
        visibleThreads: [trashed],
        selectedThreadIds: new Set(['t5']),
        viewIsDrafts: true,
        conversationFolders: DRAFT_FOLDERS,
      }),
    ).toEqual([]);
  });

  // A thread of drafts only: nothing to protect, all of them go.
  it('takes every draft when the thread has no received mail', () => {
    const allDrafts = thread('t6', [
      { id: 'd1', tags: '|Drafts|draft|' },
      { id: 'd2', tags: '|Drafts|draft|' },
    ]);

    expect(
      selectedEmailIdsFor({
        visibleThreads: [allDrafts],
        selectedThreadIds: new Set(['t6']),
        viewIsDrafts: true,
        conversationFolders: DRAFT_FOLDERS,
      }),
    ).toEqual(['d1', 'd2']);
  });

  // Without the folder list (store not hydrated yet) the local `|draft|` marker
  // must still work, or a bulk delete silently does nothing.
  it('still finds locally-marked drafts with no folder paths supplied', () => {
    expect(
      selectedEmailIdsFor({
        visibleThreads: [draftThread],
        selectedThreadIds: new Set(['t1']),
        viewIsDrafts: true,
      }),
    ).toEqual(['draft-1']);
  });
});

describe('selectedEmailIdsFor — in Trash', () => {
  it('restores only the Trash member of a mixed live/trashed conversation', () => {
    const mixedRows = [
      { id: 'live', tags: '|INBOX|' },
      { id: 'deleted', tags: '|[Gmail]/Trash|promotions|' },
    ];
    const mixed = thread('mixed', mixedRows);
    expect(selectedEmailIdsFor({
      visibleThreads: [mixed], selectedThreadIds: new Set(['mixed']),
      viewIsDrafts: false, trashFolderPaths: ['[Gmail]/Trash'],
    })).toEqual(['deleted']);
    expect(actionableEmailIds(mixedRows as never, false, null, ['[Gmail]/Trash'])).toEqual(['deleted']);
  });
});

/**
 * The row-level hover actions (trash / archive icons on a single row) share this
 * rule with the bulk toolbar. They were fixed together on purpose: narrowing
 * only the bulk path would have left the same data loss reachable one click at
 * a time, which is harder to notice and just as unrecoverable.
 */
describe('actionableEmailIds — the rule both paths share', () => {
  const emails = [
    { id: 'received-1', tags: '|INBOX|read|' },
    { id: 'draft-1', tags: '|Drafts|draft|' },
  ].map((e) => email(e.id, e.tags));

  it('takes the conversation without its unsent answer outside Drafts', () => {
    expect(actionableEmailIds(emails, false, DRAFT_FOLDERS)).toEqual(['received-1']);
  });

  // THE regression, at the row level: the hover trash icon on a draft row.
  it('takes only the draft inside Drafts', () => {
    expect(actionableEmailIds(emails, true, DRAFT_FOLDERS)).toEqual(['draft-1']);
  });

  it('returns nothing for an empty thread', () => {
    expect(actionableEmailIds([], true, DRAFT_FOLDERS)).toEqual([]);
  });
});

describe('selectedStarTargetIdsFor — what a list star writes to', () => {
  const dated = (id: string, tags: string, date: number) => ({ id, tags, date }) as never;
  const conversation = (threadId: string, rows: never[]) => ({ threadId, emails: rows }) as never;
  // Rows arrive oldest first, as buildThreads hands them over.
  const t1 = conversation('t1', [dated('t1-first', '|INBOX|', 100), dated('t1-reply', '|INBOX|', 200), dated('t1-latest', '|INBOX|', 300)]);
  const t2 = conversation('t2', [dated('t2-only', '|INBOX|', 150)]);
  const input = (selected: string[], viewIsDrafts = false) => ({
    visibleThreads: [t1, t2], selectedThreadIds: new Set(selected), viewIsDrafts, conversationFolders: DRAFT_FOLDERS,
  });

  // Breaks: starring a thread flags every reply (or the first message) on the
  // server instead of the latest, unlike Outlook and Sarv Mail.
  it('stars only the latest message of each selected thread', () => {
    expect(selectedStarTargetIdsFor(input(['t1', 't2']), true)).toEqual(['t1-latest', 't2-only']);
  });

  // Breaks: unstar leaves a star on an older copy and the thread stays starred.
  it('unstars every message of each selected thread', () => {
    expect(selectedStarTargetIdsFor(input(['t1']), false)).toEqual(['t1-first', 't1-reply', 't1-latest']);
  });

  // Breaks: a star on a draft row in Drafts reaches the received mail it replies to.
  it('stays on the draft in the Drafts view', () => {
    const drafts = conversation('d', [dated('received', '|INBOX|', 100), dated('draft', '|Drafts|draft|', 200)]);
    expect(selectedStarTargetIdsFor({
      visibleThreads: [drafts], selectedThreadIds: new Set(['d']), viewIsDrafts: true, conversationFolders: DRAFT_FOLDERS,
    }, true)).toEqual(['draft']);
  });

  // Breaks: an empty selection stars something.
  it('returns nothing when nothing is selected', () => {
    expect(selectedStarTargetIdsFor(input([]), true)).toEqual([]);
  });
});
