import { buildImapSearchCriteria, hasServerSearchableCriteria, waitForAbortableOperation, type ParsedSearchQuery } from '@sarvinbox/core';

import { requireAccountStorage } from './account-target';
import { ensureAssistantMailboxConnection } from './assistant-mailbox-download';

export interface AssistantServerSearchResult {
  /** Emails on the server that match, downloaded or not. */
  matched: number;
  /** How many of them this search downloaded (headers; a body is fetched when read). */
  downloaded: number;
  /** The newest matches, as local email ids, newest first. */
  emailIds: string[];
}

/**
 * Search one folder on the mail server for the Inbox Agent, through the same
 * engine search the search box uses: matches this computer does not have are
 * downloaded, so every other tool can then read them. Null when the server
 * refused or could not run the search, which is never "no matches"; throws when
 * the account cannot connect.
 */
export async function searchAssistantServer(accountId: string, folderPath: string, query: ParsedSearchQuery,
  options: { limit: number; signal?: AbortSignal }): Promise<AssistantServerSearchResult | null> {
  const criteria = buildImapSearchCriteria(query);
  // Without a term the server would be asked for the whole folder.
  if (!hasServerSearchableCriteria(criteria)) throw new Error('A server search needs something to search for.');
  const { storage, syncEngine } = await ensureAssistantMailboxConnection(accountId, options.signal);
  const search = syncEngine.serverSearch(folderPath, criteria, { maxFetch: options.limit, withUids: true });
  const found = await (options.signal ? waitForAbortableOperation(search, options.signal) : search);
  if (await requireAccountStorage(accountId) !== storage) throw new Error('The source account changed during the search.');
  if (!found) return null;
  const folder = await storage.getFolderByPath(folderPath);
  const ids = new Map(folder && found.uids?.length ? (await storage.getEmailUidsInFolder(folder.id)).map(row => [row.uid, row.id]) : []);
  return { matched: found.matched, downloaded: found.inserted, emailIds: (found.uids ?? []).flatMap(uid => ids.get(uid) ?? []) };
}
