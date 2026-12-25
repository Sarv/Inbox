import type { EmailRecord, SendAttachment, SendEmailOptions } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';

vi.mock('../../../../../src/components/email-list/CategoryBadges', () => ({
  clearCategoryBadgeCache: vi.fn(), applyEmailCategories: vi.fn(),
  getCachedCategorySlugs: vi.fn(() => []), warmCategoryDefs: vi.fn(),
}));

import { attachmentsOf, mailsFromEmails } from '../../../../../src/components/email-detail/chat-message-adapter';
import { parseAttachments } from '../../../../../src/components/email-detail/utils';
import { createComposeSlice } from '../../../../../src/store/slices/compose-slice';
import { needsAttachmentMetadata } from '../../../../../src/utils/attachment-metadata';
import { loadForwardAttachments } from '../../../../../src/utils/compose-attachments';
import { toForwardSource } from '../../../../../src/utils/forward-quote';

const smtp = {
  sendWithUndo: vi.fn(async (_payload: SendEmailOptions, _delay: number) => ({ success: true, id: 42, accountId: 'acct-1' })),
  commitSend: vi.fn(async () => ({ success: true })),
  cancelSend: vi.fn(async () => ({ success: true, cancelled: true })),
};

/** The conversation on screen, which these messages answer: only then is the sent row shown in it. */
const OPEN = { id: 'open-1', messageId: '<open-1@example.test>', threadId: 'thread-1' };

const makeStore = () => createStore<any>((...a) => ({
  ...createComposeSlice(...a),
  imapConfig: { username: 'me@example.test' }, smtpConnected: true,
  emails: [], threadEmails: [OPEN], accounts: [], activeAccountId: 'account-a',
  connectSmtp: vi.fn(async () => {}), syncEmails: vi.fn(async () => {}),
}));

const options = (extra: Partial<SendEmailOptions> = {}): SendEmailOptions => ({
  to: ['recipient@example.test'], subject: 'Forwarded document',
  body: 'Please see the attached document.', htmlBody: '<p>Please see the attached document.</p>',
  inReplyTo: OPEN.messageId,
  ...extra,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ undoSendDelay: 30 }) });
  vi.stubGlobal('window', {
    electronAPI: { smtp },
    setTimeout: (callback: () => void, delay: number) => setTimeout(callback, delay),
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('optimistic Sent attachments during the undo-send window', () => {
  it('restores local calendar evidence on Undo without adding it to the outgoing SMTP request', async () => {
    const store = makeStore();
    const startMs = Date.parse('2026-10-22T09:00:00Z');
    const calendarAvailability = { startMs, endMs: startMs + 3_600_000, checkedAt: startMs - 86_400_000, timeZone: 'UTC', durationMinutes: 30,
      calendarIds: ['local'], calendarNames: ['Private calendar'], scope: 'local-only', status: 'ready',
      slots: [{ startMs, endMs: startMs + 1_800_000, label: 'Thu 09:00–09:30 UTC' }] };
    const draft = { to: 'recipient@example.test', cc: '', subject: 'Meeting', htmlContent: '<p>Thu 09:00–09:30 UTC</p>', attachments: [],
      replyToEmail: null, mode: 'new', isInline: false, accountId: 'account-a', calendarAvailability };
    await store.getState().sendEmail({ ...options(), draft });
    expect(store.getState().pendingSend.draft.calendarAvailability).toEqual(calendarAvailability);
    expect(smtp.sendWithUndo.mock.calls[0][0]).not.toHaveProperty('calendarAvailability');
    expect(smtp.sendWithUndo.mock.calls[0][0]).not.toHaveProperty('draft');
    await store.getState().undoSend();
    expect(store.getState().restoreDraft.calendarAvailability).toEqual(calendarAvailability);
    expect(store.getState().compose.isOpen).toBe(true);
    expect(smtp.commitSend).not.toHaveBeenCalled();
  });

  it('gives both readers filenames and decoded sizes immediately while retaining the held send', async () => {
    const store = makeStore();
    const files: SendAttachment[] = [
      { filename: 'proposal, final.docx', content: 'AQIDBAU=', encoding: 'base64' },
      { filename: 'notes.txt', content: 'café 😀', encoding: 'utf-8' },
      { filename: 'binary.dat', content: new Uint8Array(new ArrayBuffer(10), 2, 3) as unknown as SendAttachment['content'] },
      { filename: 'empty.txt', content: '', encoding: 'base64' },
    ];

    await store.getState().sendEmail(options({ attachments: files }));

    const state = store.getState();
    const sent: EmailRecord = state.threadEmails[1];
    expect(sent.hasAttachments).toBe(true);
    expect(sent.attachmentCount).toBe(4);
    // The classic card and thread accordion use this parser; chat consumes the
    // same row through its adapter rather than waiting for a later Sent sync.
    expect(parseAttachments(sent.attachmentNames, sent.attachmentSizes)).toEqual([
      { name: 'proposal, final.docx', size: 5 },
      { name: 'notes.txt', size: 10 },
      { name: 'binary.dat', size: 3 },
      { name: 'empty.txt', size: null },
    ]);
    expect(attachmentsOf(sent)).toEqual([
      { filename: 'proposal, final.docx', sizeBytes: 5 },
      { filename: 'notes.txt', sizeBytes: 10 },
      { filename: 'binary.dat', sizeBytes: 3 },
      { filename: 'empty.txt' },
    ]);
    expect(mailsFromEmails([sent])[0].attachments).toEqual(attachmentsOf(sent));
    expect(sent.attachmentSizes).toBe('[5,10,3,0]');
    expect(needsAttachmentMetadata(sent)).toBe(false);
    expect(state.pendingSend).toMatchObject({ optimisticEmailId: sent.id, sendId: 42, undoDelayMs: 30_000 });
    expect(state.pendingSend.options.attachments).toBe(files);
    expect(smtp.sendWithUndo).toHaveBeenCalledWith(expect.objectContaining({ attachments: files }), 30_000);
    expect(smtp.commitSend).not.toHaveBeenCalled();
  });

  it.each([
    { content: 'AQ==', bytes: 1 },
    { content: 'AQI=', bytes: 2 },
    { content: 'AQID', bytes: 3 },
    { content: '\nAQIDBA==\r\n', bytes: 4 },
    { content: 'AQIDBA', bytes: 4 },
  ])('counts $bytes decoded bytes for base64 content with padding or whitespace', async ({ content, bytes }) => {
    const store = makeStore();
    await store.getState().sendEmail(options({ attachments: [{ filename: 'file.docx', content, encoding: 'base64' }] }));
    expect(store.getState().threadEmails[1].attachmentSizes).toBe(JSON.stringify([bytes]));
    expect(smtp.commitSend).not.toHaveBeenCalled();
  });

  it('records a known attachment-free row without requesting metadata later', async () => {
    const store = makeStore();
    await store.getState().sendEmail(options());
    const sent = store.getState().threadEmails[1];
    expect(sent).toMatchObject({ hasAttachments: false, attachmentCount: 0, attachmentNames: '', attachmentSizes: '[]' });
    expect(parseAttachments(sent.attachmentNames, sent.attachmentSizes)).toEqual([]);
    expect(attachmentsOf(sent)).toEqual([]);
    expect(needsAttachmentMetadata(sent)).toBe(false);
  });

  it('omits encrypted plaintext file metadata while keeping the encryption payload for main', async () => {
    const store = makeStore();
    const files: SendAttachment[] = [{ filename: 'private.docx', content: 'AQID', encoding: 'base64' }];
    const pgp = { encrypt: true, sign: true };
    await store.getState().sendEmail(options({ attachments: files, pgp }));
    const state = store.getState();
    expect(state.threadEmails[1]).toMatchObject({ hasAttachments: false, attachmentCount: 0, attachmentNames: '', attachmentSizes: '[]' });
    expect(attachmentsOf(state.threadEmails[1])).toEqual([]);
    expect(state.pendingSend.options).toMatchObject({ attachments: files, pgp });
    expect(smtp.sendWithUndo).toHaveBeenCalledWith(expect.objectContaining({ attachments: files, pgp }), 30_000);
  });

  it('keeps attachments visible for a signed plaintext send', async () => {
    const store = makeStore();
    await store.getState().sendEmail(options({
      attachments: [{ filename: 'signed.docx', content: 'AQID', encoding: 'base64' }],
      pgp: { encrypt: false, sign: true },
    }));
    expect(attachmentsOf(store.getState().threadEmails[1])).toEqual([{ filename: 'signed.docx', sizeBytes: 3 }]);
  });

  // Breaks (EXT-P2): a message just sent encrypted is forwarded without its files
  // and without a word, because its row says that it has none; or one whose
  // bytes a composer cannot take is left out in silence.
  it('keeps the files of a message just sent for a forward of it', async () => {
    const files: SendAttachment[] = [
      { filename: 'private.docx', content: 'AQID', encoding: 'base64', contentType: 'application/msword' },
      { filename: 'notes.txt', content: 'café', encoding: 'utf-8' },
    ];
    const store = makeStore();
    const forwardOf = () => loadForwardAttachments(toForwardSource(store.getState().threadEmails.at(-1)));
    for (const encrypt of [true, false]) {
      await store.getState().sendEmail(options({ attachments: files, pgp: { encrypt, sign: false } }));
      expect(await forwardOf()).toEqual([{ ...files[0], size: 3, type: 'attachment' }, { ...files[1], size: 5, type: 'attachment' }]);
    }
    await store.getState().sendEmail(options({ pgp: { encrypt: true, sign: false } }));
    expect(await forwardOf()).toEqual([]);
    const bytes = new Uint8Array([1]) as unknown as SendAttachment['content'];
    await store.getState().sendEmail(options({ attachments: [...files, { filename: 'raw.dat', content: bytes }], pgp: { encrypt: true, sign: false } }));
    await expect(forwardOf()).rejects.toThrow();
  });

  it('removes the optimistic attachment row when the held send is undone', async () => {
    const store = makeStore();
    await store.getState().sendEmail(options({ attachments: [{ filename: 'report.docx', content: 'AQID', encoding: 'base64' }] }));
    expect(attachmentsOf(store.getState().threadEmails[1])).toHaveLength(1);
    await store.getState().undoSend();
    expect(store.getState().threadEmails).toEqual([OPEN]);
    expect(store.getState().pendingSend).toBeNull();
    // Changed deliberately: Undo names the account main said holds row 42,
    // not the send-as option (undefined for the active account).
    expect(smtp.cancelSend).toHaveBeenCalledWith(42, 'acct-1');
    expect(smtp.commitSend).not.toHaveBeenCalled();
  });
});
