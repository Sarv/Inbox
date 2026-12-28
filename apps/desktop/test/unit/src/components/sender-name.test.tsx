// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FromAccountBar } from '../../../../src/components/FromAccountBar';
import { SenderNameField } from '../../../../src/components/settings/SenderNameField';
import { cleanup, fire, render, typeInto } from '../../../helpers/render';

/**
 * The name recipients see: where it is set, and where a composer shows it.
 *
 * What breaks if this file fails: the user cannot give an account its name, a
 * name is saved while it is still being typed, or a composer shows a name other
 * than the one main will send.
 */
beforeEach(() => localStorage.clear());
afterEach(cleanup);

describe('"Name shown to recipients"', () => {
  const field = (over: Partial<Parameters<typeof SenderNameField>[0]> = {}) => {
    const onChange = vi.fn();
    const view = render(<SenderNameField address="asha@example.com" name={undefined} fullName="Asha Rao" onChange={onChange} {...over} />);
    return { view, onChange, input: view.find('input') as HTMLInputElement };
  };

  it('shows what is used while the field is empty', () => {
    const personal = field();
    expect(personal.input.placeholder).toBe('Asha Rao');
    expect(personal.view.container.textContent).toContain('Recipients see: Asha Rao <asha@example.com>');
    cleanup();
    const shared = field({ address: 'support@example.com' });
    expect(shared.input.placeholder).toBe('No name');
    // Breaks: the field sends the user to the page they are on ("Add a name in Settings, Accounts").
    expect(shared.view.container.textContent).toContain('Recipients see only the address. Type a name above.');
    expect(shared.view.container.textContent).not.toContain('Settings');
  });

  it('saves on leaving the field or on Enter, trimmed, and only when it changed', () => {
    const { view, input, onChange } = field({ name: 'Asha' });
    typeInto(input, ' Asha at Work ');
    expect(view.container.textContent).toContain('Recipients see: Asha at Work <asha@example.com>');
    expect(onChange).not.toHaveBeenCalled();
    fire(input, 'keydown', { key: 'Enter' });
    expect(onChange.mock.calls).toEqual([['Asha at Work']]);
    typeInto(input, 'Asha ');
    fire(input, 'focusout');
    expect(onChange).toHaveBeenCalledTimes(1);
    typeInto(input, '');
    fire(input, 'focusout');
    expect(onChange).toHaveBeenLastCalledWith('');
  });
});

describe('the From strip of a composer', () => {
  const account = (over: Record<string, unknown> = {}) => ({ id: 'a', email: 'asha@example.com', imapConfig: {}, smtpConfig: null, smtpConfigured: true, ...over }) as never;
  const strip = (over?: Record<string, unknown>) => render(<FromAccountBar account={account(over)} accounts={[account(over)]} />).container.textContent;

  it('says which name goes with the address', () => {
    expect(strip({ name: 'Asha at Work' })).toContain('Recipients see: Asha at Work <asha@example.com>');
    localStorage.setItem('sarvinbox-settings', JSON.stringify({ profileName: 'Asha Rao' }));
    expect(strip()).toContain('Recipients see: Asha Rao <asha@example.com>');
  });

  it('says so when there is none, never a name made from the address', () => {
    expect(strip()).toContain('Recipients see only the address. Add a name in Settings, Accounts.');
  });
});
