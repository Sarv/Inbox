// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoreApi, UseBoundStore } from 'zustand';

import { useNotificationBridge } from '../../../../src/hooks/useNotificationBridge';
import { cleanup, render } from '../../../helpers/render';

/**
 * What main knows about notifications: the choices on Settings → General, and
 * which accounts may notify.
 *
 * What breaks if this file goes red: an account whose notifications were turned
 * off goes on notifying until the next launch, or a click on a notification
 * opens nothing.
 */
const h = vi.hoisted(() => ({ store: null as unknown as UseBoundStore<StoreApi<Record<string, any>>>, open: vi.fn() }));
vi.mock('../../../../src/store/email-store', async () => {
  const { create } = await import('zustand');
  h.store = create<Record<string, any>>()(() => ({}));
  return { useEmailStore: h.store };
});
vi.mock('../../../../src/utils/open-email-from-notification', () => ({ openEmailFromNotification: h.open }));

let click: ((mail: object) => void) | undefined;
const stopListening = vi.fn();
const setConfig = vi.fn(async (_config: Record<string, any>) => ({ success: true }));
const Bridge = () => { useNotificationBridge(); return null; };
const told = () => setConfig.mock.lastCall![0];

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  h.store.setState({ accounts: [{ id: 'a', email: 'a@example.org' }, { id: 'b', email: 'b@example.org', notify: false }], activeAccountId: 'a', selectedFolderId: 'f1', other: 0 }, true);
  (window as unknown as { electronAPI: unknown }).electronAPI = { notifications: { setConfig, onOpenEmail: (listener: typeof click) => { click = listener; return stopListening; } } };
});
afterEach(() => { cleanup(); delete (window as unknown as { electronAPI?: unknown }).electronAPI; });

describe('useNotificationBridge', () => {
  it('tells main the choices and the accounts at the start', () => {
    localStorage.setItem('sarvinbox-settings', JSON.stringify({ desktopNotifications: 'all', notificationSound: false }));
    render(<Bridge />);
    expect(told()).toMatchObject({
      mode: 'all', sound: false, view: { accountId: 'a', folderId: 'f1' },
      accounts: { a: { notify: true, label: 'a@example.org' }, b: { notify: false, label: 'b@example.org' } },
    });
  });

  // Breaks: "Notifications" off in an account's details does nothing before a restart.
  it('tells main at once when an account’s notifications are turned off', () => {
    render(<Bridge />);
    act(() => h.store.setState((s) => ({ accounts: s.accounts.map((a: { id: string }) => (a.id === 'a' ? { ...a, notify: false } : a)) })));
    expect(told().accounts.a.notify).toBe(false);
    setConfig.mockClear();
    act(() => h.store.setState({ other: 1 })); // nothing main needs
    expect(setConfig).not.toHaveBeenCalled();
  });

  // Breaks: settings that cannot be read turn notifications off, or take the window down.
  it('uses the ordinary choices when the settings cannot be read', () => {
    localStorage.setItem('sarvinbox-settings', '{broken');
    render(<Bridge />);
    expect(told()).toMatchObject({ mode: 'important', sound: true, workingHours: { enabled: false } });
  });

  it('opens the mail that was clicked, and stops listening with the window', () => {
    const view = render(<Bridge />);
    click!({ accountId: 'b', emailId: 'm1', threadId: 't1' });
    expect(h.open).toHaveBeenCalledExactlyOnceWith('m1', 'b', 't1');
    view.unmount();
    expect(stopListening).toHaveBeenCalledOnce();
  });
});
