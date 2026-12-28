// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SmtpSetup } from '../../../../src/components/SmtpSetup';
import { act, cleanup, fire, render, typeInto, type Mounted } from '../../../helpers/render';

/**
 * The "Set up sending" window.
 *
 * What breaks if this file fails: it does not open from "Set up sending", a text
 * selection that ends beside it closes it and loses the typed server and
 * password, or it cannot be closed at all.
 */
vi.mock('../../../../src/components/SmtpConfigForm', () => ({
  SmtpConfigForm: ({ onVerified }: { onVerified: () => void }) => <><input aria-label="Server" /><button onClick={onVerified}>Verified</button></>,
}));

let view: Mounted;
const dialog = () => view.find('[role="dialog"]');
const open = () => act(() => { document.dispatchEvent(new CustomEvent('sarvinbox:open-smtp-setup')); });
const clickOn = (element: Element | null) => { fire(element, 'mousedown'); fire(element, 'click'); };

beforeEach(() => { view = render(<SmtpSetup />); expect(dialog()).toBeNull(); open(); expect(dialog()).not.toBeNull(); });
afterEach(cleanup);

describe('SmtpSetup', () => {
  it('closes by a click beside it, its Close button, Escape and a verified form', () => {
    clickOn(dialog()); expect(dialog()).toBeNull();
    open(); clickOn(view.byLabel('Close')); expect(dialog()).toBeNull();
    open(); fire(document.body, 'keydown', { key: 'j' }); expect(dialog()).not.toBeNull();
    fire(document.body, 'keydown', { key: 'Escape' }); expect(dialog()).toBeNull();
    open(); clickOn(view.all('button').find((b) => b.textContent === 'Verified')!); expect(dialog()).toBeNull();
  });

  // THE fault (LT-110). Breaks: Escape closes this window AND the composer under it,
  // with the message in it, and the keys typed here go into that message.
  it('takes the keys while it is open, and Escape closes nothing under it', () => {
    clickOn(view.byLabel('Close'));
    const composer = document.createElement('textarea');
    document.body.appendChild(composer);
    composer.focus();
    const under = vi.fn();
    composer.addEventListener('keydown', under);
    document.addEventListener('keydown', under);
    window.addEventListener('keydown', under);
    try {
      open();
      expect(dialog()!.contains(document.activeElement)).toBe(true);
      fire(document.activeElement, 'keydown', { key: 'Escape' });
      expect(dialog()).toBeNull();
      expect(under).not.toHaveBeenCalled();
      // Back in the message, where the next Escape is the composer's again.
      expect(document.activeElement).toBe(composer);
      fire(composer, 'keydown', { key: 'Escape' });
      expect(under).toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', under);
      window.removeEventListener('keydown', under);
      composer.remove();
    }
  });

  it('keeps Tab inside', () => {
    const fields = view.all('[role="dialog"] button, [role="dialog"] input');
    fields.at(-1)!.focus();
    fire(document.activeElement, 'keydown', { key: 'Tab' });
    expect(document.activeElement).toBe(fields[0]);
  });

  it('keeps what was typed: a selection that ends beside it, or a click there, does not close it', () => {
    fire(view.byLabel('Server'), 'mousedown'); fire(dialog(), 'click');
    expect(dialog()).not.toBeNull();
    typeInto(view.byLabel('Server'), 'smtp.x.com');
    clickOn(dialog());
    expect((view.byLabel('Server') as HTMLInputElement).value).toBe('smtp.x.com');
    // The next window starts empty, and a click beside that one closes it.
    fire(document.body, 'keydown', { key: 'Escape' }); open(); clickOn(dialog());
    expect(dialog()).toBeNull();
  });
});
