// @vitest-environment happy-dom
import type { Editor } from '@tiptap/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import type { ForwardSource } from '../../../../src/utils/forward-quote';
import type { ReplySource } from '../../../../src/utils/reply-source';
import { act, cleanup, fire, render, settle, typeInto } from '../../../helpers/render';

// The three composers with everything real but the store, the autosave and main:
// the editor, the recipient fields, the toolbar and the keyboard. What each
// block breaks for the user stands over it.
vi.setConfig({ testTimeout: heavyTestTimeout(900) });
const h = vi.hoisted(() => ({
  send: vi.fn(), discardDraft: vi.fn(), discarded: vi.fn(), pickFiles: vi.fn(), contacts: vi.fn(), signature: '', written: true, bodies: [] as Record<string, unknown>[],
}));
vi.mock('../../../../src/store/email-store', async () => {
  const { create } = await import('zustand');
  return { useEmailStore: create(() => ({
    accounts: [{ id: 'work', email: 'me@work.test' }], activeAccountId: 'work', viewAccountId: null, selectedVirtualFolder: null,
    imapConfig: { username: 'me@work.test' }, sendEmail: h.send, discardDraft: h.discardDraft, threadEmails: [], emails: [],
  })) };
});
vi.mock('../../../../src/services/ai-service', () => ({ getDefaultProvider: () => null }));
vi.mock('../../../../src/utils/signatures', async (original) => ({ ...await original<object>(), getSignatureHtml: () => h.signature }));
vi.mock('../../../../src/hooks/useDraftAutosave', () => ({
  useDraftAutosave: () => ({ markDiscarded: () => { h.discarded(); }, markSent: () => undefined, saveChosen: () => undefined, closeAction: () => (h.written ? 'ask' : 'discard') }),
}));
vi.mock('../../../../src/hooks/useForwardAttachments', () => ({ useForwardAttachments: () => ({ blocked: false }) }));
vi.mock('../../../../src/hooks/usePgpCompose', () => ({
  usePgpCompose: () => ({ state: { available: false, encrypt: false, request: undefined }, settled: async () => true }),
}));
vi.mock('../../../../src/utils/attachment-reminder', () => ({ checkAttachmentBeforeSend: vi.fn(async () => true) }));
vi.mock('../../../../src/components/SandboxedEmailBody', () => ({
  SandboxedEmailBody: (props: Record<string, unknown>) => { h.bodies.push(props); return <div data-frame={props.html as string} />; },
}));
vi.mock('../../../../src/components/SmtpNotConfiguredBanner', () => ({ SmtpNotConfiguredBanner: () => null }));

const { ComposeEmail } = await import('../../../../src/components/ComposeEmail');
const { InlineReply } = await import('../../../../src/components/InlineReply');
const { InlineForward } = await import('../../../../src/components/InlineForward');

const RECEIVED: ReplySource & ForwardSource = {
  id: 'row-1', messageId: '<received@test>', threadId: 'thread-1', accountId: 'work', subject: 'Quote', fromAddress: 'client@example.test',
  fromName: 'Client', toAddress: 'me@work.test', ccAddress: null, date: 1_760_000_000, cleanBody: 'Please quote.', rawBody: '<p>Please quote.</p>',
};
const onClose = vi.fn();
type Mode = 'reply' | 'replyAll';
const reply = (over: Partial<ReplySource> = {}, mode: Mode = 'reply', draft?: object) =>
  <InlineReply replyToEmail={{ ...RECEIVED, ...over }} mode={mode} draft={draft as never} onClose={onClose} onModeChange={vi.fn()} />;
const POPUP = ['the popup', () => <ComposeEmail mode="new" onClose={onClose} />] as const;
const REPLY = ['the reply box', () => reply()] as const;
const FORWARD = ['the forward box', () => <InlineForward forwardEmail={RECEIVED} onClose={onClose} />] as const;
const ALL = [POPUP, REPLY, FORWARD];

type View = ReturnType<typeof render>;
const editorOf = (view: View) => (view.find('.ProseMirror') as unknown as { editor: Editor }).editor;
const write = (view: View, text: string) => act(() => { editorOf(view).commands.insertContent(text); });
const named = (view: View, name: string) => view.find(`[aria-label="${name}"]`) as HTMLButtonElement;
const button = (view: View, text: string) => view.all('button').find((one) => one.textContent?.trim() === text) as HTMLButtonElement | undefined;
const field = (view: View, which: 'to' | 'cc' | 'bcc') => view.find(`[data-${which}-input] input`) as HTMLInputElement;
const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
const open = async (element: React.JSX.Element) => { const view = render(element); await wait(200); return view; };
const click = async (element: Element | null | undefined) => { fire(element ?? null, 'click'); await settle(); await wait(20); };
const key = async (element: Element | null, init: KeyboardEventInit) => { fire(element, 'keydown', init); await settle(); await wait(20); };
const SEND = { key: 'Enter', metaKey: true };
const sent = () => h.send.mock.calls[0]?.[0] as { to: string[]; cc?: string[]; body: string; htmlBody: string; attachments: { filename: string; content: string }[] };

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  h.signature = '';
  h.written = true;
  h.bodies = [];
  h.send.mockResolvedValue(undefined);
  h.contacts.mockResolvedValue({ success: true, data: { contacts: [] } });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true, value: { dialog: { pickFiles: h.pickFiles }, contacts: { list: h.contacts }, agent: {}, drafts: {}, emails: {} },
  });
});
afterEach(() => { cleanup(); Reflect.deleteProperty(window, 'electronAPI'); });

describe.each(ALL)('the bin of %s', (_name, composer) => {
  // Breaks (W14): one slip beside Attach, and the message is gone without a question.
  it('asks first, and only throws the message away after a yes', async () => {
    const view = await open(composer());
    await click(named(view, 'Discard message'));
    expect(view.find('[role="dialog"]')?.textContent).toContain('Discard this draft?');
    expect(document.activeElement?.textContent).toBe('Cancel');
    await click(button(view, 'Cancel'));
    expect(view.find('[role="dialog"]')).toBeNull();
    expect(h.discarded).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    await click(named(view, 'Discard message'));
    await key(document.activeElement, { key: 'Escape' });
    expect(view.find('[role="dialog"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    await click(named(view, 'Discard message'));
    await click(button(view, 'Discard'));
    expect(h.discarded).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // Breaks: a question about an empty message, or again after "Don't ask me again".
  it('does not ask about nothing, nor once told not to', async () => {
    h.written = false;
    let view = await open(composer());
    await click(named(view, 'Discard message'));
    expect(onClose).toHaveBeenCalledTimes(1);
    cleanup();

    h.written = true;
    view = await open(composer());
    await click(named(view, 'Discard message'));
    await click(view.find('[role="dialog"] input[type="checkbox"]'));
    await click(button(view, 'Discard'));
    cleanup();
    view = await open(composer());
    await click(named(view, 'Discard message'));
    expect(view.find('[role="dialog"]')).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(3);
  });
});

describe.each(ALL)('%s, folded and opened again', (_name, composer) => {
  // Breaks (W30): Cmd+Z does nothing after it, or the address half typed in To is gone.
  it('is the same message, with its undo history and what was half typed', async () => {
    const view = await open(composer());
    write(view, 'First words');
    const editor = editorOf(view);
    const to = field(view, 'to');
    if (to) typeInto(to, 'half.typed');
    await click(named(view, 'Minimize'));
    expect(view.find('.ProseMirror')!.closest('.hidden')).not.toBeNull();
    await click(named(view, 'Expand') ?? view.all('button')[0]);
    expect(view.find('.ProseMirror')!.closest('.hidden')).toBeNull();
    expect(editorOf(view)).toBe(editor);
    if (to) expect(field(view, 'to').value).toBe('half.typed');
    act(() => { editor.commands.undo(); });
    expect(editor.getText()).toBe('');
    // The cursor is back in the text, where the user goes on.
    expect(document.activeElement).toBe(view.find('.ProseMirror'));
  });
});

// What breaks if this block fails: "@name" offers nobody in one of the composers,
// a person is named who never gets the mail, or one taken back with Undo still does.
describe.each(ALL)('somebody mentioned in %s', (_name, composer) => {
  const people = () => [...document.querySelectorAll('[role="listbox"] [role="option"]')];

  it('gets the mail, and not after an Undo', async () => {
    h.contacts.mockResolvedValue({ success: true, data: { contacts: [
      { email: 'neha@work.test', name: 'Neha Singh', displayName: null }, { email: 'neha@old.test', name: 'Neha Jain', displayName: null },
    ] } });
    const view = await open(composer());
    act(() => { editorOf(view).commands.focus(); });
    await wait(50);
    write(view, 'Hi @neha');
    await wait(400);
    expect(people().map((row) => row.textContent)).toEqual([expect.stringContaining('Neha Singh'), expect.stringContaining('Neha Jain')]);
    fire(people()[1]!, 'click');
    await settle();
    expect(editorOf(view).getText()).toBe('Hi @Neha Jain ');

    act(() => { editorOf(view).commands.undo(); });
    await wait(400);
    fire(people()[0]!, 'click');
    await wait(50);
    await key(view.find('.ProseMirror'), SEND);
    await wait(50);
    expect(sent().to.filter((entry) => entry.includes('neha'))).toEqual(['Neha Singh <neha@work.test>']);
    expect(sent().htmlBody).toMatch(/<a [^>]*href="mailto:neha@work\.test"[^>]*>@Neha Singh<\/a>/);
  });
});

// THE report, answering the sender alone: somebody in Cc of the message who is no contact was not offered.
describe.each([
  REPLY[0], 'the popup',
])('"@" in a reply in %s', (where) => {
  it('offers who else is on the message', async () => {
    const message = { ccAddress: 'me@work.test, Abhilash Kurian <abhi@other.test>' };
    const view = await open(where === REPLY[0] ? reply(message)
      : <ComposeEmail mode="reply" replyToEmail={{ ...RECEIVED, ...message } as never} onClose={onClose} />);
    act(() => { editorOf(view).commands.focus('end'); });
    await wait(50);
    write(view, '@abhi');
    await wait(400);
    expect([...document.querySelectorAll('[role="listbox"] [role="option"]')].map((row) => row.textContent)).toEqual(['AKAbhilash Kurianabhi@other.test']);
  });
});

describe('the popup', () => {
  // Breaks (W30): undo is lost by switching to the full window.
  it('keeps its undo history in full screen', async () => {
    const view = await open(POPUP[1]());
    write(view, 'First words');
    const editor = editorOf(view);
    await click(named(view, 'Full screen'));
    expect(editorOf(view)).toBe(editor);
    expect(named(view, 'Exit full screen')).not.toBeNull();
    act(() => { editor.commands.undo(); });
    expect(editor.getText()).toBe('');
  });

  // Breaks (W2, SET-D38): under a tall signature there is no room to write: the
  // text, the signature and the quote each took their height, and the text got none.
  it('has one scrolling message area, with room of its own, for text, signature and quote', async () => {
    h.signature = '<table><tr><td>Asha</td></tr></table>';
    const view = await open(<ComposeEmail mode="reply" replyToEmail={RECEIVED} onClose={onClose} />);
    const area = view.find('[data-compose-message]')!;
    expect(area.className).toMatch(/min-h-\[\d+px\]/);
    expect(area.className).toContain('overflow-y-auto');
    expect(area.contains(view.find('.ProseMirror'))).toBe(true);
    const frames = [...area.querySelectorAll('[data-frame]')].map((frame) => frame.getAttribute('data-frame'));
    expect(frames).toHaveLength(2);
    expect(frames[0]).toContain('Asha');
    expect(frames[1]).toContain('Please quote.');
    // Its own pictures load, and it lies on the composer's ground, dark or light.
    expect(h.bodies.find((props) => String(props.html).includes('Asha'))).toMatchObject({ transparentCanvas: true, blockRemoteImages: false });
    // The format bar stays in view: nothing between it and the area cuts its overflow.
    const bar = area.querySelector('.sticky')!;
    for (let box = bar.parentElement!; box !== area; box = box.parentElement!) expect(box.className).not.toMatch(/overflow-(hidden|auto|y-auto)/);
  });

  // Breaks: a reply opens with the cursor in To, and the first words go there.
  it('starts a reply in its text, and a new message in To', async () => {
    let view = await open(<ComposeEmail mode="reply" replyToEmail={RECEIVED} onClose={onClose} />);
    expect(document.activeElement).toBe(view.find('.ProseMirror'));
    cleanup();
    view = await open(POPUP[1]());
    expect(document.activeElement).toBe(field(view, 'to'));
  });
});

describe('one rule for the Send button and its key', () => {
  // Breaks (W12, W23): the button is grey and nobody says why, while the key
  // sends the same message, empty.
  it.each([POPUP, FORWARD])('without anybody to send to, %s says so and sends nothing', async (_name, composer) => {
    const view = await open(composer());
    write(view, 'Hello');
    expect(button(view, 'Send')!.disabled).toBe(true);
    await key(view.find('.ProseMirror'), SEND);
    expect(h.send).not.toHaveBeenCalled();
    expect(view.find('p[role="alert"]')?.textContent).toMatch(/\w/);
    expect(document.activeElement).toBe(field(view, 'to'));
    typeInto(field(view, 'to'), 'friend@example.test');
    await settle();
    expect(view.find('p[role="alert"]')).toBeNull();
    expect(button(view, 'Send')!.disabled).toBe(false);
  });

  it.each([POPUP, REPLY])('with nothing written, %s says so and sends nothing', async (_name, composer) => {
    const view = await open(composer());
    if (field(view, 'to')) typeInto(field(view, 'to'), 'friend@example.test');
    const subject = view.find('[data-compose-subject]');
    if (subject) typeInto(subject, 'Only a subject');
    await settle();
    expect(button(view, 'Send')!.disabled).toBe(true);
    await key(view.find('.ProseMirror'), SEND);
    expect(h.send).not.toHaveBeenCalled();
    expect(view.find('p[role="alert"]')?.textContent).toMatch(/\w/);
  });

  // Breaks: a mail to Cc alone, or with only a file in it, can never be sent.
  it('sends to Cc alone, with a file and no text', async () => {
    h.pickFiles.mockResolvedValue({ success: true, data: [{ filename: 'plan.pdf', content: 'JVBERg==', contentType: 'application/pdf', encoding: 'base64', size: 4 }] });
    const view = await open(POPUP[1]());
    await click(button(view, 'Cc'));
    expect(document.activeElement).toBe(field(view, 'cc'));
    typeInto(field(view, 'cc'), 'friend@example.test');
    await click(named(view, 'Attach files'));
    expect(button(view, 'Send')!.disabled).toBe(false);
    await click(button(view, 'Send'));
    expect(sent()).toMatchObject({ to: [], cc: ['friend@example.test'], attachments: [expect.objectContaining({ filename: 'plan.pdf' })] });
  });

  // Breaks (W15, x-writing-1): a wrong address is left out in silence and the rest is sent.
  it.each([POPUP, FORWARD])('names an address that is none in %s, and stays on to say so', async (_name, composer) => {
    const view = await open(composer());
    write(view, 'Hello');
    typeInto(field(view, 'to'), 'friend@example.test, not-an-address');
    await settle();
    expect(button(view, 'Send')!.disabled).toBe(false);
    await click(button(view, 'Send'));
    expect(h.send).not.toHaveBeenCalled();
    expect(view.find('p[role="alert"]')?.textContent).toContain('not-an-address');
  });

  // Breaks (LT-071): the popup in a small window has two scroll bars side by side as soon as
  // the line that says why it was not sent stands over the buttons.
  it('has room in the popup for every field, that line and some text', async () => {
    const view = await open(POPUP[1]());
    await click(button(view, 'Cc'));
    await click(button(view, 'Bcc'));
    typeInto(field(view, 'to'), 'not-an-address');
    await click(button(view, 'Send'));
    expect(view.find('p[role="alert"]')).not.toBeNull();
    const px = (pattern: RegExp, element: Element | null) => Number(pattern.exec(element!.className)?.[1]);
    const text = view.find('[data-compose-message]');
    const rows = [...text!.previousElementSibling!.querySelectorAll('span.min-h-\\[44px\\]')].map((label) => px(/min-h-\[(\d+)px\]/, label) + 1);
    expect(rows).toHaveLength(4);
    // What the rest takes, as measured in the app: the title, the sender with the note
    // under it, that line when it is two lines long, the buttons and the frame.
    const rest = 41 + 54 + 40 + 49 + 2;
    const needed = rows.reduce((sum, row) => sum + row, px(/min-h-\[(\d+)px\]/, text) + rest);
    expect(px(/min-h-\[min\((\d+)px,/, view.find('[data-composer]'))).toBeGreaterThanOrEqual(needed);
  });
});

describe('the text part of a sent message', () => {
  // Breaks (W13): whoever reads mail as text gets neither signature nor quote, and lists and links are lost.
  it.each([
    ['a reply in the popup', <ComposeEmail key="a" mode="reply" replyToEmail={RECEIVED} onClose={onClose} />],
    ['the reply box', reply()],
    ['the forward box', FORWARD[1]()],
  ])('has everything the message has: %s', async (_name, element) => {
    h.signature = '<p>Asha Rao, Acme</p>';
    const view = await open(element);
    if (field(view, 'to') && !view.container.textContent!.includes('Client')) typeInto(field(view, 'to'), 'friend@example.test');
    write(view, '<p>See <a href="https://example.test/x">this</a></p><ul><li>one</li></ul>');
    await key(view.find('.ProseMirror'), SEND);
    const { body, htmlBody } = sent();
    for (const part of ['See this', 'https://example.test/x', 'one', 'Asha Rao, Acme', 'Please quote.']) expect(body).toContain(part);
    expect(htmlBody).toContain('Asha Rao, Acme');
    expect(body).not.toContain('<p>');
  });
});

describe('a reply that was begun in another mail app', () => {
  const PHONE = {
    to: 'client@example.test', draftMessageId: '<phone@work.test>', attachments: [],
    htmlContent: '<div>Yes, gladly.</div><div class="gmail_quote"><div>Am Di., 1. Dez. 2026 schrieb Client:</div><blockquote class="gmail_quote">Please quote.</blockquote></div>',
  };
  const times = (text: string, part: string) => text.split(part).length - 1;

  // THE regression of W-4: the phone puts the message into the draft, the reply box
  // added it once more, and the client read his own words twice. Written on here,
  // the draft is known for what it is the next time too, in any language.
  it('goes out with the message once, and the signature above it', async () => {
    h.signature = '<p>Asha Rao, Acme</p>';
    let view = await open(reply({}, 'reply', PHONE));
    expect(view.container.textContent).toContain('Your signature goes above the quoted message.');
    const saved = editorOf(view).getHTML();
    cleanup();

    view = await open(reply({}, 'reply', { ...PHONE, htmlContent: saved }));
    await key(view.find('.ProseMirror'), SEND);
    const { body, htmlBody } = sent();
    for (const text of [body, htmlBody]) {
      expect(times(text, 'Please quote.')).toBe(1);
      const places = ['Yes, gladly.', 'Asha Rao, Acme', 'Am Di., 1. Dez. 2026 schrieb Client:', 'Please quote.'].map((part) => text.indexOf(part));
      expect(places).not.toContain(-1);
      expect(places).toEqual([...places].sort((a, b) => a - b));
    }
    expect(htmlBody).toContain('<blockquote type="cite" style="');
  });

  // Breaks: a reply written here, whose draft never holds the message, goes out
  // without it; so does one with a quote the user made with the button.
  it('still quotes the message where the draft does not', async () => {
    const view = await open(reply({}, 'reply', { ...PHONE, htmlContent: '<p>You wrote:</p><blockquote><p>by Friday</p></blockquote><p>Yes.</p>' }));
    expect(view.container.textContent).not.toContain('Your signature goes above');
    await key(view.find('.ProseMirror'), SEND);
    expect(times(sent().body, 'Please quote.')).toBe(1);
    expect(sent().htmlBody).toContain('by Friday');
  });
});

describe.each(ALL)('Escape in %s', (_name, composer) => {
  // Breaks (W22): the first Escape, meant for the open menu or list, asks to close the message.
  it('closes an open menu first, and the message after it', async () => {
    const view = await open(composer());
    write(view, 'Hello');
    if (field(view, 'to')) typeInto(field(view, 'to'), 'friend@example.test');
    await settle();
    await click(view.byLabel('Remind me if no reply'));
    expect(button(view, 'Pick date & time…') ?? view.all('button').find((one) => one.textContent?.includes('In 3 days'))).toBeTruthy();
    await key(view.find('.ProseMirror'), { key: 'Escape' });
    expect(view.all('button').some((one) => one.textContent?.includes('In 3 days'))).toBe(false);
    expect(view.find('[role="dialog"]')).toBeNull();
    await key(view.find('.ProseMirror'), { key: 'Escape' });
    expect(view.find('[role="dialog"]')?.textContent).toContain('Save this draft?');
  });
});

describe('what the reply box says when it closes', () => {
  // THE regression of W-3 beside the list: a text put aside with "Save draft" was
  // closed like one thrown away, and did not open any more until a restart.
  it.each([['Save draft', { kept: true }], ['Discard', { dismissed: true }]])('after "%s"', async (answer, said) => {
    const view = await open(reply());
    write(view, 'Hello');
    await key(view.find('.ProseMirror'), { key: 'Escape' });
    await click(button(view, answer));
    expect(onClose).toHaveBeenCalledExactlyOnceWith(said);
  });
});

describe('Escape over the people found', () => {
  it('closes their list, and keeps the message and what was typed', async () => {
    h.contacts.mockResolvedValue({ success: true, data: { contacts: [{ id: 'c', email: 'johanna@x.com', name: 'Johanna', displayName: null }] } });
    const view = await open(POPUP[1]());
    typeInto(field(view, 'to'), 'joh');
    await wait(400);
    expect(view.find('[role="listbox"]')?.textContent).toContain('Johanna');
    await key(field(view, 'to'), { key: 'Escape' });
    expect(view.find('[role="listbox"]')).toBeNull();
    expect(field(view, 'to').value).toBe('joh');
    expect(view.find('[role="dialog"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('the head of the reply box', () => {
  // Breaks (W28): "Edit Recipients" opens the fields and the next words go into the text.
  it('puts the cursor into To when the people are opened', async () => {
    const view = await open(reply({ ccAddress: 'boss@example.test' }, 'replyAll'));
    await click(view.find('[aria-expanded="false"]'));
    await click(button(view, 'Edit Recipients'));
    expect(document.activeElement).toBe(field(view, 'to'));
    await click(view.find('[data-composer] .truncate')!.closest('button'));
    await click(button(view, 'Hide Recipients'));
    expect(field(view, 'to')).toBeNull();
    // The folded Cc line opens the same fields.
    await click(view.all('button').find((one) => one.textContent?.startsWith('Cc:')));
    expect(document.activeElement).toBe(field(view, 'to'));
  });

  // Breaks (W22): Escape on the open menu asks to close the reply.
  it('closes its menu on Escape and on a click elsewhere', async () => {
    const view = await open(reply());
    const menu = () => view.find('[aria-expanded]')!;
    await click(menu());
    await key(menu(), { key: 'Escape' });
    expect(button(view, 'Edit Recipients')).toBeUndefined();
    expect(view.find('[role="dialog"]')).toBeNull();
    await click(menu());
    fire(document.body, 'mousedown');
    await settle();
    expect(button(view, 'Edit Recipients')).toBeUndefined();
  });

  // Breaks (W27): the name is gone, "Doe, Jane" counts as two people, or a reply
  // to one person is shown as Reply All.
  it('names the person, and shows Reply All only for several', async () => {
    let view = await open(reply({}, 'replyAll', { to: '"Doe, Jane" <jane@example.org>', cc: '', subject: 'Re: Quote', htmlContent: '<p>Hi Jane</p>', attachments: [] }));
    const head = () => view.find('[data-composer] .truncate')!.closest('button')!;
    expect(head().textContent).toBe('Doe, Jane');
    expect(head().querySelector('.lucide-reply-all')).toBeNull();
    cleanup();
    view = await open(reply({ ccAddress: 'boss@example.test' }, 'replyAll'));
    expect(head().textContent).toBe('Client');
    expect(head().querySelector('.lucide-reply-all')).not.toBeNull();
  });

  // Breaks (W27): a reopened reply is written on before its first word.
  it('goes on at the end of a reopened reply', async () => {
    const view = await open(reply({}, 'reply', { to: 'client@example.test', cc: '', subject: 'Re: Quote', htmlContent: '<p>Hi Jane</p><p>second</p>', attachments: [] }));
    expect(document.activeElement).toBe(view.find('.ProseMirror'));
    write(view, ' and more');
    expect(editorOf(view).getText()).toBe('Hi Jane\n\nsecond and more');
  });
});

describe.each(ALL)('a picture pasted into %s', (_name, composer) => {
  const paste = async (view: View, files: File[], html = '') => {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { files, items: [], types: ['Files'], getData: (type: string) => (type === 'text/html' ? html : '') } });
    act(() => { view.find('.ProseMirror')!.dispatchEvent(event); });
    await wait(30);
  };
  const png = (bytes: string) => new File([bytes], 'image.png', { type: 'image/png' });

  // Breaks (W10): pasting a screenshot does nothing, and nobody says so.
  it('becomes an attachment, and says so', async () => {
    const view = await open(composer());
    await paste(view, [png('one')]);
    expect(view.find('[data-compose-files]')?.textContent).toContain('The picture you pasted is attached to the message.');
    await paste(view, [png('two')]);
    expect(view.find('[data-compose-files]')?.textContent).toContain('image-2.png');
    await click(named(view, 'Remove image.png'));
    expect(view.find('[data-compose-files]')?.textContent).not.toContain('image.png');
    write(view, 'Hello');
    if (field(view, 'to')) typeInto(field(view, 'to'), 'friend@example.test');
    await settle();
    await click(button(view, 'Send'));
    expect(sent().attachments).toEqual([expect.objectContaining({ filename: 'image-2.png', content: btoa('two'), contentType: 'image/png' })]);
  });

  // Breaks: copied cells or a copied page become a picture of themselves.
  it('is left out where text came with it', async () => {
    const view = await open(composer());
    await paste(view, [png('one')], '<p>Copied words</p>');
    expect(view.find('[data-compose-files]')).toBeNull();
    expect(editorOf(view).getText()).toContain('Copied words');
  });

  // Breaks: a picture that cannot be read is dropped in silence.
  it('that cannot be read says what to do', async () => {
    const view = await open(composer());
    vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementationOnce(function fail(this: FileReader) { this.onerror?.({} as never); });
    await paste(view, [png('one')]);
    expect(view.find('[data-compose-files]')?.textContent).toContain('Save it as a file and attach it.');
  });
});
