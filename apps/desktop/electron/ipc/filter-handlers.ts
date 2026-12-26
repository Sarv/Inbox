/**
 * Filter IPC Handlers
 *
 * CRUD for user-defined inbox filter rules (filters:*). Rules are evaluated at
 * ingest in the core message-processor; these handlers just manage the records.
 * Each account has its own: every channel takes the account last, and one that
 * is named but not available is refused, never replaced by the one on screen.
 *
 * A failure answers with a fixed sentence per channel (`ipcFailure`), never
 * the caught error's message (CASA 6.2.1): a storage error can name the
 * database's tables or the file it lives in.
 */

import {
  classifyFolder, computeFilterActionResult, createLogger, errorDiagnostic, FAILURE_CODES, hasTag,
  type ActionHooks, type FilterCondition, type FilterRule, type FilterRuleInput, type FolderRecord,
} from '@sarvinbox/core';
import { ipcMain } from 'electron';

import { resolveNamedOrActiveAccountTarget } from '../services/account-target';
import { emailsMatchingRule, pagesMatchingRule } from '../services/filter-matching';
import { stillBeingMoved } from '../services/held-mail-change';
import { refileGroup, serverTargets, type BulkItem, type RefileStorage } from '../services/refile-messages';
import { ipcFailure } from '../utils/ipc-failure';

const log = createLogger('filter-handlers');

/** Part of the mail is as it was. The filter can be applied again: what it already did, it does not do twice. */
export const SOME_NOT_FILTERED_MESSAGE = 'Some emails could not be changed and were left as they were. To try again, edit the filter and apply it to existing emails once more.';

/** Answer to a count that a newer one has stopped. The page does not show it: it waits for the newer one. */
const COUNT_REPLACED_MESSAGE = 'This count was replaced by a newer one.';

type Account = Awaited<ReturnType<typeof resolveNamedOrActiveAccountTarget>>;
type Engine = NonNullable<Account['syncEngine']>;

/** The server move of a group: the one its folder's role has a command for, else a plain move there. */
function moveOnServer(engine: Engine, sourcePath: string, dest: FolderRecord, uids: number[], ids: string[], hooks: ActionHooks): Promise<unknown> {
  switch (classifyFolder(dest)) {
    case 'spam': return engine.bulkMoveToSpam(sourcePath, uids, ids, hooks);
    case 'trash': return engine.bulkMoveToTrash(sourcePath, uids, ids, hooks);
    case 'archive': return engine.bulkArchive(sourcePath, uids, ids, hooks);
    default: return engine.bulkMove(sourcePath, uids, dest.path, ids, hooks);
  }
}

/** Emails of one folder that a rule sends the same way. */
interface FilteredGroup { source: FolderRecord; dest: FolderRecord | null; read: boolean; star: boolean; items: BulkItem[] }

/**
 * Apply one rule to stored emails ("apply to existing"), the way it acts on
 * arriving mail: flags first, while the server's number still names the message
 * here, then the ONE move it ends up making. Every server change goes to the
 * durable queue, connected or not. Whatever could not be stored there is put
 * back and counted as failed, so the list never shows what the server will undo.
 */
async function applyRuleToExistingEmails({ storage, syncEngine: engine }: Account, rule: FilterRule, tally: { count: number; failed: number }): Promise<void> {
  const folders = await storage.getFolders();
  const folderById = new Map(folders.map((folder) => [folder.id, folder]));
  const moves = storage as unknown as RefileStorage;

  const applyGroup = async ({ source, dest, read, star, items }: FilteredGroup, tagsById: Map<string, string>) => {
    const { uids, ids: targetIds } = serverTargets(items);
    if (uids.length > 0 && (read || star || dest) && !engine) throw new Error('the account has no mail queue yet');
    // A refused flag is taken back: the user is told that these were left as they were.
    const hooks: ActionHooks = { takesBack: true };
    const flags = uids.length === 0 ? [] : [...(read ? [engine!.bulkMarkAsRead(source.path, uids, targetIds, hooks)] : []), ...(star ? [engine!.bulkStar(source.path, uids, targetIds, hooks)] : [])];
    if ((await Promise.all(flags)).includes('failed')) throw new Error('the flags were not accepted');
    if (dest) {
      const outcome = await refileGroup(moves, items, dest,
        (movedUids, ids, moveHooks) => moveOnServer(engine!, source.path, dest, movedUids, ids, moveHooks), { tagsOf: (_tags, item) => tagsById.get(item.id)! });
      if (outcome === 'failed') throw new Error('the move was not accepted');
      return;
    }
    await storage.bulkUpdateTags(items.map((item) => ({ id: item.id, tags: tagsById.get(item.id)! })));
  };

  // Asked for here, so it also runs for a filter that is switched off for new mail.
  for await (const emails of pagesMatchingRule(storage, rule)) {
    const groups = new Map<string, FilteredGroup>();
    const tagsById = new Map<string, string>();
    const notNow = await stillBeingMoved(storage, emails);
    for (const email of emails) {
      const result = computeFilterActionResult(email, rule.actions, folders);
      if (!result.changed) { tally.count += 1; continue; }
      if (result.folderId !== email.folderId && notNow.has(email.id)) { tally.failed += 1; continue; }
      const adds = (tag: string) => hasTag(result.tags, tag) && !hasTag(email.tags, tag);
      const source = folderById.get(email.folderId)!;
      const dest = result.folderId === email.folderId ? null : folderById.get(result.folderId)!;
      const [read, star] = [adds('read'), adds('starred')];
      const key = JSON.stringify([source.id, dest?.id, read, star]);
      if (!groups.has(key)) groups.set(key, { source, dest, read, star, items: [] });
      groups.get(key)!.items.push({ id: email.id, uid: email.uid, folderId: source.id, folderPath: source.path, email });
      tagsById.set(email.id, result.tags);
    }
    for (const group of groups.values()) {
      try {
        await applyGroup(group, tagsById);
        tally.count += group.items.length;
      } catch (error) {
        tally.failed += group.items.length;
        log.warn(`apply to existing: ${group.items.length} email(s) left as they were:`, errorDiagnostic(error));
      }
    }
  }
}

export function registerFilterHandlers(): void {
  ipcMain.handle('filters:list', async (_event, accountId?: string) => {
    try {
      const { storage } = await resolveNamedOrActiveAccountTarget(accountId);
      return { success: true, data: await storage.getFilterRules() };
    } catch (error) {
      return ipcFailure('filters:list', error, 'Could not load your filters.');
    }
  });

  ipcMain.handle('filters:create', async (_event, input: FilterRuleInput, accountId?: string) => {
    try {
      const { storage } = await resolveNamedOrActiveAccountTarget(accountId);
      return { success: true, data: await storage.createFilterRule(input) };
    } catch (error) {
      return ipcFailure('filters:create', error, 'Could not save the filter.');
    }
  });

  ipcMain.handle('filters:update', async (_event, id: string, updates: Partial<FilterRuleInput>, accountId?: string) => {
    try {
      const { storage } = await resolveNamedOrActiveAccountTarget(accountId);
      const rule = await storage.updateFilterRule(id, updates);
      if (!rule) return { success: false, error: 'Filter rule not found' };
      return { success: true, data: rule };
    } catch (error) {
      return ipcFailure('filters:update', error, 'Could not save the filter.');
    }
  });

  ipcMain.handle('filters:delete', async (_event, id: string, accountId?: string) => {
    try {
      const { storage } = await resolveNamedOrActiveAccountTarget(accountId);
      await storage.deleteFilterRule(id);
      return { success: true };
    } catch (error) {
      return ipcFailure('filters:delete', error, 'Could not delete the filter.');
    }
  });

  ipcMain.handle('filters:reorder', async (_event, orderedIds: string[], accountId?: string) => {
    try {
      const { storage } = await resolveNamedOrActiveAccountTarget(accountId);
      await storage.reorderFilterRules(orderedIds);
      return { success: true };
    } catch (error) {
      return ipcFailure('filters:reorder', error, 'Could not save the new order of your filters.');
    }
  });

  /** The count that is running. One at a time: the page asks again after every pause in typing, and only the last answer is shown. */
  let counting: AbortController | null = null;
  ipcMain.handle('filters:countMatches', async (_event, rule: { matchType: 'all' | 'any'; conditions: FilterCondition[] }, accountId?: string) => {
    counting?.abort();
    const { signal } = (counting = new AbortController());
    try {
      const { storage } = await resolveNamedOrActiveAccountTarget(accountId);
      return { success: true, data: { count: (await emailsMatchingRule(storage, rule, { signal })).length } };
    } catch (error) {
      if (signal.aborted) return { success: false, error: COUNT_REPLACED_MESSAGE, code: FAILURE_CODES.CANCELLED };
      return ipcFailure('filters:countMatches', error, 'Could not count the emails this filter matches.');
    }
  });

  ipcMain.handle('filters:applyToExisting', async (_event, id: string, accountId?: string) => {
    const tally = { count: 0, failed: 0 };
    try {
      const account = await resolveNamedOrActiveAccountTarget(accountId);
      const { storage } = account;
      const rule = (await storage.getFilterRules()).find((r) => r.id === id);
      if (!rule) return { success: false, error: 'Filter not found' };
      try {
        await applyRuleToExistingEmails(account, rule, tally);
      } finally {
        // Mail changed folder and read state, also when the run broke off.
        await storage.recalculateFolderCounts().catch((error: unknown) => log.warn('folder recount after a filter failed:', errorDiagnostic(error)));
      }
      if (tally.failed > 0) return { success: false, error: SOME_NOT_FILTERED_MESSAGE, data: tally };
      return { success: true, data: tally };
    } catch (error) {
      // What was done before it broke off stays done, and is said.
      const started = tally.count + tally.failed > 0;
      return ipcFailure('filters:applyToExisting', error, started ? SOME_NOT_FILTERED_MESSAGE : 'Could not apply the filter to existing emails.', started ? { data: tally } : {});
    }
  });
}
