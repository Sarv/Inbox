import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { parseMail } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * "Download message" and "Show original". What breaks for the user if this file
 * goes red: the .eml they kept for their records opens empty or without its
 * attachments, or a file the scanner would have stopped reaches their disk
 * inside it.
 */
const h = vi.hoisted(() => ({
  mark: vi.fn(async (_file: string) => {}),
  accounts: new Map<string, { storage: unknown; syncEngine: unknown }>(),
  asked: [] as Array<string | undefined>,
}));
vi.mock('../../../../electron/services/mark-downloaded', () => ({ markDownloadedFromInternet: h.mark }));
vi.mock('../../../../electron/services/account-target', () => ({
  requireTargetAccountId: (id?: string) => id ?? 'active',
  resolveNamedOrActiveAccountTarget: async (id?: string) => {
    h.asked.push(id);
    const target = h.accounts.get(id ?? 'active');
    if (!target) throw new Error('no such account');
    return target;
  },
}));

import {
  AttachmentOperationProtection,
  downloadCancelled,
  writeProtectedAttachment,
  type DownloadScanner,
} from '../../../../electron/services/attachment-download-protection';
import {
  loadMessageSource,
  MAX_FILES_TO_SCAN,
  MESSAGE_ENCRYPTED_NOT_SCANNABLE_MESSAGE,
  MESSAGE_GONE_MESSAGE,
  MESSAGE_NOT_ON_SERVER_MESSAGE,
  MESSAGE_NOT_SCANNABLE_MESSAGE,
  MESSAGE_SOURCE_OFFLINE_MESSAGE,
  messageFileName,
  saveMessageSource,
  type MessageSaveDependencies,
} from '../../../../electron/services/message-source-file';

type ScanFile = MessageSaveDependencies['scanFile'];

const PDF = Buffer.from('%PDF-1.4 the real invoice');
const LOGO = Buffer.from('PNG bytes');
const CSV_1252 = Buffer.from('caf\xe9;1\r\n', 'latin1');

/** Mail as a server holds it: 8-bit text, a named logo in the page, a PDF, a spreadsheet in an old charset. */
function source(over: { extra?: string } = {}): string {
  return [
    'From: Ada <ada@example.org>', 'To: bob@example.org', 'Subject: Invoice', 'Message-ID: <real-id@example.org>',
    'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="m"', '',
    '--m', 'Content-Type: multipart/related; boundary="r"', '',
    '--r', 'Content-Type: text/html; charset=iso-8859-1', 'Content-Transfer-Encoding: 8bit', '',
    '<p>Caf\xe9 bill</p><img src="cid:logo">',
    '--r', 'Content-Type: image/png; name="logo.png"', 'Content-Disposition: inline; filename="logo.png"', 'Content-ID: <logo>',
    'Content-Transfer-Encoding: base64', '', LOGO.toString('base64'), '--r--',
    '--m', 'Content-Type: application/pdf; name="invoice.pdf"', 'Content-Disposition: attachment; filename="invoice.pdf"',
    'Content-Transfer-Encoding: base64', '', PDF.toString('base64'),
    '--m', 'Content-Type: text/csv; charset=windows-1252; name="items.csv"', 'Content-Disposition: attachment; filename="items.csv"',
    'Content-Transfer-Encoding: base64', '', CSV_1252.toString('base64'),
    ...(over.extra ? ['--m', over.extra] : []),
    '--m--', '',
  ].join('\r\n');
}

function account(raw: string, over: { email?: unknown; folder?: unknown; connected?: boolean; pgpStatus?: string } = {}) {
  const getRawSource = vi.fn(async () => raw);
  return {
    getRawSource,
    storage: {
      getEmail: async () => ('email' in over ? over.email : { id: 'm1', uid: 7, folderId: 'f1', subject: 'Invoice', pgpStatus: over.pgpStatus ?? null }),
      getFolder: async () => ('folder' in over ? over.folder : { path: 'INBOX' }),
    },
    syncEngine: { isConnected: () => over.connected ?? true, getRawSource },
  };
}

const SCANNER: DownloadScanner = { id: 'scanner', enabled: true, active: true, scanner: true, granted: true };
let directory: string;
let destination: string;

/** The real gate and the real writer; only the scanner and the dialog are played. */
function harness(options: { scanners?: DownloadScanner[]; scan?: ScanFile; missingSetup?: 'continue' | 'cancel'; path?: string | null } = {}) {
  let scanners = options.scanners ?? [];
  const singleScan = vi.fn(async () => { throw new Error('the message itself is not an attachment'); });
  const scanFile = vi.fn<ScanFile>(options.scan ?? (async (_id, _message, _account, _name, { content }) => cleared(content)));
  const confirmUnscanned = vi.fn(async () => options.missingSetup ?? 'cancel');
  const operations = new AttachmentOperationProtection({
    scanners: () => scanners,
    scan: singleScan,
    checkSetup: async () => (options.missingSetup ? { assertCurrent: async () => {} } : undefined),
    confirmUnscanned,
    openSetup: () => {},
    progress: () => {},
  });
  const chooseSavePath = vi.fn(async (_name: string) => (options.path === undefined ? destination : options.path));
  return {
    operations, scanFile, chooseSavePath, confirmUnscanned, singleScan,
    turnScannerOn: () => { scanners = [SCANNER]; },
    save: (accountId?: string) => saveMessageSource({ operations, scanFile, chooseSavePath, writeContent: writeProtectedAttachment }, 'm1', accountId),
  };
}

const disposed: string[] = [];
const cleared = (content: Buffer, assertCurrent = async () => {}) => ({
  content: Buffer.from(content),
  assertCurrent,
  dispose: () => { disposed.push(content.toString('latin1')); },
});
const exists = (file: string) => access(file).then(() => true, () => false);

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'inbox-eml-'));
  destination = path.join(directory, 'Invoice.eml');
  h.accounts.clear();
  h.asked.length = 0;
  disposed.length = 0;
  h.mark.mockClear();
});
afterEach(() => rm(directory, { recursive: true, force: true }));

describe('the saved .eml is the message', () => {
  // Breaks: the file opens blank elsewhere, loses its attachments or its real Message-ID.
  it('holds every byte the server sent, so it opens with its text and attachments', async () => {
    h.accounts.set('active', account(source()));
    expect(await harness().save()).toEqual({ filePath: destination, notScanned: false });

    const written = await readFile(destination);
    // Written as text, the 8-bit letter would be two bytes and the mail damaged.
    expect(written.equals(Buffer.from(source(), 'latin1'))).toBe(true);
    const opened = await parseMail(written);
    expect(opened.messageId).toBe('<real-id@example.org>');
    expect(opened.html).toContain('Café bill');
    expect(opened.attachments.map((part) => part.filename)).toEqual(['logo.png', 'invoice.pdf', 'items.csv']);
    expect(opened.attachments.find((part) => part.filename === 'invoice.pdf')!.content.equals(PDF)).toBe(true);
  });

  // Breaks: a mail program opens the file with no Gatekeeper / SmartScreen warning.
  it('is marked as downloaded from the internet before it appears', async () => {
    h.accounts.set('active', account(source()));
    h.mark.mockImplementationOnce(async () => { expect(await exists(destination)).toBe(false); });
    await harness().save();
    expect(h.mark).toHaveBeenCalledOnce();
  });

  // Breaks: in All Inboxes, another account's message cannot be saved, or the active account is asked for it.
  it('comes from the account that owns the message', async () => {
    const other = account(source().replace('Invoice', 'Other'));
    const active = account(source());
    h.accounts.set('active', active).set('second', other);
    await harness().save('second');
    expect(h.asked).toEqual(['second']);
    expect(other.getRawSource).toHaveBeenCalledWith('m1', 'INBOX', 7);
    expect(active.getRawSource).not.toHaveBeenCalled();
  });

  // Breaks: dismissing the dialog leaves a file, or overwrites the one that was there.
  it('writes nothing when the save dialog is dismissed', async () => {
    h.accounts.set('active', account(source()));
    expect(await harness({ path: null }).save()).toBeNull();
    expect(await exists(destination)).toBe(false);
  });
});

describe('when the original cannot be had', () => {
  // Breaks: offline, the user gets a made-up message or silence instead of the reason.
  it.each([
    ['offline', { connected: false }, MESSAGE_SOURCE_OFFLINE_MESSAGE],
    ['removed meanwhile', { email: null }, MESSAGE_GONE_MESSAGE],
    ['just moved, no server number yet', { email: { id: 'm1', uid: null, folderId: 'f1' } }, MESSAGE_NOT_ON_SERVER_MESSAGE],
    ['in a folder no longer listed', { folder: null }, MESSAGE_NOT_ON_SERVER_MESSAGE],
  ])('says so and asks for no place to save: %s', async (_case, over, sentence) => {
    const target = account(source(), over);
    h.accounts.set('active', target);
    const run = harness();
    await expect(run.save()).rejects.toThrow(sentence);
    await expect(loadMessageSource('m1')).rejects.toThrow(sentence);
    expect(target.getRawSource).not.toHaveBeenCalled();
    expect(run.chooseSavePath).not.toHaveBeenCalled();
  });

  // Breaks: a dropped connection mid-fetch overwrites the older copy at that place.
  it('leaves an existing file alone when the fetch fails', async () => {
    await writeFile(destination, 'older copy');
    const target = account('');
    target.getRawSource.mockRejectedValue(new Error('socket hang up'));
    h.accounts.set('active', target);
    await expect(harness().save()).rejects.toThrow('socket hang up');
    expect(await readFile(destination, 'utf8')).toBe('older copy');
  });
});

describe('an .eml is no way around the attachment scanner (CASA 5.2.1)', () => {
  // Breaks: a threat blocked as an attachment is saved to disk inside the message.
  it('writes nothing when a file inside is a threat', async () => {
    h.accounts.set('active', account(source()));
    const run = harness({ scanners: [SCANNER], scan: async (_id, _message, _account, name, { content }) => {
      if (name === 'items.csv') throw new Error('threat');
      return cleared(content);
    } });
    await expect(run.save()).rejects.toThrow('threat');
    expect(run.chooseSavePath).not.toHaveBeenCalled();
    expect(await exists(destination)).toBe(false);
    // The bytes of the files that had passed are not left in memory.
    expect(disposed).toEqual([LOGO.toString('latin1'), PDF.toString('latin1')]);
  });

  // Breaks: once a scanner is set up, a message with a logo in its signature
  // cannot be saved at all, or the logo in the saved file was never scanned.
  it('scans the very bytes of every file, for the owning account, then saves', async () => {
    h.accounts.set('second', account(source()));
    const run = harness({ scanners: [SCANNER] });
    expect(await run.save('second')).toEqual({ filePath: destination, notScanned: false });
    expect(run.scanFile.mock.calls.map(([scanner, message, owner, name, options]) => [scanner, message, owner, name, options.content.toString('latin1')])).toEqual([
      ['scanner', 'm1', 'second', 'logo.png', LOGO.toString('latin1')],
      ['scanner', 'm1', 'second', 'invoice.pdf', PDF.toString('latin1')],
      ['scanner', 'm1', 'second', 'items.csv', CSV_1252.toString('latin1')],
    ]);
    expect(run.scanFile.mock.calls[0]![4].signal).toBeInstanceOf(AbortSignal);
    expect(run.singleScan).not.toHaveBeenCalled();
    expect(disposed).toHaveLength(3);
    expect((await readFile(destination)).equals(Buffer.from(source(), 'latin1'))).toBe(true);
  });

  // Breaks: a script the reader shows as text, a program without a name or the
  // second of two files with one name is saved without having been scanned.
  it.each([
    ['a named text part that is not marked as a file', 'Content-Type: text/plain; name="update.vbs"\r\n\r\nMsgBox 1', ['update.vbs', 'MsgBox 1']],
    ['a page inside the text', 'Content-Type: text/html\r\nContent-Disposition: inline; filename="login.html"\r\n\r\n<form>', ['login.html', '<form>']],
    ['a nameless program', 'Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\n\r\nTVqQAAMAAAA=', ['Attachment 4', 'MZ\x90\0\x03\0\0\0']],
    ['a second file of the same name', 'Content-Type: application/pdf; name="invoice.pdf"\r\n\r\nother', ['invoice.pdf', 'other']],
  ])('scans %s', async (_case, extra, expected) => {
    h.accounts.set('active', account(source({ extra })));
    const run = harness({ scanners: [SCANNER] });
    await run.save();
    expect(run.scanFile).toHaveBeenCalledTimes(4);
    const [, , , name, options] = run.scanFile.mock.calls[3]!;
    expect([name, options.content.toString('latin1')]).toEqual(expected);
  });

  // Breaks: what was scanned is not what another mail program takes out of the
  // file, ciphertext passes as clean, or a flood of files jams the scanner.
  it.each([
    ['a file in an encoding nobody knows', source({ extra: 'Content-Type: application/pdf; name="a.pdf"\r\nContent-Transfer-Encoding: x-odd\r\n\r\nx' }), {}, MESSAGE_NOT_SCANNABLE_MESSAGE],
    ['too many parts to read', source({ extra: Array.from({ length: 1_100 }, () => 'Content-Type: text/plain\r\n\r\nx').join('\r\n--m\r\n') }), {}, MESSAGE_NOT_SCANNABLE_MESSAGE],
    ['more files than one download may scan', source({ extra: Array.from({ length: MAX_FILES_TO_SCAN }, (_, i) => `Content-Type: image/png\r\n\r\n${i}`).join('\r\n--m\r\n') }), {}, MESSAGE_NOT_SCANNABLE_MESSAGE],
    ['an encrypted part', source({ extra: 'Content-Type: application/pgp-encrypted\r\n\r\nVersion: 1' }), {}, MESSAGE_ENCRYPTED_NOT_SCANNABLE_MESSAGE],
    ['files in a message known to be encrypted', source(), { pgpStatus: 'encrypted' }, MESSAGE_ENCRYPTED_NOT_SCANNABLE_MESSAGE],
  ])('refuses %s, and scans nothing of it', async (_case, raw, over, sentence) => {
    h.accounts.set('active', account(raw, over));
    const run = harness({ scanners: [SCANNER] });
    await expect(run.save()).rejects.toThrow(sentence);
    expect(run.scanFile).not.toHaveBeenCalled();
    expect(await exists(destination)).toBe(false);
  });

  // Breaks: a message whose signature repeats one logo is scanned ten times over.
  it('scans the same bytes once', async () => {
    const again = `Content-Type: image/png; name="logo2.png"\r\nContent-Transfer-Encoding: base64\r\n\r\n${LOGO.toString('base64')}`;
    h.accounts.set('active', account(source({ extra: again })));
    const run = harness({ scanners: [SCANNER] });
    await run.save();
    expect(run.scanFile).toHaveBeenCalledTimes(3);
  });

  // Breaks: a message without files cannot be saved, or one with an empty file is refused for nothing.
  it.each([
    ['no files', 'Subject: Hi\r\n\r\nHello'],
    ['an empty file', 'Content-Type: application/pdf; name="empty.pdf"\r\nContent-Disposition: attachment; filename="empty.pdf"\r\n\r\n'],
  ])('has nothing to scan in a message with %s', async (_case, raw) => {
    h.accounts.set('active', account(raw));
    const run = harness({ scanners: [SCANNER] });
    expect(await run.save()).toMatchObject({ filePath: destination });
    expect(run.scanFile).not.toHaveBeenCalled();
  });

  // Breaks: a verdict withdrawn while the save dialog is open no longer stops the write.
  it('writes nothing when a verdict no longer stands once a place is chosen', async () => {
    h.accounts.set('active', account(source()));
    let valid = true;
    const run = harness({ scanners: [SCANNER], scan: async (_id, _message, _account, _name, { content }) =>
      cleared(content, async () => { if (!valid) throw new Error('scanner settings changed'); }) });
    run.chooseSavePath.mockImplementation(async () => { valid = false; return destination; });
    await expect(run.save()).rejects.toThrow('scanner settings changed');
    expect(await exists(destination)).toBe(false);
  });

  // Breaks: turning the scanner on while the dialog is open still saves an unscanned file.
  it('writes nothing when a scanner is turned on meanwhile', async () => {
    h.accounts.set('active', account(source()));
    const run = harness();
    run.chooseSavePath.mockImplementation(async () => { run.turnScannerOn(); return destination; });
    await expect(run.save()).rejects.toThrow('Antivirus scanning was enabled');
    expect(await exists(destination)).toBe(false);
  });

  // Breaks: the "not scanned" warning is skipped for messages, or its Cancel is ignored.
  it.each([['cancel', false], ['continue', true]] as const)('asks before saving unscanned: %s', async (missingSetup, saves) => {
    h.accounts.set('active', account(source()));
    const run = harness({ scanners: [SCANNER], missingSetup });
    if (saves) expect(await run.save()).toEqual({ filePath: destination, notScanned: true });
    else await expect(run.save()).rejects.toMatchObject({ message: downloadCancelled().message, code: 'CANCELLED' });
    expect(run.confirmUnscanned).toHaveBeenCalledOnce();
    expect(run.scanFile).not.toHaveBeenCalled();
    expect(await exists(destination)).toBe(saves);
  });

  // Breaks: quitting during the save dialog leaves a half-authorised file behind.
  it('stops when the app closes the gate', async () => {
    h.accounts.set('active', account(source()));
    const run = harness();
    run.chooseSavePath.mockImplementation(async () => { run.operations.dispose(); return destination; });
    await expect(run.save()).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(await exists(destination)).toBe(false);
  });
});

describe('messageFileName', () => {
  // Breaks: "Re: A/B" is saved as "B.eml", a long or non-Latin subject loses its name or its .eml.
  it.each([
    ['Re: A/B test', 'Re_ A_B test.eml'],
    ['C:\\Users\\x', 'C__Users_x.eml'],
    ['请查收发票', '请查收发票.eml'],
    ['Hello...', 'Hello.eml'],
    ['invoice\u202Efdp.exe', 'invoice fdp.exe.eml'],
    ['', 'message.eml'],
    [null, 'message.eml'],
    ['\r\n\t', 'message.eml'],
  ])('%j becomes %j', (subject, name) => {
    expect(messageFileName(subject)).toBe(name);
  });

  it('keeps a long subject short and never cuts the extension', () => {
    expect(messageFileName('长'.repeat(400))).toMatch(/^长+\.eml$/);
    expect(messageFileName('x'.repeat(400))).toHaveLength(104);
  });
});
