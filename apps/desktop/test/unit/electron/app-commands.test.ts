import { beforeEach, describe, expect, it, vi } from 'vitest';

import { buildFileMenu, keepAppCommand, settingsItem, takeAppCommand, type AppCommand } from '../../../electron/menu/app-commands';

// What breaks if this file fails: Cmd/Ctrl+N and Cmd/Ctrl+, do nothing, or a composer
// opens minutes after the key was pressed.

type Item = Electron.MenuItemConstructorOptions;
const itemsOf = (menu: Item): Item[] => menu.submenu as Item[];
const click = (item: Item | undefined): void => { (item!.click as () => void)(); };

beforeEach(() => { takeAppCommand(); });

describe('the File menu', () => {
  it('has New Message on every system, and still what the system expects in it', () => {
    const labels = (platform: NodeJS.Platform) => itemsOf(buildFileMenu(vi.fn(), platform)).map((item) => item.label ?? item.role ?? item.type);
    expect(labels('darwin')).toEqual(['New Message', 'separator', 'close']);
    for (const platform of ['win32', 'linux'] as const) {
      expect(labels(platform)).toEqual(['New Message', 'separator', 'Settings…', 'separator', 'quit']);
    }
  });

  it('gives each item its command and its usual keys', () => {
    const run = vi.fn();
    const [message, , settings] = itemsOf(buildFileMenu(run, 'win32'));
    click(message);
    click(settings);
    click(settingsItem(run)); // macOS has it in the app menu
    expect(run.mock.calls).toEqual([['new-message'], ['settings'], ['settings']]);
    expect([message.accelerator, settings.accelerator]).toEqual(['CommandOrControl+N', 'CommandOrControl+,']);
  });
});

describe('a command that waits for the window', () => {
  // Breaks: one click opens a composer again with every reload of the window.
  it('is given out once, and only the last one', () => {
    keepAppCommand('settings');
    keepAppCommand('new-message');
    expect(takeAppCommand()).toBe<AppCommand>('new-message');
    expect(takeAppCommand()).toBeNull();
  });

  it('is forgotten after a minute', () => {
    keepAppCommand('settings', 1_000);
    expect(takeAppCommand(61_000)).toBe<AppCommand>('settings');
    keepAppCommand('settings', 1_000);
    expect(takeAppCommand(61_001)).toBeNull();
  });
});
