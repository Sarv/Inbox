import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../../src/components/email-list/CategoryBadges', () => ({
  clearCategoryBadgeCache: vi.fn(),
  applyEmailCategories: vi.fn(),
  getCachedCategorySlugs: vi.fn(() => []),
  warmCategoryDefs: vi.fn(),
}));

import { createComposeSlice } from '../../../../../src/store/slices/compose-slice';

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

const makeSlice = () => {
  let state: Record<string, any> = {
    imapConfig: { username: 'me@example.com' },
    smtpConnected: true,
    threadEmails: [],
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

const everShownSent = (set: ReturnType<typeof vi.fn>) => set.mock.calls.some(([patch]) => (patch as { sendingStatus?: string }).sendingStatus === 'sent');

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.stubGlobal('window', {
    electronAPI: { smtp, drafts, emails: { get: vi.fn() } },
    setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
    clearTimeout: (id: unknown) => clearTimeout(id as never),
  });
  // How a failed send is reported to the user (reportSendFailure).
  vi.stubGlobal('alert', vi.fn());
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
  // Breaks: a released send is not shown as sent.
  it.each([
    [{ success: true, outcome: 'sent' }],
    [{ success: true, outcome: 'queued' }],
    [{ success: true, outcome: 'deferred', deferred: true }],
  ])('shows Sent and removes the draft when main answers %j', async (answer) => {
    smtp.commitSend.mockResolvedValueOnce(answer);
    const { set } = await sendAndCommit();

    expect(everShownSent(set)).toBe(true);
    expect(drafts.delete).toHaveBeenCalledWith(OPTIONS.draftCleanup);
  });

  // Breaks: THE regression — a refusal is shown as "Sent".
  // Changed deliberately (1.5.3 review): the draft is KEPT now (it used to be
  // deleted on a refusal too), the optimistic row leaves the thread, and the
  // user is told, as for any send that fails.
  it.each([
    [{ success: false, notFound: true, error: 'This message is no longer in the Outbox.' }],
    [{ success: false, unavailable: true, error: 'The account this message is sent from is not available right now.' }],
    [{ success: false, outcome: 'failed', failed: 1, error: '550 mailbox unavailable' }],
    [{ success: false, error: 'The Outbox could not be read. Try again.' }],
  ])('does not show Sent when main answers %j: reports it, drops the sent row, keeps the draft', async (answer) => {
    smtp.commitSend.mockResolvedValueOnce(answer);
    const { set, getState } = await sendAndCommit();

    expect(everShownSent(set)).toBe(false);
    expect(getState()).toMatchObject({ sendingStatus: 'idle', pendingSend: null, threadEmails: [] });
    expect(drafts.delete).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledWith(`Failed to send email: ${answer.error}`);
  });

  // A refusal with no reason still tells the user something.
  it('gives a refusal with no reason a reason', async () => {
    smtp.commitSend.mockResolvedValueOnce({ success: false });
    await sendAndCommit();
    expect(alert).toHaveBeenCalledWith('Failed to send email: The message could not be sent.');
  });

  // Breaks: a held send the drain sent before the window's commit came (main
  // answers `sent`, from the queue's record of what it sent) shows nothing.
  it('shows Sent when main reports the send already went with an earlier drain', async () => {
    smtp.commitSend.mockResolvedValueOnce({ success: true, outcome: 'sent' });
    const { set, getState } = await sendAndCommit();

    expect(everShownSent(set)).toBe(true);
    expect(getState().threadEmails).toHaveLength(1);
    expect(alert).not.toHaveBeenCalled();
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
    expect(alert).toHaveBeenCalledWith('Failed to send email: 550 mailbox unavailable');
    expect(harness.getState().pendingSend).toMatchObject({ sendId: 9 });
    expect(harness.getState().threadEmails.map((e: { subject: string }) => e.subject)).toEqual(['Second']);
    expect(drafts.delete).not.toHaveBeenCalled();
  });

  // Transient bridge failure: the send is persisted and drains later — not a
  // loss, and treated as before.
  it('treats a commit call that throws as persisted, as before', async () => {
    smtp.commitSend.mockRejectedValueOnce(new Error('bridge gone'));
    const { set } = await sendAndCommit();

    expect(everShownSent(set)).toBe(true);
    expect(drafts.delete).toHaveBeenCalledWith(OPTIONS.draftCleanup);
  });
});

// Breaks: THE regression. The send's row id (8) is a number in ONE account's
// outbox. The composer sent from the active account with no account named,
// and commit/Undo named none either, so main resolved row 8 in whichever
// account was active WHEN THE WINDOW RAN OUT — after a switch, another
// account's send 8 (a mail scheduled for tomorrow) was released today. The
// composer now keeps the account main said holds the row and names it.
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
