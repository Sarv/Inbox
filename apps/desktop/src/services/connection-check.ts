import { createLogger } from '@sarvinbox/core/logger';
import { FAILURE_CODES } from '@sarvinbox/core/user-facing-error';

import { isNotConnected } from '../components/connection-status';
import { NO_ACCOUNT_TO_CONNECT, NOTHING_FETCHED, showActionNotice } from '../store/action-notice';
import { isSecurityRefusal, isSignInRefused } from '../store/helpers';
import { settingsOnScreen } from '../store/settings-on-screen';
import type { EmailStore } from '../store/types';
import { answerCause } from '../utils/answer-cause';
import { browserSignInOf } from '../utils/background-security';

/**
 * Whether the account on screen is still connected, asked at the moments that
 * matter and answered by its own mail server, never by a third party.
 *
 * Sleep closes every connection (main does it, so the server's per-account
 * limit is not held by dead sockets), and only the window can open the active
 * one again. One failed try used to be the last: a laptop whose Wi-Fi was not
 * up yet, or a network that blocks google.com (which was asked first), stayed
 * disconnected until the user clicked something. Now a wake or a network change
 * is followed by several tries, and a slow regular check catches whatever was
 * missed, with one account as with many.
 *
 * Not decided here: whether a try may go out at all. Main holds back an account
 * at its server's connection limit, and a sign-in the server refused.
 */

const log = createLogger('ConnectionCheck');

/** When to try after a wake or a network change, counted from it. The first leaves DNS and Wi-Fi a moment to settle. */
export const RETRY_AT_MS: readonly number[] = [2_000, 5_000, 15_000, 60_000];
/** The regular "still connected?" check, and the pace of further tries after those. */
export const REGULAR_CHECK_MS = 2 * 60_000;
/** Focus and tab changes come in bursts: at most one check per this long. */
export const FOCUS_CHECK_INTERVAL_MS = 30_000;
const FOCUS_SETTLE_MS = 2_000;
/**
 * How long a drop lasts before it is shown. Outlasts a flapping server's own
 * recovery (a few seconds, up to about eight), so the status bar does not
 * switch between "Reconnecting…" and "Live"; a real outage shows right after.
 */
export const DROP_SHOWN_AFTER_MS = 8_000;

type State = Pick<EmailStore,
  'accounts' | 'deletingAccountIds' | 'needsReauth' | 'imapConfig' | 'activeAccountId' | 'connected' | 'connectionStatus' | 'idleActive' | 'syncing' | 'syncFailStreak' | 'connectionSecurityIssue'
  | 'connect' | 'startIdle' | 'ensureConnectionAndSync' | 'handleDisconnection' | 'handleReconnection' | 'setConnectionStatus' | 'runBackgroundSyncCycle'>;

export interface ConnectionCheckDeps {
  store: { getState(): State; setState(patch: Partial<EmailStore>): void };
  /** Read at each use: absent in a window without the preload bridge. */
  api(): typeof window.electronAPI | undefined;
  now?(): number;
}

/**
 * How one try ended. `refused`: only the user can fix it (their password, the
 * account's security). `failed` also when the user switched accounts meanwhile:
 * nothing was learned about the one now on screen.
 */
type Outcome = 'connected' | 'refused' | 'failed' | 'no-account';
type TryKind = 'automatic' | 'network-change' | 'manual';

export interface ConnectionCheck {
  /** Listen for the events that call for a check, and start the regular one. Returns the undo. */
  start(): () => void;
  /** The user's refresh: a real try now, its result on screen. Asked for again meanwhile, it is the same one. */
  refresh(): Promise<void>;
  /**
   * The connect at start-up failed: show why, and keep trying when it was the
   * network. `accountId`: the account on screen when that connect began.
   */
  startFailed(error: unknown, accountId: string | null): void;
  /**
   * Main reported a drop a while ago, with `accountId` on screen: show it,
   * unless the connection is back or another account is shown by now.
   */
  confirmDrop(reconnecting: boolean, accountId: string | null): Promise<void>;
  /**
   * Main reports a drop, or (`reconnecting`) that it is trying again: shown once
   * it has lasted DROP_SHOWN_AFTER_MS, counted from the first report.
   */
  dropped(reconnecting: boolean): void;
  /** Main got the connection back by itself. */
  recovered(): void;
  /**
   * The server refused the sign-in, or the connection for its security: said at
   * once, and it stays said. Main has stopped trying.
   */
  refused(why: Pick<Partial<EmailStore>, 'needsReauth' | 'connectionSecurityIssue' | 'connectionSecurityCode'>): void;
  /** An account that signs in through the browser has done so again: connect it now, not at its next turn. */
  signedInAgain(session: { provider: string; email: string }): void;
}

export function createConnectionCheck({ store, api, now = Date.now }: ConnectionCheckDeps): ConnectionCheck {
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let focusTimer: ReturnType<typeof setTimeout> | null = null;
  let suspended = false;
  let lastTryAt = -Infinity;
  /** The wake or network change being recovered from; a newer one replaces it. */
  let recovery: { since: number } | null = null;
  /** Tries run one after another: two at once would fight over one connection. */
  let running: Promise<unknown> = Promise.resolve();
  let tryRunning = false;
  /** The drop being waited out, the account it is about, and the newest thing said about it. */
  let drop: { timer: ReturnType<typeof setTimeout>; accountId: string | null; reconnecting: boolean } | null = null;
  /** The user's refresh that is waiting or running, and the account it is for. */
  let refreshing: { accountId: string | null; done: Promise<void> } | null = null;

  const cancel = (timer: ReturnType<typeof setTimeout> | null): null => {
    if (timer) clearTimeout(timer);
    return null;
  };

  /** Main's answer, or false when it cannot be asked. */
  const mainIsConnected = async (): Promise<boolean> => {
    try {
      const answer = await api()?.imap?.isConnected?.();
      return answer?.success === true && answer.data === true;
    } catch { return false; }
  };

  const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null | undefined)?.code;
  const isUnreachable = (error: unknown): boolean => !navigator.onLine || codeOf(error) === FAILURE_CODES.NETWORK_UNREACHABLE;

  /** Show why there is no connection. A refusal has said so itself (needsReauth, the security banner). */
  const showFailure = (error: unknown): void => {
    const code = codeOf(error);
    const unreachable = isUnreachable(error) || (code === FAILURE_CODES.NETWORK_TIMEOUT && recovery !== null);
    // No code: main did not try (it is holding this account back). What is shown stays.
    store.getState().handleDisconnection(unreachable ? true : code === undefined ? undefined : false);
  };

  const isRefusal = (error: unknown): boolean => isSignInRefused(error) || isSecurityRefusal(codeOf(error));

  async function tryOnce(kind: TryKind): Promise<Outcome> {
    const { imapConfig, activeAccountId } = store.getState();
    if (!imapConfig) return 'no-account';
    lastTryAt = now();
    const stillOnScreen = () => store.getState().activeAccountId === activeAccountId;
    try {
      // First the connection main has: alive, it is left alone; dead, main
      // replaces it. It answers "not connected" without a try when it has no
      // settings for the account (after a sleep) or is holding it back.
      const answer = await api()?.imap?.resetAndReconnect?.({
        ...(kind === 'network-change' ? { networkChanged: true } : {}),
        ...(kind === 'manual' ? { manual: true } : {}),
      });
      if (!stillOnScreen()) return 'failed';
      if (answer?.success === false) throw answer;
      if (answer?.data?.connected) {
        const state = store.getState();
        if (!state.connected || state.connectionStatus !== 'connected') state.handleReconnection();
        await store.getState().ensureConnectionAndSync();
        return 'connected';
      }
      if (answer?.data?.reconnecting) {
        // Main is at it, its next try seconds away: a connect from here would
        // take the place of those tries with a single one.
        if (store.getState().connectionStatus !== 'waiting') store.getState().setConnectionStatus('reconnecting');
        return 'failed';
      }
      await store.getState().connect(imapConfig, {
        ...(activeAccountId ? { accountId: activeAccountId } : {}),
        ...(kind === 'manual' ? {} : { automatic: true }),
      });
      return 'connected';
    } catch (error) {
      log.info(`no connection yet: ${answerCause(error)}`);
      if (!stillOnScreen()) return 'failed';
      if (isRefusal(error)) return 'refused';
      showFailure(error);
      return 'failed';
    }
  }

  const attempt = (kind: TryKind): Promise<Outcome> => {
    const next = running.then(async () => {
      tryRunning = true;
      try { return await tryOnce(kind); } finally { tryRunning = false; }
    });
    running = next.catch(() => undefined);
    return next;
  };

  const stopRecovery = (): void => {
    recovery = null;
    retryTimer = cancel(retryTimer);
  };

  /** Wait for the next moment to try, counted from the wake or network change. After the last, the regular check goes on. */
  function planRetry(): void {
    retryTimer = cancel(retryTimer);
    const current = recovery;
    if (!current) return;
    const elapsed = now() - current.since;
    const next = RETRY_AT_MS.find((at) => at > elapsed);
    if (next === undefined) {
      recovery = null;
      return;
    }
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void (async () => {
        const outcome = await attempt('network-change');
        if (recovery !== current) return; // a newer wake has its own plan
        if (outcome === 'failed') {
          planRetry();
          return;
        }
        recovery = null;
        // The network is back, so the other accounts can be reached too: not
        // only at their next turn.
        if (outcome === 'connected') void store.getState().runBackgroundSyncCycle();
      })();
    }, next - elapsed);
  }

  /** The computer woke up, was unlocked, or has a network again. */
  function networkChanged(reason: string): void {
    log.info(`${reason}: checking the connection`);
    suspended = false;
    focusTimer = cancel(focusTimer);
    if (!store.getState().imapConfig) return;
    recovery = { since: now() };
    planRetry();
  }

  function networkLost(reason: string): void {
    log.info(`${reason}: no connection until the network is back`);
    stopRecovery();
    focusTimer = cancel(focusTimer);
    if (store.getState().imapConfig) store.getState().handleDisconnection(true);
  }

  const onSuspend = (): void => {
    suspended = true;
    networkLost('sleep');
  };

  /**
   * "Offline" is the system's opinion, and a wrong one behind some VPNs and
   * virtual adapters: it is shown, and the regular check still tries the server.
   */
  const onOffline = (): void => networkLost('offline');

  /** Alt-tab and tab changes: only when the connection is not already proven alive by its push. */
  const onFocus = (): void => {
    suspended = false;
    const { connected, idleActive, imapConfig } = store.getState();
    if (!imapConfig || (connected && idleActive) || focusTimer || now() - lastTryAt < FOCUS_CHECK_INTERVAL_MS) return;
    focusTimer = setTimeout(() => {
      focusTimer = null;
      void attempt('automatic');
    }, FOCUS_SETTLE_MS);
  };
  const onVisibility = (): void => { if (document.visibilityState === 'visible') onFocus(); };

  /** The regular check: also the one that asks again after main's pause for a refused sign-in has passed. */
  async function regularCheck(): Promise<void> {
    if (suspended || recovery || tryRunning) return;
    const { imapConfig, activeAccountId, syncing, connectionSecurityIssue } = store.getState();
    // A connection refused for its security needs a changed setting, not another try.
    if (!imapConfig || syncing || connectionSecurityIssue) return;
    if (!await mainIsConnected()) {
      await attempt('automatic');
      return;
    }
    const state = store.getState();
    if (state.activeAccountId !== activeAccountId || suspended || tryRunning) return;
    if (!state.connected || isNotConnected(state.connectionStatus)) {
      log.info('main is connected and the window did not know: showing it');
      state.handleReconnection();
      await store.getState().ensureConnectionAndSync();
    } else if (!state.idleActive) {
      // Connected, but nothing announces new mail: fetch it, and ask for the push again.
      await state.ensureConnectionAndSync();
      if (store.getState().connected && !store.getState().idleActive) await store.getState().startIdle('INBOX');
    }
  }

  /**
   * One refresh at a time for an account. A held Cmd/Ctrl+R sends a key event
   * every 30 ms and an impatient user presses again: each used to queue one more
   * full try, and so one more sign-in with a password the server may be refusing,
   * which is what locks a mailbox.
   */
  function refresh(): Promise<void> {
    const accountId = store.getState().activeAccountId;
    if (refreshing && refreshing.accountId === accountId) return refreshing.done;
    const done: Promise<void> = runRefresh().finally(() => { if (refreshing?.done === done) refreshing = null; });
    refreshing = { accountId, done };
    return done;
  }

  async function runRefresh(): Promise<void> {
    suspended = false;
    stopRecovery();
    focusTimer = cancel(focusTimer);
    const state = store.getState();
    const imapConfig = settingsOnScreen(state);
    if (!imapConfig) {
      showActionNotice(NO_ACCOUNT_TO_CONNECT);
      return;
    }
    if (!state.imapConfig) store.setState({ imapConfig });
    const { activeAccountId } = state;
    log.info('manual refresh');
    if (isNotConnected(state.connectionStatus)) state.setConnectionStatus('reconnecting');
    const failures = state.syncFailStreak;
    const outcome = await attempt('manual');
    // One failed sync stays quiet when the app started it; the user asked for this one.
    if (outcome === 'connected' && store.getState().syncFailStreak > failures) store.setState({ syncTrouble: true });
    // Refused says so itself (the banner asks what to change); a server that could not be reached did not.
    const after = store.getState();
    if (outcome === 'failed' && after.activeAccountId === activeAccountId && !after.connected) showActionNotice(NOTHING_FETCHED);
  }

  const forgetDrop = (): void => {
    if (drop) clearTimeout(drop.timer);
    drop = null;
  };

  async function confirmDrop(reconnecting: boolean, accountId: string | null): Promise<void> {
    const onScreen = () => store.getState().activeAccountId === accountId;
    if (!onScreen() || await mainIsConnected() || !onScreen()) return;
    const state = store.getState();
    // Refused: nothing is being tried, and the bar says what the user can do.
    if (state.needsReauth || state.connectionSecurityIssue) return;
    if (!reconnecting) state.handleDisconnection();
    else if (state.connectionStatus !== 'waiting') state.setConnectionStatus('reconnecting');
  }

  return {
    refresh,
    confirmDrop,

    dropped(reconnecting) {
      const { activeAccountId: accountId } = store.getState();
      if (drop && drop.accountId === accountId) {
        // Each failed try reports again. Counted from the last one, the bar said
        // "Live" for as long as the tries came closer together than the wait.
        drop.reconnecting = reconnecting;
        return;
      }
      forgetDrop();
      const timer = setTimeout(() => {
        const due = drop;
        drop = null;
        // The drop is the account's it was reported for, not of one opened since.
        if (due) void confirmDrop(due.reconnecting, due.accountId);
      }, DROP_SHOWN_AFTER_MS);
      drop = { timer, accountId, reconnecting };
    },

    recovered() {
      forgetDrop();
      const { connected, connectionStatus } = store.getState();
      store.getState().handleReconnection();
      // It was down long enough to be shown, or since the start: fetch what came
      // meanwhile. After a blip main's own catch-up is enough.
      if (!connected || connectionStatus !== 'connected') void store.getState().ensureConnectionAndSync();
    },

    refused(why) {
      forgetDrop();
      stopRecovery();
      store.getState().handleDisconnection(false);
      store.setState(why);
    },

    startFailed(error, accountId) {
      // The user opened another account while that connect was failing: it says
      // nothing about the one now on screen, which has a connect of its own.
      if (store.getState().activeAccountId !== accountId || isRefusal(error)) return;
      showFailure(error);
      if (isUnreachable(error)) networkChanged('start-up');
    },

    signedInAgain({ provider, email }) {
      const { accounts, activeAccountId, deletingAccountIds, needsReauth, runBackgroundSyncCycle } = store.getState();
      const account = accounts.find((a) => browserSignInOf(a) === provider && a.email.toLowerCase() === email.toLowerCase());
      if (!account || deletingAccountIds.includes(account.id)) return; // removing it ends its session too
      if (account.id !== activeAccountId) {
        void runBackgroundSyncCycle();
        return;
      }
      if (!needsReauth) return;
      store.setState({ needsReauth: false });
      void attempt('manual');
    },

    start() {
      const onResume = () => networkChanged('resume');
      const onUnlock = () => networkChanged('unlock');
      // A dark wake can bring the network up without the user: wait for them.
      const onOnline = () => { if (!suspended) networkChanged('online'); };
      const onKeyDown = (event: KeyboardEvent) => {
        if (!(event.metaKey || event.ctrlKey) || event.key !== 'r') return;
        event.preventDefault();
        if (!event.repeat) void refresh(); // held down: still the one request
      };
      window.addEventListener('focus', onFocus);
      document.addEventListener('visibilitychange', onVisibility);
      document.addEventListener('keydown', onKeyDown);
      window.addEventListener('online', onOnline);
      window.addEventListener('offline', onOffline);
      const system = api()?.system;
      system?.onSuspend?.(onSuspend);
      system?.onResume?.(onResume);
      system?.onUnlock?.(onUnlock);
      const regular = setInterval(() => { void regularCheck(); }, REGULAR_CHECK_MS);

      return () => {
        clearInterval(regular);
        stopRecovery();
        forgetDrop();
        focusTimer = cancel(focusTimer);
        window.removeEventListener('focus', onFocus);
        document.removeEventListener('visibilitychange', onVisibility);
        document.removeEventListener('keydown', onKeyDown);
        window.removeEventListener('online', onOnline);
        window.removeEventListener('offline', onOffline);
        system?.removeAllListeners?.();
      };
    },
  };
}
