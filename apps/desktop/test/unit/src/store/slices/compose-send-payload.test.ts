import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../../src/components/email-list/CategoryBadges', () => ({
  clearCategoryBadgeCache: vi.fn(),
  applyEmailCategories: vi.fn(),
  getCachedCategorySlugs: vi.fn(() => []),
  warmCategoryDefs: vi.fn(),
}));

import { createComposeSlice } from '../../../../../src/store/slices/compose-slice';

import { sliceOver } from './slice-over';

/** What the window hands main for one send, and what happens when main cannot store it. */
const smtp = {
  sendWithUndo: vi.fn(async (_payload: Record<string, unknown>, _holdMs: number): Promise<Record<string, unknown>> => ({ success: true, id: 8, accountId: 'acct-1' })),
  scheduleSend: vi.fn(async (_payload: Record<string, unknown>, _sendAt: number): Promise<Record<string, unknown>> => ({ success: true, id: 9, accountId: 'acct-1' })),
  commitSend: vi.fn(async () => ({ success: true, outcome: 'sent' })),
};
const drafts = { delete: vi.fn(async () => ({ success: true })) };

const makeSlice = () => {
  let state: Record<string, any> = {
    imapConfig: { username: 'me@example.com' }, smtpConnected: true, threadEmails: [], emails: [], accounts: [],
    activeAccountId: 'acct-1', pendingSend: null, restoreDraft: null, sendingStatus: 'idle', compose: { isOpen: false, mode: 'new' },
  };
  const set = vi.fn((patch: Record<string, any>) => { state = { ...state, ...patch }; });
  const get = vi.fn(() => ({ ...state, connectSmtp: vi.fn(async () => {}), syncEmails: vi.fn(async () => {}) }));
  return { slice: sliceOver(createComposeSlice, set, get), getState: () => state };
};

const OPTIONS = {
  to: ['friend@example.com'], subject: 'Now', body: 'text', htmlBody: '<p>text</p>', accountId: 'acct-1',
  draftCleanup: { messageId: '<draft-1@test>', accountId: 'acct-1' },
} as any;

beforeEach(() => {
  vi.clearAllMocks();
  smtp.sendWithUndo.mockReset().mockResolvedValue({ success: true, id: 8, accountId: 'acct-1' });
  smtp.scheduleSend.mockReset().mockResolvedValue({ success: true, id: 9, accountId: 'acct-1' });
  vi.useFakeTimers();
  vi.stubGlobal('window', {
    electronAPI: { smtp, drafts, emails: { get: vi.fn() } },
    setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
    clearTimeout: (id: unknown) => clearTimeout(id as never),
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('what main is told about a send', () => {
  // Breaks (compose-3): main cannot tell a forward from an answer and clears the
  // conversation's unsent reply. Now and scheduled alike.
  it.each(['forward', 'reply', undefined])('carries the kind %s', async (kind) => {
    await makeSlice().slice.sendEmail({ ...OPTIONS, kind });
    await makeSlice().slice.sendEmail({ ...OPTIONS, kind, sendAt: 2_000_000_000 });
    expect(smtp.sendWithUndo.mock.calls[0]![0].kind).toBe(kind);
    expect(smtp.scheduleSend.mock.calls[0]![0].kind).toBe(kind);
  });
});

describe('what a reply names as the message it answers', () => {
  const answered = { id: 'row-1', messageId: '<received@test>', threadId: 'thread-1', references: '<first@test>' };
  const popupReply = { ...OPTIONS, kind: 'reply', inReplyTo: '<received@test>', draft: { replyToEmail: { id: 'row-1', messageId: '<received@test>' } } };
  const get = () => (window as any).electronAPI.emails.get as ReturnType<typeof vi.fn>;
  const sent = () => smtp.sendWithUndo.mock.calls[0]![0];

  // Breaks: a reply from a search leaves out what the conversation was before, and
  // some mail apps start a new one.
  it('names the whole conversation of a message no list holds, read by its row id', async () => {
    get().mockResolvedValue({ success: true, data: answered });
    const { slice, getState } = makeSlice();
    await slice.sendEmail(popupReply);
    expect(get()).toHaveBeenCalledExactlyOnceWith('row-1', 'acct-1');
    expect(sent()).toMatchObject({ inReplyTo: '<received@test>', references: ['<first@test>', '<received@test>'] });
    // Changed deliberately (EXT-M1): the row is not put into a conversation that is
    // not open; the thread it was found in shows as the one that was answered.
    expect(getState()).toMatchObject({ threadEmails: [], sentThreadKeys: ['row-1', 'thread-1'] });
  });

  // Breaks: from All Inboxes the row is looked for in the mailbox on screen, which has
  // not got it (or has another message under that id), and the reply names no conversation.
  it.each([
    ['the account it is sent from', undefined, 'acct-2'],
    ['the account the message is in, when it is sent from another', 'acct-3', 'acct-3'],
  ])('looks the message up in %s', async (_which, rowAccount, asked) => {
    get().mockResolvedValue({ success: true, data: answered });
    const draft = { replyToEmail: { ...popupReply.draft.replyToEmail, accountId: rowAccount } };
    await makeSlice().slice.sendEmail({ ...popupReply, accountId: 'acct-2', draft });
    expect(get()).toHaveBeenCalledExactlyOnceWith('row-1', asked);
    expect(sent().references).toEqual(['<first@test>', '<received@test>']);
  });

  // Breaks: the mail of another account, which main cannot find among the active one's:
  // the reply goes out naming the row id, and its recipient sees a new conversation.
  it.each([
    ['search results', { searchResults: [answered] }],
    ['a section', { sectionData: { unread: { emails: [answered] }, read: {} } }],
  ])('finds the message of another account in %s', async (_where, lists) => {
    get().mockResolvedValue({ success: true, data: null });
    const { slice, getState } = makeSlice();
    Object.assign(getState(), lists);
    await slice.sendEmail({ ...popupReply, accountId: 'acct-2' });
    expect(sent()).toMatchObject({ accountId: 'acct-2', inReplyTo: '<received@test>', references: ['<first@test>', '<received@test>'] });
  });

  // Breaks: a lookup that fails or answers another message puts the wrong parent, or a
  // row id, into the mail.
  it.each([
    ['the lookup fails', () => get().mockRejectedValue(new Error('gone'))],
    ['the lookup finds nothing', () => get().mockResolvedValue({ success: true, data: null })],
    ['the lookup answers another message', () => get().mockResolvedValue({ success: true, data: { ...answered, id: 'row-9', messageId: '<other@test>' } })],
  ])('names the message itself when %s', async (_why, arrange) => {
    arrange();
    await makeSlice().slice.sendEmail({ ...popupReply, accountId: 'acct-2' });
    expect(sent()).toMatchObject({ inReplyTo: '<received@test>', references: undefined });
  });

  // Breaks: a forward of another account's mail names a row id nobody else knows.
  it('never sends a row id', async () => {
    get().mockResolvedValue({ success: true, data: null });
    const { slice, getState } = makeSlice();
    await slice.sendEmail({ ...OPTIONS, kind: 'forward', inReplyTo: 'row-1' });
    expect(sent().inReplyTo).toBeUndefined();
    expect(getState().threadEmails).toEqual([]);
  });

  // Breaks: a forward of a message the list holds stops naming it.
  it('still resolves a row id to the message it stands for', async () => {
    get().mockResolvedValue({ success: true, data: answered });
    await makeSlice().slice.sendEmail({ ...OPTIONS, kind: 'forward', inReplyTo: 'row-1' });
    expect(sent().inReplyTo).toBe('<received@test>');
  });
});

describe('a message main did not store', () => {
  const written = { to: 'friend@example.com', cc: 'c@example.com', bcc: 'b@example.com', subject: 'Now', htmlContent: '<p>text</p>', attachments: [{ filename: 'a.pdf' }],
    replyToEmail: null, mode: 'new', isInline: false, accountId: 'acct-1', from: 'alias@example.com', composeId: 'c-1', draftMessageId: '<draft-1@test>', unsaved: true };
  const failing: [string, () => void][] = [
    ['is refused', () => { smtp.sendWithUndo.mockResolvedValue({ success: false, error: 'No.' }); smtp.scheduleSend.mockResolvedValue({ success: false, error: 'No.' }); }],
    ['fails', () => { smtp.sendWithUndo.mockRejectedValue(new Error('gone')); smtp.scheduleSend.mockRejectedValue(new Error('gone')); }],
  ];

  // Breaks (compose-10): the composer has closed, main kept nothing, and the
  // message is gone: at best an older draft of it is left.
  describe.each(failing)('because the send %s', (_why, arrange) => {
    it.each([undefined, 2_000_000_000])('comes back in its composer with everything in it (sendAt %s)', async (sendAt) => {
      arrange();
      const { slice, getState } = makeSlice();
      await expect(slice.sendEmail({ ...OPTIONS, sendAt, draft: written })).rejects.toThrow();
      expect(getState().restoreDraft).toEqual(written);
      expect(getState().compose).toMatchObject({ isOpen: true, mode: 'new', id: expect.any(Number) });
      expect(getState()).toMatchObject({ sendingStatus: 'idle', threadEmails: [], pendingSend: null });
      expect(drafts.delete).not.toHaveBeenCalled();
    });
  });

  // Breaks: the same, when the account went away while the message was written.
  it('comes back when there is no account to send from', async () => {
    const { slice, getState } = makeSlice();
    getState().imapConfig = null;
    await expect(slice.sendEmail({ ...OPTIONS, draft: { ...written, isInline: true } })).rejects.toThrow();
    expect(getState().restoreDraft).toMatchObject({ isInline: true, composeId: 'c-1' });
  });

  // Breaks: an answer to an invitation, sent without a composer, opens an empty one.
  it('opens nothing for a send that had no composer', async () => {
    smtp.sendWithUndo.mockRejectedValueOnce(new Error('gone'));
    const { slice, getState } = makeSlice();
    await expect(slice.sendEmail(OPTIONS)).rejects.toThrow();
    expect(getState()).toMatchObject({ restoreDraft: null, compose: { isOpen: false } });
  });

  // Breaks: refused over a file, the message opens twice, one saved as a draft.
  it('is reopened once when it was refused over a file', async () => {
    smtp.sendWithUndo.mockResolvedValueOnce({ success: false, code: 'attachment', error: 'Not sent.' });
    const { slice, getState } = makeSlice();
    slice.openCompose('new');
    const before = getState().compose.id;
    await expect(slice.sendEmail({ ...OPTIONS, draft: written })).rejects.toThrow('Not sent.');
    expect(getState().restoreDraft).toEqual(written);
    expect(getState().compose.id).toBe(before + 1);
  });
});

describe('the draft of a message that is sent', () => {
  // Breaks (compose-10): main cannot tell which draft to remove once the send is
  // out, and a send without a window leaves it in Drafts.
  it('is named to main with the send, by its composer too', async () => {
    await makeSlice().slice.sendEmail({ ...OPTIONS, draftCleanup: { messageId: '<draft-1@test>', composeId: 'c-1', accountId: 'acct-1' } });
    expect(smtp.sendWithUndo.mock.calls[0]![0].composer).toEqual({ id: 'c-1', draftMessageId: '<draft-1@test>' });
  });
});
