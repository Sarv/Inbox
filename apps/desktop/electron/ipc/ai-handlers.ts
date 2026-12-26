/**
 * AI Box IPC Handlers
 *
 * Handles AI categorization, thread summaries, and AI search operations.
 */

import {
  failureCause,
  folderLogLabel,
  accountLogLabel,
  conversationSenders,
  createLogger,
  errorDiagnostic,
  messageIdForLog,
  setFieldNamesForLog,
  type FirstSplitClearAllResult,
  type FirstSplitClearCounts,
  type FirstSplitGetResult,
  type FirstSplitSaveRequest,
  type FolderRecord,
  type SearchRange,
  UserFacingError,
} from '@sarvinbox/core';
import { processingBreakdown, type SQLiteStorage } from '@sarvinbox/storage-node';
import { ipcMain } from 'electron';

import { openAccountStorages, requireAccountStorage, requireNamedOrActiveStorage } from '../services/account-target';
import { readRegistryAccounts } from '../services/accounts-registry';
import { getAutoBacklogCap, setAutoBacklogCap } from '../services/ai-backlog-cap';
import { abortAiProviderFetch, proxyAiProviderFetch, type AiProviderFetchRequest } from '../services/ai-provider-proxy';
import { listAiSecretIds, setAiSecret, deleteAiSecret, revertAiSecret, isSecureStorageAvailable } from '../services/ai-secret-store';
import { setAIProviderConfigured, setBackgroundSplitEnabled } from '../services/conversation-extraction-scheduler';
import { storedAiVerdicts } from '../services/filter-ai-skip';
import { clearPipelineAIConfig } from '../services/pipeline-ai-config-store';
import { resolveSearchPlace, serverSearchFolders, type SearchPlace } from '../services/search-place';
import { onCategoryDefinitionUpserted } from '../services/unified-pipeline-service';
import { requireStorage } from '../shared';
import { ipcFailure, ipcFailureAnswer } from '../utils/ipc-failure';
const logger = createLogger('ai-handlers');

/** The search fields the 'Executing structured query' line reports itself (as set/none, or a number). */
const SEARCH_LOGGED_FIELDS = ['folderId', 'aiCategory', 'limit', 'offset'] as const;

/**
 * Every initialized account's storage (active first, deduped). Category badges
 * and the category list are shown in the unified "All Inboxes" view, so they
 * must resolve categories across ALL accounts — not just the active one.
 */
function allAccountStorages(): any[] {
  return openAccountStorages().map((entry) => entry.storage);
}

// ========== First-email split cache (ai:firstSplit:*) ==========
// Account-scoped, STRICTLY: every handler resolves its storage through
// requireAccountStorage, which throws rather than falling back to the active
// account. The cache is keyed by thread id, and the same thread id exists in
// every account's database — a fallback would serve one account's split for
// another's thread, or write it into the wrong database.

/**
 * Main's answer to `ai:firstSplit:get`: the stored row, the thread's CURRENT
 * key (its first conversation member and that email's stored-body
 * fingerprint) with the member and distinct-sender counts, and — with
 * `withSource` — the first member's full record and the senders' roster.
 *
 * Read in one synchronous block (no await), so the key, the counts and the
 * source are one snapshot: no other IPC can land a body write between them,
 * and the record a run splits is exactly the one the key describes.
 */
export function readFirstSplit(storage: SQLiteStorage, threadId: string, withSource: boolean): FirstSplitGetResult {
  const key = storage.firstMemberKeySync(threadId);
  const members = storage.getConversationMemberRowsSync(threadId);
  // Core's one distinct-sender answer, over MEMBERS only (see conversationSenders).
  const roster = conversationSenders(members);
  const result: FirstSplitGetResult = {
    row: storage.getFirstSplitSync(threadId),
    current: key ? { ...key, memberCount: members.length, distinctSenders: roster.length } : null,
  };
  if (withSource) {
    result.source = key ? storage.getRepositories().email.getByIdsSync([key.firstEmailId])[0] ?? null : null;
    result.roster = roster;
  }
  return result;
}

/** Whether a filter keeps the AI away from the email a split would send, or may do so (unreadable filters). */
async function firstMemberIsKeptFromAI(storage: SQLiteStorage, { current }: FirstSplitGetResult): Promise<boolean> {
  if (!current) return false;
  try {
    return (await storedAiVerdicts(storage))(current.firstEmailId) !== 'run';
  } catch (error) {
    logger.warn('[FirstSplit] could not read the filters; nothing is split by itself', errorDiagnostic(error));
    return true;
  }
}

/**
 * How Clear Cache names a failed storage that belongs to no account id (the
 * pre-account default slot). The user reads it in "Could not clear …".
 */
export const UNNAMED_MAILBOX_LABEL = 'this mailbox';

/**
 * Clear the cache in EVERY configured account — the registry's list, not only
 * the runtimes open this session (runtimes open lazily: the active account,
 * the unified view, background sync), plus any other open storage.
 *
 * Each account resolves through the strict resolver inside its own try/catch:
 * one that cannot be resolved or cleared (closed, locked, mid-maintenance) is
 * reported in `failedAccounts` — never counted as 0 cleared, which would tell
 * the user the cache is empty when it is not. The registry is read with the
 * THROWING reader: when it cannot be read this throws, and the caller reports
 * a failure rather than a partial success that looks complete.
 */
export async function clearFirstSplitsInEveryAccount(): Promise<FirstSplitClearAllResult> {
  const accounts = readRegistryAccounts();
  const seen = new Set<unknown>();
  let cleared = 0;
  let splits = 0;
  const failedAccounts: string[] = [];
  const fail = (accountId: string, error: unknown): void => {
    failedAccounts.push(accountId);
    logger.warn(`firstSplit:clearAll failed for account ${accountLogLabel(accountId)}: ${failureCause(error)}`);
  };
  const add = (counts: FirstSplitClearCounts): void => {
    cleared += counts.removed;
    splits += counts.splits;
  };
  for (const { id } of accounts) {
    try {
      const storage = await requireAccountStorage(id);
      if (seen.has(storage)) continue;
      seen.add(storage);
      add(storage.clearAllFirstSplits());
    } catch (error) {
      fail(id, error);
    }
  }
  // Anything open that the registry did not name (the pre-account default slot).
  for (const { accountId, storage } of openAccountStorages()) {
    if (seen.has(storage)) continue;
    seen.add(storage);
    try {
      add(storage.clearAllFirstSplits());
    } catch (error) {
      fail(accountId ?? UNNAMED_MAILBOX_LABEL, error);
    }
  }
  return { cleared, splits, failedAccounts };
}

/** The structured query `ai:search` and `ai:searchCount` receive (parsed from what the user typed). */
interface AISearchQuery {
  from?: string;
  to?: string;
  subject?: string;
  hasAttachments?: boolean;
  isUnread?: boolean;
  isFlagged?: boolean;
  dateFrom?: number;
  dateTo?: number;
  textQuery?: string;
  labels?: string[];
  tags?: string[];
  /** The user's own choice beside the search box: the open folder, or all mail. */
  range?: 'folder' | 'all';
  /** Typed as a string, but it crosses IPC: `openSearchFolder` checks it. */
  folderId?: string;
  aiCategory?: string;
  /** A category tab's page, not a search: see core `SearchQuery.listed`. */
  listed?: boolean;
  noCategory?: boolean;
  doesntHave?: string;
  sizeMin?: number;
  sizeMax?: number;
  cc?: string;
  /** Emails the mail server matched for this query (`emails:searchServer`). */
  serverMatchIds?: string[];
  limit?: number;
  offset?: number;
}

/**
 * The folder on screen, `{ folder: null }` when the view has none, or `null`
 * when the id is of a folder this mailbox does not have. A null answer means
 * the search matches nothing, as the category routes do for an unknown folder:
 * dropping the filter instead would search the whole mailbox for a query the
 * caller meant for one folder.
 */
async function openSearchFolder(storage: SQLiteStorage, folderId: unknown): Promise<{ folder: FolderRecord | null } | null> {
  if (folderId === undefined || folderId === null || folderId === '') return { folder: null };
  if (typeof folderId !== 'string') return null;
  const folder = await storage.getFolder(folderId);
  return folder?.path ? { folder } : null;
}

/**
 * Where `searchQuery` looks, or null when it names an open folder this mailbox
 * does not have. One rule for a page of results and for their total.
 */
async function searchPlace(storage: SQLiteStorage, searchQuery: AISearchQuery): Promise<SearchPlace | null> {
  const open = await openSearchFolder(storage, searchQuery.folderId);
  return open && resolveSearchPlace(storage, searchQuery, open.folder);
}

/** The filters `ai:search` and `ai:searchCount` share, so a page and its total use one predicate. */
function searchFilters(searchQuery: AISearchQuery, place: NonNullable<SearchPlace['filter']>) {
  return {
    query: searchQuery.textQuery || '',
    collapseThreads: true,
    // The folder, the labels and `tag:` names, and who `me` is.
    ...place,
    aiCategory: searchQuery.aiCategory,
    listed: searchQuery.listed === true ? true : undefined,
    noCategory: searchQuery.noCategory,
    subject: searchQuery.subject,
    hasAttachments: searchQuery.hasAttachments,
    isUnread: searchQuery.isUnread,
    isFlagged: searchQuery.isFlagged,
    dateFrom: searchQuery.dateFrom,
    dateTo: searchQuery.dateTo,
    doesntHave: searchQuery.doesntHave,
    sizeMin: searchQuery.sizeMin,
    sizeMax: searchQuery.sizeMax,
    cc: searchQuery.cc,
    serverMatchIds: Array.isArray(searchQuery.serverMatchIds) ? searchQuery.serverMatchIds.filter((id) => typeof id === 'string') : undefined,
  } as const;
}

export function registerAIHandlers(): void {
  // ── AI provider API keys — safeStorage vault (never renderer localStorage) ──
  // Deliberately NO handler returns a saved key (there was `aiSecrets:getAll`).
  // The renderer also renders untrusted email HTML; it learns only WHICH
  // providers have a key, and main attaches keys to requests itself
  // (`ai:providerFetch`, prepareAIProviderConfig) — CASA H-1.
  ipcMain.handle('aiSecrets:list', async () => {
    try {
      return { success: true, data: await listAiSecretIds(), encrypted: isSecureStorageAvailable() };
    } catch (error) {
      return ipcFailure('aiSecrets:list', error, 'Could not read your saved API keys.');
    }
  });
  ipcMain.handle('aiSecrets:set', async (_event, providerId: string, apiKey: string, baseUrl?: string) => {
    try {
      if (typeof providerId !== 'string' || !providerId) return { success: false, error: 'Choose an AI provider for this API key.' };
      // Bound to the endpoint the user configured it for: main only ever sends
      // it to that origin. A refused address or an unreadable vault answers its
      // own sentence (UserFacingError); anything else the fallback.
      const writeId = await setAiSecret(providerId, typeof apiKey === 'string' ? apiKey : '', typeof baseUrl === 'string' ? baseUrl : undefined);
      return { success: true, encrypted: isSecureStorageAvailable(), writeId };
    } catch (error) {
      return ipcFailure('aiSecrets:set', error, 'Could not save the API key.');
    }
  });
  // Undo one set/delete of this provider's key (by the writeId it returned) —
  // main kept the old key; a no-op if a newer write has landed since.
  ipcMain.handle('aiSecrets:revert', async (_event, providerId: string, writeId: number) => {
    try {
      await revertAiSecret(providerId, writeId);
      return { success: true };
    } catch (error) {
      return ipcFailure('aiSecrets:revert', error, 'Could not restore the saved API key.');
    }
  });
  ipcMain.handle('aiSecrets:delete', async (_event, providerId: string) => {
    try {
      const writeId = await deleteAiSecret(providerId);
      return { success: true, writeId };
    } catch (error) {
      return ipcFailure('aiSecrets:delete', error, 'Could not remove the saved API key.');
    }
  });
  // A request to an AI provider that needs its SAVED key or a Sarv sign-in:
  // main attaches the credential — a saved key for the origin it was saved for
  // only, a Sarv token for Sarv AI endpoints only (ai-provider-proxy.ts).
  ipcMain.handle('ai:providerFetch', (_event, request: AiProviderFetchRequest) => proxyAiProviderFetch(request));
  ipcMain.handle('ai:providerFetchAbort', (_event, requestId: string) => { abortAiProviderFetch(requestId); });

  /**
   * Get emails by AI category (uses dynamic junction table)
   */
  ipcMain.handle(
    'ai:getByCategory',
    async (_event, category: string, limit = 50, offset = 0, folderId?: string, withTotal = false) => {
      try {
        // This route and its category counts belong to the active account.
        // All Inboxes explicitly uses accounts:unifiedInbox instead.
        const storage = requireStorage();
        const emails = await storage.getEmailsByDynamicCategory(category, { limit, offset, folderId });
        // A label's list asks for its "of N" here; a category tab has its own counts.
        return { success: true, data: emails, ...(withTotal ? { total: storage.countEmailsByDynamicCategory(category) } : {}) };
      } catch (error) {
        return ipcFailure('ai:getByCategory', error, 'Could not load the emails in this category.');
      }
    }
  );

  /**
   * Get AI category counts (dynamic — returns Record<string, number>)
   */
  ipcMain.handle('ai:getCategoryCounts', async (_event, folderId?: string, mode: 'unread' | 'total' = 'unread') => {
    try {
      const storage = requireStorage();
      const counts = storage.getDynamicCategoryCounts(folderId, mode);
      return { success: true, data: counts };
    } catch (error) {
      return ipcFailure('ai:getCategoryCounts', error, 'Could not count the emails in each category.');
    }
  });

  /**
   * Get all category definitions
   */
  ipcMain.handle('ai:getCategoryDefinitions', async (_event, accountId?: string) => {
    try {
      const storage = await requireNamedOrActiveStorage(accountId);
      const defs = storage.getCategoryDefinitions();
      return { success: true, data: defs };
    } catch (error) {
      return ipcFailure('ai:getCategoryDefinitions', error, 'Could not load your categories.');
    }
  });

  /**
   * Get category assignments for a batch of email IDs
   */
  ipcMain.handle('ai:getEmailCategoriesBatch', async (_event, emailIds: string[], accountId?: string) => {
    try {
      if (accountId) {
        const storage = await requireNamedOrActiveStorage(accountId);
        return { success: true, data: storage.getEmailCategoriesBatch(emailIds) || {} };
      }
      // Query EVERY account and merge — the requested ids come from the unified
      // list and can belong to any account. Each id lives in exactly one
      // account's db, so the first non-empty result for an id wins.
      const merged: Record<string, string[]> = {};
      for (const store of allAccountStorages()) {
        try {
          const r = (store.getEmailCategoriesBatch(emailIds) || {}) as Record<string, string[]>;
          for (const id of Object.keys(r)) {
            if (r[id]?.length && !merged[id]?.length) merged[id] = r[id];
          }
        } catch { /* skip a failing account */ }
      }
      return { success: true, data: merged };
    } catch (error) {
      return ipcFailure('ai:getEmailCategoriesBatch', error, 'Could not load the categories of these emails.');
    }
  });

  /**
   * Add a category of the user's own. Main chooses its tag; a name that is taken changes
   * nothing.
   */
  ipcMain.handle('ai:createCategoryDefinition', async (_event, def: any) => {
    try {
      const { name, description, prompt, icon, color } = (def ?? {}) as Record<string, unknown>;
      if (typeof name !== 'string' || !name.trim() || typeof prompt !== 'string' || !prompt.trim()) {
        throw new UserFacingError('A category needs a name and instructions for the AI.');
      }
      const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
      const result = requireStorage().createCategoryDefinition({ name, prompt, description: text(description) ?? null, icon: text(icon), color: text(color) });
      if ('takenBy' in result) {
        throw new UserFacingError(`This name is already used by the category "${result.takenBy}". Choose another name.`);
      }
      void onCategoryDefinitionUpserted(undefined, result.created.name);
      return { success: true, data: result.created };
    } catch (error) {
      return ipcFailure('ai:createCategoryDefinition', error, 'Could not add the category.');
    }
  });

  /** Put a built-in category back as this version ships it. */
  ipcMain.handle('ai:restoreCategoryDefinition', async (_event, slug: string) => {
    try {
      const storage = requireStorage();
      const oldName = storage.getCategoryDefinitions().find((d) => d.slug === slug)?.name;
      const restored = storage.restoreCategoryDefinition(slug);
      if (!restored) throw new UserFacingError('Only a built-in category can be restored.');
      void onCategoryDefinitionUpserted(oldName, restored.name);
      return { success: true, data: restored };
    } catch (error) {
      return ipcFailure('ai:restoreCategoryDefinition', error, 'Could not restore the category.');
    }
  });

  /**
   * Change a category that exists. Adding one is ai:createCategoryDefinition: a new one
   * could overwrite another here.
   */
  ipcMain.handle('ai:upsertCategoryDefinition', async (_event, def: any) => {
    try {
      const storage = requireStorage();
      // Capture the old display name BEFORE the write so we can rename the
      // server label in place if it changed (rather than orphaning it).
      const oldName = storage.getCategoryDefinitions().find((d) => d.slug === def?.slug)?.name;
      if (oldName === undefined) throw new UserFacingError('This category no longer exists.');
      storage.upsertCategoryDefinition(def);
      // Rename-in-place if the name changed, else (re)provision the label across
      // all connected accounts. Idempotent; no-op when mirroring is off.
      void onCategoryDefinitionUpserted(oldName, def?.name);
      return { success: true };
    } catch (error) {
      return ipcFailure('ai:upsertCategoryDefinition', error, 'Could not save the category.');
    }
  });

  /**
   * Delete a category definition (non-system only)
   */
  ipcMain.handle('ai:deleteCategoryDefinition', async (_event, slug: string) => {
    try {
      const storage = requireStorage();
      const deleted = storage.deleteCategoryDefinition(slug);
      return { success: true, data: { deleted } };
    } catch (error) {
      return ipcFailure('ai:deleteCategoryDefinition', error, 'Could not delete the category.');
    }
  });

  /**
   * Toggle a category definition enabled/disabled
   */
  ipcMain.handle('ai:toggleCategoryDefinition', async (_event, slug: string, enabled: boolean) => {
    try {
      const storage = requireStorage();
      storage.toggleCategoryDefinition(slug, enabled);
      return { success: true };
    } catch (error) {
      return ipcFailure('ai:toggleCategoryDefinition', error, 'Could not save the category.');
    }
  });

  /**
   * Get thread summary, from the account that owns the thread.
   *
   * The cache is keyed by thread id, and the same thread id exists in every
   * account that received the conversation — so it takes the owning account
   * (All Inboxes shows other accounts' threads) and resolves it STRICTLY: an
   * unavailable account is an error, never the active account's summary of
   * its own copy. No id means the active account.
   */
  ipcMain.handle('ai:getThreadSummary', async (_event, threadId: string, accountId?: string) => {
    try {
      const storage = await requireNamedOrActiveStorage(accountId);
      const summary = await storage.getThreadSummary(threadId);
      return { success: true, data: summary };
    } catch (error) {
      return ipcFailure('ai:getThreadSummary', error, 'Could not load the conversation summary.');
    }
  });

  /**
   * Save thread summary into the account that owns the thread — strictly, as
   * above: account B's summary must never land in account A's cache under a
   * thread id both share.
   */
  ipcMain.handle('ai:saveThreadSummary', async (_event, summary: any, accountId?: string) => {
    try {
      const storage = await requireNamedOrActiveStorage(accountId);
      await storage.upsertThreadSummary(summary);
      return { success: true };
    } catch (error) {
      return ipcFailure('ai:saveThreadSummary', error, 'Could not save the conversation summary.');
    }
  });

  /** The first-email split cache row + main's current key for a thread, in ONE account. */
  ipcMain.handle(
    'ai:firstSplit:get',
    async (_event, accountId: string, threadId: string, options?: { withSource?: boolean }) => {
      try {
        const storage = await requireAccountStorage(accountId);
        const data = readFirstSplit(storage, threadId, !!options?.withSource);
        if (await firstMemberIsKeptFromAI(storage, data)) data.keptFromAI = true;
        return { success: true, data };
      } catch (error) {
        logger.warn(`firstSplit:get failed acct=${accountLogLabel(accountId)} thread=${messageIdForLog(threadId)}: ${failureCause(error)}`);
        return ipcFailureAnswer(error, 'Could not load the saved split for this conversation.');
      }
    },
  );

  /** Store a run's result in ONE account; main re-checks the key inside the write. */
  ipcMain.handle('ai:firstSplit:save', async (_event, accountId: string, request: FirstSplitSaveRequest) => {
    try {
      const storage = await requireAccountStorage(accountId);
      const result = storage.saveFirstSplit(request);
      if (result.reason === 'invalid') {
        logger.warn(`firstSplit:save refused an invalid payload acct=${accountLogLabel(accountId)} thread=${messageIdForLog(request?.key?.threadId)} status=${request?.status ?? '?'}`);
      }
      return { success: true, data: result };
    } catch (error) {
      logger.warn(`firstSplit:save failed acct=${accountLogLabel(accountId)} thread=${messageIdForLog(request?.key?.threadId)}: ${failureCause(error)}`);
      return ipcFailureAnswer(error, 'Could not save the split for this conversation.');
    }
  });

  /** Clear the cache in every account (Settings → Clear Cache). */
  ipcMain.handle('ai:firstSplit:clearAll', async () => {
    try {
      const result = await clearFirstSplitsInEveryAccount();
      logger.info(`firstSplit:clearAll cleared=${result.cleared} splits=${result.splits} failedAccounts=${result.failedAccounts.length}`);
      return { success: true, data: result };
    } catch (error) {
      // Only the registry read can throw here: which accounts exist is unknown,
      // so nothing may be reported as cleared.
      // The renderer shows it after "Could not clear the cache: ".
      logger.warn(`firstSplit:clearAll could not read the account list: ${failureCause(error)}`);
      return ipcFailureAnswer(error, 'Sarv Inbox could not read the list of accounts.');
    }
  });

  // `ai:saveCategory`, `ai:getUnprocessedEmails`, `ai:saveCategoriesBatch` and
  // `ai:getBacklogCap` were removed in 1.5.4: nothing in the app called them
  // (the categorizers write in main), and an unused channel is surface the
  // window could still reach.

  /**
   * Remove AI category for an email
   */
  ipcMain.handle('ai:removeCategory', async (_event, emailId: string) => {
    try {
      const storage = requireStorage();
      await storage.removeEmailAICategory(emailId);
      return { success: true };
    } catch (error) {
      return ipcFailure('ai:removeCategory', error, 'Could not remove the category from this email.');
    }
  });

  /**
   * Get count of unprocessed emails
   */
  ipcMain.handle('ai:getUnprocessedEmailCount', async (_event, limit = 10000, skipRead = true) => {
    try {
      const storage = requireStorage();
      const count = await storage.getUnprocessedEmailCount(limit, skipRead);
      return { success: true, data: count };
    } catch (error) {
      return ipcFailure('ai:getUnprocessedEmailCount', error, 'Could not count the emails waiting for AI.');
    }
  });

  /**
   * Transparency breakdown — explains why "100% complete" can coexist
   * with thousands of synced emails. Returns the bucket counts the user
   * needs to understand the eligibility pipeline:
   *   - total synced
   *   - bodies downloaded vs missing
   *   - read emails (skipped by policy)
   *   - eligible right now (unread + body + not Spam/Trash + not done)
   *   - already AI-processed
   *   - unread with body / unread no body (telemetry for body prefetch)
   */
  ipcMain.handle('ai:getProcessingBreakdown', async () => {
    try {
      const storage = requireStorage() as any;
      const db = storage.db;
      if (!db?.prepare) return { success: false, error: 'Your mail is not available yet. Try again in a moment.' };

      // The whole breakdown lives in storage-node beside the eligibility clauses
      // it is built from, so this handler cannot drift from what the worker
      // treats as eligible — and so the counts are testable against a real
      // migrated database instead of only through the IPC surface.
      // Pass the user's "AI Processing Limit" so the agent backlog row counts
      // what the poll can actually REACH, not merely what exists.
      const data = processingBreakdown(db, { recentWindow: getAutoBacklogCap() });
      return { success: true, data };
    } catch (error) {
      return ipcFailure('ai:getProcessingBreakdown', error, 'Could not load the AI processing breakdown.');
    }
  });

  /**
   * Push the user's "AI Processing Limit" setting into the main process.
   *
   * The setting lives in the renderer's localStorage, but the BACKGROUND poll
   * runs here — so before this existed, raising the limit changed the manual
   * run's batch size and nothing else, while the background window stayed
   * hardcoded at 500. A user with 252 fully-eligible older emails set it to
   * "All" and watched nothing happen.
   */
  ipcMain.handle('ai:setBacklogCap', async (_event, cap: number) => {
    try {
      return { success: true, data: { cap: setAutoBacklogCap(cap) } };
    } catch (error) {
      return ipcFailure('ai:setBacklogCap', error, 'Could not save the AI processing limit.');
    }
  });

  /**
   * Set whether AI provider is configured (controls scheduler)
   */
  ipcMain.handle('ai:setProviderConfigured', async (_event, configured: boolean) => {
    setAIProviderConfigured(configured);
    // No provider anymore → forget the persisted pipeline config so a later
    // restart doesn't restore a removed provider and try to use it.
    if (!configured) void clearPipelineAIConfig();
    return { success: true };
  });

  /**
   * Set whether the background first-email split is switched on (conversation
   * mode AND 'Auto Chat Extract'); the nomination scheduler neither scans nor
   * nominates while it is off. Anything but `true` reads as off.
   */
  ipcMain.handle('ai:setBackgroundSplitEnabled', async (_event, enabled: unknown) => {
    setBackgroundSplitEnabled(enabled === true);
    return { success: true };
  });

  // ========== Agent Prompt Templates ==========
  // Let the renderer list, edit, and reset the three editable agent
  // prompts (categorization_system / agent_plan / agent_draft). All
  // prompts are seeded at startup by the pipeline service; these
  // handlers only read/write the `content` column.

  ipcMain.handle('ai:listPromptTemplates', async () => {
    try {
      const storage = requireStorage();
      const repo = (storage as any).getRepositories?.()?.prompts;
      return { success: true, data: repo?.list?.() || [] };
    } catch (error) {
      return ipcFailure('ai:listPromptTemplates', error, 'Could not load the agent prompts.');
    }
  });

  ipcMain.handle('ai:updatePromptTemplate', async (_event, id: string, content: string) => {
    try {
      if (!id || typeof content !== 'string') {
        return { success: false, error: 'Choose a prompt and enter its text.' };
      }
      const storage = requireStorage();
      const repo = (storage as any).getRepositories?.()?.prompts;
      const updated = repo?.update?.(id, content) || false;
      return { success: updated };
    } catch (error) {
      return ipcFailure('ai:updatePromptTemplate', error, 'Could not save the prompt.');
    }
  });

  ipcMain.handle('ai:resetPromptTemplate', async (_event, id: string) => {
    try {
      const storage = requireStorage();
      const repo = (storage as any).getRepositories?.()?.prompts;
      const reset = repo?.reset?.(id) || false;
      return { success: reset };
    } catch (error) {
      return ipcFailure('ai:resetPromptTemplate', error, 'Could not reset the prompt.');
    }
  });

  /**
   * AI Search - executes a structured search query
   * All filtering (folder, AI category, operators) done at DB level in a single query
   */
  ipcMain.handle(
    'ai:search',
    async (
      _event,
      searchQuery: AISearchQuery
    ) => {
      try {
        const storage = requireStorage();
        // Which filters are set, never what they hold: the words, senders,
        // recipients and labels are what the user typed into search, and a
        // custom category's slug is made from the name the user gave it.
        logger.info(
          `[AI Search] Executing structured query: fields=${setFieldNamesForLog(searchQuery, SEARCH_LOGGED_FIELDS)} ` +
            `folder=${searchQuery.folderId ? 'set' : 'all'} aiCategory=${searchQuery.aiCategory ? 'set' : 'none'} ` +
            `limit=${Number.isFinite(searchQuery.limit) ? searchQuery.limit : 'default'} offset=${Number.isFinite(searchQuery.offset) ? searchQuery.offset : 0}`,
        );

        // Where the query looks. An open folder this mailbox does not have, or
        // a name that is no folder and no label, matches nothing; it never
        // widens the search to every folder.
        const place = await searchPlace(storage, searchQuery);
        if (!place) {
          logger.info('[AI Search] Found 0 results (folder=not in this mailbox)');
          return { success: true, data: [] };
        }
        if (!place.filter) {
          logger.info(`[AI Search] Found 0 results (unknown folders or labels=${place.range.unknown?.length ?? 0})`);
          return { success: true, data: [], range: place.range };
        }
        const { folderPath } = place.filter;
        const range: SearchRange = { ...place.range, servers: await serverSearchFolders(storage, searchQuery, place.range) };

        // Single DB query with all filters combined
        const emails = await storage.searchEmails({
          ...searchFilters(searchQuery, place.filter),
          // Paginated: the renderer requests one page (offset = page * pageSize)
          // so a filter matching thousands of mails pages through them all rather
          // than being capped. Defaults keep non-paginated callers working.
          limit: searchQuery.limit ?? 100,
          offset: searchQuery.offset ?? 0,
          // Always newest first: a result list is read by date.
          sortBy: 'date',
          sortOrder: 'desc',
        });

        logger.info(`[AI Search] Found ${emails.length} results (folder=${folderPath ? folderLogLabel(folderPath) : 'all'}, aiCategory=${searchQuery.aiCategory ? 'set' : 'none'})`);
        return { success: true, data: emails, range };
      } catch (error) {
        // A full-text search error names the query's tokens: class and code only.
        return ipcFailure('ai:search', error, 'Could not search your mail.');
      }
    }
  );

  // Search pages and totals use matching conversations, so several matching
  // messages in one thread occupy one row and one position in the paginator.
  ipcMain.handle(
    'ai:searchCount',
    async (_event, searchQuery: AISearchQuery) => {
      try {
        const storage = requireStorage();
        // The same rule as ai:search: an unknown folder or label counts nothing.
        const place = await searchPlace(storage, searchQuery);
        if (!place?.filter) return { success: true, data: 0 };
        const total = await (storage as any).searchEmailsCount(searchFilters(searchQuery, place.filter));
        return { success: true, data: total };
      } catch (error) {
        // The same query as ai:search, so the same rule: class and code only.
        return ipcFailure('ai:searchCount', error, 'Could not count the search results.');
      }
    }
  );

  /**
   * Search suggestions — FTS5 vocab prefix autocomplete
   */
  ipcMain.handle('search:suggest', async (_event, partial: string) => {
    try {
      const storage = requireStorage();
      const terms = storage.getSearchSuggestions(partial);
      return { success: true, data: terms };
    } catch (error) {
      return ipcFailure('search:suggest', error, 'Could not load search suggestions.');
    }
  });
}
