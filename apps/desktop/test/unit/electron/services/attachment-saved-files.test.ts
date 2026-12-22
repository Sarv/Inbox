import { mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ATTACHMENT_CONTENT_MISMATCH_MESSAGE, getLogLevel, isUserFacingError, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as sample from '../../../../../../packages/core/src/test-support/file-signatures';
import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { NO_APP_TO_OPEN_MESSAGE } from '../../../../electron/services/attachment-cache';
import { writeProtectedAttachment } from '../../../../electron/services/attachment-download-protection';
import { AttachmentSavedFiles } from '../../../../electron/services/attachment-saved-files';

const gate = vi.hoisted(() => ({ identity: null as null | ((real: object) => object), unreadable: false }));
vi.mock('@sarvinbox/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sarvinbox/core')>();
  return {
    ...actual,
    checkAttachmentFileContent: async (...args: Parameters<typeof actual.checkAttachmentFileContent>) => {
      if (gate.unreadable) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return actual.checkAttachmentFileContent(...args);
    },
  };
});
// Pass-through, so a test can make the checked file a different one than the receipt's.
vi.mock('../../../../electron/services/attachment-content-gate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../electron/services/attachment-content-gate')>();
  return {
    ...actual,
    requireMatchingAttachmentFile: async (...args: Parameters<typeof actual.requireMatchingAttachmentFile>) => {
      const real = await actual.requireMatchingAttachmentFile(...args);
      return gate.identity ? gate.identity(real) : real;
    },
  };
});

const temporary: string[] = [];
afterEach(async () => { gate.identity = null; gate.unreadable = false; for (const directory of temporary.splice(0)) await rm(directory, { recursive: true, force: true }); });
async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'inbox-saved-files-')); temporary.push(directory);
  let now = Date.now(); const openPath = vi.fn(async () => ''); const revealPath = vi.fn();
  const files = new AttachmentSavedFiles({ downloadsDirectory: () => directory, openPath, revealPath, now: () => now });
  return { directory, files, openPath, revealPath, advance: () => { now += 60 * 60_000 + 1; } };
}

describe('saved attachment receipts', () => {
  it('opens or reveals only an unchanged file saved by this host session', async () => {
    const f = await fixture(); const destination = path.join(f.directory, 'report.pdf'); await writeFile(destination, '%PDF synthetic');
    const receipt = await f.files.remember(destination, 'report.pdf');
    expect(receipt.canOpenSavedFile).toBe(true);
    await f.files.open(receipt.savedFileId); await f.files.reveal(receipt.savedFileId);
    expect(f.openPath).toHaveBeenCalledWith(destination); expect(f.revealPath).toHaveBeenCalledWith(destination);
    await expect(f.files.open(destination)).rejects.toThrow(/no longer available/);
    await writeFile(destination, 'replaced content');
    await expect(f.files.open(receipt.savedFileId)).rejects.toThrow(/moved or changed/);
    expect(f.openPath).toHaveBeenCalledOnce();
  });

  // CASA 6.2.1. Breaks: the OS's own "no app" text (it can quote the path,
  // and so the user's name) reaches the window; or a refusal of ours stops
  // being a UserFacingError and the window shows the generic sentence instead.
  it('refuses a failed OS open with the fixed sentence, never the OS text', async () => {
    const f = await fixture(); const destination = path.join(f.directory, 'report.pdf'); await writeFile(destination, '%PDF synthetic');
    const receipt = await f.files.remember(destination, 'report.pdf');
    f.openPath.mockResolvedValueOnce(`No application knows how to open ${destination} (sentinel)`);
    const refusal = await f.files.open(receipt.savedFileId).then(() => null, (error: unknown) => error);
    expect(isUserFacingError(refusal)).toBe(true);
    expect((refusal as Error).message).toBe(NO_APP_TO_OPEN_MESSAGE);
    expect((refusal as Error).message).not.toContain('sentinel');
    const stale = await f.files.open('not-a-receipt').then(() => null, (error: unknown) => error);
    expect(isUserFacingError(stale)).toBe(true);
  });

  it('refuses executables and renamed executable destinations but allows revealing them', async () => {
    const f = await fixture(); const destination = path.join(f.directory, 'invoice.sh'); await writeFile(destination, 'synthetic');
    const receipt = await f.files.remember(destination, 'invoice.pdf');
    expect(receipt.canOpenSavedFile).toBe(false);
    await expect(f.files.open(receipt.savedFileId)).rejects.toThrow(/file type/);
    await f.files.reveal(receipt.savedFileId);
    expect(f.openPath).not.toHaveBeenCalled(); expect(f.revealPath).toHaveBeenCalledWith(destination);
  });

  it('rejects expired and symlink-replaced receipts without launching another path', async () => {
    const f = await fixture(); const destination = path.join(f.directory, 'document.pdf'); const other = path.join(f.directory, 'other.pdf');
    await writeFile(destination, 'synthetic'); await writeFile(other, 'other');
    const first = await f.files.remember(destination, 'document.pdf');
    await unlink(destination); await symlink(other, destination);
    await expect(f.files.open(first.savedFileId)).rejects.toThrow(/moved or changed/);
    const second = await f.files.remember(other, 'other.pdf'); f.advance();
    await expect(f.files.reveal(second.savedFileId)).rejects.toThrow(/no longer available/);
    expect(f.openPath).not.toHaveBeenCalled(); expect(f.revealPath).not.toHaveBeenCalled();
  });

  it('reserves distinct safe names across concurrent saves and never overwrites a race-created destination', async () => {
    const f = await fixture();
    const [first, second] = await Promise.all([f.files.chooseDownloadPath('../../report.pdf'), f.files.chooseDownloadPath('report.pdf')]);
    expect(new Set([first, second])).toEqual(new Set([path.join(f.directory, 'report.pdf'), path.join(f.directory, 'report (1).pdf')]));
    await writeFile(first, 'existing');
    await expect(writeProtectedAttachment(first, Buffer.from('new'), new AbortController().signal, async () => {}, true)).rejects.toMatchObject({ code: 'EEXIST' });
    expect((await readFile(first)).toString()).toBe('existing');
    await writeProtectedAttachment(second, Buffer.from('new'), new AbortController().signal, async () => {}, true);
    expect((await readFile(second)).toString()).toBe('new');
    f.files.releaseDownloadPath(first); f.files.releaseDownloadPath(second);
  });

  // Breaks: a name too long for the file system is saved cut at its end, so
  // `….bat.txt` lands in Downloads as `….bat`, and a second copy's ` (1)`
  // pushes it past the limit (ENAMETOOLONG) or after the extension.
  it('keeps the extension of a name too long for the file system, for every copy', async () => {
    const f = await fixture();
    const name = `${'文'.repeat(83)}ab.bat.txt`;
    const first = await f.files.chooseDownloadPath(name);
    await writeFile(first, 'text');
    const second = await f.files.chooseDownloadPath(name);
    for (const saved of [first, second]) {
      expect(path.dirname(saved)).toBe(f.directory);
      expect(path.extname(saved)).toBe('.txt');
      expect(Buffer.byteLength(path.basename(saved), 'utf8')).toBeLessThanOrEqual(255);
    }
    expect(path.basename(second).endsWith(' (1).txt')).toBe(true);
    await writeProtectedAttachment(second, Buffer.from('text'), new AbortController().signal, async () => {}, true);
    f.files.releaseDownloadPath(first); f.files.releaseDownloadPath(second);
  });
});

// CASA 5.2.1. Breaks: "Open file" on a copy the user saved hands the OS a file
// whose bytes are not the type its name says (it opens by that name), or the
// panel offers to; or a file of a listed type stops opening.
describe('saved attachment contents', () => {
  it('offers and performs Open only when the saved bytes are the type the saved name says', async () => {
    const f = await fixture();
    const good = path.join(f.directory, 'q3.docx'); await writeFile(good, sample.ooxml('docx'));
    const goodReceipt = await f.files.remember(good, 'q3.docx');
    expect(goodReceipt.canOpenSavedFile).toBe(true);
    await f.files.open(goodReceipt.savedFileId);
    expect(f.openPath).toHaveBeenCalledWith(good);

    const disguised = path.join(f.directory, 'invoice.pdf'); await writeFile(disguised, sample.windowsExecutable());
    const receipt = await f.files.remember(disguised, 'invoice.pdf');
    expect(receipt.canOpenSavedFile).toBe(false);
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      // A window that asks anyway is refused, with the reason, and nothing launches.
      // The code is what the window branches on (CASA 6.2.1): without it the
      // transfer panel reports the saved file as gone.
      await expect(f.files.open(receipt.savedFileId)).rejects.toMatchObject({
        status: 415, message: ATTACHMENT_CONTENT_MISMATCH_MESSAGE, code: 'ATTACHMENT_CONTENT_MISMATCH',
      });
      expect(logs.containing('invoice')).toEqual([]);
      expect(logs.containing('saved-open refused')).toEqual([
        '[WARN] [attachment-content] [attachment-content] saved-open refused: content is exe, the name says pdf',
      ]);
    } finally {
      logs.stop();
    }
    expect(f.openPath).toHaveBeenCalledOnce();
    await f.files.reveal(receipt.savedFileId);
    expect(f.revealPath).toHaveBeenCalledWith(disguised);
  });

  it('judges the saved name, which is what the OS opens it by', async () => {
    const f = await fixture();
    // Saved under another type's name than the mail gave it: judged as that type.
    const renamed = path.join(f.directory, 'report.png'); await writeFile(renamed, sample.pdf());
    expect((await f.files.remember(renamed, 'report.pdf')).canOpenSavedFile).toBe(false);
  });

  it('never offers Open for an svg or xml copy, which a browser would run', async () => {
    const f = await fixture();
    const svg = path.join(f.directory, 'logo.svg'); await writeFile(svg, sample.svg());
    const receipt = await f.files.remember(svg, 'logo.svg');
    expect(receipt.canOpenSavedFile).toBe(false);
    await expect(f.files.open(receipt.savedFileId)).rejects.toThrow(/file type/);
    expect(f.openPath).not.toHaveBeenCalled();
  });

  it('does not offer Open when the saved file cannot be checked', async () => {
    const f = await fixture();
    const locked = path.join(f.directory, 'locked.pdf'); await writeFile(locked, sample.pdf());
    gate.unreadable = true;
    expect((await f.files.remember(locked, 'locked.pdf')).canOpenSavedFile).toBe(false);
  });

  it('refuses to launch when the checked file is not the one the receipt describes', async () => {
    const f = await fixture();
    const destination = path.join(f.directory, 'report.pdf'); await writeFile(destination, sample.pdf());
    const receipt = await f.files.remember(destination, 'report.pdf');
    gate.identity = (real) => ({ ...real, ino: -1 });
    await expect(f.files.open(receipt.savedFileId)).rejects.toThrow(/moved or changed/);
    expect(f.openPath).not.toHaveBeenCalled();
    gate.identity = null;
    // The receipt is spent: it cannot be retried into an open.
    await expect(f.files.open(receipt.savedFileId)).rejects.toThrow(/no longer available/);
  });
});
