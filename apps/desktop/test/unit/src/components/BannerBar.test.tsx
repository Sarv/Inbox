// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BannerBar } from '../../../../src/components/BannerBar';
import { act, cleanup, fire, render, type Mounted } from '../../../helpers/render';

// R4 follow-up (4c). The banners' dismiss button is icon-only, so it must name
// itself with the shared Tooltip at the project's 40 ms (CLAUDE.md, UI
// conventions), not the native `title`, which waits about half a second.
// What breaks if this file fails: a user hovering the X does not learn, in
// time, that dismissing hides the banner without fixing anything — or a
// screen reader finds an unnamed button.

let view: Mounted;
const dismissButton = () => view.find('button[aria-label="Dismiss"]') as HTMLButtonElement | null;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); document.body.innerHTML = ''; vi.useRealTimers(); });

const hover = async (element: Element) => {
  // React delivers onMouseEnter from a delegated `mouseover`.
  await act(async () => { element.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
};

describe('BannerBar text', () => {
  // THE regression (S7-10): at 1200 px the end of the sentence, which says what to do, is cut off.
  it('wraps instead of being cut off', () => {
    view = render(<BannerBar tone="danger" icon={null}>Sign in again to go on receiving mail</BannerBar>);
    const text = view.all('span').find((each) => each.textContent?.startsWith('Sign in') && each.children.length === 0)!;
    expect(text.className).not.toContain('truncate');
  });
});

describe('BannerBar dismiss', () => {
  it('names itself in the shared Tooltip within 40 ms, with no native title', async () => {
    const onDismiss = vi.fn();
    view = render(<BannerBar tone="warning" icon={null} onDismiss={onDismiss} dismissTitle="Dismiss (the account stays unsynced until you sign in)">Body</BannerBar>);
    const button = dismissButton();
    expect(button).not.toBeNull();
    expect(button!.hasAttribute('title')).toBe(false);
    expect(button!.getAttribute('type')).toBe('button');

    await hover(button!);
    await act(async () => { vi.advanceTimersByTime(39); });
    expect(document.body.textContent).not.toContain('the account stays unsynced');
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(document.body.textContent).toContain('Dismiss (the account stays unsynced until you sign in)');

    fire(button, 'click');
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('says "Dismiss" when the banner gives no cost', async () => {
    view = render(<BannerBar tone="info" icon={null} onDismiss={vi.fn()}>Body</BannerBar>);
    await hover(dismissButton()!);
    await act(async () => { vi.advanceTimersByTime(40); });
    expect(view.container.textContent).toBe('Body');
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Dismiss');
  });

  it('draws no dismiss without a handler', () => {
    view = render(<BannerBar tone="danger" icon={null}>Body</BannerBar>);
    expect(dismissButton()).toBeNull();
  });
});
