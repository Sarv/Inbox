// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Sidebar } from '../../../../src/components/Sidebar';
import { useEmailStore } from '../../../../src/store/email-store';
import { setQuietElectronAPI } from '../../../helpers/mail-window';
import { act, cleanup, render } from '../../../helpers/render';

/**
 * How often the sidebar asks how much mail waits in the Outbox.
 *
 * What breaks if this file goes red: the app writes an error into its log every
 * minute while the first account is still being set up, or the Outbox badge does
 * not appear once there is one.
 */

const fresh = { ...useEmailStore.getState() };
const counts = vi.fn(async () => ({ success: true, data: { pending: 2, failed: 1 } }));
const off = vi.fn();
let changed: () => void;
const pass = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  counts.mockClear();
  const folders = { list: vi.fn(async () => ({ success: true, data: [{ id: 'f-inbox', path: 'INBOX', name: 'Inbox' }] })) };
  setQuietElectronAPI({ folders, outbox: { counts, onChanged: vi.fn((listener: () => void) => { changed = listener; return off; }) } });
});
afterEach(() => { cleanup(); act(() => useEmailStore.setState(fresh)); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('the Outbox badge', () => {
  // THE regression (S7-24).
  it('is not counted before there is an account, and is at once when there is one', async () => {
    act(() => useEmailStore.setState({ ...fresh, activeAccountId: null } as never));
    const view = render(<Sidebar />);
    await pass(5 * 60_000);
    expect(counts).not.toHaveBeenCalled();
    act(() => useEmailStore.setState({ activeAccountId: 'work' } as never));
    await pass(0);
    expect(counts).toHaveBeenCalledOnce();
    expect(view.all('button').find((el) => el.textContent?.includes('Outbox'))?.textContent).toContain('3');
    await pass(60_000);
    expect(counts).toHaveBeenCalledTimes(2);
    // A send tells it at once, and a closed window asks no more.
    await act(async () => { changed(); await Promise.resolve(); });
    expect(counts).toHaveBeenCalledTimes(3);
    view.unmount();
    await pass(5 * 60_000);
    expect(counts).toHaveBeenCalledTimes(3);
    expect(off).toHaveBeenCalledOnce();
  });
});
