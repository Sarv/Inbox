import { EventEmitter } from 'node:events';

import { FAILURE_CODES, getLogLevel, setLogLevel, setLogSink, UserFacingError } from '@sarvinbox/core';
import { describe, expect, it, vi } from 'vitest';

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { FAILURE_MESSAGES, IPC_GENERIC_FAILURE_MESSAGE } from '../../../../electron/utils/ipc-failure';
import { installIpcSenderGuard, isTrustedIpcSender, type IpcMainLike, type IpcSenderEvent } from '../../../../electron/utils/ipc-sender-guard';

/**
 * Every IPC listener only ever sees the app's own window (CASA L-1). What
 * breaks if this file fails: a second window, a frame given the preload
 * bridge, or a main frame that ended up on another page can call any of the
 * ~360 handlers — the credential vault, mailbox access, account removal — or
 * a refused synchronous message hangs its sender.
 *
 * Verified against real Electron 44 in a scratch harness (main frame trusted
 * before and after reload; a subframe with the bridge, a second window and a
 * navigated main frame refused; a refused sendSync returns null).
 */

const APP_URL = 'file:///Applications/Sarv%20Inbox.app/Contents/Resources/app.asar/dist/index.html';
const webContents = { id: 1 };
const window = { isDestroyed: () => false, webContents };
const mainFrame = { url: `${APP_URL}?t=1`, parent: null };
const appEvent = (): IpcSenderEvent => ({ sender: webContents, senderFrame: mainFrame });

describe('isTrustedIpcSender', () => {
  it('trusts the main window\'s top frame on the app URL (query and hash ignored)', () => {
    expect(isTrustedIpcSender(appEvent(), window, APP_URL)).toBe(true);
    expect(isTrustedIpcSender({ sender: webContents, senderFrame: { url: `${APP_URL}#x`, parent: null } }, window, APP_URL)).toBe(true);
  });

  // Each of these reaches every handler if trusted.
  it.each([
    ['another webContents (a second window)', { sender: { id: 2 }, senderFrame: mainFrame }],
    ['a subframe of the main window', { sender: webContents, senderFrame: { url: APP_URL, parent: mainFrame } }],
    ['the main frame on another local page', { sender: webContents, senderFrame: { url: 'file:///tmp/evil.html', parent: null } }],
    ['the main frame on a remote page', { sender: webContents, senderFrame: { url: 'https://evil.example/', parent: null } }],
    ['a destroyed frame', { sender: webContents, senderFrame: null }],
    ['a frame with no URL', { sender: webContents, senderFrame: { parent: null } }],
  ])('refuses %s', (_label, event) => {
    expect(isTrustedIpcSender(event, window, APP_URL)).toBe(false);
  });

  // Fails closed. Breaks: an early or odd event is let through.
  it('refuses with no main window, a destroyed one, no app URL yet, or anything that throws', () => {
    expect(isTrustedIpcSender(appEvent(), null, APP_URL)).toBe(false);
    expect(isTrustedIpcSender(appEvent(), { isDestroyed: () => true, webContents }, APP_URL)).toBe(false);
    expect(isTrustedIpcSender(appEvent(), window, null)).toBe(false);
    expect(isTrustedIpcSender(null, window, APP_URL)).toBe(false);
    const throwing = { sender: webContents, get senderFrame(): never { throw new Error('Render frame was disposed'); } };
    expect(isTrustedIpcSender(throwing, window, APP_URL)).toBe(false);
  });

  // Dev: the app is the dev server origin.
  it('matches the dev server by origin', () => {
    const devFrame = (url: string) => ({ sender: webContents, senderFrame: { url, parent: null } });
    expect(isTrustedIpcSender(devFrame('http://localhost:5173/?t=9'), window, 'http://localhost:5173')).toBe(true);
    expect(isTrustedIpcSender(devFrame('http://localhost:5173.evil.example/'), window, 'http://localhost:5173')).toBe(false);
  });
});

/** An ipcMain stand-in: handle() keeps the handler, the rest is EventEmitter. */
function fakeIpc() {
  const emitter = new EventEmitter();
  const handlers = new Map<string, (...a: unknown[]) => unknown>();
  const ipc = Object.assign(emitter, {
    handle: (channel: string, fn: (...a: unknown[]) => unknown) => { handlers.set(channel, fn); },
    handleOnce: (channel: string, fn: (...a: unknown[]) => unknown) => { handlers.set(channel, fn); },
  });
  return { ipc: ipc as unknown as IpcMainLike & EventEmitter, handlers };
}

function guarded(appUrl: string | null = APP_URL) {
  const { ipc, handlers } = fakeIpc();
  const onRefused = vi.fn();
  installIpcSenderGuard(ipc, { mainWindow: () => window, appUrl: () => appUrl, onRefused });
  return { ipc, handlers, onRefused };
}

const foreign = (): IpcSenderEvent => ({ sender: { id: 2 }, senderFrame: mainFrame });

describe('installIpcSenderGuard', () => {
  it('runs an invoke handler for the app and rejects anyone else, saying why', async () => {
    const { ipc, handlers, onRefused } = guarded();
    const handler = vi.fn(() => 'ok');
    ipc.handle('secureCreds:delete', handler);
    expect(handlers.get('secureCreds:delete')!(appEvent(), 'acct')).toBe('ok');
    expect(handler).toHaveBeenCalledWith(expect.anything(), 'acct');
    expect(() => handlers.get('secureCreds:delete')!(foreign(), 'acct')).toThrow('Refused IPC "secureCreds:delete": not from the app window');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(onRefused).toHaveBeenCalledWith('secureCreds:delete', mainFrame.url);
  });

  it('wraps handleOnce too', () => {
    const { ipc, handlers } = guarded();
    ipc.handleOnce('one', () => 'ok');
    expect(() => handlers.get('one')!(foreign())).toThrow('Refused IPC');
  });

  // send / sendSync listeners, Sentry's and log:forward included.
  it.each(['on', 'once', 'addListener', 'prependListener', 'prependOnceListener'] as const)(
    'drops a refused %s message, and answers a synchronous one with null instead of hanging it',
    (method) => {
      const { ipc } = guarded();
      const listener = vi.fn((event: { returnValue?: unknown }) => { event.returnValue = 'real'; });
      ipc[method]('appSettings:getAllSync', listener);
      const bad = foreign();
      ipc.emit('appSettings:getAllSync', bad);
      expect(listener).not.toHaveBeenCalled();
      expect(bad.returnValue).toBeNull();
      // The app's own message still arrives: a refused one never consumed a
      // once() listener, so a forged message can't swallow the real reply.
      const good = appEvent();
      ipc.emit('appSettings:getAllSync', good);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(good.returnValue).toBe('real');
    },
  );

  it('delivers a trusted message to an on() listener with its arguments', () => {
    const { ipc } = guarded();
    const listener = vi.fn();
    ipc.on('log:forward', listener);
    ipc.emit('log:forward', appEvent(), { text: 'hi' });
    expect(listener).toHaveBeenCalledWith(expect.anything(), { text: 'hi' });
  });

  // extension-ai-backend removes its per-request listener by reference.
  // Breaks: the wrapper stays registered and every later response is handled
  // by a stale request, which leaks listeners.
  it.each(['removeListener', 'off'] as const)('%s removes the wrapper registered for that listener and channel', (method) => {
    const { ipc } = guarded();
    const listener = vi.fn();
    ipc.on('ai:complete-response', listener);
    ipc.on('other', listener);
    ipc[method]('ai:complete-response', listener);
    expect(ipc.listenerCount('ai:complete-response')).toBe(0);
    expect(ipc.listenerCount('other')).toBe(1);
    // Removing a listener that was never wrapped still goes through.
    const plain = vi.fn();
    (EventEmitter.prototype.on as (c: string, l: unknown) => void).call(ipc, 'raw', plain);
    ipc[method]('raw', plain);
    expect(ipc.listenerCount('raw')).toBe(0);
  });

  // Until main has computed the app URL nothing is trusted.
  it('refuses everything while the app URL is unknown', () => {
    const { ipc, handlers } = guarded(null);
    ipc.handle('ping', () => 'ok');
    expect(() => handlers.get('ping')!(appEvent())).toThrow('Refused IPC');
  });

  // An attacker spamming a channel must not flood app.log.
  it('reports a refused channel once', () => {
    const { ipc, handlers, onRefused } = guarded();
    ipc.handle('ping', () => 'ok');
    for (let i = 0; i < 3; i++) expect(() => handlers.get('ping')!(foreign())).toThrow();
    expect(onRefused).toHaveBeenCalledTimes(1);
  });
});

/**
 * The handler safety net (CASA 6.2.1). Electron hands the window the message
 * of any exception that escapes an invoke handler. What breaks if this block
 * fails: a library error a handler did not catch (a server's reply, a file
 * path, a host) reaches the window as written again; or a sentence our code
 * wrote for the user is lost; or a working handler's answer is changed.
 */
describe('installIpcSenderGuard — the app\'s own page while its window closes', () => {
  /** One trusted call has come from the window's page; then the window goes. */
  function closing(gone: () => { isDestroyed(): boolean; webContents: unknown } | null) {
    const { ipc, handlers } = fakeIpc();
    const onRefused = vi.fn();
    let open = true;
    installIpcSenderGuard(ipc, { mainWindow: () => (open ? window : gone()), appUrl: () => APP_URL, onRefused });
    const handler = vi.fn(() => 'ok');
    ipc.handle('pipeline:getStatus', handler);
    const listener = vi.fn();
    ipc.on('log:forward', listener);
    const call = handlers.get('pipeline:getStatus')!;
    expect(call(appEvent())).toBe('ok');
    open = false;
    handler.mockClear();
    return { ipc, call, handler, listener, onRefused };
  }
  const destroyed = { isDestroyed: () => true, get webContents(): unknown { throw new Error('Object has been destroyed'); } };

  // The named regression: every quit wrote "Refused IPC … not from the app window" and
  // four unhandled errors to the log, as if someone had tried something.
  it.each([
    ['no window any more', () => null, mainFrame],
    ['a destroyed window', () => destroyed, mainFrame],
    ['a frame that is gone', () => null, null],
  ])('answers without running the handler, an exception or a warning: %s', (_what, gone, senderFrame) => {
    const { ipc, call, handler, listener, onRefused } = closing(gone);
    expect(call({ sender: webContents, senderFrame })).toEqual({ success: false, error: 'The window is closing.' });
    const sync = { sender: webContents, senderFrame, returnValue: undefined as unknown };
    ipc.emit('log:forward', sync, { text: 'bye' });
    expect(sync.returnValue).toBeNull();
    expect([handler.mock.calls, listener.mock.calls, onRefused.mock.calls]).toEqual([[], [], []]);
  });

  // Breaks (CASA L-1): anything that calls while the app closes is excused and unnoticed.
  it.each([
    ['a page the app never showed', () => null, { sender: { id: 2 }, senderFrame: mainFrame }],
    ['the window on another address', () => null, { sender: webContents, senderFrame: { url: 'https://evil.example/', parent: null } }],
    ['a frame inside the window', () => null, { sender: webContents, senderFrame: { url: APP_URL, parent: mainFrame } }],
    ['the open window without a frame', () => window, { sender: webContents, senderFrame: null }],
    ['a frame that cannot be read', () => null, { sender: webContents, senderFrame: { parent: null, get url(): string { throw new Error('disposed'); } } }],
    ['nobody at all', () => null, {}],
  ])('still refuses and reports %s', (_what, gone, event) => {
    const { call, handler, onRefused } = closing(gone);
    expect(() => call(event)).toThrow('Refused IPC "pipeline:getStatus": not from the app window');
    expect(handler).not.toHaveBeenCalled();
    expect(onRefused).toHaveBeenCalledTimes(1);
  });
});

describe('installIpcSenderGuard — what an escaped exception tells the window', () => {
  const SENTINEL = 'sentinel NO [ALERT] imap.private-host.test /Users/sentinel/Mail';
  const run = async (handler: (...a: unknown[]) => unknown): Promise<unknown> => {
    const { ipc, handlers } = guarded();
    ipc.handle('filters:list', handler);
    try {
      return await handlers.get('filters:list')!(appEvent());
    } catch (error) {
      return error;
    }
  };

  // A handler that works is untouched, sync or async.
  it('passes a value or a resolved promise through unchanged', async () => {
    const answer = { success: true, data: [1] };
    const { ipc, handlers } = guarded();
    ipc.handle('sync', () => answer);
    ipc.handle('async', async () => answer);
    expect(handlers.get('sync')!(appEvent())).toBe(answer);
    await expect(handlers.get('async')!(appEvent())).resolves.toBe(answer);
  });

  it.each([
    ['a thrown library error', () => { throw new Error(SENTINEL); }],
    ['a rejected promise', async () => { throw new Error(SENTINEL); }],
    ['a thrown string', () => { throw SENTINEL; }],
    ['a rejected non-Error', () => Promise.reject({ message: SENTINEL })],
  ])('replaces %s with the generic sentence', async (_label, handler) => {
    const caught = await run(handler);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe(IPC_GENERIC_FAILURE_MESSAGE);
  });

  // Some libraries hand back a thenable that is not a Promise.
  it('replaces a rejecting thenable too', async () => {
    const thenable = { then: (_ok: unknown, fail: (e: unknown) => void) => fail(new Error(SENTINEL)) };
    expect((await run(() => thenable) as Error).message).toBe(IPC_GENERIC_FAILURE_MESSAGE);
  });

  it('keeps a UserFacingError\'s own sentence, thrown or rejected', async () => {
    expect((await run(() => { throw new UserFacingError('Type the exact confirmation.'); }) as Error).message).toBe('Type the exact confirmation.');
    expect((await run(async () => { throw new UserFacingError('A sync is already running.', { code: FAILURE_CODES.ALREADY_IN_PROGRESS }); }) as Error).message)
      .toBe('A sync is already running.');
  });

  it('words a recognised failure with its fixed sentence', async () => {
    // Node's own shape: the code is in the message too (core's classifiers read both).
    const offline = Object.assign(new Error(`getaddrinfo ENOTFOUND ${SENTINEL}`), { code: 'ENOTFOUND' });
    expect((await run(async () => { throw offline; }) as Error).message).toBe(FAILURE_MESSAGES.NETWORK_UNREACHABLE);
  });

  // Breaks: the failure leaves no trace in app.log, is logged twice, or the
  // log line quotes the error.
  it('logs each escaped exception once, by channel, without its message', async () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      await run(async () => { throw Object.assign(new Error(SENTINEL), { code: 'SQLITE_ERROR' }); });
      expect(logs.lines).toHaveLength(1);
      expect(logs.lines[0]).toMatch(/^\[ERROR\] \[IPC\] filters:list failed /);
      expect(logs.lines[0]).toContain("code: 'SQLITE_ERROR'");
      expect(logs.containing('sentinel')).toEqual([]);
    } finally {
      logs.stop();
    }
  });

  // The refusal of an untrusted sender is unchanged: it never runs the
  // handler, so the net has nothing to replace.
  it('still refuses an untrusted sender with its own reason, without running the handler', async () => {
    const { ipc, handlers } = guarded();
    const handler = vi.fn(() => { throw new Error(SENTINEL); });
    ipc.handle('filters:list', handler);
    expect(() => handlers.get('filters:list')!(foreign())).toThrow('Refused IPC "filters:list": not from the app window');
    expect(handler).not.toHaveBeenCalled();
  });
});
