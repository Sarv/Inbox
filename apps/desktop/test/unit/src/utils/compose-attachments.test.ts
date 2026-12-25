// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { attachmentsKey, freeName, loadEmailAttachments, loadForwardAttachments, pictureAttachment, toDraftAttachments } from '../../../../src/utils/compose-attachments';

// What breaks if this file fails: attachments fall out of drafts and forwards —
// saved without them, reopened without them, or loaded from the wrong mailbox.

const pdf = { filename: 'invoice.pdf', content: 'JVBERg==', contentType: 'application/pdf', size: 4, type: 'attachment' };

afterEach(() => {
  vi.restoreAllMocks();
  delete (window as any).electronAPI;
});

describe('toDraftAttachments', () => {
  // Breaks: the save sends the composer's UI fields (size, type, encoding)
  // instead of the name + bytes the main process stores.
  it('keeps the name, bytes and type', () => {
    expect(toDraftAttachments([pdf])).toEqual([{ filename: 'invoice.pdf', content: 'JVBERg==', contentType: 'application/pdf' }]);
  });

  // Breaks: a file known only by `name` (the picker's older shape) is saved nameless.
  it('falls back to `name`, then to "attachment"', () => {
    const named = toDraftAttachments([{ name: 'a.txt', content: 'YQ==', size: 1, type: '' }, { content: 'Yg==', size: 1, type: '' }]);
    expect(named.map((file) => file.filename)).toEqual(['a.txt', 'attachment']);
  });

  // Breaks: a file whose bytes never loaded is saved as an empty attachment.
  it('leaves out files with no content', () => {
    expect(toDraftAttachments([{ filename: 'x.bin', size: 0, type: '' }])).toEqual([]);
    expect(toDraftAttachments(undefined)).toEqual([]);
  });
});

describe('attachmentsKey', () => {
  // Breaks: adding or removing a file is not seen as a change, so it is never saved.
  it('changes when a file is added or removed', () => {
    expect(attachmentsKey([pdf])).not.toBe(attachmentsKey([]));
    expect(attachmentsKey([pdf, { ...pdf, filename: 'b.pdf' }])).not.toBe(attachmentsKey([pdf]));
  });

  // Breaks: an unchanged list reads as changed, re-saving an untouched draft.
  it('is stable for the same files', () => {
    expect(attachmentsKey([{ ...pdf }])).toBe(attachmentsKey([pdf]));
  });
});

describe('loadEmailAttachments', () => {
  const stubFetch = (impl: (id: string, name: string, accountId?: string) => unknown) => {
    const getAttachmentBase64 = vi.fn(async (id: string, name: string, accountId?: string) => impl(id, name, accountId));
    (window as any).electronAPI = { emails: { getAttachmentBase64 } };
    return getAttachmentBase64;
  };

  // Breaks: a reopened draft (or a forward) comes back without its files.
  it('loads every declared file as a composer attachment', async () => {
    stubFetch(() => ({ success: true, base64: 'JVBERg==' }));
    const files = await loadEmailAttachments({ id: 'e1', attachmentNames: '["invoice.pdf","b.txt"]' });
    expect(files.map((file) => file.filename)).toEqual(['invoice.pdf', 'b.txt']);
    expect(files[0]).toMatchObject({ content: 'JVBERg==', encoding: 'base64', size: 4 });
  });

  // Breaks (W25): every forwarded or reopened PDF arrives as unknown data, so the
  // reader's mail app offers no preview of it. The mail takes the type from the name.
  it('gives no type for one it does not know', async () => {
    stubFetch(() => ({ success: true, base64: 'JVBERg==' }));
    const [file] = await loadEmailAttachments({ id: 'e1', attachmentNames: '["invoice.pdf"]' });
    expect(file.contentType).toBeUndefined();
    expect(toDraftAttachments([file])).toEqual([{ filename: 'invoice.pdf', content: 'JVBERg==' }]);
  });

  // MULTI-ACCOUNT. Breaks: from All Inboxes the files are looked up in the
  // ACTIVE account's mailbox, find nothing, and the forward goes out without them.
  it('asks the owning account for the files', async () => {
    const fetch = stubFetch(() => ({ success: true, base64: 'YQ==' }));
    await loadEmailAttachments({ id: 'e1', attachmentNames: '["a.txt"]', accountId: 'acct-2' });
    expect(fetch).toHaveBeenCalledWith('e1', 'a.txt', 'acct-2');
  });

  // Breaks: one file that fails (offline, evicted) drops every other file too.
  it('skips a file that fails and keeps the rest', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    stubFetch((_id, name) => {
      if (name === 'gone.pdf') throw new Error('Not connected to IMAP');
      if (name === 'empty.pdf') return { success: false, error: 'not found' };
      return { success: true, base64: 'YQ==' };
    });
    const files = await loadEmailAttachments({ id: 'e1', attachmentNames: '["gone.pdf","empty.pdf","ok.txt"]' });
    expect(files.map((file) => file.filename)).toEqual(['ok.txt']);
  });

  // Breaks: a file that fails to load writes its NAME (the sender's or the
  // user's words) and the error's message to app.log; the line keeps the email
  // id and what the failure was.
  it('logs a failed file by email id and error class, never its name', async () => {
    const SENTINEL = 'SENTINEL-FILE-91c2';
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    stubFetch(() => { throw new Error(`ENOENT: ${SENTINEL}.pdf`); });
    expect(await loadEmailAttachments({ id: 'e7', attachmentNames: `["${SENTINEL}.pdf"]` })).toEqual([]);
    const lines = error.mock.calls.map((args) => args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(SENTINEL);
    expect(lines[0]).toContain('failed to load an attachment of email e7 {"name":"Error"}');
  });

  // Breaks: a forward (requireAll) swallows a failed file instead of failing,
  // and goes out without it.
  it('throws instead of logging when every file is required', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    stubFetch(() => { throw new Error('Not connected to IMAP'); });
    await expect(loadEmailAttachments({ id: 'e1', attachmentNames: '["a.txt"]' }, { requireAll: true })).rejects.toThrow('Not connected');
    expect(error).not.toHaveBeenCalled();
  });

  // Breaks: a mail without attachments makes a pointless round-trip per open.
  it('fetches nothing when the mail declares no files', async () => {
    const fetch = stubFetch(() => ({ success: true, base64: '' }));
    expect(await loadEmailAttachments({ id: 'e1', attachmentNames: null })).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('a pasted picture', () => {
  // Breaks: the picture arrives empty, or without a name to open it by.
  it('becomes a file with its bytes', async () => {
    expect(await pictureAttachment(new File(['abc'], 'image.png', { type: 'image/png' }))).toEqual({
      filename: 'image.png', content: btoa('abc'), contentType: 'image/png', encoding: 'base64', size: 3, type: 'attachment',
    });
    expect((await pictureAttachment(new File(['abc'], '', { type: 'image/png' }))).filename).toBe('picture.png');
  });

  // Breaks: the second screenshot replaces the first, or both have one name.
  it('gets a name of its own', () => {
    const files = ['image.png', 'image-2.png', 'LICENSE', '.env'].map((filename) => ({ filename, size: 1, type: 'attachment' as const }));
    expect(['image.png', 'other.png', 'LICENSE', '.env'].map((name) => freeName(name, files))).toEqual(['image-3.png', 'other.png', 'LICENSE-2', '.env-2']);
  });
});

describe('the files of a forward', () => {
  // Breaks (EXT-P2): the sealed part is passed on, which nobody else can open, or
  // the forward goes without its files when the message does not open.
  it('come out of an encrypted original, or the forward has to wait', async () => {
    const openDraft = vi.fn().mockResolvedValue({ ok: true, body: 'x', attachments: [{ filename: 'plan.pdf', content: 'JVBERg==', size: 4 }] });
    const getAttachmentBase64 = vi.fn();
    (window as any).electronAPI = { emails: { getAttachmentBase64 }, pgp: { openDraft } };
    const sealed = { id: 'e1', accountId: 'acct-2', pgpStatus: 'encrypted', attachmentNames: '["encrypted.asc"]' };
    expect(await loadForwardAttachments(sealed)).toEqual([expect.objectContaining({ filename: 'plan.pdf', content: 'JVBERg==' })]);
    expect(getAttachmentBase64).not.toHaveBeenCalled();
    openDraft.mockResolvedValue({ ok: false, code: 'locked' });
    await expect(loadForwardAttachments(sealed)).rejects.toThrow('could not be opened');
  });
});
