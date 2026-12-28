// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({
  accounts: [{ id: 'home', email: 'asha@example.org' }, { id: 'work', email: 'asha@example.com' }],
  reloadInboxSettings: () => {},
}));
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign((select: (state: unknown) => unknown) => select(store), { getState: () => store }),
}));
vi.mock('../../../../../src/components/SignatureEditor', () => ({
  SignatureEditor: ({ value, onChange }: { value: string; onChange: (html: string) => void }) => (
    <textarea aria-label="Signature text" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

import { Settings } from '../../../../../src/components/settings/Settings';
import { getSignatureHtml } from '../../../../../src/utils/signatures';
import { cleanup, fire, render, toggle, typeInto, type Mounted } from '../../../../helpers/render';

/**
 * Settings, General, Signature: what the choices there put into a message.
 *
 * What breaks if this file goes red: a message goes out with another signature than
 * the one chosen, or with one after "No signature" was chosen or signatures were
 * turned off.
 */
const KEY = 'sarvinbox-settings';
let view: Mounted;
const button = (text: string) => view.all('button').find((b) => b.textContent?.trim() === text);
const choose = (select: Element | null | undefined, value: string) => { (select as HTMLSelectElement).value = value; fire(select as HTMLSelectElement, 'change'); };
const chooser = (text: string) => view.all('label').find((l) => l.textContent?.startsWith(text))?.querySelector('select');

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(KEY, JSON.stringify({
    signatureEnabled: true, defaultSignatureNew: 'long', defaultSignatureReply: 'long',
    signatures: [{ id: 'long', name: 'Long', html: '<p>Asha Rao, Example Ltd</p>' }, { id: 'short', name: 'Short', html: '<p>Asha</p>' }],
  }));
  view = render(<Settings initialTab="general" />);
});
afterEach(() => { cleanup(); localStorage.clear(); });

describe('Settings → General → Signature', () => {
  // Breaks: a choice shows on the page and the next message still carries the old signature.
  it('goes into the next message as chosen, without a Save button', () => {
    choose(chooser('On reply/forward use'), 'short');
    expect(getSignatureHtml('reply')).toBe('<p>Asha</p>');
    expect(getSignatureHtml('new')).toBe('<p>Asha Rao, Example Ltd</p>');
    choose(chooser('For new emails use'), 'short');
    expect(getSignatureHtml('new')).toBe('<p>Asha</p>');
    expect(button('Save Changes')).toBeUndefined();
  });

  // Breaks: an account writes with the signature of the other one.
  it('can differ for one account', () => {
    const [newMail, reply] = view.all('label').filter((l) => /^(New|Reply)Use default/.test(l.textContent ?? '')).slice(2).map((l) => l.querySelector('select'));
    choose(newMail, 'short');
    expect(getSignatureHtml('new', 'work')).toBe('<p>Asha</p>');
    choose(reply, 'short');
    expect(getSignatureHtml('reply', 'work')).toBe('<p>Asha</p>');
    expect(getSignatureHtml('new', 'home')).toBe('<p>Asha Rao, Example Ltd</p>');
  });

  // Breaks (compose-13): "No signature" is chosen, and the first signature goes out all the same.
  it('is none where "No signature" was chosen, and stays elsewhere', () => {
    choose(chooser('On reply/forward use'), '');
    expect(getSignatureHtml('reply')).toBe('');
    expect(getSignatureHtml('new')).toBe('<p>Asha Rao, Example Ltd</p>');
  });

  // Breaks: signatures were turned off and go out all the same.
  it('is left out once signatures are off', () => {
    toggle(view.all('label').find((l) => l.textContent === 'Enable signature')!.querySelector('input')!);
    expect(getSignatureHtml('new')).toBe('');
    expect(getSignatureHtml('reply', 'work')).toBe('');
  });

  // Breaks: half a sentence goes out under a mail while the user is still typing it.
  it('is changed for real only on "Save Changes"', () => {
    typeInto(view.byLabel('Signature text'), '<p>Asha R</p>');
    expect(getSignatureHtml('new')).toBe('<p>Asha Rao, Example Ltd</p>');
    toggle(button('Save Changes')!);
    expect(getSignatureHtml('new')).toBe('<p>Asha R</p>');
  });
});
