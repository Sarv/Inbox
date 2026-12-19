import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  showMessageBox: vi.fn(async (..._args: unknown[]) => ({ response: 0, checkboxChecked: false })),
}));
vi.mock('electron', () => ({ dialog: { showMessageBox: h.showMessageBox } }));

import * as sample from '../../../../../../packages/core/src/test-support/file-signatures';
import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import {
  OutgoingAttachmentGuard,
  confirmOutgoingFilesWithDialog,
  declinedRefusal,
  type OutgoingQuestion,
} from '../../../../electron/services/outgoing-attachments';

// CASA 5.2.1, the outgoing half: what the user attaches and sends is checked in
// MAIN. If these break, a program leaves the app without the user ever being
// asked, a program named `.pdf` is described to the user as a PDF, a file whose
// contents don't match its name (a received report that is really HTML named
// `.xls`) goes out without a word — or is refused outright although the user
// decided (2026-12) that it is theirs to send after a warning — or a
// legitimate file is asked about twice.

afterEach(() => {
  h.showMessageBox.mockReset().mockResolvedValue({ response: 0, checkboxChecked: false });
});

function guard(answers: boolean[] = [], start = 1_000_000) {
  let now = start;
  const confirm = vi.fn(async (_files: OutgoingQuestion[], _stage: 'attach' | 'send') => answers.shift() ?? false);
  return { guard: new OutgoingAttachmentGuard({ confirm, now: () => now }), confirm, advance: (ms: number) => { now += ms; } };
}

const base64 = (bytes: Buffer) => bytes.toString('base64');

/** A report a reporting tool saved as HTML under an Excel name: forwarded every day. */
const htmlReport = (): Buffer => Buffer.from('<html xmlns:o="urn:schemas-microsoft-com:office:office"><body><table><tr><td>Q3</td></tr></table></body></html>');
const HTML_AS_EXCEL: OutgoingQuestion = { name: 'report.xls', kind: 'mismatch', note: 'it looks like HTML, not an Excel file' };

describe('OutgoingAttachmentGuard.vetPicked', () => {
  // Changed (2026-12, the user's decision): a picked file that is not its type
  // used to be left out without a question. It is now asked about, named with
  // what it really is, and attached only on yes.
  it('asks once about a file that is not its type, and attaches it only on yes', async () => {
    const files = [
      { filename: 'report.pdf', content: sample.pdf() },
      { filename: 'report.xls', content: htmlReport() },
      { filename: 'notes.txt', content: Buffer.from('hello') },
      { filename: 'archive.zip', content: sample.zip([['a.txt', 'b']]) },
    ];
    const declined = guard([false]);
    expect(await declined.guard.vetPicked(files)).toEqual({ keep: [0, 2, 3] });
    expect(declined.confirm).toHaveBeenCalledExactlyOnceWith([HTML_AS_EXCEL], 'attach');

    const approved = guard([true]);
    expect(await approved.guard.vetPicked(files)).toEqual({ keep: [0, 1, 2, 3] });
  });

  // Changed (2026-12): a program named as an archive was refused as a
  // mismatch; it is asked about AS A PROGRAM — what it really is — never as a
  // mere type mix-up (mailguard's table knows what a `.zip` must start with).
  it('asks about a program named as another type as a program, saying what it is named as', async () => {
    const { guard: g, confirm } = guard([false]);
    expect(await g.vetPicked([
      { filename: 'photos.zip', content: sample.windowsExecutable() },
      { filename: 'invoice.pdf', content: sample.windowsExecutable() },
    ])).toEqual({ keep: [] });
    expect(confirm).toHaveBeenCalledExactlyOnceWith([
      { name: 'photos.zip', kind: 'program', note: 'a program, not a ZIP archive' },
      { name: 'invoice.pdf', kind: 'program', note: 'a program, not a PDF' },
    ], 'attach');
  });

  // Regression: a program is attached without the user's explicit yes, or the
  // question is asked once per file instead of once.
  it('asks once about every program, and attaches them only on yes', async () => {
    const declined = guard([false]);
    const files = [
      { filename: 'setup.exe', content: sample.windowsExecutable() },
      { filename: 'notes.txt', content: Buffer.from('hello') },
      { filename: 'run.sh', content: Buffer.from('#!/bin/sh\necho hi\n') },
    ];
    expect(await declined.guard.vetPicked(files)).toEqual({ keep: [1] });
    expect(declined.confirm).toHaveBeenCalledExactlyOnceWith([{ name: 'setup.exe', kind: 'program' }, { name: 'run.sh', kind: 'program' }], 'attach');

    const approved = guard([true]);
    expect(await approved.guard.vetPicked(files)).toEqual({ keep: [0, 1, 2] });
  });

  // Regression: a pick holding both kinds asks twice, or one yes covers only one kind.
  it('asks ONE question listing programs and mismatches together, in the order picked', async () => {
    const { guard: g, confirm } = guard([true]);
    expect(await g.vetPicked([
      { filename: 'report.xls', content: htmlReport() },
      { filename: 'photo.jpg', content: sample.jpeg() },
      { filename: 'setup.exe', content: sample.windowsExecutable() },
    ])).toEqual({ keep: [0, 1, 2] });
    expect(confirm).toHaveBeenCalledExactlyOnceWith([HTML_AS_EXCEL, { name: 'setup.exe', kind: 'program' }], 'attach');
  });

  // Regression: an approved file is asked about AGAIN when the message is sent.
  it('lets a send carry a program or a mismatch approved when it was attached, without asking again', async () => {
    const { guard: g, confirm } = guard([true]);
    const program = sample.windowsExecutable();
    await g.vetPicked([{ filename: 'tool.exe', content: program }, { filename: 'report.xls', content: htmlReport() }]);
    expect(await g.vetSend([
      { filename: 'tool.exe', content: base64(program), encoding: 'base64' },
      { filename: 'report.xls', content: base64(htmlReport()), encoding: 'base64' },
    ])).toBeNull();
    expect(confirm).toHaveBeenCalledOnce();
  });

  // Regression: a pick with nothing to ask about shows a question anyway.
  it('attaches ordinary files without asking', async () => {
    const { guard: g, confirm } = guard();
    expect(await g.vetPicked([{ filename: 'report.pdf', content: sample.pdf() }])).toEqual({ keep: [0] });
    expect(confirm).not.toHaveBeenCalled();
  });

  // Regression: a file with no name (or only reordering characters) leaves the
  // question with an empty pair of quotes, naming nothing.
  it('calls a file with no name to show "attachment"', async () => {
    const { guard: g, confirm } = guard();
    await g.vetSend([{ content: base64(sample.windowsExecutable()), encoding: 'base64' }]);
    await g.vetPicked([{ filename: '‮', content: sample.windowsExecutable() }]);
    expect(confirm.mock.calls).toEqual([[[{ name: 'attachment', kind: 'program' }], 'send'], [[{ name: 'attachment', kind: 'program' }], 'attach']]);
  });

  // Regression: a display trick hides the program's real extension in the very dialog warning about it.
  it('shows names without characters that reorder them', async () => {
    const { guard: g, confirm } = guard([false]);
    await g.vetPicked([{ filename: 'invoice‮fdp.exe', content: sample.windowsExecutable() }]);
    expect(confirm).toHaveBeenCalledWith([{ name: 'invoicefdp.exe', kind: 'program' }], 'attach');
  });
});

describe('OutgoingAttachmentGuard.vetSend', () => {
  // Changed (2026-12): a send carrying a file that is not its type used to be
  // refused without a question. Now main asks (Cancel refuses, nothing sent),
  // and a program under a document's name is asked about as a program.
  it('asks before sending a file that is not its type, whatever the encoding, and refuses on Cancel', async () => {
    const { guard: g, confirm } = guard();
    const disguised = sample.windowsExecutable();
    const asProgram = [{ name: 'payslip.pdf', kind: 'program', note: 'a program, not a PDF' }] as const;
    expect(await g.vetSend([{ filename: 'payslip.pdf', content: base64(disguised), encoding: 'base64' }])).toBe(declinedRefusal([...asProgram]));
    expect(await g.vetSend([{ filename: 'payslip.pdf', content: new Uint8Array(disguised) }])).toBe('Not sent: you chose not to send "payslip.pdf", which can run programs.');
    expect(await g.vetSend([{ filename: 'page.docx', content: '<html><body>hi</body></html>' }]))
      .toBe('Not sent: you chose not to send "page.docx", whose contents don\'t match its file type.');
    expect(confirm.mock.calls).toEqual([
      [[...asProgram], 'send'],
      [[...asProgram], 'send'],
      [[{ name: 'page.docx', kind: 'mismatch', note: 'it looks like HTML, not a Word document' }], 'send'],
    ]);
  });

  // The user's case: a received report that is really HTML under an .xls
  // name, forwarded. Breaks if it is refused, or sent with no question, or a
  // yes does not cover a retry of the same send (idempotent).
  it('sends a forwarded file that is not its type after one yes, and a retry without asking again', async () => {
    const { guard: g, confirm } = guard([true]);
    const forwarded = [{ filename: 'report.xls', content: base64(htmlReport()), encoding: 'base64' }];
    expect(await g.vetSend(forwarded)).toBeNull();
    expect(await g.vetSend(forwarded)).toBeNull();
    expect(confirm).toHaveBeenCalledExactlyOnceWith([HTML_AS_EXCEL], 'send');
  });

  it('lets ordinary files through without asking', async () => {
    const { guard: g, confirm } = guard();
    expect(await g.vetSend(undefined)).toBeNull();
    expect(await g.vetSend([])).toBeNull();
    expect(await g.vetSend([
      { filename: 'q3.xlsx', content: base64(sample.ooxml('xlsx')), encoding: 'base64' },
      { filename: 'notes.txt', content: 'plain words', encoding: 'utf-8' },
      { filename: 'photo.jpg', content: base64(sample.jpeg()), encoding: 'base64' },
    ])).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
  });

  // Regression: an attachment that is not file content (a path or URL object
  // nodemailer would fetch) is sent unchecked. Still refused with no question:
  // it is not a file the user attached.
  it('refuses an attachment that is not file content', async () => {
    const { guard: g, confirm } = guard([true]);
    for (const attachments of [[{ filename: 'x.pdf', path: '/etc/passwd' }], [{ filename: 'x.pdf', href: 'https://example.test/x' }], [null], 'not a list']) {
      expect(await g.vetSend(attachments)).toMatch(/could not be read/);
    }
    // Even next to a file that needs a yes: refused before anything is asked.
    expect(await g.vetSend([{ filename: 'report.xls', content: base64(htmlReport()), encoding: 'base64' }, { filename: 'x.pdf', path: '/etc/passwd' }])).toMatch(/could not be read/);
    expect(confirm).not.toHaveBeenCalled();
  });

  // Regression: a forwarded or reopened program (never approved) is sent without asking.
  it('asks before sending a program nobody approved, and refuses on Cancel', async () => {
    const declined = guard([false]);
    const forwarded = [{ filename: 'installer.msi', content: base64(sample.cfb()), encoding: 'base64' }];
    expect(await declined.guard.vetSend(forwarded)).toBe(declinedRefusal([{ name: 'installer.msi', kind: 'program' }]));
    expect(declined.confirm).toHaveBeenCalledExactlyOnceWith([{ name: 'installer.msi', kind: 'program' }], 'send');

    const approved = guard([true]);
    expect(await approved.guard.vetSend(forwarded)).toBeNull();
    // Idempotent: the yes covers a retry of the same send.
    expect(await approved.guard.vetSend(forwarded)).toBeNull();
    expect(approved.confirm).toHaveBeenCalledOnce();
  });

  // Regression: a send asks again about a file already approved, or one
  // question covers only the files it named.
  it('asks only about the files not approved yet, in one question', async () => {
    const { guard: g, confirm } = guard([true, false]);
    const program = sample.windowsExecutable();
    await g.vetPicked([{ filename: 'tool.exe', content: program }]);
    expect(await g.vetSend([
      { filename: 'tool.exe', content: base64(program), encoding: 'base64' },
      { filename: 'report.xls', content: base64(htmlReport()), encoding: 'base64' },
      { filename: 'setup.exe', content: base64(Buffer.concat([program, Buffer.from([2])])), encoding: 'base64' },
    ])).toBe('Not sent: you chose not to send 2 of the attached files.');
    expect(confirm).toHaveBeenLastCalledWith([HTML_AS_EXCEL, { name: 'setup.exe', kind: 'program' }], 'send');
  });

  // Regression: a yes outlives its day, or covers a different file of the same name.
  it('binds an approval to the exact file, for a day', async () => {
    const { guard: g, confirm, advance } = guard([true, true, true, true]);
    const program = sample.windowsExecutable();
    await g.vetSend([{ filename: 'a.exe', content: base64(program), encoding: 'base64' }]);
    // Same name, other bytes: asked again.
    await g.vetSend([{ filename: 'a.exe', content: base64(Buffer.concat([program, Buffer.from([1])])), encoding: 'base64' }]);
    expect(confirm).toHaveBeenCalledTimes(2);
    // Same bytes, other name: asked again.
    await g.vetSend([{ filename: 'b.exe', content: base64(program), encoding: 'base64' }]);
    expect(confirm).toHaveBeenCalledTimes(3);
    advance(24 * 60 * 60_000 + 1);
    await g.vetSend([{ filename: 'a.exe', content: base64(program), encoding: 'base64' }]);
    expect(confirm).toHaveBeenCalledTimes(4);
  });

  it('keeps a bounded number of approvals, dropping the oldest', async () => {
    const answers = new Array(258).fill(true);
    const { guard: g, confirm } = guard(answers);
    const programs = Array.from({ length: 257 }, (_, i) => ({ filename: `tool-${i}.exe`, content: base64(sample.windowsExecutable()), encoding: 'base64' }));
    for (const program of programs) await g.vetSend([program]);
    expect(confirm).toHaveBeenCalledTimes(257);
    await g.vetSend([programs[256]]); // newest: still approved
    expect(confirm).toHaveBeenCalledTimes(257);
    await g.vetSend([programs[0]]); // oldest: dropped, asked again
    expect(confirm).toHaveBeenCalledTimes(258);
  });

  // Regression: the note a declined send leaves is vague about what was declined, or wrong about why.
  it('words the note for each kind and count of declined file', () => {
    const exe = { name: 'a.exe', kind: 'program' } as const;
    const xls = { name: 'b.xls', kind: 'mismatch', note: 'it looks like HTML, not an Excel file' } as const;
    expect(declinedRefusal([exe])).toBe('Not sent: you chose not to send "a.exe", which can run programs.');
    expect(declinedRefusal([xls])).toBe('Not sent: you chose not to send "b.xls", whose contents don\'t match its file type.');
    expect(declinedRefusal([exe, { name: 'b.bat', kind: 'program' }])).toBe('Not sent: you chose not to send 2 files that can run programs.');
    expect(declinedRefusal([xls, { ...xls, name: 'c.xls' }])).toBe('Not sent: you chose not to send 2 files whose contents don\'t match their file types.');
    expect(declinedRefusal([exe, xls])).toBe('Not sent: you chose not to send 2 of the attached files.');
  });

  // Regression: a question or an answer writes the file's name to app.log.
  it('logs kinds and counts, never a file name', async () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const { guard: g } = guard([false, false]);
      await g.vetSend([{ filename: 'SENTINEL-salary.pdf', content: base64(sample.windowsExecutable()), encoding: 'base64' }]);
      await g.vetPicked([{ filename: 'SENTINEL-tool.exe', content: sample.windowsExecutable() }, { filename: 'SENTINEL-x.png', content: Buffer.from('text') }]);
      expect(logs.containing('SENTINEL')).toEqual([]);
      expect(logs.lines).toEqual([
        '[INFO] [outgoing-attachments] [outgoing] send needs a yes: a program (by content); content is exe, the name says pdf',
        '[INFO] [outgoing-attachments] [outgoing] send with 1 program file(s) and 0 mismatched file(s) not approved yet: declined',
        '[INFO] [outgoing-attachments] [outgoing] attach needs a yes: a program (by content)',
        '[INFO] [outgoing-attachments] [outgoing] attach needs a yes: content is text, the name says png',
        '[INFO] [outgoing-attachments] [outgoing] 1 program file(s) and 1 mismatched file(s) not attached',
      ]);
    } finally {
      logs.stop();
    }
  });
});

describe('what a mismatch is called', () => {
  // Breaks: the question names the wrong type, or shows an internal label
  // (`cfb`, `iso-media`) instead of words the user knows.
  it.each([
    ['report.xls', Buffer.from('<?xml version="1.0"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"/>'), 'it looks like XML, not an Excel file'],
    ['report.xls', Buffer.from('region,total\nnorth,12\n'), 'it looks like plain text, not an Excel file'],
    ['scan.pdf', sample.png(), 'it looks like a PNG image, not a PDF'],
    ['memo.docx', sample.zip([['a.txt', 'b']]), 'it looks like a ZIP archive, not a Word document'],
    ['memo.doc', sample.pdf(), 'it looks like a PDF, not a Word document'],
    ['empty.pdf', Buffer.alloc(0), 'it looks like an empty file, not a PDF'],
    ['photo.png', sample.cfb(), 'it looks like an older Office file, not a PNG image'],
    ['data.csv', Buffer.from([0x00, 0x01, 0x02, 0x03]), 'it looks like binary data, not a CSV file'],
    // A type only mailguard's table knows, named as written.
    ['book.xlsm', sample.pdf(), 'it looks like a PDF, not a .xlsm file'],
    // Bytes of a kind with no words of their own: the label, as data.
    ['notes.pdf', Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(100)]), 'it looks like SQLITE data, not a PDF'],
  ])('%s: %s', async (filename, content, note) => {
    const { guard: g, confirm } = guard();
    await g.vetPicked([{ filename, content }]);
    expect(confirm).toHaveBeenCalledWith([{ name: filename, kind: 'mismatch', note }], 'attach');
  });

  // Breaks: a program attached under its own name is described as a mismatch,
  // or a program named as a document is described as that document.
  it('calls a program a program, adding what it is named as only when that is another type', async () => {
    const { guard: g, confirm } = guard();
    await g.vetPicked([
      { filename: 'setup.exe', content: sample.windowsExecutable() },
      { filename: 'readme.pdf.exe', content: sample.pdf() },
      { filename: 'scan.tiff', content: sample.elfExecutable() },
    ]);
    expect(confirm).toHaveBeenCalledWith([
      { name: 'setup.exe', kind: 'program' },
      // Named .exe, so it runs as one whatever its bytes are.
      { name: 'readme.pdf.exe', kind: 'program' },
      { name: 'scan.tiff', kind: 'program', note: 'a program, not a TIFF image' },
    ], 'attach');
  });
});

describe('confirmOutgoingFilesWithDialog', () => {
  // Regression: the question is asked by the window (which a compromised window
  // could answer), or defaults to yes.
  it("asks in main's dialog, parented to the window, with Cancel as the default", async () => {
    const window = { id: 1 };
    h.showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: false });
    const confirm = confirmOutgoingFilesWithDialog(() => window as never);
    expect(await confirm([{ name: 'setup.exe', kind: 'program' }], 'attach')).toBe(true);
    const [parent, options] = h.showMessageBox.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(parent).toBe(window);
    expect(options).toMatchObject({
      type: 'warning',
      buttons: ['Cancel', 'Attach anyway'],
      defaultId: 0,
      cancelId: 0,
      message: "This file can run programs on the recipient's computer.",
    });
    expect(options.detail).toBe('"setup.exe"\n\nMany mail providers refuse such files. Attach anyway?');
  });

  it('answers no on Cancel, and words a send of several programs', async () => {
    const confirm = confirmOutgoingFilesWithDialog(() => null);
    expect(await confirm([{ name: 'a.exe', kind: 'program' }, { name: 'b.js', kind: 'program' }], 'send')).toBe(false);
    const [options] = h.showMessageBox.mock.calls[0] as [Record<string, unknown>];
    expect(options).toMatchObject({ buttons: ['Cancel', 'Send anyway'], message: "These files can run programs on the recipient's computer." });
    expect(options.detail).toBe('"a.exe"\n"b.js"\n\nMany mail providers refuse such files. Send anyway?');
  });

  // The user's decision (2026-12): a file whose contents don't match its type
  // gets the same main-process question as a program, saying in plain words
  // what it looks like and what may happen to it. Breaks if the reason or the
  // file is missing, or Cancel stops being the default.
  it('asks about a file that is not its type, naming what it looks like', async () => {
    const confirm = confirmOutgoingFilesWithDialog(() => null);
    expect(await confirm([HTML_AS_EXCEL], 'attach')).toBe(false);
    const [options] = h.showMessageBox.mock.calls[0] as [Record<string, unknown>];
    expect(options).toMatchObject({ type: 'warning', buttons: ['Cancel', 'Attach anyway'], defaultId: 0, cancelId: 0, message: "This file's contents don't match its file type." });
    expect(options.detail).toBe(
      '"report.xls" (it looks like HTML, not an Excel file)\n\nThe recipient\'s app may refuse it or treat it as something else. Attach anyway?'
    );

    await confirm([HTML_AS_EXCEL, { name: 'scan.pdf', kind: 'mismatch', note: 'it looks like a PNG image, not a PDF' }], 'send');
    const [several] = h.showMessageBox.mock.calls[1] as [Record<string, unknown>];
    expect(several).toMatchObject({ message: "These files' contents don't match their file types.", buttons: ['Cancel', 'Send anyway'] });
    expect(several.detail).toBe(
      '"report.xls" (it looks like HTML, not an Excel file)\n"scan.pdf" (it looks like a PNG image, not a PDF)\n\nThe recipient\'s app may refuse them or treat them as something else. Send anyway?'
    );
  });

  // Breaks: a send holding a program and a mismatch asks two questions, or the
  // one question hides one of the files or one of the reasons.
  it('lists programs and mismatches in one question', async () => {
    const confirm = confirmOutgoingFilesWithDialog(() => null);
    await confirm([{ name: 'setup.exe', kind: 'program' }, HTML_AS_EXCEL], 'send');
    expect(h.showMessageBox).toHaveBeenCalledOnce();
    const [options] = h.showMessageBox.mock.calls[0] as [Record<string, unknown>];
    expect(options.message).toBe("Some of these files can run programs on the recipient's computer, and some don't match their file types.");
    expect(options.detail).toBe(
      '"setup.exe"\n"report.xls" (it looks like HTML, not an Excel file)\n\n'
        + "Many mail providers refuse files that can run programs, and the recipient's app may refuse a file that doesn't match its type or treat it as something else. Send anyway?"
    );
  });

  // Breaks: a program disguised as a PDF is presented as a harmless type mix-up.
  it('says a disguised program is a program', async () => {
    const confirm = confirmOutgoingFilesWithDialog(() => null);
    await confirm([{ name: 'payslip.pdf', kind: 'program', note: 'a program, not a PDF' }], 'attach');
    const [options] = h.showMessageBox.mock.calls[0] as [Record<string, unknown>];
    expect(options.message).toBe("This file can run programs on the recipient's computer.");
    expect(options.detail).toBe('"payslip.pdf" (a program, not a PDF)\n\nMany mail providers refuse such files. Attach anyway?');
  });
});
