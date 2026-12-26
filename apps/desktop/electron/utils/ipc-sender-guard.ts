/**
 * Every IPC message must come from the app itself: the main window's top-level
 * frame, showing the app's own URL (CASA L-1).
 *
 * The preload bridge runs only in the main frame of the one window (no
 * `nodeIntegrationInSubFrames`), so the email body, the print frame and the
 * extension panels cannot reach `ipcRenderer` today. That is a property of how
 * the window happens to be configured, not something any of the ~360 handlers
 * checks: only a handful compared the sender. A future second window with the
 * preload, a frame given the bridge, or a main frame that ends up on another
 * page would otherwise reach every handler — mailbox access, the credential
 * vault, account removal. So the check is installed once, around `ipcMain`
 * itself, before anything registers: every `handle` and `on` listener, the
 * Sentry SDK's included, only ever sees trusted senders.
 *
 * Fails closed: until the app URL is known, with no main window, with a
 * destroyed frame, or when anything throws while deciding, the sender is not
 * trusted.
 *
 * One refusal is ordinary: a call the app's own page made just before its window
 * closed. It is not carried out either, but it is answered without an exception,
 * which Electron would print as an error at every such quit, and not logged.
 *
 * The same wrapper is the safety net for what a handler's failure says (CASA
 * 6.2.1): Electron hands the window the MESSAGE of any exception that escapes
 * an `ipcMain.handle` listener, and a library's message can quote a server's
 * reply, a file path or a host. So an escaped exception reaches the window
 * only as `publicErrorMessage` (a UserFacingError's own sentence, a fixed
 * sentence for a recognised failure, or {@link IPC_GENERIC_FAILURE_MESSAGE}),
 * and is logged once with its class and code, never its message.
 */
import { IPC_GENERIC_FAILURE_MESSAGE, logIpcFailure, publicErrorMessage } from './ipc-failure';
import { isAppUrl } from './navigation-policy';

/** The parts of an IPC event the decision reads. */
export interface IpcSenderEvent {
  sender?: unknown;
  senderFrame?: { url?: unknown; parent?: unknown } | null;
  returnValue?: unknown;
}

/** The parts of the main window the decision reads. */
export interface MainWindowLike {
  isDestroyed(): boolean;
  webContents: unknown;
}

/**
 * Whether `event` comes from the app: the main window's webContents, its
 * top-level frame (`parent === null`), on the app URL.
 */
export function isTrustedIpcSender(
  event: IpcSenderEvent | null | undefined,
  mainWindow: MainWindowLike | null | undefined,
  appUrl: string | null | undefined,
): boolean {
  try {
    if (!event || !mainWindow || !appUrl || mainWindow.isDestroyed()) return false;
    if (event.sender !== mainWindow.webContents) return false;
    const frame = event.senderFrame;
    if (!frame || frame.parent !== null) return false;
    return typeof frame.url === 'string' && isAppUrl(frame.url, appUrl);
  } catch {
    return false;
  }
}

type Listener = (event: IpcSenderEvent, ...args: unknown[]) => unknown;

/** The `ipcMain` surface the guard wraps. */
export interface IpcMainLike {
  handle(channel: string, listener: Listener): void;
  handleOnce(channel: string, listener: Listener): void;
  on(channel: string, listener: Listener): unknown;
  once(channel: string, listener: Listener): unknown;
  addListener(channel: string, listener: Listener): unknown;
  prependListener(channel: string, listener: Listener): unknown;
  prependOnceListener(channel: string, listener: Listener): unknown;
  removeListener(channel: string, listener: Listener): unknown;
  off(channel: string, listener: Listener): unknown;
}

export interface IpcSenderGuardDeps {
  mainWindow(): MainWindowLike | null;
  /** The app URL (navigation-policy's): null until main has computed it. */
  appUrl(): string | null;
  /** Told about a refused message (once per channel). */
  onRefused?(channel: string, url: string): void;
}

const LISTENER_METHODS = ['on', 'once', 'addListener', 'prependListener', 'prependOnceListener'] as const;
const REMOVE_METHODS = ['removeListener', 'off'] as const;

/**
 * The exception the window gets for one a handler threw: a new Error whose
 * message is safe to show (Electron passes only the message on). Logged here,
 * once, by channel.
 */
function windowSafeError(channel: string, error: unknown): Error {
  logIpcFailure(channel, error);
  return new Error(publicErrorMessage(error, IPC_GENERIC_FAILURE_MESSAGE));
}

/** The answer to a call from the app's own page that is closing. Nobody is left to read it. */
const CLOSING_ANSWER = { success: false, error: 'The window is closing.' };

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === 'object' || typeof value === 'function') && value !== null
  && typeof (value as { then?: unknown }).then === 'function';

/**
 * Run an invoke handler; a value or a resolved promise passes through as it
 * is, an exception (thrown or rejected) is replaced by {@link windowSafeError}.
 */
function answerSafely(channel: string, run: () => unknown): unknown {
  let result: unknown;
  try {
    result = run();
  } catch (error) {
    throw windowSafeError(channel, error);
  }
  if (!isThenable(result)) return result;
  return Promise.resolve(result).catch((error: unknown) => {
    throw windowSafeError(channel, error);
  });
}

/**
 * Wrap `ipc`'s registration methods so every listener registered from now on
 * is only called for a trusted sender. A refused `invoke` rejects (one from the
 * app's own closing window gets a plain refusal); a refused
 * `send` is dropped; a refused `sendSync` gets `null` back instead of hanging
 * its sender. An invoke handler's own exception reaches the window only as a
 * safe sentence (see the header). Call once, before anything registers a
 * listener.
 */
export function installIpcSenderGuard(ipc: IpcMainLike, deps: IpcSenderGuardDeps): void {
  const refusedChannels = new Set<string>();
  /** The windows (their webContents) that a trusted call has come from. */
  const appPages = new WeakSet<object>();

  /** A call of the app's own page whose window is gone by now. Never a page at another address, nor a frame inside it. */
  const isLateCall = (event: IpcSenderEvent): boolean => {
    try {
      if (!event?.sender || !appPages.has(event.sender as object)) return false;
      const window = deps.mainWindow();
      if (window && !window.isDestroyed() && window.webContents === event.sender) return false;
      const frame = event.senderFrame;
      const appUrl = deps.appUrl();
      return !frame || (frame.parent === null && typeof frame.url === 'string' && !!appUrl && isAppUrl(frame.url, appUrl));
    } catch {
      return false;
    }
  };

  const trusted = (channel: string, event: IpcSenderEvent): boolean => {
    if (isTrustedIpcSender(event, deps.mainWindow(), deps.appUrl())) {
      appPages.add(event.sender as object);
      return true;
    }
    if (isLateCall(event)) return false;
    if (!refusedChannels.has(channel)) {
      refusedChannels.add(channel);
      let url = '(no frame)';
      try { if (typeof event?.senderFrame?.url === 'string') url = event.senderFrame.url; } catch { /* destroyed frame */ }
      deps.onRefused?.(channel, url);
    }
    return false;
  };

  // removeListener must find the wrapper it registered for (listener, channel).
  const wrappers = new WeakMap<Listener, Map<string, Listener>>();
  const wrapperFor = (channel: string, listener: Listener): Listener => {
    let byChannel = wrappers.get(listener);
    if (!byChannel) wrappers.set(listener, (byChannel = new Map()));
    let wrapped = byChannel.get(channel);
    if (!wrapped) {
      wrapped = (event, ...args) => {
        if (trusted(channel, event)) return listener(event, ...args);
        // A synchronous sender blocks until it gets a value.
        try { event.returnValue = null; } catch { /* not a sync message */ }
        return undefined;
      };
      byChannel.set(channel, wrapped);
    }
    return wrapped;
  };

  for (const method of ['handle', 'handleOnce'] as const) {
    const original = ipc[method].bind(ipc);
    ipc[method] = (channel: string, listener: Listener) => original(channel, (event, ...args) => {
      if (!trusted(channel, event)) {
        if (isLateCall(event)) return CLOSING_ANSWER;
        throw new Error(`Refused IPC "${channel}": not from the app window`);
      }
      return answerSafely(channel, () => listener(event, ...args));
    });
  }
  for (const method of LISTENER_METHODS) {
    const original = ipc[method].bind(ipc);
    ipc[method] = (channel: string, listener: Listener) => original(channel, wrapperFor(channel, listener));
  }
  for (const method of REMOVE_METHODS) {
    const original = ipc[method].bind(ipc);
    ipc[method] = (channel: string, listener: Listener) =>
      original(channel, wrappers.get(listener)?.get(channel) ?? listener);
  }
}
