import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';

import { checkAttachmentFileContent, isPreviewableAttachment, safeAttachmentFilename, UserFacingError } from '@sarvinbox/core';

import { NO_APP_TO_OPEN_MESSAGE } from './attachment-cache';
import { requireMatchingAttachmentFile } from './attachment-content-gate';

interface SavedFile {
  filePath: string;
  originalFilename: string;
  device: number;
  inode: number;
  size: number;
  modified: number;
  expiresAt: number;
}

/** The renderer receives a receipt, never permission to open arbitrary paths. */
export class AttachmentSavedFiles {
  private receipts = new Map<string, SavedFile>();
  private reserved = new Set<string>();

  constructor(private deps: {
    downloadsDirectory(): string;
    openPath(filePath: string): Promise<string>;
    revealPath(filePath: string): void;
    now?: () => number;
  }) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  async chooseDownloadPath(filename: string): Promise<string> {
    const directory = this.deps.downloadsDirectory();
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    for (let suffix = 0; suffix < 10_000; suffix++) {
      // Cut in the stem when too long, never in the extension the OS opens it by.
      const destination = path.join(directory, safeAttachmentFilename(filename, 'attachment', suffix ? ` (${suffix})` : ''));
      if (this.reserved.has(destination)) continue;
      try { await fs.lstat(destination); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        if (this.reserved.has(destination)) continue;
        this.reserved.add(destination);
        return destination;
      }
    }
    throw new UserFacingError('Too many files with this name in Downloads. Choose Save as instead.');
  }

  releaseDownloadPath(filePath: string): void { this.reserved.delete(filePath); }

  async remember(filePath: string, originalFilename: string): Promise<{ savedFileId: string; canOpenSavedFile: boolean }> {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new UserFacingError('The saved attachment is no longer available.');
    for (const [id, receipt] of this.receipts) if (receipt.expiresAt <= this.now()) this.receipts.delete(id);
    while (this.receipts.size >= 100) this.receipts.delete(this.receipts.keys().next().value!);
    const savedFileId = randomUUID();
    this.receipts.set(savedFileId, { filePath, originalFilename, device: stat.dev, inode: stat.ino,
      size: stat.size, modified: stat.mtimeMs, expiresAt: this.now() + 60 * 60_000 });
    return { savedFileId, canOpenSavedFile: await this.mayOpen(originalFilename, filePath) };
  }

  /**
   * Whether "Open file" is offered: both names on the launch allow-list, and
   * the saved bytes the type the saved name says (the OS opens it by that name).
   * A file that cannot be checked is not offered; "Show in folder" still is.
   */
  private async mayOpen(originalFilename: string, filePath: string): Promise<boolean> {
    if (!isPreviewableAttachment(originalFilename) || !isPreviewableAttachment(filePath)) return false;
    try {
      return (await checkAttachmentFileContent(path.basename(filePath), filePath)).matches;
    } catch {
      return false;
    }
  }

  private async resolve(id: string): Promise<SavedFile> {
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw new UserFacingError('This saved attachment is no longer available.');
    const receipt = this.receipts.get(id);
    if (!receipt || receipt.expiresAt <= this.now()) {
      this.receipts.delete(id);
      throw new UserFacingError('This saved attachment is no longer available. Download it again.');
    }
    const stat = await fs.lstat(receipt.filePath).catch(() => undefined);
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.dev !== receipt.device || stat.ino !== receipt.inode ||
      stat.size !== receipt.size || stat.mtimeMs !== receipt.modified) {
      this.receipts.delete(id);
      throw new UserFacingError('The saved attachment was moved or changed. Download it again.');
    }
    return receipt;
  }

  async open(id: string): Promise<void> {
    const receipt = await this.resolve(id);
    if (!isPreviewableAttachment(receipt.originalFilename) || !isPreviewableAttachment(receipt.filePath))
      throw new UserFacingError('This file type cannot be opened from Sarv Inbox. Use Show in folder instead.');
    // The bytes, too (CASA 5.2.1), read through a handle that refuses a link,
    // and only if that handle is still the very file the receipt describes.
    const file = await requireMatchingAttachmentFile(path.basename(receipt.filePath), receipt.filePath, 'saved-open');
    if (file.dev !== receipt.device || file.ino !== receipt.inode || file.size !== receipt.size || file.mtimeMs !== receipt.modified) {
      this.receipts.delete(id);
      throw new UserFacingError('The saved attachment was moved or changed. Download it again.');
    }
    // openPath answers OS text, which can quote the path: it stays here.
    if (await this.deps.openPath(receipt.filePath)) throw new UserFacingError(NO_APP_TO_OPEN_MESSAGE);
  }

  async reveal(id: string): Promise<void> { this.deps.revealPath((await this.resolve(id)).filePath); }
}
