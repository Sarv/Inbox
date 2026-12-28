// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ openCompose: vi.fn(), openSettings: vi.fn() }));
vi.mock('../../../../src/store/email-store', () => ({ useEmailStore: { getState: () => ({ openCompose: h.openCompose }) } }));

import { useMenuCommands } from '../../../../src/hooks/useMenuCommands';
import { act, cleanup, render, settle } from '../../../helpers/render';

// What breaks if this file fails: New Message and Settings… in the menu do nothing, or
// act behind a dialog or before there is an account.

let waiting: 'new-message' | 'settings' | null;
let listeners: Set<() => void>;
const takeCommand = vi.fn(async () => { const taken = waiting; waiting = null; return taken; });

function App({ ready = true, blocked = false }: { ready?: boolean; blocked?: boolean }) {
  useMenuCommands({ ready, blocked, openSettings: h.openSettings });
  return null;
}
async function menu(command: 'new-message' | 'settings'): Promise<void> {
  waiting = command;
  act(() => { for (const listener of listeners) listener(); });
  await settle();
}

beforeEach(() => {
  vi.clearAllMocks();
  takeCommand.mockImplementation(async () => { const taken = waiting; waiting = null; return taken; });
  waiting = null;
  listeners = new Set();
  (window as any).electronAPI = { appMenu: {
    takeCommand,
    onCommand: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  } };
});
afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  delete (window as any).electronAPI;
});

describe('the application menu', () => {
  it('opens a new message, and the settings', async () => {
    render(<App />);
    await settle();
    await menu('new-message');
    expect(h.openCompose).toHaveBeenCalledExactlyOnceWith('new');
    expect(h.openSettings).not.toHaveBeenCalled();
    await menu('settings');
    expect(h.openSettings).toHaveBeenCalledOnce();
    expect(h.openCompose).toHaveBeenCalledOnce();
  });

  // Breaks: on macOS, Cmd+N with no window opens a window and no message.
  it('does what was asked before this window was there, once it is ready', async () => {
    waiting = 'new-message';
    const view = render(<App ready={false} />);
    await settle();
    expect(takeCommand).not.toHaveBeenCalled();
    view.rerender(<App />);
    await settle();
    expect(h.openCompose).toHaveBeenCalledExactlyOnceWith('new');
    view.rerender(<App />); // another render of the app is not another command
    await settle();
    expect(h.openCompose).toHaveBeenCalledOnce();
  });

  it('does nothing behind a dialog or during onboarding, now or later', async () => {
    const view = render(<App blocked />);
    await settle();
    await menu('new-message');
    view.rerender(<App />);
    const dialog = document.createElement('div');
    dialog.setAttribute('aria-modal', 'true');
    document.body.append(dialog);
    await menu('settings');
    dialog.remove();
    await settle();
    expect(h.openCompose).not.toHaveBeenCalled();
    expect(h.openSettings).not.toHaveBeenCalled();
  });

  it('survives a main process that does not answer, and stops listening when it goes', async () => {
    takeCommand.mockRejectedValueOnce(new Error('no handler'));
    const view = render(<App />);
    await settle();
    await menu('settings');
    expect(h.openSettings).toHaveBeenCalledOnce();
    view.unmount();
    expect(listeners.size).toBe(0);
  });

  it('is left alone in a window without the bridge', () => {
    delete (window as any).electronAPI;
    expect(() => render(<App />)).not.toThrow();
  });
});
