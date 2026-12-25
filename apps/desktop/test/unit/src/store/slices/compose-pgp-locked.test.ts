import { PGP_FAILURE_MESSAGE } from '@sarvinbox/core/pgp-failure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The slice reaches `../helpers`, and through it the category badge cache and
// the IPC bridge. Nothing under test here needs any of it.
vi.mock('../../../../../src/components/email-list/CategoryBadges', () => ({
  clearCategoryBadgeCache: vi.fn(),
  applyEmailCategories: vi.fn(),
  getCachedCategorySlugs: vi.fn(() => []),
  warmCategoryDefs: vi.fn(),
}));

import { createComposeSlice } from '../../../../../src/store/slices/compose-slice';
import { AttachmentNotSentError } from '../../../../../src/utils/send-failure';

import { sliceOver } from './slice-over';

// What breaks if this suite goes red: a send that must be signed with a key
// still locked this session. Main refuses it before queueing it, with the
// `locked` code; the composer — which closed when Send was pressed — must come
// back with everything it held and the unlock prompt, so that after unlocking
// the user can send again. Any other refusal must stay an ordinary failure:
// the one OpenPGP sentence, and no prompt (CASA 4.1.4).

const SEND_AT = 1_800_000_000;
const PGP = { encrypt: true, sign: true };

type SendOptions = Parameters<ReturnType<typeof createComposeSlice>['sendEmail']>[0];
interface SliceState {
  [key: string]: unknown;
  pendingSend: { timeoutId: number; sendId: number } | null;
}

const makeSlice = () => {
  let state: SliceState = {
    imapConfig: { username: 'me@example.com' },
    smtpConnected: true,
    threadEmails: [],
    emails: [],
    accounts: [],
    activeAccountId: 'acct-1',
    pendingSend: null,
    sendingStatus: 'idle',
    restoreDraft: null,
    compose: { isOpen: false, mode: 'new' },
  };
  const set = vi.fn((patch: Partial<SliceState>) => {
    state = { ...state, ...patch };
  });
  const get = vi.fn(() => ({ ...state, connectSmtp: vi.fn(async () => {}), syncEmails: vi.fn(async () => {}) }));
  return { slice: sliceOver(createComposeSlice, set, get), getState: () => state };
};

const LOCKED = { success: false, error: PGP_FAILURE_MESSAGE, code: 'locked' as const };
const smtp = {
  scheduleSend: vi.fn(async (_options: Record<string, unknown>, _sendAt: number): Promise<Record<string, unknown>> => ({ success: true, id: 7 })),
  sendWithUndo: vi.fn(async (_options: Record<string, unknown>, _undoDelayMs: number): Promise<Record<string, unknown>> => ({ success: true, id: 8 })),
  commitSend: vi.fn(async () => ({ success: true })),
  cancelSend: vi.fn(async () => ({ success: true, cancelled: true })),
  connectFor: vi.fn(async () => ({ success: true })),
};
const drafts = { delete: vi.fn(async () => ({ success: true })) };

// `from`: the alias the composer sent as — the reopened composer must send as it again (A1).
const popupDraft = { to: 'friend@example.com', cc: '', subject: 'Plan', htmlContent: '<p>plan</p>', attachments: [], replyToEmail: null, mode: 'new' as const, isInline: false, draftMessageId: '<d1@x>', from: 'alias@example.com' };
const inlineDraft = { ...popupDraft, mode: 'reply' as const, isInline: true, replyToEmail: { id: 'parent' } };
const OPTIONS = {
  to: ['friend@example.com'],
  subject: 'Plan',
  body: 'plan',
  htmlBody: '<p>plan</p>',
  pgp: PGP,
  draftCleanup: { messageId: '<d1@x>' },
  draft: popupDraft,
} satisfies SendOptions;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('window', {
    electronAPI: { smtp, drafts, emails: { get: vi.fn() } },
    setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
    clearTimeout: (id: unknown) => clearTimeout(id as never),
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a send refused for a locked signing key', () => {
  // Breaks: the composer stays closed (the user's message is gone from view),
  // the optimistic Sent row claims a send that never happened, or the draft —
  // the only copy — is deleted.
  it('reopens the popup composer with its content, the toggles it sent with, and the unlock prompt', async () => {
    smtp.sendWithUndo.mockResolvedValueOnce(LOCKED);
    const { slice, getState } = makeSlice();
    await expect(slice.sendEmail(OPTIONS)).resolves.toBeUndefined();

    expect(getState().restoreDraft).toEqual({ ...popupDraft, pgpUnlock: PGP });
    expect(getState().compose).toMatchObject({ isOpen: true, mode: 'new' });
    expect(getState().threadEmails).toEqual([]);
    expect(getState().pendingSend).toBeNull();
    expect(getState().sendingStatus).toBe('idle');
    expect(smtp.commitSend).not.toHaveBeenCalled();
    expect(drafts.delete).not.toHaveBeenCalled();
  });

  // Breaks: an inline reply refused for a locked key is not restored in the thread, or the popup opens instead.
  it('restores an inline reply through the thread view, without opening the popup', async () => {
    smtp.sendWithUndo.mockResolvedValueOnce(LOCKED);
    const { slice, getState } = makeSlice();
    await slice.sendEmail({ ...OPTIONS, draft: inlineDraft, pgp: { encrypt: false, sign: true } });

    expect(getState().restoreDraft).toEqual({ ...inlineDraft, pgpUnlock: { encrypt: false, sign: true } });
    expect(getState().compose).toMatchObject({ isOpen: false });
  });

  // Breaks: "send later" with a locked key closes the composer on a schedule that does not exist.
  it('does the same for a scheduled send', async () => {
    smtp.scheduleSend.mockResolvedValueOnce(LOCKED);
    const { slice, getState } = makeSlice();
    await slice.sendEmail({ ...OPTIONS, sendAt: SEND_AT });

    expect(getState().restoreDraft).toEqual({ ...popupDraft, pgpUnlock: PGP });
    expect(drafts.delete).not.toHaveBeenCalled();
  });

  // Breaks: after unlocking, sending again is refused or goes nowhere.
  it('sends normally once the key is unlocked and Send is pressed again', async () => {
    smtp.sendWithUndo.mockResolvedValueOnce(LOCKED).mockResolvedValueOnce({ success: true, id: 9 });
    const { slice, getState } = makeSlice();
    await slice.sendEmail(OPTIONS);
    await slice.sendEmail(OPTIONS);

    expect(smtp.sendWithUndo).toHaveBeenCalledTimes(2);
    expect(smtp.sendWithUndo.mock.calls[1][0]).toMatchObject({ pgp: PGP });
    expect(getState().pendingSend).toMatchObject({ sendId: 9 });
    clearTimeout(getState().pendingSend?.timeoutId);
  });

  // Breaks: a send with no composer to reopen (no draft) vanishes silently.
  it('is an ordinary failure when there is no composer to reopen', async () => {
    smtp.sendWithUndo.mockResolvedValueOnce(LOCKED);
    const { slice, getState } = makeSlice();
    await expect(slice.sendEmail({ ...OPTIONS, draft: undefined })).rejects.toThrow(PGP_FAILURE_MESSAGE);
    expect(getState().restoreDraft).toBeNull();
  });
});

describe('any other refusal', () => {
  // Breaks (CASA 4.1.4): a refusal without the locked code opens the unlock
  // prompt, or reaches the composer as anything but the one sentence.
  it('throws the one sentence for the composer to report, and opens no prompt', async () => {
    smtp.sendWithUndo.mockResolvedValueOnce({ success: false, error: PGP_FAILURE_MESSAGE });
    smtp.scheduleSend.mockResolvedValueOnce({ success: false, error: PGP_FAILURE_MESSAGE, code: 'bad-key' });
    const { slice, getState } = makeSlice();

    await expect(slice.sendEmail(OPTIONS)).rejects.toThrow(PGP_FAILURE_MESSAGE);
    await expect(slice.sendEmail({ ...OPTIONS, sendAt: SEND_AT })).rejects.toThrow(PGP_FAILURE_MESSAGE);
    // Changed (compose-10): nothing was stored, so the message itself comes back; only the prompt must not.
    expect(getState().restoreDraft).toEqual(OPTIONS.draft);
    expect(getState().restoreDraft).not.toHaveProperty('pgpUnlock');
  });
});

// CASA 5.2.1, outgoing. Breaks: the user said Cancel to main's question about
// an attachment (a program, or a file whose contents don't match its type) and
// nothing was queued, but the composer stays closed (the message gone from
// view), main's note never reaches the user or reaches them as a failure, or
// something claims a send happened.
// Changed (2026-12): main no longer refuses a mismatch without asking, so the
// note here is the declined question's, not the old refusal.
const ATTACHMENT_REFUSED = { success: false, error: 'Not sent: you chose not to send "report.xls", whose contents don\'t match its file type.', code: 'attachment' as const };

describe('a send main refused over an attachment', () => {
  it('reopens the composer with its content and reports why', async () => {
    smtp.sendWithUndo.mockResolvedValueOnce(ATTACHMENT_REFUSED);
    const { slice, getState } = makeSlice();
    await expect(slice.sendEmail(OPTIONS)).rejects.toThrow(ATTACHMENT_REFUSED.error);
    // Main's note, as a note: the caller shows it as written, not as "Failed to send email".
    smtp.sendWithUndo.mockResolvedValueOnce(ATTACHMENT_REFUSED);
    await expect(slice.sendEmail(OPTIONS)).rejects.toBeInstanceOf(AttachmentNotSentError);

    expect(getState().restoreDraft).toEqual(popupDraft);
    expect(getState().compose).toMatchObject({ isOpen: true, mode: 'new' });
    expect(getState().threadEmails).toEqual([]);
    expect(getState().pendingSend).toBeNull();
    expect(getState().sendingStatus).toBe('idle');
    expect(drafts.delete).not.toHaveBeenCalled();
  });

  it('does the same for a scheduled send and an inline reply', async () => {
    smtp.scheduleSend.mockResolvedValueOnce(ATTACHMENT_REFUSED);
    const { slice, getState } = makeSlice();
    await expect(slice.sendEmail({ ...OPTIONS, draft: inlineDraft, sendAt: SEND_AT })).rejects.toThrow(new AttachmentNotSentError(ATTACHMENT_REFUSED.error));
    expect(getState().restoreDraft).toEqual(inlineDraft);
    expect(getState().compose).toMatchObject({ isOpen: false });
    expect(drafts.delete).not.toHaveBeenCalled();
  });

  it('is an ordinary failure when there is no composer to reopen', async () => {
    smtp.sendWithUndo.mockResolvedValueOnce(ATTACHMENT_REFUSED);
    const { slice, getState } = makeSlice();
    await expect(slice.sendEmail({ ...OPTIONS, draft: undefined })).rejects.toThrow(ATTACHMENT_REFUSED.error);
    expect(getState().restoreDraft).toBeNull();
  });
});
