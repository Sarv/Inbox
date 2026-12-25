/**
 * What happens to the user's messages when a window closes or the app ends.
 * Two separate paths:
 *
 *   closing the window   the messages being written are kept (compose-journal),
 *                        and nothing else. On a Mac the app goes on running, so
 *                        the mail connections stay open and a send held for Undo
 *                        waits out its hold.
 *   ending the app       quit, Windows logging off, a restart for an update: the
 *                        messages being written are kept, sends held for Undo are
 *                        let go, and only then are the connections closed.
 *
 * Ending never takes longer than QUIT_LIMIT_MS, whatever hangs. The user is
 * asked a question only when the window said it could not keep a message, or that
 * typed text in Settings was not saved.
 */
import { randomUUID } from 'node:crypto';

import { accountLogLabel, createLogger, errorDiagnostic, isBeingSent, withTimeout } from '@sarvinbox/core';
import type { PendingSendRecord } from '@sarvinbox/core';
import { app, dialog, ipcMain } from 'electron';
import type { AutoUpdater, BrowserWindow } from 'electron';

import { UNSAVED_TEXT_QUESTION } from '../../src/config/unsaved-text-question';
import { getMainWindow } from '../shared';

import { getOutboxQueue, getOutboxQueueForAccount, isSendingConnected, openOutboxes } from './outbox-service';

const logger = createLogger('Shutdown');

/** The longest the window is waited for: it writes to a local database, so a healthy one answers in milliseconds. */
const KEEP_LIMIT_MS = 800;
/** Counted from the start of the quit, or once an update restart may go on: whatever is still being sent by then is sent at the next start. */
const SEND_UNTIL_MS = 2_000;
/** The whole quit, connections included. */
const QUIT_LIMIT_MS = 3_000;
/** The process ends then, even if a step blocked the ones above. */
const FORCE_EXIT_MS = 3_500;
const SEND_CHECK_MS = 100;

/**
 * 'refused': a message could not be kept. 'typed': messages are kept, and a form in
 * Settings holds text that was not saved. 'no-answer': the window is gone, crashed
 * or hung. The journal has what it wrote at its last pause.
 */
type Kept = 'kept' | 'refused' | 'typed' | 'no-answer';

const waitingForWindow = new Map<string, (kept: Kept) => void>();

/** A quit is running. */
let quitting = false;
/** The app is certain to end: nothing holds a window back any more. */
let leaving = false;
/** Nobody can answer a question now: the system is logging off, or a signal ended the app. */
const noQuestions = new AbortController();

export function registerShutdownHandlers(): void {
  ipcMain.handle('composeJournal:keptNow', (_event, requestId: unknown, kept: unknown) => {
    waitingForWindow.get(String(requestId))?.(kept === 'typed' ? 'typed' : kept === true ? 'kept' : 'refused');
  });
}

/** Have the window keep every message being written, now. */
async function keepOpenMessages(): Promise<Kept> {
  const window = getMainWindow();
  if (!window || window.isDestroyed()) return 'kept';
  const requestId = randomUUID();
  try {
    const answer = new Promise<Kept>((resolve) => { waitingForWindow.set(requestId, resolve); });
    window.webContents.send('composeJournal:keepNow', requestId);
    return await withTimeout(answer, KEEP_LIMIT_MS, 'The window did not answer');
  } catch (error) {
    logger.warn('Closing without the window having confirmed that open messages are kept:', errorDiagnostic(error));
    return 'no-answer';
  } finally {
    waitingForWindow.delete(requestId);
  }
}

/** Whether going on takes away something the user wrote. */
const loses = (kept: Kept): kept is 'refused' | 'typed' => kept === 'refused' || kept === 'typed';

/** Whether to go on although that is lost. */
async function losesItAnyway(lost: 'refused' | 'typed', goOn: string): Promise<boolean> {
  const window = getMainWindow();
  if (!window || window.isDestroyed()) return true;
  const { signal } = noQuestions;
  const { response } = await dialog.showMessageBox(window, lost === 'typed' ? {
    type: 'warning',
    title: UNSAVED_TEXT_QUESTION.title,
    message: UNSAVED_TEXT_QUESTION.message,
    buttons: [UNSAVED_TEXT_QUESTION.stay, UNSAVED_TEXT_QUESTION.discard],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    signal,
  } : {
    type: 'warning',
    title: 'Message not saved',
    message: 'A message you are writing could not be saved.',
    detail: 'If you go on, what you wrote since it was last saved is lost.',
    buttons: ['Keep writing', goOn],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    signal,
  });
  return signal.aborted || response === 1;
}

/** The app ends now, whatever a message says. Closes a question that is still open. */
export function endWithoutAsking(): void {
  noQuestions.abort();
}

/**
 * A signal ends the app like a quit, with nothing asked: Ctrl+C or `kill`, a
 * session manager on Linux, the development server starting the app again.
 * `beforeQuit` runs first.
 *
 * Heard only once the app is ready. Chromium puts handlers of its own in place
 * between the end of main.js and `ready`, over any that are there by then, and
 * those only quit: a question then keeps the app, and a logout, waiting.
 */
export function endOnSignals(beforeQuit: () => void): void {
  void app.whenReady().then(() => {
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
      // Once: a second one ends the app on the spot.
      process.once(signal, () => {
        logger.info(`${signal} received: quitting`);
        beforeQuit();
        endWithoutAsking();
        app.quit();
      });
    }
  });
}

/**
 * Closing `window` first keeps the messages being written in it. Windows
 * logging off is told to the window, not to the app, so that is heard here too.
 */
export function keepMessagesWhenClosing(window: Pick<BrowserWindow, 'on' | 'close' | 'isDestroyed'>): void {
  // A new window: an update restart that never happened no longer counts.
  leaving = false;
  let mayClose = false;
  let deciding = false;

  window.on('close', (event) => {
    if (mayClose || leaving) return;
    event.preventDefault();
    if (deciding) return;
    deciding = true;
    void (async () => {
      const kept = await keepOpenMessages();
      if (loses(kept) && !noQuestions.signal.aborted && !(await losesItAnyway(kept, 'Close anyway'))) {
        deciding = false;
        return;
      }
      mayClose = true;
      if (!window.isDestroyed()) window.close();
    })().catch((error) => {
      logger.error('Closing the window went wrong; closing it now:', errorDiagnostic(error));
      mayClose = true;
      if (!window.isDestroyed()) window.close();
    });
  });

  // Windows asks first, and ends the session a moment later: start keeping now.
  window.on('query-session-end', () => { void keepOpenMessages(); });
  window.on('session-end', () => {
    logger.info('Windows is ending the session');
    endWithoutAsking();
    app.quit();
  });
}

/** An update restart closes the windows itself, before the app quits. They were asked already (prepareForUpdateRestart). */
export function watchForUpdateRestart(autoUpdater: Pick<AutoUpdater, 'on'>): void {
  autoUpdater.on('before-quit-for-update', () => { leaving = true; });
}

/** Everything of the user's that must be safe before an update restarts the app. False: the user chose to go on writing. */
export async function prepareForUpdateRestart(): Promise<boolean> {
  const kept = await keepOpenMessages();
  if (loses(kept) && !(await losesItAnyway(kept, 'Restart anyway'))) return false;
  await sendInTime(Date.now() + SEND_UNTIL_MS);
  return true;
}

/**
 * End the app and start it again. What is being written is asked about before the new
 * start is scheduled: Electron cannot take that back, and after a quit that the user
 * called off the app would open again by itself whenever it is next closed. False: the
 * user chose to go on writing. THROWS, ending nothing, when `relaunch` does.
 */
export async function restartInOrder(relaunch: () => void): Promise<boolean> {
  const kept = await keepOpenMessages();
  if (loses(kept) && !(await losesItAnyway(kept, 'Restart anyway'))) return false;
  relaunch();
  leaving = true; // asked already: the quit asks nothing again
  app.quit();
  return true;
}

/** Never tried. A try that did not reach the server is not counted (`retryCount` stays 0); it says so in `lastError`. */
const isUntried = (send: PendingSendRecord): boolean => send.status === 'pending' && send.retryCount === 0 && !send.lastError;

/** Waiting only for its Undo time: not scheduled by the user, and not waiting after a failed attempt. */
const isHeldForUndo = (send: PendingSendRecord): boolean =>
  isUntried(send) && !send.scheduledAt && (send.nextRetryAt ?? 0) * 1000 > Date.now();

/**
 * Let go of the sends held for Undo, in every open account, and wait until
 * they and whatever was already being sent are out, or `until`. A send that
 * does not make it stays in the Outbox for the next start.
 */
async function sendWhatIsHeld(until: number): Promise<void> {
  await Promise.all(openOutboxes().map(async ({ accountId, storage }) => {
    try {
      const held = new Set((await storage.getAllSends()).filter(isHeldForUndo).map((send) => send.id));
      for (const id of held) await storage.clearSendHold(id);
      if (held.size > 0) logger.info(`Sending ${held.size} message(s) of ${accountLogLabel(accountId)} that waited for Undo`);

      const queue = accountId ? getOutboxQueueForAccount(accountId) : getOutboxQueue();
      const underWay = async (): Promise<boolean> => (await storage.getAllSends()).some((send) =>
        isBeingSent(send) || (held.has(send.id) && isUntried(send)));
      while (Date.now() < until && isSendingConnected(accountId) && await underWay()) {
        // Does nothing while a drain is already running: that one is waited for.
        await queue.processQueue();
        await new Promise((resolve) => setTimeout(resolve, SEND_CHECK_MS));
      }
    } catch (error) {
      logger.warn(`Could not finish the Outbox of ${accountLogLabel(accountId)}; it goes on at the next start:`, errorDiagnostic(error));
    }
  }));
}

/**
 * `sendWhatIsHeld`, then `after`, and never later than `until`: the send that is
 * under way has no time limit of its own, and a mail server that does not
 * answer must not keep the app from ending.
 */
async function sendInTime(until: number, after?: () => Promise<void>): Promise<void> {
  await withTimeout(sendWhatIsHeld(until).then(after), until - Date.now(), 'Sending took too long')
    .catch((error) => logger.info('Ending while a message was still being sent; the Outbox goes on with it at the next start:', errorDiagnostic(error)));
}

export interface QuitSteps {
  /** The user had all local data erased: nothing of it is kept, sent or asked about. */
  erased: boolean;
  /** Runs once the app is certain to end. */
  begin(): void;
  /** The drafts of messages just sent are off the mail server too. */
  sentDraftsRemoved(): Promise<void>;
  /** Close the connections and everything that runs in the background. */
  disconnect(): Promise<void>;
  exit(): void;
}

/** End the app in order. Returns without ending it when the user chose to go on writing. */
export async function quitInOrder(steps: QuitSteps): Promise<void> {
  if (quitting) return;
  quitting = true;
  const forceExit = () => setTimeout(() => {
    logger.warn('force-exit watchdog fired: hard exit');
    steps.exit();
  }, FORCE_EXIT_MS);
  let start = Date.now();
  let watchdog = forceExit();

  const kept = steps.erased ? 'kept' : await keepOpenMessages();
  if (loses(kept) && !leaving && !noQuestions.signal.aborted) {
    // The clock stands still while the user is being asked.
    clearTimeout(watchdog);
    if (!(await losesItAnyway(kept, 'Quit anyway').catch(() => true))) {
      quitting = false;
      return;
    }
    start = Date.now();
    watchdog = forceExit();
  }

  leaving = true;
  const finish = async (): Promise<void> => {
    steps.begin();
    if (!steps.erased) await sendInTime(start + SEND_UNTIL_MS, () => steps.sentDraftsRemoved());
    await steps.disconnect();
  };
  await withTimeout(finish(), start + QUIT_LIMIT_MS - Date.now(), 'Quitting took too long')
    .catch((error) => logger.warn('Quitting without having closed everything:', errorDiagnostic(error)));
  steps.exit();
}
