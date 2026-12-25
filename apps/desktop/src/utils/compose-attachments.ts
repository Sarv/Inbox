import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';

import { parseAttachments } from '../components/email-detail/utils';
import type { AttachmentFile } from '../components/useCompose';

import { openEncryptedMessage } from './encrypted-message';
import { isOptimisticSentId, type JustSent } from './optimistic-sent';

const log = createLogger('ComposeAttachments');

/** A composer attachment as `drafts.save` takes it: name, base64 bytes, type. */
export interface DraftAttachmentPayload {
  filename: string;
  content: string;
  contentType?: string;
}

export const nameOfAttachment = (file: AttachmentFile) => file.filename || file.name || 'attachment';

/** A pasted picture as a composer file. Rejects when it cannot be read. */
export async function pictureAttachment(file: File): Promise<AttachmentFile & { filename: string }> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('Unreadable file'));
    reader.readAsDataURL(file);
  });
  return {
    filename: file.name || 'picture.png',
    content: dataUrl.slice(dataUrl.indexOf(',') + 1),
    contentType: file.type,
    encoding: 'base64',
    size: file.size,
    type: 'attachment',
  };
}

/** `name`, or "name-2" where a file has it already: every pasted screenshot is called image.png. */
export function freeName(name: string, files: AttachmentFile[]): string {
  const taken = new Set(files.map(nameOfAttachment));
  const dot = name.lastIndexOf('.');
  const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  let free = name;
  for (let n = 2; taken.has(free); n += 1) free = `${stem}-${n}${extension}`;
  return free;
}

/**
 * The composer's files as a draft saves them. A file whose bytes never loaded
 * (no `content`) is left out — it has nothing to store.
 */
export function toDraftAttachments(files: AttachmentFile[] | undefined): DraftAttachmentPayload[] {
  return (files ?? [])
    .filter((file) => typeof file.content === 'string')
    .map((file) => ({
      filename: nameOfAttachment(file),
      content: file.content as string,
      ...(file.contentType ? { contentType: file.contentType } : {}),
    }));
}

/**
 * A fingerprint of the attached files, for change detection: adding or
 * removing one is an edit worth saving, like typing is.
 */
export function attachmentsKey(files: AttachmentFile[] | undefined): string {
  return (files ?? []).map((file) => `${nameOfAttachment(file)}:${file.size}`).join('\u0001');
}

/** The mail whose attachments are wanted: a received message or a saved draft. */
export interface AttachmentSource extends JustSent {
  id: string;
  hasAttachments?: boolean;
  attachmentNames?: string | null;
  attachmentSizes?: string | null;
  accountId?: string;
  pgpStatus?: string | null;
}

/**
 * Fetch every attachment of `email` as composer files — what a forward starts
 * with, and what a draft reopened from Drafts gets back. A file that fails to
 * load is skipped rather than failing the rest.
 */
export async function loadEmailAttachments(email: AttachmentSource, options: { requireAll?: boolean } = {}): Promise<AttachmentFile[]> {
  const declared = parseAttachments(email.attachmentNames, email.attachmentSizes);
  const loaded = await Promise.all(
    declared.map(async ({ name }): Promise<AttachmentFile | null> => {
      try {
        const result = await window.electronAPI.emails.getAttachmentBase64(email.id, name, email.accountId);
        if (!result.success || typeof result.base64 !== 'string') {
          if (options.requireAll) throw new Error(`Could not load attachment ${name}`);
          return null;
        }
        // No type: the mail is built with the one its name says, and a type given
        // here wins over it. Every forwarded PDF arrived as unknown data.
        return {
          filename: name,
          content: result.base64,
          encoding: 'base64',
          size: Math.floor(result.base64.length * 0.75) - (result.base64.endsWith('==') ? 2 : result.base64.endsWith('=') ? 1 : 0),
          type: 'attachment',
        };
      } catch (err) {
        if (options.requireAll) throw err;
        // The email id, not the file name: a name is the sender's (or the
        // user's) words, and the error is described by what it was.
        log.error(`failed to load an attachment of email ${email.id}`, errorDiagnostic(err));
        return null;
      }
    }),
  );
  return loaded.filter((file): file is AttachmentFile => file !== null);
}

/** A new forward carries every declared original file; a missing file blocks it.
 * Header-only sources first load their own authoritative attachment metadata.
 * The files of an encrypted original are inside it: its row knows only the
 * sealed part, which nobody else can open. A message sent a moment ago has them
 * on its row, and main has none to ask for. */
export async function loadForwardAttachments(source: AttachmentSource): Promise<AttachmentFile[]> {
  if (isOptimisticSentId(source.id)) {
    // Not known is not none: the row of an encrypted one does not say that it had files.
    if (!source.sentFiles) throw new Error('The files of a message just sent are not known');
    return [...source.sentFiles];
  }
  if (source.pgpStatus === 'encrypted') {
    const opened = await openEncryptedMessage(source);
    if (!opened.ok) throw new Error('The encrypted original could not be opened');
    return opened.files;
  }
  let email = source;
  if (source.hasAttachments && parseAttachments(source.attachmentNames, source.attachmentSizes).length === 0) {
    const result = await window.electronAPI.emails.fetchBody(source.id, source.accountId);
    if (!result.success || !result.data) throw new Error('Could not load forwarded attachment metadata');
    email = { ...source, ...result.data, accountId: source.accountId };
    if (email.hasAttachments && parseAttachments(email.attachmentNames, email.attachmentSizes).length === 0) {
      throw new Error('Forwarded attachment metadata is unavailable');
    }
  }
  return loadEmailAttachments(email, { requireAll: true });
}
