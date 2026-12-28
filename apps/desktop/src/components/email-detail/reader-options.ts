import { classifyFolder, type ClassifiableFolder } from '../../config/folder-mapping';

/** Shared reader behavior for a cited conversation outside the mailbox list. */
export interface EmailReaderOptions {
  onBack?: () => void;
  /** Use the loaded, owning thread and prevent navigation into an unrelated inbox. */
  threadOnly?: boolean;
  /** Review previews can preserve unread state; normal readers mark opened mail read. */
  autoMarkRead?: boolean;
  /** One-shot, account-bound navigation intent; uses the normal inline composer. */
  replyAllRequest?: { id: number; accountId: string; emailId: string };
}
export function readerCurrentUserEmail(input: {
  threadOnly?: boolean;
  threadAccountId: string | null;
  accounts: ReadonlyArray<{ id: string; email: string }>;
  fallback: string;
}): string {
  return input.threadOnly
    ? input.accounts.find(account => account.id === input.threadAccountId)?.email || input.fallback
    : input.fallback;
}

/**
 * Whether the reader acts on mail in Spam. The folder on screen says so; where
 * the list is of no single folder (a search in all mail, a cited conversation)
 * the open mail's own folder does. `tags` are that mail's. For Trash, whose
 * Delete cannot be undone, buttons and action share one rule: `isOpenInTrash`.
 */
export function readerIsInSpam(input: {
  threadOnly?: boolean;
  /** A search is showing: `selectedFolder` is where it looked, none for all mail. */
  searching?: boolean;
  tags?: string | null;
  selectedFolder: ClassifiableFolder | null | undefined;
  /** This account's folders, for one whose role only the server names ("Werbung"). */
  folders?: readonly ClassifiableFolder[];
}): boolean {
  if (input.threadOnly || (input.searching && !input.selectedFolder)) {
    return (input.tags || '').split('|').filter(Boolean)
      .some(path => classifyFolder(input.folders?.find(folder => folder.path === path) ?? { path }) === 'spam');
  }
  const path = input.selectedFolder?.path.toLowerCase() || '';
  return path.includes('spam') || path.includes('junk') || input.selectedFolder?.specialUse === '\\Junk';
}
