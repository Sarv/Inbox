/**
 * Values of the core DB (`registry_meta`) that more than one module reads, and
 * that recovery reads from a file the app does not have open.
 */

/** Accounts the user removed, so that no snapshot, seed or restored backup brings one back. */
export const REMOVED_ACCOUNTS_META_KEY = 'removed_account_ids';
/** The account that owns the legacy `sarvinbox.db`. */
export const PRIMARY_ACCOUNT_META_KEY = 'primary_account_id';
/**
 * Mailbox files whose account may be missing from the list only because the list
 * was lost: after a restore from a backup, or a new start without one. The sweep
 * of leftover files leaves them alone.
 */
export const KEPT_MAILBOXES_META_KEY = 'kept_mailbox_files';

/** With a mailbox file's name: the salt the file had when the app's key last opened it. */
export const MAILBOX_OPENED_META_PREFIX = 'mailbox_opened:';
/** With an account id: the damaged mailbox files that were set aside for it. */
export const MAILBOX_ASIDE_META_PREFIX = 'mailbox_set_aside:';
/** The damaged files the user asked to replace, moved at the next start. */
export const MAILBOX_REPLACE_META_KEY = 'mailbox_replace_requests';

/** A stored list of texts. One that is missing or not a list is empty. */
export function parseTextList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string' && entry !== '') : [];
  } catch {
    return [];
  }
}
