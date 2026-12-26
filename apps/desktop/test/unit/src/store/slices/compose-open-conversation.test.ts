import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../../src/components/email-list/CategoryBadges', () => ({
  clearCategoryBadgeCache: vi.fn(),
  applyEmailCategories: vi.fn(),
  getCachedCategorySlugs: vi.fn(() => []),
  warmCategoryDefs: vi.fn(),
}));

import { shouldSuppressDraftAutoOpen, threadKeysOf } from '../../../../../src/components/email-detail/utils';
import { createComposeSlice } from '../../../../../src/store/slices/compose-slice';
import { answeredLine } from '../../../../../src/utils/forward-quote';

import { sliceOver } from './slice-over';

/**
 * What breaks if this file goes red: a sent message shows up in a conversation
 * it has nothing to do with, and the next Reply there goes to ITS recipient; or
 * the draft of a message just sent opens again under it, ready to go out twice.
 */
const smtp = {
  sendWithUndo: vi.fn(async (_payload: Record<string, any>, _holdMs: number): Promise<Record<string, unknown>> => ({ success: true, id: 8, accountId: 'acct-1' })),
  scheduleSend: vi.fn(async (): Promise<Record<string, unknown>> => ({ success: true, id: 9 })),
  commitSend: vi.fn(async (): Promise<Record<string, unknown>> => ({ success: true, outcome: 'sent' })),
  cancelSend: vi.fn(async () => ({ success: true, cancelled: true })),
  connectFor: vi.fn(async () => ({ success: true })),
};

const ZED = { id: 'zed-1', messageId: '<zed-1@acme.example>', threadId: 't-zed', fromAddress: 'zed@acme.example', references: '<zed-0@acme.example>' };
const NEW = { to: ['ravi@example.test'], subject: 'Unrelated', body: 'text', htmlBody: '<p>text</p>', accountId: 'acct-1' } as any;
const REPLY = {
  ...NEW, to: ['zed@acme.example'], kind: 'reply', inReplyTo: ZED.messageId,
  draft: { replyToEmail: ZED, mode: 'reply', isInline: false }, draftCleanup: { threadId: 't-zed', composeId: 'c-1' },
};

const makeSlice = (over: Record<string, any> = {}) => {
  let state: Record<string, any> = {
    imapConfig: { username: 'me@example.test' }, smtpConnected: true, emails: [], threadEmails: [ZED], threadAccountId: 'acct-1',
    accounts: [{ id: 'acct-1', email: 'me@example.test' }, { id: 'acct-2', email: 'other@example.test' }],
    activeAccountId: 'acct-1', viewAccountId: null, pendingSend: null, restoreDraft: null, sendingStatus: 'idle', compose: { isOpen: false }, sentThreadKeys: [], ...over,
  };
  const steps: Record<string, any>[] = [];
  const set = vi.fn((patch: Record<string, any>) => { state = { ...state, ...patch }; steps.push(state); });
  const get = vi.fn(() => ({ ...state, connectSmtp: vi.fn(async () => {}), syncEmails: vi.fn(async () => {}) }));
  return { slice: sliceOver(createComposeSlice, set, get), getState: () => state, steps };
};
const sentRows = (state: Record<string, any>) => state.threadEmails.filter((row: any) => row.id !== ZED.id);

beforeEach(() => {
  vi.clearAllMocks();
  smtp.sendWithUndo.mockReset().mockResolvedValue({ success: true, id: 8, accountId: 'acct-1' });
  vi.useFakeTimers();
  vi.stubGlobal('window', {
    electronAPI: { smtp, drafts: { delete: vi.fn(async () => ({ success: true })) }, emails: { get: vi.fn(async () => ({ success: true, data: null })) } },
    setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
    clearTimeout: (id: unknown) => clearTimeout(id as never),
  });
  vi.stubGlobal('alert', vi.fn());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('where a sent message is shown', () => {
  // Breaks (EXT-M1): THE regression. The new mail becomes the last message of
  // whatever is open, and Reply answers its recipient with the text meant for Zed.
  it('leaves an open conversation alone when a new message is sent', async () => {
    const { slice, getState } = makeSlice();
    await slice.sendEmail(NEW);
    expect(getState().threadEmails).toEqual([ZED]);
    expect(getState().threadEmails.at(-1).fromAddress).toBe('zed@acme.example');
  });

  // Breaks: the same for an answer to a message of another conversation.
  it('leaves it alone when a message of another conversation is answered', async () => {
    const other = { id: 'x-1', messageId: '<x-1@acme.example>', threadId: 't-other' };
    const { slice, getState } = makeSlice({ emails: [other] });
    await slice.sendEmail({ ...NEW, kind: 'reply', inReplyTo: other.messageId });
    expect(getState().threadEmails).toEqual([ZED]);
  });

  // Breaks: a reply the user just sent does not appear in its conversation.
  it.each([['reply', ZED.messageId], ['forward', ZED.id]])('shows a %s in the conversation it belongs to', async (kind, inReplyTo) => {
    const { slice, getState } = makeSlice();
    await slice.sendEmail({ ...REPLY, kind, inReplyTo });
    expect(sentRows(getState())).toMatchObject([{ threadId: 't-zed', subject: 'Unrelated' }]);
  });

  // Breaks: the same thread id exists in every account that got the mail; a reply
  // sent from another one appears in this one's conversation, and is not there later.
  it('does not show a reply sent from another account', async () => {
    const { slice, getState } = makeSlice();
    await slice.sendEmail({ ...REPLY, accountId: 'acct-2' });
    expect(getState().threadEmails).toEqual([ZED]);
  });

  // The conversation of another account, open from All Inboxes, is that account's.
  it('shows a reply in a conversation of the account it is sent from, not the active one', async () => {
    const { slice, getState } = makeSlice({ threadAccountId: 'acct-2', viewAccountId: 'acct-2' });
    await slice.sendEmail({ ...REPLY, accountId: 'acct-2' });
    expect(sentRows(getState())).toHaveLength(1);
  });

  // Breaks (LT-068): a reply to the message just sent quotes "me wrote:" instead of the
  // user's name, and goes out like that.
  it.each([
    ['the name of the account it goes from', { ...REPLY, accountId: 'acct-2' }, 'Asha at Home'],
    ['the full name from Settings, without one', REPLY, 'Asha Kapoor'],
    ['no name at a shared address', { ...REPLY, from: 'support@example.test' }, null],
  ])('carries %s', async (_what, options, fromName) => {
    vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ profileName: 'Asha Kapoor' }) });
    const { slice, getState } = makeSlice({
      threadAccountId: options.accountId, viewAccountId: options.accountId,
      accounts: [{ id: 'acct-1', email: 'me@example.test' }, { id: 'acct-2', email: 'other@example.test', name: 'Asha at Home' }],
    });
    await slice.sendEmail(options);
    expect(sentRows(getState())[0].fromName).toBe(fromName);
    const quoted = answeredLine(sentRows(getState())[0]);
    expect(quoted).toContain(`, ${fromName ?? 'support@example.test'} wrote:`);
  });

  // Breaks: the sent message shows the account's own address, not the alias it went out as.
  it('names the alias it was sent as', async () => {
    const { slice, getState } = makeSlice();
    await slice.sendEmail({ ...REPLY, from: 'sales@example.test' });
    expect(sentRows(getState())).toMatchObject([{ fromAddress: 'sales@example.test' }]);
  });

  // Breaks (EXT-P1): a second answer, to one's own encrypted message, goes out readable.
  it.each([[true, 'encrypted'], [false, null]])('marks a message sent with encryption %s as %s', async (encrypt, pgpStatus) => {
    const { slice, getState } = makeSlice();
    await slice.sendEmail({ ...REPLY, pgp: { encrypt, sign: false } });
    expect(sentRows(getState())[0].pgpStatus).toBe(pgpStatus);
  });

  // Breaks: Undo while another conversation was opened puts the messages of the
  // first one into it, and Reply there answers the wrong person.
  it('does not bring back a conversation that was left while Undo asked the Outbox', async () => {
    const { slice, getState } = makeSlice();
    await slice.sendEmail(REPLY);
    const opened = { id: 'ann-1', threadId: 't-ann' };
    smtp.cancelSend.mockImplementationOnce(async () => {
      getState().threadEmails = [opened];
      return { success: true, cancelled: true };
    });
    await slice.undoSend();
    expect(getState().threadEmails).toEqual([opened]);
  });
});

describe('the draft of a message that is being sent', () => {
  const mayOpen = (state: Record<string, any>) => !shouldSuppressDraftAutoOpen(threadKeysOf(state.threadEmails), new Set(), state.sentThreadKeys);

  // Breaks (W3): THE regression. Between the row and the end of the send the
  // reader finds the autosaved draft and opens it, ready to be sent once more.
  it('is held back from before anything is waited for until after the send', async () => {
    const { slice, getState, steps } = makeSlice();
    const sending = slice.sendEmail(REPLY);
    expect(mayOpen(getState())).toBe(false);
    await sending;
    // At no step was the row there and the draft free to open.
    expect(steps.filter((step) => sentRows(step).length > 0).length).toBeGreaterThan(0);
    expect(steps.some(mayOpen)).toBe(false);

    await vi.advanceTimersByTimeAsync(301_000);
    expect(getState().pendingSend).toBeNull();
    expect(mayOpen(getState())).toBe(false);
  });

  // Breaks: after Undo, or a send that failed, the text of the message is in a
  // draft no conversation offers any more.
  it.each([
    ['Undo', async (slice: any) => { await slice.sendEmail(REPLY); await slice.undoSend(); }],
    ['a refusal by the Outbox', async (slice: any) => { smtp.sendWithUndo.mockResolvedValue({ success: false, error: 'No.' }); await slice.sendEmail(REPLY).catch(() => {}); }],
    ['a locked key', async (slice: any) => { smtp.sendWithUndo.mockResolvedValue({ success: false, code: 'locked' }); await slice.sendEmail(REPLY); }],
    ['a refusal later', async (slice: any) => { smtp.commitSend.mockResolvedValueOnce({ success: false, error: 'No.' }); await slice.sendEmail(REPLY); await vi.advanceTimersByTimeAsync(301_000); }],
    ['a time that could not be set', async (slice: any) => { smtp.scheduleSend.mockResolvedValueOnce({ success: false }); await slice.sendEmail({ ...REPLY, sendAt: 2_000_000_000 }).catch(() => {}); }],
    ['a locked key when it was to go later', async (slice: any) => { smtp.scheduleSend.mockResolvedValueOnce({ success: false, code: 'locked' }); await slice.sendEmail({ ...REPLY, sendAt: 2_000_000_000 }); }],
  ])('may open again after %s', async (_what, doIt) => {
    const { slice, getState } = makeSlice();
    await doIt(slice);
    expect(getState().threadEmails).toEqual([ZED]);
    expect(mayOpen(getState())).toBe(true);
    // Not a click on its row alone: nothing says any more that it is being sent.
    expect(getState().sentComposeIds).toEqual([]);
  });

  // Breaks (W-3): a click opens the draft of a message on its way, a forward's too,
  // and it is sent twice. Of another message's draft this must say nothing.
  it.each(['reply', 'forward'])('is known by its composer, not only by the conversation (%s)', async (kind) => {
    const { slice, getState } = makeSlice({ sentComposeIds: ['c-0', 'c-1'] });
    await slice.sendEmail({ ...REPLY, kind });
    expect(getState().sentComposeIds).toEqual(['c-0', 'c-1']);
    await slice.undoSend();
    expect(getState().sentComposeIds).toEqual(['c-0']);
    // Sent without a composer of its own (an extension): nothing to remember.
    await slice.sendEmail({ ...REPLY, kind, draftCleanup: undefined });
    expect(getState().sentComposeIds).toEqual(['c-0']);
  });

  // THE regression of W-3: once a message had gone out in a conversation, no draft
  // written there later opened with it until the app was started again.
  it('no longer holds back what is written there afterwards', async () => {
    const { slice, getState } = makeSlice();
    await slice.sendEmail(REPLY);
    await vi.advanceTimersByTimeAsync(301_000);
    slice.draftSavedIn(['t-other']);
    expect(mayOpen(getState())).toBe(false);
    slice.draftSavedIn(['t-zed', 'zed-1']);
    expect(mayOpen(getState())).toBe(true);
    expect(getState().sentComposeIds).toEqual(['c-1']);
  });

  // Breaks: a half-written reply is never offered again once a forward was sent
  // from its conversation; the forward's own draft is a message of its own.
  it('is not held back by a forward from the same conversation', async () => {
    const { slice, getState } = makeSlice();
    await slice.sendEmail({ ...REPLY, kind: 'forward', inReplyTo: ZED.id, draftCleanup: { composeId: 'c-1' } });
    expect(mayOpen(getState())).toBe(true);
  });
});

describe('an answer to a message sent a moment ago', () => {
  const own = { id: 'sent-1798050558438-abc123xyz', threadId: 't-zed', inReplyTo: ZED.messageId, references: `${ZED.references} ${ZED.messageId}` };
  const answer = (messageId: string, inReplyTo: string) => ({ ...REPLY, inReplyTo, draft: { ...REPLY.draft, replyToEmail: { id: own.id, messageId } } });
  const sent = () => smtp.sendWithUndo.mock.calls[0]![0];

  // Breaks (x-writing-3): it names <pending-…@local>, which nobody else knows, and
  // the recipient sees a separate conversation.
  it('joins the conversation at the message that one answered while its own name is not known', async () => {
    const pending = '<pending-1798050558438@local>';
    const { slice } = makeSlice({ threadEmails: [ZED, { ...own, messageId: pending }] });
    await slice.sendEmail(answer(pending, pending));
    expect(sent()).toMatchObject({ inReplyTo: ZED.messageId, references: ['<zed-0@acme.example>', ZED.messageId] });
  });

  it('names it once its row does, also when the box was opened before', async () => {
    const { slice } = makeSlice({ threadEmails: [ZED, { ...own, messageId: '<real@example.test>' }] });
    await slice.sendEmail(answer('<pending-1798050558438@local>', own.id));
    expect(sent()).toMatchObject({ inReplyTo: '<real@example.test>', references: ['<zed-0@acme.example>', ZED.messageId, '<real@example.test>'] });
  });

  it('names nothing when that row is gone', async () => {
    const { slice } = makeSlice();
    await slice.sendEmail(answer('<pending-1798050558438@local>', '<pending-1798050558438@local>'));
    expect(sent().inReplyTo).toBeUndefined();
  });
});
