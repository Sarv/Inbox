// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

// Escape in a popup.
//
// What breaks if this file goes red: Escape pressed to close a menu also closes
// the message being written under it, or the open email.

import { useEscapeToClose } from '../../../../src/hooks/useEscapeToClose';
import { act, cleanup, render } from '../../../helpers/render';

const close = vi.fn();
function Popup({ open, onClose = close }: { open: boolean; onClose?: () => void }) {
  useEscapeToClose(open, onClose);
  return <button id="in-popup">Copy</button>;
}
const press = (key = 'Escape') => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  act(() => { document.getElementById('in-popup')!.dispatchEvent(event); });
  return event;
};

/**
 * The composers (ComposeEmail, InlineReply, InlineForward) listen like this: on
 * the document, in the capture phase, and without asking whether the key was
 * used already. Only a key that never arrives keeps them open.
 */
const composerCloses = vi.fn();
const composer = (event: KeyboardEvent) => { if (event.key === 'Escape') composerCloses(); };

afterEach(() => {
  document.removeEventListener('keydown', composer, true);
  cleanup();
  vi.clearAllMocks();
});

describe('useEscapeToClose', () => {
  // THE regression: Escape in a menu over an unsent message asked to discard it.
  it('closes the popup and the composer under it never sees the key; the next Escape is the composer\'s', () => {
    document.addEventListener('keydown', composer, true);
    const view = render(<Popup open />);
    expect(press().defaultPrevented).toBe(true);
    expect(close).toHaveBeenCalledOnce();
    expect(composerCloses).not.toHaveBeenCalled();
    view.rerender(<Popup open={false} />);
    press();
    expect(close).toHaveBeenCalledOnce();
    expect(composerCloses).toHaveBeenCalledOnce();
  });

  // Breaks: with two menus open, one press closes both.
  it('one press closes one popup', () => {
    const other = vi.fn();
    render(<><Popup open /><Popup open onClose={other} /></>);
    press();
    expect(close.mock.calls.length + other.mock.calls.length).toBe(1);
  });

  // Breaks: Escape at a warning that came up over an open menu closes the menu
  // and leaves the warning unanswered.
  it('leaves the key to a warning over it', () => {
    render(<><Popup open /><div role="alertdialog" aria-modal="true" /></>);
    expect(press().defaultPrevented).toBe(false);
    expect(close).not.toHaveBeenCalled();
  });

  // Breaks: an open menu eats what is typed, or stays after its owner is gone.
  it('leaves every other key alone, and stops listening once it is gone', () => {
    const view = render(<Popup open />);
    expect(press('e').defaultPrevented).toBe(false);
    view.unmount();
    const button = document.createElement('button');
    button.id = 'in-popup';
    document.body.appendChild(button);
    expect(press().defaultPrevented).toBe(false);
    button.remove();
    expect(close).not.toHaveBeenCalled();
  });

  // Breaks: after a re-render Escape runs an old handler, which closes nothing.
  it('calls the newest handler', () => {
    const newer = vi.fn();
    const view = render(<Popup open />);
    view.rerender(<Popup open onClose={newer} />);
    press();
    expect(newer).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });
});
