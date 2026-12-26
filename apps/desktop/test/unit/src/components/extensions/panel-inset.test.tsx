// @vitest-environment happy-dom
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { besidePanel, PANEL_INSET_PROPERTY, usePanelInset } from '../../../../../src/components/extensions/panel-inset';
import { act, cleanup, render } from '../../../../helpers/render';

/**
 * How far the extension panel reaches in from the right edge.
 *
 * What breaks if this file goes red: extension cards cover the open panel (its buttons with
 * them), or stay pushed aside after the panel is closed.
 */

let left = 0;
let resized: Array<() => void> = [];
let disconnected = 0;
let observed: Element[] = [];

const inset = () => document.documentElement.style.getPropertyValue(PANEL_INSET_PROPERTY);

function Panel({ shown }: { shown: boolean }) {
  const ref = useRef<HTMLElement>(null);
  usePanelInset(ref, shown);
  return <div>{shown && <aside ref={ref} />}</div>;
}

beforeEach(() => {
  resized = [];
  observed = [];
  disconnected = 0;
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resized.push(callback); }
    observe(element: Element) { observed.push(element); }
    disconnect() { disconnected += 1; }
  });
  vi.stubGlobal('innerWidth', 1200);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ left }) as DOMRect);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('usePanelInset', () => {
  // Breaks: the cards stay in the corner, on top of the panel.
  it('publishes it while a panel is open, and follows it', () => {
    left = 860;
    const view = render(<Panel shown />);
    expect(inset()).toBe('340px');

    // Dragged wider, then the window made narrower.
    left = 700;
    act(() => resized.forEach((callback) => callback()));
    expect(inset()).toBe('500px');
    vi.stubGlobal('innerWidth', 1000);
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(inset()).toBe('300px');
    // Its row too: the panel moves without changing size when a pane beside it opens.
    expect(observed.map((element) => element.tagName)).toEqual(['ASIDE', 'DIV']);

    view.rerender(<Panel shown={false} />);
    expect(inset()).toBe('');
    expect(disconnected).toBe(1);
  });

  it('publishes nothing without a panel, and never a distance below zero', () => {
    const view = render(<Panel shown={false} />);
    expect(inset()).toBe('');
    left = 1300;
    view.rerender(<Panel shown />);
    expect(inset()).toBe('0px');
  });

  // Breaks: the cards ignore the panel, or leave a narrow window to make room for it.
  it('is what a card in that corner keeps clear of', () => {
    expect(besidePanel('340px')).toContain(`calc(1rem + var(${PANEL_INSET_PROPERTY}, 0px))`);
    expect(besidePanel('340px')).toContain('calc(100vw - 340px - 1rem)');
  });

  // Breaks: closing the whole sidebar leaves the cards floating in the middle.
  it('takes it away with the panel', () => {
    left = 860;
    render(<Panel shown />).unmount();
    expect(inset()).toBe('');
  });
});
