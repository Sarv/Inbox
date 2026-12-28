// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DiskFullBanner } from '../../../../src/components/DiskFullBanner';
import { act, cleanup, fire, render } from '../../../helpers/render';

// On a full disk new mail and drafts fail to save, one by one and out of sight.
// What breaks if this file fails: nobody tells the user why, or the notice stays
// up (or comes back every minute) after they dealt with it.

let report: (full: boolean) => void = () => {};
const unsubscribe = vi.fn();
const setApi = (system: unknown) => { (window as unknown as { electronAPI: unknown }).electronAPI = { system }; };

beforeEach(() => {
  unsubscribe.mockClear();
  setApi({ onDiskFull: (callback: (full: boolean) => void) => { report = callback; return unsubscribe; } });
});
afterEach(() => { cleanup(); document.body.innerHTML = ''; });

const NOTICE = 'Your disk is full. New mail and drafts cannot be saved until you free some space.';

describe('DiskFullBanner', () => {
  it('shows one plain notice while the disk is full, and takes it back by itself', () => {
    const view = render(<DiskFullBanner />);
    expect(view.container.textContent).toBe('');
    act(() => report(true));
    act(() => report(true)); // main repeats it every minute
    expect(view.container.textContent).toBe(NOTICE);
    act(() => report(false));
    expect(view.container.textContent).toBe('');
  });

  it('stays dismissed through the repeats, and returns the next time the disk is full', () => {
    const view = render(<DiskFullBanner />);
    act(() => report(true));
    fire(view.find('button[aria-label="Dismiss"]'), 'click');
    act(() => report(true));
    expect(view.container.textContent).toBe('');

    act(() => report(false));
    act(() => report(true));
    expect(view.container.textContent).toBe(NOTICE);
  });

  it('stops listening when it goes, and does without the bridge', () => {
    render(<DiskFullBanner />);
    cleanup();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    setApi(undefined);
    expect(() => render(<DiskFullBanner />)).not.toThrow();
  });
});
