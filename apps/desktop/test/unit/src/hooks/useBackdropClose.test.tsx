// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useBackdropClose } from '../../../../src/hooks/useBackdropClose';
import { cleanup, fire, render, typeInto, type Mounted } from '../../../helpers/render';

/**
 * Closing a dialog by a click beside it.
 *
 * What breaks if this file fails: a text selection that ends beside a dialog
 * closes it and loses what was typed, a click beside one no longer closes it, or
 * a form that is half filled in goes with one click.
 */
const close = vi.fn();
let view: Mounted;

function Dialog({ keepTyped }: { keepTyped?: boolean }) {
  return <div data-backdrop="" {...useBackdropClose(close, { keepTyped })}><section><input /></section></div>;
}
const backdrop = () => view.find('[data-backdrop]');

beforeEach(() => { close.mockReset(); });
afterEach(cleanup);

describe('useBackdropClose', () => {
  it('closes for a click that began and ended beside the dialog', () => {
    view = render(<Dialog />);
    fire(backdrop(), 'mousedown'); fire(backdrop(), 'click');
    expect(close).toHaveBeenCalledOnce();
  });

  it('does not for a drag from inside, a drag into it, or a click in the dialog', () => {
    view = render(<Dialog />);
    fire(view.find('input'), 'mousedown'); fire(backdrop(), 'click');
    fire(backdrop(), 'mousedown'); fire(view.find('section'), 'click');
    fire(view.find('section'), 'mousedown'); fire(view.find('section'), 'click');
    // A click without its press (an old one was already used up) is not one either.
    fire(backdrop(), 'click');
    expect(close).not.toHaveBeenCalled();
  });

  it('keeps a form with something typed, only where it is asked to', () => {
    view = render(<Dialog keepTyped />);
    typeInto(view.find('input'), 'a');
    fire(backdrop(), 'mousedown'); fire(backdrop(), 'click');
    expect(close).not.toHaveBeenCalled();
    view.unmount();
    view = render(<Dialog />);
    typeInto(view.find('input'), 'a');
    fire(backdrop(), 'mousedown'); fire(backdrop(), 'click');
    expect(close).toHaveBeenCalledOnce();
  });
});
