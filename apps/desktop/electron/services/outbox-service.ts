/**
 * Outbox Service
 *
 * Owns the main-process SMTP send queues — one per account database — and
 * their drain lifecycle. The queue itself is transport-agnostic (in
 * @sarvinbox/core); this wires it to the app's storage, the live SMTP client's
 * connection state, and the actual send path (sendEmailFromMain, injected to
 * avoid an import cycle).
 *
 * Drain triggers:
 *  - on startup (after loadFromStorage)
 *  - after a successful smtp:connect / smtp:connectFor (see smtp-handlers)
 *  - on a one-shot timer armed for the EARLIEST due time, so a send scheduled
 *    for 13:08 leaves at 13:08 and not up to a minute later
 *  - on a periodic timer, as a backstop for retries whose backoff has elapsed,
 *    running from start-up on, whether or not a mailbox is open yet
 *
 * A send that waits because its server could not be reached is made due again
 * by a sending connection that opens, by the network coming back, and by the
 * account's incoming mail coming back ({@link wakeOutboxOf}).
 *
 * The timers serve EVERY open account's outbox, not only the active one's. A
 * reply sent from account B while A is active (All Inboxes) and scheduled for
 * 9:00, held for Undo, or retrying after a blip lives in B's outbox; reading
 * only the active account's outbox, nothing sent it at 9:00 — and after a
 * restart B's sending server was never connected at all. Now B's due mail
 * wakes the timer, and B's sending connection is opened here from B's OWN
 * saved settings and saved password or sign-in (connectSendingFn).
 */

import {
  accountLogLabel,
  errorDiagnostic,
  failureCause,
  gotNoAnswer,
  isNoConnectionError,
  SendQueue,
  nextDrainDelayMs,
  type SendFn,
  type AppendSentFn,
  type IEmailStorage,
  type SendEmailOptions,
  createLogger,
} from '@sarvinbox/core';
import { net } from 'electron';

import { getStorage, getSmtpClient, getStorageFor, getSmtpClientFor, getMainWindow, getAccountIdForStorage, getAllAccountRuntimes, getCurrentAccountId, sendToWindow } from '../shared';

import { notifySendGivenUp, notifySendMaybeSent, notifySendPartlyRefused } from './outbox-notice';

const logger = createLogger('outbox-service');

/**
 * Tell the renderer the outbox changed (enqueue / sent / failed / drained) so
 * the sidebar badge and Outbox tab update instantly instead of via polling.
 *
 * A change to the outbox is also exactly when the next due time can move
 * (a send scheduled, rescheduled, cancelled or drained), so the wake-up timer
 * is re-armed from the same point — there is no mutation site that pokes the
 * renderer and forgets the clock.
 */
export function notifyOutboxChanged(): void {
  tellWindow();
  armOutboxWakeup();
}

/** The window only: for a send that starts, which moves no due time. */
function tellWindow(): void {
  try { getMainWindow()?.webContents.send('outbox:changed'); } catch { /* window gone */ }
}

const OUTBOX_DRAIN_INTERVAL_MS = 60_000;
/** The longest wait between two background attempts to connect one account's sending. */
const CONNECT_RETRY_MAX_MS = 15 * 60_000;

let drainTimer: NodeJS.Timeout | null = null;
/** The network was down when the periodic drain last looked. */
let wasOffline = false;
let wakeupTimer: NodeJS.Timeout | null = null;

/** One open account's outbox: whose it is, and its database. */
export interface OpenOutbox {
  /** The account, or null for the start-up slot before any account is active. */
  accountId: string | null;
  storage: IEmailStorage;
}

/**
 * Every outbox open right now, each database once: the active account's first,
 * then every other account whose runtime is open. An account whose runtime is
 * not open has no database open to read, and none is opened from here.
 */
export function openOutboxes(): OpenOutbox[] {
  const seen = new Set<object>();
  const list: OpenOutbox[] = [];
  const add = (accountId: string | null, storage: object | null | undefined): void => {
    if (!storage || seen.has(storage)) return;
    seen.add(storage);
    list.push({ accountId, storage: storage as unknown as IEmailStorage });
  };
  const active = getStorage();
  add(active ? getAccountIdForStorage(active) : null, active);
  for (const [accountId, runtime] of getAllAccountRuntimes()) add(accountId, runtime.storage);
  return list;
}

/** The window was closed: a message it was still sending is told of through the system from now on. */
export function noteOutboxWindowGone(): void {
  for (const { storage } of openOutboxes()) queuesByStorage.get(storage)?.windowGone();
}

/** Whether `accountId`'s sending connection is up (null: the start-up slot's). */
export function isSendingConnected(accountId: string | null): boolean {
  return (accountId ? getSmtpClientFor(accountId) : getSmtpClient())?.isConnected() ?? false;
}

/**
 * Drain every open outbox in the background and, if anything actually moved,
 * tell the renderer at once — a timed drain that sends the mail but leaves the
 * Outbox showing "Scheduled" until the next 30s poll looks exactly like a
 * schedule that didn't fire. Accounts drain side by side, so one slow server
 * does not hold back another account's 9:00 send. Never throws: this runs from
 * a timer with no caller to catch it.
 */
async function drainInBackground(reason: string): Promise<void> {
  const moved = await Promise.all(openOutboxes().map(async (outbox) => {
    try {
      const result = await drainOutboxOf(outbox);
      return result.sent + result.queued + result.failed > 0;
    } catch (e) {
      logger.error(`[Outbox] ${reason} drain of ${accountLogLabel(outbox.accountId)} failed:`, errorDiagnostic(e));
      return false;
    }
  }));
  if (moved.some(Boolean)) notifyOutboxChanged();
  else armOutboxWakeup();
}

/** The backstop's pass. After the network was down, sends that waited for it go first. */
async function drainPeriodically(): Promise<void> {
  // The link's state, a hint only: it decides when waiting sends are tried
  // early, never that a send is not tried.
  const offline = net?.isOnline?.() === false; // no such API in a headless run
  const back = wasOffline && !offline;
  wasOffline = offline;
  if (back) await Promise.all(openOutboxes().map((outbox) => outboxQueueFor(outbox.storage).wakeUnreached()));
  await drainInBackground('Periodic');
}

/**
 * Arm a single timer for the earliest moment ANY open outbox has work — the
 * delivery time of the soonest scheduled send, or the soonest retry backoff,
 * whichever account it belongs to. Replaces any timer already armed, so the
 * nearest due time always wins.
 *
 * Fire-and-forget: reading the rows can fail (storage swapping during an account
 * switch); an outbox that cannot be read is left to the periodic backstop.
 */
export function armOutboxWakeup(): void {
  const outboxes = openOutboxes();
  if (outboxes.length === 0 || !sendFnRef) return;
  void (async () => {
    let delayMs = OUTBOX_DRAIN_INTERVAL_MS;
    let read = false;
    for (const { accountId, storage } of outboxes) {
      try {
        const sends = await storage.getAllSends();
        delayMs = Math.min(delayMs, nextDrainDelayMs(sends, Date.now(), {
          maxDelayMs: OUTBOX_DRAIN_INTERVAL_MS,
        }));
        read = true;
      } catch (e) {
        logger.warn(`[Outbox] Could not read the sends of ${accountLogLabel(accountId)} to arm the drain timer (${failureCause(e)})`);
      }
    }
    if (!read) return; // the periodic backstop still runs
    if (wakeupTimer) clearTimeout(wakeupTimer);
    wakeupTimer = null;
    // Nothing sooner than the backstop would fire anyway — arming here too would
    // just drain the same rows twice at the same moment.
    if (delayMs >= OUTBOX_DRAIN_INTERVAL_MS) return;
    wakeupTimer = setTimeout(() => { wakeupTimer = null; void drainInBackground('Scheduled'); }, delayMs);
    wakeupTimer.unref?.();
  })();
}

// ===== One outbox queue per account database ================================
// A SendQueue's drain lock (`processing`) and its in-flight set only protect
// the rows of the outbox it drains, so there is exactly ONE queue per account
// database, for the life of the process, and it is never re-pointed:
//   * the active account's queue IS that account's queue — getOutboxQueue()
//     and getOutboxQueueForAccount(activeId) return the same instance, whether
//     the caller is the periodic drain, a send, the calendar RSVP or a reconnect;
//   * an account switch selects the other account's queue instead of moving
//     one queue (and whatever it was in the middle of) to another database.
// Keyed by the storage object, not the account id: the pre-account start-up
// slot's database becomes the primary account's when it is claimed, and an
// id can be canonicalised — both are still the one database, so still the one
// queue. Weak, so a closed account's queue goes with its storage. Two queues on
// one database used to drain it concurrently, each with its own lock, and send
// a message twice; the rows' atomic claim (SendQueue.claim) is the second line.
const queuesByStorage = new WeakMap<object, SendQueue>();

/**
 * The one queue of `storage`'s outbox, wired to the account that owns that
 * database NOW (`getAccountIdForStorage`, read at send time): its sends are
 * tagged with that account so they leave through its SMTP client and land in
 * its Sent folder, whichever account is active by then.
 */
function outboxQueueFor(storage: object): SendQueue {
  let q = queuesByStorage.get(storage);
  if (!q) {
    q = new SendQueue();
    queuesByStorage.set(storage, q);
  }
  if (sendFnRef) {
    const owner = () => getAccountIdForStorage(storage as Parameters<typeof getAccountIdForStorage>[0]);
    const tag = <T extends object>(opts: T): T => {
      const accountId = owner();
      return accountId ? { ...opts, accountId } : opts;
    };
    q.initialize({
      storage: storage as unknown as IEmailStorage,
      sendFn: (opts, hooks) => sendFnRef!(tag(opts), hooks),
      appendSentFn: appendSentFnRef ? (raw, mid, opts) => appendSentFnRef!(raw, mid, tag(opts)) : undefined,
      isConnected: () => isSendingConnected(owner()),
      onGivenUp: notifySendGivenUp,
      onPartlyRefused: notifySendPartlyRefused,
      onMaybeSent: notifySendMaybeSent,
      onAttemptStarted: tellWindow,
      newMessageId: nameMessageRef ? (opts) => nameMessageRef!(tag(opts)) : undefined,
    });
  }
  return q;
}

/**
 * The ACTIVE account's outbox queue — the same instance as that account's
 * `getOutboxQueueForAccount`. Always safe to call: with no storage yet it is a
 * throwaway, unwired queue, and enqueueAndSend throws until initOutbox has
 * wired the send path.
 */
export function getOutboxQueue(): SendQueue {
  const storage = getStorage();
  return storage ? outboxQueueFor(storage) : new SendQueue();
}

/**
 * Wire the outbox to storage + the SMTP client, recover any persisted sends,
 * and start the periodic drain. `sendFn` is injected (sendEmailFromMain) so this
 * module never imports the SMTP handlers back.
 */
// The injected send function, given to every account's queue as it is wired.
let sendFnRef: SendFn | null = null;
// The injected naming of a message put in the Outbox: its Message-ID, from the address it is sent as.
let nameMessageRef: ((options: SendEmailOptions) => string) | null = null;
// The injected durable Sent-folder APPEND (uploads the Sent copy after SMTP
// accepts a message). Kept alongside sendFn so both the active and per-account
// queues get it. Resolves its target account from the payload's accountId.
let appendSentFnRef: AppendSentFn | null = null;

/**
 * Opens a named account's sending connection from that account's OWN saved
 * settings and saved password or sign-in — never another account's
 * (smtp-handlers' connectSavedSendingAccount, injected to avoid an import
 * cycle). Resolves true once connected, false when the account has no sending
 * set up; throws when connecting failed.
 */
export type ConnectSendingFn = (accountId: string) => Promise<boolean>;
let connectSendingRef: ConnectSendingFn | null = null;

/** The background connect of one account's sending: one attempt at a time, and a wait after a failure. */
interface ConnectState {
  failures: number;
  retryAt: number;
  attempt: Promise<void> | null;
  /** The server gave no answer at the last failure: that wait is for the network, not for a changed password. */
  silent: boolean;
}
// Keyed by the account's database, like its queue: it goes when the database does.
const connectStates = new WeakMap<object, ConnectState>();

/** 1, 2, 4, 8 … minutes after consecutive failures, never more than 15. */
function connectRetryDelayMs(failures: number): number {
  return Math.min(OUTBOX_DRAIN_INTERVAL_MS * 2 ** Math.max(0, failures - 1), CONNECT_RETRY_MAX_MS);
}

/** Whether a sending connection would move anything in this outbox now: a due send, or a Sent copy owed. */
async function hasDueWork(storage: IEmailStorage): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  if ((await storage.getDueSends(now)).length > 0) return true;
  return (await storage.getAppendPendingSends(now)).length > 0;
}

/**
 * Connect the sending server of an account whose outbox has mail due, so it
 * leaves on time. Also of the account on screen: the window connects that one
 * only when the account is opened or its incoming mail comes back, so after one
 * refused sign-in its mail waited until the app was started again. Nothing is
 * asked from here: an untrusted certificate stays a question for a connect the
 * user starts.
 *
 * One attempt per account at a time (a second caller waits on the first). After
 * a failure — a transient blip or a refused sign-in alike — the next attempt
 * waits 1, 2, 4 … 15 minutes, so a wrong saved password is not tried against
 * the server every minute; `force` (the user pressed Retry) skips the wait.
 * Never throws.
 */
async function connectSendingIfDue(accountId: string, storage: IEmailStorage, force: boolean): Promise<void> {
  if (!connectSendingRef) return;
  let state = connectStates.get(storage);
  if (isSendingConnected(accountId)) {
    // Whoever connected it (a new password in Settings): the failures before that no longer count.
    if (!state?.attempt) connectStates.delete(storage);
    return;
  }
  if (!state) {
    state = { failures: 0, retryAt: 0, attempt: null, silent: false };
    connectStates.set(storage, state);
  }
  if (state.attempt) return state.attempt;
  if (!force && Date.now() < state.retryAt) return;
  const connect = connectSendingRef;
  const tracked = state;
  const failed = (silent = false): number => {
    tracked.silent = silent;
    tracked.failures += 1;
    const wait = connectRetryDelayMs(tracked.failures);
    tracked.retryAt = Date.now() + wait;
    return wait;
  };
  tracked.attempt = (async () => {
    let due: boolean;
    try {
      due = await hasDueWork(storage);
    } catch (e) {
      logger.warn(`[Outbox] Could not read the outbox of ${accountLogLabel(accountId)} (${failureCause(e)})`);
      return;
    }
    if (!due) return;
    try {
      if (await connect(accountId)) {
        tracked.failures = 0;
        tracked.retryAt = 0;
        logger.info(`[Outbox] Connected sending for ${accountLogLabel(accountId)}: it has mail due`);
        // The window shows whether the account on screen can send.
        if (accountId === getCurrentAccountId()) sendToWindow('smtp:connected', { accountId });
      } else {
        const wait = failed();
        logger.info(`[Outbox] ${accountLogLabel(accountId)} has mail due but no sending set up; next look in ${Math.round(wait / 1000)}s`);
      }
    } catch (e) {
      const wait = failed(isNoConnectionError(e) || gotNoAnswer((e as { code?: string } | null)?.code));
      logger.warn(`[Outbox] Could not connect sending for ${accountLogLabel(accountId)} (${failureCause(e)}); next try in ${Math.round(wait / 1000)}s`);
    }
  })().finally(() => { tracked.attempt = null; });
  return tracked.attempt;
}

// Crash recovery (loadFromStorage) has been asked of these queues in this process.
const recoveredQueues = new WeakSet<SendQueue>();

/**
 * Drain one open outbox: its crash leftovers recovered once, its account's
 * sending connected first when it has mail due and is not connected, then
 * the queue's own drain, whose lock keeps it to one drain of that outbox at a
 * time — whoever else (a send, a reconnect, the calendar RSVP) is draining it.
 */
async function drainOutboxOf(outbox: OpenOutbox, force = false): Promise<{ sent: number; queued: number; failed: number }> {
  const queue = outboxQueueFor(outbox.storage);
  // Only a wired queue can recover; an unwired one (before initOutbox) is asked again later.
  if (queue.isInitialized() && !recoveredQueues.has(queue)) {
    recoveredQueues.add(queue);
    await queue.loadFromStorage();
  }
  if (outbox.accountId) await connectSendingIfDue(outbox.accountId, outbox.storage, force);
  return queue.processQueue();
}

/** Wire the CURRENT account's own outbox queue + drain it. */
function wireOutboxQueue(): void {
  const storage = getStorage();
  if (!storage || !sendFnRef) {
    logger.warn('[Outbox] wireOutboxQueue: storage or sendFn not ready — skipping');
    return;
  }
  const q = outboxQueueFor(storage);
  recoveredQueues.add(q);
  // Recover crashed/pending sends for this account, then attempt an initial drain.
  q.loadFromStorage()
    .then(() => q.processQueue())
    // Whatever is left after the startup drain — a send scheduled for this
    // afternoon, a backoff mid-flight — decides when we next wake.
    .then(() => armOutboxWakeup())
    .catch((e) => logger.error('[Outbox] Initial load/drain failed:', e));
}

/**
 * Make the now-active account's own queue the active outbox (and drain it).
 * Called after an account switch. No queue moves between databases: the one
 * the previous account used stays that account's, mid-send or not.
 */
export function rebindOutboxStorage(): void {
  wireOutboxQueue();
}

export function initOutbox(deps: { sendFn: SendFn; appendSentFn?: AppendSentFn; connectSendingFn?: ConnectSendingFn; nameMessageFn?: (options: SendEmailOptions) => string }): void {
  sendFnRef = deps.sendFn;
  nameMessageRef = deps.nameMessageFn ?? null;
  appendSentFnRef = deps.appendSentFn ?? null;
  connectSendingRef = deps.connectSendingFn ?? null;

  // The timer runs even with no mailbox open yet: on the first run after an
  // install the first account is added later, and its scheduled mail must leave
  // on time in that same session. A pass with nothing open does nothing.
  if (drainTimer) clearInterval(drainTimer);
  drainTimer = setInterval(() => { void drainPeriodically(); }, OUTBOX_DRAIN_INTERVAL_MS);
  // Don't keep the process alive just for the drain timer.
  drainTimer.unref?.();

  if (!getStorage()) {
    logger.info('[Outbox] Initialized with no mailbox open yet; its outbox is wired when it opens');
    return;
  }
  wireOutboxQueue();
  armOutboxWakeup();

  logger.info('[Outbox] Initialized');
}

/**
 * Send everything currently due, now that the active account's sending is
 * connected: the sends that waited for its server are due too. Safe to call
 * repeatedly (the queue guards against overlapping drains and no-ops when
 * disconnected).
 */
export async function drainOutbox(): Promise<{ sent: number; queued: number; failed: number }> {
  const queue = getOutboxQueue();
  await queue.wakeUnreached();
  const r = await queue.processQueue();
  notifyOutboxChanged();
  return r;
}

/**
 * Drain one account's outbox now because the user asked (Retry in the Outbox):
 * that account's sending is connected first when it is not, without the wait a
 * failed background connect imposes.
 */
export async function retryOutboxOf(outbox: OpenOutbox): Promise<{ sent: number; queued: number; failed: number }> {
  const result = await drainOutboxOf(outbox, true);
  notifyOutboxChanged();
  return result;
}

/**
 * Drain EVERY open outbox now — "Retry all" in the Outbox, which lists them
 * all — connecting their sending as {@link retryOutboxOf} does. One
 * account's failure is logged and does not stop the others. Tells the window once.
 */
export async function retryEveryOutbox(): Promise<{ sent: number; queued: number; failed: number }> {
  const total = { sent: 0, queued: 0, failed: 0 };
  await Promise.all(openOutboxes().map(async (outbox) => {
    try {
      const result = await drainOutboxOf(outbox, true);
      total.sent += result.sent;
      total.queued += result.queued;
      total.failed += result.failed;
    } catch (e) {
      logger.error(`[Outbox] Retry of ${accountLogLabel(outbox.accountId)}'s outbox failed:`, errorDiagnostic(e));
    }
  }));
  notifyOutboxChanged();
  return total;
}

// ===== Per-account outbox (cross-account send) ==============================
/**
 * The outbox queue of a named account: the one queue of its database (for the
 * active account, the very queue getOutboxQueue() returns — so the calendar
 * RSVP, a send-as and the periodic drain can never drain one outbox twice).
 *
 * Only an account whose runtime is open has one (`getStorageFor`), and a
 * runtime only opens for an account the registry lists (`ensureAccountRuntime`).
 * Any other id — one the window made up, a removed account — gets a throwaway
 * UNINITIALISED queue that refuses every call and is not remembered: queues are
 * kept by database, so naming ids cannot grow anything.
 */
export function getOutboxQueueForAccount(accountId: string): SendQueue {
  const storage = getStorageFor(accountId);
  return storage ? outboxQueueFor(storage) : new SendQueue();
}

/** Drain a specific account's outbox (e.g. right after its SMTP connects). */
export async function drainOutboxForAccount(accountId: string): Promise<void> {
  try {
    const q = getOutboxQueueForAccount(accountId);
    await q.loadFromStorage();
    await q.wakeUnreached();
    await q.processQueue();
    notifyOutboxChanged();
  } catch (e) {
    logger.error(`[Outbox] Per-account drain of ${accountLogLabel(accountId)} failed:`, errorDiagnostic(e));
  }
}

/**
 * An account's incoming mail is connected again, so its outgoing server can most
 * likely be reached too: send now what waited for it. Those messages used to wait
 * for their own next try, up to 15 minutes, beside a footer that said "Live".
 * The wait after a REFUSED sign-in stays: reading works, the password for sending
 * does not, and trying it at every reconnect locks accounts. Never throws.
 */
export async function wakeOutboxOf(accountId: string): Promise<void> {
  try {
    const outbox = openOutboxes().find((open) => open.accountId === accountId);
    if (!outbox) return;
    const state = connectStates.get(outbox.storage);
    await state?.attempt; // one begun while the server was away tells first how it ended
    if (state?.silent) state.retryAt = 0;
    await outboxQueueFor(outbox.storage).wakeUnreached();
    await drainOutboxOf(outbox);
    notifyOutboxChanged();
  } catch (e) {
    logger.error(`[Outbox] Drain of ${accountLogLabel(accountId)} after its reconnect failed:`, errorDiagnostic(e));
  }
}

/**
 * Stop the periodic drain (on app quit).
 */
export function stopOutbox(): void {
  if (drainTimer) {
    clearInterval(drainTimer);
    drainTimer = null;
  }
  if (wakeupTimer) {
    clearTimeout(wakeupTimer);
    wakeupTimer = null;
  }
}
