/**
 * Sync/IMAP IPC Handlers
 *
 * Handles IMAP connection, sync operations, and real-time updates.
 */

import type { IMAPConfig, SyncEngine, SyncEngineOptions } from '@sarvinbox/core';
import { errorDiagnostic, failureCause, FAILURE_CODES, folderLogLabel, accountLogLabel, hostForLog, withStallTimeout, withTimeout, isTimeoutError, limitTransport, ImapFlowClient, isQuotaError, isStartTlsUnavailableError, isCertificateUntrustedError, isTerminalOAuthError, createLogger, LogAggregator, planFolderDrift, applyFolderDrift, firstUidToAsk, isLabelTag, resolveConnectionSecurity, STARTTLS_UNAVAILABLE, CERTIFICATE_UNTRUSTED, isPlaintextNotAllowedError, PLAINTEXT_NOT_ALLOWED, isAuthError, isSecurityRefusalError, sameConnectionSettings, UserFacingError } from '@sarvinbox/core';
import { ipcMain } from 'electron';

import { isAccountInbox } from '../../src/config/account-inbox';
import { identifyClient } from '../sentry';
import { noteVerifiedAccount } from '../services/account-add-proof';
import { isRegisteredAccountId } from '../services/accounts-registry';
import { ensureAccountRuntime, accountInboxUnread, accountDbExists } from '../services/accounts-runtime';
// Static import (not require()): the bundled main.js has no on-disk services
// file, so a runtime require() throws "Cannot find module".
import { foldersKeptComplete, kickBackfillScheduler, wakeBackfillIfBehind } from '../services/backfill-scheduler';
import { kickBodyPrefetchScheduler } from '../services/body-prefetch-scheduler';
import { applyCertificatePin, requestingWindow, withCertificateApproval, type CertificateTrustRequest } from '../services/certificate-trust';
import { activeConnectOwnerId, connectOwner, isOwnMailbox, ownMailboxRefusal, resolveConnectOwner, typedPasswordRefusal, type ConnectOwner } from '../services/connect-owner';
import { markConnectionUnstable } from '../services/connection-health';
import { saveImapAccount, loadImapAccount, clearImapAccount, forgetImapAccountFor } from '../services/imap-account-store';
import { getAccessTokenForMailHost, attachImapBearer } from '../services/oauth-service';
import { notifyOutboxChanged, wakeOutboxOf } from '../services/outbox-service';
import { createQuotaBackoff } from '../services/quota-backoff';
import { createSignInHold, signInOf } from '../services/sign-in-hold';
import {
  getPipelineUserEmail,
  setPipelineUserProfile,
  provisionCategoryLabelsOnConnect,
  retryPipelineInitOnConnect,
} from '../services/unified-pipeline-service';
import { narrowSavedTransport, ownerVaultIds, resolveVaultPassword, vaultIdCandidates, vaultRefusalMessage, withSavedPassword, type VaultPasswordFound, type VaultPasswordResult } from '../services/vault-credentials';
import { getStorage, getSyncEngine, requireSyncEngine, sendToWindow, getCurrentAccountId, getStorageFor, getSyncEngineFor, getIsQuitting, getSystemSuspended, setCurrentAccount } from '../shared';
import { accountFormFailureAnswer, FAILURE_MESSAGES, ipcFailure, ipcFailureAnswer, publicErrorMessage, publicFailure } from '../utils/ipc-failure';
import { looksOffline } from '../utils/looks-offline';
const logger = createLogger('sync-handlers');

// What a failed connect, probe or sync tells the window (CASA 6.2.1): never
// the caught error's text (ImapFlow quotes the server's reply, a resolver the
// host), but a fixed sentence for what it WAS, with a stable code — the
// server refused the sign-in (AUTH_REFUSED), the network is down
// (NETWORK_UNREACHABLE), the certificate is not trusted, and so on
// (ipc-failure.ts) — or one of these when nothing recognised it.

/** What a failed connect of the account's incoming mail answers when nothing recognised the failure. */
export const IMAP_CONNECT_FAILED_MESSAGE = 'Could not connect to the incoming mail server.';

/** What a failed credential probe (adding or re-checking an account) answers when nothing recognised the failure. */
export const IMAP_PROBE_FAILED_MESSAGE = 'Could not sign in with these settings. Check the server, port and password, then try again.';

/** What a connect refused for a dead OAuth session answers when the sign-in classifier does not recognise it. */
export const IMAP_SIGN_IN_AGAIN_MESSAGE = 'Sign in to this account again to keep receiving its mail.';

/** What a background account's failed check answers when nothing recognised the failure. */
export const BACKGROUND_SYNC_FAILED_MESSAGE = 'Could not check this account for new mail.';

// Per-account connection back-off after a "too many simultaneous connections"
// quota error (or a connect timeout, usually the same saturated condition). ONE
// shared instance so EVERY connect path — the active `imap:connect`,
// `imap:resetAndReconnect`, and background sync — parks the same account for the
// same window; otherwise the active path kept re-hammering a cap the background
// path was already waiting out (the reconnect storm). See quota-backoff.ts.
const quotaBackoff = createQuotaBackoff();

// Automatic attempts with a sign-in the server already refused wait, longer each
// time, until the saved password (or browser sign-in) changes. Shared by every
// connect path like the back-off above. See sign-in-hold.ts.
const signInHold = createSignInHold();

// IDLE event logging is aggregated, never per-event. The server emits one
// event PER MESSAGE, so a flag reconcile produces hundreds of them in a burst;
// a console.log each meant hundreds of synchronous writes on the main thread
// (and hundreds of lines burying everything else). Count them instead and emit
// at most one summary line per second.
const IDLE_LOG_INTERVAL_MS = 1_000;
const idleEvents = new LogAggregator({
  windowMs: IDLE_LOG_INTERVAL_MS,
  emit: (summary) => logger.info('[IDLE] events:', summary),
});

const noteIdleEvent = (key: string): void => idleEvents.note(key);

// Engines whose connection events are already bridged to the window.
// imap:connect runs on startup AND on every reconnect (focus/online); each
// call used to stack another raw listener (onDisconnect is a plain
// EventEmitter.on, never removed), so one real disconnect fanned out K
// events → reconnect amplification. WeakSet keys on the engine instance.
const connectionBridged = new WeakSet<object>();

// What each engine last dialled with (and `signIn`, that sign-in as one value to
// compare). Its event bridges are set up once, before its first connect, so they
// read this rather than that first config.
const lastDial = new WeakMap<object, { config: IMAPConfig; signIn: string }>();

// What a connect that failed still has to do once its engine gets in by itself
// (keepTrying): the pool, the saved sign-in, a background account's catch-up.
// The next connect of that engine takes it over.
const afterLateConnect = new WeakMap<object, () => Promise<void>>();

/**
 * A connect of `engine` failed: let it go on trying by itself, when the reason is
 * one that passes. A connect takes the reconnect ladder's place, and with nobody
 * starting the ladder again an account opened, refreshed or checked during a
 * short outage stayed down for up to two minutes after the server was back.
 *
 * Not for a refused sign-in or a security refusal (only the user can fix those),
 * nor for the server's connection limit (it needs quiet). Not for an account that
 * is not in the registry: one being added is rolled back when its connect fails,
 * and must not come back on its own. A registry that cannot be read is no yes.
 *
 * `fresh`: from the short waits on. For a try the user asked for, or a network
 * that has changed; the app's regular checks leave a pause the ladder has earned.
 * `finish`: what is left to do once it is in.
 */
function keepTrying(
  engine: SyncEngine,
  accountId: string | null | undefined,
  { error, fresh, finish }: { error?: unknown; fresh: boolean; finish?: () => Promise<void> },
): boolean {
  if (!accountId || getIsQuitting() || getSystemSuspended()) return false;
  if (isAuthError(error) || isSecurityRefusalError(error) || isQuotaError(error)) return false;
  try {
    if (!isRegisteredAccountId(accountId)) return false;
  } catch {
    return false; // the next regular check asks again
  }
  const going = engine.keepReconnecting?.({
    fresh,
    connectGate: () => quotaBackoff.remainingMs(accountId),
    onConnectError: (failure) => { quotaBackoff.parkOnError(accountId, failure); },
  }) === true;
  if (going && finish) afterLateConnect.set(engine, finish);
  return going;
}

/**
 * Tell the window what happens to `engine`'s connection: drops, retries,
 * recoveries and refusals. The ONE place this is wired, once per engine, and
 * called BEFORE the engine dials, for the account on screen and for background
 * accounts alike. It used to be set up only after a successful `imap:connect`,
 * so an account first connected in the background never reported anything once
 * the user switched to it: a drop left it on "Live", a recovery left it on
 * "Disconnected", and a changed password raised no prompt.
 *
 * The window has a single connection status, so `imap:*` events go out only for
 * the engine active at that moment: a background account's retries must not
 * flicker the status of the one on screen. A background account's REFUSAL
 * (password or connection security) goes out as `accounts:connectionRefused`
 * with its id, and so does its recovery (code null): nothing else on screen
 * speaks for that account.
 */
function bridgeConnectionEvents(engine: SyncEngine, accountId: string | null): void {
  if (connectionBridged.has(engine)) return;
  connectionBridged.add(engine);
  const isActiveEngine = () => getSyncEngine() === engine;
  // An action the server refused for good is among the failed ones of the Outbox now.
  engine.on('action-failed', notifyOutboxChanged);
  const tellRefusal = (code: string | null): void => {
    if (accountId) sendToWindow('accounts:connectionRefused', { accountId, code });
  };

  // One outage is one incident, however many tries it takes to end: a drop and
  // the first try to recover from it used to count as two, which is "churning",
  // so a single short drop held the history download for 90 seconds.
  let outageCounted = false;
  engine.onDisconnect(() => {
    // Record for EVERY engine (not just the active one) so a background
    // account's churn backs its OWN bulk work off.
    outageCounted = true;
    markConnectionUnstable(engine);
    if (isActiveEngine()) sendToWindow('imap:disconnected');
  });
  // The reconnect ladder self-heals in main — without this positive
  // signal the renderer stays on "Server Disconnected" forever.
  engine.onReconnect(() => {
    outageCounted = false;
    // The ladder self-healed — a slot is genuinely free again. Clear the
    // shared park + escalation ladders so the account isn't held down by
    // earlier piled-up timeout/quota failures and the next hiccup starts at
    // rung 1 instead of a stale high rung. Runs for EVERY engine (not just
    // the active one) so a background account resets its own back-off too.
    quotaBackoff.clear(accountId);
    signInHold.clear(accountId);
    const finish = afterLateConnect.get(engine);
    if (finish) {
      afterLateConnect.delete(engine);
      finish().catch((error) => logger.warn(`[Main] setting up a late connection failed for ${accountLogLabel(accountId)}: ${failureCause(error)}`));
    }
    if (accountId) void wakeOutboxOf(accountId);
    if (!isActiveEngine()) {
      tellRefusal(null);
      wakeBackfillFor(accountId ? getStorageFor(accountId) : null);
      return;
    }
    sendToWindow('imap:reconnected');
    // Connection is back → RESUME downloading immediately instead of waiting
    // out the backfill/prefetch idle interval (up to 30 min). This is what
    // makes the app "start downloading the moment the link returns" rather
    // than appearing stuck. Both kicks are no-ops if a tick is already running.
    try { kickBackfillScheduler(); } catch { /* best-effort */ }
    try { kickBodyPrefetchScheduler({ resetBackoff: true }); } catch { /* best-effort */ }
  });
  // Fired on every backoff attempt WHILE the ladder is retrying, so the
  // renderer can show a distinct "Reconnecting…" (retry) state instead
  // of red "Disconnected" for the whole self-healing window.
  engine.onReconnecting(() => {
    // Counted only when no drop was: a connection lost while it was being
    // made may never fire onDisconnect.
    if (!outageCounted) {
      outageCounted = true;
      markConnectionUnstable(engine);
    }
    if (isActiveEngine()) sendToWindow('imap:reconnecting');
  });
  // Ladder gave up (hit max attempts, now in cooldown). Fall the UI back
  // to a definitive disconnected state until the ladder resumes.
  engine.onReconnectFailed(() => {
    if (isActiveEngine()) sendToWindow('imap:disconnected');
  });
  // Credentials rejected (terminal). Forget this account's saved config so
  // startup recovery can't re-supply it, and tell the renderer to prompt
  // re-authentication (the account on screen) or to mark the account (any
  // other). The saved slot holds whichever account connected last, and the
  // prompt speaks for the active account, so a background account's rejection
  // must not delete the one or raise the other.
  engine.onAuthError(() => {
    const dialled = lastDial.get(engine);
    if (dialled) {
      forgetImapAccountFor(dialled.config).catch(() => {});
      const { holdMs, attempt } = signInHold.refused(accountId, dialled.signIn);
      if (holdMs > 0) logger.warn(`[Main] sign-in refused for ${accountLogLabel(accountId)} — not tried again by itself for ${Math.round(holdMs / 60000)}m, or until its password changes (attempt ${attempt})`);
    }
    if (isActiveEngine()) sendToWindow('imap:auth-error');
    else tellRefusal(FAILURE_CODES.AUTH_REFUSED);
  });
  // The server stopped encrypting a STARTTLS account mid-session (CASA
  // M-5), or now presents a certificate the account does not trust (CASA
  // 4.1.2): reconnects have stopped. Tell the renderer what to change. The
  // saved config is KEPT — the credentials were never rejected.
  engine.onSecurityError((error) => {
    // A fixed sentence for the refusal (it IS one of the three, so the
    // classifier's sentence), never the error's text.
    if (isActiveEngine()) sendToWindow('imap:security-error', publicErrorMessage(error, IMAP_CONNECT_FAILED_MESSAGE), securityRefusalCode(error));
    else tellRefusal(securityRefusalCode(error));
  });
}

/** Older mail that is missing in this mailbox is fetched from now on, not at the next look in up to 30 minutes. */
function wakeBackfillFor(storage: ReturnType<typeof getStorage>): void {
  try { void wakeBackfillIfBehind(storage); } catch { /* best-effort */ }
}

/**
 * The answer for an automatic attempt that was held back (sign-in-hold.ts): the
 * refusal the server gave, so the account keeps saying "Password rejected". A
 * debug line only: a background account asks every two minutes.
 */
function signInHeld(accountId: string | null) {
  logger.debug(`[Main] connect held for ${accountLogLabel(accountId)} — the server refused this sign-in`);
  return { success: false as const, error: FAILURE_MESSAGES.AUTH_REFUSED, code: FAILURE_CODES.AUTH_REFUSED, retryable: false };
}

/**
 * Resolve the IMAP password of the account a connect fills (its OWNER, see
 * connect-owner.ts) from the encrypted vault: only under the owner's own ids,
 * including the ones a legacy account was vaulted under (`ownerVaultIds`), and
 * ONLY for the host it was saved for, with the transport saved alongside it
 * (see vault-credentials.ts). Never under ids derived from the window's config,
 * which let the window choose whose password a connect got (CASA 3.1.4).
 * Single source of truth so the active/reconnect AND background-sync connect
 * paths agree: the background path used to look up only the exact id and
 * silently failed on legacy-keyed accounts ("No password configured") while the
 * active path found them.
 */
async function resolveVaultImapPassword(owner: ConnectOwner, host?: string): Promise<VaultPasswordResult> {
  return resolveVaultPassword(ownerVaultIds(owner), 'imap', host);
}

/**
 * Whom to ask when an ARMED IMAP connect was refused over its certificate (CASA
 * 4.1.2), or null for OAuth, which never uses pins. The server and port are the
 * ones the connect dialled, and a pin approved is bound to exactly them; what
 * the dialog says about the account comes from main's own records, never from
 * this config.
 */
function imapCertificateRequest(event: unknown, config: IMAPConfig, accountId: string | undefined): CertificateTrustRequest | null {
  if (!config || config.authMethod === 'oauth2' || !config.host) return null;
  return {
    kind: 'imap',
    ids: vaultIdCandidates(accountId, config.username, config.host),
    host: config.host,
    port: config.port,
    security: resolveConnectionSecurity(config),
    window: requestingWindow(event),
  };
}

/**
 * Resolve the vault password as a PROMISE that settles the instant the data is
 * available, then the caller proceeds — no fixed delay. At app launch the connect
 * can fire before the OS keychain / vault is readable, so the first read may miss
 * or throw; there's no OS "keychain ready" event to await, so we re-check on a
 * short tick and RESOLVE THE MOMENT the read succeeds (1s if it's ready in 1s, 5s
 * if 5s). A password saved for a DIFFERENT host, or with no server on record, is a
 * settled answer too — waiting can't change it. A `timeoutMs` ceiling means a
 * genuinely-missing password (needs re-auth) still settles to `none` instead of
 * blocking forever.
 */
function resolveVaultImapPasswordWaiting(
  owner: ConnectOwner,
  host?: string,
  { timeoutMs = 10_000, pollMs = 150 }: { timeoutMs?: number; pollMs?: number } = {},
): Promise<VaultPasswordResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const attempt = async () => {
      // A throw (vault not yet decryptable) is "not ready", never a rejection:
      // left unhandled it would leave this promise — and the connect — pending forever.
      const result = await resolveVaultImapPassword(owner, host)
        .catch((): VaultPasswordResult => ({ status: 'none' }));
      if (result.status !== 'none') return resolve(result);              // got an answer → proceed now
      if (Date.now() - started >= timeoutMs) return resolve(result);     // give up → re-auth
      setTimeout(attempt, pollMs);
    };
    void attempt();
  });
}

/** The code the window's security banner is told for a latched security refusal. */
function securityRefusalCode(error: unknown): typeof CERTIFICATE_UNTRUSTED | typeof PLAINTEXT_NOT_ALLOWED | typeof STARTTLS_UNAVAILABLE {
  if (isCertificateUntrustedError(error)) return CERTIFICATE_UNTRUSTED;
  return isPlaintextNotAllowedError(error) ? PLAINTEXT_NOT_ALLOWED : STARTTLS_UNAVAILABLE;
}

/**
 * Prove a fully-resolved config can authenticate, WITHOUT touching the active
 * SyncEngine, account runtime, vault or saved config. Spins up a throwaway
 * ImapFlowClient, connects, logs out. Read-only by construction: a failure here
 * can never disturb a working account.
 *
 * Callers must resolve credentials (OAuth token / vault password) themselves —
 * this probes exactly what it is handed, so the contract stays "can THESE
 * credentials connect?".
 *
 * Shared by the `imap:probeCredentials` IPC (gating account overwrites) and the
 * oauth2→password self-heal in `imap:connect`.
 */
async function probeImapCredentials(config: IMAPConfig): Promise<{ success: boolean; error?: string; code?: string }> {
  const client = new ImapFlowClient();
  // A probe reports its outcome purely through connect()'s resolve/reject, so
  // silence the client's own error channel BEFORE connecting. This is not
  // cosmetic: the client emits 'error' on a connection-level failure, and an
  // 'error' emitted on an EventEmitter with no listener is an uncaught
  // exception — fatal in the main process. setShuttingDown() suppresses that
  // emit (it gates nothing else), and the no-op listener is belt-and-braces
  // for any future emit path that doesn't check the flag.
  client.setShuttingDown();
  client.on('error', () => { /* reported via the returned error instead */ });
  try {
    await withTimeout(
      client.connect(config),
      PROBE_CREDENTIALS_TIMEOUT_MS,
      'Connection probe timed out',
    );
    return { success: true };
  } catch (error) {
    // Expected outcome for bad credentials — log at info, not error.
    logger.info('[Main] probeCredentials rejected:', failureCause(error));
    // What it was, as a fixed sentence and code: a refused sign-in is
    // AUTH_REFUSED (the OAuth self-heal below keys on it), an untrusted
    // certificate CERTIFICATE_UNTRUSTED (the caller offers it for review).
    // Typed settings also hear which of them to check; a browser sign-in has
    // none to check (its addresses are the provider's).
    return config.authMethod === 'oauth2'
      ? ipcFailureAnswer(error, IMAP_PROBE_FAILED_MESSAGE)
      : accountFormFailureAnswer(error, IMAP_PROBE_FAILED_MESSAGE, looksOffline());
  } finally {
    // Never leave the probe socket open, even when connect() threw midway.
    try { await client.disconnect(); } catch { /* nothing to tear down */ }
  }
}

// Upper bound for a single imap:sync invocation. Generous enough for a
// real multi-folder first sync, short enough that a hung connection can't
// hold the IPC reply open indefinitely (→ "reply was never sent").
const SYNC_HANDLER_TIMEOUT_MS = 120_000;
// ...and for one that keeps storing mail.
const SYNC_HANDLER_MAX_MS = 30 * 60_000;
// A BACKGROUND account's catch-up sync runs with its IDLE paused, so this bounds
// how long real-time push is offline per cycle. Kept short: IDLE resumes right
// after and detects any mail the capped catch-up didn't reach.
const BACKGROUND_CATCHUP_TIMEOUT_MS = 40_000;
// Bound for imap:ensureConnection so the IPC always replies even if the
// reconnect ladder runs long. Comfortably past one connect attempt (~25s).
const ENSURE_CONNECTION_TIMEOUT_MS = 30_000;
// Bound for a credential probe. One connect+auth round trip only (no mailbox
// work), so this is deliberately tighter than the sync/connect budgets — the
// user is staring at a spinner in the add-account modal while it runs.
const PROBE_CREDENTIALS_TIMEOUT_MS = 20_000;

// How long imap:resetAndReconnect waits for an already-in-flight connect to
// settle before answering. Matches ENSURE_CONNECTION_TIMEOUT_MS: one connect
// attempt (~25s) plus a little slack, so the common case (the connect lands)
// always resolves here rather than at the timeout.
const CONNECT_IN_FLIGHT_WAIT_MS = 30_000;

// How often the ACTIVE account re-polls its non-INBOX folders for server-side
// deletions (see the timer in registerSyncHandlers). 5 min matches the background
// account cadence; the sweep is cheap (STATUS counts) and only content-syncs a
// folder when it detects the server shrank.
const ACTIVE_RECONCILE_INTERVAL_MS = 5 * 60_000;

/**
 * Last `STATUS unseen` we observed per folder, keyed `<account>:<folderId>`.
 * The FALLBACK half of the flag-reconcile trigger, for servers without
 * CONDSTORE: a CHANGE in the SERVER's own number between two sweeps — the only
 * like-for-like comparison available, since our stored unread is a thread count
 * and the server's is a message count (see planFolderDrift). In-memory on
 * purpose: after a restart the first sweep re-baselines, and the
 * unit-independent first-look check still catches an outright disagreement.
 *
 * On a CONDSTORE server the primary trigger is `HIGHESTMODSEQ` vs the folder
 * record's synced modseq — durable, and the only signal that sees a star change.
 */
const lastServerUnseen = new Map<string, number>();

/**
 * The first UID of a folder's new mail not asked for yet, by folder and UIDVALIDITY
 * (new numbering, new UIDs). In-memory on purpose: after a restart the first look
 * begins at what is stored (firstUidToAsk).
 */
const nextUidToAsk = new Map<string, number>();

/** Bound for one folder's flag reconcile. Generous (a big folder's FETCH FLAGS
 *  is slow) but far below the sweep's own cadence so it can never pile up. */
const FLAG_RECONCILE_TIMEOUT_MS = 60_000;

/**
 * STATUS-then-reconcile sweep across an engine's folders: STATUS each (a
 * cheap count query — NO download), then reconcile what the counts say drifted —
 * flags when the server's unread moved, content when the server holds FEWER
 * messages than we do (which runs the safety-guarded deletion detection), and
 * new mail when the server's next UID moved.
 *
 * This is the ONLY way non-INBOX folders learn about ANY server-side change: IMAP
 * IDLE watches INBOX only, and CONDSTORE is a pull-efficiency tool, not a push — so
 * a webmail delete, a mail read or STARRED/UNSTARRED in webmail, a retention
 * auto-expiry, or a Trash→Inbox move in another folder is invisible to us until
 * this sweep polls it.
 * Per-folder try/catch + timeout so one slow/bad folder never stalls the cycle.
 *
 * INBOX takes part too, but ONLY for the plan's local half. Its rows are already
 * covered by IDLE and its own sync, so re-reconciling them here would duplicate
 * work — but its stored `unread_count` is not covered by anything: it is a scalar
 * that local paths adjust by hand, and a single missed decrement leaves the badge
 * counting mail the unread-filtered list no longer shows for the rest of the
 * session. One STATUS per sweep is enough to notice that and recount from the
 * rows; no FETCH is issued.
 *
 * It deliberately does NOT write the server's `unseen` into our `unreadCount`: that
 * is a message count where ours is a distinct-thread count, so it disagreed with
 * the list it labels and the next recount flipped it straight back. We reconcile
 * the ROWS and recount from them — one source of truth — then tell the renderer
 * which folder moved so an open list re-runs its query instead of showing
 * pre-reconcile read state under a fresh badge.
 */
async function reconcileFolderDrift(
  engine: NonNullable<ReturnType<typeof getSyncEngine>>,
  storage: NonNullable<ReturnType<typeof getStorage>>,
  accountId?: string,
): Promise<void> {
  const folders = await storage.getFolders();
  const keptComplete = new Set(foldersKeptComplete(folders).map((f) => f.path));
  for (const f of folders) {
    const isInbox = isAccountInbox(f);
    try {
      const st = await withTimeout(engine.getFolderStatus(f.path), 15_000, 'STATUS timed out');
      const seenKey = `${accountId ?? '__active__'}:${f.id}`;
      const uidKey = `${seenKey}:${st.uidValidity}`;
      const nextUid = isInbox || !keptComplete.has(f.path) || !st.uidNext ? undefined
        : nextUidToAsk.get(uidKey) ?? firstUidToAsk(st.uidNext, await storage.getHighestUidInFolder(f.id));
      if (nextUid !== undefined) nextUidToAsk.set(uidKey, nextUid);
      const polled = planFolderDrift({
        previousUnseen: lastServerUnseen.get(seenKey),
        currentUnseen: st.unseen ?? 0,
        serverMessages: st.messages ?? 0,
        // The number of a label's folder counts the mail that has the label, most of
        // it in other folders. By that number the folder is short at every check.
        localTotal: await isLabelTag(storage, f.path) ? await storage.countEmailsFiledIn(f.id) : f.totalCount ?? 0,
        localUnread: f.unreadCount ?? 0,
        // CONDSTORE baselines come from the FOLDER RECORD, not this sweep's
        // memory: `syncFlags` advances `highestModseq` once it has applied every
        // change up to it, so "server ahead of stored" survives a restart and
        // clears itself after one reconcile. This is what sees a star removed in
        // webmail — no count does.
        serverModseq: st.highestModseq,
        syncedModseq: f.highestModseq,
        serverUidValidity: st.uidValidity,
        localUidValidity: f.uidValidity,
        serverUidNext: st.uidNext,
        nextUid,
      });
      lastServerUnseen.set(seenKey, st.unseen ?? 0);
      // INBOX: keep only the local recount (see the header) — IDLE owns its rows.
      const plan = isInbox
        ? { reconcileFlags: false, reconcileDeletions: false, recountFromRows: polled.recountFromRows }
        : polled;
      if (plan.reconcileFlags) {
        logger.info(
          `[Accounts] flag drift in ${folderLogLabel(f.path)} (server unseen ${st.unseen ?? 0}, ` +
          `modseq ${st.highestModseq ?? '-'} vs synced ${f.highestModseq ?? '-'}) — reconciling`,
        );
      } else if (plan.recountFromRows) {
        // Named in the log: a badge that outlived its mail is invisible from the
        // outside, and this line is the only place it leaves a trace.
        logger.info(
          `[Accounts] unread badge for ${folderLogLabel(f.path)} disagrees with the server ` +
          `(stored ${f.unreadCount ?? 0} thread(s) vs server unseen ${st.unseen ?? 0}) — recounting from rows`,
        );
      }

      // The order and the gates live in applyFolderDrift (unit-tested); this
      // supplies the I/O — each operation timeout-bounded so one slow folder
      // can never stall the sweep — plus the log and the renderer channel.
      await applyFolderDrift(plan, f, {
        refreshFolderFlags: (path) => withTimeout(
          engine.refreshFolderFlags(path),
          FLAG_RECONCILE_TIMEOUT_MS,
          'folder flag reconcile timed out',
        ),
        // Server has FEWER messages than we hold locally → messages were deleted
        // or moved on the server (webmail delete, retention expiry, Trash→Inbox
        // move). A content sync of just this folder runs the guarded deletion
        // detection that notices them.
        syncFolderContent: async (path) => {
          await withTimeout(
            engine.syncAll({ folders: [path], maxMessages: 50, parallelSync: false, skipUnchanged: true }),
            SYNC_HANDLER_TIMEOUT_MS,
            'folder deletion-reconcile timed out',
          );
        },
        fetchNewMail: async (path, fromUid) => {
          const fetched = await withTimeout(engine.fetchNewMail(path, fromUid, st.uidNext), SYNC_HANDLER_TIMEOUT_MS, 'fetch of new folder mail timed out');
          // It could not run: the next check asks for the same mail.
          if (!fetched) return 0;
          nextUidToAsk.set(uidKey, fetched.nextUid);
          return fetched.stored;
        },
        recount: (path) => storage.recalculateFolderCounts([path]),
        readCounts: (path) => storage.getFolderByPath(path),
        // refreshFolderFlags emits no per-email events, so name the folder: the
        // renderer re-runs that folder's list query, not just the badges.
        notify: (path) => sendToWindow('folders:updated', { accountId, folderPath: path }),
        onError: (stage, path, error) =>
          logger.warn(`[Accounts] ${stage} reconcile failed for`, folderLogLabel(path), failureCause(error)),
      });
    } catch { /* skip this folder */ }
  }
}

export function registerSyncHandlers(): void {
  // ---- IDLE-for-all: per-account event bridges --------------------------------
  // Every account can run IMAP IDLE at once. Each SyncEngine has its OWN per-engine
  // sync-state, so events are isolated; we key bridges by accountId and tag every
  // forwarded event with it, so the renderer attributes new mail / flag changes to
  // the correct account (and refreshes the right badge + the unified view).
  const idleBridgesByAccount = new Map<string, { engine: any; listeners: { event: string; handler: (...args: any[]) => void }[] }>();
  const registerIdleBridges = (accountId: string | null, engine: any): void => {
    const key = accountId ?? '__active__';
    const tag = accountId ?? undefined; // undefined → renderer treats as the active account
    const logLabel = accountId ? accountLogLabel(accountId) : '(active)';
    const prev = idleBridgesByAccount.get(key);
    if (prev) {
      for (const { event, handler } of prev.listeners) prev.engine.removeListener(event, handler);
    }
    // Resolve the live window at send-time via sendToWindow — these listeners
    // outlive a renderer reload; a captured window would point at the destroyed one.
    const bridge = (type: 'new' | 'flagsChanged' | 'deleted') => (emailId: string, folderPath: string) => {
      noteIdleEvent(`${type} account=${logLabel} folder=${folderLogLabel(folderPath)}`);
      sendToWindow('idle:event', { type, emailId, folderPath, accountId: tag });
    };
    const onNewEmail = bridge('new');
    const onEmailUpdated = bridge('flagsChanged');
    const onEmailDeleted = bridge('deleted');
    engine.on('new-email', onNewEmail);
    engine.on('email-updated', onEmailUpdated);
    engine.on('email-deleted', onEmailDeleted);
    // Mail that arrived in a folder without a per-message event (a gap that was
    // filled, a message another client moved back): the open list reads it again.
    const onFolderChanged = (folderPath: string) => sendToWindow('folders:updated', { accountId: tag, folderPath });
    engine.on('folder-changed', onFolderChanged);
    idleBridgesByAccount.set(key, {
      engine,
      listeners: [
        { event: 'new-email', handler: onNewEmail },
        { event: 'email-updated', handler: onEmailUpdated },
        { event: 'email-deleted', handler: onEmailDeleted },
        { event: 'folder-changed', handler: onFolderChanged },
      ],
    });
  };

  // ---- Active-account non-INBOX deletion reconcile (main-process timer) -----------
  // backgroundSync runs reconcileFolderDrift for BACKGROUND accounts but SKIPS
  // the active one (its getCurrentAccountId guard). The active account only has IDLE
  // (INBOX-only) + the renderer's folder-open sync, which is skipped whenever a sync
  // is in progress — so its non-INBOX folders (Trash especially) would NEVER learn
  // about server-side deletions (webmail trash-delete, retention expiry, Trash→Inbox
  // move). Run the same sweep here on a main-process timer a busy renderer can't skip.
  // Guarded so it never contends with an in-flight sync; unref'd so it never holds the
  // process open. First pass ~60s after startup to clear anything missed while offline.
  let activeReconcileRunning = false;
  const runActiveReconcile = async (): Promise<void> => {
    if (getIsQuitting() || getSystemSuspended() || activeReconcileRunning) return;
    const engine = getSyncEngine();
    const storage = getStorage();
    if (!engine || !storage || !getCurrentAccountId()) return;
    if (!engine.isConnected() || engine.isSyncing()) return; // don't fight an active sync
    activeReconcileRunning = true;
    try {
      await reconcileFolderDrift(engine, storage, getCurrentAccountId() ?? undefined);
    } catch (e) {
      logger.warn('[Accounts] active-account reconcile sweep failed:', failureCause(e));
    } finally {
      activeReconcileRunning = false;
    }
  };
  const activeReconcileKick = setTimeout(() => void runActiveReconcile(), 60_000);
  activeReconcileKick.unref?.();
  const activeReconcileTimer = setInterval(() => void runActiveReconcile(), ACTIVE_RECONCILE_INTERVAL_MS);
  activeReconcileTimer.unref?.();

  /**
   * Connect to IMAP server
   */
  // A connect refused over the server's certificate (CASA 4.1.2): when the
  // user started it from a form (armed via certificates:review), main asks in
  // its own dialog and, on approval, connects once more with the new pin — for
  // the account still on screen, or not at all. Focus/online reconnects are not
  // armed: they get the refusal at once, and the window points to the settings.
  ipcMain.handle('imap:connect', async (event, config: IMAPConfig, accountId?: string, options?: { automatic?: boolean }) => withCertificateApproval(
    () => connectImap(config, accountId, options?.automatic === true),
    () => imapCertificateRequest(event, config, accountId),
    { sameTarget: () => getCurrentAccountId() },
  ));

  /**
   * Whether `config`, which the user connects with, changes how the account signs
   * in: against the settings that last worked in this run, else the saved ones
   * (and, for a password typed in, the saved password). False when there is
   * nothing to compare with: a new account, or one with no server on record.
   */
  async function changesSettings(engine: SyncEngine, owner: ConnectOwner | null, config: IMAPConfig, passwordTyped: boolean): Promise<boolean> {
    const worked = engine.hasWorkedWith?.(config) ?? null;
    if (worked !== null) return !worked;
    const recorded = owner?.account?.imapConfig;
    if (!owner || !recorded?.port) return false;
    if (!sameConnectionSettings(recorded, config)) return true;
    if (!passwordTyped) return false;
    const vaulted = await resolveVaultImapPassword(owner, config.host).catch((): VaultPasswordResult => ({ status: 'none' }));
    return vaulted.status === 'found' && vaulted.password !== config.password;
  }

  /**
   * What is left once the active account's incoming connection stands: `config`
   * is what it signed in with, `connectConfig` the same object it was dialled
   * with. Also run when that connection comes up later, after its own connect
   * had failed (keepTrying): without `poolConfig` then, because the engine opens
   * the pool planned for it (planPool) by itself, and a second one would only
   * close and replace it.
   */
  async function setUpConnection({ engine, storage, config, connectConfig, saved, quotaKey, ownerId, poolConfig }: {
    engine: SyncEngine;
    storage: ReturnType<typeof getStorage>;
    config: IMAPConfig;
    connectConfig: IMAPConfig;
    saved: VaultPasswordFound | undefined;
    quotaKey: string | null;
    ownerId: string | null;
    poolConfig?: Parameters<SyncEngine['initializePool']>[1];
  }): Promise<void> {
    // Only once THIS config is the one connected: a connect() that met one
    // already in flight returns without dialling, which proves nothing.
    // No sign-in proof is recorded here (account-add-proof): a connect fills
    // an account that is already configured, or one the add flow activated on
    // its probe's proof. It never changes an account's server, so it never
    // needs a new id registered.
    if (saved && engine.isConnectedWith(connectConfig)) await narrowSavedTransport('imap', saved, config);

    if (poolConfig) await engine.initializePool(connectConfig, poolConfig);

    // Process any pending operations from previous session
    engine.processPendingOps().catch(() => {});

    // Fix any sent emails showing as unread
    if (storage) {
      storage.markSentEmailsAsRead().catch((err) => {
        logger.error('Failed to mark sent emails as read:', errorDiagnostic(err));
      });
    }

    // Ensure the unified pipeline knows who "we" are, so auto-drafts get a
    // valid From address even before the Sent folder has ever synced and
    // before the renderer pushes Settings → Profile.
    if (!getPipelineUserEmail() && config.username) {
      setPipelineUserProfile({ userEmail: config.username });
      logger.info('[Main] Pipeline userEmail set from the IMAP sign-in');
    }

    // Persist the last-good config (main-process, encrypted) so the
    // session survives renderer-localStorage loss. Strip the volatile
    // accessToken (OAuth re-fetches it on each connect); keep only the
    // reconnect-able shape.
    // Persist last-good ONLY when we actually have a usable credential. A
    // password-auth config with an empty password used to POISON this store
    // (startup recovery then connected with no password → "No password
    // configured"); skip it so a good copy is never overwritten by a blank one.
    const hasUsableCred = config.authMethod === 'oauth2' || !!(config as any).password;
    if (hasUsableCred) {
      saveImapAccount({
        host: config.host,
        port: config.port,
        secure: (config as any).secure,
        username: config.username,
        password: (config as any).password ?? '',
        authMethod: config.authMethod,
        oauthProvider: config.oauthProvider,
        // Connection security is part of the account: dropping it here made
        // a recovered 'none' account dial as STARTTLS-required. What was
        // actually used, not what the request asked for. An approved
        // certificate is not kept here: it lives with the saved credentials
        // and is applied by main on every connect.
        security: config.security,
      }).catch((e) => logger.error('[Main] saveImapAccount failed:', errorDiagnostic(e)));
    }

    // Connected — a slot was free, so clear any escalating quota/timeout
    // back-off for this account (shared with the background path).
    quotaBackoff.clear(quotaKey);
    signInHold.clear(ownerId);
  }

  // `automatic`: the app is trying by itself (a wake, a timer, a switch). It then
  // waits out a refused sign-in like every other automatic path; the user's own
  // Reconnect or Save never does.
  async function connectImap(config: IMAPConfig, accountId?: string, automatic = false) {
    // App is shutting down — refuse to (re)establish connections. The renderer's
    // periodic timers keep firing during teardown; without this they resurrect
    // the IMAP connection AFTER we disconnected it, so the process can't settle.
    if (getIsQuitting()) return { success: false, error: 'App is quitting' };
    // Set when the oauth2→password self-heal below fires, so the renderer can
    // persist the correction instead of re-healing on every launch.
    let healedAuthMethod: 'password' | undefined;
    // The vault hit when main injected the saved password, so a connection
    // that works more strictly than it was saved for can narrow it.
    let saved: VaultPasswordFound | undefined;
    // The engine this connect dialled: by the time it fails, the user may have
    // another account on screen.
    let dialled: { engine: SyncEngine; ownerId: string | null; finish: () => Promise<void> } | undefined;
    const typedPassword = config.password;
    try {
      // Self-activate the account if storage/engine isn't up yet. Main defers
      // storage to accounts:setActive, but if the renderer boots without its
      // active-account pointer (e.g. its localStorage registry was lost), that
      // never runs and EVERY IPC fails "Storage not initialized" — the app bricks
      // despite the account's DB being safe on disk. The renderer still hands us
      // the accountId here, so activate it ourselves. Guarded by accountDbExists
      // so we only REUSE an existing DB, never create a blank one, and by the
      // registry (inside ensureAccountRuntime) so a configured account's DB is
      // the only one adopted. The pointer moves only once the runtime opened:
      // an id that was refused must not leave main on an empty slot.
      if (!getSyncEngine() && accountId && accountDbExists(accountId) && await ensureAccountRuntime(accountId)) {
        setCurrentAccount(accountId);
        logger.info(`[Main] imap:connect self-activated account ${accountLogLabel(accountId)} (storage was uninitialized)`);
      }
      const syncEngine = requireSyncEngine();
      const storage = getStorage();

      // Quota back-off: this account recently hit "too many simultaneous
      // connections" (or a connect timeout, the same saturated condition). This
      // handler fires on window focus / online / periodic reconnect — none of
      // which free the server's per-account cap — and then opens a fresh primary +
      // a multi-connection pool. Retrying now just re-hammers the saturated cap
      // and PROLONGS the lockout (the reconnect storm). Skip WITHOUT connecting
      // until the shared window elapses; the next focus/timer tick retries.
      // The user's own Reconnect or refresh is a real attempt: only the server's
      // connection limit holds it back, not an earlier timeout.
      const quotaKey = accountId ?? getCurrentAccountId();
      if (!automatic) quotaBackoff.forgetTimeout(quotaKey);
      const parkedMs = quotaBackoff.remainingMs(quotaKey);
      // The engine rests longer than that after the same answer: five minutes, so
      // the server can free the slots. The window's regular check asks here right
      // after imap:resetAndReconnect kept that rest, and must not end it.
      const engineRests = automatic && !syncEngine.isConnected() && syncEngine.isInQuotaCooldown();
      if (parkedMs > 0 || engineRests) {
        logger.info(`[Main] connect skipped for ${accountLogLabel(quotaKey)} — quota back-off active (server connection cap); ${parkedMs > 0 ? `${Math.round(parkedMs / 1000)}s left` : 'the engine is waiting it out'}`);
        return { success: false, error: 'Connection paused (server connection cap) — retrying shortly', retryable: true };
      }

      // Attribute every subsequent error/breadcrumb to this client + mailbox.
      // Set BEFORE connecting so a failed connect is also attributed correctly.
      identifyClient({
        provider: config.oauthProvider ?? 'imap',
        host: config.host,
        port: config.port,
      });

      // OAuth2: fetch a valid access token — refreshing if needed — so the
      // renderer never has to handle token lifecycle. Tokens live in the
      // main-process safeStorage-backed store.
      if (config.authMethod === 'oauth2') {
        if (!config.oauthProvider) {
          throw new Error('authMethod=oauth2 requires oauthProvider');
        }
        // Whose saved sign-in this may use: the account whose engine it fills —
        // the active one — never the id or address the window names (CASA
        // 3.1.4, connect-owner.ts). Its token only for its own address at its
        // own provider; its password (the self-heal below) only for its own
        // user name and server.
        const owner = connectOwner(activeConnectOwnerId(accountId));
        const tokenRefusal = ownMailboxRefusal(owner, 'imap', 'oauth', config);
        const passwordIsOwn = isOwnMailbox(owner, 'imap', 'password', config);
        // SELF-HEAL an account that was converted to oauth2 in place. Signing in
        // with OAuth to an address already connected by app password used to
        // rewrite that account's authMethod (addAccount dedupes on email+host).
        // Where the mail server can't actually do OAuth, every sync then dies at
        // AUTH and the mailbox silently goes stale.
        //
        // A vaulted password on an account marked oauth2 is the signature of that
        // conversion — and the only thing there is to fall back to. A genuine
        // OAuth-only account stores no password, so it never pays for the probe
        // below and can never be downgraded. Once healed the account is no longer
        // oauth2, so this runs at most once.
        const vaulted = owner && passwordIsOwn
          ? await resolveVaultImapPassword(owner, config.host).catch((): VaultPasswordResult => ({ status: 'none' }))
          : { status: 'none' as const };
        const vaultHit = vaulted.status === 'found' ? vaulted : undefined;
        const vaultPw = vaultHit?.password;
        // Not this account's sign-in, and no password of its own to fall back
        // to: settled — no token is read, nothing is dialled.
        if (tokenRefusal && !vaultHit) return { success: false, error: tokenRefusal, retryable: false };

        // Whether the OAuth path is unusable — covers BOTH failure modes: no
        // token obtainable (missing/refresh rejected), or a token the mail
        // server won't accept.
        let oauthUnusable = false;
        // The same, for app.log: a cause, never the server's or provider's text.
        let oauthFailureCause: string | undefined;
        try {
          // A sentence written for the user (connect-owner.ts): a
          // UserFacingError, so the connect's answer keeps it (CASA 6.2.1).
          if (tokenRefusal) throw new UserFacingError(tokenRefusal);
          config = {
            ...config,
            accessToken: await getAccessTokenForMailHost(config.oauthProvider, config.username, 'imap', config.host),
          };
          if (vaultPw) {
            const probe = await probeImapCredentials(config);
            // Only an AUTH rejection justifies the fallback — a network/TLS blip
            // must not silently downgrade a working OAuth account. Told by the
            // probe's code (isAuthError on the original error), not its words.
            if (!probe.success && probe.code === FAILURE_CODES.AUTH_REFUSED) {
              oauthUnusable = true;
              oauthFailureCause = 'token refused by the server';
            }
          }
        } catch (tokenErr) {
          // Without a password to fall back to this stays terminal, as before.
          if (!vaultPw) throw tokenErr;
          oauthUnusable = true;
          oauthFailureCause = failureCause(tokenErr);
        }

        if (vaultHit && oauthUnusable) {
          logger.warn(
            `[Main] connect: OAuth unusable for ${accountLogLabel(owner?.id)} `
            + `(${oauthFailureCause}) — falling back to the vaulted app password and repairing the account`,
          );
          // Sent no more loosely than the password was saved for: this config
          // was an OAuth one, whose relaxations nobody chose for the password.
          saved = vaultHit;
          config = limitTransport({
            ...config,
            authMethod: 'password',
            password: vaultHit.password,
            accessToken: undefined,
            // Drop the provider link too, matching what the renderer persists —
            // an account left as password-auth WITH an oauthProvider is
            // ambiguous state that later reads have to second-guess.
            oauthProvider: undefined,
          }, saved.transport);
          healedAuthMethod = 'password';
        }
      } else if (!config.password) {
        // Password auth: the renderer no longer ships the password (it's stripped
        // from localStorage), so pull it from the encrypted vault. Only the
        // password of the account whose engine this fills — the active one —
        // and only when the config names that account's own user name and
        // server (CASA 3.1.4, connect-owner.ts); legacy id variants are its own
        // (ownerVaultIds). Wait briefly for the vault to become readable — at
        // cold start this connect can beat it.
        const own = resolveConnectOwner(activeConnectOwnerId(accountId), 'imap', 'password', config);
        if ('refusal' in own) return { success: false, error: own.refusal, retryable: false };
        const vaulted = await resolveVaultImapPasswordWaiting(own.owner, config.host);
        const refusal = vaultRefusalMessage('imap', config.host, vaulted);
        if (refusal) {
          // Settled, not transient: retrying can't make the saved password valid
          // for a server it wasn't saved for. The user re-enters it for this host.
          return { success: false, error: refusal, retryable: false };
        }
        if (vaulted.status === 'found') {
          // Settled too: a config asking to send the saved password more loosely
          // than it was saved for (self-signed, or unencrypted) needs it re-typed.
          const applied = withSavedPassword(config, 'imap', vaulted);
          if ('refusal' in applied) return { success: false, error: applied.refusal, retryable: false };
          config = applied.config;
          saved = vaulted;
        }
      } else {
        // A password TYPED into the config (Settings, the reconnect dialog, the
        // add flow): the window's own, so no saved secret is at stake — but the
        // active account's database is. It is used only for that account's own
        // user name on its own incoming server, or for an account being added
        // exactly the mailbox its id was minted from (CASA 3.1.4,
        // connect-owner.ts). An account does not move to another server in
        // place: its database holds that server's UIDs and queued changes.
        const typedRefusal = typedPasswordRefusal(connectOwner(activeConnectOwnerId(accountId)), config);
        if (typedRefusal) return { success: false, error: typedRefusal, retryable: false };
      }

      // The certificate this account approved for this server, or none (normal
      // verification) — never one the config arrived with. Applied to the ONE
      // config that the primary, the pool and every reconnect dial with.
      config = await applyCertificatePin(config, 'imap', vaultIdCandidates(accountId, config.username, config.host));

      // Never connect a password-auth account with no password. It fails with
      // "No password configured" AND connection-manager latches the config, so
      // every subsequent auto-reconnect re-hammers the same password-less config
      // (the startup "No password configured" loop). Bail retriably instead — the
      // renderer's reconnect flow tries again once credentials are available.
      if (config.authMethod !== 'oauth2' && !config.password) {
        logger.warn(`[Main] connect: no password available yet for ${accountLogLabel(accountId ?? getCurrentAccountId() ?? undefined)} — deferring connect (retriable)`);
        return { success: false, error: 'Credentials not ready — will retry', retryable: true };
      }

      const ownerId = activeConnectOwnerId(accountId);
      // Settings the user changed are tried on a connection of their own first.
      // Dialled at once, they took the place of the ones that work: the live
      // connection was closed, and after a wrong port or a security setting the
      // server does not offer, every later reconnect used those again, so the
      // account stayed off although its saved settings were still right.
      if (!automatic && !healedAuthMethod
        && await changesSettings(syncEngine, connectOwner(ownerId), config, !!typedPassword)) {
        const probe = await probeImapCredentials(config);
        if (!probe.success) {
          logger.info(`[Main] connect: the changed settings of ${accountLogLabel(ownerId)} did not work (${probe.code ?? 'no code'}) — it keeps the ones it has`);
          // Down anyway (an outage, a wrong guess at what is wrong): go on with those.
          if (!syncEngine.isConnected()) keepTrying(syncEngine, ownerId, { fresh: true });
          return { success: false as const, error: probe.error ?? IMAP_CONNECT_FAILED_MESSAGE, ...(probe.code ? { code: probe.code } : {}), retryable: false, settingsKept: true };
        }
      }

      // Certificate checks are decided in core (resolveTlsOptions): always on,
      // and a pinned password account accepts exactly its approved certificate
      // (above). attachImapBearer wires a fresh-token resolver for
      // OAuth so the pool + reconnects never authenticate with a token that
      // expired after pool init (no-op for password auth). This single config
      // flows into both connect() and initializePool(), and is what
      // connection-manager stores for reconnects.
      const connectConfig = attachImapBearer(config);

      // Before dialling, so a refusal of this very attempt is told to the
      // window too, not only what happens after a first success.
      const signIn = await signInOf(config);
      bridgeConnectionEvents(syncEngine, ownerId);

      // Something else is dialling this engine right now: the background check of
      // an account the user has just opened, a wake check. connect() then returns
      // without dialling, and answering "connected" from that said so of an account
      // with no connection. Its outcome decides, so wait for it.
      const joined = syncEngine.isConnecting() && !syncEngine.isForceReconnecting();
      if (joined) {
        const connected = await syncEngine.waitUntilConnected(CONNECT_IN_FLIGHT_WAIT_MS);
        logger.info(`[Main] connect waited for one already in flight for ${accountLogLabel(ownerId)} (connected=${connected})`);
      }
      if (automatic && !syncEngine.isConnected()) {
        if (signInHold.remainingMs(ownerId, signIn) > 0) return signInHeld(ownerId);
        // The app has just tried this account and failed. A second dial in the same
        // second is what the back-off is there to prevent; the next check tries again.
        if (joined) return { success: false, error: IMAP_CONNECT_FAILED_MESSAGE, retryable: true };
      }
      lastDial.set(syncEngine, { config, signIn });
      afterLateConnect.delete(syncEngine);
      // The pool for parallel sync. Gmail-aware sizing: the per-account
      // connection budget (see connection-budget.ts) caps the TOTAL sockets, so
      // keep the pool small enough that primary(1) + pool + IDLE stays UNDER that
      // budget with headroom for a transient reconnect — otherwise the pool alone
      // could consume the whole budget and starve the primary/IDLE.
      const poolConfig = {
        maxConnections: /gmail|googlemail/i.test(connectConfig.host || '') ? 3 : 4,
        connectionTimeout: 60000,
        idleTimeout: 120000,
        // Share the SAME back-off this account's active/background connect paths
        // use, so the pool stops hammering a saturated cap during backfill/drain.
        // The pool was the one connect path with no back-off awareness — the
        // source of the "Failed to establish connection in required time" storm
        // on [Gmail]/All Mail. Gate reads the remaining park; onConnectError parks
        // on a quota/timeout connect failure (quotaBackoff classifies the error).
        connectGate: () => quotaBackoff.remainingMs(quotaKey),
        onConnectError: (error: unknown) => { quotaBackoff.parkOnError(quotaKey, error); },
      };

      const setUp = { engine: syncEngine, storage, config, connectConfig, saved, quotaKey, ownerId };
      // Late, it may have become a background account, which needs none of this.
      dialled = { engine: syncEngine, ownerId, finish: async () => { if (getSyncEngine() === syncEngine) await setUpConnection(setUp); } };

      // If we already think we're connected, that may be a ZOMBIE
      // (TCP socket open but server dropped) — the user clicking
      // reconnect is the signal to distrust the current state and
      // force a fresh socket. Plain disconnect+connect reuses the
      // same client instance whose internal state may be corrupted
      // by the dead socket; forceReconnect builds a fresh client
      // (and tears down the pool's stale sockets).
      // Also while a forceReconnect is already running (a focus/online reset, a
      // sync timeout): a plain connect() would meet its 'connecting' state and
      // return without dialling these settings at all.
      // Not for a connection the app's own attempt finds: it is asked for only
      // when there was none a moment ago, so this one is new, and no zombie.
      if (syncEngine.isForceReconnecting() || (syncEngine.isConnected() && !automatic)) {
        logger.info('[Main] connect: already connected — forcing fresh socket via forceReconnect');
        try {
          // 35s outer > forceReconnect's own ~30s budget (resolveBearer ≤10s +
          // connect ≤22s) so this wrapper doesn't preempt a legit slow reconnect;
          // the client still force-closes any stalled socket on its inner timeout.
          // With THIS config: the renderer may have just saved new settings
          // (e.g. a different connection security), which a reconnect on the
          // latched config would silently ignore until restart. Behind a run
          // already in flight it waits for that one first, so it can outlast
          // the 35s; the fall-through below then connects with this config.
          await withTimeout(syncEngine.forceReconnect(connectConfig), 35000, 'Force-reconnect timed out (35s)');
        } catch (frErr) {
          logger.warn('[Main] connect: forceReconnect failed, falling through to plain connect:', errorDiagnostic(frErr));
          // Try a clean teardown then fall through to plain connect
          // below. This is the last-resort path.
          try { await syncEngine.disconnect(); } catch { /* ignore */ }
        }
      }

      // Plain connect (after the above teardown if needed, or fresh
      // app start). Timeout-wrap so the IPC doesn't hang the
      // renderer's reconnect spinner forever on a flaky network.
      if (!syncEngine.isConnected()) {
        // Should this one fail, the reconnect that gets through opens the pool.
        syncEngine.planPool?.(poolConfig);
        await withTimeout(syncEngine.connect(connectConfig), 25000, 'IMAP connect timed out (25s)');
        // Still connecting: it met another dial and returned without one of its own.
        // "Success" below is read as "there is a connection", and there is none.
        if (syncEngine.isConnecting()) throw new Error('Another connect is still in flight');
      }
      await setUpConnection({ ...setUp, poolConfig });
      return { success: true, healedAuthMethod };
    } catch (error) {
      // A revoked/expired OAuth session is a settled fact, not an incident. The
      // renderer's focus / online / periodic reconnect paths each land here
      // until the user signs in again, and one ERROR-with-stack per attempt is
      // what buried the genuine failures in the log. Say it once per attempt,
      // in one line, and never as retryable.
      if (isTerminalOAuthError(error)) {
        // A bearer kept from a server that is not its provider's
        // (TOKEN_DESTINATION_REFUSED) is terminal too, but signing in again
        // would not change the address: it keeps the classifier's own code
        // and sentence ("check the server name"). On AUTH_REFUSED the window
        // raises re-authentication and its recovery path deletes main's
        // last-good config — neither helps a host problem.
        if (publicFailure(error, IMAP_SIGN_IN_AGAIN_MESSAGE).code === FAILURE_CODES.TOKEN_DESTINATION_REFUSED) {
          logger.warn(`[Main] connect refused for ${accountLogLabel(accountId ?? getCurrentAccountId() ?? undefined)} — ${failureCause(error)}; the sign-in may not be sent to this server`);
          return ipcFailureAnswer(error, IMAP_SIGN_IN_AGAIN_MESSAGE, { retryable: false });
        }
        logger.warn(`[Main] connect refused for ${accountLogLabel(accountId ?? getCurrentAccountId() ?? undefined)} — ${failureCause(error)}; only an interactive sign-in can fix this`);
        // AUTH_REFUSED whatever the classifier makes of it: this IS "sign in
        // again", and the window raises its re-authentication prompt on the
        // code (it used to match the error's words).
        return ipcFailureAnswer(error, IMAP_SIGN_IN_AGAIN_MESSAGE, { retryable: false, code: FAILURE_CODES.AUTH_REFUSED });
      }
      // Connection security None for a server that is not this computer (CASA
      // 4.1.2): refused in core before any socket opened. Settled until the
      // user picks SSL/TLS or STARTTLS; not retryable, saved config kept.
      if (isPlaintextNotAllowedError(error)) {
        logger.warn(`[Main] connect refused — connection security None is allowed only for a mail server on this computer (${accountLogLabel(accountId ?? getCurrentAccountId() ?? undefined)})`);
        return ipcFailureAnswer(error, IMAP_CONNECT_FAILED_MESSAGE, { retryable: false, code: PLAINTEXT_NOT_ALLOWED });
      }
      // A STARTTLS account whose server would not encrypt (CASA M-5): settled
      // until the user changes the account's connection security. One line,
      // not retryable, and the saved config is kept (nothing was rejected).
      if (isStartTlsUnavailableError(error)) {
        logger.warn(`[Main] connect refused — STARTTLS is required for ${hostForLog(config.host)} but the server did not encrypt the session`);
        return ipcFailureAnswer(error, IMAP_CONNECT_FAILED_MESSAGE, { retryable: false, code: STARTTLS_UNAVAILABLE });
      }
      // The server's certificate is not trusted (CASA 4.1.2): settled until the
      // user approves one, never parked as a blip; the password was never sent.
      // The wrapper around this handler offers the certificate for review.
      if (isCertificateUntrustedError(error)) {
        logger.warn(`[Main] connect refused — the incoming server's certificate is not trusted for ${accountLogLabel(accountId ?? getCurrentAccountId() ?? undefined)}`);
        return ipcFailureAnswer(error, IMAP_CONNECT_FAILED_MESSAGE, { retryable: false, code: CERTIFICATE_UNTRUSTED });
      }
      logger.error('IMAP connect error:', errorDiagnostic(error));
      const quotaKey = accountId ?? getCurrentAccountId();
      // Quota ("too many simultaneous connections"): tear our engine down so a
      // pool/primary from a prior successful connect doesn't sit counted against
      // the per-account cap while the user retries. Mirrors backgroundSync's
      // quota handling. Best-effort.
      if (isQuotaError(error)) {
        try { await (dialled?.engine ?? getSyncEngine())?.disconnect?.(); } catch { /* best effort */ }
      }
      // Park this account so the renderer's focus/online/periodic reconnects stop
      // re-hammering a saturated cap (quota escalates 45s→5m; a connect timeout
      // parks for a shorter flat window). Shared with backgroundSync/resetAndReconnect.
      const parked = quotaBackoff.parkOnError(quotaKey, error);
      if (parked.reason === 'quota') {
        logger.warn(`[Main] connect: quota hit for ${accountLogLabel(quotaKey)} (too many connections) — backing off ${Math.round(parked.backoffMs / 1000)}s (attempt ${parked.attempt})`);
      } else if (parked.reason === 'timeout') {
        logger.warn(`[Main] connect: timed out for ${accountLogLabel(quotaKey)} — backing off ${Math.round(parked.backoffMs / 1000)}s (attempt ${parked.attempt})`);
      }
      if (dialled) keepTrying(dialled.engine, dialled.ownerId, { error, fresh: true, finish: dialled.finish });
      // The one line above is this failure's; the answer says what it was, and
      // for a password typed into a form (a new account) which setting to check.
      const answer = { retryable: parked.reason !== null };
      return typedPassword
        ? accountFormFailureAnswer(error, IMAP_CONNECT_FAILED_MESSAGE, looksOffline(), answer)
        : ipcFailureAnswer(error, IMAP_CONNECT_FAILED_MESSAGE, answer);
    }
  }

  /**
   * Prove a candidate set of credentials can actually authenticate, WITHOUT
   * touching the active SyncEngine, account runtime, vault or saved config.
   *
   * Spins up a throwaway ImapFlowClient, connects, and logs out again. This is
   * a read-only probe by construction: a failure can never disturb a working
   * account. The add-account flow calls this BEFORE it is allowed to overwrite
   * an existing account, so a token the mail server rejects can't convert a
   * healthy app-password account into a broken OAuth one.
   *
   * Probes exactly what it is handed (no vault fallback) — the contract is
   * "can THESE credentials connect?". OAuth is the one exception: the renderer
   * never holds tokens, so we resolve it from the main-process store here.
   */
  //
  // A password probe dials with the certificate approved for the account it is
  // about to become (`accountId`, from the add-account flow), and an untrusted
  // certificate is offered for review here — the probe is a new account's first
  // connect, so this is where a self-signed server is first approved.
  ipcMain.handle('imap:probeCredentials', (event, config: IMAPConfig, accountId?: string) => withCertificateApproval(async () => {
    let probeConfig = config;
    if (config.authMethod === 'oauth2') {
      if (!config.oauthProvider) {
        return { success: false, error: 'authMethod=oauth2 requires oauthProvider' };
      }
      try {
        probeConfig = {
          ...config,
          accessToken: await getAccessTokenForMailHost(config.oauthProvider, config.username, 'imap', config.host),
        };
      } catch (error) {
        // A dead or refused sign-in reads AUTH_REFUSED; never the provider's text.
        return ipcFailure('imap:probeCredentials', error, IMAP_PROBE_FAILED_MESSAGE);
      }
    }
    probeConfig = await applyCertificatePin(probeConfig, 'imap', vaultIdCandidates(accountId, config.username, config.host));
    const probe = await probeImapCredentials(probeConfig);
    // Main's own proof that this address signed in: the one thing that lets
    // accounts:setActive open a database for an account not yet in the
    // registry (the add flow). See account-add-proof.
    if (probe.success) noteVerifiedAccount(config.username, config.host);
    return probe;
  }, () => imapCertificateRequest(event, config, accountId), { probe: true }));

  /**
   * Disconnect from IMAP server
   */
  ipcMain.handle('imap:disconnect', async () => {
    try {
      const syncEngine = requireSyncEngine();
      await syncEngine.disconnect();
      // Explicit disconnect = forget the saved account too, so startup
      // recovery doesn't silently reconnect after the user signed out.
      clearImapAccount().catch(() => {});
      return { success: true };
    } catch (error) {
      return ipcFailure('imap:disconnect', error, 'Could not disconnect from the mail server.');
    }
  });

  /**
   * Return the last-good IMAP config persisted in the main process, for
   * startup recovery when the renderer's localStorage credentials are gone.
   */
  ipcMain.handle('imap:getSavedConfig', async () => {
    try {
      // The stored last-good config carries its password (encrypted at rest).
      // The renderer gets it WITHOUT: reconnecting from it goes through
      // imap:connect, where main injects the vaulted password for that host.
      const saved = await loadImapAccount();
      if (!saved) return { success: true, data: saved };
      const { password: _password, accessToken: _accessToken, refreshToken: _refreshToken, ...withoutSecrets } = saved;
      return { success: true, data: withoutSecrets };
    } catch (error) {
      return ipcFailure('imap:getSavedConfig', error, 'Could not read the saved account settings.');
    }
  });

  /** Forget the persisted IMAP config (definitive auth rejection). */
  ipcMain.handle('imap:clearSavedConfig', async () => {
    try {
      await clearImapAccount();
      return { success: true };
    } catch (error) {
      return ipcFailure('imap:clearSavedConfig', error, 'Could not forget the saved account settings.');
    }
  });

  /**
   * Reset reconnect attempts and force a new connection attempt
   * Use this when connection is stuck after max reconnect attempts
   *
   * `networkChanged`: the first check after a wake or a network change.
   * `manual`: the user asked. Both only lift a pause a timeout caused.
   * Neither: the app's own regular check.
   *
   * `reconnecting` in the answer: main is trying by itself already.
   */
  ipcMain.handle('imap:resetAndReconnect', async (_event, options?: { networkChanged?: boolean; manual?: boolean }) => {
    if (getIsQuitting()) return { success: true, data: { connected: false } };
    const askedOrChanged = options?.manual === true || options?.networkChanged === true;
    const askedFor = getCurrentAccountId();
    let forced: SyncEngine | null = null;
    try {
      if (options?.networkChanged === true) quotaBackoff.networkChanged();
      if (options?.manual === true) quotaBackoff.forgetTimeout(getCurrentAccountId());
      const syncEngine = requireSyncEngine();

      // The reconnect ladder is at it, seconds away from its next try. A regular
      // check has nothing better to do, and would only put one try in its place.
      if (!askedOrChanged && syncEngine.isReconnecting?.()) {
        return { success: true, data: { connected: false, reconnecting: true } };
      }

      // Respect an active "too many simultaneous connections" quota back-off. This
      // handler fires on focus / tab-visible / network-online — none of which free
      // the server's per-account connection cap. Poking it now (reset + a
      // forceReconnect below) just re-hits the cap and keeps it saturated so the
      // 5-min back-off never succeeds. Let it elapse.
      if (syncEngine.isInQuotaCooldown?.()) {
        logger.info('[Main] resetAndReconnect skipped — quota cooldown active (server connection cap); letting it elapse');
        return { success: true, data: { connected: syncEngine.isConnected() } };
      }

      // Same rationale for an auth back-off: the server rejected the credentials,
      // and this focus/visibility/online-driven handler retrying the SAME password
      // every cycle is exactly what hammers (and prolongs) the server's lockout —
      // which then returns "Invalid credentials" even for a correct password. Let
      // the cooldown elapse; re-auth happens via an explicit reconnect.
      if (syncEngine.isInAuthCooldown?.()) {
        logger.info('[Main] resetAndReconnect skipped — auth cooldown active (credentials rejected); re-authentication required');
        return { success: true, data: { connected: syncEngine.isConnected() } };
      }
      // The engine's own cooldown is a flat 15 minutes; the hold keeps growing.
      if (!syncEngine.isConnected() && signInHold.remainingMs(getCurrentAccountId(), lastDial.get(syncEngine)?.signIn) > 0) {
        logger.info('[Main] resetAndReconnect skipped — the server refused this sign-in; waiting for a new password');
        return { success: true, data: { connected: false } };
      }

      // Also honor the shared quota back-off. The core cooldown above only trips
      // from the reconnect LADDER; a quota failure on the direct `imap:connect`
      // path parks the account here instead. This handler fires on
      // focus/visibility/online — none of which free the cap — so a forceReconnect
      // now would re-hit it and keep it saturated. Let the window elapse.
      const activeId = getCurrentAccountId();
      const parkedMs = quotaBackoff.remainingMs(activeId);
      if (parkedMs > 0) {
        logger.info(`[Main] resetAndReconnect skipped — quota back-off active for ${accountLogLabel(activeId)} (server connection cap); ${Math.round(parkedMs / 1000)}s left`);
        return { success: true, data: { connected: syncEngine.isConnected() } };
      }

      // This fires on window focus / tab-visible / network-online. The caller
      // believes the network is back, so always clear the backoff counter — a
      // fresh attempt shouldn't be blocked by earlier piled-up failures.
      syncEngine.resetReconnectAttempts();

      // A connect() is already mid-handshake — do not probe it, and do not tear
      // it down. The liveness probe below only answers "is there a live socket
      // that replies to a NOOP right now", and a connect that has not finished
      // authenticating has no such socket, so the probe calls it dead and
      // forceReconnect() kills the connection that was about to succeed. That is
      // the cold-start race: the renderer's mount connect is still dialling when
      // this handler fires ~1.5s later on window focus, and the user sees a
      // failed auto-connect plus a wasted socket against the server's cap.
      // The pending connect is authoritative (it carries its own timeout, so it
      // always settles) — wait for its outcome and report that.
      if (syncEngine.isConnecting()) {
        const connected = await syncEngine.waitUntilConnected(CONNECT_IN_FLIGHT_WAIT_MS);
        logger.info(`[Main] resetAndReconnect deferred — a connect was already in flight (connected=${connected})`);
        return { success: true, data: { connected } };
      }

      // Liveness probe BEFORE any teardown. An unconditional forceReconnect
      // here was tearing down a perfectly healthy socket on every focus/
      // visibility change (→ "Connection ended unexpectedly" flapping and
      // duplicate syncs). Only force a fresh socket when the current one
      // fails to answer a NOOP — i.e. it's a real zombie.
      const alive = await syncEngine.verifyConnection();
      if (alive) {
        // Healthy — leave it alone. The renderer runs its own
        // ensureConnectionAndSync right after this, so don't kick a
        // duplicate sync from here.
        return { success: true, data: { connected: true } };
      }

      // Zombie/dead: hard teardown, fresh client, re-init pool, clear the
      // body-fetch blacklist, then resync.
      forced = syncEngine;
      await syncEngine.forceReconnect();

      // forceReconnect may have no-op'd (wake-from-sleep race: config not yet
      // re-hydrated). Only sync when we actually hold a live connection —
      // otherwise syncAll just fails and warns for nothing; the pending
      // connect() will sync once it lands.
      if (!syncEngine.isConnected()) {
        return { success: true, data: { connected: false } };
      }

      // Run a sync against the fresh connection, timeout-wrapped so the IPC
      // doesn't hang the renderer if the new connection also misbehaves.
      try {
        await withTimeout(syncEngine.syncAll({ maxMessages: 50 }), 45000, 'Post-reconnect sync timed out (45s)');
      } catch (syncErr) {
        logger.warn('[Main] resetAndReconnect: sync after reconnect failed:', errorDiagnostic(syncErr));
        // Don't fail the IPC — the reconnect itself succeeded, sync
        // can run later via IDLE or another user action.
      }

      return {
        success: true,
        data: { connected: syncEngine.isConnected() }
      };
    } catch (error) {
      // That one try took the ladder's place: let it go on.
      if (forced) keepTrying(forced, askedFor, { error, fresh: askedOrChanged });
      return ipcFailure('imap:resetAndReconnect', error, 'Could not reconnect to the mail server.');
    }
  });

  /**
   * Ensure IMAP connection is alive, reconnect if needed
   * Returns { connected: boolean, reconnected: boolean }
   */
  ipcMain.handle('imap:ensureConnection', async () => {
    if (getIsQuitting()) return { success: true, data: { connected: false, reconnected: false } };
    try {
      const syncEngine = getSyncEngine();
      if (!syncEngine) {
        return { success: true, data: { connected: false, reconnected: false } };
      }

      if (syncEngine.isConnected()) {
        return { success: true, data: { connected: true, reconnected: false } };
      }

      // Not connected — try to reconnect via ensureConnection. Bound it so
      // the IPC ALWAYS replies: the reconnect ladder can retry for minutes
      // (or hang on a zombie socket), and an unbounded await never settles
      // the invoke → "reply was never sent" in the renderer. On timeout we
      // report not-connected; the ladder keeps going in the background and
      // the imap:reconnected event flips the UI when it actually succeeds.
      logger.info('[Main] Connection lost, attempting reconnect...');
      let ecTimer: ReturnType<typeof setTimeout> | null = null;
      const ecTimeout = new Promise<boolean>((resolve) => {
        ecTimer = setTimeout(() => resolve(false), ENSURE_CONNECTION_TIMEOUT_MS);
      });
      let reconnected: boolean;
      try {
        reconnected = await Promise.race([syncEngine.ensureConnection(), ecTimeout]);
      } finally {
        if (ecTimer) clearTimeout(ecTimer);
      }
      return { success: true, data: { connected: reconnected, reconnected } };
    } catch (error) {
      return ipcFailure('imap:ensureConnection', error, 'Could not reconnect to the mail server.');
    }
  });

  /**
   * Sync emails
   */
  ipcMain.handle('imap:sync', async (_event, options?: SyncEngineOptions) => {
    const askedFor = getCurrentAccountId();
    let syncing: SyncEngine | null = null;
    try {
      const syncEngine = requireSyncEngine();
      syncing = syncEngine;
      const storage = getStorage();

      // What the sync has got done so far, as one number that only has to change.
      let progress = 0;
      const syncOptions: SyncEngineOptions = {
        ...options,
        maxMessages: options?.maxMessages || 100,
        parallelSync: options?.parallelSync !== false,
        skipUnchanged: options?.skipUnchanged !== false,
        // Not the error of a sync that just failed: its text is the server's own.
        // Nor of an account the user has left: its count stood under the next one.
        onProgress: ({ lastError: _lastError, ...status }) => {
          progress = status.messagesProcessed + status.foldersCompleted;
          if (getCurrentAccountId() === askedFor) sendToWindow('sync:progress', status);
        },
      };

      logger.info('[Main] Starting sync with options:', {
        maxMessages: syncOptions.maxMessages,
        parallelSync: syncOptions.parallelSync,
        skipUnchanged: syncOptions.skipUnchanged,
        folders: syncOptions.folders?.map((path) => folderLogLabel(path)),
      });

      // Bound the sync so the IPC handler ALWAYS replies. The folder-sync
      // path (ensureConnection + selectFolder + header fetch) has no
      // per-op timeout, so a zombie/half-open connection — common right
      // after a folder switch — can make syncAll hang forever. An
      // unbounded await here never settles the ipcRenderer.invoke, which
      // surfaces in the renderer as "reply was never sent" and a stuck
      // folder. Race against a generous cap that starts again whenever mail was
      // stored: a first sync of a large mailbox is slow, not hung, and ending it
      // left the newest mail with holes. On timeout, reset the engine
      // (stopSync clears isSyncing so the NEXT sync isn't blocked for the
      // 5-min stale watchdog) and return a normal error reply.
      const outcome = await withStallTimeout(syncEngine.syncAll(syncOptions), {
        stallMs: SYNC_HANDLER_TIMEOUT_MS,
        maxMs: SYNC_HANDLER_MAX_MS,
        progress: () => progress,
        message: 'Sync timed out',
      });
      // Sync just delivered fresh headers — wake the body-prefetch
      // scheduler so it doesn't wait the full ACTIVE_INTERVAL_MS /
      // IDLE_INTERVAL_MS before fetching the new bodies. Without this
      // the scheduler can sit on a stale idle-interval and downloads
      // appear "stuck" until the user restarts the app (which fires a
      // separate one-shot via emails:downloadBodies on the renderer).
      try {
        kickBodyPrefetchScheduler?.();
      } catch { /* best-effort */ }
      // The first sync stores the newest mail only. Here, not at the connect: until
      // now the mailbox may not have had its folders, and nothing would look behind.
      wakeBackfillFor(storage);

      // Self-heal rows stored with an empty envelope (blank sender/subject, a
      // synthetic "<missing-...>" id) from an earlier partial fetch — those are
      // skipped by incremental sync and never recover on their own. Bounded and
      // fire-and-forget so it never blocks the reply.
      syncEngine.repairIncompleteEmails().catch(() => {});

      return { success: true, ...(outcome?.complete === false ? { incomplete: true } : {}) };
    } catch (error) {
      if (publicFailure(error, '').code === FAILURE_CODES.ALREADY_IN_PROGRESS) {
        // Benign collision: another sync (startup auto-sync, realtime
        // poller) is mid-flight and the engine refused the duplicate.
        // The renderer treats the code as a no-op — don't print a stack
        // trace for it. Changed deliberately (CASA 6.2.1): the window used to
        // match the words "already in progress"; it reads the code now.
        logger.info('[Main] Sync request skipped — a sync is already running');
        return ipcFailureAnswer(error, 'A sync is already running.', { alreadyRunning: true });
      }
      // Told by what it IS (a TimeoutError — the bound above, or a wait
      // inside the sync that ran out), not by the words "Sync timed out".
      if (isTimeoutError(error)) {
        // Hung folder sync (likely a zombie connection). Reset the
        // engine's sync state so it's not wedged for the 5-min watchdog,
        // and kick a reconnect so the next attempt has a live socket.
        logger.warn('[Main] Sync timed out — resetting sync state and reconnecting');
        const hung = syncing;
        try { hung?.stopSync(); } catch { /* ignore */ }
        // One try, then on by itself: a server that hangs may do so for a while.
        try { hung?.forceReconnect().catch((failure) => { keepTrying(hung, askedFor, { error: failure, fresh: true }); }); } catch { /* ignore */ }
        return ipcFailureAnswer(error, 'The sync took too long and was stopped. It will try again.', { timedOut: true });
      }
      return ipcFailure('imap:sync', error, 'Could not sync your mail.');
    }
  });

  /**
   * Pull ONE bounded chunk of older mail for a folder (header-only, a bounded UID
   * window) via the background backfill mechanism. The renderer calls this from
   * scroll-to-bottom when the local page is exhausted but the server holds older
   * mail — instead of the old growing, blocking `fullSync`. It yields to any
   * foreground sync (returns null) and is cheap; the background backfill scheduler
   * covers the same ground continuously, so this is just an on-demand nudge.
   */
  ipcMain.handle('imap:backfillChunk', async (_event, folderPath: string) => {
    try {
      const syncEngine = requireSyncEngine();
      const result = await withTimeout(
        syncEngine.backfillOlderChunk(folderPath),
        SYNC_HANDLER_TIMEOUT_MS,
        'Backfill chunk timed out',
      );
      return { success: true, data: result };
    } catch (error) {
      return ipcFailure('imap:backfillChunk', error, 'Could not load older mail.');
    }
  });

  /**
   * Stop sync
   */
  ipcMain.handle('imap:stopSync', async () => {
    try {
      const syncEngine = getSyncEngine();
      if (syncEngine) {
        await syncEngine.stopSync();
      }
      return { success: true };
    } catch (error) {
      return ipcFailure('imap:stopSync', error, 'Could not stop the sync.');
    }
  });

  /**
   * Check if connected to IMAP server
   */
  ipcMain.handle('imap:isConnected', async () => {
    try {
      const syncEngine = getSyncEngine();
      if (!syncEngine) {
        return { success: true, data: false };
      }
      return { success: true, data: syncEngine.isConnected() };
    } catch (error) {
      return ipcFailure('imap:isConnected', error, 'Could not check the connection to the mail server.');
    }
  });

  // ========== IDLE (Real-time Updates) ==========

  /**
   * Start real-time sync monitoring
   */
  ipcMain.handle('imap:startIdle', async (_event, folderPath: string, _pollingIntervalMs?: number) => {
    try {
      const syncEngine = requireSyncEngine();
      // Tag the active account's IDLE events with its id, just like every other
      // account (IDLE-for-all). Each engine has its own per-engine sync-state,
      // so bridges never cross accounts.
      registerIdleBridges(getCurrentAccountId(), syncEngine);
      // The window also starts IDLE when it adopts an engine something else
      // connected (an account switch), which never goes through imap:connect.
      bridgeConnectionEvents(syncEngine, getCurrentAccountId());
      provisionCategoryLabelsOnConnect(getCurrentAccountId());
      retryPipelineInitOnConnect();
      const mode = await syncEngine.startRealTime(folderPath);

      if (mode) {
        logger.info(`[Main] Real-time sync started using: ${mode} for ${folderLogLabel(folderPath)}`);
      }

      return { success: true, data: !!mode, mode };
    } catch (error) {
      return ipcFailure('imap:startIdle', error, 'Could not start receiving new mail as it arrives.');
    }
  });

  /**
   * Stop real-time sync monitoring
   */
  ipcMain.handle('imap:stopIdle', async () => {
    try {
      const syncEngine = requireSyncEngine();
      await syncEngine.stopRealTime();
      return { success: true };
    } catch (error) {
      return ipcFailure('imap:stopIdle', error, 'Could not stop receiving new mail as it arrives.');
    }
  });

  // ===== Tier B: background freshness for INACTIVE accounts =================
  // Renderer-driven: a periodic renderer loop calls this once per opted-in,
  // non-active account (passing its IMAP config). We sync ONLY that account's
  // INBOX into its own DB and return its unread count for the sidebar badges.
  // The active account is untouched (it has its own IDLE). New-email events from
  // this sync flow through the shared emitter but are filtered out by the active
  // idle-bridge's belongsToActive guard, so they never disturb the active view.
  // Background sync never asks about a certificate (CASA 4.1.2): a refusal
  // comes back at once, tagged, and is reviewed from Settings → Accounts. An
  // unanswered dialog can never hold a background cycle either.
  ipcMain.handle('accounts:backgroundSync', (_event, opts: { accountId: string; config: IMAPConfig }) => backgroundSync(opts));

  /**
   * A background account's connection stands: catch up on what arrived while it
   * was down, then receive new mail as it comes. Also run when that connection
   * comes up later, after its own connect had failed (keepTrying).
   */
  async function goLive(accountId: string, engine: SyncEngine, storage: NonNullable<ReturnType<typeof getStorage>>): Promise<void> {
    // Pause any prior IDLE so the INBOX sync + STATUS sweep own the connection
    // (they run STATUS/SELECT commands); we restart IDLE right after.
    try { await engine.stopRealTime(); } catch { /* not running */ }

    // INBOX catch-up sync (covers mail that arrived while this account had no
    // live connection). No progress callback (per-engine state; nothing sent to
    // the shared UI). BEST-EFFORT: a slow/huge mailbox can time this out, but a
    // timeout must NOT skip the "go LIVE (IDLE)" step below — otherwise the
    // account is stranded with no real-time push for up to SYNC_HANDLER_TIMEOUT_MS
    // + a whole cycle, and new mail (e.g. a background Gmail while Sarv is
    // active) lags badly. IDLE is the fast path; keeping it alive is what counts.
    try {
      // Shorter than SYNC_HANDLER_TIMEOUT_MS (120s): this is the window IDLE is
      // DOWN while the catch-up runs. On a huge mailbox the deletion/flag
      // reconcile (UID SEARCH ALL) can take a minute+, so cap it — IDLE picks up
      // anything the catch-up misses the moment it's back live.
      await withTimeout(
        engine.syncAll({ folders: ['INBOX'], maxMessages: 100, parallelSync: false, skipUnchanged: true }),
        BACKGROUND_CATCHUP_TIMEOUT_MS,
        'Background sync timed out',
      );
    } catch (e) {
      logger.warn('[Accounts] background INBOX catch-up sync failed (going LIVE anyway) for', accountLogLabel(accountId), failureCause(e));
    }

    // STATUS-then-reconcile sweep across this account's non-INBOX folders (fresh
    // unread badges + server-side deletion detection). Shared with the active-
    // account timer — see reconcileFolderDrift.
    try {
      await reconcileFolderDrift(engine, storage, accountId);
    } catch (e) {
      logger.warn('[Accounts] STATUS sweep failed for', accountLogLabel(accountId), failureCause(e));
    }

    // Go LIVE: tagged IDLE bridges + real-time push. Idempotent.
    registerIdleBridges(accountId, engine);
    // Now that this account is connected, provision its category labels
    // (once per session) — reliable regardless of connect timing.
    provisionCategoryLabelsOnConnect(accountId);
    retryPipelineInitOnConnect();
    try {
      const mode = await engine.startRealTime('INBOX');
      logger.info('[IDLE] backgroundSync startRealTime for', accountLogLabel(accountId), '→ mode:', mode);
    } catch (e) {
      logger.warn('[IDLE] startRealTime FAILED for', accountLogLabel(accountId), failureCause(e));
    }
    wakeBackfillFor(storage);
  }

  async function backgroundSync(opts: { accountId: string; config: IMAPConfig }) {
    if (getIsQuitting()) return { success: true, data: { skipped: true } };
    const { accountId, config } = opts ?? ({} as { accountId: string; config: IMAPConfig });
    // Unread for the "All Inboxes" badge / account switcher — INBOX distinct-thread
    // count only, matching the inbox list (see accountInboxUnread).
    const totalUnread = async (storage: ReturnType<typeof getStorage>): Promise<number> => {
      if (!storage) return 0;
      return accountInboxUnread(await storage.getFolders());
    };
    let dialled: { engine: SyncEngine; finish: () => Promise<void> } | undefined;
    try {
      if (!accountId || !config) return { success: false, error: 'accountId + config required' };

      // System suspended (asleep, incl. a macOS Power Nap dark-wake): do NOT open
      // a connection. It would freeze the moment the Mac drops back to sleep and
      // become a Gmail-cap zombie. Cleared on the next real user wake.
      if (getSystemSuspended()) {
        return { success: true, data: { skipped: true, suspended: true } };
      }

      // Quota back-off: this account recently hit "too many simultaneous
      // connections". Skip WITHOUT opening a connection until the window passes —
      // retrying now would just add another connect against the saturated cap.
      const quotaBackoffMs = quotaBackoff.remainingMs(accountId);
      if (quotaBackoffMs > 0) {
        return { success: true, data: { skipped: true, quotaBackoffMs } };
      }

      // Never sync the active account here — it drives its own IDLE/sync.
      if (getCurrentAccountId() === accountId) {
        return { success: true, data: { unread: await totalUnread(getStorageFor(accountId) ?? getStorage()), skipped: true } };
      }

      // Registry-checked inside: an account that is not configured (a removed
      // one the renderer's timer still names) gets no runtime and no database.
      const rt = await ensureAccountRuntime(accountId);
      if (!rt?.storage || !rt.syncEngine) return { success: false, error: 'Runtime unavailable' };
      const engine = rt.syncEngine;
      // Before it connects (and for one another path connected), so switching
      // to this account later finds its drops and recoveries already reported.
      bridgeConnectionEvents(engine, accountId);

      // FAST PATH: the account is ALREADY live (connected + IDLE running). The
      // full path below tears IDLE DOWN (stopRealTime → catch-up sync → STATUS
      // sweep → startRealTime) every cycle — so a background Gmail loses real-time
      // push for up to a minute each 15-min tick, and new mail lags. If IDLE is
      // already up it's covering INBOX in real time (~1-2s), so don't disturb it:
      // just refresh the local unread count and return. Any true drop fails the
      // isConnected() check and falls through to the full re-establish.
      if (engine.isConnected() && engine.isRealTimeActive?.()) {
        // Healthy again (recovered via another path) — clear quota escalation.
        quotaBackoff.clear(accountId);
        return { success: true, data: { unread: await totalUnread(rt.storage), live: true } };
      }

      // MIDDLE PATH: the SOCKET is alive but IDLE dropped (marginal — a NOOP blip,
      // a transient IDLE error). Just RE-ARM IDLE — do NOT run the full teardown +
      // catch-up sync + STATUS sweep below. Those exist to recover mail MISSED
      // while the account was genuinely DISCONNECTED; on a still-connected socket
      // there was no dark window, so re-issuing IDLE restores real-time push
      // cheaply. Without this, a marginal-but-connected account paid the whole
      // heavy re-establish every background cycle — a primary source of the
      // reconnect/IDLE flapping.
      if (engine.isConnected()) {
        registerIdleBridges(accountId, engine);
        try {
          const mode = await engine.startRealTime('INBOX');
          logger.info('[IDLE] backgroundSync re-armed IDLE (socket alive) for', accountLogLabel(accountId), '→', mode);
        } catch (e) {
          logger.warn('[IDLE] backgroundSync IDLE re-arm failed for', accountLogLabel(accountId), failureCause(e));
        }
        return { success: true, data: { unread: await totalUnread(rt.storage), live: true, reidled: true } };
      }

      // Its reconnect ladder is at it, seconds away from its next try: a connect
      // from here would take the ladder's place with a single try.
      if (engine.isReconnecting?.()) return { success: true, data: { skipped: true, reconnecting: true } };

      // Connect if this account has no live connection yet. We LEAVE it connected
      // afterwards (matches the "background connections stay alive for instant
      // switching" model) — with per-engine sync-state this never disturbs the
      // active account. Skips the connect on subsequent cycles.
      if (!engine.isConnected()) {
        let cfg = config;
        let bgSaved: VaultPasswordFound | undefined;
        if (cfg.authMethod === 'oauth2' && cfg.oauthProvider) {
          // This account's own sign-in only: its address at its provider (CASA
          // 3.1.4, connect-owner.ts). Refused before any token is read.
          const notOwn = ownMailboxRefusal(connectOwner(accountId), 'imap', 'oauth', cfg);
          if (notOwn) return { success: false, error: notOwn, retryable: false };
          cfg = { ...cfg, accessToken: await getAccessTokenForMailHost(cfg.oauthProvider, cfg.username, 'imap', cfg.host) };
        } else if (!cfg.password) {
          // Password auth: the renderer no longer ships the password (stripped
          // from localStorage), so inject it from the encrypted vault via the
          // SAME owner-bound lookup the active/reconnect path uses — this
          // account's own password, for its own user name and server, never
          // another configured account's (CASA 3.1.4). A single-id lookup here
          // once silently missed legacy-keyed accounts ("No password
          // configured") while the active path found them; both now take the
          // account's legacy ids from ownerVaultIds. Wait briefly for the vault
          // at cold start (same startup race as the foreground path).
          const own = resolveConnectOwner(accountId, 'imap', 'password', cfg);
          if ('refusal' in own) return { success: false, error: own.refusal, retryable: false };
          const vaulted = await resolveVaultImapPasswordWaiting(own.owner, cfg.host);
          const refusal = vaultRefusalMessage('imap', cfg.host, vaulted);
          if (refusal) return { success: false, error: refusal, retryable: false };
          if (vaulted.status === 'found') {
            const applied = withSavedPassword(cfg, 'imap', vaulted);
            if ('refusal' in applied) return { success: false, error: applied.refusal, retryable: false };
            cfg = applied.config;
            bgSaved = vaulted;
          }
        } else {
          // A typed password: only for this account's own user name on its own
          // incoming server (CASA 3.1.4, connect-owner.ts typedPasswordRefusal).
          const typedRefusal = typedPasswordRefusal(connectOwner(accountId), cfg);
          if (typedRefusal) return { success: false, error: typedRefusal, retryable: false };
        }
        // The account's approved certificate for this server, or none.
        cfg = await applyCertificatePin(cfg, 'imap', vaultIdCandidates(accountId, cfg.username, cfg.host));
        // Don't connect password-less (fails "No password configured" and latches
        // that config for auto-reconnect to hammer). Skip this cycle; the next
        // background tick retries once the vault is readable.
        if (cfg.authMethod !== 'oauth2' && !cfg.password) {
          logger.warn(`[Accounts] backgroundSync: no password available yet for ${accountLogLabel(accountId)} — skipping connect this cycle`);
          return { success: false, error: 'Credentials not ready', retryable: true };
        }
        // The server refused exactly this sign-in: not again until the wait is
        // over or the saved password changed (read just above, so a new one
        // connects on this very cycle). Answers the refusal, so the window
        // keeps the account marked.
        const signIn = await signInOf(cfg);
        if (signInHold.remainingMs(accountId, signIn) > 0) return signInHeld(accountId);
        const dialConfig = attachImapBearer(cfg);
        lastDial.set(engine, { config: cfg, signIn });
        afterLateConnect.delete(engine);
        // Late, it may have become the account on screen, which the window sets up.
        dialled = { engine, finish: async () => { if (getSyncEngine() !== engine) await goLive(accountId, engine, rt.storage!); } };
        await withTimeout(engine.connect(dialConfig), 25_000, 'Background connect timed out');
        if (bgSaved && engine.isConnectedWith(dialConfig)) await narrowSavedTransport('imap', bgSaved, cfg);
        // Connected — a slot was free, so clear any escalating quota backoff.
        quotaBackoff.clear(accountId);
        signInHold.clear(accountId);
        // A connect of ours is no reconnect of the engine's, which wakes it itself.
        void wakeOutboxOf(accountId);
      }

      await goLive(accountId, engine, rt.storage);

      return { success: true, data: { unread: await totalUnread(rt.storage) } };
    } catch (error) {
      // "Too many simultaneous connections" (or a connect timeout, usually the
      // same saturated condition) — park this account via the shared back-off so
      // the next cycles (and the active-account path) don't keep hammering the
      // saturated cap, which prolongs the lockout and risks a real rate-limit.
      const parked = quotaBackoff.parkOnError(accountId, error);
      // A server that is down for a moment: the engine goes on trying by itself
      // (its failed socket is closed already), after a park if there is one.
      const goesOn = !!dialled && keepTrying(dialled.engine, accountId, { error, fresh: false, finish: dialled.finish });
      // Otherwise ALWAYS release OUR sockets on any failure. A timed-out connect is the
      // worst case: withTimeout abandons the await, but ImapFlow keeps completing
      // the connect in the background, so that socket lands against the server's
      // connection cap moments later (the "connection closed / too many
      // connections" that fires seconds after the timeout). Disconnecting
      // aborts/closes it so it releases back to the server instead of leaking.
      if (!goesOn) {
        try { await getSyncEngineFor(accountId)?.disconnect?.(); } catch { /* best effort */ }
      }

      // Refused before any credential was sent (CASA M-5 / 4.1.2): an
      // untrusted certificate, a STARTTLS server that would not encrypt, or
      // connection security None for a remote server. Settled, never parked
      // as a blip, and tagged with which one: this account is not on screen,
      // so no banner of its own speaks for it — the window marks it from
      // this code (runBackgroundSyncCycle), or nothing would say why its
      // mail stopped.
      if (isSecurityRefusalError(error)) {
        const code = securityRefusalCode(error);
        logger.warn(`[Accounts] backgroundSync: refused before sign-in (${code}) for ${accountLogLabel(accountId)}`);
        return ipcFailureAnswer(error, BACKGROUND_SYNC_FAILED_MESSAGE, { retryable: false, code });
      }

      if (parked.reason === 'quota') {
        logger.warn(`[Accounts] backgroundSync: quota hit for ${accountLogLabel(accountId)} (too many connections) — backing off ${Math.round(parked.backoffMs / 1000)}s (attempt ${parked.attempt})`);
        return ipcFailureAnswer(error, BACKGROUND_SYNC_FAILED_MESSAGE, { quotaExceeded: true });
      }
      if (parked.reason === 'timeout') {
        logger.warn(`[Accounts] backgroundSync: connect timed out for ${accountLogLabel(accountId)} — backing off ${Math.round(parked.backoffMs / 1000)}s`);
        return ipcFailureAnswer(error, BACKGROUND_SYNC_FAILED_MESSAGE);
      }
      logger.warn('[Accounts] backgroundSync failed for', accountLogLabel(accountId), failureCause(error));
      return ipcFailureAnswer(error, BACKGROUND_SYNC_FAILED_MESSAGE);
    }
  }
}
