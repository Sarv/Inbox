/**
 * Unified Email Intelligence Pipeline
 *
 * Handles AI categorization + action execution in ONE LLM call per batch.
 * Priority scoring is done EXTERNALLY by BehaviorIntelligence (caller's responsibility).
 *
 * Steps:
 *   1. ENRICH — gather sender stats, contact type, thread context
 *   2. AI CATEGORIZE — one LLM call with full enriched context
 *   3. SAVE — categories as tags, ai metadata
 *   4. EXECUTE/PROPOSE — confidence-based action routing
 *
 * Platform-agnostic — no Electron deps, everything injected.
 */

import type {
  IAgentStorage,
  AgentConfig,
  UserActionType,
  ContactType,
} from '../types/agent';
import type { EmailRecord } from '../types/models';
import { isAddressedTo, isAutomatedSender } from '../utils/automated-sender';
import { automaticCategorizationDeferred, existingCategoryClassification } from '../utils/category-authority';
import { errorDiagnostic } from '../utils/error-diagnostic';
import { logger } from '../utils/logger';
import { atSameCompany } from '../utils/same-company';
import { isSpamProtectedEmail, type SpamFolderMetadata } from '../utils/spam-protection';
import { removeTag } from '../utils/tags';

import {
  applySecurityGate,
  buildCategorizationPrompt,
  buildEmailText,
  buildSecurityContext,
  validateCategorizationResponse,
  type EnrichedEmail,
  type CategoryDef,
  type CategorizationResult,
  MAX_BODY_LENGTH,
} from './categorization-utils';


// ========== Types ==========

/** What the user usually does with one category's mail, and how many different emails say so. */
export interface LearnedHabit { action: string; rate: number; samples: number }

/** An action learned from fewer different emails than this is a coincidence, never a reason to act. */
export const MIN_LEARNED_EMAILS = 5;

/**
 * Everything the background agent may do to mail by itself. Deleting and reporting
 * spam are the user's: they never reached the server from here, and both are
 * offered as a suggestion instead (the AI's spam opinion, above the email).
 */
const AUTOMATIC_ACTIONS: ReadonlySet<string> = new Set(['read', 'archive'] satisfies UserActionType[]);

/** Whether a habit with this action can lead to anything: done by itself, or a drafted reply. */
export function isLearnableAction(action: string): boolean {
  return AUTOMATIC_ACTIONS.has(action) || action === 'reply' || action === 'reply_all';
}

/** Categories that say the mail matters: habit never marks it read or archives it. */
const NEVER_BY_HABIT: ReadonlySet<string> = new Set(['important', 'needs_response', 'reminders']);

export interface UnifiedPipelineDeps {
  /** Decisions are saved with the email they are about, in that email's own account. */
  agentStorage: Pick<IAgentStorage, 'saveDecision'>;
  /**
   * Who the user is in the account of the email being processed: address, name, and
   * the other addresses they receive that account's mail at. Read for every email (the
   * desktop passes getters), because one pipeline sorts the mail of every account. An
   * empty address means "not known": nothing is then decided from it.
   */
  readonly userEmail: string;
  readonly userName?: string;
  readonly userAliases?: readonly string[];
  callAI: (systemPrompt: string, userMessage: string) => Promise<string>;
  getEmail: (id: string) => Promise<EmailRecord | null>;
  /** Folder metadata recognizes provider Spam/Junk even when the mailbox uses a localized name. */
  getFolder?: (id: string) => SpamFolderMetadata | null | Promise<SpamFolderMetadata | null>;
  /** All folders identify linked provider Junk membership, including localized paths. */
  getFolders?: () => readonly SpamFolderMetadata[] | Promise<readonly SpamFolderMetadata[]>;
  getSenderContextBatch: (emails: string[]) => Record<string, any>;
  getThreadDepths: (threadIds: string[]) => Record<string, number>;
  getSenderRepetitionStats: (emails: string[]) => { sameSubject: Record<string, Record<string, number>>; totalEmails: number };
  getEnabledCategoryDefinitions: () => CategoryDef[];
  saveEmailCategoriesBatch: (batch: Array<{
    emailId: string;
    categories: { slug: string; confidence: number }[];
    isSpam: boolean;
    reasoning: string;
    processedAt: number;
    confidence: number;
  }>) => number;
  /**
   * Carry out an automatic action the way the user's own would be. Resolves true only
   * when the email really changed: a missing email, a protected one, or a change that
   * could not be queued is false, and is never recorded as done.
   */
  executeAction: (emailId: string, action: UserActionType, value?: string) => Promise<boolean>;
  getContactType: (email: string) => ContactType;
  getImportanceScore: (emailId: string) => number;
  /** What the user usually does with mail in these categories, most frequent first (only these are read). */
  getCategoryCorrelations: (slugs: readonly string[]) => Record<string, readonly LearnedHabit[]>;
  /** Save extracted contact notes */
  saveNotes?: (notes: Array<{ email: string; note: string; category: string; sourceEmailId?: string }>) => number;
  /** Get existing notes for a sender (for LLM prompt) */
  getNotesForPrompt?: (email: string) => string;
  /**
   * Optional hook to fetch user-edited prompt templates by id. Keys used:
   *   'categorization_system' — categorization prompt scaffolding
   *   'agent_plan' / 'agent_draft' — reply drafter (consumed directly by
   *      AgentReplyDrafter, not this pipeline)
   */
  getPromptTemplate?: (id: string) => string | null | undefined;
  /**
   * Optional addressing gate. When provided and it returns false for an
   * enriched email, the pipeline strips the `needs_response` category and
   * forces `shouldAutoDraft=false` on the categorization result — keeping
   * the user-facing invariant "every needs_response has a draft, and
   * nothing gets either if the email is not addressed to me".
   *
   * Wired from the service layer where the addressing helpers live.
   */
  isUserAddressed?: (email: EnrichedEmail) => boolean;
}

export interface PipelineResult {
  emailId: string;
  categories: string[];
  isSpam: boolean;
  /** The security filter called it spam, so it was tagged; without this, `isSpam` is only the model's opinion. */
  spamByFilter?: boolean;
  categorizationConfidence: number;
  reasoning: string;
  predictedAction: UserActionType | null;
  actionConfidence: number;
  executed: boolean;
  proposed: boolean;
  /** ID of the agent_decisions row (if created) */
  decisionId?: string;
  /**
   * True when the categorize LLM call failed (threw, or returned no
   * result for this email despite enabled categories) — as opposed to a
   * legitimately empty categorization. Lets the caller leave the email
   * pending for retry instead of marking it done un-categorized.
   */
  categorizationFailed?: boolean;
  /**
   * True ONLY for a deterministic parse failure: the LLM responded but this
   * email was absent from / unparseable in that response (validator returned no
   * result for it) — NOT a thrown transient/auth/credit error. Lets the caller
   * cap retries on genuinely un-parseable emails while keeping transient
   * failures pending for retry indefinitely.
   */
  categorizationParseFailed?: boolean;
  /**
   * What the provider call threw. The caller tells a provider that is down or refuses
   * everything (no strike, wait) from one email it rejects. May quote mail: never log it.
   */
  categorizationError?: unknown;
  /** Existing provider/user classification; no categorizer call or AI verdict was made. */
  classificationSource?: 'provider' | 'user';
  /** Provider discovery must be retried before considering this email unclassified. */
  classificationPending?: boolean;
}

export interface UnifiedPipelineConfig extends AgentConfig {
  batchSize: number;
  interBatchDelayMs: number;
  /**
   * `false` while the app window is starting or reconnecting and has not settled
   * its AI settings yet: "not ready", which is not "off". Nothing is sent to the
   * AI and no mail is closed as "AI is off"; it waits. Absent means ready, so a
   * window that never says anything changes nothing. Never stored.
   */
  assistReady?: boolean;
}

/** Enrichment inputs fetched once per chunk and shared across its emails. */
interface EnrichmentContext {
  senderContextMap: Record<string, any>;
  threadDepthMap: Record<string, number>;
  repetitionStats: { sameSubject: Record<string, Record<string, number>>; totalEmails: number };
}

const DEFAULT_CONFIG: UnifiedPipelineConfig = {
  // Default ON: the agent categorizes, prioritizes, and drafts replies out
  // of the box. This is the passive/safe surface — autonomous ACTIONS
  // (auto-triage, auto-read, auto-SEND) stay individually opt-in below and
  // default off, so enabling the agent never changes or sends any mail.
  enabled: true,
  autoActThreshold: 0.85,
  suggestThreshold: 0.5,
  autoTriage: false,
  autoRead: false,
  draftReplies: true,
  autoReply: false,
  autoStar: false,
  autoPrioritize: true,
  neverAutoDeleteFrom: [],
  neverAutoReplyTo: [],
  requireApprovalForNew: true,
  maxAutoActionsPerHour: 50,
  searchWebEnabled: false,
  tavilyApiKey: '',
  testMode: false,
  batchSize: 10,
  interBatchDelayMs: 1500,
};

// ========== Pipeline ==========

export class UnifiedPipeline {
  private config: UnifiedPipelineConfig;
  private processingSet = new Set<string>();
  /** A successful current verdict may file its own newly saved local Spam tag. */
  private savedSpamVerdicts = new WeakSet<CategorizationResult>();
  private autoActionsThisHour = 0;
  private lastHourReset = 0;

  constructor(
    private deps: UnifiedPipelineDeps,
    config?: Partial<UnifiedPipelineConfig>,
  ) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  updateConfig(updates: Partial<UnifiedPipelineConfig>): void {
    this.config = { ...this.config, ...updates };
  }

  getConfig(): UnifiedPipelineConfig { return { ...this.config }; }

  /**
   * Reserve one slot of the hourly auto-action budget (maxAutoActionsPerHour).
   * Returns false when the circuit breaker is tripped. The service layer's
   * SMTP auto-send (autoReply) draws from the SAME counter as in-pipeline
   * auto-executions, so every autonomous action shares one budget.
   */
  tryReserveAutoAction(): boolean {
    if (!this.checkRateLimit()) return false;
    this.autoActionsThisHour++;
    return true;
  }

  /**
   * Process single email: enrich → categorize → execute/propose.
   */
  async processEmail(email: EmailRecord): Promise<PipelineResult | null> {
    if (this.processingSet.has(email.id)) return null;
    this.processingSet.add(email.id);
    try {
      const existing = await this.existingClassificationResult(email);
      if (existing) return existing;
      const enriched = this.enrichEmail(email);
      let catResult: CategorizationResult | null = null;
      let catFailed = false;
      // Deterministic parse failure (LLM answered but dropped/mangled this
      // email) vs a thrown transient/terminal error. Only the former is safe to
      // give up on after a retry cap; transient errors must stay pending.
      let catParseFailed = false;
      let catError: unknown;

      try {
        const results = await this.categorize([enriched]);
        catResult = results.find(r => r.emailId === email.id) || null;
        if (!catResult) {
          // No result despite enabled categories = LLM/parse failure (the
          // validator returns [] on bad JSON). Empty category defs is the
          // only legitimately-empty case.
          catFailed = this.deps.getEnabledCategoryDefinitions().length > 0;
          catParseFailed = catFailed;
        }
      } catch (error) {
        catFailed = true;
        catError = error;
        // Never the error itself: it can quote the provider's answer, and that the mail.
        logger.error(`[Pipeline] Categorize failed for ${email.id}:`, errorDiagnostic(error));
      }

      // Sync/manual edits can arrive while the provider request is outstanding.
      const latest = await this.deps.getEmail(email.id);
      const ownSpam = !!catResult && this.savedSpamVerdicts.has(catResult);
      const changed = latest ? await this.existingClassificationResult(latest, ownSpam) : null;
      if (changed) return changed;
      const prediction = this.predictFromCategories(email, catResult);
      const execution = await this.executeOrPropose(email, prediction);
      if (execution.spam) return execution.spam;

      return {
        emailId: email.id,
        categories: catResult?.categories || [],
        isSpam: catResult?.isSpam || false, spamByFilter: catResult?.spamByFilter,
        categorizationConfidence: catResult?.confidence || 0,
        reasoning: catResult?.reasoning || '',
        predictedAction: prediction?.action || null,
        actionConfidence: prediction?.confidence || 0,
        executed: execution.executed,
        proposed: execution.proposed,
        decisionId: execution.decisionId,
        categorizationFailed: catFailed,
        categorizationParseFailed: catParseFailed,
        categorizationError: catError,
      };
    } finally {
      this.processingSet.delete(email.id);
    }
  }

  /**
   * Process batch of emails.
   */
  async processBatch(emails: EmailRecord[]): Promise<PipelineResult[]> {
    const results: PipelineResult[] = [];
    for (let i = 0; i < emails.length; i += this.config.batchSize) {
      const chunk = emails.slice(i, i + this.config.batchSize).filter(e => !this.processingSet.has(e.id));
      if (chunk.length === 0) continue;

      for (const e of chunk) this.processingSet.add(e.id);
      try {
        // Fetch sender/thread/repetition stats ONCE for the whole chunk, then
        // enrich each email from those shared maps (was 3 storage calls per
        // email — 30 per 10-email chunk).
        const classifications = await Promise.all(chunk.map((email) => this.existingClassificationResult(email)));
        const unclassified = chunk.filter((_email, index) => !classifications[index]);
        const context = this.buildEnrichmentContext(unclassified);
        const enriched = unclassified.map(e => this.enrichWithContext(e, context));
        let catResults: CategorizationResult[] = [];
        try { if (enriched.length > 0) catResults = await this.categorize(enriched); } catch (e) { logger.error('[Pipeline] Batch categorize failed:', errorDiagnostic(e)); }
        const catMap = new Map(catResults.map(r => [r.emailId, r]));

        for (const email of chunk) {
          const latest = await this.deps.getEmail(email.id);
          const catResult = catMap.get(email.id) || null;
          const ownSpam = !!catResult && this.savedSpamVerdicts.has(catResult);
          const existing = await this.existingClassificationResult(latest ?? email, ownSpam);
          if (existing) { results.push(existing); continue; }
          const prediction = this.predictFromCategories(email, catResult);
          const execution = await this.executeOrPropose(email, prediction);
          if (execution.spam) { results.push(execution.spam); continue; }
          results.push({
            emailId: email.id,
            categories: catResult?.categories || [],
            isSpam: catResult?.isSpam || false, spamByFilter: catResult?.spamByFilter,
            categorizationConfidence: catResult?.confidence || 0,
            reasoning: catResult?.reasoning || '',
            predictedAction: prediction?.action || null,
            actionConfidence: prediction?.confidence || 0,
            executed: execution.executed,
            proposed: execution.proposed,
            decisionId: execution.decisionId,
          });
        }
      } finally {
        for (const e of chunk) this.processingSet.delete(e.id);
      }
      if (i + this.config.batchSize < emails.length) {
        await new Promise(r => setTimeout(r, this.config.interBatchDelayMs));
      }
    }
    return results;
  }

  // ========== Enrich ==========

  private async existingClassificationResult(email: EmailRecord, ownSpam = false): Promise<PipelineResult | null> {
    const spam = await this.spamProtectedResult(email, ownSpam);
    if (spam) return spam;
    const existing = existingCategoryClassification(email);
    const pending = automaticCategorizationDeferred(email);
    if (!existing && !pending) return null;
    // A provider flag/category is not approval for a new autonomous action.
    // Independent contact enrichment/conversation processing remains unchanged.
    return {
      emailId: email.id, categories: existing?.categories ?? [], classificationSource: existing?.source,
      classificationPending: pending || undefined,
      isSpam: false, categorizationConfidence: 0, reasoning: '', predictedAction: null,
      actionConfidence: 0, executed: false, proposed: false,
    };
  }

  private async spamProtectedResult(email: EmailRecord, ownSpam = false): Promise<PipelineResult | null> {
    const [folder, folders] = await Promise.all([this.deps.getFolder?.(email.folderId), this.deps.getFolders?.()]);
    // Only this call's successfully saved model verdict may file its local Spam
    // tag. Provider memberships and explicit user Spam still win at every seam.
    const protectedEmail = ownSpam ? { ...email, tags: removeTag(email.tags ?? '||', 'spam') } : email;
    if (!isSpamProtectedEmail(protectedEmail, folder, folders)) return null;
    return {
      emailId: email.id, categories: ['spam'], isSpam: true,
      classificationSource: email.spamUserVerdict === 'spam' ? 'user' : 'provider',
      categorizationConfidence: 0, reasoning: '', predictedAction: null,
      actionConfidence: 0, executed: false, proposed: false,
    };
  }

  /**
   * Shared per-chunk enrichment inputs. The three batch deps are keyed/grouped
   * by sender address or thread id (and totalEmails is a global count), so
   * fetching them ONCE for the whole chunk and indexing by key yields exactly
   * the same per-email values as the old per-email single-element calls — but
   * with 3 storage calls per chunk instead of 3 per email.
   */
  private buildEnrichmentContext(emails: EmailRecord[]): EnrichmentContext {
    const fromAddrs = new Set<string>();
    const threadIds = new Set<string>();
    for (const email of emails) {
      fromAddrs.add((email.fromAddress || '').toLowerCase());
      if (email.threadId) threadIds.add(email.threadId);
    }
    const addrList = [...fromAddrs];
    return {
      senderContextMap: addrList.length > 0 ? this.deps.getSenderContextBatch(addrList) : {},
      threadDepthMap: threadIds.size > 0 ? this.deps.getThreadDepths([...threadIds]) : {},
      repetitionStats: addrList.length > 0
        ? this.deps.getSenderRepetitionStats(addrList)
        : { sameSubject: {}, totalEmails: 0 },
    };
  }

  /** Every address that is the user in the current email's account, own address first; empty when not known. */
  private ownAddresses(): string[] {
    const { userEmail, userAliases = [] } = this.deps;
    return userEmail ? [...new Set([userEmail, ...userAliases].map((address) => address.trim().toLowerCase()).filter(Boolean))] : [];
  }

  private enrichEmail(email: EmailRecord): EnrichedEmail {
    return this.enrichWithContext(email, this.buildEnrichmentContext([email]));
  }

  private enrichWithContext(email: EmailRecord, context: EnrichmentContext): EnrichedEmail {
    const fromAddr = (email.fromAddress || '').toLowerCase();
    const own = this.ownAddresses();
    const senderDomain = fromAddr.split('@')[1] || '';

    const { senderContextMap, threadDepthMap, repetitionStats } = context;
    const ctx = senderContextMap[fromAddr];
    const body = email.cleanBody || email.rawBody || '';

    const origin = atSameCompany(fromAddr, own[0])
      ? 'internal (same domain)' : `external (${senderDomain})`;
    // Whole addresses: substring matching made "joann@example.com" match user
    // "ann@example.com" and fed the LLM the wrong TO/CC role.
    const userInCc = !isAddressedTo(email.toAddress, own) && isAddressedTo(email.ccAddress, own);
    const subjectMap = repetitionStats.sameSubject[fromAddr];
    const sameSubjectCount = subjectMap ? (subjectMap[email.subject || ''] || 0) : 0;
    const senderReceived = ctx ? ctx.receivedCount : 0;
    const volumePercent = repetitionStats.totalEmails > 0 ? Math.round((senderReceived / repetitionStats.totalEmails) * 1000) / 10 : 0;

    // Parse the stored auth_status JSON (if present) — sent as a raw fact
    // in the prompt rather than rolled into a score.
    let authStatus: EnrichedEmail['authStatus'] | undefined;
    if (email.authStatus) {
      try {
        const parsed = typeof email.authStatus === 'string'
          ? JSON.parse(email.authStatus)
          : email.authStatus;
        if (parsed && typeof parsed === 'object') {
          authStatus = {
            spf: parsed.spf,
            dkim: parsed.dkim,
            dmarc: parsed.dmarc,
            overall: parsed.overall,
          };
        }
      } catch { /* malformed JSON — drop silently */ }
    }

    return {
      id: email.id,
      subject: email.subject || '',
      fromAddress: fromAddr,
      toAddress: email.toAddress || '',
      ccAddress: email.ccAddress || '',
      body: body.length > MAX_BODY_LENGTH ? body.substring(0, MAX_BODY_LENGTH) : body,
      date: email.date,
      isRead: (email.tags || '').includes('|read|'),
      origin,
      userInCc,
      sameSubjectCount,
      volumePercent,
      threadDepth: email.threadId ? (threadDepthMap[email.threadId] || 1) : 1,
      senderContext: ctx || undefined,
      contactType: this.deps.getContactType(fromAddr),
      importanceScore: email.importanceScore || this.deps.getImportanceScore(email.id),
      authStatus,
      // The filter's verdict and where the links really go — the evidence
      // the model was missing when it marked an authenticated phish important.
      security: buildSecurityContext(email),
      existingNotes: this.deps.getNotesForPrompt?.(fromAddr) || undefined,
    };
  }

  // ========== Categorize (LLM) ==========

  private async categorize(emails: EnrichedEmail[]): Promise<CategorizationResult[]> {
    const categoryDefs = this.deps.getEnabledCategoryDefinitions();
    if (categoryDefs.length === 0) return [];
    const slugs = categoryDefs.map(c => c.slug);
    const slugSet = new Set(slugs);

    const promptOverride = this.deps.getPromptTemplate?.('categorization_system') || undefined;
    const systemPrompt = buildCategorizationPrompt(categoryDefs, this.deps.userEmail, promptOverride, this.deps.userName);
    const userMessage = buildEmailText(emails, this.ownAddresses().join(' or '), slugs);
    const responseText = await this.deps.callAI(systemPrompt, userMessage);
    const results = validateCategorizationResponse(responseText, slugSet, categoryDefs);

    // Addressing gate: if the user is not in TO and not mentioned in body,
    // the email is not for them — strip needs_response and force
    // shouldAutoDraft=false. Keeps needs_response ↔ auto-draft in 1:1
    // correspondence and prevents the Needs Response chip from filling up
    // with team FYIs / loop-ins the user shouldn't reply to.
    if (this.deps.isUserAddressed && results.length > 0) {
      const enrichedById = new Map(emails.map(e => [e.id, e]));
      for (const r of results) {
        const enriched = enrichedById.get(r.emailId);
        if (!enriched) continue;
        if (!this.deps.isUserAddressed(enriched)) {
          if (r.categories.includes('needs_response')) {
            r.categories = r.categories.filter(c => c !== 'needs_response');
          }
          r.shouldAutoDraft = false;
          r.autoDraftReason = undefined;
        }
      }
    }

    // Automated-sender gate: bills, ticketing systems, bank alerts, and
    // marketing platforms cannot satisfy `needs_response` — they don't read
    // replies. The LLM frequently over-tags these because the body asks the
    // user to "confirm" or "respond", but a reply lands in /dev/null. Strip
    // needs_response and force shouldAutoDraft=false; preserve `important`
    // if the LLM set it (a billing reminder genuinely needs attention, just
    // not a reply). autoDraftReply asks the same helper, so the Needs Response
    // chip count and the drafts agree. Somebody the user writes to is a person.
    for (const r of results) {
      const enriched = emails.find((e) => e.id === r.emailId);
      if (!enriched) continue;
      const written = enriched.senderContext;
      const twoWay = !!written && (written.repliedCount > 0 || written.sentToCount > 0);
      if (!isAutomatedSender(enriched.fromAddress, twoWay)) continue;
      r.categories = r.categories.filter((c) => c !== 'needs_response');
      r.shouldAutoDraft = false;
      r.autoDraftReason = undefined;
    }

    // Security gate: the filter's verdict outranks the model. A message the
    // filter scored spam is spam; one it found suspicious on a deception —
    // a borrowed brand name, a lying link — keeps its descriptive categories
    // but never `important`, `needs_response` or `reminders`, and never a
    // draft. Last, so it sees what the other two gates left.
    applySecurityGate(results, emails);

    if (results.length > 0) {
      // Defense before the save seam, in addition to the storage transaction's
      // check: direct core consumers must respect updates received during AI.
      const stillEligible = [] as CategorizationResult[];
      const spamBlocked = new Set<string>();
      for (const result of results) {
        const latest = await this.deps.getEmail(result.emailId);
        const protectedResult = latest ? await this.existingClassificationResult(latest) : null;
        if (protectedResult?.isSpam) spamBlocked.add(result.emailId);
        if (!protectedResult) stillEligible.push(result);
      }
      const processedAt = Math.floor(Date.now() / 1000);
      if (stillEligible.length > 0) {
        const saved = this.deps.saveEmailCategoriesBatch(stillEligible.map(r => ({
          emailId: r.emailId,
          categories: r.categories.map(slug => ({ slug, confidence: r.confidence })),
          // The tag is the filter's word. The model's opinion is on the result and shown
          // as a hint; it used to hide Inbox mail as spam on this device only.
          isSpam: r.spamByFilter === true,
          reasoning: r.reasoning,
          processedAt,
          confidence: r.confidence,
        })));
        // Partial/failed writes cannot prove which Spam verdict was persisted.
        if (saved === stillEligible.length) {
          for (const result of stillEligible) if (result.spamByFilter) this.savedSpamVerdicts.add(result);
        }
      }

      // Save extracted contact notes
      if (this.deps.saveNotes) {
        const allNotes: Array<{ email: string; note: string; category: string; sourceEmailId?: string }> = [];
        for (const result of results) {
          if (spamBlocked.has(result.emailId)) continue;
          if (result.notes && result.notes.length > 0) {
            const enriched = emails.find(e => e.id === result.emailId);
            const senderEmail = enriched?.fromAddress || '';
            for (const n of result.notes) {
              allNotes.push({ email: senderEmail, note: n.note, category: n.category, sourceEmailId: result.emailId });
            }
          }
        }
        if (allNotes.length > 0) {
          const saved = this.deps.saveNotes(allNotes);
          if (saved > 0) logger.info(`[Pipeline] Saved ${saved} contact notes from ${results.length} emails`);
        }
      }
    }
    return results;
  }

  // ========== Predict from categories (no LLM — uses the AI's own decision) ==========

  private predictFromCategories(
    email: EmailRecord,
    catResult: CategorizationResult | null,
  ): { action: UserActionType; confidence: number; reasoning: string } | null {
    if (!catResult) return null;
    // An opinion, never an action: moving it to Spam is the user's decision.
    if (catResult.isSpam) return { action: 'spam', confidence: 0.9, reasoning: 'AI detected spam' };

    // Needs Response ⟺ Draft are COUPLED 1:1. The driver is the
    // `needs_response` category, NOT the separate `should_auto_draft`
    // flag — so every email that genuinely needs a reply also gets a
    // drafted one (and nothing else does). By this point the categorize()
    // addressing- and automated-sender gates have already stripped
    // needs_response from anything not addressed to the user or sent by a
    // no-reply system, so `needs_response` here means "the user owes a
    // reply." `should_auto_draft` is kept only as supplementary reasoning,
    // never as a gate (it used to silently suppress drafts for real
    // needs_response mail — the source of "0 drafts").
    const categories = new Set(catResult.categories);
    if (this.config.draftReplies && categories.has('needs_response')) {
      // One tiny deterministic safety net: NEVER auto-draft to a bounce /
      // mailer-daemon sender, regardless of what the model says. This is the
      // only guard that's not a judgement call; sending to these addresses
      // either fails or spams a shared inbox.
      const localPart = (email.fromAddress || '').toLowerCase().split('@')[0] || '';
      const HARD_NOREPLY = /^(mailer-daemon|postmaster|bounce|bounces)$/;
      if (HARD_NOREPLY.test(localPart)) return null;

      const confidence = typeof catResult.confidence === 'number' ? catResult.confidence : 0.8;
      return {
        action: 'reply',
        // As the model gave it: a floor here made "Suggestion confidence" do nothing below it.
        confidence: Math.max(0, Math.min(1, confidence)),
        reasoning: catResult.autoDraftReason || catResult.reasoning || 'AI: draft reply',
      };
    }

    // FALLBACK: learned per-category habits from past user actions.
    // Still useful for non-reply actions (auto-archive a newsletter the user
    // always archives).
    //
    // Confidence = rate directly (capped at 0.95 so we never claim 100%
    // certainty). Previously used rate * 0.9 with a cap of 0.85, which made
    // the effective floor for auto-action ~94% — almost impossible for any
    // real user's category to cross. Using rate directly means a 0.85
    // autoActThreshold fires at an 85% pattern, which is realistic.
    if (catResult.categories.length === 0) return null;
    const matters = catResult.categories.some((cat) => NEVER_BY_HABIT.has(cat));
    const learned = this.deps.getCategoryCorrelations(catResult.categories);
    const habits = catResult.categories.flatMap((cat) => (learned[cat] ?? []).map((habit) => ({ ...habit, cat })))
      .filter((habit) => habit.rate >= 0.5 && habit.samples >= MIN_LEARNED_EMAILS)
      .filter((habit) => isLearnableAction(habit.action) && !(matters && AUTOMATIC_ACTIONS.has(habit.action)));
    // What the user switched on comes first: mail always archived unopened is still
    // marked read for a user who allowed only that.
    const habit = habits.find((entry) => this.canAutoAct(entry.action as UserActionType)) ?? habits[0];
    if (!habit) return null;
    return {
      action: habit.action as UserActionType,
      confidence: Math.min(0.95, habit.rate),
      reasoning: `Learned: ${Math.round(habit.rate * 100)}% of "${habit.cat}" → ${habit.action}`,
    };
  }

  // ========== Execute/Propose ==========

  private async executeOrPropose(
    email: EmailRecord,
    prediction: { action: UserActionType; confidence: number; reasoning: string } | null,
  ): Promise<{ executed: boolean; proposed: boolean; decisionId?: string; predictedAction?: string; spam?: PipelineResult }> {
    if (!prediction || prediction.action === 'spam') return { executed: false, proposed: false };
    // Provider/local Spam can arrive after model output but before an action.
    const latest = await this.deps.getEmail(email.id);
    const spam = await this.spamProtectedResult(latest ?? email);
    if (spam) return { executed: false, proposed: false, spam };
    // 'enabled' only gates auto-execution, not proposals (suggestions are passive)
    if (!this.isSafeToAct(latest ?? email, prediction.action)) return { executed: false, proposed: false };

    const now = Math.floor(Date.now() / 1000);

    // Reply-style actions are NEVER auto-executed here. Drafting and the
    // optional SMTP auto-send (config.autoReply) happen service-side in
    // unified-pipeline-service.autoDraftReply, which needs a decision row
    // to attach the draft to — so replies always go down the proposal path
    // below, regardless of autoReply/confidence.
    const isReplyAction = prediction.action === 'reply' || prediction.action === 'reply_all';

    if (!isReplyAction && this.config.enabled && prediction.confidence >= this.config.autoActThreshold && this.canAutoAct(prediction.action)) {
      if (this.config.requireApprovalForNew && this.isNewSender(email)) return { executed: false, proposed: false };
      if (!this.checkRateLimit()) return { executed: false, proposed: false };
      const decisionId = `dec-${now}-${Math.random().toString(36).substr(2, 9)}`;
      try {
        // Nothing changed: nothing is counted, recorded or shown as done.
        if (!await this.deps.executeAction(email.id, prediction.action)) return { executed: false, proposed: false };
        this.autoActionsThisHour++;
        await this.deps.agentStorage.saveDecision({
          id: decisionId,
          emailId: email.id, threadId: email.threadId || null,
          senderAddress: email.fromAddress?.toLowerCase() || null,
          proposedAction: prediction.action, proposedValue: null,
          confidence: prediction.confidence, reasoning: `[AUTO] ${prediction.reasoning}`,
          status: 'auto', actualAction: prediction.action, userFeedback: null,
          proposedAt: now, resolvedAt: now, createdAt: now,
        });
        return { executed: true, proposed: false, decisionId, predictedAction: prediction.action };
      } catch { return { executed: false, proposed: false }; }
    }

    // Only create a decision row for reply-style actions — the draft follow-up
    // (autoDraftReply) looks it up by id to attach the generated draft body
    // (and, with autoReply on, to auto-send it). All other actions either
    // auto-execute above or are dropped here so we don't accumulate a
    // "pending approval" queue the user never resolves. Gated on
    // draftReplies: with drafting off there's nothing downstream to do with
    // a reply decision (the learned-correlation fallback can also predict
    // 'reply', so the gate in predictFromCategories alone isn't enough).
    if (isReplyAction && this.config.draftReplies && prediction.confidence >= this.config.suggestThreshold) {
      const decisionId = `dec-${now}-${Math.random().toString(36).substr(2, 9)}`;
      // Mirror the auto path's try/catch — an SQLite error here must not
      // abort the caller's whole batch.
      try {
        await this.deps.agentStorage.saveDecision({
          id: decisionId,
          emailId: email.id, threadId: email.threadId || null,
          senderAddress: email.fromAddress?.toLowerCase() || null,
          proposedAction: prediction.action, proposedValue: null,
          confidence: prediction.confidence, reasoning: prediction.reasoning,
          status: 'pending', actualAction: null, userFeedback: null,
          proposedAt: now, resolvedAt: null, createdAt: now,
        });
        return { executed: false, proposed: true, decisionId, predictedAction: prediction.action };
      } catch { return { executed: false, proposed: false }; }
    }

    return { executed: false, proposed: false };
  }

  private isSafeToAct(email: EmailRecord, action: UserActionType): boolean {
    const sender = email.fromAddress?.toLowerCase() || '';
    const domain = sender.split('@')[1] || '';
    const listed = (list: string[]) => list.some(s => s.trim() && (sender.includes(s.trim().toLowerCase()) || domain.includes(s.trim().toLowerCase())));
    if (['reply', 'reply_all'].includes(action)) return !listed(this.config.neverAutoReplyTo);
    // The list the user made to keep mail out of the agent's hands covers every change it may make.
    return !listed(this.config.neverAutoDeleteFrom);
  }

  /** No earlier mail from this sender here (requireApprovalForNew). Unknown counts as new. */
  private isNewSender(email: EmailRecord): boolean {
    const sender = email.fromAddress?.toLowerCase() || '';
    return !((this.deps.getSenderContextBatch([sender])[sender]?.receivedCount ?? 0) > 1);
  }

  /** Whether the user allowed this automatic action. Replies are drafted or sent by the service layer, never here. */
  private canAutoAct(action: UserActionType): boolean {
    if (action === 'archive') return this.config.autoTriage;
    if (action === 'read') return this.config.autoRead;
    return false;
  }

  private checkRateLimit(): boolean {
    const now = Math.floor(Date.now() / 1000);
    const hourStart = Math.floor(now / 3600) * 3600;
    if (hourStart !== this.lastHourReset) { this.lastHourReset = hourStart; this.autoActionsThisHour = 0; }
    return this.autoActionsThisHour < this.config.maxAutoActionsPerHour;
  }
}
