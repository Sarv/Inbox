// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import type { EmailStore } from '../../../../src/store/types';
import type { ForwardSource } from '../../../../src/utils/forward-quote';
import type { ReplySource } from '../../../../src/utils/reply-source';
import { cleanup, fire, render, settle } from '../../../helpers/render';

// A message that comes back into its composer: Undo send, or a send that was
// refused. The three composers with their real toolbar, editor, reminder menu and
// OpenPGP state; only the store, the autosave and main are replaced.
vi.setConfig({ testTimeout: heavyTestTimeout(900) });
type Sent = Parameters<EmailStore['sendEmail']>[0];
const h = vi.hoisted(() => ({ send: vi.fn(), unsent: null as { pgpChoice?: object } | null }));
vi.mock('../../../../src/store/email-store', async () => {
  const { create } = await import('zustand');
  return { useEmailStore: create(() => ({
    accounts: [{ id: 'work', email: 'me@work.test' }], activeAccountId: 'work', viewAccountId: null, selectedVirtualFolder: null,
    imapConfig: { username: 'me@work.test' }, sendEmail: h.send, discardDraft: vi.fn(), threadEmails: [], emails: [],
  })) };
});
vi.mock('../../../../src/services/ai-service', () => ({ getDefaultProvider: () => null }));
vi.mock('../../../../src/hooks/useDraftAutosave', () => ({
  useDraftAutosave: (options: { unsent: object }) => {
    h.unsent = options.unsent;
    return { composeId: 'c1', markDiscarded: () => undefined, markSent: () => undefined, closeAction: () => 'ask' };
  },
}));
vi.mock('../../../../src/hooks/useForwardAttachments', () => ({
  useForwardAttachments: () => ({ blocked: false, prepareAttachments: async (files: unknown) => files }),
}));
vi.mock('../../../../src/utils/attachment-reminder', () => ({ checkAttachmentBeforeSend: vi.fn(async () => true) }));
vi.mock('../../../../src/components/SandboxedEmailBody', () => ({ SandboxedEmailBody: () => null }));
vi.mock('../../../../src/components/SmtpNotConfiguredBanner', () => ({ SmtpNotConfiguredBanner: () => null }));

const { ComposeEmail } = await import('../../../../src/components/ComposeEmail');
const { InlineReply } = await import('../../../../src/components/InlineReply');
const { InlineForward } = await import('../../../../src/components/InlineForward');

const RECEIVED: ReplySource & ForwardSource = {
  id: 'row-1', messageId: '<received@test>', threadId: 'thread-1', accountId: 'work', subject: 'Quote', fromAddress: 'client@example.test',
  fromName: 'Client', toAddress: 'me@work.test', ccAddress: null, date: 1_760_000_000, cleanBody: 'Please quote.', rawBody: '<p>Please quote.</p>',
};
const WRITTEN = { to: 'client@example.test', subject: 'Quote', htmlContent: '<p>For your eyes only.</p>', attachments: [] };
const POPUP = ['the popup', (draft: object) => <ComposeEmail mode="new" draft={draft as never} onClose={vi.fn()} />] as const;
const REPLY = ['the reply box', (draft: object) => <InlineReply replyToEmail={RECEIVED} mode="reply" draft={draft as never} onClose={vi.fn()} onModeChange={vi.fn()} />] as const;
const FORWARD = ['the forward box', (draft: object) => <InlineForward forwardEmail={RECEIVED} draft={draft as never} onClose={vi.fn()} />] as const;
const ALL = [POPUP, REPLY, FORWARD];

type View = ReturnType<typeof render>;
const defaults = { hasOwnKey: true, signByDefault: false, autoEncrypt: false };
const toggle = (view: View, which: 'encrypt' | 'sign') => view.find(`[data-pgp-toggle="${which}"]`);
const isOn = (view: View, which: 'encrypt' | 'sign') => toggle(view, which)?.getAttribute('aria-pressed');
const reminder = (view: View) => view.all('button').find((one) => /remind/i.test(one.getAttribute('aria-label') ?? '')) ?? null;
const click = async (element: Element | null) => { expect(element).not.toBeNull(); fire(element, 'click'); await settle(); };
/** Shown, its keys loaded. */
const open = async (element: React.JSX.Element) => {
  const view = render(element);
  await vi.waitFor(async () => { await settle(); expect(toggle(view, 'encrypt')).not.toBeNull(); });
  return view;
};
const send = async (view: View): Promise<Sent> => {
  const before = h.send.mock.calls.length;
  fire(view.find('.ProseMirror'), 'keydown', { key: 'Enter', metaKey: true });
  await vi.waitFor(async () => { await settle(); expect(h.send).toHaveBeenCalledTimes(before + 1); }, { timeout: 5_000 });
  return h.send.mock.lastCall![0] as Sent;
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  h.send.mockResolvedValue(undefined);
  Object.assign(defaults, { hasOwnKey: true, signByDefault: false, autoEncrypt: false });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      dialog: {}, contacts: { list: vi.fn(async () => ({ success: true, data: { contacts: [] } })) }, agent: {}, drafts: {}, emails: {},
      pgp: {
        composeDefaults: async () => ({ success: true, data: { ...defaults } }),
        resolveRecipients: async (emails: string[]) => ({ success: true, data: emails.map((email) => ({ email, status: 'key', source: 'wkd', fingerprint: 'F' })) }),
        onKeysChanged: () => () => undefined,
      },
    },
  });
});
afterEach(() => { cleanup(); Reflect.deleteProperty(window, 'electronAPI'); });

describe.each(ALL)('%s, brought back after it was sent', (_name, composer) => {
  // THE regression of W-2: with "Encrypt automatically" off, a message written
  // encrypted and signed came back from Undo send with both switched off, and the
  // next Send sent its text readable, without a word.
  it('is encrypted and signed again, and goes out so', async () => {
    const view = await open(composer(WRITTEN));
    expect([isOn(view, 'encrypt'), isOn(view, 'sign')]).toEqual(['false', 'false']);
    await click(toggle(view, 'encrypt'));
    await click(toggle(view, 'sign'));
    const first = await send(view);
    expect(first.pgp).toEqual({ encrypt: true, sign: true });
    cleanup();

    const again = await open(composer(first.draft!));
    expect([isOn(again, 'encrypt'), isOn(again, 'sign')]).toEqual(['true', 'true']);
    expect((await send(again)).pgp).toEqual({ encrypt: true, sign: true });
  });

  // Breaks: what the user switched off comes back switched on by the settings, or
  // a message nobody decided about comes back as "the user wants it unencrypted"
  // and no longer follows the settings.
  it('keeps the user\'s "no", and leaves the rest to the settings', async () => {
    Object.assign(defaults, { signByDefault: true, autoEncrypt: true });
    const view = await open(composer(WRITTEN));
    await vi.waitFor(async () => { await settle(); expect(isOn(view, 'encrypt')).toBe('true'); }, { timeout: 5_000 });
    await click(toggle(view, 'encrypt'));
    await click(toggle(view, 'sign'));
    const refused = await send(view);
    expect(refused.pgp).toEqual({ encrypt: false, sign: false });
    expect(refused.draft).toMatchObject({ pgpChoice: { encrypt: false, sign: false } });
    cleanup();
    const again = await open(composer(refused.draft!));
    expect((await send(again)).pgp).toEqual({ encrypt: false, sign: false });
    cleanup();

    Object.assign(defaults, { signByDefault: false, autoEncrypt: false });
    const undecided = await send(await open(composer(WRITTEN)));
    expect((undecided.draft as { pgpChoice: object }).pgpChoice).toEqual({});
  });

  // Breaks: Undo send loses the reminder, or the wish for a read receipt, and
  // nothing says so: nobody is reminded of the answer that never came.
  it('still has its reminder', async () => {
    const view = await open(composer({ ...WRITTEN, followUp: { afterSeconds: 86_400 } }));
    expect(reminder(view)?.getAttribute('aria-pressed')).toBe('true');
    const { draft } = await send(view);
    expect(draft).toMatchObject({ followUp: { afterSeconds: 86_400 } });
    cleanup();
    expect((await send(await open(composer(draft!)))).followUp).toEqual({ afterSeconds: 86_400 });
    cleanup();
    expect((await send(await open(composer(WRITTEN)))).draft).not.toMatchObject({ followUp: expect.anything() });
  });

  // THE regression of WX-3: the copy kept against a crash said "encrypted" but not
  // "signed". Restored after a restart, the message went out without a signature.
  it('tells the crash copy what was chosen', async () => {
    const view = await open(composer(WRITTEN));
    expect(h.unsent).toMatchObject({ pgpChoice: {} });
    await click(toggle(view, 'encrypt'));
    await click(toggle(view, 'sign'));
    expect(h.unsent).toMatchObject({ pgpChoice: { encrypt: true, sign: true } });
  });

  // THE regression of W-5: after a reminder was chosen the cursor was nowhere. The
  // next words, and Cmd+Enter, went into nothing.
  it('has the cursor in the text again once a reminder is chosen or taken back', async () => {
    const view = await open(composer(WRITTEN));
    const text = view.find('.ProseMirror')!;
    for (const choice of ['In 1 day', 'Don\'t remind me']) {
      reminder(view)!.focus();
      await click(reminder(view));
      await click(view.all('button').find((one) => one.textContent?.startsWith(choice)) ?? null);
      await vi.waitFor(async () => { await settle(); expect(text.contains(document.activeElement)).toBe(true); });
      expect(reminder(view)?.getAttribute('aria-pressed')).toBe(String(choice === 'In 1 day'));
    }
  });

  // Breaks: a window puts the cursor in its first field a moment after it opened,
  // also when the user has clicked somewhere in it by then. What they type next goes
  // into the To field.
  it('leaves the cursor where the user has put it in the first moment', async () => {
    const view = await open(composer(WRITTEN));
    reminder(view)!.focus();
    await new Promise((resolve) => { setTimeout(resolve, 250); }); // all three have placed theirs by 150 ms
    expect(document.activeElement).toBe(reminder(view));
  });
});

// Breaks: a new window opens without the cursor in it, or a reply in one takes the
// cursor away from the subject the user has just clicked.
it.each([['new', '[data-to-input] input'], ['reply', '.ProseMirror']] as const)('the popup (%s) takes the cursor once it is open, and only if it is free', async (mode, first) => {
  const opened = () => open(<ComposeEmail mode={mode} draft={WRITTEN as never} onClose={vi.fn()} />);
  const later = () => new Promise((resolve) => { setTimeout(resolve, 250); });
  let view = await opened();
  await later();
  expect(view.find(first)!.contains(document.activeElement)).toBe(true);
  cleanup();

  view = await opened();
  const subject = view.find('[data-compose-subject]') as HTMLElement;
  subject.focus();
  await later();
  expect(document.activeElement).toBe(subject);
});

// Breaks: as above, for the wish that only the popup has.
it('the popup, brought back, still asks for a read receipt', async () => {
  const view = await open(POPUP[1](WRITTEN));
  await click(view.byLabel('Request read receipt'));
  const first = await send(view);
  expect(first.requestReadReceipt).toBe(true);
  cleanup();
  const again = await open(POPUP[1](first.draft!));
  expect(again.byLabel('Read receipt requested')).not.toBeNull();
  expect((await send(again)).requestReadReceipt).toBe(true);
});
