// @vitest-environment happy-dom
import '../../../helpers/dompurify-dom';
import type { Editor } from '@tiptap/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, cleanup, fire, render, settle } from '../../../helpers/render';

// A saved forward reopened from Drafts, in the real composer with its real
// editor and autosave. What breaks if this file fails (compose-4): the mail goes
// out, and is saved again, without the pictures of the message it passes on; or
// opening it tells that message's sender.
const h = vi.hoisted(() => ({ send: vi.fn(), save: vi.fn() }));
vi.mock('../../../../src/store/email-store', async () => {
  const { create } = await import('zustand');
  return { useEmailStore: create(() => ({
    accounts: [{ id: 'work', email: 'me@work.test' }], activeAccountId: 'work', viewAccountId: null, selectedVirtualFolder: null,
    imapConfig: { username: 'me@work.test' }, emails: [], sendEmail: h.send, discardDraft: vi.fn(),
  })) };
});
vi.mock('../../../../src/services/ai-service', () => ({ getDefaultProvider: () => null }));
vi.mock('../../../../src/hooks/usePgpCompose', () => ({ usePgpCompose: () => ({ state: { available: false, encrypt: false, request: undefined }, settled: async () => true }) }));
vi.mock('../../../../src/utils/attachment-reminder', () => ({ checkAttachmentBeforeSend: vi.fn(async () => true) }));
vi.mock('../../../../src/components/EmailInput', () => ({ EmailInput: () => null }));
vi.mock('../../../../src/components/SmtpNotConfiguredBanner', () => ({ SmtpNotConfiguredBanner: () => null }));

const { ComposeEmail } = await import('../../../../src/components/ComposeEmail');
const { savedDraftContent } = await import('../../../../src/utils/saved-draft-content');

const PICTURE = 'https://shop.test/shoes.png?a=1&amp;b=2';
const SAVED = `<p>Look at these</p><blockquote><p><strong>---------- Forwarded Message ----------</strong></p><table><tbody><tr><td>Sale</td></tr></tbody></table><img src="${PICTURE}" alt="Shoes"></blockquote>`;
let loaded: string[];

async function reopen() {
  const content = (await savedDraftContent({ id: 'd', contentType: 'html', rawBody: SAVED }))!;
  const view = render(<ComposeEmail mode="new" onClose={vi.fn()} draft={{
    ...content, to: 'friend@example.test', cc: '', subject: 'Fwd: Sale', replyToEmail: undefined, mode: 'new', isInline: false, draftMessageId: '<d@test>', accountId: 'work',
  } as never} />);
  await settle();
  return view;
}
const send = async (view: ReturnType<typeof render>) => {
  fire(view.find('.ProseMirror'), 'keydown', { key: 'Enter', metaKey: true });
  await settle();
  return h.send.mock.calls[0]![0].htmlBody as string;
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  h.send.mockResolvedValue(undefined);
  h.save.mockResolvedValue({ success: true, messageId: '<new@test>' });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { drafts: { save: h.save, delete: vi.fn(async () => ({ success: true })) }, emails: {}, agent: {} } });
  loaded = [];
  const set = Element.prototype.setAttribute;
  vi.spyOn(Element.prototype, 'setAttribute').mockImplementation(function setAttribute(this: Element, name: string, value: string) {
    if (this.tagName === 'IMG' && name === 'src' && this.ownerDocument === document) loaded.push(value);
    set.call(this, name, value);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, 'electronAPI');
});

describe('a saved forward with pictures from the internet', () => {
  it('is sent with them, changed or not', async () => {
    const view = await reopen();
    expect(view.container.textContent).toContain('Pictures in the quoted message are not loaded here');
    expect(await send(view)).toContain(`src="${PICTURE}"`);
    expect(loaded).toEqual([]);
  });

  it('is saved with them after an edit, and closing it unchanged saves nothing', async () => {
    const first = await reopen();
    first.unmount();
    await settle();
    expect(h.save).not.toHaveBeenCalled();

    const view = await reopen();
    fire(view.find('.ProseMirror'), 'keydown', { key: 'a' });
    act(() => { (view.find('.ProseMirror') as unknown as { editor: Editor }).editor.commands.insertContentAt(1, 'Anna, '); });
    await settle();
    view.unmount();
    await settle();
    const { htmlBody } = h.save.mock.calls[0]![0];
    expect(htmlBody).toContain('Anna, Look at these');
    expect(htmlBody).toContain(`src="${PICTURE}"`);
    expect(htmlBody).not.toContain('data-remote-src');
    expect(loaded).toEqual([]);
  });
});

// Breaks (LT-065): the signature of a forward finished from Drafts stands under the whole
// forwarded message, and nothing said so.
describe('the signature of a saved forward', () => {
  const SIGNED = '<div>Asha Kapoor<br>Acme</div>';
  const NOTE = 'Your signature goes above the forwarded message.';
  const withSignature = () => localStorage.setItem('sarvinbox-settings', JSON.stringify({ signatureEnabled: true, signatures: [{ id: 's', name: 'Work', html: SIGNED }], defaultSignatureNew: 's', defaultSignatureReply: 's' }));

  it('goes between the note and the forwarded message, as the composer says', async () => {
    withSignature();
    const view = await reopen();
    expect(view.container.textContent).toContain(NOTE);
    const html = await send(view);
    const at = ['Look at these', 'Asha Kapoor', 'Forwarded Message', 'Sale', PICTURE].map((part) => html.indexOf(part));
    expect(at.every((position) => position >= 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(html.match(/Asha Kapoor/g)).toHaveLength(1);
    // The table is of the message passed on: nothing is drawn on it.
    expect(html).not.toContain('border-top');
  });

  it('is at the end once the user took the forwarded message out, and without a signature nothing is said', async () => {
    const plain = await reopen();
    expect(plain.container.textContent).not.toContain(NOTE);
    plain.unmount();
    withSignature();
    const view = await reopen();
    act(() => { (view.find('.ProseMirror') as unknown as { editor: Editor }).editor.commands.setContent('<p>Only me</p>', { emitUpdate: true }); });
    await settle();
    expect(view.container.textContent).not.toContain(NOTE);
    expect(await send(view)).toMatch(/Only me<\/p><br><div>Asha Kapoor<br>Acme<\/div>$/);
  });
});
