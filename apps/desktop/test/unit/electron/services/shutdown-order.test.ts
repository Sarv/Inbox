import type { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SEND_MAYBE_SENT_MESSAGE, type SendFn, type SendHooks } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openTestAccount, type TestAccount } from '../../../helpers/account-storage';
import { electronEventSource } from '../../../helpers/electron-event-source';

/**
 * What happens to the user's messages when the window closes or the app ends.
 * The real outbox service, send queue and database; the window, the questions
 * and the mail servers are stand-ins. What breaks if a test here fails is said
 * above it.
 */

type Window = EventEmitter & { close: () => void; isDestroyed: () => boolean; webContents: { send: (channel: string, id?: string) => void } };

const h = vi.hoisted(() => ({
  window: null as unknown,
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  accounts: new Map<string, unknown>(),
  offline: new Set<string>(),
  dialog: vi.fn(),
  quit: vi.fn(),
  ready: Promise.resolve(),
}));

vi.mock('electron', () => ({
  app: { quit: h.quit, whenReady: () => h.ready },
  dialog: { showMessageBox: h.dialog },
  net: { isOnline: () => true },
  ipcMain: { handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => h.handlers.set(channel, handler) },
}));
vi.mock('../../../../electron/shared', () => ({
  getMainWindow: () => h.window,
  getStorage: () => h.accounts.get('acct-a') ?? null,
  getStorageFor: (id: string) => h.accounts.get(id) ?? null,
  getAccountIdForStorage: (storage: unknown) => [...h.accounts].find(([, s]) => s === storage)?.[0] ?? null,
  getAllAccountRuntimes: () => [...h.accounts].map(([id, storage]) => [id, { storage }]),
  getCurrentAccountId: () => 'acct-a',
  getSmtpClient: () => ({ isConnected: () => !h.offline.has('acct-a') }),
  getSmtpClientFor: (id: string) => ({ isConnected: () => !h.offline.has(id) }),
}));

const KEEP_WRITING = 0;
const GO_ON = 1;

let dir: string;
let open: TestAccount[];
/** Everything that happened, in order. */
let happened: string[];
/** How the window answers when asked to keep what is being written. */
let windowAnswers: 'kept' | 'refused' | 'typed' | 'hung';
let smtp: 'takes it' | 'hangs' | 'out of reach';
let order: typeof import('../../../../electron/services/shutdown-order');
let outbox: typeof import('../../../../electron/services/outbox-service');

function openWindow(): Window {
  const window = electronEventSource('BrowserWindow') as Window;
  let destroyed = false;
  window.isDestroyed = () => destroyed;
  // As Electron does it: close() asks the listeners, and destroys unless one prevents it.
  window.close = () => {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    window.emit('close', event);
    if (event.prevented) return;
    destroyed = true;
    h.window = null;
    happened.push('window closed');
  };
  window.webContents = {
    send: (channel, id) => {
      if (channel !== 'composeJournal:keepNow') return;
      happened.push('keep');
      if (windowAnswers !== 'hung') void Promise.resolve().then(() => h.handlers.get('composeJournal:keptNow')!({}, id, windowAnswers === 'typed' ? 'typed' : windowAnswers === 'kept'));
    },
  };
  h.window = window;
  order.keepMessagesWhenClosing(window as never);
  return window;
}

async function account(id: string): Promise<TestAccount> {
  const opened = await openTestAccount(dir, id);
  open.push(opened);
  h.accounts.set(id, opened.storage);
  return opened;
}

const now = () => Math.floor(Date.now() / 1000);
const held = (to: TestAccount, subject: string) => to.storage.savePendingSend({ to: ['a@x.example'], subject }, now() + 30);
const rowsOf = async (of: TestAccount) => (await of.storage.getAllSends()).map((s) => `${(s.payload as { subject: string }).subject}:${s.status}`);

const steps = (over: Partial<Parameters<typeof import('../../../../electron/services/shutdown-order').quitInOrder>[0]> = {}) => ({
  erased: false,
  begin: () => { happened.push('begin'); },
  sentDraftsRemoved: async () => { happened.push('drafts removed'); },
  disconnect: async () => { happened.push('disconnect'); },
  exit: () => { happened.push('exit'); },
  ...over,
});

/** Lets the database, the queue and every timer up to `ms` run. */
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.resetModules();
  dir = mkdtempSync(join(tmpdir(), 'shutdown-order-'));
  open = [];
  happened = [];
  windowAnswers = 'kept';
  smtp = 'takes it';
  h.window = null;
  h.handlers.clear();
  h.accounts.clear();
  h.offline.clear();
  h.quit.mockReset();
  h.dialog.mockReset().mockResolvedValue({ response: KEEP_WRITING });
  outbox = await import('../../../../electron/services/outbox-service');
  order = await import('../../../../electron/services/shutdown-order');
  order.registerShutdownHandlers();
});
afterEach(async () => {
  outbox.stopOutbox();
  vi.useRealTimers();
  for (const one of open) await one.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The outbox running, with what SMTP was handed noted in `happened`. */
function startOutbox(): void {
  outbox.initOutbox({
    sendFn: (async (payload: { subject: string }) => {
      happened.push(`sent ${payload.subject}`);
      if (smtp === 'hangs') await new Promise(() => { /* the server never answers */ });
      if (smtp === 'out of reach') return { success: false, transient: true, failure: 'not-connected', error: 'No connection.' };
      return { success: true, messageId: `<${payload.subject}@x.example>`, needsSentAppend: false };
    }) as unknown as SendFn,
  });
}

describe('closing the window', () => {
  // The words typed since the last pause are lost with the window. And on a Mac
  // closing is not quitting: nothing may be sent early or disconnected.
  it('keeps what is being written first, and touches nothing else', async () => {
    const a = await account('acct-a');
    startOutbox();
    await held(a, 'undoable');
    const window = openWindow();

    window.close();
    expect(happened).toEqual(['keep']);
    await pass(100);

    expect(happened).toEqual(['keep', 'window closed']);
    expect(await rowsOf(a)).toEqual(['undoable:pending']);
    expect(h.dialog).not.toHaveBeenCalled();
    expect(h.quit).not.toHaveBeenCalled();
  });

  // Text that could not be saved goes with the window, and nobody was asked.
  it('asks when a message could not be kept, and stays open for it', async () => {
    windowAnswers = 'refused';
    const window = openWindow();
    window.close();
    await pass();
    expect(h.dialog).toHaveBeenCalledTimes(1);
    expect(h.dialog.mock.calls[0]![1]).toMatchObject({ buttons: ['Keep writing', 'Close anyway'], defaultId: KEEP_WRITING, cancelId: KEEP_WRITING });
    expect(window.isDestroyed()).toBe(false);

    // The answer counts for that press only.
    h.dialog.mockResolvedValue({ response: GO_ON });
    window.close();
    await pass();
    expect(h.dialog).toHaveBeenCalledTimes(2);
    expect(window.isDestroyed()).toBe(true);
  });

  // The named regression: a rule, a password or a signature typed in Settings went with
  // the window, while leaving the same form by its Back button asks.
  it('asks the question of Settings when a form there holds text, and stays open for it', async () => {
    windowAnswers = 'typed';
    const window = openWindow();
    window.close();
    await pass();
    expect(h.dialog).toHaveBeenCalledTimes(1);
    expect(h.dialog.mock.calls[0]![1]).toMatchObject({
      message: 'Your changes have not been saved. Discard changes?', buttons: ['Cancel', 'Discard'], defaultId: 0, cancelId: 0,
    });
    expect(window.isDestroyed()).toBe(false);
    h.dialog.mockResolvedValue({ response: GO_ON });
    window.close();
    await pass();
    expect(window.isDestroyed()).toBe(true);
  });

  // A frozen or crashed window could never be closed again.
  it.each(['hung', 'crashed'])('a %s window still closes, without a question', async (how) => {
    windowAnswers = 'hung';
    const window = openWindow();
    if (how === 'crashed') window.webContents.send = () => { throw new Error('Render frame was disposed'); };
    window.close();
    await pass(1_000);
    expect(window.isDestroyed()).toBe(true);
    expect(h.dialog).not.toHaveBeenCalled();
  });

  // Pressing close twice puts up the same question twice.
  it('a second press while it is deciding changes nothing', async () => {
    windowAnswers = 'refused';
    h.dialog.mockReturnValue(new Promise(() => { /* still open */ }));
    const window = openWindow();
    window.close();
    window.close();
    await pass();
    window.close();
    await pass();
    expect(h.dialog).toHaveBeenCalledTimes(1);
  });

  // A dialog that cannot be shown would leave a window nobody can close.
  it('closes when the question itself fails', async () => {
    windowAnswers = 'refused';
    h.dialog.mockRejectedValue(new Error('no display'));
    const window = openWindow();
    window.close();
    await pass();
    expect(window.isDestroyed()).toBe(true);
  });

  // The window went away while it was being asked about (it crashed): closing it again throws.
  it('a window that is gone by then is left alone', async () => {
    const window = openWindow();
    window.close();
    window.isDestroyed = () => true;
    const close = vi.spyOn(window, 'close');
    await pass();
    expect(close).not.toHaveBeenCalled();
  });
});

describe('quitting', () => {
  // The order is the whole point: text first, then the mail the user pressed
  // Send on, and only then the connections it needs.
  it('keeps the open messages, sends what waited for Undo, then disconnects', async () => {
    const a = await account('acct-a');
    startOutbox();
    openWindow();
    await held(a, 'undoable');

    void order.quitInOrder(steps());
    await pass(500);

    expect(happened).toEqual(['keep', 'begin', 'sent undoable', 'drafts removed', 'disconnect', 'exit']);
    expect(await rowsOf(a)).toEqual([]);
    expect(h.dialog).not.toHaveBeenCalled();
  });

  // Mail pressed Send on in the other mailbox stays behind until the next start,
  // or mail the user scheduled for tomorrow goes out because the app closed.
  it('sends it in every account, and leaves scheduled and retrying mail for its time', async () => {
    const a = await account('acct-a');
    const b = await account('acct-b');
    startOutbox();
    await held(a, 'from a');
    await held(b, 'from b');
    await b.storage.scheduleSend({ to: ['a@x.example'], subject: 'tomorrow' }, now() + 86_400);
    const retrying = await held(b, 'retrying');
    await b.storage.updatePendingSendAttempt(retrying, 1, 'The server was busy.', now() + 60);

    void order.quitInOrder(steps());
    await pass(500);

    expect(happened.filter((line) => line.startsWith('sent')).sort()).toEqual(['sent from a', 'sent from b']);
    expect(await rowsOf(a)).toEqual([]);
    expect((await rowsOf(b)).sort()).toEqual(['retrying:pending', 'tomorrow:pending']);
    expect(happened.at(-1)).toBe('exit');
  });

  // Offline there is nobody to send to: the quit must not wait for the limit,
  // and the mail must go at the next start and not after another hold.
  it('does not wait for an account that is offline, and lets its mail go at the next start', async () => {
    const a = await account('acct-a');
    startOutbox();
    h.offline.add('acct-a');
    await held(a, 'offline');

    void order.quitInOrder(steps());
    await pass(50);

    expect(happened).toEqual(['begin', 'drafts removed', 'disconnect', 'exit']);
    expect((await a.storage.getDueSends(now())).map((s) => s.status)).toEqual(['pending']);
  });

  // Quitting offline takes two seconds longer for nothing: a message waiting for its
  // server is no longer in its Undo time, and one more try cannot reach it either.
  it.each([
    ['one that waits for its server', async (a: TestAccount) => {
      await a.storage.savePendingSend({ to: ['a@x.example'], subject: 'waiting' });
      void outbox.drainOutbox();
      await pass(50);
      expect((await a.storage.getAllSends())[0]).toMatchObject({ status: 'pending', retryCount: 0, lastError: expect.any(String) });
    }, []],
    ['one in its Undo time, tried once now', (a: TestAccount) => held(a, 'undoable'), ['sent undoable']],
  ])('does not wait for a server out of reach: %s', async (_name, arrange, tried) => {
    const a = await account('acct-a');
    startOutbox();
    smtp = 'out of reach';
    await arrange(a);
    await pass();
    happened = [];

    void order.quitInOrder(steps());
    await pass(200);
    expect(happened).toEqual(['begin', ...tried, 'drafts removed', 'disconnect', 'exit']);
    expect(await rowsOf(a)).toHaveLength(1);
  });

  // A message half way out when the user quits is cut off, and sent a second
  // time at the next start.
  it('waits for a message that is already being sent', async () => {
    const a = await account('acct-a');
    let taken = () => { /* set below */ };
    outbox.initOutbox({
      sendFn: (async () => {
        await new Promise<void>((resolve) => { taken = resolve; });
        happened.push('server took it');
        return { success: true, messageId: '<m@x.example>', needsSentAppend: false };
      }) as unknown as SendFn,
    });
    await a.storage.savePendingSend({ to: ['a@x.example'], subject: 'big' });
    void outbox.drainOutbox();
    await pass();

    void order.quitInOrder(steps());
    await pass(600);
    expect(happened).toEqual(['begin']);
    taken();
    await pass(200);
    expect(happened).toEqual(['begin', 'server took it', 'drafts removed', 'disconnect', 'exit']);
    expect(await rowsOf(a)).toEqual([]);
  });

  // Breaks (LV84-2): the app ends while the server has the whole message and has not answered.
  // Not waited for, or sent again at the next start: the recipient has it twice.
  it('waits also for one the server has and has not confirmed; cut off there, it is not sent again', async () => {
    const a = await account('acct-a');
    outbox.initOutbox({
      sendFn: (async (payload: { subject: string }, hooks: SendHooks) => {
        happened.push(`sent ${payload.subject}`);
        hooks.onHandedOver!();
        await new Promise(() => { /* the server never answers */ });
      }) as unknown as SendFn,
    });
    await a.storage.savePendingSend({ to: ['a@x.example'], subject: 'big' });
    void outbox.drainOutbox();
    await pass();
    expect(await rowsOf(a)).toEqual(['big:handed_over']);

    void order.quitInOrder(steps());
    await pass(1_900);
    expect(happened).toEqual(['sent big', 'begin']); // waited for
    await pass(200);
    expect(happened).toContain('exit');

    // The next start, twice: it is in the Outbox, with what the user can do. Nothing sent it.
    for (let start = 0; start < 2; start++) {
      outbox.stopOutbox();
      vi.resetModules();
      outbox = await import('../../../../electron/services/outbox-service');
      startOutbox();
      await pass(61_000);
      expect((await a.storage.getAllSends())[0]).toMatchObject({ status: 'failed', lastError: SEND_MAYBE_SENT_MESSAGE });
    }
    expect(happened.filter((what) => what === 'sent big')).toHaveLength(1);

    // The user's Retry sends it.
    const { id } = (await a.storage.getAllSends())[0]!;
    await a.storage.resetPendingSend(id);
    await outbox.drainOutbox();
    expect(happened.filter((what) => what === 'sent big')).toHaveLength(2);
    expect(await rowsOf(a)).toEqual([]);
  });

  // A server that never answers keeps the app from quitting, or its connections open.
  it('a server that never answers costs two seconds, not the quit', async () => {
    const a = await account('acct-a');
    startOutbox();
    smtp = 'hangs';
    await held(a, 'stuck');

    void order.quitInOrder(steps());
    await pass(1_900);
    expect(happened).toEqual(['begin', 'sent stuck']);
    await pass(200);
    expect(happened).toEqual(['begin', 'sent stuck', 'disconnect', 'exit']);
    // Still in the Outbox: the next start sends it.
    expect(await rowsOf(a)).toEqual(['stuck:executing']);
  });

  // The app hangs on quit: a window, a server and a logout that never answer, all at once.
  it('ends within three seconds whatever hangs', async () => {
    const a = await account('acct-a');
    startOutbox();
    smtp = 'hangs';
    windowAnswers = 'hung';
    openWindow();
    await held(a, 'stuck');

    void order.quitInOrder(steps({ disconnect: () => new Promise(() => { /* a logout with no answer */ }) }));
    await pass(2_900);
    expect(happened).not.toContain('exit');
    await pass(150);
    expect(happened.at(-1)).toBe('exit');
    // And once more, should that not have ended the process.
    await pass(500);
    expect(happened.filter((line) => line === 'exit')).toHaveLength(2);
  });

  // One account whose database cannot be read keeps the others' mail, or the quit, back.
  it('an outbox that cannot be read holds nothing up', async () => {
    const a = await account('acct-a');
    const b = await account('acct-b');
    startOutbox();
    await held(b, 'from b');
    vi.spyOn(a.storage, 'getAllSends').mockRejectedValue(new Error('database disk image is malformed'));

    void order.quitInOrder(steps());
    await pass(500);
    expect(happened).toEqual(['begin', 'sent from b', 'drafts removed', 'disconnect', 'exit']);
  });

  // A failing step (a pid file that cannot be removed) leaves an app that never ends.
  it('ends even when a step throws', async () => {
    void order.quitInOrder(steps({ begin: () => { throw new Error('EPERM'); } }));
    await pass(50);
    expect(happened).toEqual(['exit']);
  });

  // The user is asked, picks "Keep writing", and the app quits all the same, or
  // is half shut down (its mail sent, its connections closed), or can never quit again.
  it('"Keep writing" leaves the app exactly as it was', async () => {
    const a = await account('acct-a');
    startOutbox();
    openWindow();
    windowAnswers = 'refused';
    await held(a, 'undoable');

    void order.quitInOrder(steps());
    await pass(10_000);
    expect(happened).toEqual(['keep']);
    expect(h.dialog.mock.calls[0]![1]).toMatchObject({ buttons: ['Keep writing', 'Quit anyway'] });
    expect(await rowsOf(a)).toEqual(['undoable:pending']);

    h.dialog.mockResolvedValue({ response: GO_ON });
    void order.quitInOrder(steps());
    await pass(500);
    expect(happened).toEqual(['keep', 'keep', 'begin', 'sent undoable', 'drafts removed', 'disconnect', 'exit']);
  });

  it('asks about text typed in Settings too, and "Cancel" leaves the app as it was', async () => {
    const a = await account('acct-a');
    startOutbox();
    openWindow();
    windowAnswers = 'typed';
    await held(a, 'undoable');
    void order.quitInOrder(steps());
    await pass(10_000);
    expect(happened).toEqual(['keep']);
    expect(h.dialog.mock.calls[0]![1]).toMatchObject({ buttons: ['Cancel', 'Discard'] });
    expect(await rowsOf(a)).toEqual(['undoable:pending']);
    h.dialog.mockResolvedValue({ response: GO_ON });
    void order.quitInOrder(steps());
    await pass(500);
    expect(happened.at(-1)).toBe('exit');
    expect(h.dialog).toHaveBeenCalledTimes(2);
  });

  // The clock runs on while the user reads the question, and the app ends under it.
  it('gives the user all the time they need to answer', async () => {
    openWindow();
    windowAnswers = 'refused';
    let answer = (_: { response: number }) => { /* set below */ };
    h.dialog.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    void order.quitInOrder(steps());
    void order.quitInOrder(steps()); // Cmd+Q again
    await pass(60_000);
    expect(happened).toEqual(['keep']);
    expect(h.dialog).toHaveBeenCalledTimes(1);

    answer({ response: GO_ON });
    await pass(50);
    expect(happened.at(-1)).toBe('exit');
  });

  // The user had everything erased, Outbox messages included: a message goes
  // out after they were told it is gone, or its text is written down again.
  it('after "Erase all local data" nothing is kept, sent or asked', async () => {
    const a = await account('acct-a');
    startOutbox();
    openWindow();
    windowAnswers = 'refused';
    await held(a, 'erased');
    void order.quitInOrder(steps({ erased: true }));
    await pass(50);
    expect(happened).toEqual(['begin', 'disconnect', 'exit']);
    expect(h.dialog).not.toHaveBeenCalled();
  });
});

describe('ended by the system', () => {
  // Windows logs off on its own clock: a question nobody reads blocks it, and
  // the text and the mail of the last seconds are lost.
  it('Windows logging off runs the whole quit, without a question', async () => {
    const window = openWindow();
    windowAnswers = 'refused';
    window.emit('query-session-end', { reasons: ['logoff'] });
    expect(happened).toEqual(['keep']); // started before the session ends
    window.emit('session-end', { reasons: ['logoff'] });
    expect(h.quit).toHaveBeenCalledTimes(1);

    void order.quitInOrder(steps()); // what app.quit() leads to
    await pass(50);
    expect(happened).toEqual(['keep', 'keep', 'begin', 'drafts removed', 'disconnect', 'exit']);
    expect(h.dialog).not.toHaveBeenCalled();
  });

  // A dev restart or `kill` waits forever behind a question that is on screen.
  it('a signal closes a question that is open, and the quit goes on', async () => {
    openWindow();
    windowAnswers = 'refused';
    // As Electron does it: aborted, the box answers as if cancelled.
    h.dialog.mockImplementation((_window, { signal }: { signal: AbortSignal }) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve({ response: KEEP_WRITING }));
    }));
    void order.quitInOrder(steps());
    await pass(5_000);
    expect(happened).toEqual(['keep']);

    order.endWithoutAsking();
    await pass(50);
    expect(happened.at(-1)).toBe('exit');
  });
});

describe('ended by a signal', () => {
  const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
  const added = () => SIGNALS.map((signal) => process.listeners(signal).filter((listener) => !before.has(listener)));
  let before: Set<unknown>;
  let ready!: () => void;
  beforeEach(() => {
    before = new Set(SIGNALS.flatMap((signal) => process.listeners(signal)));
    h.ready = new Promise((resolve) => { ready = resolve; });
  });
  afterEach(() => {
    added().forEach((listeners, i) => { for (const listener of listeners) process.off(SIGNALS[i]!, listener); });
    h.ready = Promise.resolve();
  });
  /** Ours alone hears it: nothing is sent to the test's own process. */
  const send = (signal: (typeof SIGNALS)[number]) => { added()[SIGNALS.indexOf(signal)]![0]!(signal); };

  // Chromium puts its own handlers in between main.js and ready. Breaks: ours are set
  // too early and never heard, so a typed form keeps the app, and a logout on Linux, waiting.
  it('is listened for once the app is ready, not before', async () => {
    order.endOnSignals(() => {});
    await pass();
    expect(added()).toEqual([[], [], []]);
    ready();
    await pass();
    expect(added().map((listeners) => listeners.length)).toEqual([1, 1, 1]);
  });

  it.each(SIGNALS)('%s quits in order although a form holds typed text, and asks nothing', async (signal) => {
    openWindow();
    windowAnswers = 'typed';
    h.quit.mockImplementation(() => { happened.push('quit'); void order.quitInOrder(steps()); });
    order.endOnSignals(() => { happened.push('by a signal'); });
    ready();
    await pass();
    send(signal);
    await pass(50);
    expect(happened).toEqual(['by a signal', 'quit', 'keep', 'begin', 'drafts removed', 'disconnect', 'exit']);
    expect(h.dialog).not.toHaveBeenCalled();
  });
});

describe('restarting for an update', () => {
  // quitAndInstall closes the windows before the quit starts, so by then it is
  // too late to ask them for anything.
  it('keeps and sends first, then lets the updater close the windows', async () => {
    const a = await account('acct-a');
    startOutbox();
    const updater = electronEventSource('AutoUpdater');
    order.watchForUpdateRestart(updater as never);
    const window = openWindow();
    await held(a, 'undoable');

    const ready = order.prepareForUpdateRestart();
    await pass(200);
    expect(await ready).toBe(true);
    expect(happened).toEqual(['keep', 'sent undoable']);

    updater.emit('before-quit-for-update');
    window.close(); // held back here, the update would never be installed
    expect(window.isDestroyed()).toBe(true);
    void order.quitInOrder(steps());
    await pass(50);
    expect(happened.slice(2)).toEqual(['window closed', 'begin', 'drafts removed', 'disconnect', 'exit']);
  });

  // The update restarts over the text the user just said they want to keep.
  it('"Keep writing" stops the restart, with nothing sent', async () => {
    const a = await account('acct-a');
    startOutbox();
    openWindow();
    windowAnswers = 'refused';
    await held(a, 'undoable');
    const ready = order.prepareForUpdateRestart();
    await pass(200);
    expect(await ready).toBe(false);
    expect(h.dialog.mock.calls[0]![1]).toMatchObject({ buttons: ['Keep writing', 'Restart anyway'] });
    expect(await rowsOf(a)).toEqual(['undoable:pending']);
  });

  it('asks about text typed in Settings before it restarts', async () => {
    openWindow();
    windowAnswers = 'typed';
    const ready = order.prepareForUpdateRestart();
    await pass(200);
    expect(await ready).toBe(false);
    expect(h.dialog.mock.calls[0]![1]).toMatchObject({ buttons: ['Cancel', 'Discard'] });
  });

  // The mail server takes the message and never answers: "Restart now" spins
  // for as long as that takes, and the update is not installed.
  it('a server that never answers costs two seconds, not the restart', async () => {
    const a = await account('acct-a');
    startOutbox();
    smtp = 'hangs';
    openWindow();
    await held(a, 'stuck');
    let ready: boolean | null = null;
    void order.prepareForUpdateRestart().then((result) => { ready = result; });
    await pass(1_900);
    expect(happened).toEqual(['keep', 'sent stuck']);
    expect(ready).toBeNull();
    await pass(200);
    expect(ready).toBe(true);
    // Still in the Outbox: the next start sends it.
    expect(await rowsOf(a)).toEqual(['stuck:executing']);

    // The quit that follows keeps to its own limit, that send still open.
    void order.quitInOrder(steps());
    await pass(3_100);
    expect(happened).toContain('exit');
  });

  // The user reads the question for longer than the sends may take, and their
  // held mail is left behind although there was all the time for it.
  it('sends what is held also after a long look at the question', async () => {
    const a = await account('acct-a');
    startOutbox();
    openWindow();
    windowAnswers = 'refused';
    h.dialog.mockImplementation(() => new Promise((resolve) => { setTimeout(() => resolve({ response: GO_ON }), 60_000); }));
    await held(a, 'undoable');
    await a.storage.savePendingSend({ to: ['a@x.example'], subject: 'just now' }, now() + 300);
    const ready = order.prepareForUpdateRestart();
    await pass(61_000);
    expect(await ready).toBe(true);
    expect(happened.filter((line) => line.startsWith('sent')).sort()).toEqual(['sent just now', 'sent undoable']);
  });

  // On Windows and Linux the window is still open when the quit starts: the
  // same question again, while the installer is already waiting.
  it('asks once, not again in the quit that follows', async () => {
    const updater = electronEventSource('AutoUpdater');
    order.watchForUpdateRestart(updater as never);
    openWindow();
    windowAnswers = 'refused';
    h.dialog.mockResolvedValue({ response: GO_ON });
    const ready = order.prepareForUpdateRestart();
    await pass();
    expect(await ready).toBe(true);
    updater.emit('before-quit-for-update');
    void order.quitInOrder(steps());
    await pass(50);
    expect(h.dialog).toHaveBeenCalledTimes(1);
    expect(happened.at(-1)).toBe('exit');
  });

  // The update could not be installed after all and the user opened the window
  // again: from then on closing it kept nothing.
  it('a window opened afterwards is asked again', async () => {
    const updater = electronEventSource('AutoUpdater');
    order.watchForUpdateRestart(updater as never);
    updater.emit('before-quit-for-update');
    openWindow().close();
    await pass();
    expect(happened).toEqual(['keep', 'window closed']);
  });
});

describe('starting the app again', () => {
  const relaunch = () => { happened.push('relaunch'); };
  /** What app.quit() leads to in main. */
  const quitting = () => h.quit.mockImplementation(() => { happened.push('quit'); void order.quitInOrder(steps()); });

  it('keeps what is being written, then schedules the new start and quits', async () => {
    openWindow();
    quitting();
    const restarted = order.restartInOrder(relaunch);
    await pass(50);
    expect(await restarted).toBe(true);
    expect(happened).toEqual(['keep', 'relaunch', 'quit', 'keep', 'begin', 'drafts removed', 'disconnect', 'exit']);
  });

  // The named regression: the new start was scheduled before the question. The user
  // stayed, quit hours later, and the app opened again by itself.
  it('"Keep writing" schedules nothing, and the app goes on', async () => {
    openWindow();
    windowAnswers = 'refused';
    const restarted = order.restartInOrder(relaunch);
    await pass(200);
    expect(await restarted).toBe(false);
    expect(happened).toEqual(['keep']);
    expect(h.quit).not.toHaveBeenCalled();
    expect(h.dialog.mock.calls[0]![1]).toMatchObject({ buttons: ['Keep writing', 'Restart anyway'] });
  });

  it('text typed in Settings is asked about first as well', async () => {
    openWindow();
    windowAnswers = 'typed';
    const restarted = order.restartInOrder(relaunch);
    await pass(200);
    expect(await restarted).toBe(false);
    expect(happened).toEqual(['keep']);
  });

  // The same question again right after the user answered it, or a new start that was refused ends the app.
  it('asks once, and ends nothing when there can be no new start', async () => {
    openWindow();
    windowAnswers = 'refused';
    h.dialog.mockResolvedValue({ response: GO_ON });
    quitting();
    const refused = order.restartInOrder(() => { throw new Error('declined'); }).catch((error: Error) => error.message);
    await pass(200);
    expect(await refused).toBe('declined');
    expect(h.quit).not.toHaveBeenCalled();
    h.dialog.mockClear();
    void order.restartInOrder(relaunch);
    await pass(200);
    expect(h.dialog).toHaveBeenCalledTimes(1);
    expect(happened.at(-1)).toBe('exit');
  });
});

// A stale answer from an earlier request closes the window before this one is kept.
it('an answer nobody waits for, or one that is no answer, is ignored', async () => {
  windowAnswers = 'hung';
  const window = openWindow();
  window.close();
  expect(() => h.handlers.get('composeJournal:keptNow')!({}, 'made-up', true)).not.toThrow();
  expect(() => h.handlers.get('composeJournal:keptNow')!({}, { an: 'object' }, 'yes')).not.toThrow();
  await pass(10);
  expect(window.isDestroyed()).toBe(false);
});
