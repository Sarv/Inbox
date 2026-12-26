// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EmailStore } from '../../../../src/store/types';
import type { ForwardSource } from '../../../../src/utils/forward-quote';
import type { ReplySource } from '../../../../src/utils/reply-source';
import { act, cleanup, fire, render, settle, typeInto } from '../../../helpers/render';

// The three real composers with their real keyboard, close question and
// toolbar. Only the editor, the recipient field and main are replaced.
const h = vi.hoisted(() => ({ send: vi.fn(), discardDraft: vi.fn(), autosave: vi.fn(), saveDraft: vi.fn(), resolveProposal: vi.fn() }));
vi.mock('../../../../src/store/email-store', async () => {
  const { create } = await import('zustand');
  return { useEmailStore: create(() => ({
    accounts: [{ id: 'work', email: 'me@work.test' }, { id: 'home', email: 'me@home.test' }],
    activeAccountId: 'work', viewAccountId: null, selectedVirtualFolder: null, imapConfig: { username: 'me@work.test' },
    sendEmail: h.send, discardDraft: h.discardDraft,
  })) };
});
vi.mock('../../../../src/services/ai-service', () => ({ getDefaultProvider: () => null }));
vi.mock('../../../../src/hooks/useDraftAutosave', () => ({
  useDraftAutosave: (options: { to: string; body: string }) => {
    h.autosave(options);
    return { markDiscarded: () => undefined, markSent: () => undefined, closeAction: () => (options.body.trim() ? 'ask' : 'discard') };
  },
}));
vi.mock('../../../../src/hooks/usePgpCompose', () => ({
  usePgpCompose: () => ({ state: { available: false, encrypt: false, request: undefined }, settled: async () => true }),
}));
vi.mock('../../../../src/utils/attachment-reminder', () => ({ checkAttachmentBeforeSend: vi.fn(async () => true) }));
vi.mock('../../../../src/components/EmailInput', () => ({
  EmailInput: ({ value, onChange, placeholder }: { value: string; onChange: (value: string) => void; placeholder: string }) =>
    <input data-field={placeholder} value={value} onChange={(event) => onChange(event.target.value)} />,
}));
vi.mock('../../../../src/components/RichTextEditor', () => ({
  EMPTY_EDITOR_HTML: '<p></p>',
  RichTextEditor: ({ content, onChange }: { content: string; onChange: (html: string, text: string) => void }) =>
    <textarea className="ProseMirror" value={content} onChange={(event) => onChange(`<p>${event.target.value}</p>`, event.target.value)} />,
}));
vi.mock('../../../../src/components/QuotedOriginalPreview', () => ({ QuotedOriginalPreview: () => null, QuotedOriginalToggle: () => null }));
vi.mock('../../../../src/components/SandboxedEmailBody', () => ({ SandboxedEmailBody: () => null }));
vi.mock('../../../../src/components/SmtpNotConfiguredBanner', () => ({ SmtpNotConfiguredBanner: () => null }));

const { ComposeEmail } = await import('../../../../src/components/ComposeEmail');
const { InlineReply } = await import('../../../../src/components/InlineReply');
const { InlineForward } = await import('../../../../src/components/InlineForward');

const RECEIVED: ReplySource & ForwardSource = {
  id: 'row-1', messageId: '<received@test>', threadId: 'thread-1', accountId: 'work', subject: 'Quote', fromAddress: 'client@example.test',
  fromName: 'Client', toAddress: 'me@work.test', ccAddress: null, date: 1_760_000_000, cleanBody: 'Please quote.', rawBody: '<p>Please quote.</p>',
};
const AI_DRAFT = {
  to: 'client@example.test', cc: '', subject: 'Re: Quote', htmlContent: '<p>AI answer nobody read.</p>', attachments: [],
  isAIDraft: true, agentDecisionId: 'decision-1',
};
const closed = { popup: vi.fn(), reply: vi.fn(), forward: vi.fn() };
const box = (view: ReturnType<typeof render>, id: string) => {
  const root = view.find(`#${id}`)!;
  return {
    text: () => root.querySelector<HTMLTextAreaElement>('.ProseMirror')!,
    field: (name: string) => root.querySelector<HTMLInputElement>(`[data-field="${name}"]`)!,
    button: (title: string) => root.querySelector<HTMLButtonElement>(`[aria-label="${title}"]`)!,
  };
};
const sentTo = () => h.send.mock.calls.map(([payload]) => (payload as Parameters<EmailStore['sendEmail']>[0]).to);
const SEND = { key: 'Enter', metaKey: true };

/** A conversation whose AI draft opened by itself, and a popup over it. */
function mount() {
  const view = render(
    <>
      <main tabIndex={-1} />
      <div id="reply"><InlineReply replyToEmail={RECEIVED} mode="reply" draft={AI_DRAFT} onClose={closed.reply} onModeChange={vi.fn()} /></div>
      <div id="popup"><ComposeEmail mode="new" onClose={closed.popup} /></div>
    </>,
  );
  const popup = box(view, 'popup');
  typeInto(popup.field('Recipients'), 'new@example.test');
  typeInto(popup.text(), 'A new message');
  return { view, popup, reply: box(view, 'reply') };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  h.send.mockResolvedValue(undefined);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true, value: { agent: { resolveProposal: h.resolveProposal }, drafts: {}, emails: {} },
  });
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'electronAPI');
});

describe('an AI draft in the conversation and a popup over it', () => {
  // Breaks (compose-1): the new mail goes out and so does the AI reply that
  // opened by itself and nobody read.
  it('sends only the message that holds the cursor', async () => {
    const { popup, reply } = mount();
    fire(popup.text(), 'keydown', SEND);
    await settle();
    expect(sentTo()).toEqual([['new@example.test']]);
    expect(closed.popup).toHaveBeenCalledTimes(1);
    expect(closed.reply).not.toHaveBeenCalled();
    expect(h.resolveProposal).not.toHaveBeenCalled();

    fire(reply.text(), 'keydown', SEND);
    await settle();
    expect(sentTo()).toEqual([['new@example.test'], ['client@example.test']]);
  });

  // Breaks: Cmd+Enter while reading sends a message the user is not in.
  it('sends nothing with the cursor outside both', async () => {
    const { view } = mount();
    fire(document.body, 'keydown', SEND);
    fire(view.find('main'), 'keydown', SEND);
    fire(view.find('main'), 'keydown', { key: 'Escape' });
    await settle();
    expect(h.send).not.toHaveBeenCalled();
    expect(view.all('[role="dialog"]')).toHaveLength(0);
  });

  // Breaks: a message put away at the bottom of the window is sent with the reply.
  it('never sends a minimized message', async () => {
    const { view, popup, reply } = mount();
    fire(popup.button('Minimize'), 'click');
    fire(reply.text(), 'keydown', SEND);
    fire(view.find('#popup [aria-label="Expand"]'), 'keydown', SEND);
    await settle();
    expect(sentTo()).toEqual([['client@example.test']]);
  });

  // Breaks: one Escape raises "Save this draft?" twice, once for a message the
  // user is not looking at.
  it('asks about one message on Escape', () => {
    const { view, reply } = mount();
    fire(reply.text(), 'keydown', { key: 'Escape' });
    expect(view.all('[role="dialog"]')).toHaveLength(1);
    expect(view.find('#reply [role="dialog"]')).not.toBeNull();
    expect(closed.popup).not.toHaveBeenCalled();
  });

  // Breaks: a second Cmd+Enter before the first finished sends the reply twice.
  it('sends an inline reply once for two quick key presses', async () => {
    const { reply } = mount();
    fire(reply.text(), 'keydown', SEND);
    fire(reply.text(), 'keydown', SEND);
    await settle();
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  // Breaks: Tab from the popup's subject puts the cursor in the reply behind it.
  it('keeps Tab and the full-screen layout inside the popup', async () => {
    const { view, popup } = mount();
    fire(view.find('#popup [data-compose-subject]'), 'keydown', { key: 'Tab' });
    expect(document.activeElement).toBe(popup.text());
    fire(popup.button('Full screen'), 'click');
    fire(view.find('#popup [data-compose-subject]'), 'keydown', { key: 'Tab' });
    expect(document.activeElement).toBe(popup.text());
    fire(popup.text(), 'keydown', SEND);
    await settle();
    expect(sentTo()).toEqual([['new@example.test']]);
  });
});

describe('where the cursor goes when a reply opens', () => {
  const reply = (openedItself?: boolean) => (
    <div id="reply"><InlineReply replyToEmail={RECEIVED} mode="reply" draft={AI_DRAFT} openedItself={openedItself} onClose={closed.reply} onModeChange={vi.fn()} /></div>
  );
  const wait = () => act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  // THE regression (KEYS-R2): Delete went on to a conversation with an unsent
  // answer, whose box took the cursor: u, d and r were typed into the answer.
  it('nowhere while it opened by itself, into the text once it is asked for', async () => {
    const view = render(reply(true));
    await wait();
    expect(document.activeElement).toBe(document.body);
    view.rerender(reply(false));
    await wait();
    expect(document.activeElement).toBe(box(view, 'reply').text());
  });

  // Breaks: Reply opens the box, and the first words go nowhere.
  it('into the text of a reply the user opened', async () => {
    const view = render(reply());
    await wait();
    expect(document.activeElement).toBe(box(view, 'reply').text());
  });
});

describe.each([['small', false], ['full screen', true]])('the popup’s own keys (%s)', (_name, fullScreen) => {
  const open = () => {
    const mounted = mount();
    if (fullScreen) fire(mounted.popup.button('Full screen'), 'click');
    return { ...mounted, press: (init: KeyboardEventInit) => fire(mounted.popup.text(), 'keydown', init) };
  };

  // Breaks: Cc and Bcc cannot be reached from the keyboard, or open in the reply behind.
  it('opens its Cc and Bcc rows', async () => {
    const { view, press } = open();
    press({ key: 'c', metaKey: true, shiftKey: true });
    press({ key: 'b', ctrlKey: true, shiftKey: true });
    await settle();
    expect(view.find('#popup [data-cc-input]')).not.toBeNull();
    expect(view.find('#popup [data-bcc-input]')).not.toBeNull();
    expect(view.find('#reply [data-bcc-input]')).toBeNull();
  });

  // Breaks: Escape on "Discard this draft?" closes the message as well, or the
  // send keys send the message from under that question.
  it('keeps the message when the discard question is escaped', async () => {
    const { view, press } = open();
    const asked = () => view.container.textContent?.includes('Discard this draft?');
    fire(view.find('#popup [aria-label="Discard message"]'), 'click');
    expect(asked()).toBe(true);
    press(SEND);
    await settle();
    expect(h.send).not.toHaveBeenCalled();
    press({ key: 'Escape' });
    expect(asked()).toBe(false);
    expect(view.all('[role="dialog"]')).toHaveLength(0);
    press({ key: 'Escape' });
    expect(view.find('#popup [role="dialog"]')).not.toBeNull();
    expect(closed.popup).not.toHaveBeenCalled();
  });
});

describe('the inline forward', () => {
  // Breaks: the forward stops hearing its own send and close keys.
  it('sends and closes with its own keys only', async () => {
    const view = render(
      <>
        <div id="forward"><InlineForward forwardEmail={RECEIVED} onClose={closed.forward} /></div>
        <div id="popup"><ComposeEmail mode="new" onClose={closed.popup} /></div>
      </>,
    );
    await settle();
    const forward = box(view, 'forward');
    typeInto(forward.field('Recipients'), 'colleague@example.test');
    typeInto(forward.text(), 'See below');
    fire(forward.text(), 'keydown', { key: 'Escape' });
    expect(view.find('#forward [role="dialog"]')).not.toBeNull();
    fire(view.all('#forward [role="dialog"] button').find((button) => button.textContent === 'Keep editing') ?? null, 'click');
    await settle();
    fire(forward.text(), 'keydown', SEND);
    await settle();
    expect(sentTo()).toEqual([['colleague@example.test']]);
    expect(closed.popup).not.toHaveBeenCalled();
  });
});
