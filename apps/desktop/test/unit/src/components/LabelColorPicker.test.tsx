// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LabelColorPicker } from '../../../../src/components/LabelColorPicker';
import { LABEL_COLORS } from '../../../../src/config/label-colors';
import { cleanup, fire, render } from '../../../helpers/render';

/**
 * The color picker of labels and accounts. What breaks if this file goes red: an
 * account is saved dozens of times while the user drags in the system's color
 * window, or a screen reader calls the account's color a label's.
 */
afterEach(cleanup);

describe('LabelColorPicker', () => {
  it('offers any color for a label', () => {
    const view = render(<LabelColorPicker value="#123456" onChange={vi.fn()} />);
    fire(view.byLabel('Label color'), 'click');
    expect(view.find('input[type="color"]')).not.toBeNull();
  });

  it('offers only the ready colors where each choice is saved, and answers once', () => {
    const onChange = vi.fn();
    const view = render(<LabelColorPicker value="#123456" onChange={onChange} name="Account color" initial="A" presetsOnly />);
    fire(view.byLabel('Account color'), 'click');
    expect(view.find('input[type="color"]')).toBeNull();
    const swatches = view.all('.grid button');
    expect(swatches).toHaveLength(LABEL_COLORS.length);
    fire(swatches[1]!, 'click');
    expect(onChange).toHaveBeenCalledExactlyOnceWith(LABEL_COLORS[1]);
    expect(view.find('.grid')).toBeNull();
  });
});
