// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { EmailStore, RestoreDraft } from '../../../../src/store/types';

/**
 * An inline reply or forward that comes back after the user left its
 * conversation (Undo in another folder, a send that is refused). What breaks if
 * this file goes red: the text is in no box, not in Drafts and not in Sent: it
 * is gone, or it stands under somebody else's conversation.
 */
let state: Partial<EmailStore> & Record<string, unknown>;
vi.mock('../../../../src/store/email-store', () => ({ useEmailStore: { getState: () => state } }));

const { openConversationOf, showsConversationOf } = await import('../../../../src/utils/restored-conversation');

const row = (id: string, threadId: string | null = 't1') => ({ id, threadId });
const draft = (over: Partial<RestoreDraft> = {}): RestoreDraft => ({
  to: 'uma@x.example', cc: '', htmlContent: '<p>What I wrote</p>', attachments: [],
  replyToEmail: row('a'), mode: 'reply', isInline: true, accountId: 'work', ...over,
});
const openThread = vi.fn();

beforeEach(() => {
  openThread.mockReset();
  state = { selectedEmailId: 'b', threadEmails: [row('a'), row('b')] as never, threadAccountId: 'work', viewAccountId: null, activeAccountId: 'work', restoreDraft: null, openThread };
});

describe('showsConversationOf', () => {
  const shows = (over: Record<string, unknown> = {}, message = draft()) => showsConversationOf({ ...state, ...over } as EmailStore, message);

  // Breaks: Undo does not bring the box back in the conversation the user never left.
  it('is true on any message of the conversation, from its own account', () => {
    expect(shows()).toBe(true);
    // The message it answers is not listed, its conversation is.
    expect(shows({ threadEmails: [row('b')] })).toBe(true);
    // A message sent without naming an account belongs to the open one.
    expect(shows({}, draft({ accountId: undefined }))).toBe(true);
  });

  // Breaks: the conversation that was opened for it waits for its messages, and the text with it for ever when they cannot be read.
  it('is true for the answered message itself while its conversation is loading', () => {
    expect(shows({ selectedEmailId: 'a', threadEmails: [] })).toBe(true);
  });

  // Breaks: the text goes to another conversation, whose box it cannot stand in, and is lost.
  it.each([
    ['nothing is open', { selectedEmailId: null }],
    ['another conversation is open', { selectedEmailId: 'x', threadEmails: [row('x', 't2')] }],
    ['the next one is chosen and the old messages are still there', { selectedEmailId: 'x' }],
    ['the same conversation of another account is open', { threadAccountId: 'home', threadEmails: [row('b')] }],
  ])('is false when %s', (_name, over) => {
    expect(shows(over)).toBe(false);
  });

  // Breaks: a message that answers nothing is taken for one that belongs here.
  it('is false for a message that answers nothing', () => {
    expect(shows({}, draft({ replyToEmail: null }))).toBe(false);
  });
});

describe('openConversationOf', () => {
  const comesBack = (message: RestoreDraft | null, inStore: RestoreDraft | null = message) => { state.restoreDraft = inStore; openConversationOf(message); };

  // Breaks: Undo from another folder brings nothing back; the text was lost for good with the next mail that was opened.
  it('opens the conversation a message was written in, in its own account', () => {
    comesBack(draft());
    expect(openThread).toHaveBeenCalledExactlyOnceWith('a', 't1', 'work');
  });

  // Breaks: a mail without a conversation of its own cannot be opened again.
  it('opens a single mail by its own id', () => {
    comesBack(draft({ replyToEmail: row('a', null), mode: 'forward' }));
    expect(openThread).toHaveBeenCalledExactlyOnceWith('a', 'a', 'work');
  });

  // Breaks: the reader jumps away although the box is back already, or a popup drags its conversation along.
  it.each([
    ['nothing came back', null, null],
    ['the reader has taken it', draft(), null],
    ['another message came back since', draft(), draft()],
    ['it was written in the popup', draft({ isInline: false }), undefined],
    ['it answers nothing', draft({ replyToEmail: null }), undefined],
  ] as [string, RestoreDraft | null, RestoreDraft | null | undefined][])('opens nothing when %s', (_name, message, inStore) => {
    comesBack(message, inStore);
    expect(openThread).not.toHaveBeenCalled();
  });
});
