import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../../src/components/email-list/CategoryBadges', () => ({
  clearCategoryBadgeCache: vi.fn(),
  applyEmailCategories: vi.fn(),
  getCachedCategorySlugs: vi.fn(() => []),
  warmCategoryDefs: vi.fn(),
}));

import { useSendNoticeStore } from '../../../../../src/store/send-notice';
import { createComposeSlice, partlyRefusedText, SENDING_NOT_SET_UP_MESSAGE, STILL_IN_OUTBOX_MESSAGE, UNDO_TOO_LATE_MESSAGE } from '../../../../../src/store/slices/compose-slice';

import { sliceOver } from './slice-over';

// What breaks if this suite goes red: the "Sent" badge after the undo window,
// and the user's copy of a send that did not go. When the window runs out the
// composer asks main to release the held send, and main says what became of
// THAT send. A refusal — failed for good, not in the Outbox and not sent, its
// account not open — used to show "Sent" all the same; then it showed nothing
// at all, left the optimistic "sent" row in the thread and deleted the draft.
// Now it is reported like any other failed send, the row goes, and the draft
// stays (1.5.3 review). A send main released (sent — by this commit or by an
// earlier drain — or queued) shows "Sent" and the draft goes, as before.

/** The conversation on screen, which the messages here answer: only then is the sent row shown in it. */
const OPEN = { id: 'open-1', messageId: '<open-1@example.com>', threadId: 't1', subject: 'Open' };

const makeSlice = () => {
  let state: Record<string, any> = {
    imapConfig: { username: 'me@example.com' },
    smtpConnected: true,
    threadEmails: [OPEN],
    emails: [],
    accounts: [],
    activeAccountId: 'acct-1',
    pendingSend: null,
    sendingStatus: 'idle',
  };
  const set = vi.fn((patch: Record<string, any>) => { state = { ...state, ...patch }; });
  const get = vi.fn(() => ({ ...state, connectSmtp: vi.fn(async () => {}), syncEmails: vi.fn(async () => {}) }));
  return { slice: sliceOver(createComposeSlice, set, get), set, getState: () => state, patch: (p: Record<string, any>) => { state = { ...state, ...p }; } };
};

const smtp = {
  // Main says whose outbox holds row 8: the active account at send time.
  sendWithUndo: vi.fn(async (): Promise<Record<string, unknown>> => ({ success: true, id: 8, accountId: 'acct-1' })),
  commitSend: vi.fn(async (): Promise<Record<string, unknown>> => ({ success: true, outcome: 'sent' })),
  cancelSend: vi.fn(async () => ({ success: true, cancelled: true })),
  connectFor: vi.fn(async () => ({ success: true })),
};
const drafts = { delete: vi.fn(async () => ({ success: true })) };

const OPTIONS = {
  to: ['friend@example.com'],
  subject: 'Now',
  body: 'text',
  htmlBody: '<p>text</p>',
  inReplyTo: OPEN.messageId,
  draftCleanup: { threadId: 't1', messageId: 'd1', subject: 'Now', to: 'friend@example.com' },
} as any;

/** Send, then let the undo window run out so the commit fires and settles. */
async function sendAndCommit() {
  const harness = makeSlice();
  await harness.slice.sendEmail(OPTIONS);
  expect(harness.getState().pendingSend).toMatchObject({ sendId: 8 });
  await vi.advanceTimersByTimeAsync(301_000);
  expect(smtp.commitSend).toHaveBeenCalledWith(8, 'acct-1');
  return harness;
}

/** What the user was told, apart from "Sent". */
const told = () => useSendNoticeStore.getState().notices.map(({ text, problem, outbox }) => ({ text, problem, outbox }));

const everShownSent = (set: ReturnType<typeof vi.fn>) => set.mock.calls.some(([patch]) => (patch as { sendingStatus?: string }).sendingStatus === 'sent');

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.stubGlobal('window', {
    electronAPI: { smtp, drafts, emails: { get: vi.fn() } },
    setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
    clearTimeout: (id: unknown) => clearTimeout(id as never),
  });
  useSendNoticeStore.setState({ notices: [] });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the commit at the end of the undo window', () => {
  // Breaks: a message that waits in the Outbox (no connection) stands in Drafts
  // beside it, from where it is sent a second time. Changed on purpose
  // (x-writing-2): it is not shown as "Sent", which it is not; the user is told
  // where it is.
  it.each([
    [{ success: true, outcome: 'queued' }],
    [{ success: true, outcome: 'deferred', deferred: true }],
  ])('says it waits in the Outbox and removes the draft when main answers %j', async (answer) => {
    smtp.commitSend.mockResolvedValueOnce(answer);
    const { set } = await sendAndCommit();

    expect(everShownSent(set)).toBe(false);
    expect(told()).toEqual([{ text: STILL_IN_OUTBOX_MESSAGE, problem: false, outbox: true }]);
    expect(drafts.delete).toHaveBeenCalledWith(OPTIONS.draftCleanup);
  });

  // Breaks (LT-070): the user is promised that a message goes out by itself when nothing
  // can send it before they set sending up; or is told to set it up when it is.
  describe('for an account', () => {
    const imapConfig = { host: 'imap.example.com', username: 'me@example.com', authMethod: 'password' };
    const ready = { id: 'acct-1', email: 'me@example.com', imapConfig, smtpConfigured: true, smtpConfig: { host: 'smtp.example.com' } };
    const notReady = { id: 'acct-2', email: 'me@other.example', imapConfig: { ...imapConfig, host: 'imap.other.example' } };
    const noticeAfter = async (accountId: string | undefined, before: object[], after = before) => {
      smtp.commitSend.mockResolvedValueOnce({ success: true, outcome: 'deferred', deferred: true });
      const { slice, patch } = makeSlice();
      patch({ accounts: before });
      await slice.sendEmail({ ...OPTIONS, accountId });
      patch({ accounts: after });
      await vi.advanceTimersByTimeAsync(301_000);
      return told();
    };
    const setUpFirst = [{ text: SENDING_NOT_SET_UP_MESSAGE, problem: false, outbox: true }];
    const byItself = [{ text: STILL_IN_OUTBOX_MESSAGE, problem: false, outbox: true }];

    it('without sending settings says that they are missing', async () => {
      expect(await noticeAfter(undefined, [{ ...notReady, id: 'acct-1' }])).toEqual(setUpFirst);
    });

    it('speaks of the account the message goes from, not of the one that is open', async () => {
      expect(await noticeAfter('acct-2', [ready, notReady])).toEqual(setUpFirst);
      useSendNoticeStore.setState({ notices: [] });
      expect(await noticeAfter('acct-1', [ready, notReady])).toEqual(byItself);
    });

    it('that was set up while the message was held says that it goes', async () => {
      expect(await noticeAfter(undefined, [{ ...notReady, id: 'acct-1' }], [ready])).toEqual(byItself);
    });
  });

  // Changed on purpose: main removes the draft of a message that is out, also
  // with no window open. Breaks: it is removed twice, and the second time the
  // whole Drafts folder on the server is searched for a draft that is gone.
  it('shows Sent and leaves the draft to main when the message is out', async () => {
    const { set } = await sendAndCommit();
    expect(everShownSent(set)).toBe(true);
    expect(told()).toEqual([]);
    expect(drafts.delete).not.toHaveBeenCalled();
  });

  // Breaks (W1): THE regression. The server refused one of the recipients, the
  // app says "Sent", and nobody ever learns that they did not get it.
  it('names whoever the server refused, beside Sent', async () => {
    smtp.commitSend.mockResolvedValueOnce({ success: true, outcome: 'sent', refused: ['gone@example.com'] });
    const { set } = await sendAndCommit();
    expect(everShownSent(set)).toBe(true);
    expect(told()).toEqual([{ text: partlyRefusedText(['gone@example.com']), problem: true, outbox: true }]);
    expect(told()[0]!.text).toContain('not to gone@example.com: the server refused this address');
    expect(partlyRefusedText(['a@x.example', 'b@x.example', 'c@x.example', 'd@x.example', 'e@x.example']))
      .toContain('a@x.example, b@x.example, c@x.example and 2 more: the server refused these addresses');
  });

  // Breaks (x-writing-2): the Undo button stays after its time, while a slow
  // server is still being waited for, and a click on it does nothing.
  it('takes Undo away when its time is over, before the server has answered', async () => {
    let answer: (value: Record<string, unknown>) => void = () => {};
    smtp.commitSend.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const harness = await sendAndCommit();
    expect(harness.getState()).toMatchObject({ pendingSend: null, sendingStatus: 'sending' });
    answer({ success: true, outcome: 'sent' });
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.getState().sendingStatus).toBe('sent');
  });

  // Breaks: Undo pressed too late shows a green "Sent" and not a word more.
  it('says so when Undo comes too late', async () => {
    smtp.cancelSend.mockResolvedValueOnce({ success: true, cancelled: false });
    const harness = makeSlice();
    await harness.slice.sendEmail(OPTIONS);
    await harness.slice.undoSend();
    expect(everShownSent(harness.set)).toBe(false);
    expect(harness.getState()).toMatchObject({ pendingSend: null, sendingStatus: 'idle' });
    expect(harness.getState().threadEmails).toHaveLength(2);
    expect(told()).toEqual([{ text: UNDO_TOO_LATE_MESSAGE, problem: false, outbox: false }]);
  });

  // Breaks (W8): the sent row keeps a made-up name, and a reply written to it
  // at once is no answer to it for anybody.
  it('gives the sent row the name the message really has', async () => {
    smtp.sendWithUndo.mockResolvedValueOnce({ success: true, id: 8, accountId: 'acct-1', messageId: '<real@example.com>' });
    const harness = makeSlice();
    await harness.slice.sendEmail(OPTIONS);
    expect(harness.getState().threadEmails.map((e: { messageId: string }) => e.messageId)).toEqual([OPEN.messageId, '<real@example.com>']);
  });

  // Breaks: THE regression — a refusal is shown as "Sent".
  // Changed deliberately (1.5.3 review): the draft is KEPT now (it used to be
  // deleted on a refusal too), the optimistic row leaves the thread, and the
  // user is told, as for any send that fails.
  it.each([
    [{ success: false, notFound: true, error: 'This message is no longer in the Outbox.' }, 'The message was not sent. This message is no longer in the Outbox.'],
    [{ success: false, unavailable: true, error: 'The account this message is sent from is not available right now.' }, 'The message was not sent. The account this message is sent from is not available right now.'],
    [{ success: false, outcome: 'failed', failed: 1, error: 'The message was not sent. It is in the Outbox.' }, 'The message was not sent. It is in the Outbox.'],
    [{ success: false, error: 'The Outbox could not be read. Try again.' }, 'The message was not sent. The Outbox could not be read. Try again.'],
  ])('does not show Sent when main answers %j: reports it, drops the sent row, keeps the draft', async (answer, text) => {
    smtp.commitSend.mockResolvedValueOnce(answer);
    const { set, getState } = await sendAndCommit();

    expect(everShownSent(set)).toBe(false);
    expect(getState()).toMatchObject({ sendingStatus: 'idle', pendingSend: null, threadEmails: [OPEN] });
    expect(drafts.delete).not.toHaveBeenCalled();
    // With the way to the Outbox only when the message is there.
    expect(told()).toEqual([{ text, problem: true, outbox: 'outcome' in answer }]);
  });

  // A refusal with no reason still tells the user something.
  it('gives a refusal with no reason a reason', async () => {
    smtp.commitSend.mockResolvedValueOnce({ success: false });
    await sendAndCommit();
    expect(told()).toEqual([{ text: 'The message was not sent.', problem: true, outbox: false }]);
  });

  // Breaks: a held send the drain sent before the window's commit came (main
  // answers `sent`, from the queue's record of what it sent) shows nothing.
  it('shows Sent when main reports the send already went with an earlier drain', async () => {
    smtp.commitSend.mockResolvedValueOnce({ success: true, outcome: 'sent' });
    const { set, getState } = await sendAndCommit();

    expect(everShownSent(set)).toBe(true);
    expect(getState().threadEmails).toHaveLength(2);
    expect(told()).toEqual([]);
  });

  // A newer send superseded this one: its refusal must not touch the newer
  // send's status, but the user is still told and the draft kept.
  it('reports a refused earlier send without touching the newer send', async () => {
    smtp.commitSend.mockResolvedValueOnce({ success: false, outcome: 'failed', error: '550 mailbox unavailable' });
    smtp.sendWithUndo.mockResolvedValueOnce({ success: true, id: 8, accountId: 'acct-1' }).mockResolvedValueOnce({ success: true, id: 9, accountId: 'acct-1' });
    const harness = makeSlice();
    await harness.slice.sendEmail(OPTIONS);
    await harness.slice.sendEmail({ ...OPTIONS, subject: 'Second' });
    await vi.advanceTimersByTimeAsync(0);

    expect(smtp.commitSend).toHaveBeenCalledWith(8, 'acct-1');
    expect(told()).toEqual([{ text: '550 mailbox unavailable', problem: true, outbox: true }]);
    expect(harness.getState().pendingSend).toMatchObject({ sendId: 9 });
    expect(harness.getState().threadEmails.map((e: { subject: string }) => e.subject)).toEqual(['Open', 'Second']);
    expect(drafts.delete).not.toHaveBeenCalled();
  });

  // Transient bridge failure: the send is persisted and drains later — not a
  // loss. Changed on purpose: it used to show "Sent".
  it('treats a commit call that throws as persisted', async () => {
    smtp.commitSend.mockRejectedValueOnce(new Error('bridge gone'));
    const { set } = await sendAndCommit();

    expect(everShownSent(set)).toBe(false);
    expect(told()).toEqual([{ text: STILL_IN_OUTBOX_MESSAGE, problem: false, outbox: true }]);
    expect(drafts.delete).toHaveBeenCalledWith(OPTIONS.draftCleanup);
  });
});

// Breaks: THE regression. The send's row id (8) is a number in ONE account's
// outbox. The composer sent from the active account with no account named,
// and commit/Undo named none either, so main resolved row 8 in whichever
// account was active WHEN THE WINDOW RAN OUT — after a switch, another
// account's send 8 (a mail scheduled for tomorrow) was released today. The
// composer now keeps the account main said holds the row and names it.
// THE faults of LT-105.
describe('a message that is sent again', () => {
  const notices = () => useSendNoticeStore.getState().notices.map((n) => n.text);
  const again = { ...OPTIONS, draftCleanup: { ...OPTIONS.draftCleanup, composeId: 'c1' } };

  // Breaks: "The message was not sent" stays beside "Sent" for a message that did go.
  it('closes what was said about it before, and nothing about others', async () => {
    useSendNoticeStore.setState({ notices: [
      { id: 1, text: 'about this one', problem: true, outbox: false, composeId: 'c1' }, { id: 2, text: 'about another', problem: true, outbox: false, composeId: 'c2' },
    ] });
    await makeSlice().slice.sendEmail(again);
    expect(notices()).toEqual(['about another']);
  });

  // Breaks: the notice of a refusal at the end of the undo window outlives the next, successful try.
  it('keeps with a refusal which composer it was written in', async () => {
    smtp.commitSend.mockResolvedValueOnce({ success: false, error: 'Refused.' });
    const { slice } = makeSlice();
    await slice.sendEmail(again);
    await vi.advanceTimersByTimeAsync(301_000);
    expect(useSendNoticeStore.getState().notices.at(-1)).toMatchObject({ problem: true, composeId: 'c1' });
  });

  // Breaks: with no account the user reads "No account configured", which says neither what to do nor that the message is safe.
  it('says what to do when there is no account', async () => {
    const { slice, patch } = makeSlice();
    patch({ imapConfig: null });
    await expect(slice.sendEmail(again)).rejects.toThrow('Add an email account first, then send it again.');
    expect(smtp.sendWithUndo).not.toHaveBeenCalled();
  });
});

describe('the account of a held send', () => {
  it('commits in the account main reported, after the active account changed', async () => {
    const harness = makeSlice();
    await harness.slice.sendEmail(OPTIONS);
    harness.patch({ activeAccountId: 'acct-2' });

    await vi.advanceTimersByTimeAsync(301_000);

    expect(smtp.commitSend).toHaveBeenCalledWith(8, 'acct-1');
  });

  it('undoes in the account main reported, after the active account changed', async () => {
    const harness = makeSlice();
    await harness.slice.sendEmail(OPTIONS);
    harness.patch({ activeAccountId: 'acct-2' });

    await harness.slice.undoSend();

    expect(smtp.cancelSend).toHaveBeenCalledWith(8, 'acct-1');
    expect(smtp.commitSend).not.toHaveBeenCalled();
  });

  // Without an account from main there is nothing to name: Undo says so
  // (null), and main refuses rather than guess — the hold then simply runs out.
  it('names no account when main reported none', async () => {
    smtp.sendWithUndo.mockResolvedValueOnce({ success: true, id: 8 });
    const harness = makeSlice();
    await harness.slice.sendEmail(OPTIONS);

    await harness.slice.undoSend();

    expect(smtp.cancelSend).toHaveBeenCalledWith(8, null);
  });

  // A send AS another account: main reports that account, and it is named.
  it('names the send-as account main reported', async () => {
    smtp.sendWithUndo.mockResolvedValueOnce({ success: true, id: 3, accountId: 'acct-2' });
    const harness = makeSlice();
    await harness.slice.sendEmail({ ...OPTIONS, accountId: 'acct-2' });

    await vi.advanceTimersByTimeAsync(301_000);

    expect(smtp.commitSend).toHaveBeenCalledWith(3, 'acct-2');
  });
});
