// @vitest-environment happy-dom
// First: makes happy-dom faithful enough for the real DOMPurify (see the helper).
import '../../../helpers/dompurify-dom';

import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core/logger';
import { PGP_FAILURE_MESSAGE } from '@sarvinbox/core/pgp-failure';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import type { LocalCalendarAvailability } from '../../../../src/types/local-calendar';
import { savedDraftContent, savedDraftRecipients, textToParagraphsHtml } from '../../../../src/utils/saved-draft-content';
import { toldInNotices } from '../../../helpers/action-notices';

// What breaks if this file fails: a draft reopened from Drafts comes back
// wrong — an encrypted one as its "Encrypted message" placeholder (which the
// next autosave then saves over the real draft), without its files, or no
// longer encrypted, so the next save stores it in the clear.


afterEach(() => {
  vi.restoreAllMocks();
  delete (window as any).electronAPI;
});

const bridge = (over: { openDraft?: unknown; getAttachmentBase64?: unknown; getCalendarAvailability?: (messageId: string, accountId?: string) => Promise<unknown> } = {}) => {
  const api = {
    pgp: { openDraft: vi.fn(async () => over.openDraft) },
    emails: { getAttachmentBase64: vi.fn(async () => over.getAttachmentBase64 ?? { success: true, base64: 'QUJD' }) },
    ...(over.getCalendarAvailability ? { drafts: { getCalendarAvailability: over.getCalendarAvailability } } : {}),
  };
  (window as any).electronAPI = api;
  return api;
};

describe('savedDraftRecipients', () => {
  // Breaks (W27): a reopened draft has lost the names of the people it goes to,
  // or a draft to nobody yet is not even offered the person it answers.
  it('gives back the people with their names', () => {
    expect(savedDraftRecipients({ toAddress: 'jane@example.org', toNames: 'Jane Doe', ccAddress: 'Lee <lee@example.org>', ccNames: '', bccAddress: 'al@example.org', bccNames: 'Al' }, 'x@example.org'))
      .toEqual({ to: 'Jane Doe <jane@example.org>', cc: 'Lee <lee@example.org>', bcc: 'Al <al@example.org>' });
    expect(savedDraftRecipients({ toAddress: '' }, 'x@example.org')).toEqual({ to: 'x@example.org', cc: '', bcc: '' });
    expect(savedDraftRecipients({})).toEqual({ to: '', cc: '', bcc: '' });
  });
});

describe('textToParagraphsHtml', () => {
  // Breaks: a plain-text draft reopens as one run-on line, or loses its blank lines.
  it('makes one paragraph per line, keeping empty lines', () => {
    expect(textToParagraphsHtml('one\n\ntwo')).toBe('<p>one</p><p>&nbsp;</p><p>two</p>');
    expect(textToParagraphsHtml('one\r\ntwo')).toBe('<p>one</p><p>two</p>');
  });

  // Breaks (compose-4): `Write to <bob@x.com>` reopens without the address, or
  // typed text runs as markup.
  it('keeps angle brackets as text', () => {
    expect(textToParagraphsHtml('Ask <bob@x.com> & co')).toBe('<p>Ask &lt;bob@x.com&gt; &amp; co</p>');
  });
});

describe('savedDraftContent, app-local calendar availability', () => {
  const startMs = Date.parse('2026-10-21T10:00:00Z');
  const availability: LocalCalendarAvailability = {
    status: 'ready', startMs, endMs: startMs + 86_400_000, checkedAt: startMs - 60_000,
    timeZone: 'UTC', durationMinutes: 30, calendarIds: ['local-work'], calendarNames: ['Work'],
    scope: 'local-only', slots: [{ startMs, endMs: startMs + 1_800_000, label: 'Wednesday at 10:00' }],
  };

  // Regression: closing a proposed meeting draft must not discard its send-time calendar recheck.
  it('loads metadata by canonical Message-ID in the owning account and preserves the unchanged body', async () => {
    const lookup = vi.fn(async () => ({ success: true, data: availability }));
    const api = bridge({ getCalendarAvailability: lookup });
    const content = await savedDraftContent({ id: 'internal-row-id', messageId: '<draft@example.test>', message_id: '<older@example.test>', accountId: 'account-b', cleanBody: 'How about Wednesday?', attachmentNames: '[]' });
    expect(lookup).toHaveBeenCalledExactlyOnceWith('<draft@example.test>', 'account-b');
    expect(content).toEqual({ htmlContent: '<p>How about Wednesday?</p>', attachments: [], pgpEncrypted: false, calendarAvailability: availability });
    expect(content?.htmlContent).not.toContain('local-work');
    expect(api.pgp.openDraft).not.toHaveBeenCalled();
  });

  it('supports snake_case Message-ID rows without substituting their local row id', async () => {
    const lookup = vi.fn(async () => ({ success: true, data: availability }));
    bridge({ getCalendarAvailability: lookup });
    expect((await savedDraftContent({ id: 'different-local-row', message_id: '<snake@example.test>', accountId: 'account-a', rawBody: '<p>Saved body</p>' }))?.calendarAvailability).toEqual(availability);
    expect(lookup).toHaveBeenCalledExactlyOnceWith('<snake@example.test>', 'account-a');
  });

  it('keeps legacy rows with no canonical Message-ID readable without looking up an unrelated row id', async () => {
    const lookup = vi.fn(); const told = await toldInNotices();
    bridge({ getCalendarAvailability: lookup });
    expect(await savedDraftContent({ id: 'legacy-local-row', cleanBody: 'Legacy draft' })).toEqual({ htmlContent: '<p>Legacy draft</p>', attachments: [], pgpEncrypted: false });
    expect(lookup).not.toHaveBeenCalled(); expect(told).not.toHaveBeenCalled();
  });

  it('opens ordinary drafts when a successful metadata read confirms no saved calendar check', async () => {
    const lookup = vi.fn(async () => ({ success: true }));
    bridge({ getCalendarAvailability: lookup });
    expect(await savedDraftContent({ id: 'row', messageId: '<ordinary@example.test>', cleanBody: 'Ordinary draft' })).toEqual({ htmlContent: '<p>Ordinary draft</p>', attachments: [], pgpEncrypted: false });
    expect(lookup).toHaveBeenCalledExactlyOnceWith('<ordinary@example.test>', undefined);
  });

  // Regression: metadata failure must never silently reopen a claimed meeting time without its recheck proof.
  it.each(['reported', 'rejected', 'missing-result'] as const)('blocks reopening and notifies the user when metadata reading is %s', async failure => {
    const lookup = vi.fn(async (): Promise<unknown> => {
      if (failure === 'rejected') throw new Error('Synthetic private storage failure');
      return failure === 'reported' ? { success: false, error: 'Synthetic private storage failure' } : undefined;
    });
    const told = await toldInNotices();
    const api = bridge({ getCalendarAvailability: lookup });
    expect(await savedDraftContent({ id: 'row', messageId: '<meeting@example.test>', accountId: 'account-b', cleanBody: 'A proposed time', attachmentNames: '["plan.pdf"]' })).toBeNull();
    expect(told).toHaveBeenCalledExactlyOnceWith('Could not load this draft’s saved calendar check. The draft was not opened. Please try again.');
    expect(api.emails.getAttachmentBase64).not.toHaveBeenCalled(); expect(api.pgp.openDraft).not.toHaveBeenCalled();
  });

  // Regression: metadata restoration must not bypass OpenPGP or reopen encrypted placeholders as mail content.
  it('preserves app-local availability alongside content decrypted only by main', async () => {
    const lookup = vi.fn(async () => ({ success: true, data: availability }));
    const api = bridge({ getCalendarAvailability: lookup, openDraft: { ok: true, contentType: 'html', body: '<p>Decrypted proposal</p>', attachments: [] } });
    expect(await savedDraftContent({ id: 'encrypted-row', messageId: '<encrypted@example.test>', accountId: 'account-b', pgpStatus: 'encrypted', cleanBody: 'Encrypted message' })).toEqual({
      htmlContent: '<p>Decrypted proposal</p>', attachments: [], pgpEncrypted: true, calendarAvailability: availability,
    });
    expect(api.pgp.openDraft).toHaveBeenCalledExactlyOnceWith('encrypted-row', 'account-b');
    expect(api.emails.getAttachmentBase64).not.toHaveBeenCalled();
  });

  it('still refuses encrypted placeholder content when metadata exists but the key is locked', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const lookup = vi.fn(async () => ({ success: true, data: availability }));
    const api = bridge({ getCalendarAvailability: lookup, openDraft: { ok: false, code: 'locked', error: PGP_FAILURE_MESSAGE } });
    expect(await savedDraftContent({ id: 'encrypted-row', messageId: '<locked@example.test>', pgpStatus: 'encrypted', cleanBody: 'Encrypted message' })).toBeNull();
    expect(api.emails.getAttachmentBase64).not.toHaveBeenCalled();
  });
});

describe('savedDraftContent, plain drafts', () => {
  // Breaks: the ordinary reopen path changed while adding the encrypted one.
  it('reopens from the stored body and loads the files by name', async () => {
    const api = bridge();
    const content = await savedDraftContent({ id: 'd1', accountId: 'acct', cleanBody: 'hi\nthere', attachmentNames: '["a.pdf"]', attachmentSizes: '[3]' });
    expect(content).toMatchObject({ htmlContent: '<p>hi</p><p>there</p>', pgpEncrypted: false });
    expect(content?.attachments.map((file) => file.filename)).toEqual(['a.pdf']);
    expect(api.emails.getAttachmentBase64).toHaveBeenCalledWith('d1', 'a.pdf', 'acct');
    expect(api.pgp.openDraft).not.toHaveBeenCalled();
  });

  // Breaks: a draft with no text part reopens blank.
  it('falls back to the raw body, then the HTML body, then nothing', async () => {
    bridge();
    expect((await savedDraftContent({ id: 'd', rawBody: '<b>raw</b>' }))?.htmlContent).toBe('<b>raw</b>');
    expect((await savedDraftContent({ id: 'd', htmlBody: '<i>html</i>' }))?.htmlContent).toBe('<i>html</i>');
    expect((await savedDraftContent({ id: 'd' }))?.htmlContent).toBe('');
  });
});

describe('savedDraftContent, formatted drafts', () => {
  const WRITTEN = '<h2>Plan</h2><p>Hi <strong>all</strong>, see <a target="_blank" rel="noopener noreferrer nofollow" href="https://example.test/x">this</a></p><ol><li><p>one</p></li></ol><p style="text-align: center;">end</p>';
  const html = async (draft: Record<string, unknown>) => {
    bridge();
    return (await savedDraftContent({ id: 'd', cleanBody: 'Plan\n\nHi all', ...draft }))?.htmlContent;
  };
  // Breaks (compose-4): a reopened draft has lost its headings, bold text, links
  // and lists, and the next save writes that over the good copy.
  it.each(['html', 'multipart'])('reopens an %s draft exactly as it was written', async (contentType) => {
    expect(await html({ contentType, rawBody: WRITTEN })).toBe(WRITTEN);
  });

  // Breaks: a text draft reopens as the source of the message, headers and all.
  it('never shows the message source of a text draft', async () => {
    const source = 'From: me@work.test\r\nSubject: Plan\r\n\r\nHi all';
    expect(await html({ contentType: 'text', rawBody: source })).toBe('<p>Plan</p><p>&nbsp;</p><p>Hi all</p>');
    expect(await html({ contentType: 'text', rawBody: source, cleanBody: '' })).toBe('');
  });

  // Breaks: an HTML draft whose HTML was not kept reopens blank.
  it('falls back to the text of an HTML draft', async () => {
    expect(await html({ contentType: 'html', rawBody: '' })).toBe('<p>Plan</p><p>&nbsp;</p><p>Hi all</p>');
  });

  // Breaks: a draft another client left on the server runs its script, or its
  // event handler, in the app window. Plain and decrypted alike.
  it('cleans the HTML before the editor sees it', async () => {
    const hostile = '<p>Hi</p><script>alert(1)</script><img src="data:image/png;base64,AA==" onerror="alert(1)"><a href="javascript:alert(1)">x</a>';
    bridge({ openDraft: { ok: true, contentType: 'html', body: hostile, attachments: [] } });
    const opened = (await savedDraftContent({ id: 'd', pgpStatus: 'encrypted' }))?.htmlContent;
    for (const shown of [opened, await html({ contentType: 'html', rawBody: hostile })]) {
      expect(shown).toContain('<p>Hi</p>');
      expect(shown).toContain('data:image/png;base64,AA==');
      expect(shown).not.toMatch(/script|onerror|alert/);
    }
  });

  // Breaks: a reopened forward goes out without the pictures it was saved with,
  // and nobody is told. The editor is what keeps from loading them.
  it('keeps every picture of the quoted mail', async () => {
    const forward = '<p>Look</p><blockquote><p>Sale</p><img src="https://shop.test/a.png"></blockquote><img src="http://shop.test/b.png">';
    expect(await html({ contentType: 'html', rawBody: forward })).toBe(forward);
  });
});

describe('savedDraftContent, encrypted drafts', () => {
  const file = { filename: 'plan.pdf', contentType: 'application/pdf', size: 3, content: 'QUJD', encoding: 'base64' };

  // Breaks: an encrypted draft reopens as its placeholder, and without its files.
  it('decrypts through main, never through the row', async () => {
    const api = bridge({ openDraft: { ok: true, contentType: 'html', body: '<p>the plan</p>', attachments: [file] } });
    const content = await savedDraftContent({ id: 'd1', accountId: 'acct', pgpStatus: 'encrypted', cleanBody: 'Encrypted message' });
    expect(api.pgp.openDraft).toHaveBeenCalledWith('d1', 'acct');
    expect(content).toEqual({ htmlContent: '<p>the plan</p>', attachments: [{ ...file, type: 'attachment' }], pgpEncrypted: true });
    // The files come out of the ciphertext — none are fetched by name.
    expect(api.emails.getAttachmentBase64).not.toHaveBeenCalled();
  });

  // Breaks: a text-only encrypted draft reopens as one run-on line.
  it('turns a text body into paragraphs', async () => {
    bridge({ openDraft: { ok: true, contentType: 'text', body: 'a\nb', attachments: [] } });
    expect((await savedDraftContent({ id: 'd1', pgpStatus: 'encrypted' }))?.htmlContent).toBe('<p>a</p><p>b</p>');
  });

  // Changed deliberately: the line used to be a raw console.warn that also carried main's sentence.
  // Breaks: a draft that cannot be decrypted (no key, locked key) opens as its placeholder —
  // and the next autosave replaces the real draft with the word "Encrypted message". The log
  // line names the code only, through the shared logger.
  it('opens nothing when the draft cannot be decrypted', async () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      for (const code of ['locked', 'failed'] as const) {
        bridge({ openDraft: { ok: false, code, error: PGP_FAILURE_MESSAGE } });
        expect(await savedDraftContent({ id: 'd1', pgpStatus: 'encrypted' })).toBeNull();
      }
      expect(logs.lines).toEqual([
        "[WARN] [EncryptedMessage] An encrypted message could not be opened { code: 'locked' }",
        "[WARN] [EncryptedMessage] An encrypted message could not be opened { code: 'failed' }",
      ]);
    } finally {
      logs.stop();
    }
  });

  // Breaks: a signed (not encrypted) draft is sent to the decrypter and fails to open.
  it('reads a signed draft like a plain one', async () => {
    const api = bridge();
    expect(await savedDraftContent({ id: 'd1', pgpStatus: 'signed', cleanBody: 'x' })).toMatchObject({ pgpEncrypted: false });
    expect(api.pgp.openDraft).not.toHaveBeenCalled();
  });
});
