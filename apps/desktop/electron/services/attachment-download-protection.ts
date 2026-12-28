import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';

import { FAILURE_CODES, UserFacingError, waitForAbortableOperation, type ExtensionManager } from '@sarvinbox/core';

import { ATTACHMENT_DOWNLOAD_IN_PROGRESS_MESSAGE } from '../../src/utils/attachment-open-failures';
import type { AttachmentScannerSummary, ScanFailureRecord } from '../../src/utils/attachment-scan-failures';

import { markDownloadedFromInternet } from './mark-downloaded';

/**
 * The sentences below reach the app window as written (each is a
 * `UserFacingError`, CASA 6.2.1): the attachment handlers answer a failure with
 * `ipcFailure`, which shows a sentence our code wrote and replaces any other
 * error's text with a fixed one. The renderer allowlists the ones it displays
 * (useAttachmentActions.ts) and branches on `code`, never the words.
 */

/** What every cancelled download says: the reader's Cancel, the app closing, the warning dismissed. */
export const DOWNLOAD_CANCELLED_MESSAGE = 'Download cancelled.';

/** A cancel, coded CANCELLED so the window reports it as cancelled rather than failed. */
export const downloadCancelled = (): UserFacingError =>
  new UserFacingError(DOWNLOAD_CANCELLED_MESSAGE, { code: FAILURE_CODES.CANCELLED });

/**
 * The download's own deadline, as the abort reason. A timeout to core's
 * `isTimeoutError` (`isTimeout`), so the scanner can tell it from the reader's
 * cancel, and a sentence the window may show.
 */
export class AttachmentDownloadTimeoutError extends UserFacingError {
  readonly isTimeout = true;
  constructor() {
    super('Attachment download timed out.', { code: FAILURE_CODES.NETWORK_TIMEOUT });
    this.name = 'AttachmentDownloadTimeoutError';
  }
}

const invalidRequest = (): UserFacingError => new UserFacingError('Invalid attachment download request');

export type AttachmentDownloadPhase = 'downloading' | 'uploading' | 'scanning' | 'saving';

/** Bytes observed for this stage; absent totals stay indeterminate. */
export interface AttachmentTransferBytes {
  transferredBytes: number;
  totalBytes?: number;
}

export interface DownloadScanner {
  id: string;
  enabled: boolean;
  active: boolean;
  scanner: boolean;
  granted: boolean;
}

/**
 * Whether a scanner extension is there to be used.
 *
 * Scanning is the host's work (`antivirus-scan-service.ts`): the extension is what says a
 * scanner is wanted and which permissions it holds, and none of its code takes part in a
 * scan. So this asks whether the extension is installed intact and turned on, not whether
 * its code happens to be running. Asking that second question blocked every attachment for
 * anyone whose sandbox could not run, on Linux under `--no-sandbox` or after any crash,
 * while the thing doing the scanning was perfectly able to, and refused the setup that
 * might have helped. Whether a scanner can really be reached is `scan`'s answer, which
 * still fails closed.
 */
export function isScannerExtensionAvailable(
  manager: ExtensionManager | null | undefined,
  extensionId: string
): boolean {
  const registry = manager?.getRegistry();
  return Boolean(registry?.get(extensionId)?.enabled && registry?.getLoaded(extensionId));
}

/**
 * Include enabled scanners whose permission grant has failed.
 *
 * `isSetUp` says whether the user has set a scanner up (signed in to it). The
 * Sarv scanner is installed and on for everyone, so "turned on" alone no longer
 * means the user wants attachments scanned: one nobody has signed in to is
 * reported as not enabled, and protects, warns and blocks nothing. Production
 * passes `isScannerSetUp`, which answers true when it cannot tell, so an
 * unreadable store keeps protection on rather than silently dropping it.
 */
export function downloadScanners(
  manager?: ExtensionManager | null,
  isSetUp: (extensionId: string) => boolean = () => true
): DownloadScanner[] {
  if (!manager) return [];
  const registry = manager.getRegistry();
  return registry.getAll().map((extension) => {
    const manifest = registry.getLoaded(extension.id)?.manifest;
    const enabled = extension.enabled && isSetUp(extension.id);
    return {
      id: extension.id,
      enabled,
      active: enabled && manifest !== undefined,
      scanner:
        extension.id === 'clamav-scan' ||
        extension.grantedPermissions.includes('security:scan-attachments') ||
        Boolean(manifest?.permissions.includes('security:scan-attachments')) ||
        Boolean(
          manifest?.contributes?.capabilities?.some(
            (capability) => capability.id === 'attachment.scan'
          )
        ),
      granted: extension.grantedPermissions.includes('security:scan-attachments'),
    };
  });
}

export function attachmentScanRequired(
  manager?: ExtensionManager | null,
  isSetUp?: (extensionId: string) => boolean
): boolean {
  return downloadScanners(manager, isSetUp).some((extension) => extension.enabled && extension.scanner);
}

/**
 * The scanner extensions that are turned on, for Security → Attachment
 * scanning: the same set the download gate scans with (`downloadScanners`),
 * whether each can be used, and its last failed scan this session.
 */
export function enabledScannerSummaries(
  manager: ExtensionManager | null | undefined,
  lastFailure: (extensionId: string) => ScanFailureRecord | null
): AttachmentScannerSummary[] {
  if (!manager) return [];
  const registry = manager.getRegistry();
  return downloadScanners(manager)
    .filter((extension) => extension.enabled && extension.scanner)
    .map((extension) => {
      const name = registry.getLoaded(extension.id)?.manifest.name;
      return {
        extensionId: extension.id,
        name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 80) : extension.id,
        available: isScannerExtensionAvailable(manager, extension.id),
        granted: extension.granted,
        lastFailure: lastFailure(extension.id),
      };
    });
}

export interface ProtectedDownloadContent {
  content: Buffer;
  assertCurrent(): Promise<void>;
  dispose(): void;
}

/** Host-only proof that scanner setup was missing for this account. */
export interface AttachmentSetupRequirement {
  assertCurrent(): Promise<void>;
}

export type AttachmentWarningAction = 'view' | 'open' | 'download' | 'calendar';

export interface AttachmentWarningTarget {
  messageId: string;
  accountId: string;
  filename: string;
  action: AttachmentWarningAction;
}

export interface AttachmentOperationDependencies {
  scanners(): DownloadScanner[];
  checkSetup?(
    extensionId: string,
    accountId: string
  ): Promise<AttachmentSetupRequirement | undefined>;
  confirmUnscanned?(
    target: AttachmentWarningTarget,
    signal: AbortSignal,
    assertCurrent: () => Promise<void>
  ): Promise<'continue' | 'setup' | 'cancel'>;
  scan(
    extensionId: string,
    messageId: string,
    accountId: string,
    filename: string,
    options: {
      signal: AbortSignal;
      onProgress(phase: 'downloading' | 'uploading' | 'scanning', bytes?: AttachmentTransferBytes): void;
    }
  ): Promise<ProtectedDownloadContent>;
  openSetup(extensionId: string): Promise<void> | void;
  progress(requestId: string, phase: AttachmentDownloadPhase, bytes?: AttachmentTransferBytes): void;
  timeoutMs?: number;
}

export interface ProtectedAttachmentOperation {
  signal: AbortSignal;
  content?: ProtectedDownloadContent;
  extensionId?: string;
  /** True only after the host warning was explicitly accepted for missing setup. */
  notScanned: boolean;
  assertCurrent(): Promise<void>;
  assertNotCancelled(): void;
  progress(phase: AttachmentDownloadPhase, bytes?: AttachmentTransferBytes): void;
  /** Transfer the verified receipt only if the operation completes successfully. */
  retainContent(): void;
}

/** One cancellation, deadline and scanner gate for saves and every viewer. */
export class AttachmentOperationProtection {
  private closed = false;
  private requests = new Map<string, AbortController>();

  constructor(private deps: AttachmentOperationDependencies) {}

  scanningRequired(): boolean {
    return this.deps.scanners().some((item) => item.enabled && item.scanner);
  }

  cancel(requestId: string): boolean {
    this.requireRequestId(requestId);
    const request = this.requests.get(requestId);
    if (!request) return false;
    request.abort(downloadCancelled());
    return true;
  }

  cancelAll(): void {
    for (const request of this.requests.values()) request.abort(downloadCancelled());
  }

  dispose(): void {
    this.closed = true;
    this.cancelAll();
  }

  private requireRequestId(requestId: string): void {
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(requestId)) {
      throw invalidRequest();
    }
  }

  assertCurrentScanner(extensionId: string): void {
    const enabled = this.deps.scanners().filter((item) => item.enabled && item.scanner);
    if (
      enabled.length !== 1 ||
      enabled[0]?.id !== extensionId ||
      !enabled[0].active ||
      !enabled[0].granted
    ) {
      throw new UserFacingError('Antivirus scanning was disabled or changed. Download cancelled.');
    }
  }

  async run<T>(
    messageId: string,
    accountId: string,
    filename: string,
    consume: (operation: ProtectedAttachmentOperation) => Promise<T>,
    requestId: string = randomUUID(),
    unscannableReason?: string,
    action: AttachmentWarningAction = 'view',
    options: {
      allowSecurityPrompt?: boolean;
      onApprovalWait?: (waiting: boolean) => void;
      /** The scan of content that holds several attachments (a whole message): it must run `deps.scan` for each. */
      scan?: AttachmentOperationDependencies['scan'];
    } = {}
  ): Promise<T> {
    if (this.closed) throw downloadCancelled();
    this.requireRequestId(requestId);
    if (
      !messageId ||
      typeof messageId !== 'string' ||
      !accountId ||
      typeof accountId !== 'string' ||
      !filename ||
      typeof filename !== 'string'
    ) {
      throw invalidRequest();
    }
    if (this.requests.has(requestId))
      throw new UserFacingError(ATTACHMENT_DOWNLOAD_IN_PROGRESS_MESSAGE, { code: FAILURE_CODES.ALREADY_IN_PROGRESS });
    if (this.requests.size >= 4)
      throw new UserFacingError('Too many attachment downloads. Wait for a download to finish.', { code: FAILURE_CODES.RATE_LIMITED });
    const controller = new AbortController();
    const { signal } = controller;
    this.requests.set(requestId, controller);
    // A timeout (isTimeoutError), so the scanner can tell its deadline from the user's cancel.
    const timer = setTimeout(
      () => controller.abort(new AttachmentDownloadTimeoutError()),
      this.deps.timeoutMs ?? 300_000
    );
    timer.unref?.();
    let scanned: ProtectedDownloadContent | undefined;
    let missingSetup: AttachmentSetupRequirement | undefined;
    let notScanned = false;
    let retain = false;
    let completed = false;
    const assertNotCancelled = () => {
      if (signal.aborted)
        throw signal.reason instanceof Error ? signal.reason : downloadCancelled();
    };
    const progress = (phase: AttachmentDownloadPhase, bytes?: AttachmentTransferBytes) => {
      assertNotCancelled();
      if (bytes) this.deps.progress(requestId, phase, bytes);
      else this.deps.progress(requestId, phase);
    };
    try {
      const scanners = this.deps.scanners().filter((item) => item.enabled && item.scanner);
      if (scanners.length > 1)
        throw new UserFacingError(
          'More than one antivirus extension is enabled. Enable one scanner before downloading.'
        );
      const scanner = scanners[0];
      progress('downloading');
      const assertCurrent = async () => {
        assertNotCancelled();
        if (scanner && (scanned || notScanned)) {
          this.assertCurrentScanner(scanner.id);
          if (scanned) await scanned.assertCurrent();
          else await missingSetup!.assertCurrent();
          this.assertCurrentScanner(scanner.id);
        } else if (this.scanningRequired()) {
          throw new UserFacingError(
            'Antivirus scanning was enabled. Retry the download to scan this attachment.'
          );
        }
        assertNotCancelled();
      };
      if (scanner) {
        if (!scanner.active || !scanner.granted) {
          if (options.allowSecurityPrompt !== false) await this.deps.openSetup(scanner.id);
          throw new UserFacingError(
            scanner.granted
              ? 'The antivirus extension could not be loaded, so attachments cannot be scanned. Reinstall it, or turn it off to read attachments without scanning. Download blocked.'
              : 'The antivirus extension does not have permission to scan attachments. Download blocked.'
          );
        }
        missingSetup = this.deps.checkSetup
          ? await waitForAbortableOperation(this.deps.checkSetup(scanner.id, accountId), signal)
          : undefined;
        this.assertCurrentScanner(scanner.id);
        if (missingSetup) {
          // Background readers must not create a prompt after a setup change
          // between their preflight and this authoritative security check.
          if (options.allowSecurityPrompt === false)
            throw new UserFacingError('Attachment scanning needs attention. Explicit approval is required to read this file without scanning.');
          // Revalidate before remembering a warning choice as well as before
          // consuming bytes: a stale popup must never create durable consent.
          const verifyMissingSetup = async () => {
            assertNotCancelled();
            this.assertCurrentScanner(scanner.id);
            await waitForAbortableOperation(missingSetup!.assertCurrent(), signal);
            this.assertCurrentScanner(scanner.id);
            assertNotCancelled();
          };
          await verifyMissingSetup();
          if (!this.deps.confirmUnscanned) {
            await this.deps.openSetup(scanner.id);
            throw new UserFacingError(
              'Set up antivirus scanning and allow this account before downloading attachments.'
            );
          }
          const approvalWait = (waiting: boolean) => { try { options.onApprovalWait?.(waiting); } catch {} };
          let choice: 'continue' | 'setup' | 'cancel';
          approvalWait(true);
          try {
            choice = await waitForAbortableOperation(
              this.deps.confirmUnscanned(
                { messageId, accountId, filename, action },
                signal,
                verifyMissingSetup
              ),
              signal
            );
          } finally { approvalWait(false); }
          assertNotCancelled();
          if (choice === 'setup') await this.deps.openSetup(scanner.id);
          if (choice !== 'continue') throw downloadCancelled();
          // Choosing Continue grants only this action. It cannot survive scanner,
          // account or configuration changes while the warning was displayed.
          notScanned = true;
        } else {
          // Derived/decrypted content has no MIME receipt. Never upload it just
          // to authorize an operation that the configured scanner cannot cover.
          // Every caller passes fixed words (the calendar import's, OpenPGP's).
          if (unscannableReason) throw new UserFacingError(unscannableReason);
          const scanOptions = { signal, onProgress: progress };
          scanned = await (options.scan
            ? options.scan(scanner.id, messageId, accountId, filename, scanOptions)
            : this.deps.scan(scanner.id, messageId, accountId, filename, scanOptions));
        }
        await assertCurrent();
      }
      const result = await consume({
        signal,
        content: scanned,
        extensionId: scanner?.id,
        notScanned,
        assertCurrent,
        assertNotCancelled,
        progress,
        retainContent: () => {
          retain = true;
        },
      });
      assertNotCancelled();
      completed = true;
      return result;
    } catch (error) {
      // Preserve the host's timeout reason when the scanner returns a generic cancellation.
      assertNotCancelled();
      throw error;
    } finally {
      clearTimeout(timer);
      if (!retain || !completed) scanned?.dispose();
      this.requests.delete(requestId);
    }
  }
}

export interface AttachmentDownloadDependencies extends AttachmentOperationDependencies {
  resolveLegacy(messageId: string, filename: string, accountId: string): Promise<string>;
  readLegacy?(sourcePath: string, signal: AbortSignal): Promise<Buffer>;
  chooseSavePath(filename: string): Promise<string | null>;
  releaseSavePath?(filePath: string): void;
  writeContent(
    filePath: string,
    content: Buffer,
    signal: AbortSignal,
    beforeCommit: () => Promise<void>
  ): Promise<void>;
  copyLegacy(sourcePath: string, filePath: string): Promise<void>;
}

/** The trusted host decides whether bytes may leave the attachment cache. */
export class AttachmentDownloadProtection {
  readonly operations: AttachmentOperationProtection;

  constructor(
    private deps: AttachmentDownloadDependencies,
    operations?: AttachmentOperationProtection
  ) {
    this.operations = operations ?? new AttachmentOperationProtection(deps);
  }

  cancel(requestId: string): boolean {
    return this.operations.cancel(requestId);
  }

  async download(
    messageId: string,
    accountId: string,
    filename: string,
    requestId?: string,
    onUnscanned?: () => void
  ): Promise<string | null> {
    return this.operations.run(
      messageId,
      accountId,
      filename,
      async (operation) => {
        if (operation.notScanned) onUnscanned?.();
        const { signal, content: scanned, assertCurrent, assertNotCancelled, progress } = operation;
        const legacyPath = scanned
          ? undefined
          : await this.deps.resolveLegacy(messageId, filename, accountId);
        let unscanned: Buffer | undefined;
        let destination: string | null = null;
        try {
          assertNotCancelled();
          if (operation.notScanned) {
            await assertCurrent();
            if (!this.deps.readLegacy || !legacyPath)
              throw new UserFacingError('The attachment could not be saved.');
            unscanned = await this.deps.readLegacy(legacyPath, signal);
            await assertCurrent();
          }
          // A destination is chosen only after scanning or explicit warning acceptance.
          const selectedPath = this.deps.chooseSavePath(filename);
          // A cancelled native dialog or async Downloads lookup can finish later.
          // Release its reservation even when cancellation won the await race.
          void selectedPath.then(selected => {
            if (signal.aborted && selected) this.deps.releaseSavePath?.(selected);
          }, () => {});
          destination = await waitForAbortableOperation(selectedPath, signal);
          assertNotCancelled();
          if (!destination) return null;
          await assertCurrent();
          progress('saving');
          if (scanned || unscanned)
            await this.deps.writeContent(
              destination,
              (scanned?.content ?? unscanned)!,
              signal,
              assertCurrent
            );
          else if (legacyPath) await this.deps.copyLegacy(legacyPath, destination);
          return destination;
        } finally {
          if (destination) this.deps.releaseSavePath?.(destination);
          unscanned?.fill(0);
        }
      },
      requestId,
      undefined,
      'download'
    );
  }
}

let attachmentOperations: AttachmentOperationProtection | undefined;
export function getAttachmentOperationProtection(): AttachmentOperationProtection | undefined {
  return attachmentOperations;
}
export function setAttachmentOperationProtection(value: AttachmentOperationProtection): void {
  attachmentOperations = value;
}

/** Bound local warning-approved snapshots without buffering a growing file unboundedly. */
export async function readUnscannedAttachment(
  filePath: string,
  signal: AbortSignal,
  maxBytes: number
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    const stream = createReadStream(filePath, { highWaterMark: 256 * 1024, signal });
    for await (const chunk of stream) {
      const bytes = chunk as Buffer;
      size += bytes.length;
      if (size > maxBytes) {
        bytes.fill(0);
        throw new UserFacingError('Attachment is too large to open or save without scanning.', { code: FAILURE_CODES.ATTACHMENT_SIZE_LIMIT });
      }
      chunks.push(bytes);
    }
    signal.throwIfAborted();
    return Buffer.concat(chunks, size);
  } finally {
    for (const chunk of chunks) chunk.fill(0);
  }
}

/** Never truncate an existing destination for a cancelled or revoked scan. */
export async function writeProtectedAttachment(
  destination: string,
  content: Buffer,
  signal: AbortSignal,
  beforeCommit: () => Promise<void>,
  exclusive = false
): Promise<void> {
  const temporary = path.join(path.dirname(destination), `.inbox-download-${randomUUID()}.partial`);
  try {
    await fs.writeFile(temporary, content, { mode: 0o600, flag: 'wx', signal });
    // Marked BEFORE the commit, so the file never appears under its real name
    // unmarked. The mark lives on the file itself (macOS xattr on the inode,
    // NTFS stream on the file record), so the rename or hard link keeps it.
    await markDownloadedFromInternet(temporary);
    await beforeCommit();
    signal.throwIfAborted();
    if (exclusive) await fs.link(temporary, destination); // Atomic no-overwrite commit for automatic Downloads.
    else await fs.rename(temporary, destination);
  } finally {
    await fs.unlink(temporary).catch((error) => {
      if (error?.code !== 'ENOENT') throw error;
    });
  }
}
