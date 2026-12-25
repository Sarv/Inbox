/**
 * Contact Enrichment Scheduler (main process)
 *
 * Owns the queue of contacts that need enrichment. Ticks periodically,
 * asks the storage layer for candidates, and hands the batch to the
 * renderer — which runs the LLM calls SERIALLY (one-by-one) per the
 * product requirement.
 *
 * Key design points:
 *   - Eligibility is data-driven: candidate rows have `enriched_through_email_at`
 *     older than the newest email from that sender. The 90-day cadence is
 *     checked against that watermark, NOT `Date.now()`.
 *   - Only one batch in flight at a time. We mark `batchInFlight = true`
 *     when we dispatch and flip it off when the renderer acks
 *     `report-batch-done`. A stale-lock timeout prevents a crashed
 *     renderer from starving the queue forever.
 *   - No daily cap — process every eligible contact. Pacing is done
 *     renderer-side (2s between LLM calls).
 */

import { accountLogLabel, errorDiagnostic, getEventBus, createLogger } from '@sarvinbox/core';

import { getMainWindow, getStorage, getAllAccountRuntimes } from '../shared';

import { mineContactPhones } from './contact-phone-mining';
import { notifyContactsUpdated } from './contacts-updated';

const logger = createLogger('contact-enrichment-scheduler');

const TICK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const INITIAL_DELAY_MS = 60_000;             // 1 minute after startup
const STALE_BATCH_TIMEOUT_MS = 60 * 60 * 1000; // 1 hour — if the renderer never acks, unblock
const BATCH_SIZE = 50;                       // contacts per batch dispatch
const MIN_AGE_DAYS = 90;                     // re-enrich cadence (days since last watermark)
// Debounce for the new-mail trigger: a burst of arriving mail collapses into a
// single tick ~1 min later, so a brand-new sender gets enriched within a minute
// instead of waiting up to 6h — without firing a tick per message.
const NEW_MAIL_DEBOUNCE_MS = 60_000;

// Round-robin cursor over connected accounts — one account is served per tick
// (the single-batch-in-flight model), so this spreads enrichment across every
// account without spiking the LLM for all of them at once.
const FOLLOWUP_DELAY_MS = 3000; // after a batch acks, quickly serve the next account with work

let tickInterval: NodeJS.Timeout | null = null;
let initialTimer: NodeJS.Timeout | null = null;
let newMailTimer: NodeJS.Timeout | null = null;
let followupTimer: NodeJS.Timeout | null = null;
let unsubscribeEvents: (() => void) | null = null;
let batchInFlight = false;
let batchStartedAt = 0;
let accountCursor = 0;
let rendererReady = false;
let rendererSession: string | undefined;
let rendererProviderRevision: string | undefined;
let batchSequence = 0;
let tickGeneration = 0;
let activeBatch: { batchId: string; accountId?: string; contactIds: string[] } | null = null;
/** What became of each contact in the running batch, for its one log line. */
let outcomes = new Map<string, number>();
/** Address of each contact in the running batch, lowercased, by contact id. */
let batchAddresses = new Map<string, string>();
const retryAfter = new Map<string, { until: number; reason?: string | null; address?: string }>();
const failures = new Map<string, { reason: string | null; count: number }>();
const RETRY_DELAY_MS = 15 * 60_000;
/**
 * Answers that stay the same until the contact writes again. The candidate query
 * can still call such a contact due (it counts mail whose body has not arrived),
 * so without a pause here the same contact was sent to the window every few
 * seconds, all day.
 */
const SETTLED_REASONS: ReadonlySet<string> = new Set(['unchanged_signature', 'no_signals', 'cadence_not_due', 'own_address', 'unverified_mail', 'kept_from_ai']);
const SETTLED_DELAY_MS = 6 * 60 * 60_000;
/** The rest of what the window answers with. Anything else is logged as "other". */
const KNOWN_REASONS: ReadonlySet<string> = new Set([
  ...SETTLED_REASONS, 'no_contact', 'no_provider', 'no_inbound_mail', 'mail_unavailable', 'llm_failed', 'automated_sender', 'awaiting_body', 'onboarding', 'ai_disabled',
]);
/** New mail whose body is still on its way, by email id: the sender's address. */
const newMailFrom = new Map<string, string>();
const MAX_NEW_MAIL = 500;

/** Forget the pause for whoever just wrote: their signature may have changed. */
function reviewSender(address: string | undefined): void {
  if (!address) return;
  for (const [key, retry] of retryAfter) {
    if (retry.address === address && SETTLED_REASONS.has(retry.reason ?? '')) retryAfter.delete(key);
  }
}

/** The renderer calls after installing its listener and whenever AI readiness changes. */
export function setEnrichmentRendererReady(ready: boolean, sessionId?: string, providerRevision?: string): void {
  if (sessionId && rendererSession !== sessionId) {
    releaseBatchLock();
    rendererSession = sessionId;
  }
  if (providerRevision && providerRevision !== rendererProviderRevision) {
    for (const [key, retry] of retryAfter) {
      if (retry.reason === 'llm_failed') { retryAfter.delete(key); failures.delete(key); }
    }
    rendererProviderRevision = providerRevision;
  }
  if (ready && !rendererReady) {
    for (const [key, retry] of retryAfter) {
      if (retry.reason === 'no_provider' || retry.reason === 'ai_disabled' || retry.reason === 'onboarding') retryAfter.delete(key);
    }
  }
  rendererReady = ready;
  if (!ready && !activeBatch) releaseBatchLock();
  if (ready) scheduleNewMailTick();
}

export function startContactEnrichmentScheduler(): void {
  if (tickInterval) return;
  logger.info('[EnrichmentScheduler] Starting (6h interval + on new mail)');

  // Tracked so stop() can cancel it — otherwise the first tick fires
  // after storage close on a fast quit.
  initialTimer = setTimeout(() => {
    initialTimer = null;
    runTick().catch((e) => logger.error('[EnrichmentScheduler] tick error:', errorDiagnostic(e)));
  }, INITIAL_DELAY_MS);

  tickInterval = setInterval(() => {
    runTick().catch((e) => logger.error('[EnrichmentScheduler] tick error:', errorDiagnostic(e)));
  }, TICK_INTERVAL_MS);

  // Enrich new senders shortly after their first mail arrives, instead of
  // waiting for the 6h tick. Debounced (one tick per burst); the eligibility
  // is still gated by the 90-day cadence + automated-sender skips + the
  // single-batch-in-flight lock, so this can't hammer the LLM.
  try {
    const eventBus = getEventBus();
    const offSynced = eventBus.on('email:synced' as any, (event: any) => {
      if (!event?.isNew) return;
      const sender = typeof event.email?.fromAddress === 'string' ? event.email.fromAddress.trim().toLowerCase() : '';
      if (sender) {
        reviewSender(sender);
        if (newMailFrom.size >= MAX_NEW_MAIL) newMailFrom.delete(newMailFrom.keys().next().value!);
        newMailFrom.set(event.email.id, sender);
      }
      scheduleNewMailTick();
    });
    // Also enrich the moment a body is FETCHED. Enrichment mines the signature,
    // which only exists once the body lands — and body-fetch is async AFTER
    // sync. Triggering on sync alone raced ahead of the body for a brand-new
    // contact (their first mail), found no signals, and bumped the watermark so
    // the contact was never enriched. body-ready fires when the signature is
    // actually present, so a new sender's card populates as soon as their first
    // mail is fetched. Debounced + cadence-gated, so it can't hammer the LLM.
    const offBodyReady = eventBus.on('email:body-ready' as any, (event: any) => {
      // New signatures can unblock header-only contacts immediately; provider
      // failures retain their cooldown so body bursts cannot buy repeated calls.
      for (const [key, retry] of retryAfter) {
        if (retry.reason === 'awaiting_body' || retry.reason === 'no_inbound_mail') { retryAfter.delete(key); failures.delete(key); }
      }
      // The new message can be read now, signature included.
      reviewSender(newMailFrom.get(event?.emailId));
      newMailFrom.delete(event?.emailId);
      scheduleNewMailTick();
    });
    unsubscribeEvents = () => {
      try { offSynced(); } catch { /* ignore */ }
      try { offBodyReady(); } catch { /* ignore */ }
    };
  } catch (err) {
    logger.warn('[EnrichmentScheduler] Could not subscribe to email events:', errorDiagnostic(err));
  }
}

/** Debounced tick request driven by incoming mail. */
function scheduleNewMailTick(): void {
  if (newMailTimer || batchInFlight) return;
  newMailTimer = setTimeout(() => {
    newMailTimer = null;
    runTick().catch((e) => logger.error('[EnrichmentScheduler] new-mail tick error:', errorDiagnostic(e)));
  }, NEW_MAIL_DEBOUNCE_MS);
}

export function stopContactEnrichmentScheduler(): void {
  rendererReady = false;
  rendererSession = undefined;
  releaseBatchLock();
  if (initialTimer) {
    clearTimeout(initialTimer);
    initialTimer = null;
  }
  if (newMailTimer) {
    clearTimeout(newMailTimer);
    newMailTimer = null;
  }
  if (followupTimer) {
    clearTimeout(followupTimer);
    followupTimer = null;
  }
  if (unsubscribeEvents) {
    try { unsubscribeEvents(); } catch { /* ignore */ }
    unsubscribeEvents = null;
  }
  newMailFrom.clear();
  if (tickInterval) {
    clearInterval(tickInterval);
    tickInterval = null;
    logger.info('[EnrichmentScheduler] Stopped');
  }
}

/**
 * One tick, now, for the scheduler's tests only: how many candidates it
 * queued (0 when a batch is already running). The app's entry points are the
 * timers and mail events above; the window's "enrich now" request
 * (`contact-enrichment:trigger-now`, then `triggerEnrichmentNow`) had no caller
 * and was removed in 1.5.4.
 */
export async function runEnrichmentTickForTest(): Promise<number> {
  return runTick(true);
}

/**
 * Renderer signals per-contact completion. We don't persist this; the
 * actual results went to the contact row via `contacts:applyEnrichment`.
 * It decides when the contact is looked at next, and is counted for the
 * batch's one log line.
 */
export function reportContactEnrichmentProgress(payload: {
  contactId: string;
  ok: boolean;
  reason?: string | null;
  batchId?: string;
}): void {
  if (payload.batchId && payload.batchId !== activeBatch?.batchId) return;
  if (!activeBatch?.contactIds.includes(payload.contactId)) return;
  const reason = payload.reason ?? null;
  const outcome = payload.ok ? 'updated' : reason && KNOWN_REASONS.has(reason) ? reason : 'other';
  outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);

  const key = `${activeBatch.accountId ?? ''}:${payload.contactId}`;
  if (payload.ok || reason === 'automated_sender') {
    failures.delete(key);
    return;
  }
  const address = batchAddresses.get(payload.contactId);
  if (reason && SETTLED_REASONS.has(reason)) {
    failures.delete(key);
    retryAfter.set(key, { until: Date.now() + SETTLED_DELAY_MS, reason, address });
    return;
  }
  // Temporary failures must not advance a durable source watermark, but must
  // leave room for other candidates rather than immediately buying a retry.
  // The same failure again waits longer each time.
  const previous = failures.get(key);
  const count = previous?.reason === reason ? previous.count + 1 : 1;
  failures.set(key, { reason, count });
  const delay = Math.min(24 * 60 * 60_000, RETRY_DELAY_MS * 4 ** Math.min(count - 1, 4));
  retryAfter.set(key, { until: Date.now() + delay, reason, address });
}

/**
 * Renderer signals that the batch is drained — unblock the scheduler
 * so the next tick can dispatch.
 */
export function reportBatchDone(payload?: { batchId?: string; continue?: boolean }): void {
  if (!batchInFlight) return;
  if (payload?.batchId && payload.batchId !== activeBatch?.batchId) return;
  logger.info(`[EnrichmentScheduler] batch of ${activeBatch?.contactIds.length ?? 0} done (acct=${accountLogLabel(activeBatch?.accountId, 'active')}): ${
    [...outcomes].map(([outcome, count]) => `${outcome} ${count}`).join(', ') || 'nothing reported'}`);
  if (activeBatch) void findNumbersOf(activeBatch.contactIds, activeBatch.accountId);
  releaseBatchLock();
  // Continue the rotation: serve the next account with pending work shortly.
  if (payload?.continue !== false && rendererReady) scheduleFollowupTick();
}

/**
 * The review of a signature leaves the phone numbers out: whose they are shows
 * only beside those of the contact's colleagues. So they are looked for once
 * the batch is done. Without them the page said "phone numbers are reviewed"
 * and only the Scan button found any.
 */
async function findNumbersOf(contactIds: readonly string[], accountId?: string): Promise<void> {
  try {
    const storage = accountId ? getAllAccountRuntimes().find(([id]) => id === accountId)?.[1].storage : getStorage();
    if (!storage) return; // the account was closed meanwhile; the next Scan or review finds them
    const contacts = (await Promise.all(contactIds.map((id) => storage.getContact(id)))).filter((contact) => contact !== null);
    if (contacts.length === 0) return;
    const { numbersAdded } = await mineContactPhones(storage, contacts);
    if (numbersAdded === 0) return;
    logger.info(`[EnrichmentScheduler] phone numbers found for ${numbersAdded} contacts`);
    notifyContactsUpdated();
  } catch (error) {
    logger.error('[EnrichmentScheduler] looking for phone numbers failed:', errorDiagnostic(error));
  }
}

/** Release the single-batch-in-flight lock. One place so every path resets both fields. */
function releaseBatchLock(): void {
  batchInFlight = false;
  batchStartedAt = 0;
  activeBatch = null;
  outcomes = new Map();
  batchAddresses = new Map();
  tickGeneration++;
}

async function runTick(manual = false): Promise<number> {
  if (!rendererReady) return 0;
  // Stale-lock guard: if the renderer died mid-batch we'd be stuck forever.
  if (batchInFlight && Date.now() - batchStartedAt > STALE_BATCH_TIMEOUT_MS) {
    logger.warn('[EnrichmentScheduler] stale batch lock cleared');
    releaseBatchLock();
  }
  if (batchInFlight) {
    if (manual) logger.info('[EnrichmentScheduler] tick skipped — batch in flight');
    return 0;
  }

  // Claim the lock synchronously BEFORE the first await. Otherwise two
  // overlapping ticks (a manual trigger racing the 6h interval) could both
  // pass the check above and both dispatch the same batch, double-enriching
  // every contact. Every early-return/error path below MUST release it; only
  // a successful dispatch keeps it held until the renderer acks (or the
  // stale-lock timeout fires).
  batchInFlight = true;
  batchStartedAt = Date.now();
  const generation = ++tickGeneration;

  const mainWindow = getMainWindow();
  if (!mainWindow) {
    releaseBatchLock();
    return 0;
  }

  // Every connected account (round-robin). Fall back to the active account for
  // the pre-multi-account default slot. Each account's candidates are read from
  // its OWN storage and the batch is tagged with its accountId so the renderer
  // reads/writes that account, not the active one.
  const runtimes = getAllAccountRuntimes();
  const accounts: Array<{ id: string | null; storage: any }> =
    runtimes.length > 0
      ? runtimes.map(([id, rt]) => ({ id, storage: rt.storage }))
      : [{ id: null, storage: getStorage() }];

  // Starting at the rotating cursor, dispatch the FIRST account that has
  // candidates; advance the cursor past it so the next tick serves the next
  // account. One account per tick keeps the single-batch-in-flight invariant.
  for (let i = 0; i < accounts.length; i++) {
    if (generation !== tickGeneration) return 0;
    const idx = (accountCursor + i) % accounts.length;
    const { id, storage } = accounts[idx];
    if (!storage) continue;
    let candidates: Array<{ id: string; email?: string }>;
    try {
      const prefix = `${id ?? ''}:`;
      const excludeContactIds: string[] = [];
      for (const [key, retry] of retryAfter) {
        if (retry.until <= Date.now()) retryAfter.delete(key);
        else if (key.startsWith(prefix)) excludeContactIds.push(key.slice(prefix.length));
      }
      candidates = await (storage as any).getContactEnrichmentCandidates({
        minAgeDays: MIN_AGE_DAYS,
        limit: BATCH_SIZE,
        ...(excludeContactIds.length ? { excludeContactIds } : {}),
      });
    } catch (e) {
      logger.error(`[EnrichmentScheduler] list candidates failed (acct=${accountLogLabel(id, 'active')}):`, errorDiagnostic(e));
      continue;
    }
    if (generation !== tickGeneration) return 0;
    if (candidates.length === 0) continue;
    // stop()/readiness may have changed while the candidate read awaited.
    if (generation !== tickGeneration || !rendererReady || !batchInFlight) return 0;
    // Fresh work must not inherit a long provider-retry wake. Its ack starts
    // the normal short drain, which re-arms the cooldown once the queue empties.
    if (followupTimer) { clearTimeout(followupTimer); followupTimer = null; }

    accountCursor = (idx + 1) % accounts.length;
    // Lock already held from the claim above; refresh the start time so the
    // stale-lock timeout measures from the actual dispatch, not the claim.
    batchStartedAt = Date.now();
    logger.debug(`[EnrichmentScheduler] dispatching batch of ${candidates.length} contacts (acct=${accountLogLabel(id, 'active')})`);
    activeBatch = {
      batchId: `${Date.now()}-${++batchSequence}`,
      contactIds: candidates.map((c) => c.id),
      accountId: id ?? undefined,
    };
    batchAddresses = new Map(candidates.map((c) => [c.id, (c.email ?? '').toLowerCase()]));
    try {
      mainWindow.webContents.send('contact-enrichment:run-batch', activeBatch);
    } catch (error) {
      releaseBatchLock();
      logger.error('[EnrichmentScheduler] dispatch failed:', errorDiagnostic(error));
      return 0;
    }
    return candidates.length;
  }

  // No account had eligible contacts — release and stop the rotation (a later
  // interval / new-mail tick restarts it).
  if (generation !== tickGeneration) return 0;
  if (manual) logger.info('[EnrichmentScheduler] no eligible contacts on any account');
  releaseBatchLock();
  if (retryAfter.size && rendererReady) {
    const nextRetry = Math.min(...[...retryAfter.values()].map(retry => retry.until));
    scheduleFollowupTick(Math.max(FOLLOWUP_DELAY_MS, nextRetry - Date.now()));
  }
  return 0;
}

/**
 * After a batch acks, quickly serve the NEXT account that has work so a 10-
 * account rotation drains in minutes, not 10 x 6h. Self-limiting: a follow-up
 * tick that finds no candidates idles until new mail or the earliest temporary
 * failure cooldown. Tracked so stop() can cancel it.
 */
function scheduleFollowupTick(delay = FOLLOWUP_DELAY_MS): void {
  if (followupTimer) return;
  followupTimer = setTimeout(() => {
    followupTimer = null;
    runTick().catch((e) => logger.error('[EnrichmentScheduler] follow-up tick error:', errorDiagnostic(e)));
  }, delay);
  followupTimer.unref?.();
}
