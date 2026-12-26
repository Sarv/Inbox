import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: after an update nothing is on screen while a large
// mailbox is changed, the notice about it never goes away, or it stops the upgrade.

const h = vi.hoisted(() => ({
  bytes: 0 as number | null, marks: [] as boolean[], log: [] as string[],
  windows: [] as Array<{ options: Record<string, unknown>; url: string; did: string[]; emit: (name: string, event?: unknown) => void; openHandler: () => unknown; destroy: () => void }>,
  constructorFails: false, loadFails: false,
}));
vi.mock('node:fs', () => ({ statSync: (_path: string, options: unknown) => {
  expect(options).toEqual({ throwIfNoEntry: false });
  return h.bytes === null ? undefined : { size: h.bytes };
} }));
vi.mock('electron', () => ({
  app: { getPath: () => '/profile' },
  BrowserWindow: class extends EventEmitter {
    record: (typeof h.windows)[number];
    destroyed = false;
    visible = false;
    webContents = { setWindowOpenHandler: (handler: () => unknown) => { this.record.openHandler = handler; } };
    constructor(options: Record<string, unknown>) {
      super();
      if (h.constructorFails) throw new Error('no display');
      this.record = { options, url: '', did: [], emit: (name, event) => { this.emit(name, event); }, openHandler: () => null, destroy: () => { this.destroy(); } };
      h.windows.push(this.record);
    }
    loadURL(url: string): Promise<void> { this.record.url = url; return h.loadFails ? Promise.reject(new Error('blocked')) : Promise.resolve(); }
    show(): void { this.visible = true; this.record.did.push('show'); }
    showInactive(): void { this.visible = true; this.record.did.push('showInactive'); }
    moveTop(): void { this.record.did.push('moveTop'); }
    isVisible(): boolean { return this.visible; }
    hide(): void { this.record.did.push('hide'); }
    destroy(): void { this.destroyed = true; this.record.did.push('destroy'); }
    isDestroyed(): boolean { return this.destroyed; }
  },
}));
vi.mock('@sarvinbox/core', async () => ({
  ...(await import('../../../helpers/core-log-helpers')),
  createLogger: () => ({ info: () => {}, warn: (...args: unknown[]) => { h.log.push(JSON.stringify(args)); } }),
}));
vi.mock('../../../../electron/services/single-child', () => ({ markUpgrading: (on: boolean) => { h.marks.push(on); } }));

let notice: typeof import('../../../../electron/services/upgrade-window');
let hooks: ReturnType<typeof notice.mailboxUpgradeHooks>;
const LARGE = 200 * 1024 * 1024;
const page = (): string => decodeURIComponent(h.windows[0].url.split(',').slice(1).join(','));
/** Begin an upgrade; the answer says whether the upgrade has been let through. */
function begin(of = hooks): { started: boolean } {
  const state = { started: false };
  void Promise.resolve(of.beforeUpgrade()).then(() => { state.started = true; });
  return state;
}

beforeEach(async () => {
  vi.resetModules(); // each test is a start of the app
  notice = await import('../../../../electron/services/upgrade-window');
  hooks = notice.mailboxUpgradeHooks('sarvinbox-x.db');
  vi.useFakeTimers();
  Object.assign(h, { bytes: LARGE, marks: [], log: [], windows: [], constructorFails: false, loadFails: false });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the notice during a mailbox upgrade', () => {
  it('is on screen before the upgrade begins, and stays until the main window is there', async () => {
    const upgrade = begin();
    expect(h.marks).toEqual([true]); // before anything is waited for
    await vi.advanceTimersByTimeAsync(500);
    expect([h.windows[0].did, upgrade.started]).toEqual([[], false]);
    h.windows[0].emit('ready-to-show');
    await vi.advanceTimersByTimeAsync(0);
    expect([h.windows[0].did, upgrade.started]).toEqual([['show'], false]);
    await vi.advanceTimersByTimeAsync(150);
    expect(upgrade.started).toBe(true);
    hooks.afterUpgrade();
    expect(h.marks).toEqual([true, false]);
    expect(h.windows[0].did).toEqual(['show']);
    // The next account's mailbox: the same notice.
    expect(hooks.beforeUpgrade()).toBeUndefined();
    hooks.afterUpgrade();
    expect(h.windows).toHaveLength(1);
    notice.closeUpgradeWindow();
    notice.closeUpgradeWindow();
    expect(h.windows[0].did).toEqual(['show', 'destroy']);
  });

  // Breaks: a page that can run script, open windows or be closed half way through.
  it('is a page that can do nothing', () => {
    begin();
    const { options, url } = h.windows[0];
    expect(options.webPreferences).toEqual({ sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false, devTools: false });
    expect(options).toMatchObject({ closable: false, resizable: false, show: false });
    expect(h.windows[0].openHandler()).toEqual({ action: 'deny' });
    expect(url).toMatch(/^data:text\/html;charset=utf-8,/);
    expect(page()).toContain('Updating your mailbox');
    expect(page()).toContain("default-src 'none'");
    expect(page()).not.toMatch(/<script|<a |https?:/);
  });

  // Breaks: every start after a small update waits for a window that only flashes up.
  // Not a promise either: the storage opens in one step when nothing is waited for.
  it('is not shown for a small mailbox, but the mark is still set', () => {
    for (const bytes of [null, 0, 1024 * 1024]) {
      h.bytes = bytes;
      expect(hooks.beforeUpgrade()).toBeUndefined();
      hooks.afterUpgrade();
    }
    expect(h.windows).toEqual([]);
    expect(h.marks).toEqual([true, false, true, false, true, false]);
  });

  it('never holds the upgrade up: not when it does not paint, load or exist', async () => {
    const slow = begin();
    await vi.advanceTimersByTimeAsync(2_000 + 150);
    expect(slow.started).toBe(true);
    hooks.afterUpgrade();
    notice.closeUpgradeWindow();
    h.loadFails = true;
    const broken = begin();
    await vi.advanceTimersByTimeAsync(2_000 + 150);
    expect(broken.started).toBe(true);
    hooks.afterUpgrade();
    h.constructorFails = true;
    const none = begin();
    await vi.advanceTimersByTimeAsync(0);
    expect(none.started).toBe(true);
    expect(h.log).toHaveLength(2);
    expect(h.log.join()).not.toMatch(/blocked|no display/); // the kind of error only
  });

  it('does not come back when it went away while it was loading', async () => {
    const upgrade = begin();
    h.windows[0].destroy();
    h.windows[0].emit('ready-to-show');
    await vi.advanceTimersByTimeAsync(0);
    expect(upgrade.started).toBe(true);
    expect(h.windows[0].did).toEqual(['destroy']);
  });

  // Breaks: on Linux, where `closable` does nothing, closing it at startup quits the app
  // instead of opening it: it is the only window there.
  it('cannot be closed by the user', () => {
    begin();
    const event = { preventDefault: vi.fn() };
    h.windows[0].emit('close', event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  // Breaks: it takes the keyboard from a message being written, and stays on top after,
  // for good when the main window was closed meanwhile (macOS).
  it('of an account opened later takes no focus, and goes when the upgrade is over', async () => {
    notice.closeUpgradeWindow(); // the main window came up
    begin();
    h.windows[0].emit('ready-to-show');
    await vi.advanceTimersByTimeAsync(150);
    hooks.afterUpgrade();
    expect(h.windows[0].did).toEqual(['showInactive', 'destroy']);
  });

  // The named regression: with two other accounts, the first upgrade to finish took the
  // notice and the mark away. The next mailbox was changed for minutes with nothing on
  // screen, and a second click on the icon ended the app in the middle of it.
  for (const [when, mainFirst] of [['at startup', false], ['beside the main window', true]] as const) {
    it(`and the mark stay until the last of several mailboxes is done, ${when}`, async () => {
      if (mainFirst) notice.closeUpgradeWindow();
      const other = notice.mailboxUpgradeHooks('sarvinbox-y.db');
      const [first, second] = [begin(), begin(other)];
      expect(h.windows).toHaveLength(1);
      h.windows[0].emit('ready-to-show');
      await vi.advanceTimersByTimeAsync(100);
      // Both wait for the picture, not only the one that asked for it.
      expect([first.started, second.started]).toEqual([false, false]);
      await vi.advanceTimersByTimeAsync(50);
      expect([first.started, second.started]).toEqual([true, true]);
      hooks.afterUpgrade();
      // Written anew, so that the second one has its whole time as well.
      expect(h.marks).toEqual([true, true, true]);
      expect(h.windows[0].did).not.toContain('destroy');
      other.afterUpgrade();
      expect(h.marks).toEqual([true, true, true, false]);
      if (!mainFirst) notice.closeUpgradeWindow();
      expect(h.windows[0].did).toEqual([mainFirst ? 'showInactive' : 'show', 'destroy']);
    });
  }

  // Breaks: the window asks for every account while it loads, so it comes up in the
  // middle of an upgrade; it covered the notice, or took it away.
  it('stays in front when the main window comes up during an upgrade', async () => {
    begin();
    notice.closeUpgradeWindow(); // not painted yet, so not shown yet either
    expect(h.windows[0].did).toEqual([]);
    h.windows[0].emit('ready-to-show');
    await vi.advanceTimersByTimeAsync(150);
    notice.closeUpgradeWindow();
    expect(h.windows[0].did).toEqual(['showInactive', 'moveTop']);
    hooks.afterUpgrade();
    expect(h.windows[0].did).toEqual(['showInactive', 'moveTop', 'destroy']);
  });

  // Breaks: on Windows and Linux the app quits before it could say why it did not start.
  it('is hidden, not destroyed, when the startup failed', () => {
    notice.hideUpgradeWindow(); // none is there
    begin();
    notice.hideUpgradeWindow();
    expect(h.windows[0].did).toEqual(['hide']);
  });
});
