import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';

vi.mock('../../../../../src/components/email-list/CategoryBadges', () => ({ clearCategoryBadgeCache: vi.fn() }));

import { createEmailsSlice } from '../../../../../src/store/slices/emails-slice';

/** The original of a message, kept in the window for "Show original". */
describe('prefetchRawSource', () => {
  const getRawSource = vi.fn();
  const slice = () => createStore<any>((set, get, api) => (createEmailsSlice as any)(set, get, api));
  beforeEach(() => {
    getRawSource.mockReset().mockResolvedValue({ success: true, data: 'Subject: Hello' });
    vi.stubGlobal('window', { electronAPI: { emails: { getRawSource } } });
  });

  // Breaks: another account's message is asked of the active account (reader-18), or fetched on every open.
  it('asks the owning account once and keeps the answer', async () => {
    const store = slice();
    expect(await store.getState().prefetchRawSource('m1', 'second')).toBeUndefined();
    await store.getState().prefetchRawSource('m1', 'second');
    expect(getRawSource.mock.calls).toEqual([['m1', 'second']]);
    expect(store.getState().rawSourceCache).toEqual({ m1: 'Subject: Hello' });
    expect(store.getState().rawSourceLoading.size).toBe(0);
  });

  // Breaks: offline, the window has no reason to show; or a failure is kept as the message.
  it('answers why it failed, and can be asked again', async () => {
    const store = slice();
    getRawSource.mockResolvedValueOnce({ success: false, error: 'You are offline.' }).mockRejectedValueOnce(new Error('ipc'));
    expect(await store.getState().prefetchRawSource('m1')).toBe('You are offline.');
    expect(await store.getState().prefetchRawSource('m1')).toBeUndefined();
    expect(store.getState().rawSourceCache).toEqual({});
    expect(store.getState().rawSourceLoading.size).toBe(0);
    await store.getState().prefetchRawSource('m1');
    expect(store.getState().rawSourceCache).toEqual({ m1: 'Subject: Hello' });
  });

  // Breaks: two clicks fetch a large message twice at the same time.
  it('does not ask twice at once', async () => {
    const store = slice();
    await Promise.all([store.getState().prefetchRawSource('m1'), store.getState().prefetchRawSource('m1')]);
    expect(getRawSource).toHaveBeenCalledTimes(1);
  });
});
