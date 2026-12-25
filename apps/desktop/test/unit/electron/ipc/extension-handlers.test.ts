import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The extension channels.
 *
 * What breaks if this file goes red: the app starts naming extensions again.
 * These handlers exist so a surface asks for a JOB ('thread.summarize') or
 * reports a fact ('the reader copied a field'), and the main process decides
 * which installed extension that reaches. Pinned here:
 *   - no extension host, or no provider, is the ORDINARY state and must look
 *     like "nothing served it", never like a failure,
 *   - a provider that exists and throws DOES surface, because that is a bug,
 *   - the renderer never names an extension, on either channel,
 *   - a failure answers a fixed sentence, never the caught error's text
 *     (CASA 6.2.1), with one log line that does not quote it either.
 */

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => unknown>(),
  manager: null as any,
  errors: [] as string[],
  /** Every log line any logger wrote, with its arguments serialised. */
  lines: [] as string[],
  marketplace: {
    fetchCatalog: vi.fn(),
    getRegistryEntry: vi.fn(),
    installFromRegistry: vi.fn(),
  },
  parsePanelRequest: vi.fn(),
  setMessageContext: vi.fn(),
  dismissHeldBackCard: vi.fn(),
  crashGuard: null as { release: () => void; isHolding?: () => boolean } | null,
  heldProblems: [] as unknown[],
  showOpenDialog: vi.fn(),
  /** The open message, by account: no id is the active account, as the real resolver has it. */
  mailboxes: new Map<string, Record<string, unknown>>(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => unknown) => {
      h.handlers.set(channel, handler);
    },
  },
  dialog: { showOpenDialog: (...args: unknown[]) => h.showOpenDialog(...args) },
}));

vi.mock('@sarvinbox/core', async () => {
  const line = (args: unknown[]) => args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  return {
    // The real classifiers and UserFacingError: ipcFailure is built from them.
    ...(await import('../../../helpers/core-log-helpers')),
    createLogger: () => ({
      info: (...args: unknown[]) => h.lines.push(line(args)),
      warn: (...args: unknown[]) => h.lines.push(line(args)),
      error: (...args: unknown[]) => { h.errors.push(args.join(' ')); h.lines.push(line(args)); },
      debug: (...args: unknown[]) => h.lines.push(line(args)),
    }),
    lacksProgramFiles: (await vi.importActual<typeof import('@sarvinbox/core')>('@sarvinbox/core')).lacksProgramFiles,
    parsePanelRequest: (payload: unknown) => h.parsePanelRequest(payload),
    toPanelMessage: (value: unknown) => value,
  };
});

vi.mock('../../../../electron/services/extension-marketplace', () => ({
  fetchCatalog: (...args: unknown[]) => h.marketplace.fetchCatalog(...args),
  getRegistryEntry: (...args: unknown[]) => h.marketplace.getRegistryEntry(...args),
  installFromRegistry: (...args: unknown[]) => h.marketplace.installFromRegistry(...args),
  INSTALL_REFUSAL: {
    PERMISSIONS_CHANGED: 'EXTENSION_PERMISSIONS_CHANGED',
    ARCHIVE_MISMATCH: 'EXTENSION_ARCHIVE_MISMATCH',
    CHECKSUM_MISMATCH: 'EXTENSION_CHECKSUM_MISMATCH',
    ARCHIVE_INCOMPLETE: 'EXTENSION_ARCHIVE_INCOMPLETE',
  },
}));

vi.mock('../../../../electron/services/extension-crash-guard', () => ({
  getExtensionCrashGuard: () => h.crashGuard,
}));

vi.mock('../../../../electron/services/extension-ui-backend', () => ({
  takeHeldProblems: () => h.heldProblems,
  dismissHeldBackCard: h.dismissHeldBackCard,
}));

vi.mock('../../../../electron/services/antivirus-scan-service', () => ({
  getAntivirusScanService: () => ({ setMessageContext: h.setMessageContext }),
}));

vi.mock('../../../../electron/shared', () => ({
  getExtensionManager: () => h.manager,
  getMainWindow: () => null,
}));

vi.mock('../../../../electron/services/account-target', () => ({
  requireNamedOrActiveStorage: async (accountId?: string) => {
    const mailbox = h.mailboxes.get(accountId ?? 'active');
    if (!mailbox) throw new Error(`no account ${accountId}`);
    return { getEmail: async (id: string) => mailbox[id] ?? null };
  },
}));

import { EXTENSION_DAMAGED, EXTENSION_NOT_LOADED, registerExtensionHandlers } from '../../../../electron/ipc/extension-handlers';

/** Planted in every thrown error: a path and a server's reply. None of it may reach an answer or a log line. */
const SENTINEL = 'sentinel: 550 /Users/sentinel/Library/extensions/x/index.js';

/** Invoke a registered handler the way `ipcRenderer.invoke` would. */
function call(channel: string, ...args: unknown[]): Promise<any> {
  const handler = h.handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for '${channel}'`);
  return Promise.resolve(handler({}, ...args));
}

beforeEach(() => {
  h.handlers.clear();
  h.manager = null;
  h.errors.length = 0;
  h.lines.length = 0;
  for (const fn of Object.values(h.marketplace)) fn.mockReset();
  h.parsePanelRequest.mockReset().mockReturnValue(null);
  h.setMessageContext.mockReset();
  h.showOpenDialog.mockReset();
  h.mailboxes.clear();
  registerExtensionHandlers();
});

describe('extensions:panelRequest scanner context', () => {
  it('uses the app frame message and account instead of panel supplied values', async () => {
    const request = { requestId: 'r', method: 'security.submit', params: {
      targetIds: ['opaque-target'], currentMessageId: 'forged-message', currentAccountId: 'forged-account',
    } };
    h.parsePanelRequest.mockReturnValue(request);
    h.manager = { servePanelRequest: vi.fn(async () => {
      expect(h.setMessageContext).toHaveBeenCalledWith('scanner', 'real-message', 'real-account');
      return { requestId: 'r', ok: true };
    }) };

    expect(await call('extensions:panelRequest', 'scanner', request, {
      currentMessageId: 'real-message', currentAccountId: 'real-account',
    })).toEqual({ requestId: 'r', ok: true });
    expect(h.manager.servePanelRequest).toHaveBeenCalledWith('scanner', request, expect.any(Object));
  });

  it('clears the scan context when the app frame has no open message', async () => {
    h.parsePanelRequest.mockReturnValue({ requestId: 'r', method: 'security.getTargets' });
    h.manager = { servePanelRequest: vi.fn(async () => ({ requestId: 'r', ok: true, value: [] })) };
    await call('extensions:panelRequest', 'scanner', {});
    expect(h.setMessageContext).toHaveBeenCalledWith('scanner', undefined, undefined);
  });

  it('does not set scan context for malformed panel requests', async () => {
    h.manager = { servePanelRequest: vi.fn() };
    expect(await call('extensions:panelRequest', 'scanner', { params: { messageId: 'forged' } }))
      .toMatchObject({ ok: false, error: 'Malformed panel request' });
    expect(h.setMessageContext).not.toHaveBeenCalled();
    expect(h.manager.servePanelRequest).not.toHaveBeenCalled();
  });

  it('returns a panel error if the scanner context is unavailable', async () => {
    h.parsePanelRequest.mockReturnValue({ requestId: 'r', method: 'security.getTargets' });
    h.manager = { servePanelRequest: vi.fn() };
    h.setMessageContext.mockImplementationOnce(() => { throw new Error(`Scanner is unavailable ${SENTINEL}`); });
    // Changed deliberately (CASA 6.2.1): this used to return the error's message.
    expect(await call('extensions:panelRequest', 'scanner', {}))
      .toEqual({ requestId: 'r', ok: false, error: 'Antivirus scanning is unavailable.' });
    expect(h.manager.servePanelRequest).not.toHaveBeenCalled();
    expect(h.lines).toHaveLength(1);
    expect(h.lines.join('\n')).not.toContain('sentinel');
  });
});

describe("extensions:panelRequest, the reader's message", () => {
  /** What a panel of `context` is told the reader has open. */
  const openMessage = async (context: unknown) => {
    h.parsePanelRequest.mockReturnValue({ requestId: 'r', method: 'message.current' });
    h.manager = {
      servePanelRequest: async (_id: string, _request: unknown, deps: { getCurrentMessage(): Promise<unknown> }) => ({
        ok: true, value: await deps.getCurrentMessage(),
      }),
    };
    return call('extensions:panelRequest', 'ext', {}, context);
  };

  // Regression: the message was looked for in the active account only, so a panel beside mail
  // of another account (All Inboxes) said that no message was open.
  it('comes from the account it is in, not from the active one', async () => {
    h.mailboxes.set('active', { m1: { id: 'm1', subject: 'the wrong one' } });
    h.mailboxes.set('home', { m1: { id: 'm1', subject: 'mail at home' } });

    expect(await openMessage({ currentMessageId: 'm1', currentAccountId: 'home' })).toMatchObject({ value: { subject: 'mail at home' } });
    expect(await openMessage({ currentMessageId: 'm1' })).toMatchObject({ value: { subject: 'the wrong one' } });
  });

  // Regression: an account that is gone falls back to a message of another mailbox with the
  // same id, and a panel is shown mail it was not opened beside.
  it('is never another account\'s', async () => {
    h.mailboxes.set('active', { m1: { id: 'm1' } });
    await expect(openMessage({ currentMessageId: 'm1', currentAccountId: 'removed' })).rejects.toThrow('no account');
  });

  it('is nothing when none is open, or it is gone', async () => {
    h.mailboxes.set('active', {});
    expect(await openMessage(undefined)).toMatchObject({ value: null });
    expect(await openMessage({ currentMessageId: 'gone' })).toMatchObject({ value: null });
  });
});

describe('extensions:getInfo', () => {
  const withInfo = (installed: { enabled: boolean } | undefined, info: Record<string, unknown>) => {
    h.manager = {
      getExtensionInfo: () => info,
      getRegistry: () => ({ get: () => installed, getLoaded: () => ({ manifest: { id: 'x' }, path: '/x' }) }),
    };
  };

  // Regression: a scanner that was turned off kept saying it was on (the runtime record was
  // never told), so Security kept an Antivirus tab whose setup could not work.
  it('says it is off once it is turned off, whatever its last run said', async () => {
    withInfo({ enabled: false }, { enabled: true, state: 'deactivated' });
    expect((await call('extensions:getInfo', 'x')).data).toMatchObject({ enabled: false, state: 'deactivated' });
    withInfo({ enabled: true }, { enabled: true, state: 'active' });
    expect((await call('extensions:getInfo', 'x')).data.enabled).toBe(true);
  });

  // Regression (LT-132): an installed extension that did not load was answered "not installed", which the
  // page dropped: it looked switched on, with "No description", and never ran.
  it('says that an installed extension did not load, and whether its files are gone', async () => {
    const at = (path: string) => {
      h.manager = { getExtensionInfo: () => undefined, getRegistry: () => ({ get: () => ({ enabled: true, path }), getLoaded: () => undefined }) };
      return call('extensions:getInfo', 'x');
    };
    expect(await at(join(tmpdir(), 'sarv-no-such-extension'))).toEqual({ success: true, data: expect.objectContaining({ manifest: null, state: 'error', enabled: true, error: EXTENSION_DAMAGED }) });
    const whole = mkdtempSync(join(tmpdir(), 'whole-extension-'));
    try {
      writeFileSync(join(whole, 'sarvinbox-extension.json'), '{');
      expect((await at(whole)).data.error).toBe(EXTENSION_NOT_LOADED);
    } finally {
      rmSync(whole, { recursive: true, force: true });
    }
  });

  // Breaks (LT-132): a scanner whose program is gone still loads, because it has a panel. The page
  // shows a green check, and no word about it.
  it('says that a loaded extension lost its program', async () => {
    const copy = mkdtempSync(join(tmpdir(), 'panel-extension-'));
    try {
      mkdirSync(join(copy, 'panel'));
      writeFileSync(join(copy, 'panel', 'index.html'), '<p>');
      writeFileSync(join(copy, 'sarvinbox-extension.json'), JSON.stringify({ id: 'x', main: './index.js', contributes: { panels: [{ id: 'p', entry: 'panel/index.html' }] } }));
      h.manager = {
        getExtensionInfo: () => ({ state: 'active', enabled: true, workflowIds: [] }),
        getRegistry: () => ({ get: () => ({ enabled: true, path: copy }), getLoaded: () => ({ manifest: { id: 'x' }, path: copy }) }),
      };
      expect((await call('extensions:getInfo', 'x')).data).toMatchObject({ state: 'error', enabled: true, error: EXTENSION_DAMAGED });
      writeFileSync(join(copy, 'index.js'), '');
      const whole = (await call('extensions:getInfo', 'x')).data;
      expect(whole).toMatchObject({ state: 'active' });
      expect(whole.error).toBeUndefined();
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  // Regression: a folder still on disk of an extension nobody has installed reads as one that is on.
  it('says it is off when it is not in the installed list', async () => {
    withInfo(undefined, { enabled: true, state: 'active' });
    expect((await call('extensions:getInfo', 'x')).data.enabled).toBe(false);
  });

  // Regression: the Extensions page shows green for an extension that fails on every mail.
  it('passes on that it keeps failing', async () => {
    withInfo({ enabled: true }, { state: 'active', problems: { count: 4, lastAt: 9 } });
    expect((await call('extensions:getInfo', 'x')).data.problems).toEqual({ count: 4, lastAt: 9 });
  });
});

describe('extensions:selectAndInstall', () => {
  // Regression: closing the folder picker looks like a failed install in the window.
  it('marks a closed picker as cancelled', async () => {
    h.manager = { installExtension: vi.fn() };
    h.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    expect(await call('extensions:selectAndInstall')).toMatchObject({ success: false, code: 'CANCELLED' });
    expect(h.manager.installExtension).not.toHaveBeenCalled();
  });

  // Regression: an extension being written, which cannot start yet, stays installed after each
  // failed try, and the next try is refused because it "is already installed".
  it('asks for a failed first install to be taken back, and answers with the reason', async () => {
    const { UserFacingError } = await import('../../../helpers/core-log-helpers');
    h.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/ext'] });
    h.manager = { installExtension: vi.fn(async () => { throw new UserFacingError('It could not start. It was not installed.'); }) };

    expect(await call('extensions:selectAndInstall')).toMatchObject({ success: false, error: 'It could not start. It was not installed.' });
    expect(h.manager.installExtension).toHaveBeenCalledWith('/ext', { undoIfItCannotStart: true });
  });
});

describe('extensions:invoke', () => {
  it('passes the args through and returns what the provider served', async () => {
    const invokeCapability = vi.fn(async () => ({
      served: true,
      extensionId: 'summarizer',
      value: { summary: 'two people agreed a date' },
    }));
    h.manager = { invokeCapability };

    const result = await call('extensions:invoke', 'thread.summarize', [{ id: 'e1' }]);

    expect(invokeCapability).toHaveBeenCalledWith('thread.summarize', [{ id: 'e1' }]);
    expect(result).toEqual({
      success: true,
      data: { served: true, extensionId: 'summarizer', value: { summary: 'two people agreed a date' } },
    });
  });

  // Regression: a fresh install has no extensions. Reporting that as an error
  // would put a failure dialog in front of every user who installed none.
  it('reports "nothing served it" when there is no extension host', async () => {
    expect(await call('extensions:invoke', 'thread.summarize', [])).toEqual({
      success: true,
      data: { served: false },
    });
  });

  it('reports "nothing served it" when no extension declares the capability', async () => {
    h.manager = { invokeCapability: async () => ({ served: false }) };

    expect(await call('extensions:invoke', 'thread.summarize', [])).toEqual({
      success: true,
      data: { served: false },
    });
  });

  // Regression: an extension that DOES serve the job and then fails is a bug
  // worth seeing — swallowing it into `served: false` would silently fall back
  // to the built-in path forever and hide a broken extension.
  it('surfaces a provider that throws', async () => {
    h.manager = {
      invokeCapability: async () => {
        throw new Error(`model refused the request ${SENTINEL}`);
      },
    };

    // Changed deliberately (CASA 6.2.1): this used to return the error's message.
    expect(await call('extensions:invoke', 'thread.summarize', [])).toEqual({
      success: false,
      error: 'The extension could not complete this request.',
    });
    expect(h.errors.join('\n')).toContain('thread.summarize');
    expect(h.lines.join('\n')).not.toContain('sentinel');
  });

  // The capability id goes into the log line only when it looks like the
  // app's own job names, so a renderer cannot write prose into app.log.
  it('logs an odd capability id as (invalid)', async () => {
    h.manager = { invokeCapability: async () => { throw new Error('boom'); } };
    await call('extensions:invoke', 'two words\nand a newline', []);
    expect(h.errors.join('\n')).toContain('extensions:invoke (invalid) failed');
  });

  it('rejects a missing or non-string capability id', async () => {
    h.manager = { invokeCapability: vi.fn() };

    expect(await call('extensions:invoke', '')).toMatchObject({ success: false });
    expect(await call('extensions:invoke', 42 as unknown as string)).toMatchObject({ success: false });
    expect(h.manager.invokeCapability).not.toHaveBeenCalled();
  });

  // Regression: `invokeCapability` spreads the args. A caller that forgets the
  // array (or a preload that sends `undefined` for a no-arg call) must become
  // an empty call, not a spread of undefined.
  it('treats a non-array args value as no arguments', async () => {
    const invokeCapability = vi.fn(async () => ({ served: false }));
    h.manager = { invokeCapability };

    await call('extensions:invoke', 'thread.summarize');
    await call('extensions:invoke', 'thread.summarize', 'not an array');

    expect(invokeCapability).toHaveBeenNthCalledWith(1, 'thread.summarize', []);
    expect(invokeCapability).toHaveBeenNthCalledWith(2, 'thread.summarize', []);
  });
});

describe('the way back from a crash loop', () => {
  // The card sends the reader to Settings, and Settings asks here. Empty rather than an
  // error before the manager is up, because the banner just has nothing to say then.
  it('says what was held back, and nothing when there is no manager', async () => {
    h.manager = { getHeldBack: () => ['vip-scoring'] };
    await expect(call('extensions:getHeldBack')).resolves.toEqual(['vip-scoring']);

    h.manager = null;
    await expect(call('extensions:getHeldBack')).resolves.toEqual([]);
  });

  // In this order: the mark goes back to "starting" BEFORE any code runs. The other way
  // round, code that brings the app down straight away would not count, and the reader
  // would be back in the loop with nothing to catch them.
  it('starts watching again before it starts the code', async () => {
    const order: string[] = [];
    h.crashGuard = { release: () => order.push('release') };
    h.manager = { startHeldBack: async () => void order.push('start') };

    await expect(call('extensions:startHeldBack')).resolves.toEqual({ success: true });

    expect(order).toEqual(['release', 'start']);
    h.crashGuard = null;
  });

  // A dev run has no guard at all, and turning extensions on there must still work.
  it('works with no crash guard', async () => {
    const startHeldBack = vi.fn(async () => undefined);
    h.manager = { startHeldBack };

    await expect(call('extensions:startHeldBack')).resolves.toEqual({ success: true });

    expect(startHeldBack).toHaveBeenCalledTimes(1);
  });

  // Breaks: "Extensions did not start" stands over the open mail after the user turned them on again.
  it('takes the notice away once they are on, and leaves it when they are not', async () => {
    h.dismissHeldBackCard.mockClear();
    h.manager = { startHeldBack: async () => { throw new Error('no sandbox'); } };
    await call('extensions:startHeldBack');
    expect(h.dismissHeldBackCard).not.toHaveBeenCalled();
    h.manager = { startHeldBack: async () => { expect(h.dismissHeldBackCard).not.toHaveBeenCalled(); } };
    await call('extensions:startHeldBack');
    expect(h.dismissHeldBackCard).toHaveBeenCalledOnce();
  });

  describe('one by one, with each extension\'s own controls', () => {
    /** Two held back; every channel below takes the one it is given out of the hold. */
    const holding = (held: string[]) => {
      let on = true;
      const release = vi.fn(() => { on = false; });
      h.crashGuard = { release, isHolding: () => on };
      const drop = async (id: string) => { held.splice(held.indexOf(id), 1); };
      h.manager = { getHeldBack: () => held, enableExtension: drop, disableExtension: drop, uninstallExtension: drop, installExtension: async () => drop('b') };
      h.marketplace.installFromRegistry.mockImplementation(drop);
      h.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/picked'] });
      h.dismissHeldBackCard.mockClear();
      return release;
    };
    afterEach(() => { h.crashGuard = null; h.marketplace.installFromRegistry.mockReset(); h.showOpenDialog.mockReset(); });

    // Breaks: the notice stays, and the next normal start holds every extension back again and says the app crashed.
    it.each([
      ['extensions:enable', ['b']], ['extensions:disable', ['b']], ['extensions:uninstall', ['b']],
      ['extensions:installFromRegistry', ['b', []]], ['extensions:selectAndInstall', []],
    ])('ends the hold with the last of them (%s)', async (channel, args) => {
      const release = holding(['a', 'b']);
      await call('extensions:disable', 'a');
      expect(release).not.toHaveBeenCalled();
      expect(h.dismissHeldBackCard).not.toHaveBeenCalled();

      await expect(call(channel, ...args)).resolves.toMatchObject({ success: true });
      expect(release).toHaveBeenCalledOnce();
      expect(h.dismissHeldBackCard).toHaveBeenCalledOnce();

      // Over: what is turned off or on later has nothing to do with it.
      await call('extensions:disable', 'c');
      expect(release).toHaveBeenCalledOnce();
    });

    // Breaks: one that cannot be turned on lets the next start run code that may be what crashes the app.
    it('keeps the hold when turning one on fails', async () => {
      const release = holding(['b']);
      h.manager.enableExtension = async () => { throw new Error('no sandbox'); };
      await expect(call('extensions:enable', 'b')).resolves.toMatchObject({ success: false });
      expect(release).not.toHaveBeenCalled();
      expect(h.dismissHeldBackCard).not.toHaveBeenCalled();
    });
  });

  // Reported, or the button would look like it did something.
  it('says so when starting them fails', async () => {
    h.manager = { startHeldBack: async () => { throw new Error(`no sandbox ${SENTINEL}`); } };

    // Changed deliberately (CASA 6.2.1): this used to return the error's message.
    await expect(call('extensions:startHeldBack')).resolves.toEqual({
      success: false, error: 'Could not start the extensions that were held back.',
    });
  });

  // Each card is handed over once, by what can now show it.
  it('hands over cards raised before the window was listening', async () => {
    h.heldProblems = [{ id: 'extensions-held-back' }];
    await expect(call('extensions:takeHeldProblems')).resolves.toEqual([{ id: 'extensions-held-back' }]);
    h.heldProblems = [];
  });
});

// CASA 3.1.4 (less IPC surface): nothing in the app called these, so they
// were removed in 1.5.4 (extensions:capabilities had tests here, which went
// with it). Breaks if one is registered again without a caller.
describe('channels with no caller stay removed', () => {
  it.each(['extension:isAvailable', 'extensions:capabilities', 'extensions:getRegistries', 'extensions:getWorkflows'])(
    '%s is not registered',
    (channel) => {
      expect(h.handlers.has(channel)).toBe(false);
    }
  );
});

describe('extensions:cardAction', () => {
  // Regression: the renderer reports the namespaced id and WHAT happened; the
  // main process works out whose card it was. If the renderer ever had to name
  // the extension, every card would leak the id namespacing scheme.
  it('hands the namespaced id and the action to the manager', async () => {
    const dispatchNotificationAction = vi.fn(async () => true);
    h.manager = { dispatchNotificationAction };

    const result = await call('extensions:cardAction', 'otp-code:email-1', {
      action: 'copy',
      emailId: 'email-1',
      fieldLabel: 'Code',
    });

    expect(dispatchNotificationAction).toHaveBeenCalledWith('otp-code:email-1', {
      action: 'copy',
      emailId: 'email-1',
      fieldLabel: 'Code',
    });
    expect(result).toEqual({ success: true, data: true });
  });

  // Regression: a card left on screen after its extension was disabled must
  // resolve quietly. An error here becomes a dialog on an ordinary dismiss.
  it('resolves false rather than failing when nothing can take the action', async () => {
    h.manager = { dispatchNotificationAction: async () => false };
    expect(await call('extensions:cardAction', 'gone:c1', { action: 'dismiss' })).toEqual({
      success: true,
      data: false,
    });

    h.manager = null;
    expect(await call('extensions:cardAction', 'gone:c1', { action: 'dismiss' })).toEqual({
      success: true,
      data: false,
    });
  });

  it('rejects a call with no id or no action', async () => {
    h.manager = { dispatchNotificationAction: vi.fn() };

    expect(await call('extensions:cardAction', '', { action: 'copy' })).toMatchObject({ success: false });
    expect(await call('extensions:cardAction', 'otp-code:c1', {})).toMatchObject({ success: false });
    expect(await call('extensions:cardAction', 'otp-code:c1', undefined)).toMatchObject({
      success: false,
    });
    expect(h.manager.dispatchNotificationAction).not.toHaveBeenCalled();
  });

  it('surfaces a handler that throws inside the extension', async () => {
    h.manager = {
      dispatchNotificationAction: async () => {
        throw new Error(`sandbox is gone ${SENTINEL}`);
      },
    };

    // Changed deliberately (CASA 6.2.1): this used to return the error's message.
    expect(await call('extensions:cardAction', 'otp-code:c1', { action: 'copy' })).toEqual({
      success: false,
      error: 'The extension could not handle that action.',
    });
  });
});

describe('a failure answers a fixed sentence, never the error text (CASA 6.2.1)', () => {
  const broken = () => { throw Object.assign(new Error(SENTINEL), { code: 'EXT_BROKEN' }); };
  const brokenManager = new Proxy({}, { get: () => broken });

  it.each([
    ['extensions:list', [], 'Could not load your extensions.'],
    ['extensions:getInfo', ['ext'], "Could not load this extension's details."],
    ['extensions:enable', ['ext'], 'Could not turn on the extension.'],
    ['extensions:disable', ['ext'], 'Could not turn off the extension.'],
    ['extensions:uninstall', ['ext'], 'Could not uninstall the extension.'],
    ['extensions:listPanels', [], 'Could not load the extension panels.'],
  ] as const)('%s answers its own sentence and logs one line without the message', async (channel, args, sentence) => {
    h.manager = brokenManager;
    const answer = await call(channel, ...args);
    expect(answer).toEqual({ success: false, error: sentence });
    expect(JSON.stringify(answer)).not.toContain('sentinel');
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]).toContain(`${channel} failed`);
    expect(h.lines[0]).toContain('"code":"EXT_BROKEN"');
    expect(h.lines.join('\n')).not.toContain('sentinel');
  });

  it.each([
    ['extensions:browse', 'fetchCatalog', [{}], 'Could not read the extension registry.'],
    ['extensions:registryDetail', 'getRegistryEntry', ['ext'], 'Could not load the details of this extension.'],
    ['extensions:installFromRegistry', 'installFromRegistry', ['ext', ['email:read']], 'Could not install the extension.'],
  ] as const)('%s answers its own sentence for an unexpected failure', async (channel, method, args, sentence) => {
    h.marketplace[method].mockImplementation(broken);
    const answer = await call(channel, ...args);
    expect(answer).toEqual({ success: false, error: sentence });
    expect(h.lines).toHaveLength(1);
    expect(h.lines.join('\n')).not.toContain('sentinel');
  });

  // A registry that cannot be reached is worded as the network failure it
  // is, still without the host name the resolver's message carries.
  it('words an unreachable registry as a network failure', async () => {
    h.marketplace.fetchCatalog.mockRejectedValue(
      Object.assign(new Error(`getaddrinfo ENOTFOUND ${SENTINEL}`), { code: 'ENOTFOUND' })
    );
    const answer = await call('extensions:browse', {});
    expect(answer).toMatchObject({ success: false, code: 'NETWORK_UNREACHABLE' });
    expect(answer.error).toMatch(/could not reach the server/);
    expect(JSON.stringify(answer)).not.toContain('sentinel');
  });

  // The refusals the user must act on keep a sentence of their own (and the
  // code), while their messages, which quote registry data, never reach the
  // window. Breaks if a changed-permissions refusal reads as a generic failure.
  it.each([
    ['EXTENSION_PERMISSIONS_CHANGED', /different permissions than the ones shown\. Review them again/],
    ['EXTENSION_ARCHIVE_MISMATCH', /not the one the registry listed/],
    ['EXTENSION_CHECKSUM_MISMATCH', /did not match its published checksum/],
    ['EXTENSION_ARCHIVE_INCOMPLETE', /missing a panel page it needs, so nothing was installed/],
  ])('answers the %s refusal in its own words', async (code, sentence) => {
    h.marketplace.installFromRegistry.mockRejectedValue(
      Object.assign(new Error(`ext: expected ${SENTINEL}`), { code })
    );
    const answer = await call('extensions:installFromRegistry', 'ext', ['email:read']);
    expect(answer).toMatchObject({ success: false, code });
    expect(answer.error).toMatch(sentence);
    expect(JSON.stringify(answer)).not.toContain('sentinel');
    expect(h.lines).toHaveLength(1);
    expect(h.lines.join('\n')).not.toContain('sentinel');
  });

  // The fixed answers written here stay as they were and are not failures to log.
  it('keeps its own validation answers', async () => {
    expect(await call('extensions:registryDetail', 42)).toEqual({ success: false, error: 'An extension id is required' });
    expect(await call('extensions:installFromRegistry', 'ext', 'not-a-list')).toEqual({
      success: false, error: 'An extension id and the approved permissions are required',
    });
    h.manager = { getExtensionInfo: () => undefined, getRegistry: () => ({ get: () => undefined, getLoaded: () => undefined }) };
    expect(await call('extensions:getInfo', 'missing')).toEqual({ success: false, error: 'This extension is not installed.' });
    expect(h.lines).toEqual([]);
  });
});
