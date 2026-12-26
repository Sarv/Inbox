// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AliasEditor } from '../../../../../src/components/settings/AliasEditor';
import { cleanup, fire, render, typeInto } from '../../../../helpers/render';

// What breaks if this file fails: an address that cannot be used is refused
// without the user seeing why, because the reason stands below the dialog's edge (W30).
const original = Element.prototype.scrollIntoView;
afterEach(() => { cleanup(); Element.prototype.scrollIntoView = original; });

describe('the send-as addresses of an account', () => {
  it('brings the reason an address was refused into view', () => {
    const shown: Array<[string | null, unknown]> = [];
    Element.prototype.scrollIntoView = function scroll(this: Element, how?: unknown) { shown.push([this.getAttribute('role'), how]); };
    const onChange = vi.fn();
    const view = render(<AliasEditor accountEmail="asha@example.com" identities={['asha@example.com', 'sales@example.com']} onChange={onChange} />);
    const input = view.byLabel('New send-as address') as HTMLInputElement;
    expect(shown).toEqual([]);

    typeInto(input, 'not an address');
    fire(view.byLabel('Add send-as address'), 'click');
    expect(view.find('[role="alert"]')?.textContent).toBeTruthy();
    expect(shown).toEqual([['alert', { block: 'nearest' }]]);

    typeInto(input, 'team@example.com');
    expect(view.find('[role="alert"]')).toBeNull();
    fire(view.byLabel('Add send-as address'), 'click');
    expect(onChange).toHaveBeenCalledExactlyOnceWith(['sales@example.com', 'team@example.com']);
  });
});
