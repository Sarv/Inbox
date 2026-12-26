// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AIStatusBanner } from '../../../../src/components/AIStatusBanner';
import { reportAIHealthy, reportAIUnhealthy } from '../../../../src/services/ai-service';
import { act, cleanup, fire, render } from '../../../helpers/render';

afterEach(() => {
  act(() => reportAIHealthy());
  cleanup();
});

describe('AIStatusBanner', () => {
  // Breaks: the banner says twice that AI is paused, or not at all.
  it.each([
    ['No AI provider connected — AI features are paused.'],
    ['Authentication failed. Check your API key.'],
  ])('says once that AI is paused: %s', (reason) => {
    act(() => reportAIUnhealthy(reason));
    const text = render(<AIStatusBanner onFix={vi.fn()} />).container.textContent!;
    expect(text).toContain(reason);
    expect(text.match(/paused/g)).toHaveLength(1);
  });

  // Breaks: a narrow window cuts the reason off with no way to read the rest.
  it('wraps instead of cutting the reason', () => {
    act(() => reportAIUnhealthy('Authentication failed. Check your API key.'));
    expect(render(<AIStatusBanner onFix={vi.fn()} />).find('.truncate')).toBeNull();
  });

  // Breaks: the x has no name for a screen reader, or a later failure stays hidden.
  it('can be dismissed, and shows the next failure again', () => {
    act(() => reportAIUnhealthy('first'));
    const view = render(<AIStatusBanner onFix={vi.fn()} />);
    fire(view.byLabel('Dismiss (AI stays inactive until fixed)'), 'click');
    expect(view.container.textContent).toBe('');
    act(() => reportAIHealthy());
    act(() => reportAIUnhealthy('second'));
    expect(view.container.textContent).toContain('second');
  });
});
