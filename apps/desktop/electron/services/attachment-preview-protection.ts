import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';

import {
  attachmentExtension,
  buildAttachmentUrl,
  createLogger,
  errorDiagnostic,
  isInlineRenderableAttachment,
  isPreviewableAttachment,
  parseAttachmentUrl,
  safeAttachmentFilename,
  waitForAbortableOperation,
  type AttachmentRef,
} from '@sarvinbox/core';

import { ATTACHMENT_TYPE_NOT_OPENABLE_MESSAGE } from '../../src/utils/attachment-open-failures';

import { AttachmentError, MAX_ATTACHMENT_BYTES, NO_APP_TO_OPEN_MESSAGE } from './attachment-cache';
import { requireMatchingAttachmentContent } from './attachment-content-gate';
import {
  AttachmentOperationProtection,
  type ProtectedAttachmentOperation,
  type ProtectedDownloadContent,
} from './attachment-download-protection';
import { markDownloadedFromInternet } from './mark-downloaded';

const MAX_PREVIEWS = 4;
// Private copies handed to other apps, each kept for the TTL below. Every open
// makes one now (the cache is sealed, CASA M-7), not only the scanned ones, so
// the bound is wider than the in-memory previews'.
const MAX_OPEN_COPIES = 16;
const MAX_PREVIEW_TTL_MS = 300_000;
const logger = createLogger('attachment-preview-protection');
const BLOCKED_PREVIEW = 'Preview blocked: scan this attachment again before viewing.';

interface PreviewLease {
  ref: AttachmentRef;
  extensionId: string;
  receipt: ProtectedDownloadContent;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

export interface AttachmentPreviewDependencies {
  operations: AttachmentOperationProtection;
  /** The cache entry for an attachment (sealed — never a readable file). */
  resolveLegacy(messageId: string, filename: string, accountId: string): Promise<string>;
  /** The plaintext of a cache entry from resolveLegacy; `maxBytes` bounds an unscanned snapshot. */
  readLegacy(filePath: string, signal: AbortSignal, maxBytes?: number): Promise<Buffer>;
  openPath(filePath: string): Promise<string>;
  temporaryRoot(): string;
  /** Marks the private copy as downloaded from the internet before another app opens it. */
  markDownloaded?(filePath: string): Promise<void>;
  now?: () => number;
  ttlMs?: number;
}

/** Clean bytes remain bound to their account, message and filename until the viewer closes. */
export class AttachmentPreviewProtection {
  private closed = false;
  private leases = new Map<string, PreviewLease>();
  private temporaryRootReady?: Promise<string>;
  private pendingOpened = 0;
  private opened = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(private deps: AttachmentPreviewDependencies) {
    this.ttlMs = Math.max(1, Math.min(deps.ttlMs ?? MAX_PREVIEW_TTL_MS, MAX_PREVIEW_TTL_MS));
    this.now = deps.now ?? Date.now;
  }

  private requireAvailable(): void {
    if (this.closed) throw new AttachmentError(BLOCKED_PREVIEW, 403);
  }

  private prune(): void {
    for (const [token, lease] of this.leases)
      if (lease.expiresAt <= this.now()) this.releaseToken(token);
  }

  private releaseToken(token: string): boolean {
    const lease = this.leases.get(token);
    if (!lease) return false;
    this.leases.delete(token);
    clearTimeout(lease.timer);
    lease.receipt.dispose();
    return true;
  }

  async preparePreview(
    messageId: string,
    accountId: string,
    filename: string,
    requestId?: string,
    onUnscanned?: () => void
  ): Promise<string> {
    this.requireAvailable();
    if (!isInlineRenderableAttachment(filename))
      throw new AttachmentError('This file type cannot be shown in Sarv Inbox', 403);
    this.prune();
    if (this.leases.size >= MAX_PREVIEWS)
      throw new AttachmentError('Too many attachment previews. Close a viewer and try again.', 429);
    let prepared: string | undefined;
    let unscanned: ProtectedDownloadContent | undefined;
    try {
      return await this.deps.operations.run(
        messageId,
        accountId,
        filename,
        async (operation) => {
          const ref = { emailId: messageId, accountId, filename };
          if (operation.notScanned) onUnscanned?.();
          if (!operation.content && !operation.notScanned) {
            // Scanning is off: the viewer will read the cache through the
            // protocol, which checks the bytes on every request. Checked here
            // too, so a disguised file is refused with its reason before any
            // URL exists, rather than as a broken element in the viewer.
            const cached = await this.readCached(ref, operation);
            try {
              await requireMatchingAttachmentContent(filename, cached.content, 'view');
            } finally {
              cached.dispose();
            }
            await operation.assertCurrent();
            return buildAttachmentUrl(ref);
          }
          // The warning authorizes only this attachment. Retain its local bytes
          // behind a lease rather than allowing raw cache URLs to bypass AV.
          if (operation.notScanned) unscanned = await this.readCached(ref, operation);
          const receipt = operation.content ?? unscanned!;
          // Clean of malware is not the same as being the type it claims.
          await requireMatchingAttachmentContent(filename, receipt.content, 'view');
          await operation.assertCurrent();
          // Concurrent scans may finish together; bound retained bytes at completion too.
          this.prune();
          if (this.leases.size >= MAX_PREVIEWS)
            throw new AttachmentError(
              'Too many attachment previews. Close a viewer and try again.',
              429
            );
          const token = randomUUID();
          const timer = setTimeout(() => this.releaseToken(token), this.ttlMs);
          timer.unref?.();
          this.leases.set(token, {
            ref,
            extensionId: operation.extensionId!,
            receipt,
            expiresAt: this.now() + this.ttlMs,
            timer,
          });
          const url = new URL(buildAttachmentUrl(ref));
          url.searchParams.set('preview', token);
          prepared = url.toString();
          operation.retainContent();
          return prepared;
        },
        requestId,
        undefined,
        'view'
      );
    } catch (error) {
      if (prepared) this.releasePreview(prepared);
      else unscanned?.dispose();
      throw error;
    }
  }

  /** A bounded private snapshot; continuing never uploads or labels it clean. */
  private async readCached(
    ref: AttachmentRef,
    operation: ProtectedAttachmentOperation
  ): Promise<ProtectedDownloadContent> {
    const filePath = await this.deps.resolveLegacy(ref.emailId, ref.filename, ref.accountId!);
    await operation.assertCurrent();
    let content: Buffer | undefined;
    try {
      // Bounded only when it is a warning-approved snapshot, as before; with
      // scanning off the file is the user's to open whatever its size.
      content = await this.deps.readLegacy(
        filePath,
        operation.signal,
        operation.notScanned ? MAX_ATTACHMENT_BYTES : undefined
      );
      await operation.assertCurrent();
      const retained = content;
      return {
        content: retained,
        assertCurrent: operation.assertCurrent,
        dispose: () => {
          retained.fill(0);
        },
      };
    } catch (error) {
      content?.fill(0);
      throw error;
    }
  }

  private parseRequest(ref: AttachmentRef, url: string): { parsed: URL; token: string | null } {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new AttachmentError(BLOCKED_PREVIEW, 403);
    }
    const target = parseAttachmentUrl(url);
    if (
      !target ||
      parsed.hash ||
      parsed.username ||
      parsed.password ||
      target.emailId !== ref.emailId ||
      target.filename !== ref.filename ||
      target.accountId !== ref.accountId ||
      [...parsed.searchParams.keys()].some((key) => key !== 'account' && key !== 'preview') ||
      parsed.searchParams.getAll('account').length > 1 ||
      parsed.searchParams.getAll('preview').length > 1
    ) {
      throw new AttachmentError(BLOCKED_PREVIEW, 403);
    }
    return { parsed, token: parsed.searchParams.get('preview') };
  }

  /** Undefined allows the old cache path only when AV is disabled and no lease was presented. */
  async contentForRequest(
    ref: AttachmentRef,
    url: string,
    signal?: AbortSignal
  ): Promise<Buffer | undefined> {
    this.requireAvailable();
    const { parsed, token } = this.parseRequest(ref, url);
    this.prune();
    signal?.throwIfAborted();
    if (!parsed.searchParams.has('preview')) {
      if (this.deps.operations.scanningRequired()) throw new AttachmentError(BLOCKED_PREVIEW, 403);
      return undefined;
    }
    const lease = token ? this.leases.get(token) : undefined;
    if (
      !lease ||
      lease.ref.emailId !== ref.emailId ||
      lease.ref.filename !== ref.filename ||
      lease.ref.accountId !== ref.accountId
    ) {
      throw new AttachmentError(BLOCKED_PREVIEW, 403);
    }
    try {
      this.deps.operations.assertCurrentScanner(lease.extensionId);
      await waitForAbortableOperation(lease.receipt.assertCurrent(), signal);
      signal?.throwIfAborted();
      // A close or TTL timer may have erased the receipt while its account check awaited.
      if (this.leases.get(token!) !== lease || lease.expiresAt <= this.now())
        throw new Error(BLOCKED_PREVIEW);
      this.deps.operations.assertCurrentScanner(lease.extensionId);
      return lease.receipt.content;
    } catch (error) {
      if (signal?.aborted) throw error;
      this.releaseToken(token!);
      throw new AttachmentError(BLOCKED_PREVIEW, 403);
    }
  }

  releasePreview(url: string): boolean {
    const ref = parseAttachmentUrl(url);
    if (!ref) throw new AttachmentError(BLOCKED_PREVIEW, 403);
    const { token } = this.parseRequest(ref, url);
    if (!token) return false;
    const lease = this.leases.get(token);
    if (
      lease &&
      (lease.ref.emailId !== ref.emailId ||
        lease.ref.filename !== ref.filename ||
        lease.ref.accountId !== ref.accountId)
    ) {
      throw new AttachmentError(BLOCKED_PREVIEW, 403);
    }
    return this.releaseToken(token);
  }

  async openPreview(
    messageId: string,
    accountId: string,
    filename: string,
    requestId?: string,
    onUnscanned?: () => void
  ): Promise<void> {
    this.requireAvailable();
    if (!isPreviewableAttachment(filename))
      throw new AttachmentError(ATTACHMENT_TYPE_NOT_OPENABLE_MESSAGE, 403);
    await this.deps.operations.run(
      messageId,
      accountId,
      filename,
      async (operation) => {
        // Every open is a private copy: a scanned receipt is in memory, and the
        // cache is sealed (CASA M-7), so there is no plaintext file to hand over.
        this.reserveOpenCopy();
        let local: ProtectedDownloadContent | undefined;
        try {
          if (operation.notScanned) onUnscanned?.();
          if (!operation.content)
            local = await this.readCached({ emailId: messageId, accountId, filename }, operation);
          const error = await this.openReserved(filename, (operation.content ?? local!).content, operation);
          // openPath answers OS text, which can quote the path: it stays here.
          if (error) throw new AttachmentError(NO_APP_TO_OPEN_MESSAGE, 415);
        } finally {
          local?.dispose();
          this.pendingOpened--;
        }
      },
      requestId,
      undefined,
      'open'
    );
  }

  /**
   * Open bytes that are not an attachment of their own (a calendar invite built
   * from the message) in the system app the same way: a private copy, removed
   * after the TTL. Returns openPath's error text ('' when it opened).
   */
  async openTemporaryCopy(
    filename: string,
    content: Buffer,
    operation: Pick<ProtectedAttachmentOperation, 'signal' | 'assertCurrent'>
  ): Promise<string> {
    this.requireAvailable();
    this.reserveOpenCopy();
    try {
      return await this.openReserved(filename, content, operation);
    } finally {
      this.pendingOpened--;
    }
  }

  private reserveOpenCopy(): void {
    if (this.opened.size + this.pendingOpened >= MAX_OPEN_COPIES)
      throw new AttachmentError('Too many attachment previews. Try again shortly.', 429);
    this.pendingOpened++;
  }

  /**
   * Write a private copy, open it, and keep it only for the TTL. The slot is
   * reserved. Every hand-off to the system's default app comes through here,
   * so this is where the bytes must be the type the name says (CASA 5.2.1):
   * the OS picks the app by the name, and a program named `.pdf` is not given
   * the chance to be launched by whatever else might look at its content.
   *
   * "The name" is the one the copy is WRITTEN under, since that is the one
   * the OS reads: it is worked out first, must keep the attachment's
   * extension (a name too long for the file system once lost its end, and
   * with it `.txt` from `….bat.txt`), and the bytes are checked against it.
   */
  private async openReserved(
    filename: string,
    content: Buffer,
    operation: Pick<ProtectedAttachmentOperation, 'signal' | 'assertCurrent'>
  ): Promise<string> {
    const diskName = safeAttachmentFilename(filename);
    if (attachmentExtension(diskName) !== attachmentExtension(filename)) {
      // Never the names: they come from the mail.
      logger.warn('[attachment-preview] open refused: the file name could not keep its extension');
      throw new AttachmentError(ATTACHMENT_TYPE_NOT_OPENABLE_MESSAGE, 403);
    }
    await requireMatchingAttachmentContent(diskName, content, 'open');
    let directory: string | undefined;
    let keep = false;
    try {
      const root = await this.prepareTemporaryRoot();
      directory = await fs.mkdtemp(path.join(root, 'preview-'));
      const filePath = path.join(directory, diskName);
      await operation.assertCurrent();
      await fs.writeFile(filePath, content, { mode: 0o600, flag: 'wx', signal: operation.signal });
      // The other app is the one that must see the mark (Gatekeeper, Office
      // Protected View), so it is written before openPath hands the copy over.
      await (this.deps.markDownloaded ?? markDownloadedFromInternet)(filePath);
      await operation.assertCurrent();
      const error = await waitForAbortableOperation(this.deps.openPath(filePath), operation.signal);
      await operation.assertCurrent();
      if (error) return error;
      // External apps read after openPath resolves. Retain only this private copy briefly.
      const ownedDirectory = directory;
      const timer = setTimeout(() => {
        // Never the error itself: a failed unlink (Word or Acrobat still holding
        // the copy, EBUSY on Windows) quotes the path, and the path ends in the
        // attachment's own name. Its code says what happened.
        void this.removeOpened(ownedDirectory).catch((error) =>
          logger.warn('Could not remove temporary attachment preview:', errorDiagnostic(error))
        );
      }, this.ttlMs);
      timer.unref?.();
      this.opened.set(ownedDirectory, timer);
      keep = true;
      return '';
    } finally {
      if (directory && !keep) await fs.rm(directory, { recursive: true, force: true });
    }
  }

  private prepareTemporaryRoot(): Promise<string> {
    if (!this.temporaryRootReady) {
      this.temporaryRootReady = (async () => {
        const root = this.deps.temporaryRoot();
        await fs.mkdir(root, { recursive: true, mode: 0o700 });
        // Only our random per-preview entries are removed after an interrupted process.
        const entries = await fs.readdir(root, { withFileTypes: true });
        await Promise.all(
          entries
            .filter((entry) => entry.name.startsWith('preview-'))
            .map((entry) => fs.rm(path.join(root, entry.name), { recursive: true, force: true }))
        );
        return root;
      })().catch((error) => {
        this.temporaryRootReady = undefined;
        throw error;
      });
    }
    return this.temporaryRootReady;
  }

  private async removeOpened(directory: string): Promise<void> {
    const timer = this.opened.get(directory);
    if (!timer) return;
    this.opened.delete(directory);
    clearTimeout(timer);
    await fs.rm(directory, { recursive: true, force: true });
  }

  async dispose(): Promise<void> {
    this.closed = true;
    this.deps.operations.dispose();
    for (const token of this.leases.keys()) this.releaseToken(token);
    await Promise.all([...this.opened.keys()].map((directory) => this.removeOpened(directory)));
  }
}

let previews: AttachmentPreviewProtection | undefined;
export function getAttachmentPreviewProtection(): AttachmentPreviewProtection | undefined {
  return previews;
}
export function setAttachmentPreviewProtection(value: AttachmentPreviewProtection): void {
  if (previews && previews !== value)
    void previews
      .dispose()
      .catch((error) => logger.warn('Could not clear attachment previews:', errorDiagnostic(error)));
  previews = value;
}
