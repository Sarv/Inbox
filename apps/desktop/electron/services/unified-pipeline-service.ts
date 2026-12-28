/**
 * Unified Pipeline Service — The SINGLE service for email intelligence.
 *
 * Flow per email:
 *   1. Trigger: email:synced event (instant) OR 30s polling (fallback)
 *   2. Pipeline 1: Conversation extraction (for thread context)
 *   3. Pipeline 2: ONE LLM call → categories + priority + urgency + sender memory + action
 *   4. Save results + execute/propose action
 *
 * Tracks status per email: extraction_status, agent_status in DB.
 * Pipeline 2 ONLY runs after Pipeline 1 completes.
 */

import {
  errorDiagnostic,
  failureCause,
  categoryLogLabel,
  folderLogLabel,
  accountLogLabel,
  AUTO_MAYBE_SENT_ACTION,
  AUTO_SENT_ACTION,
  BehaviorIntelligence,
  LogAggregator,
  MAX_API_RETRIES,
  GMAIL_CLASSIFICATION_CATEGORY_SLUGS,
  SARV_LABEL_PARENT,
  UnifiedPipeline,
  callAIWithRetry,
  classifyCategorizationPass,
  decideCategorizationAction,
  aiThinksSpam,
  encodeAiCategories,
  encodeAiVerdict,
  existingCategoryClassification,
  isSpamProtectedEmail,
  isAddressedTo,
  isAutomatedSender,
  isForwardSubject,
  isMalformedSender,
  isMessageGoneError,
  failedAuthentication,
  greetingOf,
  automaticCategorizationDeferred,
  parseCategorySelection,
  folderPathForCategory,
  generateMessageId,
  getEventBus,
  labelDrainDecision,
  messageIdForLog,
  mirrorableCategories,
  namesBeside,
  parseTags,
  resolveStandardFolder,
  runSteps,
  setEmailReadFlag,
  signOffOf,
  createLogger,
  escapeHtml,
  addressTokens,
  replyAddresses,
  senderAddressOf,
  type AIEndpointRefusal,
  type AIProviderConfig,
  type ContactType,
  type EmailRecord,
  type FolderLabelMode,
  type OAuthProviderId,
  type SendEmailOptions,
  type UnifiedPipelineConfig,
  type UserActionType,
} from '@sarvinbox/core';
import { REPLY_HANDED_OVER_FEEDBACK, type AgentRepository } from '@sarvinbox/storage-node';
import { ipcMain } from 'electron';
import pLimit from 'p-limit';
// One import for the whole barrel. It used to be five separate statements from
// the same module, which `eslint --fix` cannot merge safely — it folds the
// `import type { ... }` line into a value import and emits a stray comma,
// leaving the file syntactically invalid. Merged by hand so the fixer has
// nothing left to do here.

import { replySubject } from '../../src/utils/reply-subject';
import { logUserAction } from '../ipc/agent-handlers';
import { newDraftMessageId, saveDraftToIMAP } from '../ipc/draft-handlers';
import { sendEmailFromMain, appendSentCopy } from '../ipc/smtp-handlers';
import { getStorage, requireStorage, getAllAccountRuntimes, getAccountRuntime, getSyncEngineForStorage, getAccountIdForStorage, getMainWindow, getSmtpClient, getSystemSuspended, findStorageForEmail, getAICategorizationService, sendToWindow } from '../shared';
import { ipcFailure } from '../utils/ipc-failure';

import { requireNamedOrActiveStorage } from './account-target';
import { readOwnAddresses, readRegistryAccounts, readSenderName, registryAccountEmail, resolveAccountEmail, resolveAccountIdentity } from './accounts-registry';
import { TEST_MODE_ACTION } from './agent-action-undo';
import { autoSendSince, loadAgentConfig } from './agent-config-store';
import { startAgentLearning, stopAgentLearning } from './agent-learning-run';
import { ensureBundledAgentPrompts, readBundledAgentPrompt } from './agent-prompt-defaults';
import { getAutoBacklogCap } from './ai-backlog-cap';
import { decideAIErrorPolicy } from './ai-error-policy';
import { aiMarkedReadMail } from './ai-marked-read';
import { isSameProvider, setPipelineSignals, type AskedProvider } from './ai-pipeline-signals';
import { aiRefusalSentence, isAIEndpointRefusedError, prepareAIProviderConfig, reportAIConfigRefused, reportAIEndpointRefused, type AIEndpointRefusedError } from './ai-provider-config';
import { changeAssistantReadFlags } from './assistant-mail-actions';
import { changeAssistantMailLocation } from './assistant-mail-moves';
import { categoryLabelConfig, setCategoryLabelConfig } from './category-label-config';
import { runClassificationMutation } from './classification-actions';
import { listUnsentMessages, openUnsentMessage } from './compose-journal';
import { startContactClassificationRefresh, stopContactClassificationRefresh } from './contact-classification-service';
import { getMeta, setMeta } from './core-db';
import { filterAiVerdict } from './filter-ai-skip';
import { ensureGmailLabelColor, renameGmailLabel, deleteGmailLabelsUnder } from './gmail-label-api';
import { changeProtection, createConversationGuard } from './inbox-assistant-change-sets';
import { labelsDue, labelSettled, waitWithLabel } from './label-mirror-retries';
import { mailboxIdentity, type MailboxIdentity } from './mailbox-identity';
import { chromiumFetch } from './net-fetch';
import { notifyNewMail } from './notification-service';
import { oauthSignInLogLabel } from './oauth-log-label';
import { getValidAccessToken } from './oauth-service';
import { getAccount as getOAuthAccount, listAccounts } from './oauth-token-store';
import { savePipelineAIConfig, loadPipelineAIConfigSync, clearPipelineAIConfig } from './pipeline-ai-config-store';
import { isAIAssistOn, resolveDeferredPipelineConfig } from './pipeline-init-config';
import { readCategorizationSenderHistory } from './sender-history-context';
import { SiblingCategoryCache } from './sibling-category-cache';
import { buildThreadMessages } from './thread-context';
import { searchWeb, webSearchKey } from './web-search';

// Live AI-pipeline diagnostics (why categorization is / isn't running). Stored in
// the core DB's registry_meta as a JSON snapshot instead of a plaintext file, so
// the app can read/update it from the (decrypted) DB and surface it in the UI.
const PIPELINE_STATE_META_KEY = 'pipeline_ai_state';

/** The last AI-pipeline diagnostics snapshot (or null if none yet). */
export function getPipelineAiState(): Record<string, any> | null {
  const raw = getMeta(PIPELINE_STATE_META_KEY);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function setPipelineAiState(state: Record<string, any>): void {
  setMeta(PIPELINE_STATE_META_KEY, JSON.stringify(state));
}
const logger = createLogger('unified-pipeline-service');

// Per-email pipeline tracing (mirror / P1-start / token-resolve) fires ONCE PER
// EMAIL — thousands of synchronous main-thread log writes on a large sync/backfill,
// which stalls the event loop (rainbow-loader hang). These are per-item detail, so
// they belong at TRACE (off even at the default 'debug' level). The isLevelEnabled
// guard also skips building the message string when trace is off. See the shared
// logger's level model in packages/core/src/utils/logger.ts (SARV_LOG_LEVEL=trace).
const traceEnabled = (): boolean => logger.isLevelEnabled('trace');

/**
 * Mail finished or kept waiting without a verdict because of a state that holds for ALL
 * mail (AI Assist off, the provider not answering). That state is a choice or has its own
 * banner, and a line per email buried everything else in app.log: one count a minute.
 */
const withoutVerdict = new LogAggregator({
  windowMs: 60_000,
  emit: (summary) => logger.info(`[Pipeline:P2] mail without an AI verdict — ${summary}`),
  format: (entries) => entries.map(({ key, count }) => `${key}: ${count}`).join(', '),
});
/** Per account, the rows its last maintenance found stuck: the same ones are named once. */
const namedStuckRows = new WeakMap<object, string>();

/**
 * Bring the last renderer-pushed AI config back after a main restart, with its
 * saved key filled in from the vault. Skipped if a config arrived meanwhile.
 *
 * Runs detached (`void`), so it never rejects: a refused address is surfaced
 * like any other unusable provider, and anything else is logged.
 */
async function restorePersistedAIConfig(persisted: AIProviderConfig): Promise<void> {
  let prepared: AIProviderConfig;
  try {
    prepared = await prepareAIProviderConfig(persisted);
  } catch (error) {
    // The renderer's own push is authoritative: never report over it.
    if (aiConfig || aiConfigPushed) return;
    if (isAIEndpointRefusedError(error)) {
      refuseAIConfig(error);
      // The saved key could not be read for now: try this config again.
      if (isTransientKeyRefusal(error)) scheduleAIKeyRetry(persisted, aiConfigPushes);
    } else {
      logger.error('[Pipeline] could not restore the saved AI config:', errorDiagnostic(error));
    }
    return;
  }
  // A push that arrived meanwhile wins — including one main refused, which
  // leaves aiConfig empty on purpose: the provider the user switched away
  // from must not come back from disk.
  if (aiConfig || aiConfigPushed) return;
  aiConfig = withChromiumFetch(prepared);
  logger.info(`[Pipeline] AI config restored from disk (${persisted.type}/${persisted.model})`);
  emitAiPipelineStatus();
  // If that config is OAuth-backed but its account was removed in a PREVIOUS
  // session (e.g. the Sarv mailbox that also powered the LLM), it would
  // categorize-fail forever. Revalidate and disable it here so a stale config
  // never resumes the error spam on restart. It clears aiConfig + re-emits
  // status when the account is gone.
  void disablePipelineAIIfProviderRemoved().catch((e: Error) => {
    logger.warn(`[Pipeline] could not re-check the saved AI provider's sign-in: ${failureCause(e)}`);
  });
}

/**
 * Route core's LLM calls through Chromium's network stack (see net-fetch.ts) so
 * an internal gateway with an incomplete cert chain resolves in the main process
 * just like it does in the renderer. Applied wherever the pipeline's aiConfig is
 * (re)assigned — the renderer's push, the restore from disk, init and
 * `updatePipelineAIConfig` — so the categorizer, the auto-drafter and the Inbox
 * Agent (`getPipelineAIConfig`) all call the provider the same way. Idempotent:
 * safe to call on an already-wrapped config.
 */
function withChromiumFetch(config: AIProviderConfig): AIProviderConfig;
function withChromiumFetch(config: AIProviderConfig | null): AIProviderConfig | null;
function withChromiumFetch(config: AIProviderConfig | null): AIProviderConfig | null {
  return config ? { ...config, fetchImpl: chromiumFetch } : null;
}

/** Thrown instead of a request to the AI provider that the user no longer allows. */
class AISwitchedOffError extends Error {
  constructor() {
    super('AI Assist was switched off');
    this.name = 'AISwitchedOffError';
  }
}

/**
 * Whether the background AI may go on with a mail it already started on: there is a
 * provider and AI Assist is on. Work on one mail takes seconds to minutes, and in that
 * time the user can switch AI Assist off, which means "no more of my mail to the AI and
 * nothing in my name". False too while the window has not said yet (`assistReady`).
 */
function aiAssistStillOn(): boolean {
  if (!aiConfig) return false;
  const cfg = pipeline?.getConfig();
  return !cfg || (isAIAssistOn(cfg.enabled) && cfg.assistReady !== false);
}

/** The same for writing replies, which has its own switch below AI Assist. */
function draftRepliesStillOn(): boolean {
  const cfg = pipeline?.getConfig();
  return aiAssistStillOn() && (!cfg || !!cfg.draftReplies);
}

/** `config` with every request, each retry included, refused once `allowed` says no. */
function stoppable(config: AIProviderConfig, allowed: () => boolean): AIProviderConfig {
  const send = config.fetchImpl ?? chromiumFetch;
  return {
    ...config,
    fetchImpl: async (url, init) => {
      if (!allowed()) throw new AISwitchedOffError();
      return send(url, init);
    },
  };
}

// ========== Helpers ==========

/**
 * Regex-escape a string for safe embedding in a RegExp source.
 */
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * True when the email body explicitly addresses the user — greeting-form
 * with their name, an @-mention, or the user's full email appearing as a
 * token. Guards against `'Dev'` matching inside unrelated words
 * ("Devansh", "Devendra", "DevOps") by requiring a word boundary on both sides.
 *
 * Known false-positive: this scans the entire body including quoted
 * content, so forwarded threads where an earlier message addressed the
 * user will still match. Quote-stripping reliably is hard; for now we
 * accept this and let the LLM + relationship gates filter the rest.
 */
function isUserMentionedInBody(
  email: { cleanBody?: string | null; rawBody?: string | null },
  own: Pick<MailboxIdentity, 'addresses' | 'names'>,
): boolean {
  const body = (email.cleanBody || email.rawBody || '').toLowerCase();
  if (!body) return false;

  // 1. Full email address mention (e.g. "@you@sarv.com" or just "you@sarv.com")
  if (own.addresses.some((address) => body.includes(address))) return true;

  // 2. Greeting + @-mention forms using the user's name. Require the name
  // to be at least 2 chars so we don't match every "a", "i", "q".
  const candidateNames = new Set(
    [...own.names.flatMap((name) => name.split(/[\s,]+/)), ...own.addresses.map((address) => address.split('@')[0] ?? '')]
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part.length >= 2),
  );
  if (candidateNames.size === 0) return false;

  for (const name of candidateNames) {
    const escaped = escapeRegex(name);
    // @mention — "@advik " or "@advik,"
    if (new RegExp(`@${escaped}\\b`, 'i').test(body)) return true;
    // Greeting — "hi advik", "hello advik,", "dear advik"
    if (
      new RegExp(
        `\\b(hi|hello|hey|dear|hola|greetings|good (?:morning|afternoon|evening))[\\s,]+${escaped}\\b`,
        'i',
      ).test(body)
    ) {
      return true;
    }
  }
  return false;
}

// ========== State ==========

let pipeline: UnifiedPipeline | null = null;
let intelligence: BehaviorIntelligence | null = null;

// ----- Multi-account processing context -----
// The single `pipeline` instance categorizes emails from EVERY account, but its
// storage-bound callbacks (getEmail, saveEmailCategoriesBatch, …) must read/write
// the DB of the account the email actually belongs to — otherwise only the
// active account ever gets category tags. `activeProcessingStorage` is set to
// that account's storage for the duration of a single email's core
// categorization (serialized via `categorizeMutex` so it's never raced), and the
// callbacks resolve against it. Falls back to the active account's storage when
// no email is being processed.
let activeProcessingStorage: import('@sarvinbox/storage-node').SQLiteStorage | null = null;
function pStorage(): any {
  return activeProcessingStorage ?? getStorage();
}
function pRepos(): any {
  try { return (pStorage() as any)?.getRepositories(); } catch { return null; }
}

/** Who the user is in the account `storage` belongs to; Settings' own address only stands in for the account on screen. */
function identityOf(storage: any): MailboxIdentity {
  return mailboxIdentity(storage, { name: serviceConfig.userName, email: storage && storage === getStorage() ? serviceConfig.userEmail : '' });
}

/**
 * How often the USER wrote to this address from this account: their replies, and mail
 * that went out to it. What the agent sent by itself is taken off, or one automatic
 * answer (or a copy of it to somebody in Cc) would count as the user's own
 * correspondence and allow the next. Throws when it cannot be read.
 */
function userWroteTo(storage: any, address: string): { replies: number; sent: number } {
  const counts = storage.db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM user_action_log WHERE sender_address = @address AND source = 'user' AND action_type IN ('reply', 'reply_all')) AS replies,
      (SELECT COALESCE(SUM(sent_to_count), 0) FROM sender_stats WHERE email = @address) AS sent,
      (SELECT COUNT(*) FROM user_action_log l LEFT JOIN emails e ON e.id = l.email_id
        WHERE l.source = 'agent_auto' AND l.action_value IN (@sent, @maybeSent)
          AND (e.id IS NULL OR l.sender_address = @address
            OR instr(lower(COALESCE(e.to_address, '') || ' ' || COALESCE(e.cc_address, '')), @address) > 0)) AS byAgent
  `).get({ address, sent: AUTO_SENT_ACTION, maybeSent: AUTO_MAYBE_SENT_ACTION }) as { replies: number; sent: number; byAgent: number };
  return { replies: counts.replies, sent: Math.max(0, counts.sent - counts.byAgent) };
}

/**
 * Whether the user wrote to this address themselves, more than passing mail on to it:
 * somebody they only forwarded something to is still a stranger to Auto-send. The
 * recorded replies do not count here: releases before this one also recorded one to
 * the sender of a mail the user forwarded to somebody else. Asked only when an answer
 * is about to leave by itself, because it reads the mail the user sent (through the
 * sender index). Throws when it cannot be read.
 */
function userWroteThemselvesTo(storage: any, address: string): boolean {
  const { sent } = userWroteTo(storage, address);
  if (sent === 0) return false;
  const subjectsTo = storage.db.prepare('SELECT subject FROM emails WHERE LOWER(from_address) = ? AND instr(lower(to_address), ?) > 0').pluck();
  const forwards = identityOf(storage).addresses
    .flatMap((own): string[] => subjectsTo.all(own, address))
    .filter(isForwardSubject).length;
  return sent > forwards;
}

// Serialize the core LLM categorization across accounts so the shared
// `activeProcessingStorage` context is deterministic (one email at a time).
// Backed by p-limit(1) — a rejected run never wedges the chain.
const categorizeLimit = pLimit(1);
function runCategorizeExclusive<T>(fn: () => Promise<T>): Promise<T> {
  return categorizeLimit(fn);
}

// ----- Cross-account category propagation -----
// The same message is often delivered to more than one account (e.g. sarv +
// gmail). We categorize it ONCE (whichever copy the pipeline reaches while it's
// still unread) and copy the categories to the same Message-ID in every other
// account — so badges are consistent across accounts with no extra LLM call,
// even for a copy that's already read (read mail is otherwise never
// categorized).
// PER-STORAGE cache — each account has its OWN ai_category_definitions, so a
// single module-level cache would return the first account's slug set for every
// account (breaks cross-account slug extraction when the two accounts' category
// sets differ). Keyed by the storage instance (stable for the session).
const categorySlugSetByStorage = new WeakMap<object, Set<string>>();
function getCategorySlugSet(storage: any): Set<string> {
  const cached = categorySlugSetByStorage.get(storage);
  if (cached) return cached;
  let set: Set<string>;
  try {
    const rows = storage.db?.prepare?.('SELECT slug FROM ai_category_definitions').all() as { slug: string }[];
    set = new Set((rows || []).map((r) => r.slug));
  } catch { set = new Set(); }
  categorySlugSetByStorage.set(storage, set);
  return set;
}
function extractCategorySlugs(tags: string, slugs: Set<string>): string[] {
  if (!tags) return [];
  const out: string[] = [];
  for (const part of tags.split('|')) { if (part && slugs.has(part)) out.push(part); }
  return out;
}

// ----- Dual-delivery de-dup (single AI call across linked accounts) -----
// In-memory record of message-ids categorized THIS session, in ANY account, so a
// dual-delivered copy (same Message-ID in e.g. sarv + gmail) that reaches P2
// slightly later reuses the result instead of making a SECOND LLM call — even
// before the first copy's categories are committed to its DB. Bounded by TTL +
// size; the per-account DB is the durable fallback (findSiblingCategories).
// The in-memory record/TTL/eviction lives in SiblingCategoryCache (a pure,
// unit-tested module); the DB fallback stays here (findSiblingCategories).
const siblingCache = new SiblingCategoryCache();
/**
 * Categories already assigned to the SAME message in ANOTHER account — the
 * dual-delivery dedup source. Checks this session's in-memory record first
 * (covers the window before the first copy's DB write), then any FINALIZED copy
 * in another account's DB. Returns null when no linked copy is categorized yet,
 * meaning THIS copy must make the (single) AI call. Called inside the serialized
 * categorize block, so the record-then-check ordering is race-free.
 */
function findSiblingCategories(messageId: string | undefined, sourceStorage: any): string[] | null {
  if (!messageId) return null;
  const mem = siblingCache.get(messageId);
  if (mem) return mem;
  for (const [, rt] of getAllAccountRuntimes()) {
    if (!rt.storage || rt.storage === sourceStorage) continue;
    try {
      const row = (rt.storage as any).db?.prepare?.('SELECT ai_categories, agent_status FROM emails WHERE message_id = ? LIMIT 1')?.get(messageId) as { ai_categories?: string | null; agent_status?: string } | undefined;
      if (!row || row.agent_status !== 'done') continue;
      // The sibling's AI VERDICT, not its tag string. Reading tags here shared a
      // Gmail `\Important` label across accounts as though the AI had decided it.
      const slugs = mirrorableCategories(row.ai_categories, getCategorySlugSet(rt.storage));
      if (slugs && slugs.length > 0) return slugs;
    } catch { /* skip a failing account */ }
  }
  return null;
}

interface PropagatePriority { priorityScore?: number | null; priorityTier?: string | null; priorityReasoning?: string | null; recommendedAction?: string | null }

/** Recheck the current mailbox role before sending or mirroring an AI verdict. */
async function isStoredSpam(storage: any, email: any): Promise<boolean> {
  if (isSpamProtectedEmail(email)) return true;
  const folder = email.folderId ? await storage.getFolder?.(email.folderId) : null;
  if (isSpamProtectedEmail(email, folder)) return true;
  return isSpamProtectedEmail(email, folder, await storage.getFolders?.());
}

async function propagateCategoriesToLinkedAccounts(messageId: string | undefined, categories: string[], sourceStorage: any, priority?: PropagatePriority): Promise<void> {
  if (!messageId || categories.length === 0) return;
  const now = Math.floor(Date.now() / 1000);
  const cats = categories.map((slug) => ({ slug, confidence: 0.9 }));
  for (const [, rt] of getAllAccountRuntimes()) {
    if (!rt.storage || rt.storage === sourceStorage) continue;
    try {
      const row = (rt.storage as any).db?.prepare?.(`SELECT e.id, e.tags, e.agent_status, e.server_categories, e.manual_categories, e.gmail_categories_pending, e.gmail_important, e.spam_user_verdict, EXISTS (SELECT 1 FROM folders sf WHERE lower(sf.special_use) IN ('\\junk', '\\spam') AND instr(e.tags, '|' || sf.path || '|') > 0) AS linked_spam, f.path AS folder_path, f.special_use FROM emails e LEFT JOIN folders f ON f.id = e.folder_id WHERE e.message_id = ? LIMIT 1`)?.get(messageId) as { id?: string; tags?: string; agent_status?: string; server_categories?: string | null; manual_categories?: string | null; gmail_categories_pending?: number; gmail_important?: number | null; spam_user_verdict?: 'spam' | 'ham' | null; linked_spam?: number; folder_path?: string; special_use?: string } | undefined;
      if (!row?.id || row.linked_spam === 1 || isSpamProtectedEmail({ tags: row.tags, spamUserVerdict: row.spam_user_verdict }, { path: row.folder_path, specialUse: row.special_use })) continue;
      const classification = { serverCategories: parseCategorySelection(row.server_categories), manualCategories: parseCategorySelection(row.manual_categories), gmailCategoriesPending: row.gmail_categories_pending === 1, gmailImportant: row.gmail_important == null ? null : row.gmail_important === 1 };
      if (existingCategoryClassification(classification) || automaticCategorizationDeferred(classification)) continue;
      // Never CLOBBER a copy that was independently categorized in its own
      // account: saveEmailCategoriesBatch REPLACES all category tags, so a copy
      // that already carries its own category tag(s) (e.g. [important]) must be
      // left untouched — otherwise the source's [invoice] would overwrite it.
      // Deliberately still the TAG string, not ai_categories: this is a "leave it
      // alone" guard, and tags are the broader set. A legacy copy has no recorded
      // verdict, so switching this to ai_categories would make the guard blind and
      // let a propagation clobber categories that copy already had.
      const ownCategorySlugs = extractCategorySlugs(row.tags || '', getCategorySlugSet(rt.storage));
      if (ownCategorySlugs.length > 0) continue;
      // A filter in THIS copy's account with "Skip AI checks" keeps the AI's
      // verdict off it too, even one reached in another account. Unreadable
      // rules: leave the copy to its own pipeline, which asks again.
      const linkedEmail = await (rt.storage as any).getEmail?.(row.id);
      if (!linkedEmail || await filterAiVerdict(rt.storage as any, linkedEmail) !== 'run') continue;
      const oRepos = (rt.storage as any).getRepositories();
      // Back-fill this copy AND mark it done — even if it's still unread + pending.
      // A dual-delivered message is identical content, so it must be categorized
      // ONCE and shared. If we left an unread+pending copy to self-categorize, its
      // own (non-deterministic) run could return EMPTY and then STRIP the label we
      // just applied — the [reminders]->[]->removeLabel flip-flop. Marking it done
      // here means it never self-categorizes, so the categories can't diverge.
      // saveEmailCategoriesBatch stamps agent_status='done' + the category tags.
      oRepos.ai.saveEmailCategoriesBatch([{ emailId: row.id, categories: cats, isSpam: false, reasoning: 'propagated from a linked account (same message)', processedAt: now, confidence: 0.9 }]);
      // The propagated copy inherits the SOURCE's verdict, so it must inherit the
      // record of it too — it never runs its own P2, and without this its
      // ai_categories would stay NULL and its labels would never be mirrored.
      oRepos.agent?.recordAiCategories?.(row.id, encodeAiCategories(categories));
      // Carry the source's priority score so the back-filled copy still sorts by
      // Importance — it skips its own scoring pass now that it won't self-process.
      if (priority) oRepos.agent?.markAgentDone?.(row.id, priority);
      // Live badge for the propagated copy.
      getMainWindow()?.webContents.send('pipeline:email-processed', { emailId: row.id, categories });
      // Mirror the label onto THIS linked account's OWN server too — not just the
      // in-app badge — so the "single AI call → label on BOTH servers" holds for
      // a copy that was already read (it never runs its own P2, so nothing else
      // would label it). Best-effort, uses the linked account's own engine.
      const linkedStorage = rt.storage;
      void (async () => {
        try {
          const oEmail = await (linkedStorage as any).getEmail?.(row.id);
          if (oEmail?.uid) await mirrorCategoryLabels(linkedStorage, oEmail, categories);
        } catch { /* best-effort server label; badge already applied */ }
      })();
    } catch { /* skip a failing account */ }
  }
}

// When categorization hits a TERMINAL provider error (bad key, no credits,
// cai_account_required), retrying every 30s just spams a doomed request
// and the failure stays invisible. Instead we surface the Fix banner once and
// PAUSE background categorization until the user re-configures the provider
// (setAIConfig clears this) or the pause ends. A provider that cannot be reached
// is asked less and less often instead (noteProviderFailure).
const AI_TERMINAL_PAUSE_MS = 15 * 60_000;
let aiPausedUntil = 0;
/**
 * No AI call now. Asleep counts as paused: a Mac wakes for seconds now and then, too
 * short for an answer, and each cut-off request would look like the provider failing.
 */
const aiPaused = (): boolean => Date.now() < aiPausedUntil || getSystemSuspended();
let lastAIErrorReason = '';
// Cross-account category reconciliation cadence (0 = run on the first poll).
let lastReconcileAt = 0;
let lastPollMaintenanceAt = 0;
function surfaceTerminalAIError(err: unknown): { terminal: boolean; kind: string; paused: boolean } {
  // The terminal/global decision is extracted to a pure, unit-tested policy
  // (decideAIErrorPolicy); the side effects (pause deadline + renderer banner)
  // stay here. A per-email 'client' 4xx is terminal but NOT global — it must not
  // pause the whole mailbox; only auth/credit (provider-wide) pause everything.
  const decision = decideAIErrorPolicy(err);
  if (!decision.terminal) return { terminal: false, kind: decision.kind, paused: false };
  if (!decision.pauseGlobally) return { terminal: true, kind: decision.kind, paused: false };
  aiPausedUntil = Date.now() + AI_TERMINAL_PAUSE_MS;
  // Reuse the categorization error channel the renderer already listens on
  // (helpers.ts onError → reportAIUnhealthy raises the "AI inactive / Fix"
  // banner for terminal errors). De-dupe so we don't spam identical banners.
  if (lastAIErrorReason === decision.reason) return { terminal: true, kind: decision.kind, paused: true };
  lastAIErrorReason = decision.reason;
  logger.warn(`[Pipeline] Terminal AI error — pausing categorization ${Math.round(AI_TERMINAL_PAUSE_MS / 60000)}min: ${decision.reason}`);
  showAIFailure(decision);
  return { terminal: true, kind: decision.kind, paused: true };
}

/** Raise the window's "AI is inactive / Fix" banner with one of classifyAIError's fixed sentences. */
function showAIFailure(failure: { kind: string; status?: number; reason: string }): void {
  try {
    const { kind, status, reason } = failure;
    getMainWindow()?.webContents.send('ai-categorization:error', { message: reason, terminal: true, kind, status, reason });
  } catch { /* window gone */ }
}

/** Failures of the provider or the way to it. Any other says something about the one email that was sent. */
const PROVIDER_FAILURES: ReadonlySet<string> = new Set(['rate_limit', 'upstream', 'timeout', 'network', 'server']);
/** This many failures in a row, and the provider is taken to be down. */
const PROVIDER_DOWN_AFTER = 3;
/** How long the pipeline then waits before asking again, longer each time. */
const PROVIDER_RETRY_PAUSES_MS = [60_000, 120_000, 300_000, 600_000] as const;
let providerFailuresInARow = 0;
let providerSuccesses = 0;
/** How many answers the provider had given when each email last failed. */
const successesAtFailure = new Map<string, number>();
/** Mail given up on is queued again with the provider's next answer: once per launch, and after each outage. */
let requeueOnNextAnswer = true;
/**
 * Mail was closed without a verdict since the provider was set up, because its calls failed
 * or there was no provider: queue it again when the user changes the setup.
 */
let gaveUpOnMail = false;

/**
 * One categorization call threw. True when the provider is at fault: the email costs no
 * strike and waits. False when this one email is: the provider rejects it, or it fails
 * again and again while other mail gets through, and without a limit it would be sent
 * for ever.
 */
function noteProviderFailure(emailId: string, error: unknown, stopped: AbortSignal | undefined): boolean {
  // The app is closing, or the computer went to sleep under the request.
  if (stopped?.aborted || getSystemSuspended()) return true;
  // The user switched the AI off under it: the next pass closes the mail as "AI is off".
  if (error instanceof AISwitchedOffError) return true;
  const failure = surfaceTerminalAIError(error);
  if (failure.paused) {
    requeueOnNextAnswer = true;
    return true;
  }
  if (!PROVIDER_FAILURES.has(failure.kind)) return false;
  const answersThen = successesAtFailure.get(emailId);
  if (successesAtFailure.size > 1_000) successesAtFailure.clear();
  successesAtFailure.set(emailId, providerSuccesses);
  if (answersThen !== undefined && providerSuccesses > answersThen) return false;

  providerFailuresInARow += 1;
  const outage = providerFailuresInARow - PROVIDER_DOWN_AFTER;
  if (outage < 0) return true;
  requeueOnNextAnswer = true;
  const pause = PROVIDER_RETRY_PAUSES_MS[Math.min(outage, PROVIDER_RETRY_PAUSES_MS.length - 1)]!;
  aiPausedUntil = Date.now() + pause;
  const decision = decideAIErrorPolicy(error);
  logger.warn(`[Pipeline] The AI provider does not answer (${decision.kind}) — asking again in ${Math.round(pause / 60_000)}min, mail waits`);
  // A blip is over by the first retry; only a failure that outlasts it is worth a banner.
  if (outage > 0 && lastAIErrorReason !== decision.reason) {
    lastAIErrorReason = decision.reason;
    showAIFailure(decision);
  }
  return true;
}

/** The provider answered: take the banner down, and queue the mail earlier failures cost a verdict. */
function noteProviderAnswer(emailId?: string): void {
  providerSuccesses += 1;
  providerFailuresInARow = 0;
  if (emailId !== undefined) successesAtFailure.delete(emailId);
  if (lastAIErrorReason) {
    lastAIErrorReason = '';
    // Not emitAiPipelineStatus: that reports only a provider that came or went.
    getMainWindow()?.webContents.send('ai:pipeline-status', { available: true, reason: '' });
  }
  if (requeueOnNextAnswer) requeueGivenUpMail();
}

/** Another part of the app got an answer from the provider this pipeline waits for: go on now. */
function noteAnswerElsewhere(provider: AskedProvider): void {
  // Core's config does not declare the fields that name the provider (see oauthSignInOfAIConfig).
  if (!aiConfig || !isSameProvider(provider, aiConfig as AskedProvider)) return;
  const waited = Date.now() < aiPausedUntil;
  aiPausedUntil = 0;
  noteProviderAnswer();
  if (!waited) return;
  logger.info('[Pipeline] the AI provider answers again — sorting goes on');
  startAllWaitingMail();
}

/**
 * The user asked for the mail that waits. The provider is asked now, not when the pause
 * ends; if it still fails, the banner says so again, also when it was dismissed.
 */
function sortWaitingMailNow(): void {
  aiPausedUntil = 0;
  lastAIErrorReason = '';
  startAllWaitingMail();
}

/** In every open account; the poll then sorts it. */
function requeueGivenUpMail(): void {
  requeueOnNextAnswer = false;
  gaveUpOnMail = false;
  let queued = 0;
  for (const storage of openStorages()) {
    try {
      queued += storage?.getRepositories()?.agent?.requeueGivenUpForAgent?.(AUTO_BACKLOG_RECENT_CAP()) ?? 0;
    } catch (error) {
      logger.warn(`[Pipeline] could not queue an account's unsorted mail again: ${failureCause(error)}`);
    }
  }
  if (queued > 0) logger.info(`[Pipeline] ${queued} email(s) that got no verdict from the AI provider are queued again`);
}
let aiConfig: AIProviderConfig | null = null;
/** The renderer pushed a provider config in this process (see restorePersistedAIConfig). */
let aiConfigPushed = false;
/** Bumped by each push and by "no provider": a push that was overtaken while it waited must not apply. */
let aiConfigPushes = 0;

/**
 * Main refused the AI provider's address (`AIEndpointRefusedError`: not HTTPS,
 * and not a model server on this computer). No mail may go there — nor keep
 * going to whichever provider was set before, which the user has moved away
 * from — so the pipeline is left with none. The reason goes to the renderer on
 * the channel its "AI inactive / Fix" banner already listens to, and is kept
 * as the last AI error for the diagnostic snapshot.
 */
/**
 * The refusals that are about the provider's ADDRESS (AI_ENDPOINT_REFUSALS).
 * Only these make the saved config one never to bring back after a restart. A
 * refusal about the key (a keychain locked for now, a key to enter again) says
 * nothing about the config, and clearing on it would delete a working setup
 * because the keychain was briefly unreadable. A positive list on purpose: a
 * reason added later keeps the saved config until someone lists it here.
 */
const ADDRESS_REFUSALS: ReadonlySet<string> = new Set(['invalid', 'insecure', 'credentials'] satisfies AIEndpointRefusal[]);

function refuseAIConfig(error: AIEndpointRefusedError): void {
  aiConfig = null;
  lastAIErrorReason = aiRefusalSentence(error.reason);
  // The reason, not the message: the message describes the address it refused.
  logger.warn(`[Pipeline] AI provider refused — background AI is off until it is fixed: ${error.reason}`);
  emitAiPipelineStatus();
  reportAIEndpointRefused(error);
}

/**
 * The one refusal that says nothing lasting: the saved key could not be READ
 * right now (a keychain locked or not ready yet, the core DB busy). Its
 * sentence says "try again in a moment", so main does: the config is kept and
 * tried again on {@link AI_KEY_RETRY_DELAYS_MS} (a bounded backoff, so a
 * keychain that stays locked is not asked forever). Every other refusal is
 * about the address or the key itself, and only the user can fix those.
 */
function isTransientKeyRefusal(error: AIEndpointRefusedError): boolean {
  return error.reason === 'key-unavailable';
}

/** When a config refused for an unreadable key is tried again: about 19 minutes in all, then left to the user. */
export const AI_KEY_RETRY_DELAYS_MS: readonly number[] = Object.freeze([15_000, 30_000, 60_000, 120_000, 300_000, 600_000]);

let aiKeyRetryTimer: ReturnType<typeof setTimeout> | null = null;

function cancelAIKeyRetry(): void {
  if (aiKeyRetryTimer) { clearTimeout(aiKeyRetryTimer); aiKeyRetryTimer = null; }
}

/**
 * Try `config` again later — the RAW config (the renderer's push, or the one
 * restored from disk), for the push `push` it belongs to. A newer push, or
 * "no provider", bumps `aiConfigPushes`, and this retry then does nothing:
 * what the renderer wants now wins.
 */
function scheduleAIKeyRetry(config: AIProviderConfig, push: number, attempt = 0): void {
  // An older push answered late: the newer one owns the retry, if any.
  if (push !== aiConfigPushes) return;
  cancelAIKeyRetry();
  const delay = AI_KEY_RETRY_DELAYS_MS[attempt];
  if (delay === undefined) {
    logger.warn(`[Pipeline] the saved AI key still cannot be read after ${attempt} tries — background AI stays off until the provider is saved again`);
    return;
  }
  aiKeyRetryTimer = setTimeout(() => { aiKeyRetryTimer = null; void retryAIKey(config, push, attempt); }, delay);
  aiKeyRetryTimer.unref?.();
}

async function retryAIKey(config: AIProviderConfig, push: number, attempt: number): Promise<void> {
  const current = () => push === aiConfigPushes && !aiConfig;
  if (!current()) return;
  let prepared: AIProviderConfig;
  try {
    prepared = await prepareAIProviderConfig(config);
  } catch (error) {
    if (!current()) return;
    if (isAIEndpointRefusedError(error) && isTransientKeyRefusal(error)) {
      scheduleAIKeyRetry(config, push, attempt + 1);
      return;
    }
    // Readable now, and refused for good (another reason): say so, and stop.
    if (isAIEndpointRefusedError(error)) refuseAIConfig(error);
    else logger.error('[Pipeline] could not set up the AI provider on retry:', errorDiagnostic(error));
    return;
  }
  if (!current()) return;
  logger.info(`[Pipeline] the saved AI key can be read again — background AI is back on (${config.type}/${config.model})`);
  applyPreparedAIConfig(config, prepared);
}

/**
 * Use `prepared` (its key filled in, its bearer attached) from now on, and save
 * the RAW `config` for the next launch. A fresh config lifts any terminal-error
 * pause: the user (re)configured the provider, or its key became readable.
 */
function applyPreparedAIConfig(config: AIProviderConfig, prepared: AIProviderConfig): void {
  cancelAIKeyRetry();
  aiConfig = withChromiumFetch(prepared);
  // Mirror the RAW (pre-bearer, serializable) config to disk so a later main
  // restart can restore it without the renderer re-pushing. Best-effort.
  void savePipelineAIConfig(config);
  aiPausedUntil = 0;
  lastAIErrorReason = '';
  providerFailuresInARow = 0;
  if (gaveUpOnMail) requeueGivenUpMail();
  emitAiPipelineStatus();
}

/**
 * Tell the renderer whether the BACKGROUND pipeline currently has a usable AI
 * provider. Without this the pipeline could sit at hasAI=false for a whole
 * session (e.g. a main-process restart wiped the in-memory aiConfig and the
 * already-mounted renderer never re-pushed it) while every mail is silently
 * "skipped (AI not ready)" — categorization, chat extraction and contact
 * enrichment all quietly off, with zero user-facing signal. The renderer maps
 * this onto the existing AI-health banner (and attempts a self-heal re-push).
 *
 * Transition-guarded: only fires on an actual available<->unavailable change,
 * so it's safe to call it liberally (every setter + every poll tick). The
 * "unavailable" edge is only ever emitted from the 30s poll tick, never at
 * init — that grace period lets the renderer push its config on mount without
 * a spurious banner flash on every normal startup.
 */
let _lastAiAvailableEmitted: boolean | null = null;
function emitAiPipelineStatus(): void {
  const available = !!aiConfig;
  if (available === _lastAiAvailableEmitted) return;
  _lastAiAvailableEmitted = available;
  getMainWindow()?.webContents.send('ai:pipeline-status', {
    available,
    reason: available
      ? ''
      : 'No AI provider connected — background AI (sorting, chat summaries and contact info) is paused.',
  });
}

let abortController: AbortController | null = null;
let unsubscribeSync: (() => void) | null = null;
let unsubscribeBodyReady: (() => void) | null = null;
let pollingTimer: ReturnType<typeof setInterval> | null = null;
const processingLock = new Set<string>();
/**
 * serviceConfig carries runtime context that travels with the pipeline:
 * - userEmail: the account address we're drafting as
 * - userName / profileTitle / profileCompany: pushed from the renderer-side
 *   Profile settings (localStorage can't be read from main process directly)
 */
let serviceConfig: Partial<UnifiedPipelineConfig> & {
  userEmail?: string;
  userName?: string;
  profileTitle?: string;
  profileCompany?: string;
} = {};

/**
 * Merge user-profile fields into serviceConfig. Called from the agent:setConfig
 * IPC handler when the renderer saves Profile Information in Settings.
 */
export function setPipelineUserProfile(profile: {
  userName?: string;
  profileTitle?: string;
  profileCompany?: string;
  userEmail?: string;
}): void {
  if (profile.userName !== undefined) serviceConfig.userName = profile.userName;
  if (profile.profileTitle !== undefined) serviceConfig.profileTitle = profile.profileTitle;
  if (profile.profileCompany !== undefined) serviceConfig.profileCompany = profile.profileCompany;
  if (profile.userEmail) serviceConfig.userEmail = profile.userEmail;
}

/**
 * Get the current user-email the pipeline is drafting as. Empty if unknown.
 */
export function getPipelineUserEmail(): string {
  return serviceConfig.userEmail || '';
}

/** The name an AI draft's From shows: the one sent mail shows. One that cannot be read is left out, as when sending. */
function draftSenderName(accountId: string | null, address: string): string | undefined {
  try {
    return readSenderName(accountId, address) ?? undefined;
  } catch (error) {
    logger.warn('[Pipeline] Saving the draft without a name in From: it could not be read:', errorDiagnostic(error));
    return undefined;
  }
}

/**
 * Get the current user-display-name the pipeline is drafting as.
 */
export function getPipelineUserName(): string {
  return serviceConfig.userName || '';
}

/**
 * Get the AI provider config the pipeline is using (null when not
 * configured). aiConfig itself is module-local — external consumers
 * (the Inbox Agent) must go through this getter.
 */
export function getPipelineAIConfig(): AIProviderConfig | null {
  return aiConfig;
}

/** The OAuth sign-in an AI provider config runs on; null for an API-key provider. */
function oauthSignInOfAIConfig(config: object | null | undefined): { provider: OAuthProviderId; email: string } | null {
  // Core's AIProviderConfig does not declare these: the renderer adds them, and
  // they travel with the config through prepareAIProviderConfig and the saved copy.
  const c = config as { authMethod?: string; oauthProvider?: OAuthProviderId; oauthEmail?: string } | null | undefined;
  if (c?.authMethod !== 'oauth' || !c.oauthProvider || !c.oauthEmail) return null;
  return { provider: c.oauthProvider, email: c.oauthEmail };
}

/** Stop using the current provider: nothing is sent to it, nothing waits on it. */
function dropLiveAIConfig(): void {
  aiConfig = null;
  aiPausedUntil = 0;
  lastAIErrorReason = '';
}

/**
 * Re-check that the OAuth account backing the AI provider still exists, and
 * DISABLE the AI pipeline if it's gone. The Sarv OAuth session powers BOTH the
 * mailbox and the LLM, so removing the Sarv account deletes the token the
 * categorizer relies on — after which every categorization throws "No OAuth
 * account for sarv:…" forever. Call this after an account is removed: if the AI
 * config is OAuth-backed and its account is missing, clear the config (stops the
 * error spam) and surface "AI not configured" so the user reconnects a provider.
 * No-op for API-key providers or when the account is still present. Returns true
 * if it disabled AI.
 *
 * Checks the live config as well as the saved one, because the live one is what
 * calls the provider: a saved copy that cannot be read, or that belongs to
 * another provider, must not keep a dead session running. An unreadable token
 * store throws instead (unknown is not gone), and nothing is disabled.
 */
export async function disablePipelineAIIfProviderRemoved(): Promise<boolean> {
  const live = oauthSignInOfAIConfig(aiConfig);
  let saved: ReturnType<typeof oauthSignInOfAIConfig> = null;
  try {
    saved = oauthSignInOfAIConfig(loadPipelineAIConfigSync());
  } catch (error) {
    logger.warn(`[Pipeline] could not read the saved AI config: ${failureCause(error)}`);
  }
  const liveGone = !!live && !(await getOAuthAccount(live.provider, live.email));
  const savedGone = !!saved && !(await getOAuthAccount(saved.provider, saved.email));
  if (!liveGone && !savedGone) return false; // provider account still present — nothing to do

  if (liveGone) dropLiveAIConfig();
  if (savedGone) {
    try { await clearPipelineAIConfig(); } catch { /* best-effort */ }
  }
  const gone = liveGone ? live! : saved!;
  // The sign-in's label, never its address (CLAUDE.md, Logging).
  logger.warn(`[Pipeline] AI provider ${oauthSignInLogLabel(gone.provider, gone.email)} was removed — disabling AI until a provider is reconnected`);
  emitAiPipelineStatus();
  return true;
}

/**
 * The renderer has no AI provider any more (the last one was removed, in Settings
 * or with the account behind it), so main must stop using its copies now, not at
 * the next launch: the privacy policy tells users that removing the provider stops
 * all AI processing. Not the same as AI Assist being off, which leaves the
 * provider in place for the features the user asks for directly.
 */
function forgetPipelineAIConfig(): void {
  // A saved config still being restored, or a push still reading the vault, must
  // not come back after this.
  aiConfigPushed = true;
  aiConfigPushes++;
  cancelAIKeyRetry();
  // The manual categorization run holds its own copy of the provider.
  getAICategorizationService()?.stop();
  // An earlier run may have closed mail for want of a provider, too.
  gaveUpOnMail = true;
  if (!aiConfig) return;
  dropLiveAIConfig();
  logger.info('[Pipeline] no AI provider configured — background AI is off');
  emitAiPipelineStatus();
}

const POLLING_INTERVAL_MS = 30_000;
// How often the poll runs its non-essential maintenance: the stuck-row heal,
// the read/spam sweep, the UI stats emit, and the diagnostic file write. These
// don't need 30s freshness, so throttling them off the fetch cadence keeps them
// from blocking the event loop every 30s. The bounded, index-backed work-fetch
// (and the cheap index-only backlog counts) still run every poll.
const POLL_MAINTENANCE_INTERVAL_MS = 120_000; // 2 min
// Background auto-categorization only reaches into the N most-recent emails.
// New mail always falls inside this window (so it's categorized in real time),
// while a large historical backlog is left alone rather than spending LLM calls
// on it unattended.
//
// N is the user's "AI Processing Limit" setting, pushed in from the renderer and
// persisted — see ai-backlog-cap.ts. It was a hardcoded 500 whose comment
// claimed it mirrored that setting; it did not, and raising the setting moved
// nothing. Read through a function (not captured once) so a change takes effect
// on the next tick instead of at the next restart.
const AUTO_BACKLOG_RECENT_CAP = (): number => getAutoBacklogCap();

// How old a body-less 'pending' email must be before the poll gives up on it
// and finalizes it uncategorized. Long enough that a body still in the download
// queue is never cut short (phase 1 grabs it the moment it lands), short enough
// that a body that is never coming — see the known body-fetch failure modes —
// cannot park the AI progress bar below 100% indefinitely.
const STUCK_AGENT_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

// How many pending category-label mirrors to drain per account per poll tick.
// Small + gradual so a big burst/backlog catches up over successive 30s ticks
// without a Gmail API burst (each email may issue label GET/PATCH + a STORE op).
const LABEL_DRAIN_BATCH = 12;

/**
 * user_feedback marker on an agent_decisions row meaning "this reply was
 * actually SENT via SMTP by the agent" (status stays 'auto', matching the
 * existing convention of status 'auto' + a feedback marker string). The
 * dashboard uses it to keep sent replies out of "Drafts ready", and the
 * thread-supersede step uses it to never relabel sent history.
 */
export const REPLY_SENT_FEEDBACK = 'reply-sent-by-agent';

// ========== Public API ==========

// Config from an initializeUnifiedPipeline() call that bailed on missing storage.
let pendingPipelineInit: { config?: any; providerConfig?: any } | null = null;
let pipelineInitRetryTimer: NodeJS.Timeout | null = null;

/**
 * Self-healing retry: while a pipeline init is pending (storage wasn't ready),
 * poll until storage exists and complete the init, then stop. This makes the
 * pipeline recover on its OWN regardless of what eventually provides storage
 * (account connect, switch, DB open) — so a transient "storage not ready" never
 * leaves categorization permanently dead.
 */
function schedulePipelineInitRetry(): void {
  if (pipelineInitRetryTimer) return;
  pipelineInitRetryTimer = setInterval(() => {
    if (!pendingPipelineInit) {
      if (pipelineInitRetryTimer) { clearInterval(pipelineInitRetryTimer); pipelineInitRetryTimer = null; }
      return;
    }
    if (getStorage()) retryPipelineInitOnConnect();
  }, 8000);
  pipelineInitRetryTimer.unref?.();
}

/**
 * Complete a deferred pipeline init now that storage should be available. Called
 * on account connect (immediate) and by the self-healing timer (safety net).
 */
export function retryPipelineInitOnConnect(): void {
  if (!pendingPipelineInit || !getStorage()) return;
  const { config, providerConfig } = pendingPipelineInit;
  pendingPipelineInit = null;
  // Prefer the PERSISTED agent config over the stale boot config captured when we
  // deferred. While deferred (first launch / onboarding, no account yet) the
  // renderer's agent:setConfig push could only save the AI-Assist `enabled` switch
  // to disk — there was no live pipeline to apply it to. Rebuilding from the boot
  // config alone left a first-time "login with Sarv" categorization DISABLED until
  // a manual toggle. Re-reading loadAgentConfig() here picks up that persisted
  // switch so it comes up in the user's real state.
  const merged = resolveDeferredPipelineConfig(config, loadAgentConfig());
  logger.info(`[Pipeline] storage now available — running deferred init (enabled=${merged.enabled})`);
  initializeUnifiedPipeline(merged, providerConfig);
}

export function initializeUnifiedPipeline(
  config?: Partial<UnifiedPipelineConfig> & { userEmail?: string },
  providerConfig?: AIProviderConfig,
): void {
  // Register the pipeline IPC handlers FIRST — unconditionally — so
  // setCategoryLabels / syncCategoryLabels / removeCategoryLabels (and
  // setAIConfig) exist even when storage isn't ready yet. Previously these were
  // registered AFTER the storage guard, so a transient "Storage not available"
  // left them unregistered ("No handler registered").
  registerPipelineIPC();
  startContactClassificationRefresh();

  const storage = getStorage();
  if (!storage) {
    // No active-account storage yet (e.g. no legacy sarvinbox.db and the active
    // account hasn't been claimed as "current" at this instant). DON'T give up
    // permanently — remember the config and retry once an account connects, so
    // categorization actually starts instead of silently never running.
    logger.warn('[Pipeline] storage not ready — deferring init (will retry automatically)');
    pendingPipelineInit = { config, providerConfig };
    schedulePipelineInitRetry();
    return;
  }
  pendingPipelineInit = null;
  if (pipelineInitRetryTimer) { clearInterval(pipelineInitRetryTimer); pipelineInitRetryTimer = null; }

  const repos = (storage as any).getRepositories();
  if (!repos?.agent) { logger.error('[Pipeline] Agent repo not available'); return; }

  serviceConfig = config || {};
  // Only (re)set aiConfig when this call actually carries a provider config.
  // A re-init WITHOUT one (e.g. the deferred/self-heal path, or a plain
  // reinitialize) must PRESERVE whatever config the renderer already pushed via
  // pipeline:setAIConfig — otherwise it clobbers it to null and every email is
  // "skipped (AI not ready)" forever. Passing a providerConfig still updates it.
  if (providerConfig) {
    aiConfig = withChromiumFetch(providerConfig);
  } else if (!aiConfig) {
    // Fresh main-process start (module reloaded → aiConfig null) and no config
    // was handed in. Restore the last provider config the renderer pushed,
    // persisted encrypted on disk, so the pipeline comes up AI-ready WITHOUT
    // waiting for the renderer to re-push — the durable fix for "AI silently
    // off after a restart" and the 30s categorization skip-loop. Re-prepare it
    // exactly as the pipeline:setAIConfig handler does: saved key filled in,
    // OAuth fresh-token resolver re-attached.
    const persisted = loadPipelineAIConfigSync();
    if (persisted) {
      // Async: the saved API key comes from the vault (the persisted config
      // names it by providerId, never carries it). aiConfig stays unset until
      // it's ready — the same "AI not ready" state as before any restore —
      // and is not applied if the renderer pushed a fresh config meanwhile.
      void restorePersistedAIConfig(persisted as unknown as AIProviderConfig);
    }
  }
  // Emit the "available" edge only when we actually have a config — never a
  // false edge at init (that would flash the "AI paused" banner on every normal
  // startup; the 30s poll tick reports genuine unavailability instead).
  if (aiConfig) emitAiPipelineStatus();
  abortController = new AbortController();
  const userEmail = serviceConfig.userEmail || '';

  // Seed this account now; background accounts are seeded on their first read.
  // The shared helper preserves edits and avoids per-email seed writes.
  try {
    ensureBundledAgentPrompts((repos as any).prompts);
  } catch (err) {
    logger.warn('[Pipeline] Failed to seed prompt templates:', errorDiagnostic(err));
  }

  // Create UnifiedPipeline
  pipeline = new UnifiedPipeline(
    {
      // The email's own account, like every callback below: a decision saved in the
      // launch account's database is refused there (its email does not exist), and
      // the reply that decision was for was then never drafted.
      agentStorage: { saveDecision: (decision) => pRepos().agent.saveDecision(decision) },
      // Getters: one pipeline sorts every account, and each email is judged by the
      // address and name of its own.
      get userEmail() { return identityOf(pStorage()).email; },
      get userName() { return identityOf(pStorage()).name; },
      get userAliases() { return identityOf(pStorage()).addresses; },
      callAI: async (sys: string, msg: string) => {
        if (!aiConfig || !aiAssistStillOn()) throw new AISwitchedOffError();
        return callAIWithRetry(stoppable(aiConfig, aiAssistStillOn), sys, msg, abortController?.signal);
      },
      // Storage callbacks resolve against the account CURRENTLY being processed
      // (pStorage()/pRepos()), not the account that was active at init — so a
      // background account's email is read from and categorized into ITS OWN db.
      getEmail: (id: string) => pStorage().getEmail(id),
      getFolder: (id: string) => pStorage().getFolder(id),
      getFolders: () => pStorage().getFolders(),
      getSenderContextBatch: (emails: string[]) => {
        const storage = pStorage();
        return readCategorizationSenderHistory(emails, {
          legacy: senders => storage.getSenderContextBatch(senders),
          human: senders => storage.getRepositories().agent.getUnreadReviewSenderContextBatch(senders),
        });
      },
      getThreadDepths: (ids: string[]) => { try { return (pStorage() as any).getThreadDepths(ids); } catch { return {}; } },
      getSenderRepetitionStats: (emails: string[]) => { try { return (pStorage() as any).getSenderRepetitionStats(emails); } catch { return { sameSubject: {}, totalEmails: 0 }; } },
      getEnabledCategoryDefinitions: () => { try { return (pStorage() as any).getEnabledCategoryDefinitions(); } catch { return []; } },
      saveEmailCategoriesBatch: (batch) => { try { return pRepos().ai.saveEmailCategoriesBatch(batch); } catch { return 0; } },
      executeAction: (emailId, action) => executeAgentAction(pStorage(), emailId, action),
      // Goes through the storage facade rather than reaching into `.db`: the
      // contact directory is shared across accounts and lives in an ATTACHed
      // schema, so the table name is qualified in exactly one place.
      getContactType: (email: string): ContactType => {
        try { return (pStorage().getContactType(email) as ContactType) || 'unknown'; }
        catch { return 'unknown'; }
      },
      getImportanceScore: (emailId: string) => {
        try {
          const row = (pStorage() as any).db?.prepare?.('SELECT importance_score FROM emails WHERE id = ?')?.get(emailId);
          return row?.importance_score || 0;
        } catch { return 0; }
      },
      getCategoryCorrelations: (slugs) => { try { return pRepos().agent.getAllCategoryCorrelations(slugs); } catch { return {}; } },
      saveNotes: (notes) => { try { return pRepos().agent.addNotesBatch(notes); } catch { return 0; } },
      getNotesForPrompt: (email) => { try { return pRepos().agent.getNotesForPrompt(email); } catch { return ''; } },
      getPromptTemplate: (id: string) => {
        try {
          const promptRepo = (pRepos() as any)?.prompts;
          return readBundledAgentPrompt(promptRepo, id, error => logger.warn('[Pipeline] Failed to upgrade this account\'s prompt defaults:', errorDiagnostic(error)));
        }
        catch { return null; }
      },
      // Addressing gate — core uses this to strip needs_response (and
      // block auto-draft) for emails the user isn't addressed in. Fails open
      // when the account's addresses aren't all known, so the model's answer
      // stands instead of needs_response silently dropping across the board.
      isUserAddressed: (enriched) => {
        const own = identityOf(pStorage());
        if (!own.email || !own.aliasesKnown) return true;
        return isAddressedTo(enriched.toAddress, own.addresses) || isUserMentionedInBody({ cleanBody: enriched.body }, own);
      },
    },
    config,
  );

  // Create BehaviorIntelligence (primary scorer)
  // The storage-backed deps resolve against the CURRENTLY-PROCESSING account's
  // db (pStorage()/pRepos()), not the account active at init — otherwise a
  // background account's email is scored against the active account's
  // reply/read/thread history, yielding a wrong priority_score/tier. Mirrors the
  // categorization callbacks. Falls back to the active account when no email is
  // being processed.
  intelligence = new BehaviorIntelligence({
    get userEmail() { return identityOf(pStorage()).email; },
    get userName() { return identityOf(pStorage()).name; },
    getSenderSignalData: (s: string) => pRepos().agent.getSenderSignalData(s, identityOf(pStorage()).email),
    getThreadParticipation: (t: string) => pRepos().agent.getThreadParticipation(t, identityOf(pStorage()).email),
    getContactType: (e: string) => {
      try { return pStorage().getContactType(e); }
      catch { return 'unknown'; }
    },
    getPeakHours: () => pRepos().agent.getPeakActivityHours(),
  });

  // Start triggers immediately — the pipeline is usable right away (it just lacks
  // sender-memory personalization until the deferred learning finishes).
  startEventTrigger();
  startPollingTrigger();

  // Boot path: use the body-free lite stats. getPipelineStats() filters on
  // hasBodyClause (LENGTH(TRIM(body)) over every row), a full multi-GB body scan
  // that took ~13s cold and blocked createWindow. These raw status counts are
  // index-only (milliseconds); the precise eligible/done figures follow from the
  // first poll tick, off the startup critical path.
  const pStats = repos.agent.getPipelineStatsLite();
  logger.info(`[Pipeline] Initialized — event+30s poll | emails: total=${pStats.totalEmails} ext_status_pending=${pStats.extractionStatusPending} agent_status_pending=${pStats.agentStatusPending} | hasAI=${!!aiConfig} | userEmail=${userEmail ? 'known' : 'none'}`);

  // Learning from stored mail reads the whole mailbox: one paced run, shared with
  // agent:setConfig, once a day at most and never on this path.
  startAgentLearning(userEmail);
  // An account added just now may not have been listed yet when the config was
  // made. Keep any address already set.
  if (!serviceConfig.userEmail) serviceConfig.userEmail = resolveAccountEmail(storage);
}

export function getUnifiedPipeline(): UnifiedPipeline | null { return pipeline; }

export function updatePipelineAIConfig(config: AIProviderConfig): void { aiConfig = withChromiumFetch(config); emitAiPipelineStatus(); }

export function stopUnifiedPipeline(): void {
  stopContactClassificationRefresh();
  stopAgentLearning();
  if (unsubscribeSync) { unsubscribeSync(); unsubscribeSync = null; }
  if (unsubscribeBodyReady) { unsubscribeBodyReady(); unsubscribeBodyReady = null; }
  if (pollingTimer) { clearInterval(pollingTimer); pollingTimer = null; }
  setPipelineSignals(null);
  if (abortController) { abortController.abort(); abortController = null; }
  pipeline = null;
  intelligence = null;
  processingLock.clear();
  replyAttempted.clear();
  withoutVerdict.flush();
  logger.info('[Pipeline] Stopped');
}

// ========== Sequential Flow: P1 (extraction) → P2 (agent) ==========

// `_threadId` is kept for the callers' signature; Pipeline 1 no longer needs it.
async function processEmail(emailId: string, _threadId: string, storage: any = getStorage()): Promise<void> {
  if (processingLock.has(emailId)) return;
  processingLock.add(emailId);

  try {
    // Pipeline 1: the extraction gate — on the email's OWN account storage.
    await runPipeline1(emailId, storage);

    // Pipeline 2: Agent intelligence (only after P1) — same account storage.
    await runPipeline2(emailId, storage);
  } finally {
    processingLock.delete(emailId);
  }
}

// ========== Pipeline 1: Conversation Extraction ==========

/**
 * Pipeline 1 is now only the gate Pipeline 2 waits on: mark the email's
 * extraction done at once, on its OWN account's storage.
 *
 * It used to send the renderer a whole-thread extraction request (a channel
 * since removed) and then poll for the result once a second for up to five
 * seconds — per email, so every multi-email thread stalled the
 * pipeline for 5 s, for a result no drafter needs any more: the reply
 * drafter's context comes from `buildThreadMessages` (thread-context.ts),
 * which uses the first-email split cache when it holds a split and the raw
 * first email otherwise. The split itself is computed by the chat view on open
 * and by the background job, never on this path.
 *
 * `extraction_status` keeps gating Pipeline 2 exactly as before.
 */
export async function runPipeline1(emailId: string, storage: any = getStorage()): Promise<void> {
  if (!storage) return;
  try {
    storage.getRepositories()?.agent?.markExtractionDone(emailId);
  } catch (error) {
    logger.error(`[Pipeline] P1 error for ${emailId}:`, errorDiagnostic(error));
  }
}

// ========== Pipeline 2: Agent Intelligence ==========

/** AI Assist is off, or there is no provider: new mail gets no verdict. False while the window has not said yet. */
function noVerdictWillCome(): boolean {
  const cfg = pipeline?.getConfig();
  if (!cfg || cfg.assistReady === false) return false;
  return !isAIAssistOn(cfg.enabled) || !(aiConfig || loadPipelineAIConfigSync());
}

/** Tell the user about one new email. Without `categories` the AI gave no verdict and none is coming. */
function announceNewMail(storage: any, email: any, categories?: string[]): void {
  notifyNewMail({
    emailId: email.id,
    accountId: getAccountIdForStorage(storage) ?? '',
    fromName: email.fromName,
    fromAddress: email.fromAddress,
    subject: email.subject,
    date: email.date,
    categories,
    noVerdict: !categories,
    tags: email.tags,
    folderId: email.folderId,
  });
}

async function runPipeline2(emailId: string, storage: any = getStorage()): Promise<void> {
  if (!storage) return;

  try {
    const email = await storage.getEmail(emailId);
    if (!email) return;
    if (await isStoredSpam(storage, email)) return;

    // Defense-in-depth: never run AI on a read email. Callers should gate
    // before getting here (polling query does, event trigger does), but if
    // a new code path slips through we short-circuit here and mark done so
    // we don't loop. This mirrors the intent across every trigger.
    if ((email.tags || '').includes('|read|')) {
      const repos = (storage as any).getRepositories();
      repos?.agent?.markAgentGaveUp?.(emailId, {});
      return;
    }

    // A filter with "Skip AI checks" keeps every AI step below away from this
    // email: categorizing, priority, the AI's spam verdict, automatic actions
    // and drafted replies. Marked handled so neither trigger returns to it;
    // unreadable rules leave it pending for the next pass.
    const filterVerdict = await filterAiVerdict(storage, email);
    if (filterVerdict === 'unknown') return;
    if (filterVerdict === 'skip') {
      (storage as any).getRepositories()?.agent?.markAgentGaveUp?.(emailId, {});
      announceNewMail(storage, email);
      return;
    }

    // Skip emails without body — can't categorize or score content without it
    const hasBody = (email.cleanBody && email.cleanBody.length > 0) || (email.rawBody && email.rawBody.length > 0);
    if (!hasBody) {
      if (noVerdictWillCome()) announceNewMail(storage, email);
      // Reset status so polling picks it up later when body is downloaded
      const repos = (storage as any).getRepositories();
      repos?.agent?.db?.prepare?.("UPDATE emails SET agent_status = 'pending' WHERE id = ?")?.run(emailId);
      return;
    }

    // 1. ALWAYS score with BehaviorIntelligence (no LLM needed, pure signals)
    let priorityScore = 0;
    let priorityTier = 'medium';
    let priorityReasoning = '';
    let recommendedAction: string | null = null;

    if (intelligence) {
      // Set THIS email's account as the active processing context so the
      // scorer's storage-backed deps (sender/thread/contact history) read from
      // the email's OWN account db, not the account active at pipeline init.
      // scoreEmail is fully synchronous (no await between set and restore), so
      // nothing interleaves; we save/restore the previous value rather than
      // null it, to avoid clobbering a concurrent categorization's context
      // (that block holds activeProcessingStorage across an await).
      const prevProcessingStorage = activeProcessingStorage;
      activeProcessingStorage = storage;
      try {
        const score = intelligence.scoreEmail(email);
        priorityScore = score.score;
        priorityTier = score.tier;
        priorityReasoning = score.reasoning;
        recommendedAction = score.recommendedAction || null;
      } catch (err) {
        logger.error(`[Pipeline] Scoring error for ${emailId}:`, errorDiagnostic(err));
      } finally {
        activeProcessingStorage = prevProcessingStorage;
      }
    }

    // 2. Run AI categorization + action execution (only if LLM configured and pipeline enabled)
    let categories: string[] = [];
    let executed = false;
    let proposed = false;
    let categorizationFailed = false;
    // The call failed because of the provider, not this email: wait, no strike.
    let providerUnavailable = false;
    let filterDetectedSpam = false;
    // The model's opinion only: shown above the email, never a tag (AiSpamHint).
    let looksLikeSpam = false;
    // Deterministic parse failure only (LLM answered but dropped/mangled THIS
    // email) — distinct from a transient/terminal thrown error. Used to cap
    // retries so an unparseable email doesn't loop through the LLM forever.
    let categorizationParseFailed = false;
    // True when AI Assist is ON but the provider isn't READY right now — its
    // config hasn't been pushed to the pipeline yet (startup / add-provider race)
    // or a terminal-error pause is active. We must NOT mark such an email done:
    // that permanently strands it as "Everything else" and the poll (which only
    // revisits pending rows) never retries it. Leave it pending so it gets
    // categorized the moment the provider becomes ready.
    let categorizationSkipped = false;
    let aiAnswered = false;
    let existingClassification = existingCategoryClassification(email);
    let classificationPending = automaticCategorizationDeferred(email);

    // AI Assist is the ONE switch for sending this mail to the AI provider. Only
    // a real `true` opens it: a value that is not a boolean did not survive
    // storage, and an unreadable switch fails closed (isAIAssistOn).
    const aiEnabled = isAIAssistOn(pipeline?.getConfig().enabled);
    // The window is starting or reconnecting: not the user's answer yet, so no AI
    // call is made and no email is closed as "off" or "no provider".
    const settingsPending = pipeline?.getConfig().assistReady === false;
    // AI is OFF *by the user* (pipeline exists but disabled) — distinct from
    // "AI on but not ready yet" (no config pushed / paused / no pipeline). When
    // the user has AI off we must still FINALIZE the row with its local priority
    // score (markAgentDone), otherwise the score is recomputed every poll and
    // discarded and the row is stranded 'pending' forever — defeating the
    // "Important sort works even with AI off" intent. When AI is merely not
    // ready, we leave it pending to retry once the provider comes online.
    const aiDisabledByUser = !!pipeline && !aiEnabled;

    // Master AI Assist gate — when the user turns AI off in settings we stop
    // categorization *and* the agent. Pure local scoring above still runs
    // (free, useful for Important sort even when AI is off).
    if (existingClassification) {
      categories = existingClassification.categories;
    } else if (classificationPending) {
      categorizationSkipped = true;
    } else if (pipeline && aiConfig && aiEnabled && !settingsPending && !aiPaused()) {
      // Held from here: stopping the pipeline aborts it and then forgets it.
      const stopped = abortController?.signal;
      try {
        // Serialize + set the account context so the pipeline's storage
        // callbacks (esp. saveEmailCategoriesBatch) hit THIS email's account db.
        const result = await runCategorizeExclusive(async () => {
          // While this one waited its turn, an email ahead of it found the provider down,
          // or the user switched AI Assist off.
          if (aiPaused() || !aiAssistStillOn()) return { categories: [], paused: true } as any;
          const current = await storage.getEmail(emailId);
          if (!current || await isStoredSpam(storage, current)) return { categories: [], classificationPending: true, executed: false, proposed: false } as any;
          const authority = existingCategoryClassification(current);
          if (authority) return { categories: authority.categories, classificationSource: authority.source, executed: false, proposed: false } as any;
          if (current && automaticCategorizationDeferred(current)) return { categories: [], classificationPending: true, executed: false, proposed: false } as any;
          // Dual-delivery de-dup: if the SAME message was already categorized in
          // another account, reuse those categories — NO second AI call. Done
          // inside the serialized block so record-then-check can't interleave.
          const sib = findSiblingCategories(email.messageId, storage);
          if (sib) {
            // How many, never the slugs: a custom category's slug is made from
            // the name the user typed, and this line repeats per email.
            logger.info(`[Pipeline:P2] ${emailId} reusing categories from a linked account (same Message-ID) — no AI call: cats=${sib.length}`);
            return { categories: sib, executed: false, proposed: false, fromSibling: true } as any;
          }
          activeProcessingStorage = storage;
          try {
            const r = await pipeline!.processEmail(email);
            if (r?.categorizationError !== undefined) providerUnavailable = noteProviderFailure(emailId, r.categorizationError, stopped);
            else if (r && !r.classificationSource && !r.classificationPending) { aiAnswered = true; noteProviderAnswer(emailId); }
            // Record for sibling copies still to be processed this session.
            if (r && !r.classificationSource && !r.classificationPending && Array.isArray(r.categories)) siblingCache.record(email.messageId, r.categories);
            return r;
          } finally { activeProcessingStorage = null; }
        });
        if (result) {
          categories = result.categories;
          categorizationSkipped = result.paused === true;
          filterDetectedSpam = result.isSpam === true && result.spamByFilter === true;
          looksLikeSpam = result.isSpam === true && !result.classificationSource;
          executed = result.executed;
          proposed = result.proposed;
          if (result.predictedAction) recommendedAction = result.predictedAction;
          categorizationFailed = !!result.categorizationFailed;
          categorizationParseFailed = !!result.categorizationParseFailed;
          // Label mirroring is NOT fired here anymore: it's recorded durably
          // (label_status='pending') and applied in the success branch below, so a
          // disconnected engine / restart / burst can never strand it unlabeled.
        }
      } catch (err) {
        logger.error(`[Pipeline] Categorization error for ${emailId}:`, errorDiagnostic(err));
        providerUnavailable = noteProviderFailure(emailId, err, stopped);
        categorizationFailed = true;
      }
    } else {
      // We did NOT run categorization this pass — either AI Assist is OFF
      // (!aiEnabled), or it's ON but not ready yet (config not pushed / paused),
      // or the pipeline isn't initialized. In every case leave agent_status
      // 'pending' rather than marking the email done-empty: marking done strands
      // it forever as "Everything else" (the poll only revisits pending rows, so
      // it never gets re-categorized once AI turns on / becomes ready). The poll
      // re-selects cheaply and makes NO LLM call while AI is off.
      categorizationSkipped = true;
    }

    // 3. Save results (always — scoring works without LLM). Exception: when the
    // categorize LLM call FAILED (transient) or was SKIPPED because AI wasn't
    // ready yet, leave agent_status pending so the 30s poll retries — marking
    // done here would permanently un-categorize the email.
    const repos = (storage as any).getRepositories();
    // The authoritative classification may have arrived during an AI request.
    // Recheck before storing/mirroring an obsolete result or spreading it to siblings.
    const latest = await storage.getEmail(emailId);
    if (!latest) return;
    if (await isStoredSpam(storage, latest)) {
      // The security filter's verdict may just have filed ordinary mail as Spam.
      // Finalize its score without relabeling, mirroring or notifying about Junk.
      if (filterDetectedSpam) repos?.agent?.markAgentDone(emailId, { priorityScore, priorityTier, priorityReasoning, recommendedAction });
      return;
    }
    // `latest` is non-null here: a vanished email returned above.
    existingClassification = existingCategoryClassification(latest);
    classificationPending = automaticCategorizationDeferred(latest);
    if (existingClassification) {
      categories = existingClassification.categories;
      categorizationFailed = false;
      categorizationParseFailed = false;
      categorizationSkipped = false;
      executed = false;
      proposed = false;
    }
    if (classificationPending) {
      categorizationSkipped = true;
      categorizationFailed = false;
      categorizationParseFailed = false;
      executed = false;
      proposed = false;
    }
    let notifyWithCategories = !!existingClassification;
    let noVerdict = false;
    if (repos?.agent) {
      // Which outcome this pass had, and finalize-or-retry, are decided by the
      // pure helpers in core so the precedence between the arms is unit-tested
      // rather than re-derived from a chain of `else if`s. Every arm here
      // either finalizes or retries under a finite budget — that is what lets
      // the progress bar reach 100% instead of parking on a row nothing will
      // ever revisit.
      // A provider counts as configured if one is LIVE in memory OR persisted on
      // disk from a prior session (a main restart may not have re-applied it yet
      // — that's 'not-ready', not 'no-provider'). The `||` short-circuits when a
      // live config exists, so the disk read only happens on the no-AI path we
      // want to finalize + quiet — never on the hot AI-on path.
      const providerConfigured = !!aiConfig || !!loadPipelineAIConfigSync();
      const outcome = classifyCategorizationPass({
        parseFailed: categorizationParseFailed,
        failed: categorizationFailed,
        skipped: categorizationSkipped,
        aiDisabledByUser,
        providerConfigured,
        settingsPending,
        providerUnavailable,
      });
      // Count the strike BEFORE deciding, and only for outcomes that carry a
      // budget. 'not-ready' deliberately gets none: AI being unavailable is a
      // global condition with its own error banner, so charging each email for
      // it would give up on the whole mailbox during one outage.
      const strikes =
        outcome === 'parse-failure' ? (repos.ai?.incrementParseFailureCount?.(emailId) ?? 0)
        // Without a provider it is no strike but the mark that brings the email back once
        // there is one (requeueGivenUpForAgent).
        : outcome === 'call-failure' || outcome === 'no-provider' ? (repos.ai?.incrementAgentFailureCount?.(emailId) ?? 0)
        : 0;
      const decision = decideCategorizationAction(outcome, strikes, MAX_API_RETRIES);
      const finalScore = { priorityScore, priorityTier, priorityReasoning, recommendedAction };

      // No verdict will come, or not before the user repairs the provider: "Important
      // only" must not turn into silence.
      noVerdict = !existingClassification && !classificationPending
        && (decision.type !== 'retry' ? outcome !== 'success' : outcome === 'not-ready' && !settingsPending && Date.now() < aiPausedUntil);

      if (existingClassification) {
        // Local scoring stays useful. Existing categories are neither an AI
        // verdict nor approval to mirror/copy a provider's guess to other accounts.
        repos.agent.markAgentDone(emailId, finalScore);
      } else if (classificationPending) {
        // Sync will retry native category discovery. Never finalize unknown
        // category state as an empty AI verdict or charge an AI failure strike.
        repos.agent.db?.prepare?.("UPDATE emails SET agent_status = 'pending' WHERE id = ?")?.run(emailId);
      } else if (decision.type === 'retry') {
        if (outcome === 'not-ready') withoutVerdict.note('kept for later, the AI is not ready');
        else logger.warn(`[Pipeline:P2] categorization ${outcome} for ${emailId} ` +
          `(${strikes}/${decision.limit ?? '-'}) — leaving agent_status pending for retry`);
      } else if (outcome !== 'success') {
        // Finalized WITHOUT categories: strikes exhausted, AI off by the user's
        // choice, or no provider configured at all. The local behaviour score
        // still persists so Important-sort keeps working. markAgentGaveUp (not
        // markAgentDone) because it also stamps ai_processed_at — without that the
        // row stays in the dashboard's "unprocessed" denominator forever and the
        // bar sticks just short of 100% with nothing left running. Except without a
        // provider: that mail does wait for the AI, and "Process More" must find it.
        if (outcome === 'no-provider' || outcome === 'ai-off') {
          // Expected steady states, not failures.
          withoutVerdict.note(outcome === 'ai-off' ? 'finished, AI Assist is off' : 'finished, no AI provider is connected');
        } else {
          logger.warn(`[Pipeline:P2] categorization ${outcome} for ${emailId} ` +
            `after ${strikes} attempt(s) — giving up, marking done with local score only`);
        }
        if (outcome === 'call-failure' || outcome === 'no-provider') gaveUpOnMail = true;
        if (outcome === 'no-provider') repos.agent.markAgentDone(emailId, finalScore);
        else repos.agent.markAgentGaveUp(emailId, finalScore);
      } else {
        // Success — clear any prior failure counts so a formerly-flaky email
        // doesn't carry stale strikes.
        repos.ai?.resetParseFailureCount?.(emailId);
        repos.ai?.resetAgentFailureCount?.(emailId);
        repos.agent.markAgentDone(emailId, finalScore);
        // Copy this categorization to the same message in other accounts, so a
        // dual-delivered mail shows the same badge everywhere — free.
        if (categories.length > 0) {
          await propagateCategoriesToLinkedAccounts((email as any).messageId, categories, storage, {
            priorityScore, priorityTier, priorityReasoning, recommendedAction,
          });
        }
        // Durably record that this mail still needs its labels reconciled on the
        // connected account, THEN try immediately. The immediate try applies in
        // ~1-2s when connected; if disconnected (background account / restart
        // burst) label_status stays 'pending' and the Phase-3 drain does it later.
        // NOTE: we mirror even when categories is EMPTY — that's how a mail the AI
        // just cleared gets its now-stale account label STRIPPED (mirror handles
        // both apply and stale-removal).
        // Record what the AI actually decided BEFORE marking the label pending:
        // the drain mirrors from this column, so a crash between the two must
        // leave a row the drain skips, never one it mirrors from a stale verdict.
        repos.agent.recordAiCategories(emailId, encodeAiVerdict(categories, looksLikeSpam));
        repos.agent.markLabelPending(emailId);
        void mirrorCategoryLabels(storage, email, categories);
        notifyWithCategories = true;
      }
    }

    // Existing provider importance remains useful for new-mail notification;
    // importing it must not depend on paying for a new AI categorization.
    if (notifyWithCategories) announceNewMail(storage, latest, categories);
    else if (noVerdict) announceNewMail(storage, latest);

    // 4. Auto-draft reply when pipeline proposes "reply" action
    if (proposed && (recommendedAction === 'reply' || recommendedAction === 'reply_all') && aiConfig) {
      autoDraftReply(emailId, storage).catch(err =>
        logger.error(`[Pipeline] Auto-draft failed for ${emailId}:`, errorDiagnostic(err))
      );
    }

    // Without the AI this is just the local score echo, so keep it to trace — otherwise it prints per email every drain and reads
    // as "the AI pipeline is churning" when nothing AI is happening.
    if (aiConfig && !categorizationSkipped) {
      // `cats=<count>`, never the slugs: a custom category's slug is made from
      // the name the user typed, and this line is written for every email.
      logger.info(`[Pipeline:P2] ✓ ${emailId} score=${priorityScore} tier=${priorityTier} cats=${categories.length} action=${recommendedAction || 'none'} exec=${executed} prop=${proposed}`);
    } else if (traceEnabled()) {
      logger.trace(`[Pipeline:P2] ✓ (local-only) ${emailId} score=${priorityScore} tier=${priorityTier} action=${recommendedAction || 'none'}`);
    }

    // 5. Notify renderer
    const mainWindow = getMainWindow();
    if (mainWindow) {
      mainWindow.webContents.send('pipeline:email-processed', {
        emailId, priorityScore, priorityTier, priorityReasoning,
        categories, recommendedAction, executed, proposed,
        // The provider works: the window takes down a banner its own request raised.
        aiAnswered,
      });
    }
  } catch (error) {
    logger.error(`[Pipeline] P2 error for ${emailId}:`, errorDiagnostic(error));
  }
}

// ========== Auto-Draft Reply ==========

/**
 * user_feedback marker: the auto-draft was skipped because the user already
 * has a live draft in the thread. A SYSTEM resolution — listed in
 * {@link SYSTEM_DISMISSAL_FEEDBACK}, so the "user recently dismissed a draft
 * here" gate never mistakes it for the user's own dismissal.
 */
export const USER_HAS_DRAFT_FEEDBACK = 'user-has-draft';

/** The same for a draft dropped because the mail it answers was deleted, reported as spam or filtered away. */
export const MAIL_GONE_FEEDBACK = 'mail-gone';

/** The same for a mail a program sent (an out-of-office notice, a bounce): nobody there reads an answer. */
export const AUTOMATIC_MAIL_FEEDBACK = 'automatic-mail';

/**
 * Feedback markers this file writes when IT resolves a decision. Only a
 * dismissal WITHOUT one of these (the user's own, via agent:resolveProposal)
 * blocks the thread's later auto-drafts; counting a system marker would stop
 * every thread at its second reply-worthy email.
 */
export const SYSTEM_DISMISSAL_FEEDBACK: readonly string[] = [
  'superseded-by-newer-email', 'user-not-addressed',
  'body-mention-weak', 'malformed-sender',
  'empty-draft-output', 'no-recipient',
  USER_HAS_DRAFT_FEEDBACK, MAIL_GONE_FEEDBACK, AUTOMATIC_MAIL_FEEDBACK,
];

/**
 * Why the auto-drafter must not draft for this email:
 *
 *   * `not-active-account` — KNOWN GAP, deliberately explicit: auto-draft
 *     runs for the ACTIVE account only. Its identity (`serviceConfig`) and
 *     auto-send's SMTP client (`getSmtpClient()`) resolve the active account,
 *     so drafting for a background account would write the reply from the
 *     wrong identity or send it from the wrong address. (It never ran for one
 *     before either: it read the email from the active storage, where another
 *     account's id does not exist.) The proposal waits until its account is
 *     on screen: {@link draftWaitingReplies}.
 *     Because the drafter takes seconds, the gates run again right before the
 *     reply leaves ({@link lateAutoDraftStop}), and the Drafts save names the
 *     account captured here rather than "whichever is active by then".
 *   * `gone` — the mail is not in the user's mail any more: deleted, in Trash or
 *     Spam (the user, a filter or the server put it there), or reported as spam.
 *     Read fresh: the row the drafter started from is seconds old.
 *   * `newer-member` — the conversation already holds a message after this
 *     one (core `hasNewerMember`: a newer draft or Trash copy does not count).
 *     One draft per thread, for its latest message.
 *   * `user-has-draft` — the thread holds a LIVE draft the user is writing,
 *     however old (the agent's own recorded drafts excluded), is writing an
 *     answer in it right now ({@link userIsAnswering}), or has pressed Send on one
 *     that still waits in the Outbox (Undo send, Send later, offline).
 *
 * Null when those pass; the relationship and addressing gates follow in
 * autoDraftReply. Throws when a gate cannot be answered — the caller skips.
 */
export type AutoDraftSkipReason = 'not-active-account' | 'gone' | 'newer-member' | 'user-has-draft';

/**
 * Whether the user is writing an answer to this mail, or in its conversation, that is not
 * saved as a draft yet: what the window keeps of it in the journal of unsent messages, long
 * before the first draft save. One left by a crash counts too, until the user has decided
 * about it. Throws when the journal, or an entry that may be about this mail, cannot be
 * read: somebody may be writing there.
 */
function userIsAnswering(email: { id: string; threadId?: string | null }, accountId: string | null): boolean {
  return listUnsentMessages()
    .filter((entry) => entry.mode !== 'new' && (!entry.accountId || !accountId || entry.accountId === accountId))
    .map((entry) => openUnsentMessage(entry.composeId))
    .some(({ sourceEmailId, threadId }) => sourceEmailId === email.id || (!!threadId && threadId === email.threadId));
}

export function autoDraftSkipReason(
  storage: any,
  email: { id: string; threadId?: string | null },
): AutoDraftSkipReason | null {
  if (!storage || storage !== getStorage()) return 'not-active-account';
  if (storage.getRepositories().email.isGoneSync(email.id)) return 'gone';
  if (email.threadId && storage.hasNewerMember(email.threadId, email.id)) return 'newer-member';
  if (email.threadId && storage.hasLiveUserDraft(email.threadId)) return 'user-has-draft';
  if (storage.getRepositories().email.hasUnsentAnswerSync(email)) return 'user-has-draft';
  return userIsAnswering(email, getAccountIdForStorage(storage)) ? 'user-has-draft' : null;
}

/** The gates that settle the proposal for good, and what it is settled as; after the others it waits. */
const SETTLED_BY_SKIP: { [reason in LateAutoDraftStop]?: string } = {
  'user-has-draft': USER_HAS_DRAFT_FEEDBACK,
  gone: MAIL_GONE_FEEDBACK,
};

/** Why a reply that was being written is dropped: a gate of its own, or the user switched it off. */
type LateAutoDraftStop = AutoDraftSkipReason | 'gates-unreadable' | 'switched-off';

/**
 * The thread gates AGAIN, just before the reply leaves the drafter (the
 * auto-send, then the Drafts save). The LLM calls since the entry gates take
 * seconds to tens of seconds, plus any web searches, and meanwhile:
 *
 *   * the user may have switched AI Assist or "Draft replies" off, or removed the
 *     provider: from then on nothing is written or sent for them;
 *   * the user may have switched account — the identity, auto-send's SMTP
 *     client and the Drafts save's fallback all follow the ACTIVE account, so
 *     this account's reply would be written into the other one's Drafts (with
 *     this thread id) or sent from the other one's address;
 *   * the user may have deleted the mail or reported it as spam, or a filter
 *     put it in Trash: nothing is answered in their name then;
 *   * the user may have started a draft in the thread, or be typing one;
 *   * a newer message may have arrived.
 *
 * Synchronous on purpose: the caller acts on a null answer in the SAME tick,
 * before anything can switch the account. Returns why to stop (logged here),
 * `gates-unreadable` when a gate throws — doubt means "do not write a reply".
 */
function lateAutoDraftStop(
  storage: any,
  email: { id: string; threadId?: string | null },
  stage: 'send' | 'save',
): LateAutoDraftStop | null {
  let reason: LateAutoDraftStop | null;
  try {
    reason = draftRepliesStillOn() ? autoDraftSkipReason(storage, email) : 'switched-off';
  } catch (err) {
    logger.warn(`[Pipeline] Drop auto-draft for ${email.id} before ${stage} — thread gates could not be checked:`, errorDiagnostic(err));
    return 'gates-unreadable';
  }
  if (reason) logger.info(`[Pipeline] Drop auto-draft for ${email.id} before ${stage} — ${reason} (changed while drafting)`);
  return reason;
}

/**
 * Settle a decision whose draft was dropped by {@link lateAutoDraftStop}. A
 * user draft, or a mail that is gone, resolves it exactly as the entry gate does; every other reason
 * leaves it pending (with its draft body attached): a newer email's own run
 * supersedes it, and an account switch is not the user rejecting anything. One that
 * was switched off keeps no draft body, and counts as not tried: with the switch on
 * again it is drafted like any reply that still waits ({@link draftWaitingReplies}).
 */
async function settleLateAutoDraftStop(
  reason: LateAutoDraftStop,
  decision: { id: string; emailId: string },
  agentRepo: any,
): Promise<void> {
  if (reason === 'switched-off') replyAttempted.delete(decision.emailId);
  const feedback = SETTLED_BY_SKIP[reason];
  if (!feedback) return;
  try {
    await agentRepo.updateDecisionStatus(decision.id, 'rejected', 'dismissed', feedback);
  } catch (err) {
    logger.warn(`[Pipeline] Could not resolve decision ${decision.id} as '${feedback}':`, errorDiagnostic(err));
  }
}

/**
 * Auto-draft a reply for an email that the pipeline identified as needing response.
 * Runs in background after decision is saved. Finds the pending decision and
 * updates it with the drafted reply body.
 *
 * Outcome semantics (owner-defined):
 *   - draftReplies ON (default): every successfully generated draft goes
 *     STRAIGHT to the IMAP Drafts folder (decision → status 'auto'). The
 *     Drafts folder IS the review step — no separate approval stage.
 *   - autoReply ON additionally: when confidence ≥ autoActThreshold and all
 *     safety gates pass, the reply is actually SENT via SMTP instead of
 *     drafted (decision → status 'auto' + user_feedback REPLY_SENT_FEEDBACK).
 *     See tryAutoSendReply for the full gate list; any failure falls back to
 *     the Drafts append.
 *   - A decision stays 'pending' only when draft generation itself failed
 *     (LLM error, or the IMAP append failed — draft body stays attached so
 *     "Needs your review" can still surface it), or when the gates, run again
 *     after the LLM calls ({@link lateAutoDraftStop}), found the account
 *     switched or a newer message arrived meanwhile.
 */
export async function autoDraftReply(emailId: string, storage: any = getStorage(), { maySend = true }: { maySend?: boolean } = {}): Promise<void> {
  if (!storage || !draftRepliesStillOn()) return;
  // Before the first await: draftWaitingReplies must not pick the same proposal up.
  if (storage === getStorage()) replyAttempted.add(emailId);

  const email = await storage.getEmail(emailId);
  if (!email) return;

  // The thread gates (see autoDraftSkipReason), in order. A gate that cannot
  // be answered (an unreadable folder list, say) skips the draft: doubt must
  // resolve to "do not write a reply".
  let skip: AutoDraftSkipReason | null;
  try {
    skip = autoDraftSkipReason(storage, email);
  } catch (err) {
    logger.warn(`[Pipeline] Skip auto-draft for ${emailId} — thread gates could not be checked:`, errorDiagnostic(err));
    return;
  }
  if (skip === 'not-active-account') {
    // Per email, for every reply-worthy email of every background account
    // (backlog included): trace, which is level-gated — debug is not.
    logger.trace(`[Pipeline] Skip auto-draft for ${emailId} — not the active account (auto-draft is active-account only)`);
    return;
  }
  if (skip === 'newer-member') {
    logger.info(`[Pipeline] Skip auto-draft for ${emailId} — not the latest message in thread ${messageIdForLog(email.threadId)}`);
    return;
  }
  // The account this draft belongs to, captured while it is known to be the
  // active one: the Drafts save names it explicitly instead of resolving
  // "whichever account is active" after the LLM calls. Null on the
  // pre-account default slot, which the late gate keeps active until the save.
  const draftAccountId = getAccountIdForStorage(storage) ?? undefined;

  const repos = (storage as any).getRepositories();
  const agentRepo = repos?.agent;
  if (!agentRepo) return;

  // Find the pending decision for this email
  const decisions = await agentRepo.getPendingDecisions();
  const decision = decisions.find((d: any) => d.emailId === emailId && (d.proposedAction === 'reply' || d.proposedAction === 'reply_all'));
  if (!decision) return;

  // The user is already writing a reply in this thread: never draft over it. Or
  // the mail is not there any more: nothing left to answer. Resolved as a SYSTEM
  // dismissal (these markers are in the exclusion list below), so it never reads
  // as the user dismissing a draft and never blocks the thread's later emails.
  if (skip) {
    logger.info(`[Pipeline] Skip auto-draft for ${emailId} — ${skip === 'gone' ? 'the mail is gone' : `the user has a draft in thread ${messageIdForLog(email.threadId)}`}`);
    await settleLateAutoDraftStop(skip, decision, agentRepo);
    return;
  }

  // An out-of-office notice or a bounce: no person reads what is written back,
  // and an answer to it can be answered automatically in turn.
  if (email.autoReply === true) {
    logger.info(`[Pipeline] Skip auto-draft for ${emailId} — a program sent this mail`);
    await agentRepo.updateDecisionStatus(decision.id, 'rejected', 'dismissed', AUTOMATIC_MAIL_FEEDBACK);
    return;
  }

  // User-intent gate: if the user explicitly dismissed a draft on this
  // thread recently, respect that and skip. MUST run BEFORE the supersede
  // step below — supersede writes rejected rows (resolved_at=now) on this
  // same thread, and matching those would block every thread from its 2nd
  // reply-worthy email onward. Exclude this file's own system rejections
  // so only genuine user dismissals count (user dismissals arrive via
  // agent:resolveProposal with no feedback string → user_feedback NULL).
  try {
    if (email.threadId) {
      const rejected = (storage as any).db?.prepare?.(`
        SELECT 1
          FROM agent_decisions d
          JOIN emails e ON e.id = d.email_id
         WHERE e.thread_id = ?
           AND d.status IN ('rejected', 'dismissed')
           AND (d.user_feedback IS NULL OR d.user_feedback NOT IN (
             ${SYSTEM_DISMISSAL_FEEDBACK.map(() => '?').join(', ')}
           ))
           AND d.resolved_at >= unixepoch() - 14 * 86400
         LIMIT 1
      `)?.get(email.threadId, ...SYSTEM_DISMISSAL_FEEDBACK) as any;
      if (rejected) {
        logger.info(`[Pipeline] Skip auto-draft for ${emailId} — user recently dismissed a draft in thread ${messageIdForLog(email.threadId)}`);
        return;
      }
    }
  } catch { /* non-fatal */ }

  // Supersede any earlier pending auto-draft decisions on this thread so we
  // don't accumulate one per email. Resolve them as 'superseded' (stored as
  // 'auto' with a feedback marker so they drop out of pending and don't
  // pollute the Drafts folder with stale reply attempts). Replies the agent
  // actually SENT, or may have, are excluded — they're history, not stale
  // drafts, and relabeling them 'rejected' would falsify the record.
  try {
    if (email.threadId) {
      const staleDecisions = (storage as any).db?.prepare?.(`
        SELECT d.id FROM agent_decisions d
          JOIN emails e ON e.id = d.email_id
         WHERE e.thread_id = ?
           AND d.email_id != ?
           AND d.status IN ('pending', 'auto')
           AND (d.user_feedback IS NULL OR d.user_feedback NOT IN (?, ?))
           AND d.proposed_action IN ('reply', 'reply_all')
      `)?.all(email.threadId, emailId, REPLY_SENT_FEEDBACK, REPLY_HANDED_OVER_FEEDBACK) as any[];
      for (const s of staleDecisions || []) {
        await agentRepo.updateDecisionStatus(s.id, 'rejected', 'dismissed', 'superseded-by-newer-email');
      }
    }
  } catch { /* non-fatal */ }

  // Addressing gate: draft only when there's an explicit signal that the
  // email is FOR the user. Three signals count — TO field, body greeting
  // with user's name, or an @-mention. If none, skip regardless of what
  // the categorization AI's `shouldAutoDraft` said. This closes a loophole
  // where smaller LLMs produced drafts for team FYIs / loop-ins based on
  // any stray name reference in the body.
  const own = identityOf(storage);
  const inTo = isAddressedTo(email.toAddress, own.addresses);
  const mentioned = isUserMentionedInBody(email, own);
  if (!inTo && !mentioned) {
    logger.info(
      `[Pipeline] Skip auto-draft for ${emailId} — user not in TO and not addressed in body`,
    );
    await agentRepo.updateDecisionStatus(
      decision.id,
      'rejected',
      'dismissed',
      'user-not-addressed',
    );
    return;
  }

  const fromAddr = (email.fromAddress || '').trim().toLowerCase();
  if (fromAddr) {
    // Unreadable history is treated as none: every gate below is then at its strictest.
    let written = 0;
    try {
      const { replies, sent } = userWroteTo(storage, fromAddr);
      written = replies + sent;
    } catch (err) {
      logger.warn(`[Pipeline] History with the sender of ${emailId} could not be read, drafting as for a stranger:`, errorDiagnostic(err));
    }

    // Body-only addressing (CC'd but named in the body) is a weaker
    // signal than direct TO — require at least one mail by the user OR high
    // confidence from the AI. Keeps the "he explicitly asked me" case
    // working while still filtering "Hi team, and @Advik, heads up".
    if (!inTo && written === 0 && (decision.confidence || 0) < 0.85) {
      logger.info(
        `[Pipeline] Skip auto-draft for ${emailId} — body-mention only, no history, confidence ${decision.confidence}`,
      );
      await agentRepo.updateDecisionStatus(decision.id, 'rejected', 'dismissed', 'body-mention-weak');
      return;
    }

    // Malformed address (no @, or no usable local-part) — likely a
    // header-parsing artefact like `"Anthropic` where the display
    // name leaked into from_address. Refuse to draft; we'd be sending
    // to a bogus recipient.
    if (isMalformedSender(fromAddr)) {
      // Its shape, never the value: a malformed From is usually the sender's
      // display name, which the release log's address redaction cannot see.
      logger.info(`[Pipeline] Skip auto-draft for ${emailId} — malformed sender address (length ${fromAddr.length}, has @: ${fromAddr.includes('@')})`);
      await agentRepo.updateDecisionStatus(decision.id, 'rejected', 'dismissed', 'malformed-sender');
      return;
    }

    // The same robot check that keeps "Needs response" off such mail in core.
    if (isAutomatedSender(fromAddr, written > 0)) {
      logger.info(`[Pipeline] Skip auto-draft for ${emailId} — ${written === 0 ? 'no two-way history with an automated-looking sender' : 'a sender that takes no answers'}`);
      return;
    }

    // Soft skip: completely cold sender (no history) AND AI confidence is
    // below a high bar. The AI should only be trusted to initiate replies
    // to strangers when it's very confident (e.g. a direct personal ask
    // from a clearly-named human). Otherwise we wait for the user to
    // engage first.
    if (written === 0 && (decision.confidence || 0) < 0.85) {
      logger.info(`[Pipeline] Skip auto-draft for ${emailId} — cold sender (no reply or send history) with only ${decision.confidence} confidence`);
      return;
    }
  }

  // The AI's `should_auto_draft` decision already weighed reply-worthiness,
  // direct-addressing, contact type, and no-reply patterns (see the
  // categorization prompt in categorization-utils.ts). The pipeline only
  // proposes 'reply' when that field was true. User intent (recently
  // dismissed a draft on this thread) was checked above, before the
  // supersede step.

  logger.info(`[Pipeline] Auto-drafting reply for ${emailId}...`);
  // Held from here: stopping the pipeline aborts it and then forgets it.
  const stopped = abortController?.signal;

  try {
    const { AgentReplyDrafter, callAIWithRetry } = require('@sarvinbox/core');

    // ── Resolve user identity with a 4-tier priority chain ───────────────
    // Without this the LLM only sees the email local-part ("advik.d") and happily
    // refers to the user in the third person ("copy Advik on it") when a
    // thread mentions their real name.
    //   1. The name the user gave this account, as in the From of its mail
    //   2. Profile Information → Full Name (pushed from Settings via IPC). For a
    //      shared mailbox too: its From shows no name, but the model must still
    //      know whom the mail it answers may be talking about
    //   3. Match incoming email's to/cc recipients to an account address,
    //      use the display name that arrived on that header line
    //   4. Fallback: split the email local-part
    const userEmail = own.email;
    let userName = own.name;
    const userAliases: string[] = resolveAccountIdentity(storage).aliases;

    // Tier 3: if still nothing, scan the incoming email's to/cc headers for
    //         an address that matches any of our accounts, use its display
    //         name. Handles multi-recipient emails where we need to find
    //         which "to" entry is us.
    if (!userName) {
      try {
        const tryMatchRecipient = (addrs: string | null, names: string | null): string | null => {
          if (!addrs) return null;
          const addrList = addrs.split(',').map(s => s.trim().toLowerCase());
          const nameList = namesBeside(addrList.length, names) ?? [];
          for (let i = 0; i < addrList.length; i++) {
            if (userAliases.includes(addrList[i]) && nameList[i]) return nameList[i];
          }
          return null;
        };
        userName =
          tryMatchRecipient(email.toAddress, email.toNames) ||
          tryMatchRecipient(email.ccAddress, email.ccNames) ||
          '';
      } catch {}
    }

    // Tier 4: last-resort email prefix
    if (!userName) {
      userName = userEmail.split('@')[0] || '';
    }

    const cfg = pipeline?.getConfig();
    const webKey = cfg?.searchWebEnabled ? await webSearchKey(cfg.tavilyApiKey) : null;
    const drafter = new AgentReplyDrafter({
      userEmail,
      userName,
      userAliases,
      callAI: async (sys: string, msg: string) => {
        if (!aiConfig || !draftRepliesStillOn()) throw new AISwitchedOffError();
        return callAIWithRetry(stoppable(aiConfig, draftRepliesStillOn), sys, msg, stopped);
      },
      getPromptTemplate: (id: 'agent_plan' | 'agent_draft') => {
        try {
          const r = (storage as any).getRepositories?.()?.prompts;
          return readBundledAgentPrompt(r, id, error => logger.warn('[Pipeline] Failed to upgrade this account\'s prompt defaults:', errorDiagnostic(error)));
        } catch { return null; }
      },
      getNotes: (e: string) => agentRepo.getNotesForPrompt(e),
      // The ONE thread builder (thread-context.ts): conversation members only
      // (no drafts, no Trash copies), the first email replaced by its AI split
      // when the cache holds a usable one, later messages quote-stripped.
      // Read from THIS email's account storage.
      getThreadMessages: (threadId: string) => buildThreadMessages(storage, threadId, { userAliases }),
      getSenderMemory: (e: string) => {
        try {
          const row = (storage as any).db?.prepare?.(
            'SELECT greeting, closing, tone FROM sender_stats WHERE email = ?'
          )?.get(e.toLowerCase()) as any;
          // What an older version learned can be a sentence cut in the middle.
          return { greeting: greetingOf(row?.greeting || ''), closing: signOffOf(row?.closing || ''), tone: row?.tone || null };
        } catch { return { greeting: null, closing: null, tone: null }; }
      },
      searchEmails: async (query: string, options?: { from?: string; limit?: number }) => {
        if (!draftRepliesStillOn()) return [];
        const limit = options?.limit || 5;
        // This email's own account, without Trash, Spam and drafts. A few more than asked
        // for: its own conversation is already in the request.
        const matches = await storage.searchEmails({ query, from: options?.from, scope: 'mailbox', limit: limit + 10 }) as EmailRecord[];
        const found: Array<{ id: string; subject: string; from: string; date: number; snippet: string }> = [];
        for (const match of matches) {
          if (found.length >= limit) break;
          if (match.id === email.id || (match.threadId && match.threadId === email.threadId)) continue;
          // A filter's "Skip AI checks" keeps that mail from the provider here too.
          if (await filterAiVerdict(storage, match) !== 'run') continue;
          found.push({ id: match.id, subject: match.subject || '', from: match.fromAddress || '', date: match.date, snippet: (match.cleanBody || '').substring(0, 200) });
        }
        return found;
      },
      // Only when the user switched web search on AND a key of theirs can be read. The
      // query is made from the mail: it stays here too once replies are switched off.
      ...(webKey ? { searchWeb: async (query: string) => (draftRepliesStillOn() ? searchWeb(webKey, query) : []) } : {}),
    });

    const draftResult = await drafter.draftReply(email);

    // Switched off while the last answer was on its way: keep none of it, not even on the decision row.
    if (!draftRepliesStillOn()) throw new AISwitchedOffError();

    // Refuse to persist an empty or whitespace-only draft. The LLM sometimes
    // returns an empty body (rate limit, bad prompt, model refusal, etc.),
    // and we were still writing that as an IMAP draft — so Gmail's Drafts
    // folder filled with blank "Re: ..." entries with nothing to send.
    const bodyText = String(draftResult.body || '').trim();
    if (!bodyText) {
      logger.info(`[Pipeline] Skip auto-draft for ${emailId} — LLM returned empty body`);
      await agentRepo.updateDecisionStatus(decision.id, 'rejected', 'dismissed', 'empty-draft-output');
      return;
    }

    // The people the user's own Reply button would answer: Reply-To, else the sender.
    const replyTo = email.fromAddress?.trim() ? replyAddresses(email, [...userAliases, userEmail]) : [];

    // Refuse to save a draft with no recipient — if the sender is empty
    // (parsing glitch, malformed envelope) or only the user themself, the
    // draft would show up in Gmail as a fresh compose with no To and no
    // subject. Better to skip than dump garbage in Drafts.
    if (replyTo.length === 0) {
      logger.info(`[Pipeline] Skip auto-draft for ${emailId} — no sender address to reply to`);
      await agentRepo.updateDecisionStatus(decision.id, 'rejected', 'dismissed', 'no-recipient');
      return;
    }

    // Save draft to the decision row
    agentRepo.updateDecisionDraft(decision.id, {
      body: draftResult.body,
      reasoning: draftResult.reasoning,
    });

    logger.info(`[Pipeline] ✓ Auto-drafted reply for ${emailId} (${draftResult.searchesPerformed.length} searches)`);

    // ── Shared MIME ingredients ─────────────────────────────────────────
    // Auto-send and the Drafts append must build the SAME reply: identical
    // subject, threading headers, and HTML body — only the destination
    // differs (SMTP outbox vs IMAP Drafts).
    const accountEmail = own.email;
    const accountName = draftSenderName(draftAccountId ?? null, accountEmail);
    // Convert plain-text draft body into simple HTML paragraphs so the
    // inline editor can render it faithfully when the draft is restored.
    const htmlBody = String(draftResult.body || '')
      .split('\n')
      .map(line => `<p>${line ? escapeHtml(line) : '&nbsp;'}</p>`)
      .join('');
    const subject = replySubject(draftResult.subject || email.subject);
    // Build the References chain the way RFC 5322 expects: parent's own
    // References header (if any) + parent's Message-ID. Without this,
    // Gmail/Outlook show our draft as a brand-new email rather than a
    // reply under the original thread.
    const parentRefs = (email as any).references || '';
    const parentMsgId = email.messageId || '';
    const referencesChain = [parentRefs, parentMsgId]
      .filter(Boolean)
      .join(' ')
      .trim();

    // The thread gates again: the account, a user draft or a newer message may
    // have changed during the LLM calls. Checked in the same tick as the
    // identity read above and the SMTP client pick inside tryAutoSendReply.
    const stopBeforeSend = lateAutoDraftStop(storage, email, 'send');
    if (stopBeforeSend) {
      await settleLateAutoDraftStop(stopBeforeSend, decision, agentRepo);
      return;
    }

    // ── True auto-send (autoReply ON) ───────────────────────────────────
    // When every gate passes, the reply is SENT via SMTP instead of saved
    // as a draft. Any failure (or any gate not met) falls through to the
    // Drafts append below so nothing is ever lost.
    const sentViaSmtp = maySend && await tryAutoSendReply({
      email,
      decision,
      agentRepo,
      draftBody: draftResult.body || '',
      draftReasoning: draftResult.reasoning || '',
      usedOtherMail: draftResult.usedOtherMail,
      htmlBody,
      subject,
      referencesChain,
      replyTo,
      storage,
    });
    if (sentViaSmtp) return;

    // A failed auto-send awaited the SMTP round trip: check again.
    const stopBeforeSave = lateAutoDraftStop(storage, email, 'save');
    if (stopBeforeSave) {
      await settleLateAutoDraftStop(stopBeforeSave, decision, agentRepo);
      return;
    }

    // The draft's Message-ID is chosen HERE and recorded on the decision
    // BEFORE the save: saveDraftToIMAP writes the local draft row before its
    // IMAP append, and an auto-draft for a newer email in this thread that
    // runs its gates inside that window would otherwise count the agent's own
    // draft as the user's — and resolve that email's decision as
    // 'user-has-draft' for good. A recorded key whose save never lands
    // matches no row; it is still cleared below.
    const draftMessageId = newDraftMessageId(accountEmail);
    let draftKeyRecorded = false;
    try {
      draftKeyRecorded = agentRepo.recordDecisionDraftMessageId(decision.id, draftMessageId);
    } catch (err) {
      logger.warn(`[Pipeline] Could not record the draft Message-ID for decision ${decision.id}:`, errorDiagnostic(err));
    }
    const forgetDraftKey = (): void => {
      if (!draftKeyRecorded) return;
      try {
        agentRepo.clearDecisionDraftMessageId(decision.id, draftMessageId);
      } catch (err) {
        logger.warn(`[Pipeline] Could not clear the draft Message-ID for decision ${decision.id}:`, errorDiagnostic(err));
      }
    };

    // Also save the draft to the IMAP Drafts folder so it appears alongside
    // the user's own saved drafts and auto-surfaces when the thread is re-opened.
    try {
      const result = await saveDraftToIMAP({
        to: replyTo.join(', '),
        subject,
        body: draftResult.body || '',
        htmlBody,
        // Only use a real Message-ID; email.id is an internal row id that
        // would break threading headers if sent in place of a Message-ID.
        inReplyTo: email.messageId || undefined,
        references: referencesChain || undefined,
        accountEmail,
        accountName,
        threadId: email.threadId,
        // Named explicitly: EmailRecord rows carry no accountId, so the old
        // `email.accountId` was always undefined and the save resolved
        // whichever account was active at SAVE time.
        accountId: draftAccountId,
      }, { messageId: draftMessageId });
      if (result.success) {
        logger.info(`[Pipeline] ✓ AI draft saved to IMAP Drafts for ${emailId}`);
        // Mark the decision as a completed agent action (not pending) so it
        // appears in the Activity Log as "drafted" instead of accumulating in
        // an unused approval queue.
        try {
          await agentRepo.updateDecisionStatus(
            decision.id,
            'auto',
            decision.proposedAction,
            'draft saved to Drafts folder',
          );
        } catch (err) {
          logger.warn(`[Pipeline] Could not mark decision ${decision.id} as auto:`, errorDiagnostic(err));
        }
        // Log in the user_action_log timeline (source='agent_auto') so the
        // Activity Log tab shows the draft alongside auto-read / auto-archive
        // actions. The agent's two surfaces of autonomous work — mark-read and
        // draft-reply — both land in the same log.
        logUserAction(emailId, decision.proposedAction as UserActionType, {
          threadId: email.threadId,
          senderAddress: email.fromAddress,
          source: 'agent_auto',
        }, storage);
      } else {
        forgetDraftKey();
        // Our own words only (what precedes the first colon): the rest of a
        // save error can quote the server's answer or the encryption failure.
        logger.warn(`[Pipeline] IMAP draft save failed for ${emailId}: ${String(result.error ?? 'no result').split(':')[0]}`);
      }
    } catch (err) {
      forgetDraftKey();
      logger.error(`[Pipeline] IMAP draft save error for ${emailId}:`, errorDiagnostic(err));
    }

    // Notify renderer that draft is ready
    const mainWindow = getMainWindow();
    if (mainWindow) {
      mainWindow.webContents.send('agent:draft-ready', {
        emailId,
        decisionId: decision.id,
        draftBody: draftResult.body,
      });
    }
  } catch (error) {
    if (error instanceof AISwitchedOffError || stopped?.aborted) {
      logger.info(`[Pipeline] Drop auto-draft for ${emailId} — ${stopped?.aborted ? 'the app is closing' : 'switched off while drafting'}`);
      await settleLateAutoDraftStop('switched-off', decision, agentRepo);
      return;
    }
    logger.error(`[Pipeline] Auto-draft error for ${emailId}:`, errorDiagnostic(error));
  }
}

/** Emails a reply was already tried for in this run: one that fails is not asked for again every 30 seconds. */
const replyAttempted = new Set<string>();
let draftingWaitingReplies = false;
const WAITING_REPLIES_PER_TICK = 3;
const WAITING_REPLY_MAX_AGE_SECONDS = 7 * 86_400;

/**
 * Write the replies that were proposed while their account was not on screen
 * (`not-active-account`), or whose drafting failed in an earlier run. Without this they
 * stay under "Needs your review" with no draft for good. A few per poll tick, the newest
 * first, each tried once per run. Only for mail that still waits in the Inbox: a
 * conversation that moved on settles its proposal. Never sends: nobody expects an answer
 * to leave by itself hours after the mail came.
 */
async function draftWaitingReplies(): Promise<void> {
  const storage = getStorage() as any;
  if (!storage || draftingWaitingReplies || aiPaused() || !pipeline || !draftRepliesStillOn()) return;
  draftingWaitingReplies = true;
  try {
    const agentRepo = storage.getRepositories().agent;
    const oldest = Math.floor(Date.now() / 1000) - WAITING_REPLY_MAX_AGE_SECONDS;
    // Asked every 30 seconds, so not for every pending decision: an old mailbox has thousands.
    const waiting = (storage.db.prepare(`
      SELECT id, email_id AS emailId FROM agent_decisions
      WHERE status = 'pending' AND proposed_action IN ('reply', 'reply_all') AND proposed_at >= ? AND COALESCE(draft_body, '') = ''
      ORDER BY proposed_at DESC
    `).all(oldest) as Array<{ id: string; emailId: string }>)
      .filter(({ emailId }) => !processingLock.has(emailId) && !replyAttempted.has(emailId));
    for (const decision of waiting.slice(0, WAITING_REPLIES_PER_TICK)) {
      if (storage !== getStorage()) break; // the user moved on: the rest waits for them to come back
      const email = await storage.getEmail(decision.emailId);
      const filtered = email ? await filterAiVerdict(storage, email) : 'skip';
      if (filtered === 'unknown') continue; // the user's filters could not be read: next time
      replyAttempted.add(decision.emailId);
      if (filtered === 'skip' || !(email.tags || '').includes('|INBOX|') || await isStoredSpam(storage, email)) continue;
      if (autoDraftSkipReason(storage, email) === 'newer-member') {
        await agentRepo.updateDecisionStatus(decision.id, 'rejected', 'dismissed', 'superseded-by-newer-email');
        continue;
      }
      await autoDraftReply(decision.emailId, storage, { maySend: false });
    }
  } catch (err) {
    logger.warn('[Pipeline] Waiting reply proposals could not be drafted:', errorDiagnostic(err));
  } finally {
    draftingWaitingReplies = false;
  }
}

/**
 * Whether the drafter's reasoning marks a salvage body (`ReplyDrafter` writes
 * "Direct draft (JSON parse failed)" or "Draft skipped — …" when the model's
 * answer could not be parsed), as a fixed label for the log; null otherwise.
 * Exported for tests.
 */
export function drafterFallbackLabel(reasoning: string): 'parse-failed' | 'skipped' | null {
  if (/JSON parse failed/i.test(reasoning)) return 'parse-failed';
  if (/Draft skipped/i.test(reasoning)) return 'skipped';
  return null;
}

/**
 * Why this email gets a draft only, however confident the model is; null when a reply
 * may go out by itself. An automatic answer goes to one person, and only to one the user
 * already writes to (passing a mail on to them is not writing to them): a stranger's mail could otherwise make the app write to them in the
 * user's name. An answer to everybody is always looked at first: others read it as well,
 * and anybody can put addresses in Cc.
 *
 * And only to the sender's own address. `replyTo` is who the user's Reply button would
 * answer, and whoever wrote the message chose it: a mailing list names all its members
 * there, a stranger may name anybody, at the sender's own mail provider too. Such an
 * answer, or one to a Reply-To nobody can read, waits as a draft the user looks at first.
 *
 * Nor does a program get one, or two of them write to each other for ever: mail its
 * headers call automatic, a list's or a bulk mailing. On mail whose headers could not be
 * read when it arrived (`autoReply` is null) nobody has judged that: it is not answered
 * either. And as the second barrier, for programs that do not say what they are, a
 * conversation gets one automatic answer until the user writes in it themselves.
 */
function autoSendRefusal(storage: any, email: any, replyTo: readonly string[], action: string): 'automatic-mail' | 'automatic-mail-unknown' | 'answered-automatically' | 'reply-all' | 'no-history' | 'history-unreadable' | 'reply-to-elsewhere' | 'authentication-failed' | null {
  if (email.autoReply === true || (email.tags || '').includes('|bulk|')) return 'automatic-mail';
  if (typeof email.autoReply !== 'boolean') return 'automatic-mail-unknown';
  if (action !== 'reply') return 'reply-all';
  const from = senderAddressOf(email).toLowerCase();
  if (email.replyTo?.trim() && addressTokens(email.replyTo).length === 0) return 'reply-to-elsewhere';
  if (replyTo.some((address) => address.toLowerCase() !== from)) return 'reply-to-elsewhere';
  if (failedAuthentication(email.authStatus)) return 'authentication-failed';
  try {
    if (automaticAnswerWasLast(storage, email)) return 'answered-automatically';
    return userWroteThemselvesTo(storage, from) ? null : 'no-history';
  } catch (err) {
    logger.warn(`[Pipeline] History with the sender of ${email.id} could not be read:`, errorDiagnostic(err));
    return 'history-unreadable';
  }
}

/** An automatic answer carries the time it left, a little after its entry in the log: within this, a mail in Sent may be that answer. */
const AUTOMATIC_ANSWER_WITHIN_SECONDS = 600;

/**
 * Whether the last answer of ours in this conversation went out by itself: the user has
 * written nothing in it since, neither here nor (its Sent copy says so) on another device.
 * Throws when it cannot be read.
 */
function automaticAnswerWasLast(storage: any, email: any): boolean {
  if (!email.threadId) return false;
  const repos = storage.getRepositories();
  const answeredAt: number | null = repos.agent.lastAutomaticAnswerAt(email.threadId);
  if (answeredAt === null) return false;
  const own = new Set(identityOf(storage).addresses.map((address: string) => address.toLowerCase()));
  return !repos.email.getConversationMemberRowsSync(email.threadId)
    .some((row: { date: number; fromAddress: string }) => row.date > answeredAt + AUTOMATIC_ANSWER_WITHIN_SECONDS && own.has((row.fromAddress || '').toLowerCase()));
}

/** How old a mail may be to still get an automatic answer: nobody expects one to leave by itself days later. */
const AUTO_SEND_MAX_AGE_SECONDS = 86_400;

/**
 * Whether this email came after the user let answers go out by themselves, and not long
 * ago. Switching Auto-send on also has the mail of the past weeks sorted, which must not
 * be answered in the user's name; nor is anything while that moment is not known. A mail
 * dated in the future counts from when it was stored here.
 */
function cameSinceAutoSend(email: { date: number; createdAt?: number | null }): boolean {
  const since = autoSendSince();
  if (since === null) return false;
  const came = Math.min(email.date, email.createdAt || email.date);
  return came >= since && came >= Math.floor(Date.now() / 1000) - AUTO_SEND_MAX_AGE_SECONDS;
}

/**
 * Attempt to actually SEND a drafted reply via SMTP (config.autoReply = true
 * auto-send). Returns true when the reply was sent, or may have been (handed
 * over and never confirmed), and the decision was resolved — the caller then
 * skips the Drafts append. Returns false for ANY unmet gate or definite failure
 * so the caller falls back to saving a draft:
 *
 *   - autoReply off, or confidence < autoActThreshold
 *   - the mail came before Auto-send was switched on, or over a day ago ({@link cameSinceAutoSend})
 *   - drafter signaled a fallback/salvage body (never send those)
 *   - the model was shown mail from other conversations: the reply may quote it
 *     to somebody who never had it, so the user reads it first
 *   - sender matches neverAutoReplyTo (re-verified at send time)
 *   - a program sent the mail or may have, the conversation already got an
 *     automatic answer, the answer would go to everybody, the user never wrote to this sender (or
 *     that cannot be read), the message asks for answers anywhere but at the
 *     sender's own address, or the mail failed sender authentication:
 *     {@link autoSendRefusal}
 *   - testMode (logs "[test mode] would send", draft is saved instead)
 *   - SMTP not connected (main can't connect on its own — renderer owns the
 *     credentials and connects lazily on first user send)
 *   - hourly maxAutoActionsPerHour budget exhausted (same counter as the
 *     pipeline's in-process auto-actions, via tryReserveAutoAction)
 *   - the SMTP submit itself fails
 */
async function tryAutoSendReply(params: {
  email: any;
  decision: any;
  agentRepo: any;
  draftBody: string;
  draftReasoning: string;
  usedOtherMail: boolean;
  htmlBody: string;
  subject: string;
  referencesChain: string;
  /** Who the draft of this answer is addressed to (see {@link autoSendRefusal}). */
  replyTo: readonly string[];
  storage: any;
}): Promise<boolean> {
  const { email, decision, agentRepo, draftBody, draftReasoning, usedOtherMail, htmlBody, subject, referencesChain, replyTo, storage } = params;
  const emailId = email.id;

  // Read here and not earlier: everything from this line to the send runs in one tick.
  const cfg = pipeline?.getConfig();
  if (!cfg?.autoReply || !draftRepliesStillOn()) return false;
  if (!cameSinceAutoSend(email)) {
    logger.info(`[Pipeline] Auto-send skipped for ${emailId} — the mail came before Auto-send was switched on or is over a day old, saving draft instead`);
    return false;
  }

  const confidence = typeof decision.confidence === 'number' ? decision.confidence : 0;
  const threshold = typeof cfg.autoActThreshold === 'number' ? cfg.autoActThreshold : 0.85;
  if (confidence < threshold) {
    logger.info(`[Pipeline] Auto-send skipped for ${emailId} — confidence ${confidence} < threshold ${threshold}, saving draft instead`);
    return false;
  }

  // Never send a salvage body. The drafter falls back to dumping the cleaned
  // LLM text into `body` when JSON parsing fails ("Direct draft (JSON parse
  // failed)") — fine to park in Drafts for human eyes, never fine to send.
  const fallback = drafterFallbackLabel(draftReasoning);
  if (fallback) {
    // A fixed label, not the reasoning: when the model wrote it, it is the
    // model's account of the email being answered.
    logger.info(`[Pipeline] Auto-send skipped for ${emailId} — drafter signaled fallback (${fallback})`);
    return false;
  }
  if (!draftBody.trim()) return false; // caller already guards; belt-and-braces
  if (usedOtherMail) {
    logger.info(`[Pipeline] Auto-send skipped for ${emailId} — written with other mail at hand, saving draft instead`);
    return false;
  }

  // Re-verify the neverAutoReplyTo safety list at send time (cheap, and the
  // list may have changed since the proposal was created). Same matching as
  // UnifiedPipeline.isSafeToAct: substring on sender address or domain.
  const never = (cfg.neverAutoReplyTo || []).map((s: string) => (s || '').toLowerCase().trim()).filter(Boolean);
  const sender = (email.fromAddress || '').toLowerCase();
  if (never.some((entry) => sender.includes(entry))) {
    // Not the address, nor the list entry it matched: both name a person.
    logger.info(`[Pipeline] Auto-send skipped for ${emailId} — sender matches neverAutoReplyTo`);
    return false;
  }

  const refusal = autoSendRefusal(storage, email, replyTo, decision.proposedAction);
  if (refusal) {
    logger.info(`[Pipeline] Auto-send skipped for ${emailId} — ${refusal}, saving draft instead`);
    return false;
  }

  // Test mode: everything except the actual SMTP send.
  if (cfg.testMode) {
    logger.info(`[Pipeline] [test mode] would send reply for ${emailId} (confidence=${confidence}) — saving to Drafts instead`);
    return false;
  }

  // SMTP must already be connected (renderer connects it with its stored
  // credentials; main has no credential store to connect from).
  const smtp = getSmtpClient();
  if (!smtp || !smtp.isConnected()) {
    logger.warn(`[Pipeline] Auto-send skipped for ${emailId} — SMTP not connected, saving draft instead`);
    return false;
  }

  // Hourly autonomous-action budget — shared with in-pipeline auto-actions.
  if (!pipeline?.tryReserveAutoAction()) {
    logger.warn(`[Pipeline] Auto-send skipped for ${emailId} — maxAutoActionsPerHour reached, saving draft instead`);
    return false;
  }

  // ── Build send options exactly like the draft MIME ──
  const wrapId = (id: string) => (id.startsWith('<') ? id : `<${id}>`);
  const looksLikeMessageId = (id: string | null | undefined): id is string =>
    !!id && /@/.test(id) && !/\s/.test(id);

  // Its Message-ID is chosen here, as the Outbox does for its own sends: it is
  // written down with the decision before the reply leaves.
  const messageId = generateMessageId(identityOf(storage).email);
  const sendOptions: SendEmailOptions = {
    to: [email.fromAddress],
    subject,
    body: draftBody,
    htmlBody,
    automatic: true,
    queued: { messageId, at: Math.floor(Date.now() / 1000) },
  };
  if (looksLikeMessageId(email.messageId)) {
    sendOptions.inReplyTo = wrapId(email.messageId);
    const refs = referencesChain.split(/\s+/).filter(looksLikeMessageId).map(wrapId);
    sendOptions.references = refs.length > 0 ? refs : [sendOptions.inReplyTo];
  }

  // Before it leaves, in the tick of the last gate: if the app ends while the server
  // has the reply and has not answered, the next start must neither offer nor send it
  // again. What cannot be written down is not sent.
  try {
    if (!agentRepo.markReplyHandedOver(decision.id, messageId)) {
      logger.info(`[Pipeline] Auto-send skipped for ${emailId} — its proposal was settled meanwhile`);
      return false;
    }
  } catch (err) {
    logger.warn(`[Pipeline] Auto-send skipped for ${emailId} — it could not be written down first, saving draft instead:`, errorDiagnostic(err));
    return false;
  }
  const settle = (sent: boolean): void => {
    try {
      agentRepo.settleHandedOverReply(decision.id, sent);
    } catch (err) {
      logger.warn(`[Pipeline] Could not settle decision ${decision.id} (${sent ? 'sent' : 'not sent'}); it stays as maybe sent:`, errorDiagnostic(err));
    }
  };
  // It may have reached them: kept as that, in Activity too, and never sent or offered again.
  const mayHaveBeenSent = (why: string): true => {
    logger.warn(`[Pipeline] Auto-send for ${emailId} was handed over but not confirmed (${why}) — it may have been sent`);
    getMainWindow()?.webContents.send('agent:draft-ready', { emailId, decisionId: decision.id, draftBody, sent: true });
    return true;
  };

  let handedOver = false;
  try {
    const result = await sendEmailFromMain(sendOptions, { source: 'agent_auto', onHandedOver: () => { handedOver = true; } });
    if (result?.maybeSent) return mayHaveBeenSent(result.failure ?? 'unknown');
    if (!result?.success) {
      settle(false);
      // The kind of failure, never `error`: that is the server's reply (or the
      // recipient check's), and it quotes the recipients' addresses.
      logger.warn(`[Pipeline] Auto-send FAILED for ${emailId} (${result?.failure ?? 'unknown'}, transient=${result?.transient === true}) — falling back to Drafts`);
      return false;
    }

    handedOver = true; // whatever fails from here on, it is with them
    logger.info(`[Pipeline] ✓ Auto-SENT reply for ${emailId} (1 to) messageId=${messageIdForLog(result.messageId)}`);

    // Durable Sent copy. The agent sends OUTSIDE the outbox queue, so append the
    // Sent-folder copy here (best-effort) — otherwise an auto-sent reply exists
    // only as a local row and is lost off-device, exactly like a manual send
    // would be. Non-fatal: the send already succeeded.
    if (result.needsSentAppend && result.rawMessage && result.messageId) {
      try {
        await appendSentCopy(result.rawMessage, result.messageId, sendOptions);
      } catch (err) {
        logger.warn(`[Pipeline] Sent-folder append for auto-sent ${emailId} failed (non-fatal):`, failureCause(err));
      }
    }

    // Resolve the decision: status 'auto' + the reply-sent feedback marker, in one
    // step with its entry in the activity log, which replaces "may have been sent"
    // (same status convention as drafted replies, distinct marker so the
    // dashboard can tell "sent for you" apart from "waiting in Drafts").
    settle(true);
    try {
      await agentRepo.updateDecisionStatus(
        decision.id,
        'auto',
        decision.proposedAction,
        REPLY_SENT_FEEDBACK,
      );
    } catch (err) {
      logger.warn(`[Pipeline] Could not mark decision ${decision.id} as sent:`, errorDiagnostic(err));
    }

    // Same activity-log surface as every other agent action (learning +
    // Activity feed + undo infrastructure all read user_action_log).
    // actionValue 'auto-sent' distinguishes it from a drafted reply.
    logUserAction(emailId, decision.proposedAction as UserActionType, {
      threadId: email.threadId,
      senderAddress: email.fromAddress,
      source: 'agent_auto',
      actionValue: AUTO_SENT_ACTION,
    }, storage); // the mailbox may have been switched while the reply went out

    // Notify renderer. Reuses the agent:draft-ready channel with sent:true —
    // verified tolerable: AgentDashboard just refreshes; useEmailDetail's
    // handler looks up a |draft| row / pending proposal, finds neither for a
    // sent reply, and no-ops.
    const mainWindow = getMainWindow();
    if (mainWindow) {
      mainWindow.webContents.send('agent:draft-ready', {
        emailId,
        decisionId: decision.id,
        draftBody,
        sent: true,
      });
    }
    return true;
  } catch (err) {
    if (handedOver) return mayHaveBeenSent(failureCause(err));
    settle(false);
    logger.error(`[Pipeline] Auto-send error for ${emailId} — falling back to Drafts:`, errorDiagnostic(err));
    return false;
  }
}


// ========== Category-label mirroring ==========
// Reflect AI categories onto the mail server so they're visible in the
// provider's own UI (Gmail labels, sarv keyword-labels, folders elsewhere).
// OFF by default; the renderer pushes the setting via pipeline:setCategoryLabels.
export { setCategoryLabelConfig };

/**
 * The Gmail API token for ONE account runtime: the stored GOOGLE-OAUTH grant
 * whose email is that account's own registry address (`registryAccountEmail`).
 * Returns null, the signal to leave labels plain (IMAP only), when the account
 * is unknown (no id, the pre-account default slot, no registry row), when no
 * Gmail grant matches its address (app-password Gmail, non-Gmail), or when the
 * token can't be fetched right now.
 *
 * It fails CLOSED and never substitutes another account's grant. It used to
 * fall back to the FIRST Gmail grant on file, so with two Gmail accounts every
 * per-account pass (provision, backfill, rename, "Remove all labels") and a
 * background account's categorization acted on the first mailbox, and never on
 * the second. A missing colour is cosmetic; a label
 * written into, renamed in or deleted from the wrong mailbox is not.
 */
async function resolveGmailToken(accountId: string | null): Promise<string | null> {
  try {
    const email = registryAccountEmail(accountId).toLowerCase();
    if (!email) {
      if (traceEnabled()) logger.trace(`[Pipeline] resolveGmailToken: no address for acct=${accountLogLabel(accountId, 'default')} → plain labels`);
      return null;
    }
    const grant = (await listAccounts()).find((a) => a.provider === 'gmail' && a.email?.toLowerCase() === email);
    if (!grant) {
      if (traceEnabled()) logger.trace(`[Pipeline] resolveGmailToken: no gmail OAuth grant for acct=${accountLogLabel(accountId)} → plain labels`);
      return null;
    }
    // The account's label, never the grant's address (CLAUDE.md, Logging): it
    // is the label this account's sync and mirror lines carry.
    const token = await getValidAccessToken('gmail' as any, grant.email).catch((e) => {
      logger.warn(`[Pipeline] resolveGmailToken: token fetch failed for acct=${accountLogLabel(accountId)}:`, failureCause(e));
      return null;
    });
    if (traceEnabled()) logger.trace(`[Pipeline] resolveGmailToken: token=${token ? 'yes' : 'no'} (acct=${accountLogLabel(accountId)})`);
    return token;
  } catch (e) {
    logger.warn('[Pipeline] resolveGmailToken error:', failureCause(e));
    return null;
  }
}

/**
 * Enqueue a single label op mirroring `categorySlugs` for `email` onto its
 * account's server (persist-first via the op queue → offline-safe, at-least-
 * once). Best-effort: never throws into categorization. For a Gmail account
 * connected over OAuth we additionally paint the label colors via the Gmail API;
 * everything else gets plain labels.
 */
/** A Gmail account, detected from its folder set (`[Gmail]/*` mailboxes). Only
 *  these get Gmail-API colouring; other accounts get plain IMAP labels. */
function isGmailAccount(folders: any[]): boolean {
  return folders.some((f: any) => (f.path || '').startsWith('[Gmail]'));
}

/**
 * Apply category labels to ONE email: on a Gmail account (and only there) create
 * + colour the nested label via the Gmail API first; then enqueue the IMAP
 * apply (keyword / copy-to-label / folder). Shared by the per-email hook and the
 * backfill so both behave identically.
 */
async function applyEmailLabels(
  engine: any,
  email: any,
  folderPath: string,
  cats: Array<{ slug: string; name: string }>,
  isGmail: boolean,
  token: string | null,
  bySlug: Map<string, { name?: string; color?: string }>,
  canApply?: () => Promise<boolean>,
): Promise<string> {
  const queue = engine?.operationQueue;
  if (!queue) return 'noop';
  // cats.length === 0 is VALID here: the mail lost all its categories, so we skip
  // the apply and fall straight to stale-removal below (strip every label).
  const mirrorCats = isGmail
    ? cats.filter((category) => category.slug !== 'important' && !(GMAIL_CLASSIFICATION_CATEGORY_SLUGS as readonly string[]).includes(category.slug))
    : cats;
  let res: string = 'success';
  if (cats.length > 0) {
    if (isGmail && token && mirrorCats.length > 0) {
      await ensureGmailLabelColor(token, SARV_LABEL_PARENT); // parent so children nest
      for (const c of mirrorCats) {
        await ensureGmailLabelColor(token, folderPathForCategory(c, '/'), bySlug.get(c.slug)?.color);
      }
    }
    if (canApply && !await canApply()) return 'superseded';
    res = await queue.applyCategoryLabels(folderPath, email.uid, { categories: cats, host: '', mode: categoryLabelConfig.folderMode });
  }

  // Gmail ONLY: reconcile away STALE labels. Mirroring is add-only (COPY), so a
  // re-categorised mail (e.g. reminders → invoice) would keep its old
  // "Sarv Inbox/Reminders" label forever. Strip every category label the mail
  // should NOT have — all defined categories minus the current set — in ONE
  // STORE -X-GM-LABELS command (no delete; a label the mail lacks is a no-op).
  // This keeps Gmail's labels == the app's categories. Best-effort.
  if (isGmail && typeof queue.removeGmailLabels === 'function') {
    const currentLabels = new Set(mirrorCats.map((c) => folderPathForCategory(c, '/')));
    const stale: string[] = [];
    for (const [slug, def] of bySlug) {
      const label = folderPathForCategory({ slug, name: def?.name || slug }, '/');
      if (!currentLabels.has(label)) stale.push(label);
    }
    if (stale.length) {
      if (canApply && !await canApply()) return 'superseded';
      try { await queue.removeGmailLabels(folderPath, email.uid, stale); }
      catch (e) { logger.warn('[Pipeline] stale Gmail label cleanup failed:', failureCause(e)); }
    }
  }

  // The op is persist-first: it executes inline ONLY when the account is
  // connected AND not mid-sync. A background account is almost always mid-sync
  // (realtime IDLE + periodic sync) when a fresh mail is categorized, so the op
  // is 'queued' and would otherwise wait for the NEXT sync's drain (~30s — the
  // delay the user saw). processQueue() only needs a connection (it ignores the
  // syncing flag), so nudge a drain now to apply the label in ~1-2s instead.
  if (res === 'queued' && typeof queue.processQueue === 'function') {
    setTimeout(() => { queue.processQueue().catch(() => { /* next sync drains it */ }); }, 1500);
  }
  return res;
}

/**
 * "engine not connected yet" is a PER-EMAIL condition on a burst: while an
 * account is (re)connecting, every categorized mail hits it, and the fresh
 * categorization and the Phase-3 label drain each try once — so a single burst
 * wrote hundreds of identical info lines, two per UID. The condition is worth
 * knowing about; each individual UID is not. Aggregate per account and emit one
 * line per window, which is the same treatment the IDLE-event storm gets.
 */
const MIRROR_DEFER_LOG_WINDOW_MS = 30_000;
const mirrorDeferrals = new LogAggregator<number>({
  windowMs: MIRROR_DEFER_LOG_WINDOW_MS,
  emit: (summary) => logger.info(
    `[Pipeline] mirror deferred (engine not connected yet) — ${summary};`
    + ' those messages stay label_status=pending and re-apply on the next drain',
  ),
  format: (entries) => entries
    .map(({ key, count, sample }) => `acct=${key}: ${count} message(s), first uid=${sample}`)
    .join(' | '),
});

// Keyed by the account's label, so the summary line never spells out an address.
const noteMirrorDeferred = (acct: string, uid: number): void => mirrorDeferrals.note(accountLogLabel(acct), uid);

/** This email's labels are on the server, or never will be: the drain passes it over from now on. */
function settleLabel(storage: any, emailId: string): void {
  labelSettled(storage, emailId);
  try { storage.getRepositories?.()?.agent?.markLabelDone?.(emailId); } catch { /* non-fatal */ }
}

/** Mirror one email's categories onto ITS OWN account's server. Exported only
 *  so the per-account Gmail-token tests can drive it directly. */
export async function mirrorCategoryLabels(storage: any, email: any, categorySlugs: string[]): Promise<void> {
  if (!email?.id) return;
  const expectedUid = email.uid;
  const expectedFolderId = email.folderId;
  return runClassificationMutation(storage, email.id, async () => {
    const canApply = async (): Promise<boolean> => {
      if (!categoryLabelConfig.enabled) return false; // turned off (labels being removed) meanwhile
      const latest = await storage.getEmail(email.id);
      return !!latest && latest.uid === expectedUid && latest.folderId === expectedFolderId &&
        !existingCategoryClassification(latest) && !automaticCategorizationDeferred(latest) && !await isStoredSpam(storage, latest);
    };
    const accountId = getAccountIdForStorage(storage);
    const acct = accountId ?? 'active';
    try {
      // NOTE: an EMPTY categorySlugs is valid and MUST proceed — that's how a mail
      // the AI cleared gets its stale account labels stripped (applyEmailLabels
      // removes every label not in the current set). Only bail on genuinely bad input.
      if (!categoryLabelConfig.enabled || !email?.uid || !Array.isArray(categorySlugs)) return;
      const latest = await storage.getEmail(email.id);
      if (!latest || latest.uid !== expectedUid || latest.folderId !== expectedFolderId ||
          existingCategoryClassification(latest) || automaticCategorizationDeferred(latest) || await isStoredSpam(storage, latest)) return;
      email = { ...latest };

      // Resolve the engine STRICTLY from THIS email's own storage — the account
      // identity reliably threaded through the pipeline. The email row has no
      // accountId column, so any guess (the old `email.accountId`) fell back to
      // the ACTIVE engine and mis-labelled background accounts. We must NOT fall
      // back to the active engine here: doing so would copy this account's label
      // onto whatever account is active (exactly the bug we're killing). If the
      // account's own engine isn't available/connected yet, SKIP and log — the
      // label is re-applied later (next categorization / the backfill action).
      const engine: any = getSyncEngineForStorage(storage);
      if (!engine) {
        logger.warn(`[Pipeline] mirror skipped acct=${accountLogLabel(acct)} uid=${email.uid}: no engine for this account's storage (won't apply to a wrong account)`);
        return;
      }
      if (!engine.isConnected?.() || !engine.operationQueue) {
        noteMirrorDeferred(acct, email.uid);
        return;
      }

      const folder = await storage.getFolder(email.folderId);
      if (!folder?.path) {
        waitWithLabel(storage, email.id);
        logger.info(`[Pipeline] mirror skipped acct=${accountLogLabel(acct)} uid=${email.uid}: folder ${email.folderId} has no path`);
        return;
      }

      const defs = storage.getCategoryDefinitions?.() ?? [];
      const bySlug = new Map<string, { name?: string; color?: string }>(defs.map((d: any) => [d.slug, d]));
      const cats = categorySlugs.map((slug) => ({ slug, name: bySlug.get(slug)?.name || slug }));

      const folders = await storage.getFolders();
      const isGmail = engine.operationQueue.isGmailCapable?.() ?? isGmailAccount(folders);
      // THIS account's grant, never the pipeline's profile address: that is the
      // ACTIVE account, so a background Gmail account's labels used to be created
      // and coloured in the active account's mailbox instead of its own.
      const token = isGmail ? await resolveGmailToken(accountId) : null;
      if (traceEnabled()) logger.trace(`[Pipeline] mirror acct=${accountLogLabel(acct)} uid=${email.uid} folder=${folderLogLabel(folder.path)} isGmail=${isGmail} token=${token ? 'yes' : 'no'} cats=[${cats.map((c) => categoryLogLabel(c.slug, defs.some((d: any) => d.slug === c.slug && d.isSystem))).join(',')}]`);
      const result = await applyEmailLabels(engine, email, folder.path, cats, isGmail, token, bySlug, canApply);
      // Automatic mirrors mark label_status → 'done' only on a CONFIRMED apply. A merely-'queued' op
      // (background account mid-sync) is NOT yet on the server — if it later
      // dead-letters it would be silently lost, so we keep the mail 'pending' and
      // let a later drain re-apply (label ops are idempotent).
      if (result === 'queued') waitWithLabel(storage, email.id);
      else if (result !== 'superseded') settleLabel(storage, email.id);
    } catch (e) {
      if (isMessageGoneError(e)) {
        // The server has no such message (any more) and never will under this
        // number: asked again, it was the same line every 30 seconds for hours.
        settleLabel(storage, email.id);
        logger.info(`[Pipeline] mirror acct=${accountLogLabel(acct)} uid=${email.uid}: the server no longer has the message, no label to set`);
        return;
      }
      waitWithLabel(storage, email.id);
      logger.warn(`[Pipeline] mirror acct=${accountLogLabel(acct)} uid=${email.uid} best-effort failed:`, failureCause(e));
    }
  });
}

/**
 * Backfill labels for ALREADY-categorized older mail: for each connected
 * account, take the most recent `limit` INBOX messages and mirror whatever
 * categories they already carry. Idempotent on Gmail (label) and keyword
 * servers; on folder-COPY providers it would re-copy, so it's a manual action,
 * not automatic. Returns how many mails were (re)labeled.
 */
export async function backfillCategoryLabels(limit = 50): Promise<{ accounts: number; labeled: number }> {
  // NOTE: intentionally does NOT gate on categoryLabelConfig.enabled — this is
  // an explicit user action ("Apply to recent mail"), so honor it even if the
  // on-boot enabled-push hasn't landed. Only the folderMode is taken from config.
  let accounts = 0, labeled = 0;
  for (const [accountId, rt] of getAllAccountRuntimes()) {
    try {
      const storage: any = rt.storage;
      const engine: any = rt.syncEngine;
      if (!storage || !engine?.isConnected?.() || !engine.operationQueue) continue;
      accounts++;
      const defs = storage.getCategoryDefinitions?.() ?? [];
      const bySlug = new Map<string, { name?: string; color?: string }>(defs.map((d: any) => [d.slug, d]));
      const catSlugs = new Set<string>(defs.map((d: any) => d.slug));
      const folders = await storage.getFolders();
      const inbox = folders.find((f: any) => f.specialUse === '\\Inbox' || (f.path || '').toLowerCase() === 'inbox');
      if (!inbox) continue;
      const isGmail = engine.operationQueue.isGmailCapable?.() ?? isGmailAccount(folders);
      const token = isGmail ? await resolveGmailToken(accountId) : null;
      const emails = await storage.getEmailsByFolder(inbox.id, { limit, offset: 0 });
      for (const email of emails) {
        if (!email?.uid) continue;
        const cats = parseTags(email.tags || '')
          .filter((t) => catSlugs.has(t))
          .map((slug) => ({ slug, name: bySlug.get(slug)?.name || slug }));
        if (cats.length === 0) continue;
        try {
          await applyEmailLabels(engine, email, inbox.path, cats, isGmail, token, bySlug);
        } catch (e) {
          // One message deleted elsewhere must not leave the older ones without theirs.
          if (isMessageGoneError(e)) continue;
          throw e;
        }
        labeled++;
      }
    } catch (e) {
      logger.warn('[Pipeline] backfill (one account) failed:', failureCause(e));
    }
  }
  logger.info(`[Pipeline] category-label backfill: ${labeled} mail(s) across ${accounts} account(s)`);
  return { accounts, labeled };
}

/**
 * Bring one account's EXISTING category labels up to date: their colours on a
 * Gmail account connected over OAuth, and on our own server the removal of the
 * empty `Sarv Inbox/*` folders an earlier version made there. It creates
 * nothing: a category's label or folder is created with the first mail filed
 * into it (applyEmailLabels, label-strategy.ts), so connecting an account or
 * adding a category leaves the user's mail server as it was.
 *
 * Returns `handled: true` ONLY when the account was actually online, so a caller
 * tracking "done this session" retries on a later connect otherwise. `updated`
 * counts the labels that were recoloured. Idempotent; never throws.
 */
async function provisionAccountLabels(
  accountId: string,
  rt: { storage: any; syncEngine: any } | undefined,
): Promise<{ handled: boolean; updated: number }> {
  try {
    const storage: any = rt?.storage;
    const engine: any = rt?.syncEngine;
    if (!storage || !engine?.isConnected?.() || !engine.operationQueue) return { handled: false, updated: 0 };
    const defs = (storage.getCategoryDefinitions?.() ?? []).filter(
      (d: any) => d.isEnabled !== 0 && d.isEnabled !== false,
    );
    const cats = defs.map((d: any) => ({ slug: d.slug, name: d.name || d.slug, color: d.color }));
    if (cats.length === 0) return { handled: true, updated: 0 };
    if (!engine.operationQueue.isGmailCapable?.()) {
      await engine.operationQueue.migrateOldCategoryLabels(cats);
      return { handled: true, updated: 0 };
    }
    const existing = new Set<string>(await engine.operationQueue.existingLabelPaths());
    const toColour = cats.filter((c: { slug: string; name: string }) => existing.has(folderPathForCategory(c, '/')));
    const token = toColour.length > 0 ? await resolveGmailToken(accountId) : null;
    let updated = 0;
    if (token) {
      for (const c of toColour) {
        // False when the label already has the right colour, so a repeat stays quiet.
        if (await ensureGmailLabelColor(token, folderPathForCategory(c, '/'), c.color)) updated++;
      }
    }
    return { handled: true, updated };
  } catch (e) {
    logger.warn('[Pipeline] label update (one account) failed:', failureCause(e));
    return { handled: false, updated: 0 };
  }
}

// Coalesce concurrent provisioning passes (connect triggers + the 0/20/60s
// schedule + category-change all call this). Without this, two overlapping runs
// each walk every account and hit the Gmail API in parallel — the doubled
// "colored"/"provisioned" logs. Overlapping callers share the one in-flight run.
let provisionInFlight: Promise<{ accounts: number; updated: number }> | null = null;
export async function provisionCategoryLabels(): Promise<{ accounts: number; updated: number }> {
  if (provisionInFlight) return provisionInFlight;
  provisionInFlight = (async () => {
    let accounts = 0, updated = 0;
    for (const [accountId, rt] of getAllAccountRuntimes()) {
      const { handled, updated: n } = await provisionAccountLabels(accountId, rt);
      if (handled) { accounts++; updated += n; }
    }
    // Only log when something actually changed — a repeat pass stays silent.
    if (updated > 0) logger.info(`[Pipeline] coloured ${updated} category label(s) across ${accounts} account(s)`);
    return { accounts, updated };
  })();
  try { return await provisionInFlight; } finally { provisionInFlight = null; }
}

/**
 * Update the existing labels now, then a couple of times more — background accounts (e.g. a
 * Gmail account while sarv is active) connect AFTER the on-enable trigger fires,
 * so a single immediate pass misses them. Idempotent, so the retries are safe.
 */
export function scheduleProvisionCategoryLabels(): void {
  void provisionCategoryLabels();
  setTimeout(() => { void provisionCategoryLabels(); }, 20_000).unref?.();
  setTimeout(() => { void provisionCategoryLabels(); }, 60_000).unref?.();
}

/**
 * Call when a category DEFINITION is added/changed. When mirroring is on, this
 * brings the existing labels' colours up to date on every connected account. A
 * new category's label comes with its first mail. No-op when mirroring is off.
 */
export function onCategoryDefinitionsChanged(): void {
  if (categoryLabelConfig.enabled) void provisionCategoryLabels();
}

// Accounts already provisioned this session (avoids re-running on every sync).
const provisionedThisSession = new Set<string>();
// Accounts with a provisioning pass IN FLIGHT — prevents two near-simultaneous
// connect events for the SAME account from both provisioning it (double Gmail
// API work). Distinct from provisionedThisSession, which records SUCCESS.
const provisioningNow = new Set<string>();

/**
 * Bring an account's existing labels up to date once it has actually CONNECTED
 * (event-driven, not timing-based), no matter how late that is. Guarded so it
 * runs at most once per account per session.
 */
export function provisionCategoryLabelsOnConnect(accountId: string | null | undefined): void {
  if (!categoryLabelConfig.enabled || !accountId) return;
  if (provisionedThisSession.has(accountId) || provisioningNow.has(accountId)) return;
  // Provision THIS specific account, and only record it as done if it was
  // actually online and handled. Marking on *attempt* (the old bug) stranded an
  // account whose engine wasn't connected at this instant — the per-session
  // guard consumed the trigger and it never retried until restart. Now a failed
  // attempt leaves the account un-recorded, so the next connect/sync retries it.
  // provisioningNow dedupes concurrent connect events for the same account.
  provisioningNow.add(accountId);
  void (async () => {
    try {
      const { handled } = await provisionAccountLabels(accountId, getAccountRuntime(accountId));
      if (handled) provisionedThisSession.add(accountId);
    } finally {
      provisioningNow.delete(accountId);
    }
  })();
}

/** Snapshot of what mirroring can currently see — for the in-app diagnostic. */
export function getCategoryLabelDiag(): { enabled: boolean; connected: number; gmail: number } {
  let connected = 0, gmail = 0;
  for (const [, rt] of getAllAccountRuntimes()) {
    const engine: any = rt.syncEngine;
    if (!engine?.isConnected?.() || !engine.operationQueue) continue;
    connected++;
    if (engine.operationQueue.isGmailCapable?.()) gmail++;
  }
  return { enabled: categoryLabelConfig.enabled, connected, gmail };
}

/** Rename a category's server label in place across every connected account
 *  (Gmail via the API, others via IMAP RENAME; keyword providers no-op). */
export async function renameCategoryLabelEverywhere(oldName: string, newName: string): Promise<void> {
  if (!oldName || !newName || oldName === newName) return;
  for (const [accountId, rt] of getAllAccountRuntimes()) {
    try {
      const engine: any = rt.syncEngine;
      const queue = engine?.operationQueue;
      if (!engine?.isConnected?.() || !queue) continue;
      const isGmail = queue.isGmailCapable?.();
      const token = isGmail ? await resolveGmailToken(accountId) : null;
      if (isGmail && token) {
        await renameGmailLabel(token, folderPathForCategory({ slug: '', name: oldName }, '/'), folderPathForCategory({ slug: '', name: newName }, '/'));
      } else {
        await queue.renameCategoryLabel({ slug: '', name: oldName }, { slug: '', name: newName }, categoryLabelConfig.folderMode);
      }
    } catch (e) {
      logger.warn('[Pipeline] rename label (one account) failed:', failureCause(e));
    }
  }
}

/**
 * Called after a category definition is upserted. When mirroring is on: if the
 * display name changed, rename the server label in place; then bring the colours
 * of the existing labels up to date. No-op when mirroring off.
 */
export async function onCategoryDefinitionUpserted(oldName: string | undefined, newName: string | undefined): Promise<void> {
  if (!categoryLabelConfig.enabled) return;
  if (oldName && newName && oldName !== newName) {
    await renameCategoryLabelEverywhere(oldName, newName);
  }
  void provisionCategoryLabels();
}

/** What "Remove labels and stop mirroring" did. Addresses and folder names are for the window, never for a log. */
export interface CategoryLabelRemoval {
  /** Accounts that were handled. */
  accounts: number;
  /** Labels or folders the servers deleted. */
  removed: number;
  /** Messages that existed only in one of our folders and are in the Inbox now. */
  movedToInbox: number;
  /** Folders left in place because they could not be emptied or deleted safely, by account address. */
  kept: Array<{ account: string; folders: string[] }>;
  /** Addresses of the accounts nothing was done for, because they were not connected. */
  notReached: string[];
  /** Addresses of the connected accounts where the clean-up failed as a whole. */
  failed: string[];
}

let removalInFlight: Promise<CategoryLabelRemoval> | null = null;

/**
 * "Remove labels and stop mirroring": mirroring goes off first, so nothing
 * creates a label again behind the clean-up, and then every account's
 * `Sarv Inbox` labels go. Our own server has none (a category is a mark on the
 * message there), Gmail loses the labels and keeps the mail, and a server with
 * folders gets each folder emptied safely first (label-cleanup.ts in core).
 * An account that is not connected is named, never passed over in silence.
 */
export function removeAllCategoryLabels(): Promise<CategoryLabelRemoval> {
  setCategoryLabelConfig({ ...categoryLabelConfig, enabled: false });
  removalInFlight ??= removeLabelsOnEveryAccount().finally(() => { removalInFlight = null; });
  return removalInFlight;
}

async function removeLabelsOnEveryAccount(): Promise<CategoryLabelRemoval> {
  const result: CategoryLabelRemoval = { accounts: 0, removed: 0, movedToInbox: 0, kept: [], notReached: [], failed: [] };
  // The throwing read: an unreadable registry must not pass for "no other accounts".
  const addresses = new Map(readRegistryAccounts().map((account) => [account.id, account.email]));
  const runtimes = new Map(getAllAccountRuntimes());
  for (const accountId of new Set([...addresses.keys(), ...runtimes.keys()])) {
    const account = addresses.get(accountId) ?? '';
    const engine: any = runtimes.get(accountId)?.syncEngine;
    // Two reasons with two remedies, so the user is told which one it was.
    const notDone = () => (engine?.isConnected?.() ? result.failed : result.notReached).push(account);
    try {
      const report = engine?.isConnected?.() ? await engine.operationQueue?.removeSarvInboxLabels() : null;
      if (!report || report.kind === 'unavailable') {
        notDone();
        continue;
      }
      // Gmail can hide a label from IMAP; its own API sees that one too.
      const token = report.kind === 'gmail' ? await resolveGmailToken(accountId) : null;
      const viaApi = token ? await deleteGmailLabelsUnder(token, SARV_LABEL_PARENT) : 0;
      result.accounts++;
      result.removed += report.removed + viaApi;
      result.movedToInbox += report.movedToInbox;
      if (report.kept.length > viaApi) result.kept.push({ account, folders: report.kept });
      if (report.kind === 'folder' && (report.removed > 0 || report.movedToInbox > 0)) {
        sendToWindow('folders:updated', { accountId, folderPath: 'INBOX' });
      }
    } catch (e) {
      logger.warn(`[Pipeline] remove labels failed for acct=${accountLogLabel(accountId)}: ${failureCause(e)}`);
      notDone();
    }
  }
  logger.info(`[Pipeline] removed ${result.removed} Sarv Inbox label(s) across ${result.accounts} account(s); ${result.movedToInbox} message(s) back in the Inbox, ${result.kept.length} account(s) with folders kept, ${result.notReached.length} not connected, ${result.failed.length} failed`);
  return result;
}

// ========== Action Execution ==========

/**
 * Carry out one automatic action (mark read, archive) on the email's OWN account,
 * through the same queued path the user's own actions take, so the server and the
 * folder counts follow and an offline change is replayed. The mail the Inbox Agent
 * may not hide without the user ticking it (changeProtection, the conversation
 * guard) is not touched here either. Resolves whether the email really changed;
 * only then is it logged, and only then does the pipeline record it as done.
 */
async function executeAgentAction(storage: any, emailId: string, action: UserActionType): Promise<boolean> {
  if (!storage || (action !== 'read' && action !== 'archive')) return false;
  try {
    const email = await storage.getEmail(emailId);
    if (!email) return false;
    const change = action === 'read' ? 'mark_read' : 'archive';
    const reason = changeProtection(change, email, email.cleanBody || '')
      ?? await createConversationGuard({ storage, ownAddresses: [...readOwnAddresses()], nowMs: Date.now() })(change, email);
    if (reason) {
      logger.info(`[Pipeline] left ${emailId} alone instead of an automatic ${action}: protected mail`);
      return false;
    }

    let changed = false;
    const testMode = pipeline?.getConfig().testMode === true;
    if (testMode) {
      changed = await changeLocallyOnly(storage, email, action);
    } else {
      const engine = getSyncEngineForStorage(storage) as any;
      const target = { storage, engine, assertCurrent: async () => {}, onChanged: async () => { changed = true; } };
      if (action === 'read') await changeAssistantReadFlags(target, [emailId], true);
      else await changeAssistantMailLocation(target, [emailId], 'archive');
    }
    if (!changed) return false;
    await logUserAction(emailId, action, {
      threadId: email.threadId, senderAddress: email.fromAddress, source: 'agent_auto', ...(testMode ? { actionValue: TEST_MODE_ACTION } : {}),
    }, storage);
    logger.info(`[Pipeline] Executed ${action} on ${emailId} ${testMode ? '(testMode)' : '(+IMAP)'}`);
    return true;
  } catch (error) {
    logger.error(`[Pipeline] automatic ${action} on ${emailId} did not happen:`, errorDiagnostic(error));
    return false;
  }
}

/** Test mode: the local row only, never the server. */
async function changeLocallyOnly(storage: any, email: any, action: 'read' | 'archive'): Promise<boolean> {
  if (action === 'read') return setEmailReadFlag(storage, email.id, true, 'pipeline auto-read');
  const archive = await resolveStandardFolder(storage, 'archive');
  if (!archive || archive.id === email.folderId) return false;
  await storage.updateEmail(email.id, { folderId: archive.id });
  return true;
}

// ========== Event Trigger ==========

/**
 * Find the account storage that actually CONTAINS `emailId`. Email ids are
 * globally unique (per-account hash prefix), and the email:synced / body-ready
 * events don't carry a reliable accountId (the emails table has no accountId
 * column, and the sync engine doesn't know its own account). So — rather than
 * mis-routing a background account's new mail to the ACTIVE storage (where it
 * isn't found, so it silently waits for the 30s poll) — we resolve the real
 * owning account by a cheap indexed lookup, trying the hint first. This is what
 * makes event-driven categorization work for BACKGROUND accounts, not just the
 * active one.
 */
/** Categorize a freshly-available email now (event-driven). Shared by the
 *  email:synced and body-ready handlers. Resolves the OWNING account, gates on
 *  body-present / not-read / not-done, then runs the pipeline. */
async function triggerCategorizeFor(emailId: string, hintAccountId?: string, source = 'event'): Promise<void> {
  const storage = findStorageForEmail(emailId, hintAccountId);
  if (!storage) return; // not yet in any db — the 30s poll is the catch-all
  const email = await storage.getEmail(emailId);
  if (!email) return;

  const hasBody = (email.cleanBody && email.cleanBody.length > 0) || (email.rawBody && email.rawBody.length > 0);
  if (!hasBody) {
    // Body-less at sync time — the body-ready event re-fires when it lands. A notice
    // that waits for no verdict does not wait for the body either.
    if (noVerdictWillCome() && !await isStoredSpam(storage, email)) announceNewMail(storage, email);
    return;
  }

  const isRead = (email.tags || '').includes('|read|');
  if (isRead) {
    // Already triaged (opened on Gmail web / another client) — don't spend
    // tokens; mark done so the poll doesn't keep revisiting it.
    (storage as any).getRepositories()?.agent?.markAgentGaveUp?.(emailId, {});
    return;
  }

  // Already categorized (e.g. body re-fetched on open) — nothing to do.
  const status = (storage as any).db?.prepare?.('SELECT agent_status FROM emails WHERE id = ? LIMIT 1')?.get(emailId)?.agent_status;
  if (status === 'done') return;

  // Recency cap — the SAME newest-N window the poll applies (getEmailsPendingAgent).
  // Auto-categorize only the newest AUTO_BACKLOG_RECENT_CAP emails by date. This is
  // the gate that stops the historical BACKFILL from being categorised: an old mail
  // whose body just landed (body-prefetch draining the archive) fires body-ready →
  // here, but falls outside the window, so it keeps its body for SEARCH and spends
  // NO LLM call. Live/new mail is always within the window → always categorised in
  // real time. Left 'pending' (not marked done) so a manual bulk run can still
  // categorise history on demand — identical to how the poll treats it.
  const withinWindow = (storage as any).db?.prepare?.(
    `SELECT 1 FROM emails WHERE id = ? AND date >= (SELECT MIN(date) FROM (SELECT date FROM emails ORDER BY date DESC LIMIT ?)) LIMIT 1`,
  )?.get(emailId, AUTO_BACKLOG_RECENT_CAP());
  if (!withinWindow) {
    logger.debug(`[Pipeline:Event] ${source} → ${emailId} outside newest-${AUTO_BACKLOG_RECENT_CAP()} window — body kept for search, categorization skipped`);
    return;
  }

  const threadId = email.threadId;
  if (!threadId) return;
  // Once per email that arrives: thousands on a first sync.
  if (traceEnabled()) logger.trace(`[Pipeline:Event] ${source} → ${emailId} thread=${messageIdForLog(threadId)} acct=${accountLogLabel(getAccountIdForStorage(storage), 'active')}`);
  processEmail(emailId, threadId, storage);
}

function startEventTrigger(): void {
  if (unsubscribeSync) return;
  const eventBus = getEventBus();

  unsubscribeSync = eventBus.on('email:synced' as any, async (event: any) => {
    if (!event.isNew) return;
    const emailId = event.email?.id || event.emailId;
    if (!emailId) return;
    await triggerCategorizeFor(emailId, event.email?.accountId || event.accountId, 'email:synced');
  });

  // Body fetch completes AFTER email:synced (bodies load lazily), so new mail is
  // body-less at sync time and would otherwise wait for the 30s poll. This fires
  // the moment the body lands — near-instant categorization for every account.
  unsubscribeBodyReady = eventBus.on('email:body-ready' as any, async (event: any) => {
    const emailId = event.emailId;
    if (!emailId) return;
    await triggerCategorizeFor(emailId, undefined, 'body-ready');
  });
}

// ========== Polling Trigger (Fallback) ==========

/** Every open mailbox once: the active one (the slot before any account included) and each account's. */
function openStorages(): any[] {
  return [...new Set<any>([getStorage(), ...[...getAllAccountRuntimes()].map(([, rt]) => rt.storage)])].filter(Boolean);
}

/** Start on one mailbox's waiting mail, newest first, within the window of recent mail. */
function startWaitingMail(storage: any, agentRepo: any): void {
  // Phase 1: Pending extraction — bounded to the recent-mail window so the
  // background pipeline never chews through the whole historical mailbox.
  const pendingExt = agentRepo.getEmailsPendingExtraction(5, AUTO_BACKLOG_RECENT_CAP());
  for (const e of pendingExt) {
    if (!processingLock.has(e.id)) {
      if (traceEnabled()) logger.trace(`[Pipeline:Poll] P1 start: ${e.id} thread=${messageIdForLog(e.threadId)}`);
      processEmail(e.id, e.threadId, storage);
    }
  }

  // Phase 2: Pending agent (extraction done) — same recent-window cap.
  const pendingAgent = agentRepo.getEmailsPendingAgent(10, AUTO_BACKLOG_RECENT_CAP());
  for (const e of pendingAgent) {
    if (!processingLock.has(e.id)) {
      // Per-email, every tick: TRACE only (SARV_LOG_LEVEL=trace), never an
      // INFO line naming each sender (CASA L-7), and the id only: not the
      // sender's address even at TRACE, which a user can switch on and then
      // attach. With no live provider this is a local-score-only finalize
      // pass, not an AI run.
      if (traceEnabled()) logger.trace(`[Pipeline:Poll] P2 start${aiConfig ? '' : ' (no-AI finalize)'}: ${e.id}`);
      processingLock.add(e.id);
      runPipeline2(e.id, storage).finally(() => processingLock.delete(e.id));
    }
  }
}

/** The same in every open mailbox at once, without waiting for the next poll. */
function startAllWaitingMail(): void {
  if (!pollingTimer) return;
  for (const storage of openStorages()) {
    try {
      startWaitingMail(storage, storage.getRepositories().agent);
    } catch (error) {
      logger.warn('[Pipeline] could not start on an account\'s waiting mail:', failureCause(error));
    }
  }
}

function startPollingTrigger(): void {
  if (pollingTimer) return;
  setPipelineSignals({ providerAnswered: noteAnswerElsewhere, sortWaitingMail: sortWaitingMailNow });

  pollingTimer = setInterval(async () => {
    // Surface the pipeline's real AI availability to the renderer once per tick.
    // Guard-deduped, so this only actually fires on a transition. The first tick
    // is ~30s in — long enough for the renderer to have pushed its config on
    // mount, so a normal startup never flashes the "AI paused" banner; only a
    // genuinely config-less pipeline reports unavailable.
    emitAiPipelineStatus();
    // Categorize EVERY account, not just the active one. Build the target set
    // from all initialized account runtimes plus the active account (covers the
    // pre-account default slot), deduped by storage instance. Each account is
    // processed against its OWN db so categories land in the right place.
    const storages = openStorages();

    // Non-essential per-account maintenance (stuck-row heal + read/spam sweep +
    // UI stats) runs on a slower cadence than the 30s work-fetch, so it doesn't
    // block the event loop every tick per account.
    const runMaintenance = Date.now() - lastPollMaintenanceAt > POLL_MAINTENANCE_INTERVAL_MS;
    if (runMaintenance) lastPollMaintenanceAt = Date.now();

    let aggExtPending = 0;
    let aggAgentPending = 0;
    for (const storage of storages) {
     try {
      const repos = (storage as any).getRepositories();
      if (!repos?.agent) continue;

      // Live backlog counts for the UI — cheap every tick: the partial indexes
      // on extraction_status='pending' / agent_status='pending' make these
      // COUNTs O(pending), not a full scan. Keeps the dashboard counter live
      // without the full-table getPipelineStats scan (throttled below).
      // Count only ACTIONABLE backlog — pending mail within the same newest-N
      // window the poll actually processes (AUTO_BACKLOG_RECENT_CAP, applied by
      // the count helpers themselves). Without that bound, the historical
      // backfill (inserted agent_status='pending' by default, intentionally
      // never auto-categorised) would show lakhs of "pending" forever.
      try {
        // Count what each phase can ACTUALLY pick up, via the same predicates
        // getEmailsPendingExtraction / getEmailsPendingAgent select on. Both
        // counts here used to be bare `<phase>_status='pending'`, which also
        // counted rows the worker skips (no body, extraction not done,
        // read/spam/trash) — so the bar could sit at "1 pending" forever with
        // no phase ever starting and no error anywhere.
        aggExtPending += repos.agent.countExtractionEligible(AUTO_BACKLOG_RECENT_CAP());
        aggAgentPending += repos.agent.countAgentEligible(AUTO_BACKLOG_RECENT_CAP());
      } catch { /* best effort */ }

      if (runMaintenance) {
        // Self-heal the pending limbo: finalize mail that is counted 'pending'
        // but that no phase can ever select. Disqualified (read/spam/junk/trash)
        // goes at once; body-less mail only once it is old enough that the body
        // is never arriving — a recent one is left alone for phase 1 to pick up
        // when the download lands. Idempotent, so re-running is a no-op.
        try {
          const healed = await runSteps((repos.agent as AgentRepository).healStuckPipelineRowSteps(STUCK_AGENT_MAX_AGE_SECONDS));
          if (healed.disqualified > 0 || healed.abandoned > 0 || healed.extractionAbandoned > 0) {
            logger.info('[Pipeline:Poll] healed stuck rows — ' +
              `disqualified=${healed.disqualified} abandoned=${healed.abandoned} ` +
              `extractionAbandoned=${healed.extractionAbandoned}`);
          }
          // Anything still stuck is a NEW shape we have not accounted for.
          // Name it rather than let it silently park the progress bar again.
          const stillStuck = repos.agent.getStuckPipelineRows(3, AUTO_BACKLOG_RECENT_CAP());
          const named = stillStuck.map((r: { id: string; reason: string }) => `${r.id}(${r.reason})`).join(', ');
          if (named && named !== namedStuckRows.get(storage)) {
            logger.warn(`[Pipeline:Poll] ${stillStuck.length} row(s) still stuck after heal: ${named}`);
          }
          namedStuckRows.set(storage, named);
        } catch (e) {
          logger.warn('[Pipeline:Poll] stuck-row heal failed:', failureCause(e));
        }

        // Per-account snapshot for the log line — body-FREE. This used to call
        // getPipelineStats(), whose hasBodyClause (LENGTH(TRIM(body)) over every
        // row) is a full multi-GB body scan; running it every maintenance tick
        // froze the main thread ~13s on a large mailbox (the recurring CPU spike
        // in app.log). getPipelineStatsLite is index-only. The actionable,
        // body-aware backlog is already the cheap aggExtPending/aggAgentPending
        // above; this line just adds the raw total + raw status pending.
        const stats = repos.agent.getPipelineStatsLite();
        const hasPending = stats.extractionStatusPending > 0 || stats.agentStatusPending > 0;
        if (hasPending || Math.random() < 0.1) {
          logger.info(`[Pipeline:Poll] acct total=${stats.totalEmails} ext_status_pending=${stats.extractionStatusPending} agent_status_pending=${stats.agentStatusPending} hasAI=${!!aiConfig} lock=${processingLock.size}`);
        }
      }

      // Phases 1 and 2: the mail that waits.
      startWaitingMail(storage, repos.agent);

      // Phase 3: Drain pending category-label mirroring. Durable per-email
      // label_status means a burst/restart eventually labels ALL categorized mail
      // (deferred 'pending' from a disconnected engine + the legacy recent-INBOX
      // backlog), not just the live-IDLE mail — the exact gap behind "only the 2
      // newest got Gmail labels". Bounded per tick (gradual, Gmail-rate-safe) and
      // only while THIS account's engine is connected.
      if (categoryLabelConfig.enabled) {
        const labelEngine: any = getSyncEngineForStorage(storage);
        if (labelEngine?.isConnected?.() && labelEngine.operationQueue) {
          const slugSet = getCategorySlugSet(storage);
          const pendingLabel = labelsDue<any>(storage, LABEL_DRAIN_BATCH, (limit) => repos.agent.getEmailsPendingLabel(limit, AUTO_BACKLOG_RECENT_CAP()));
          for (const e of pendingLabel) {
            if (automaticCategorizationDeferred(e) || await isStoredSpam(storage, e)) continue;
            const authority = existingCategoryClassification(e);
            // Manual changes already have a durable native/full-selection
            // operation. A second AI mirror could overwrite a newer choice.
            if (authority) { repos.agent.markLabelDone(e.id); continue; }
            // The AI's VERDICT, never the tag string. Reading tags here is what
            // wrote our own `Sarv Inbox/Important` label onto mail whose only
            // claim to importance was Gmail's own `\Important` guess.
            const decision = labelDrainDecision(e.aiCategories, slugSet);
            // 'retire' = no recorded verdict (a row categorized before this
            // column existed). We cannot mirror it — we do not know what the AI
            // said — and we must not strip, which would pull correct labels off
            // old mail. It is retired rather than skipped so the drain does not
            // re-select the same rows every tick; see labelDrainDecision.
            if (decision.action === 'retire') { repos.agent.markLabelDone(e.id); continue; }
            // An EMPTY verdict still reconciles — that is how a mail the AI
            // cleared gets its stale account label STRIPPED (mirrorCategoryLabels
            // handles both apply and removal). It flips label_status → 'done'
            // only on a confirmed apply, or when the message is gone; any other
            // stays 'pending' and is asked for again later, less and less often.
            await mirrorCategoryLabels(storage, e, decision.categories);
          }
        }
      }
     } catch (e) {
       // Isolate one account's failure so it never skips the accounts after it
       // in this tick (the loop must keep fanning out across all accounts).
       logger.warn('[Pipeline:Poll] account tick failed (isolated):', failureCause(e));
     }
    }

    void draftWaitingReplies();

    // Periodic cross-account reconciliation (~5 min; first poll runs it): copy
    // each account's existing categories onto the same message in other
    // accounts. Handles mail categorized before propagation, and read copies
    // that were skipped. Idempotent + bounded, so it's cheap after the first pass.
    if (Date.now() - lastReconcileAt > 5 * 60_000) {
      lastReconcileAt = Date.now();
      let reconciled = 0;
      for (const storage of storages) {
        try {
          const repos = (storage as any).getRepositories();
          const slugs = getCategorySlugSet(storage);
          // ai_categories, not tags: this sweep COPIES categories into other
          // accounts, so reading the tag string spread one account's Gmail
          // `\Important` guess to every linked account as an AI decision.
          // A row with no recorded verdict (NULL) has nothing to copy.
          const rows = repos.agent.db?.prepare?.(
            `SELECT message_id AS mid, ai_categories AS aiCategories FROM emails WHERE message_id IS NOT NULL AND agent_status='done' AND ai_categories IS NOT NULL ORDER BY date DESC LIMIT 500`
          )?.all() as Array<{ mid: string; aiCategories: string | null }> | undefined;
          for (const r of rows || []) {
            const cats = mirrorableCategories(r.aiCategories, slugs);
            if (cats?.length) await propagateCategoriesToLinkedAccounts(r.mid, cats, storage);
            // Yield to the event loop periodically — a large sweep is up to
            // accounts×500 propagations, each a synchronous scan of every
            // account's DB, so without this it blocks the main thread in one
            // burst. Bounded work, but let IPC/IMAP/UI breathe between chunks.
            if (++reconciled % 100 === 0) await new Promise((res) => setImmediate(res));
          }
        } catch { /* skip */ }
      }
    }

    // Emit aggregate backlog stats every tick — the counts above are cheap, so
    // the dashboard counter stays live (including dropping to 0 promptly).
    const mainWindow = getMainWindow();
    if (mainWindow && (aggExtPending > 0 || aggAgentPending > 0)) {
      mainWindow.webContents.send('pipeline:stats', { extractionPending: aggExtPending, agentPending: aggAgentPending });
    }

    // Diagnostic snapshot — throttled to maintenance ticks (a sync SQLite write,
    // no need to persist every 30s). Lets us (and the UI) see WHY categorization
    // is or isn't running: AI config present? enabled? paused by a terminal
    // error? and the last error reason. Stored in the core DB (see
    // getPipelineAiState) rather than a plaintext file.
    if (runMaintenance) {
      try {
        setPipelineAiState({
          at: new Date().toISOString(),
          hasAI: !!aiConfig,
          enabled: pipeline?.getConfig().enabled ?? null,
          pausedForMs: Math.max(0, aiPausedUntil - Date.now()),
          lastAIErrorReason: lastAIErrorReason || null,
          aggAgentPending, aggExtPending,
        });
      } catch { /* ignore */ }
    }
  }, POLLING_INTERVAL_MS);
}

// ========== IPC Handlers ==========

let pipelineIpcRegistered = false;
function registerPipelineIPC(): void {
  if (pipelineIpcRegistered) return; // idempotent — init runs on every setConfig
  pipelineIpcRegistered = true;
  ipcMain.handle('pipeline:setCategoryLabels', async (_e, cfg: { enabled: boolean; folderMode: FolderLabelMode }) => {
    const before = categoryLabelConfig;
    setCategoryLabelConfig(cfg || { enabled: false, folderMode: 'copy' });
    const { enabled, folderMode } = categoryLabelConfig;
    // Sent again with every change of an AI setting, and dragging a slider sends many.
    if (enabled !== before.enabled || folderMode !== before.folderMode) {
      logger.info('[Pipeline] category-label mirroring:', enabled ? `on (folders=${folderMode})` : 'off');
    }
    // When turned on, bring the labels that already exist up to date, retrying
    // for accounts that connect a bit later. Nothing is created here.
    if (enabled && !before.enabled) scheduleProvisionCategoryLabels();
    return { success: true };
  });

  /** "Apply to recent mail": put labels on the most recent already-categorized
   *  mail, then colour the ones that existed before. Manual — see
   *  backfillCategoryLabels for why it isn't automatic on folder providers. */
  ipcMain.handle('pipeline:syncCategoryLabels', async (_e, limit?: number) => {
    try {
      const back = await backfillCategoryLabels(typeof limit === 'number' ? limit : 50);
      const prov = await provisionCategoryLabels();
      const diag = getCategoryLabelDiag();
      return { success: true, data: { provisioned: prov.updated, labeled: back.labeled, accounts: back.accounts || prov.accounts, ...diag } };
    } catch (error) {
      return ipcFailure('pipeline:syncCategoryLabels', error, 'Could not label your recent mail.');
    }
  });

  /** "Remove labels and stop mirroring". See removeAllCategoryLabels. */
  ipcMain.handle('pipeline:removeCategoryLabels', async () => {
    try {
      const data = await removeAllCategoryLabels();
      return { success: true, data };
    } catch (error) {
      return ipcFailure('pipeline:removeCategoryLabels', error, 'Could not remove the Sarv Inbox labels.');
    }
  });

  /** "Show the mails AI marked as read", for the account on screen. */
  ipcMain.handle('pipeline:listAiMarkedRead', async () => {
    try {
      return { success: true, data: aiMarkedReadMail(requireStorage() as any) };
    } catch (error) {
      return ipcFailure('pipeline:listAiMarkedRead', error, 'Could not load the emails the AI marked as read.');
    }
  });

  /** Whether the AI thought this email is spam, and nobody has decided it yet: the hint above the email. */
  ipcMain.handle('pipeline:aiSpamOpinion', async (_e, emailId: string, accountId?: string) => {
    try {
      const storage = await requireNamedOrActiveStorage(accountId) as any;
      // Asked for every message of an open conversation: nearly all end here, without reading the email.
      const row = storage.db.prepare('SELECT ai_categories AS verdict FROM emails WHERE id = ?').get(emailId) as { verdict: string | null } | undefined;
      if (!aiThinksSpam(row?.verdict)) return { success: true, data: false };
      const email = await storage.getEmail(emailId);
      return { success: true, data: !!email && !email.spamUserVerdict && !await isStoredSpam(storage, email) };
    } catch (error) {
      return ipcFailure('pipeline:aiSpamOpinion', error, 'Could not read the AI verdict for this email.');
    }
  });

  ipcMain.handle('pipeline:clearAIConfig', async () => {
    forgetPipelineAIConfig();
    try {
      await clearPipelineAIConfig();
    } catch (e) {
      logger.warn(`[Pipeline] could not clear the saved AI config: ${failureCause(e)}`);
    }
    return { success: true };
  });

  ipcMain.handle('pipeline:setAIConfig', async (_e, config: AIProviderConfig) => {
    aiConfigPushed = true;
    const push = ++aiConfigPushes;
    // Not a failure: what replaced this push is what the renderer wants now.
    const overtaken = { success: true, superseded: true };
    // A provider signed in with an account that is gone can only ever fail. The
    // renderer re-pushes its default the moment main reports "no AI" (see
    // helpers.ts), and during an account's removal that default is still the
    // removed Sarv provider. Taking it would report AI as available while every
    // call fails. Unreadable store: unknown, not gone, so it stands.
    const signIn = oauthSignInOfAIConfig(config);
    if (signIn && await getOAuthAccount(signIn.provider, signIn.email).then((a) => !a, () => false)) {
      if (push !== aiConfigPushes) return overtaken;
      const reason = 'This AI provider\'s sign-in was removed. Connect a provider to turn AI back on.';
      logger.warn(`[Pipeline] AI config refused: its ${signIn.provider} sign-in is no longer on this device`);
      dropLiveAIConfig();
      lastAIErrorReason = reason;
      void clearPipelineAIConfig().catch((e: Error) => logger.warn(`[Pipeline] could not clear the saved AI config: ${failureCause(e)}`));
      emitAiPipelineStatus();
      // The renderer ignores a push's answer, and a provider still listed there
      // with no sign-in behind it would otherwise show no sign of a problem.
      reportAIConfigRefused(reason);
      return { success: false, error: reason };
    }
    // Fill in the saved API key (the renderer sends only its providerId) and
    // wrap oauth-backed configs so every LLM call fetches a fresh bearer.
    let prepared: AIProviderConfig;
    try {
      prepared = await prepareAIProviderConfig(config);
    } catch (error) {
      if (isAIEndpointRefusedError(error)) {
        refuseAIConfig(error);
        // Nor is a refused address the one to bring back after a restart. Any
        // other refusal leaves the saved config where it is.
        if (ADDRESS_REFUSALS.has(error.reason)) {
          void clearPipelineAIConfig().catch((e: Error) => logger.warn(`[Pipeline] could not clear the saved AI config: ${failureCause(e)}`));
        }
        // A key that could not be READ right now is tried again (bounded): the
        // renderer re-pushes only when main reports a change, and nothing
        // reports one when the keychain becomes readable.
        if (isTransientKeyRefusal(error)) scheduleAIKeyRetry(config, push);
        return { success: false, error: aiRefusalSentence(error.reason) };
      }
      return ipcFailure('pipeline:setAIConfig', error, 'Could not set up the AI provider.');
    }
    if (push !== aiConfigPushes) return overtaken;
    const authMode = prepared.resolveBearer ? 'oauth' : 'apiKey';
    logger.info(
      `[Pipeline] AI config set: ${config.type}/${config.model} (auth=${authMode})`,
    );
    // A fresh config means the user (re)configured / re-signed-in the provider —
    // lift any terminal-error pause and let categorization resume immediately.
    applyPreparedAIConfig(config, prepared);
    return { success: true };
  });

  // `pipeline:processBatch` and `pipeline:status` were removed (CASA
  // revalidation): never bound in the preload, so no window could call them.
  // The pipeline runs its own batches (the poll loop above).
}
