/**
 * The original message: its source as the mail server holds it, for "Show
 * original", and the .eml file "Download message" saves.
 *
 * The window used to build the .eml itself, from the few fields it had: the
 * blank line after the headers was missing, so other mail programs opened it
 * empty, the attachments were left out and the Message-ID was invented. Only
 * the real source, byte for byte, is a copy of the message.
 *
 * An .eml carries the message's attachments, so it must not be a way around
 * the checks an attachment passes on its own: with a scanner in use, the bytes
 * of every file inside it are scanned first (`scanMessageSource`). The file is
 * written, and marked as downloaded from the internet, by the attachments' own
 * writer.
 */
import { createHash } from 'node:crypto';

import { FAILURE_CODES, readSourceFiles, safeAttachmentFilename, UserFacingError, waitForAbortableOperation } from '@sarvinbox/core';

import { requireTargetAccountId, resolveNamedOrActiveAccountTarget } from './account-target';
import type {
  AttachmentOperationDependencies,
  AttachmentOperationProtection,
  ProtectedDownloadContent,
  writeProtectedAttachment,
} from './attachment-download-protection';

/** What both actions say when the account is not connected: only the server has the original. */
export const MESSAGE_SOURCE_OFFLINE_MESSAGE =
  'The original message is kept on the mail server, and this account is not connected right now. Connect to the internet and try again.';

/** For a row the server has not given a number yet (just moved, or never sent). */
export const MESSAGE_NOT_ON_SERVER_MESSAGE = 'This message is not on the mail server yet. Try again in a moment.';

/** For a row sync has removed meanwhile. */
export const MESSAGE_GONE_MESSAGE = 'This message is no longer in this mailbox.';

/** For a message holding something nobody can say the bytes of, or more files than one download may scan. */
export const MESSAGE_NOT_SCANNABLE_MESSAGE =
  'Download blocked: this message carries a file that could not be scanned. Save its attachments one at a time instead.';

/** The sentence an encrypted attachment gets on its own: a scanner would only see ciphertext. */
export const MESSAGE_ENCRYPTED_NOT_SCANNABLE_MESSAGE = 'Download blocked: encrypted OpenPGP attachments cannot be scanned.';

/**
 * Files one message may have scanned. Their verdicts are kept until the message
 * is written, and the scanner keeps 100 of them for the whole app.
 */
export const MAX_FILES_TO_SCAN = 80;

/** Longest subject used in a file name: room for a folder's own path on Windows. */
const MAX_NAME_CHARS = 100;

/**
 * The name offered for a saved message: its subject, in any language, without
 * what a path or a file name may not hold (`safeAttachmentFilename` cleans the
 * rest). A slash or colon in a subject is text, not a folder or a drive.
 */
export function messageFileName(subject: string | null | undefined): string {
  const readable = (subject ?? '').replace(/\p{C}/gu, ' ').replace(/[\\/:]/g, '_').trim();
  const stem = Array.from(readable).slice(0, MAX_NAME_CHARS).join('').replace(/[. ]+$/, '');
  return safeAttachmentFilename(`${stem || 'message'}.eml`, 'message.eml');
}

/**
 * One message's source from the account that owns it, as the text the sync
 * engine hands out: one character per byte (latin1). Fails with a sentence for
 * the user when it cannot be had now.
 */
export async function loadMessageSource(emailId: string, accountId?: string): Promise<{ source: string; subject: string | null; encrypted: boolean }> {
  const { storage, syncEngine } = await resolveNamedOrActiveAccountTarget(accountId);
  const email = await storage.getEmail(emailId);
  if (!email) throw new UserFacingError(MESSAGE_GONE_MESSAGE);
  if (!email.uid) throw new UserFacingError(MESSAGE_NOT_ON_SERVER_MESSAGE);
  const folder = await storage.getFolder(email.folderId);
  if (!folder) throw new UserFacingError(MESSAGE_NOT_ON_SERVER_MESSAGE);
  if (!syncEngine?.isConnected()) {
    throw new UserFacingError(MESSAGE_SOURCE_OFFLINE_MESSAGE, { code: FAILURE_CODES.NETWORK_UNREACHABLE });
  }
  const source = await syncEngine.getRawSource(emailId, folder.path, email.uid).catch((error: unknown) => {
    // The connection was lost while the message was on its way: say that, not
    // that the message could not be loaded.
    if (syncEngine.isConnected()) throw error;
    throw new UserFacingError(MESSAGE_SOURCE_OFFLINE_MESSAGE, { code: FAILURE_CODES.NETWORK_UNREACHABLE });
  });
  return {
    source,
    subject: email.subject ?? null,
    encrypted: email.pgpStatus === 'encrypted',
  };
}

type MessageScan = AttachmentOperationDependencies['scan'];
type ScanOptions = Parameters<MessageScan>[4];
/** One attachment's scan, of bytes we already hold. */
type ScanFile = (
  extensionId: string, messageId: string, accountId: string, filename: string, options: ScanOptions & { content: Buffer },
) => Promise<ProtectedDownloadContent>;

/**
 * The scan of a whole message, in the shape of one attachment's scan: the bytes
 * of every file inside go through `scanFile`, and the answer is the message's
 * own bytes, good for as long as every one of those verdicts is. A message whose
 * files cannot be told for certain, or that is encrypted, is not saved. The
 * message's own words are not sent: scanning text needs a consent of its own.
 */
export function scanMessageSource(content: Buffer, scanFile: ScanFile, encrypted = false): MessageScan {
  return async (extensionId, messageId, accountId, _filename, options): Promise<ProtectedDownloadContent> => {
    const found = await readSourceFiles(content).catch(() => { throw new UserFacingError(MESSAGE_NOT_SCANNABLE_MESSAGE); });
    if (found.encrypted || (encrypted && found.files.length > 0)) throw new UserFacingError(MESSAGE_ENCRYPTED_NOT_SCANNABLE_MESSAGE);
    // The same logo in ten signatures is one file.
    const files = new Map(found.files.map((file) => [createHash('sha256').update(file.content).digest('hex'), file]));
    if (found.unreadable || files.size > MAX_FILES_TO_SCAN) throw new UserFacingError(MESSAGE_NOT_SCANNABLE_MESSAGE);
    const verdicts: ProtectedDownloadContent[] = [];
    const dispose = () => { for (const verdict of verdicts) verdict.dispose(); };
    try {
      for (const file of files.values()) {
        verdicts.push(await scanFile(extensionId, messageId, accountId, file.name, { ...options, content: file.content }));
      }
    } catch (error) {
      dispose();
      throw error;
    }
    return { content, assertCurrent: async () => { for (const verdict of verdicts) await verdict.assertCurrent(); }, dispose };
  };
}

export interface MessageSaveDependencies {
  operations: Pick<AttachmentOperationProtection, 'run'>;
  scanFile: ScanFile;
  /** The save dialog; null when it was dismissed. */
  chooseSavePath(filename: string): Promise<string | null>;
  writeContent: typeof writeProtectedAttachment;
}

/**
 * Save one message as an .eml file the user picks the place for. Null when the
 * dialog was dismissed. `notScanned` when the user went on without a scan.
 */
export async function saveMessageSource(
  deps: MessageSaveDependencies,
  emailId: string,
  accountId?: string,
): Promise<{ filePath: string; notScanned: boolean } | null> {
  const owner = requireTargetAccountId(accountId);
  const { source, subject, encrypted } = await loadMessageSource(emailId, owner);
  // Bytes, not text: written as text, every byte above 0x7F would become two.
  const content = Buffer.from(source, 'latin1');
  const filename = messageFileName(subject);
  return deps.operations.run(emailId, owner, filename, async (operation) => {
    const filePath = await waitForAbortableOperation(deps.chooseSavePath(filename), operation.signal);
    if (!filePath) return null;
    await operation.assertCurrent();
    await deps.writeContent(filePath, content, operation.signal, operation.assertCurrent);
    return { filePath, notScanned: operation.notScanned };
  }, undefined, undefined, 'download', { scan: scanMessageSource(content, deps.scanFile, encrypted) });
}
