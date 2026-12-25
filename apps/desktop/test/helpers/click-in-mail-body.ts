import { vi } from 'vitest';

import { act } from './render';

/**
 * A click in the text of an open mail. That is a page of its own, so this one
 * hears nothing of the press: it only sees the focus leave for the frame.
 */
export function clickInMailBody(): void {
  const active = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(document.createElement('iframe'));
  act(() => { window.dispatchEvent(new Event('blur')); });
  active.mockRestore();
}
