/**
 * AI Categorization Service — Main Process
 *
 * Handles queue-based bulk processing and stream-based realtime processing
 * of email categorization via AI providers (Gemini / OpenAI-compatible).
 *
 * Runs entirely in the Electron main process for reliability.
 */

import { categoryLogLabel, parseLLMJsonArray, valueShapeForLog, cleanEmailHtmlForLLM, errorDiagnostic, failureCause, isConnectionError, isUpstreamError, describeNetworkError, classifyAIError, createLogger, applySecurityGate, buildSecurityContext, formatSecurityLines, buildCategorizationPrompt, buildAIAuthHeaders, buildAIChatRequestOptions, effectiveAIBaseUrl, aiApiKeyHeaders, existingCategoryClassification, automaticCategorizationDeferred, isSpamProtectedEmail, formatSenderBehaviorFacts, SENDER_BEHAVIOR_UNAVAILABLE } from '@sarvinbox/core';
import type { EmailRecord , AIErrorInfo, EmailSecurityContext, SenderSignals } from '@sarvinbox/core';

import { getMainWindow, requireStorage } from '../shared';

import { ensureBundledAgentPrompts } from './agent-prompt-defaults';
import { filterAiVerdict } from './filter-ai-skip';
import { chromiumFetch } from './net-fetch';
import { readCategorizationSenderHistory } from './sender-history-context';
const logger = createLogger('ai-categorization-service');

// ========== Helpers ==========

/**
 * Bound a message before it goes to the log. A failed LLM call can carry a
 * multi-KB body (e.g. a proxy's full 502 HTML page); collapse whitespace and
 * cap the length so the log stays readable and one error can't flood it.
 */
function truncateForLog(msg: string, max = 300): string {
  const oneLine = msg.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}… (truncated)` : oneLine;
}

// ========== Types ==========

export interface AIProviderConfig {
  type: 'openai' | 'gemini' | 'sarv' | 'custom';
  apiKey: string;
  model: string;
  baseUrl?: string;
  /** Optional OAuth fields. When the renderer marks a provider with
   * ``authMethod: 'oauth'`` and supplies ``oauthProvider`` + ``oauthEmail``,
   * the IPC handler wraps the config with a ``resolveBearer`` closure that
   * fetches a fresh access token before each LLM request. Not serializable
   * over IPC — attached in main after the config arrives. */
  authMethod?: 'apiKey' | 'oauth';
  oauthProvider?: 'sarv';
  oauthEmail?: string;
  /** `forceRefresh` bypasses the proactive-expiry cache to recover from a 401. */
  resolveBearer?: (forceRefresh?: boolean) => Promise<string>;
}

export interface AIProcessingProgress {
  current: number;
  total: number;
  startTime: number;
  mode: 'bulk' | 'realtime';
  categorized: Record<string, number>;
  recentActivity: Array<{
    emailId: string;
    subject: string;
    fromAddress: string;
    categories: string[];
    confidence: number;
    timestamp: number;
  }>;
  failed: number;
  retried: number;
  lastError: string | null;
  currentBatch: number;
  batchSize: number;
  queueSize: number;
}

interface CategorizationStartOptions {
  emailIds?: string[];
  systemPrompt?: string;
  userEmail?: string;
  maxEmails?: number;
  skipRead?: boolean;
}
interface CategorizationRun {
  storage: ReturnType<typeof requireStorage>;
  config: AIProviderConfig;
  controller: AbortController;
  userEmail: string;
  maxEmails: number;
  skipRead: boolean;
}

interface EmailForCategorization {
  id: string;
  subject: string;
  fromAddress: string;
  toAddress: string;
  ccAddress?: string;
  body: string;
  date: number;
  isRead: boolean;
  senderContext?: SenderSignals;
  origin?: string; // 'internal (same domain)' or 'external (domain.com)'
  userInCc?: boolean; // true if user is in CC, not TO
  sameSubjectCount?: number; // emails from this sender with identical subject
  threadDepth?: number;      // total messages in this email's thread
  /** The filter's verdict and where the links go — see core's buildSecurityContext. */
  security?: EmailSecurityContext;
}

interface CategorizationResult {
  emailId: string;
  categories: string[];   // slugs like ['important', 'needs_response']
  isSpam: boolean;
  confidence: number;
  reasoning: string;
}

interface LoadedCategoryDef {
  slug: string;
  name: string;
  prompt: string;
}

// ========== Constants ==========

// One email per LLM request. Bulk batching (10 then 5 emails per
// request) was producing 70% deferral rates because the model burned
// its token budget on `reasoning` fields and truncated mid-array.
// Single-email requests are immune to that — each response is a tiny
// JSON object that always fits.
//
// To preserve throughput we still pull emails in chunks of CONCURRENCY
// from the eligible list, but each chunk fires CONCURRENCY parallel
// single-email LLM calls (`Promise.allSettled`) instead of one big
// batched request. Net effect: more requests, smaller responses, zero
// truncation, comparable wall time on a multi-stream provider.
const BATCH_SIZE = 1;
const CONCURRENCY = 5;
const MAX_BODY_LENGTH = 1000;

/**
 * The body the categorizer's prompt sees for one email: the raw body cleaned
 * for the LLM (CSS, inline images, MSO/Outlook chrome and every attribute but
 * `<a href>` stripped; text and basic structure kept), or `cleanBody` when
 * there is no raw body.
 *
 * The same for a threaded email as for a single one. There used to be a
 * first branch that read the chat view's conversation cache for a threaded
 * email ("only what THIS sender wrote"); it looked for a cached shape no
 * writer ever stored, so it always came back empty and every email already
 * took the raw-body path below. It was removed with the cache (AI-view
 * redesign) — the categorizer's effective input did not change.
 */
export function categorizationBodyOf(email: Pick<EmailRecord, 'rawBody' | 'cleanBody'>): string {
  if (email.rawBody) return cleanEmailHtmlForLLM(email.rawBody, { maxLength: MAX_BODY_LENGTH });
  return email.cleanBody || '';
}
const INTER_BATCH_DELAY_MS = 1500;
const MAX_API_RETRIES = 3;
const CIRCUIT_BREAKER_THRESHOLD = 3;
const MAX_RECENT_ACTIVITY = 20;
// Auto-process backoff: after this many consecutive fully-failed runs
// (every LLM call failed — e.g. expired API key), autoTick backs off
// exponentially instead of re-spamming ~15 doomed requests every 30s.
const AUTO_FAIL_STREAK_THRESHOLD = 3;
const AUTO_BACKOFF_BASE_MS = 2 * 60_000;
const AUTO_BACKOFF_MAX_MS = 30 * 60_000;
// Auto-restart after a bulk run is cut short by a TRANSIENT failure (network /
// gateway / rate limit). Terminal failures (bad key, no credits) never restart —
// they raise the Fix banner instead. Exponential backoff so a lingering outage
// doesn't hammer the provider; caps out but keeps retrying so processing resumes
// on its own once the provider recovers.
const BULK_RESTART_BASE_MS = 15_000;
const BULK_RESTART_MAX_MS = 5 * 60_000;

// The complete classification guidance is shared with the background pipeline
// in core, so manual processing follows the same purpose and reply rules.

// ========== Service Class ==========

export class AICategorizationService {
  private running = false;
  private currentRun: CategorizationRun | null = null;
  private abortController: AbortController | null = null;
  private config: AIProviderConfig | null = null;
  private progress: AIProcessingProgress | null = null;
  private userEmail: string = '';
  private maxEmails: number = 100;
  private skipRead: boolean = true;
  private categoryDefs: LoadedCategoryDef[] = [];
  private categorySlugs: Set<string> = new Set();
  /** The built-in categories' slugs: logged as written; the user's own are logged as labels. */
  private systemCategorySlugs: Set<string> = new Set(['spam']);
  private autoTimer: ReturnType<typeof setInterval> | null = null;
  private autoConfig: AIProviderConfig | null = null;
  private autoOptions: { userEmail?: string; maxEmails?: number; skipRead?: boolean } = {};
  // Cross-run failure tracking for autoTick backoff (see autoTick)
  private lastRunAllFailed = false;
  private autoFailStreak = 0;
  private autoBackoffUntil = 0;
  // Auto-restart of a bulk run cut short by a transient failure (see
  // scheduleBulkRestart). `lastChunkError` holds a representative rejection so
  // the circuit breaker can classify why the run stopped; `lastRunTerminal`
  // guards the completion event from clearing a Fix banner we just raised.
  private lastChunkError: unknown = null;
  private lastRunTerminal = false;
  private bulkRestartTimer: ReturnType<typeof setTimeout> | null = null;
  private bulkRestartAttempts = 0;

  /**
   * Build the categorization prompt dynamically from category definitions
   */
  private buildPrompt(categories: LoadedCategoryDef[], userEmail: string, run: CategorizationRun): string {
    this.assertRun(run);
    // Read the same account's editable template as the background pipeline.
    // An absent template uses the default; a failed read must stop the request
    // rather than silently disregard the user's customized instructions.
    const promptRepo = run.storage.getRepositories?.()?.prompts;
    ensureBundledAgentPrompts(promptRepo);
    const override = promptRepo?.getContent('categorization_system') || undefined;
    return buildCategorizationPrompt(categories, userEmail, override);
  }

  /**
   * Start AI categorization processing
   */
  async start(config: AIProviderConfig, mode: 'bulk' | 'realtime', options?: CategorizationStartOptions): Promise<void> {
    if (this.running) return;
    return this.startForStorage(requireStorage(), config, mode, options);
  }

  private assertRun(run: CategorizationRun): void {
    if (this.currentRun !== run || run.controller.signal.aborted) {
      const error = new Error('Categorization cancelled.'); error.name = 'AbortError'; throw error;
    }
  }

  private async startForStorage(
    storage: ReturnType<typeof requireStorage>, config: AIProviderConfig,
    mode: 'bulk' | 'realtime', options?: CategorizationStartOptions,
  ): Promise<void> {
    if (this.running) {
      logger.info('[AICategorizationService] Already running, ignoring start');
      return;
    }

    // A fresh run supersedes any pending auto-restart from a prior interrupted
    // run (whether this start() is the restart firing, a manual re-run, or an
    // autoTick), so cancel the timer and reset the per-run terminal flag.
    this.cancelBulkRestart();
    this.lastRunTerminal = false;

    this.config = config;
    this.running = true;
    this.abortController = new AbortController();

    this.userEmail = options?.userEmail || ''; // Never carry another mailbox's identity into a fresh job.
    if (options?.maxEmails) {
      this.maxEmails = options.maxEmails;
    }
    this.skipRead = options?.skipRead !== false;

    const run: CategorizationRun = { storage, config, controller: this.abortController!, userEmail: this.userEmail,
      maxEmails: this.maxEmails, skipRead: this.skipRead };
    this.currentRun = run;

    try {
      // Definitions, bodies, sender history and writes belong to this captured
      // mailbox even if another account becomes active while an await is pending.
      const defs = storage.getEnabledCategoryDefinitions();
      this.categoryDefs = defs.map(d => ({ slug: d.slug, name: d.name, prompt: d.prompt }));
      this.categorySlugs = new Set(defs.map(d => d.slug));
      this.systemCategorySlugs = new Set(['spam', ...defs.filter(d => d.isSystem).map(d => d.slug)]);
      logger.info(`[AICategorizationService] Starting in ${mode} mode (skipRead=${this.skipRead}, maxEmails=${this.maxEmails}, categories=${this.categoryDefs.length})`);
      if (mode === 'bulk') {
        await this.processBulk(run);
      } else {
        await this.processImmediate(options?.emailIds || [], run);
      }
    } catch (error) {
      if (this.currentRun === run && !run.controller.signal.aborted) {
        // Class, code and status only: a provider's error carries its response body.
        logger.error('[AICategorizationService] Processing error:', errorDiagnostic(error));
        // The renderer logs this message (console.error, forwarded to app.log),
        // so it names the failure by one token, never by the error's text.
        this.emitError(`AI categorization failed (${failureCause(error)})`);
      }
    } finally {
      if (this.currentRun === run) {
        this.running = false;
        this.abortController = null;
        this.currentRun = null;
        this.emitComplete();
      }
    }
  }

  /**
   * Stop processing
   */
  stop(): void {
    logger.info('[AICategorizationService] Stopping');
    this.running = false;
    // A user-initiated stop also cancels any queued transient auto-restart —
    // "stop" must mean stop, not "pause until the backoff timer fires".
    this.cancelBulkRestart();
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
  }

  /**
   * Get current status
   */
  getStatus(): { running: boolean; progress: AIProcessingProgress | null } {
    return { running: this.running, progress: this.progress };
  }

  // ========== Auto-Processing Timer ==========

  /**
   * Start the 30-second auto-processing timer.
   * Each tick checks for eligible emails and runs processBulk if any found.
   */
  startAutoProcess(
    config: AIProviderConfig,
    options?: { userEmail?: string; maxEmails?: number; skipRead?: boolean }
  ): void {
    if (this.autoTimer) {
      // Already running — adopt the new config/options in place so e.g. a
      // fixed API key from Settings takes effect on the next tick (the
      // renderer never calls stopAutoProcess; dropping the new config here
      // kept a dead key until restart).
      this.autoConfig = config;
      this.autoOptions = options || {};
      this.autoFailStreak = 0;
      this.autoBackoffUntil = 0;
      logger.info('[AICategorizationService] Auto-process already running — config updated in place');
      return;
    }

    this.autoConfig = config;
    this.autoOptions = options || {};
    this.autoFailStreak = 0;
    this.autoBackoffUntil = 0;
    logger.info('[AICategorizationService] Starting auto-process timer (30s interval)');

    // Run first tick immediately
    this.autoTick();

    this.autoTimer = setInterval(() => this.autoTick(), 30000);
  }

  /**
   * Stop the auto-processing timer
   */
  stopAutoProcess(): void {
    if (this.autoTimer) {
      clearInterval(this.autoTimer);
      this.autoTimer = null;
      this.autoConfig = null;
      logger.info('[AICategorizationService] Auto-process timer stopped');
    }
  }

  /**
   * Whether the auto-process timer is active
   */
  isAutoProcessing(): boolean {
    return this.autoTimer !== null;
  }

  private async autoTick(): Promise<void> {
    if (this.running || !this.autoConfig) return;
    // Backing off after repeated fully-failed runs (bad key, dead endpoint)
    if (Date.now() < this.autoBackoffUntil) return;

    try {
      const storage = requireStorage();
      const config = this.autoConfig;
      const options = { ...this.autoOptions };
      const skipRead = options.skipRead !== false;
      const eligible = storage.getEligibleEmailsForAI(1, skipRead);

      if (eligible.length === 0) return;

      // There are eligible emails — run a full bulk process
      const count = await storage.getUnprocessedEmailCount(10000, skipRead);
      logger.info(`[AICategorizationService] Auto-tick: ${count} eligible emails`);

      await this.startForStorage(storage, config, 'bulk', {
        userEmail: options.userEmail,
        maxEmails: options.maxEmails,
        skipRead,
      });

      // Track consecutive fully-failed runs; back off exponentially so a
      // persistently-failing provider isn't hit with a fresh volley of
      // requests every 30 seconds. Any successful email resets the streak.
      if (this.lastRunAllFailed) {
        this.autoFailStreak++;
        if (this.autoFailStreak >= AUTO_FAIL_STREAK_THRESHOLD) {
          const backoffMs = Math.min(
            AUTO_BACKOFF_MAX_MS,
            AUTO_BACKOFF_BASE_MS * Math.pow(2, this.autoFailStreak - AUTO_FAIL_STREAK_THRESHOLD),
          );
          this.autoBackoffUntil = Date.now() + backoffMs;
          this.emitError(
            `AI categorization failed ${this.autoFailStreak} runs in a row — pausing auto-processing for ${Math.round(backoffMs / 60000)} min. Check your AI provider settings.`,
          );
        }
      } else {
        this.autoFailStreak = 0;
      }
    } catch (error) {
      // Class and code only: the read of the backlog can fail with a message
      // that quotes the query (and with it mail text), as 'Processing error' can.
      logger.error('[AICategorizationService] Auto-tick error:', errorDiagnostic(error));
    }
  }

  /**
   * Queue an automatic restart of a bulk run that a TRANSIENT failure cut short
   * (network / gateway / rate limit). Exponential backoff, no hard cap on
   * attempts: `getEligibleEmailsForAI` only returns still-unprocessed emails, so
   * a restart naturally resumes where the run left off, and once every eligible
   * email is processed the next run finds nothing and stops — the loop is
   * self-terminating. A terminal failure never reaches here (see the circuit
   * breaker), so this can't spin on a bad key.
   */
  private scheduleBulkRestart(run: CategorizationRun): void {
    if (this.bulkRestartTimer) return; // one pending restart at a time
    if (!this.config) return;

    this.bulkRestartAttempts++;
    const delay = Math.min(
      BULK_RESTART_MAX_MS,
      BULK_RESTART_BASE_MS * Math.pow(2, this.bulkRestartAttempts - 1),
    );
    this.emitLog(
      'warn',
      `AI categorization interrupted by a transient error — auto-retrying in ${Math.round(delay / 1000)}s (attempt ${this.bulkRestartAttempts})`,
    );

    this.bulkRestartTimer = setTimeout(() => {
      this.bulkRestartTimer = null;
      if (this.running) return;
      void this.startForStorage(run.storage, run.config, 'bulk', {
        userEmail: run.userEmail,
        maxEmails: run.maxEmails,
        skipRead: run.skipRead,
      });
    }, delay);
  }

  /** Cancel a queued transient auto-restart (on stop / new run). */
  private cancelBulkRestart(): void {
    if (this.bulkRestartTimer) {
      clearTimeout(this.bulkRestartTimer);
      this.bulkRestartTimer = null;
    }
  }

  // ========== Bulk Processing ==========

  private async processBulk(run: CategorizationRun): Promise<void> {
    this.assertRun(run);
    const storage = run.storage;
    this.lastRunAllFailed = false;
    this.lastChunkError = null;

    // Get eligible emails directly — no queue needed
    const eligible = storage.getEligibleEmailsForAI(run.maxEmails, run.skipRead);
    const totalEligible = eligible.length;

    this.emitLog('info', `Found ${totalEligible} eligible emails (skipRead=${run.skipRead})`);

    // Initialize categorized counts from loaded category defs
    const categorizedInit: Record<string, number> = { spam: 0 };
    for (const def of this.categoryDefs) {
      categorizedInit[def.slug] = 0;
    }

    this.progress = {
      current: 0,
      total: totalEligible,
      startTime: Date.now(),
      mode: 'bulk',
      categorized: categorizedInit,
      recentActivity: [],
      failed: 0,
      retried: 0,
      lastError: null,
      currentBatch: 0,
      batchSize: BATCH_SIZE,
      queueSize: totalEligible,
    };
    this.emitProgress();

    if (totalEligible === 0) {
      logger.info('[AICategorizationService] No emails to process');
      return;
    }

    let consecutiveFailures = 0;
    let processed = 0;

    // Process in chunks of CONCURRENCY emails. Each chunk fires
    // CONCURRENCY parallel single-email LLM calls — one email per
    // request, no batching. This eliminates the truncation problem
    // that plagued bulk batching (the model would emit valid JSON for
    // the first 2-3 emails then truncate the rest, causing 70% of
    // each batch to need retry).
    for (let offset = 0; offset < totalEligible && this.running; offset += CONCURRENCY) {
      this.assertRun(run);
      // Circuit breaker — the run has stalled (N chunks failed in a row).
      // WHY it stalled decides what happens next:
      //   • terminal (bad key / no credits / other 4xx) → surface a Fix banner
      //     so the user knows to act; do NOT auto-retry (it can't recover).
      //   • transient (network / gateway / rate limit) → auto-restart with
      //     backoff so processing resumes on its own once the provider is back.
      if (consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD) {
        const info = classifyAIError(this.lastChunkError);
        const msg = `AI categorization stopped: ${info.reason}`;
        logger.error(`[AICategorizationService] Circuit breaker after ${CIRCUIT_BREAKER_THRESHOLD} consecutive failures — ${info.kind} (${info.reason})`);
        this.progress.lastError = info.reason;
        this.emitError(msg, info);
        if (info.terminal) {
          this.lastRunTerminal = true;
        } else if (!this.autoTimer) {
          // Only self-restart a one-shot (manual) run. In auto mode the 30s
          // autoTick already re-drives processing (with its own fail-streak
          // backoff), so scheduling a second driver would double up.
          this.scheduleBulkRestart(run);
        }
        break;
      }

      const chunk = eligible.slice(offset, offset + CONCURRENCY);
      if (chunk.length === 0) break;

      this.progress.currentBatch++;
      const emailIds = chunk.map(e => e.id);

      // Fetch enriched email data (sender context, thread depth, etc.)
      // for the whole chunk in one DB pass — fetchEmails is already a
      // batch operation so this stays cheap even with N>1.
      const emails = await this.fetchEmails(emailIds, run);
      this.assertRun(run);
      if (emails.length === 0) {
        // All emails were filtered out at fetch time (e.g. became read
        // since the eligible query). Skip the chunk silently — they
        // never enter the LLM path so nothing to save or defer.
        continue;
      }

      // Fire N parallel single-email LLM calls. allSettled so one
      // failed call doesn't poison the rest of the chunk.
      const settled = await Promise.allSettled(
        emails.map(email => this.callAI([email], run)),
      );

      this.assertRun(run);
      const toSave: CategorizationResult[] = [];
      let transientFailuresThisChunk = 0;
      let networkFailuresThisChunk = 0;
      let lastNetworkErrMsg = '';

      for (let i = 0; i < emails.length; i++) {
        const email = emails[i];
        const settle = settled[i];

        if (settle.status === 'rejected') {
          // Transient failure (network / quota / abort). Don't save —
          // ai_processed_at stays NULL and the next sync picks it up.
          transientFailuresThisChunk++;
          // Remember a representative failure so the circuit breaker can
          // classify WHY the run stalled (terminal vs transient). Ignore user
          // aborts — those aren't provider failures.
          if ((settle.reason as Error)?.name !== 'AbortError') {
            this.lastChunkError = settle.reason;
          }
          // The LLM endpoint being unreachable — whether at the socket level
          // (DNS/refused/reset) or an HTTP upstream failure (502/503/504 from a
          // gateway/proxy) — fails every email in the chunk identically.
          // Collapse those into ONE concise log after the loop instead of N
          // stack-traced errors (a 502 otherwise dumps the full nginx HTML page
          // per email). Both are transient and retried next cycle. Genuine
          // per-email failures still log individually (by status and class).
          if (isConnectionError(settle.reason) || isUpstreamError(settle.reason)) {
            networkFailuresThisChunk++;
            const host = (settle.reason as any)?.endpoint;
            const status = (settle.reason as any)?.status;
            const hostSuffix = host ? ` [host: ${host}]` : '';
            // For an HTTP upstream failure, prefer a compact "HTTP 502" label
            // over the proxy's multi-KB HTML error page. Otherwise unwrap
            // undici's hidden cause (ENOTFOUND / ECONNREFUSED / cert…) and name
            // the host so the failure stays diagnosable, not opaque.
            lastNetworkErrMsg = status
              ? `HTTP ${status}${hostSuffix}`
              : `${truncateForLog(describeNetworkError(settle.reason))}${hostSuffix}`;
          } else {
            // What the failure was, never its message: a provider's error
            // (`API request failed: <status> - <body>`) carries the endpoint's
            // response body, which can quote the prompt (the mail). This line
            // is relayed to the renderer too.
            const status = (settle.reason as { status?: unknown })?.status;
            const httpStatus = typeof status === 'number' ? `HTTP ${status} ` : '';
            this.emitLog('error', `Email ${email.id} LLM call failed: ${httpStatus}${JSON.stringify(errorDiagnostic(settle.reason))}`);
          }
          continue;
        }

        const aiResults = settle.value;
        const found = aiResults.find(r => r.emailId === email.id);

        if (found) {
          toSave.push(found);
        } else {
          // LLM call succeeded but returned no usable result for this
          // email (empty array, wrong emailId, malformed past salvage).
          // Save with empty categories — the LLM had its chance and
          // didn't deliver. The email gets ai_processed_at set so we
          // don't loop on it forever; user can manually re-categorize
          // if needed.
          toSave.push({
            emailId: email.id,
            categories: [],
            isSpam: false,
            confidence: 0,
            reasoning: 'LLM returned no usable result',
          });
        }
      }

      if (networkFailuresThisChunk > 0) {
        this.emitLog(
          'warn',
          `${networkFailuresThisChunk} email(s) could not reach the AI endpoint (${lastNetworkErrMsg}) — will retry next cycle`,
        );
      }

      if (toSave.length > 0) {
        await this.saveBatch(toSave, emails, run);
        this.assertRun(run);
      }
      consecutiveFailures = transientFailuresThisChunk === emails.length ? consecutiveFailures + 1 : 0;

      this.progress.retried += transientFailuresThisChunk;
      this.progress.failed += transientFailuresThisChunk;

      processed += toSave.length;
      this.progress.current = processed;
      this.progress.queueSize = Math.max(0, totalEligible - processed);
      this.emitProgress();

      // Inter-chunk delay — small breather between concurrent
      // chunks so we don't hammer the provider. Each chunk already
      // does CONCURRENCY parallel calls, so we don't need a long pause.
      if (this.running && offset + CONCURRENCY < totalEligible) {
        await this.delay(INTER_BATCH_DELAY_MS, run.controller.signal);
      }
    }

    // Run-level outcome for autoTick's backoff: nothing saved AND at least
    // one LLM failure means every call in the run failed.
    this.lastRunAllFailed = processed === 0 && (this.progress?.failed || 0) > 0;

    // Any forward progress means the provider is reachable again — reset the
    // transient auto-restart backoff so a fresh outage starts from the short
    // delay rather than a stale long one.
    if (processed > 0) {
      this.bulkRestartAttempts = 0;
    }
  }

  // ========== Realtime Processing ==========

  private async processImmediate(emailIds: string[], run: CategorizationRun): Promise<void> {
    this.assertRun(run);
    if (emailIds.length === 0) return;

    const categorizedInit: Record<string, number> = { spam: 0 };
    for (const def of this.categoryDefs) {
      categorizedInit[def.slug] = 0;
    }

    this.progress = {
      current: 0,
      total: emailIds.length,
      startTime: Date.now(),
      mode: 'realtime',
      categorized: categorizedInit,
      recentActivity: [],
      failed: 0,
      retried: 0,
      lastError: null,
      currentBatch: 1,
      batchSize: emailIds.length,
      queueSize: 0,
    };
    this.emitProgress();

    try {
      const emails = await this.fetchEmails(emailIds, run);
      this.assertRun(run);
      if (emails.length === 0) return;

      const results = await this.callAI(emails, run);
      this.assertRun(run);
      if (results.length > 0) {
        await this.saveBatch(results, emails, run);
        this.assertRun(run);
      }

      this.progress.current = emailIds.length;
      this.emitProgress();
    } catch (error) {
      if (this.currentRun !== run || run.controller.signal.aborted) return;
      // Class, code and status only: a provider's error (`API request failed:
      // <status> - <body>`) carries its response body, which can quote the mail.
      logger.error('[AICategorizationService] Realtime processing failed:', errorDiagnostic(error));
      this.progress.failed += emailIds.length;
      this.progress.lastError = (error as Error).message;
      this.emitProgress();
    }
  }

  // ========== Fetch Emails ==========

  private async fetchEmails(emailIds: string[], run: CategorizationRun): Promise<EmailForCategorization[]> {
    this.assertRun(run);
    const storage = run.storage;
    const rawEmails: EmailRecord[] = [];

    for (const id of emailIds) {
      const email = await storage.getEmail(id) as EmailRecord | null;
      this.assertRun(run);
      if (email) rawEmails.push(email);
    }

    // Batch-fetch sender context for all from-addresses
    const senderEmails = rawEmails
      .map(e => e.fromAddress)
      .filter(Boolean) as string[];
    const senderContextMap = senderEmails.length > 0
      ? readCategorizationSenderHistory(senderEmails, {
        legacy: senders => storage.getSenderContextBatch(senders),
        // Keep this captured mailbox's durable human evidence with its bodies.
        // A missing older bridge becomes explicit unknown evidence in the helper.
        human: senders => storage.getRepositories().agent.getUnreadReviewSenderContextBatch(senders),
      })
      : {};

    // Batch-fetch account-local same-subject counts (not engagement rates).
    const repetitionStats = senderEmails.length > 0
      ? storage.getSenderRepetitionStats(senderEmails)
      : { sameSubject: {}, totalEmails: 0 };

    // Batch-fetch thread depths for conversation depth signal
    const threadIds = rawEmails.map(e => e.threadId).filter(Boolean) as string[];
    const threadDepthMap = threadIds.length > 0
      ? storage.getThreadDepths(threadIds)
      : {};

    const userDomain = run.userEmail ? run.userEmail.split('@')[1]?.toLowerCase() : '';

    const emails: EmailForCategorization[] = [];
    for (const email of rawEmails) {
      // Hard per-email gate: even if an upstream query somehow let a read
      // email through, we never categorize it here. This matches the policy
      // in getEligibleEmailsForAI (read emails have been user-triaged and
      // don't warrant AI tokens).
      if ((email.tags || '').includes('|read|')) {
        continue;
      }
      if (existingCategoryClassification(email) || automaticCategorizationDeferred(email) ||
          isSpamProtectedEmail(email, await storage.getFolder?.(email.folderId), await storage.getFolders?.())) continue;
      // A filter with "Skip AI checks": never sent, and marked handled so the
      // run does not pick it again. Unreadable rules: left pending, not sent.
      const filterVerdict = await filterAiVerdict(storage, email);
      if (filterVerdict === 'skip') storage.getRepositories?.()?.agent?.markAgentGaveUp?.(email.id, {});
      if (filterVerdict !== 'run') continue;
      // Body for the LLM prompt — see categorizationBodyOf.
      const body = categorizationBodyOf(email);
      const fromAddr = (email.fromAddress || '').toLowerCase();
      const senderDomain = fromAddr.split('@')[1] || '';

      // Determine origin
      let origin = `external (${senderDomain})`;
      if (userDomain && senderDomain === userDomain) {
        origin = 'internal (same domain)';
      }

      // Detect if user is in CC (not direct TO recipient)
      const toAddrs = (email.toAddress || '').toLowerCase();
      const ccAddrs = (email.ccAddress || '').toLowerCase();
      const userLower = run.userEmail?.toLowerCase() || '';
      const userInCc = userLower
        ? (!toAddrs.includes(userLower) && ccAddrs.includes(userLower))
        : false;

      // Read status from tags
      const isRead = (email.tags || '').includes('|read|');

      // Sender context
      const ctx = senderContextMap[fromAddr];

      // Same-subject count: how many emails from this sender have the exact same subject
      const subjectMap = repetitionStats.sameSubject[fromAddr];
      const sameSubjectCount = subjectMap ? (subjectMap[email.subject || ''] || 0) : 0;

      emails.push({
        id: email.id,
        subject: email.subject || '',
        fromAddress: email.fromAddress || '',
        toAddress: email.toAddress || '',
        ccAddress: email.ccAddress || '',
        body: body.length > MAX_BODY_LENGTH ? body.substring(0, MAX_BODY_LENGTH) : body,
        date: email.date,
        isRead,
        origin,
        userInCc,
        sameSubjectCount,
        threadDepth: email.threadId ? (threadDepthMap[email.threadId] || 1) : 1,
        security: buildSecurityContext(email),
        senderContext: ctx,
      });
    }

    return emails;
  }

  // ========== AI API Calls ==========

  private async callAI(emails: EmailForCategorization[], run: CategorizationRun): Promise<CategorizationResult[]> {
    this.assertRun(run);

    const prompt = this.buildPrompt(this.categoryDefs, run.userEmail || 'unknown', run);

    const categorySlugs = this.categoryDefs.map(c => `"${c.slug}"`).join(', ');

    const nowSec = Math.floor(Date.now() / 1000);

    const emailsText = emails.map((email, index) => {
      // Both categorization paths and unread review use the same validated,
      // account-local human facts. Never infer rates from legacy mixed counters.
      const ctx = email.senderContext;
      const facts = formatSenderBehaviorFacts(email.fromAddress, ctx?.humanBehavior, nowSec);
      const flags = [ctx?.isVip ? 'VIP' : '', ctx?.isFavorite ? 'Favorite' : '', ctx?.isBlocked ? 'BLOCKED' : ''].filter(Boolean);
      const senderLine = [facts ?? SENDER_BEHAVIOR_UNAVAILABLE,
        flags.length ? `Contact flags: ${flags.join(', ')}` : '',
        (email.sameSubjectCount ?? 0) > 5 ? `Same-Subject: ${email.sameSubjectCount} messages` : '',
      ].filter(Boolean).join('\n');

      const recipientRole = email.userInCc ? 'CC (not direct recipient)' : 'TO (direct recipient)';
      const threadDepthLine = email.threadDepth && email.threadDepth > 1
        ? `\nThread-Depth: ${email.threadDepth}`
        : '';

      return `--- Email ${index + 1} (ID: ${email.id}) ---
Subject: ${email.subject}
From: ${email.fromAddress}
To: ${email.toAddress}${email.ccAddress ? `\nCC: ${email.ccAddress}` : ''}
Date: ${new Date(email.date * 1000).toISOString()}
Origin: ${email.origin || 'unknown'}
${senderLine}
User-Role: ${recipientRole}
Read: ${email.isRead ? 'yes' : 'no'}${threadDepthLine}${formatSecurityLines(email.security)}
Body:
${email.body}`;
    }).join('\n\n');

    const userMessage = `Analyze these ${emails.length} emails FOR THE USER (${run.userEmail || 'unknown'}) and return a JSON array with classifications:

${emailsText}

Return format (categories is an array of matching slugs from: ${categorySlugs}):
[
  {
    "emailId": "email_id_here",
    "categories": ["important", "needs_response"],
    "is_spam": false,
    "confidence": 0.9,
    "reasoning": "Brief explanation from user's perspective"
  },
  ...
]`;

    const responseText = await this.callAPIWithRetry(prompt, userMessage, run);
    this.assertRun(run);
    // The filter's verdict outranks the model: spam stays spam, and a
    // deception never comes out important / needs_response / reminders.
    return applySecurityGate(this.validateResponse(responseText), emails);
  }

  private async callAPIWithRetry(systemPrompt: string, userMessage: string, run: CategorizationRun, retryCount = 0): Promise<string> {
    this.assertRun(run);
    try {
      return await this.callAPIOnce(systemPrompt, userMessage, run);
    } catch (error: any) {
      // User cancelled — never retry an aborted request.
      if (error?.name === 'AbortError') throw error;

      const status = error.status || error.statusCode;
      // Transient failures worth retrying: server-side 429/500, gateway/proxy
      // upstream errors (502/503/504), AND network-level errors (undici `fetch
      // failed`, ECONNREFUSED, DNS, etc.).
      // Previously a bare `fetch failed` had no `.status`, so it fell straight
      // through and every email in the chunk failed on a momentary blip; and
      // 502/504 were omitted here, so a gateway blip skipped the fast in-call
      // backoff and failed the whole chunk until the next 30s cycle.
      const isNetworkError = isConnectionError(error);
      const isUpstream = isUpstreamError(error);
      const isRetryable = status === 429 || status === 500 || isNetworkError || isUpstream;

      if (isRetryable && retryCount < MAX_API_RETRIES) {
        const waitTime = Math.min(2000 * Math.pow(2, retryCount), 30000);
        const reason = isNetworkError ? 'network' : `HTTP ${status}`;
        logger.info(`[AICategorizationService] Retryable error (${reason}), waiting ${waitTime}ms (retry ${retryCount + 1}/${MAX_API_RETRIES})`);
        await this.delay(waitTime, run.controller.signal);
        return this.callAPIWithRetry(systemPrompt, userMessage, run, retryCount + 1);
      }

      throw error;
    }
  }

  private async callAPIOnce(systemPrompt: string, userMessage: string, run: CategorizationRun): Promise<string> {
    this.assertRun(run);
    if (run.config.type === 'gemini') {
      return this.callGeminiAPI(systemPrompt, userMessage, run);
    } else {
      return this.callOpenAICompatibleAPI(systemPrompt, userMessage, run);
    }
  }

  private async callOpenAICompatibleAPI(systemPrompt: string, userMessage: string, run: CategorizationRun): Promise<string> {
    this.assertRun(run);
    const config = run.config;
    // The provider's own address, else its type's default — and nothing else:
    // a Custom provider with no address must fail here, never fall through to
    // OpenAI with the user's mail.
    const baseUrl = effectiveAIBaseUrl(config);
    if (!baseUrl) {
      // Status 400: terminal — retrying cannot supply an address.
      throw Object.assign(new Error(`No address is configured for the ${config.type} AI provider. Set one in Settings → AI.`), { status: 400 });
    }
    const endpoint = `${baseUrl}/chat/completions`;
    // One HTTP attempt with a resolved bearer. `forceRefresh` forces a fresh
    // OAuth token (used on the 401 retry below). Other providers use apiKey.
    const attempt = async (forceRefresh: boolean) => {
      const bearer = config.resolveBearer ? await config.resolveBearer(forceRefresh) : config.apiKey;
      this.assertRun(run);
      // Guard against an empty bearer — we'd otherwise ship
      // `Authorization: Bearer ` which the gateway logs as
      // "Illegal header value" and returns 502.
      const authHeaders = buildAIAuthHeaders(config, bearer);
      return this.doFetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify({
          model: config.model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userMessage },
          ],
          max_completion_tokens: 16000,
          // Keep background requests consistent with onboarding model tests.
          ...buildAIChatRequestOptions(config),
        }),
        // A redirect would carry the bearer and the mail to an unchecked address.
        redirect: 'error',
        signal: run.controller.signal,
      });
    };

    let response = await attempt(false);

    // OAuth token rejected: the LLM edge refused a token our local expiry
    // heuristic thought was still valid (skew, server-side revocation, or a
    // token that aged out while the app was idle). Force a fresh token once
    // and retry — this is what makes an expired access token self-heal instead
    // of killing the whole categorization run. If the REFRESH itself fails
    // (refresh token revoked/expired), surface a clear re-auth signal (401) so
    // the Fix banner points the user at re-authenticating the provider.
    if ((response.status === 401 || response.status === 403) && config.resolveBearer) {
      this.emitLog('warn', `AI endpoint returned ${response.status} — refreshing OAuth token and retrying once`);
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      try {
        response = await attempt(true);
      } catch (refreshErr) {
        const e = new Error(
          `AI OAuth token refresh failed — re-authenticate the provider in AI → Providers. ` +
          `(${(refreshErr as Error)?.message || refreshErr})`,
        );
        (e as any).status = 401;
        throw e;
      }
    }

    if (!response.ok) {
      const errorText = await response.text();
      const error = new Error(`API request failed: ${response.status} - ${errorText}`);
      (error as any).status = response.status;
      throw error;
    }

    const data = await response.json();
    return data.choices?.[0]?.message?.content?.trim() || '';
  }

  private async callGeminiAPI(systemPrompt: string, userMessage: string, run: CategorizationRun): Promise<string> {
    this.assertRun(run);
    const config = run.config;
    const baseUrl = effectiveAIBaseUrl(config);
    const endpoint = `${baseUrl}/models/${config.model}:generateContent`;

    const response = await this.doFetch(endpoint, {
      method: 'POST',
      // Key in the header, never the ?key= query string (logs, error text).
      headers: { 'Content-Type': 'application/json', ...aiApiKeyHeaders('gemini', config.apiKey) },
      body: JSON.stringify({
        contents: [
          { parts: [{ text: `${systemPrompt}\n\n${userMessage}` }] },
        ],
        generationConfig: {
          temperature: 0.3,
          maxOutputTokens: 16000,
          // Disable Gemini 2.5 Flash thinking — see ai-service.ts for
          // the rationale. Ignored by non-thinking Gemini variants.
          thinkingConfig: { thinkingBudget: 0 },
        },
      }),
      // Same as above: the key and the mail stay on this address.
      redirect: 'error',
      signal: run.controller.signal,
    });

    if (!response.ok) {
      const errorText = await response.text();
      const error = new Error(`API request failed: ${response.status} - ${errorText}`);
      (error as any).status = response.status;
      throw error;
    }

    const data = await response.json();
    return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
  }

  /**
   * fetch wrapper using Chromium's network stack (see chromiumFetch). On a
   * network-level failure it tags the error with the target host so logs
   * pinpoint WHICH endpoint was unreachable.
   */
  private async doFetch(endpoint: string, init: RequestInit): Promise<Response> {
    try {
      // Chromium's network stack — matches the renderer's TLS trust + proxy, so
      // internal gateways with incomplete cert chains resolve here too.
      return await chromiumFetch(endpoint, init);
    } catch (err) {
      if (err && typeof err === 'object' && !(err as any).endpoint) {
        try { (err as any).endpoint = new URL(endpoint).host; } catch { /* keep raw */ }
      }
      throw err;
    }
  }

  // ========== Validation ==========

  private validateResponse(raw: string): CategorizationResult[] {
    // The three-pass read shared with core's validateCategorizationResponse:
    // thinking tags (Gemma, DeepSeek R1) and fences stripped, then a whole
    // JSON.parse (retried with raw control characters escaped), per-object
    // salvage (survives truncation, one bad reasoning string, trailing prose),
    // and the first balanced [...] (an array buried in reasoning prose).
    const read = parseLLMJsonArray(raw);
    if (read.how === 'salvaged') {
      this.emitLog('warn', `Whole-array parse failed; salvaged ${read.value.length} object(s) [${read.summary}]`);
      if (read.diagnostics.truncatedMidObject) {
        this.emitLog('warn', `↳ response was TRUNCATED mid-object — model hit token limit. Consider smaller batch or higher max_tokens.`);
      }
    } else if (read.how === 'bracket') {
      this.emitLog('warn', `Recovered array via bracket-match after salvage failed [${read.summary}]`);
    } else if (read.how === 'none') {
      // Not a usable array/object → skip this batch (agent_status stays
      // pending, so it retries). The walk's counts say what shape broke; the
      // answer itself is the model's reading of the user's mail and stays out
      // of the log (and out of the renderer relay, which writes it again).
      this.emitLog('error', `No usable JSON in response [${read.summary}]`);
      return [];
    }
    const parsed = read.value;

    if (!Array.isArray(parsed)) {
      this.emitLog('error', `Response is not an array — got: ${typeof parsed}`);
      return [];
    }

    // Salvage valid items from partially malformed responses
    const results: CategorizationResult[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || !item.emailId) {
        // Its shape only: an item the model returned can carry its reasoning
        // about the email, and that is not log material.
        logger.warn(`[AICategorizationService] Skipping an invalid item: ${valueShapeForLog(item)}`);
        continue;
      }

      // Parse categories — either new format (array of slugs) or legacy boolean format
      let categories: string[];
      if (Array.isArray(item.categories)) {
        // New format: filter out unknown slugs
        categories = item.categories.filter((s: any) => typeof s === 'string' && this.categorySlugs.has(s));
      } else {
        // Legacy boolean format — convert to slug array
        categories = [];
        if (item.is_important === true) categories.push('important');
        if (item.is_reminder === true) categories.push('reminders');
        if (item.is_needs_response === true) categories.push('needs_response');
        if (item.is_meeting_related === true) categories.push('meeting');
        if (item.is_invoice_billing === true) categories.push('invoice');
        // Filter to only known slugs
        categories = categories.filter(s => this.categorySlugs.has(s));
      }

      const isSpam = item.is_spam === true;
      // If spam, clear categories
      if (isSpam) {
        categories = [];
      }

      results.push({
        emailId: String(item.emailId),
        categories,
        isSpam,
        confidence: typeof item.confidence === 'number' ? item.confidence : 0.5,
        reasoning: item.reasoning || '',
      });
    }

    if (results.length < parsed.length) {
      logger.warn(`[AICategorizationService] Salvaged ${results.length}/${parsed.length} valid items`);
    }

    return results;
  }

  // ========== Save ==========

  private async saveBatch(results: CategorizationResult[], originalEmails: EmailForCategorization[], run: CategorizationRun): Promise<void> {
    this.assertRun(run);
    const storage = run.storage;
    // A provider refresh/manual edit received mid-request must win at save time.
    const eligibleResults: CategorizationResult[] = [];
    for (const result of results) {
      const current = await storage.getEmail(result.emailId);
      if (current && !existingCategoryClassification(current) && !automaticCategorizationDeferred(current) &&
          !isSpamProtectedEmail(current, await storage.getFolder?.(current.folderId), await storage.getFolders?.())) eligibleResults.push(result);
    }
    this.assertRun(run);
    results = eligibleResults;
    if (results.length === 0) return;
    const processedAt = Math.floor(Date.now() / 1000);

    const batch = results.map(r => ({
      emailId: r.emailId,
      categories: r.categories.map(slug => ({ slug, confidence: r.confidence })),
      isSpam: r.isSpam,
      reasoning: r.reasoning || '',
      processedAt,
      confidence: r.confidence,
    }));

    const saved = storage.saveEmailCategoriesBatch(batch);
    const categoryCounts = results.reduce((acc, r) => {
      if (r.isSpam) acc['spam'] = (acc['spam'] || 0) + 1;
      for (const c of r.categories) acc[c] = (acc[c] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);
    // A category the user created is named after what they typed: its label, never its slug.
    const categorySummary = Object.entries(categoryCounts).map(([k, v]) => `${categoryLogLabel(k, this.systemCategorySlugs)}:${v}`).join(' ') || 'none';
    this.emitLog('info', `Saved ${saved} categorizations (${categorySummary})`);

    // Update progress with category breakdown and recent activity
    if (this.progress) {
      for (const r of results) {
        if (r.isSpam) {
          this.progress.categorized['spam'] = (this.progress.categorized['spam'] || 0) + 1;
        }
        for (const slug of r.categories) {
          this.progress.categorized[slug] = (this.progress.categorized[slug] || 0) + 1;
        }

        const cats: string[] = r.isSpam ? ['spam'] : [...r.categories];
        const original = originalEmails.find(e => e.id === r.emailId);

        this.progress.recentActivity.unshift({
          emailId: r.emailId,
          subject: original?.subject || 'Unknown',
          fromAddress: original?.fromAddress || 'Unknown',
          categories: cats,
          confidence: r.confidence,
          timestamp: Date.now(),
        });

        if (this.progress.recentActivity.length > MAX_RECENT_ACTIVITY) {
          this.progress.recentActivity.pop();
        }
      }
    }

    // Handle AI-detected spam — move to spam folder
    const spamResults = results.filter(r => r.isSpam);
    if (spamResults.length > 0) {
      logger.info(`[AICategorizationService] Moving ${spamResults.length} spam emails`);
      // We can't move emails here directly since moveToSpam requires IMAP.
      // The renderer will handle this after receiving the progress event.
    }
  }

  // ========== IPC Events ==========

  /**
   * Mirror a log line into the renderer console. The categorization
   * service runs in main, so its `console.log` calls don't surface in
   * the renderer devtools window (the user's main debugging surface).
   * Critical signals (batch saved, parse failures, retries) flow through
   * here so the user can SEE what's happening from devtools.
   *
   * Also emits to main's console for the case where the user IS
   * tailing the Electron stderr — so we don't lose logs to either side.
   */
  private emitLog(level: 'info' | 'warn' | 'error', message: string): void {
    const line = `[AICategorizationService] ${message}`;
    if (level === 'error') logger.error(line);
    else if (level === 'warn') logger.warn(line);
    else logger.info(line);
    try {
      const win = getMainWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send('ai-categorization:log', {
          level,
          message,
          ts: Date.now(),
        });
      }
    } catch {
      // Window may be closed
    }
  }

  private emitProgress(): void {
    try {
      const win = getMainWindow();
      if (win && !win.isDestroyed() && this.progress) {
        win.webContents.send('ai-categorization:progress', { ...this.progress });
      }
    } catch {
      // Window may be closed
    }
  }

  private emitComplete(): void {
    try {
      const win = getMainWindow();
      if (win && !win.isDestroyed()) {
        // `ok` = this run categorized at least one email and did NOT end on a
        // terminal error. The renderer uses it to clear a stale "AI inactive"
        // banner once processing is demonstrably working again.
        const ok = (this.progress?.current || 0) > 0 && !this.lastRunTerminal;
        win.webContents.send('ai-categorization:complete', {
          progress: this.progress ? { ...this.progress } : null,
          ok,
        });
      }
    } catch {
      // Window may be closed
    }
    this.progress = null;
  }

  private emitError(message: string, info?: AIErrorInfo): void {
    try {
      const win = getMainWindow();
      if (win && !win.isDestroyed()) {
        // `terminal`/`reason`/`status` let the renderer decide whether to raise
        // the Fix banner (terminal) or stay quiet while main auto-retries.
        win.webContents.send('ai-categorization:error', {
          message,
          terminal: info?.terminal ?? false,
          kind: info?.kind,
          status: info?.status,
          reason: info?.reason ?? message,
        });
      }
    } catch {
      // Window may be closed
    }
  }

  // ========== Utility ==========

  private delay(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { const error = new Error('Aborted'); error.name = 'AbortError'; reject(error); return; }
      const onAbort = () => {
        clearTimeout(timer);
        const error = new Error('Aborted'); error.name = 'AbortError'; reject(error);
      };
      const timer = setTimeout(() => {
        // Detach the abort listener on normal resolution — otherwise long
        // runs accumulate one orphaned listener per chunk on the signal.
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
