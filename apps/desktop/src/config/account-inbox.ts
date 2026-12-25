/**
 * Whether a folder is the account's Inbox: the one the server marks, or the one
 * named INBOX, which IMAP reserves in any spelling (RFC 9051, 5.1). Not a folder
 * that only looks like it, such as "Archive/Inbox" (`isInboxFolder` sorts by
 * name and says yes to those).
 *
 * Pure: the main process imports it too.
 */
export function isAccountInbox(folder: { path?: string | null; specialUse?: string | null }): boolean {
  return folder.specialUse === '\\Inbox' || (folder.path ?? '').toLowerCase() === 'inbox';
}

/** What "Don't sync" for the Inbox is refused with. */
export const INBOX_ALWAYS_SYNCS_MESSAGE = 'The Inbox always syncs. Choose “Headers only” to download less.';
