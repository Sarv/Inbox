// @vitest-environment happy-dom
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings } from '../../../../../src/components/settings/types';
import { cleanup, fire, render, settle } from '../../../../helpers/render';

const accounts = [{ id: 'work', email: 'me@work.test' }, { id: 'home', email: 'me@home.test' }];
vi.mock('../../../../../src/store/email-store', () => ({ useEmailStore: (pick: (state: object) => unknown) => pick({ accounts }) }));
vi.mock('../../../../../src/components/SignatureEditor', () => ({ SignatureEditor: () => null }));

const { SignatureSettings } = await import('../../../../../src/components/settings/SignatureSettings');

let current: AppSettings;
function Page({ initial }: { initial: Partial<AppSettings> }) {
  const [settings, setSettings] = useState(initial as AppSettings);
  current = settings;
  return <SignatureSettings settings={settings} updateSetting={(key, value) => setSettings((old) => ({ ...old, [key]: value }))} />;
}
const open = (over: Partial<AppSettings> = {}) => render(<Page initial={{
  signatureEnabled: true,
  signatures: [{ id: 'a', name: 'Office', html: '<p>Office</p>' }, { id: 'b', name: 'Home', html: '<p>Home</p>' }, { id: 'c', name: 'Empty', html: '<p><br></p>' }],
  defaultSignatureNew: 'a', defaultSignatureReply: 'a',
  accountSignatures: { home: { new: 'b', reply: 'b' }, work: { new: 'a', reply: 'b' } },
  ...over,
}} />);
type View = ReturnType<typeof render>;
const bin = async (view: View, nth: number) => { fire(view.all('[aria-label="Delete signature"]')[nth], 'click'); await settle(); };
const press = async (view: View, text: string) => { fire(view.all('button').find((one) => one.textContent === text)!, 'click'); await settle(); };

afterEach(cleanup);

describe('deleting a signature', () => {
  // Breaks (S7-14): one slip on the bin, and a designed signature is gone.
  it('asks first, and keeps it on Cancel', async () => {
    const view = open();
    await bin(view, 1);
    expect(view.find('[role="dialog"]')?.textContent).toContain('“Home” is removed from every account that uses it.');
    await press(view, 'Cancel');
    expect(current.signatures).toHaveLength(3);
    expect(current.accountSignatures?.home).toEqual({ new: 'b', reply: 'b' });
  });

  // Breaks (SET-D19): the accounts that used it keep pointing at nothing, and
  // send without a signature while Settings says "Use default".
  it('puts the accounts that used it back on the default', async () => {
    const view = open();
    await bin(view, 1);
    await press(view, 'Delete');
    expect(current.signatures.map(({ id }) => id)).toEqual(['a', 'c']);
    expect(JSON.parse(JSON.stringify(current.accountSignatures))).toEqual({ home: {}, work: { new: 'a' } });
    expect(current.defaultSignatureNew).toBe('a');
  });

  // Breaks: the default points at nothing after its signature is deleted, or an
  // empty signature needs a yes to go.
  it('chooses another default, and does not ask about an empty one', async () => {
    const view = open({ accountSignatures: undefined });
    await bin(view, 2);
    expect(view.find('[role="dialog"]')).toBeNull();
    expect(current.signatures.map(({ id }) => id)).toEqual(['a', 'b']);
    await bin(view, 0);
    await press(view, 'Delete');
    expect(current).toMatchObject({ defaultSignatureNew: 'b', defaultSignatureReply: 'b' });
    expect(current.accountSignatures).toBeUndefined();
  });

  // Breaks: a signature that is only a logo is deleted without a question.
  it('asks about a picture as well', async () => {
    const view = open({ signatures: [{ id: 'a', name: 'Logo', html: '<img src="data:image/png;base64,AA==">' }] });
    await bin(view, 0);
    expect(view.find('[role="dialog"]')).not.toBeNull();
  });
});
