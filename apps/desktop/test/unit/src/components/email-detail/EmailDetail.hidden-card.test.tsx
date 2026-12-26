// @vitest-environment happy-dom
import { assessEmailSecurity as libraryAssess } from '@sarv-in/mailguard/security';
import type { EmailRecord } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { stripSignatureFromHtmlOf } from '../../../../../src/components/email-detail/utils';
import { clearSecurityAssessments } from '../../../../../src/utils/email-security';
import { fire, render, settle, toggle, type Mounted } from '../../../../helpers/render';

import { readerStoreState } from './reader-store-fixture';
import { replyChain } from './reply-chain-fixture';

/**
 * The message card while the chat is the reading surface.
 *
 * The card is hidden then (the chat shows every message, this one included),
 * yet it used to be built in full behind the chat: the body frame handed the
 * whole message, its security check, its signature strip, its decryption and
 * its calendar lookup — for a looped-in chain that is every quoted message,
 * megabytes of HTML, on every open, for a card nobody can see.
 *
 * What breaks if this goes red: either that hidden work comes back, or a
 * reader who switches Chat ↔ List loses what the card was holding — the
 * images they loaded, the expanded body, the message they decrypted.
 */

const frames = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }));

// The body frame, counted, with one piece of state of its own ("Load images"),
// as the real one keeps: what must survive the reader switching views.
vi.mock('../../../../../src/components/SandboxedEmailBody', async () => {
  const { useEffect, useState } = await import('react');
  return {
    SandboxedEmailBody: ({ html }: { html: string }) => {
      const [imagesLoaded, setImagesLoaded] = useState(false);
      useEffect(() => {
        frames.mounts += 1;
        return () => { frames.unmounts += 1; };
      }, []);
      return (
        <div data-testid="card-body" data-length={html.length}>
          <button type="button" onClick={() => setImagesLoaded(true)}>Load images</button>
          {imagesLoaded && <span data-testid="images-loaded" />}
        </div>
      );
    },
  };
});
vi.mock('../../../../../src/components/email-detail/ThreadChatView', () => ({
  ThreadChatView: () => <div data-testid="thread-chat-view" />,
}));
vi.mock('../../../../../src/components/email-detail/ThreadList', () => ({ ThreadList: () => <div data-testid="thread-list" /> }));
vi.mock('../../../../../src/components/email-detail/chat-prewarm', () => ({ useChatPrewarm: () => {} }));
vi.mock('../../../../../src/components/email-detail/EmailMenu', () => ({ EmailMenu: () => null }));
vi.mock('../../../../../src/components/email-detail/EmailToolbar', () => ({ EmailToolbar: () => null }));
vi.mock('../../../../../src/components/email-detail/FollowUpBanner', () => ({ FollowUpBanner: () => null }));
vi.mock('../../../../../src/components/email-detail/ShowOriginalModal', () => ({ ShowOriginalModal: () => null }));
vi.mock('../../../../../src/components/email-detail/SignatureDetectionModal', () => ({ SignatureDetectionModal: () => null }));
vi.mock('../../../../../src/components/ThreadSummary', () => ({ ThreadSummary: () => null }));
vi.mock('../../../../../src/components/LabelChips', () => ({ LabelChips: () => null }));
vi.mock('../../../../../src/components/InlineReply', () => ({ InlineReply: () => null }));
vi.mock('../../../../../src/components/InlineForward', () => ({ InlineForward: () => null }));
// A provider is configured: the chat opens by itself only where AI is available.
const PROVIDER = { id: 'p1', type: 'openai', model: 'gpt-x', name: 'P', apiKey: 'k', isDefault: true };
vi.mock('../../../../../src/services/ai-service', () => ({
  getDefaultProvider: () => PROVIDER,
  getAIHealth: () => ({ healthy: true, reason: '' }),
  getCurrentUserEmail: () => 'me@acme.example',
  buildPolishThreadContext: () => '',
  detectSignature: vi.fn(),
  makeAICompletion: vi.fn(),
  loadAIFeatures: () => [],
  // On, so the card's signature strip is part of what is counted.
  isSignatureDetectionEnabled: () => true,
}));
// The reader's settings: conversation mode on, chat view opens by itself.
vi.mock('../../../../../src/services/ai-features', () => ({
  isConversationModeEnabled: () => true,
  isAutoChatViewEnabled: () => true,
  isAutoChatExtractEnabled: () => false,
}));
vi.mock('../../../../../src/services/image-cache', () => ({
  populateCacheFromHtml: vi.fn(),
  populateCacheFromBody: vi.fn(),
  resolveRefsInHtml: (html: string) => html,
  registerImage: vi.fn(),
}));
vi.mock('../../../../../src/utils/compose-attachments', () => ({ loadEmailAttachments: async () => [] }));
vi.mock('../../../../../src/store/helpers', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  accountDisplayLabel: () => '',
}));
// The card's own work, watched (and otherwise real).
vi.mock('@sarv-in/mailguard/security', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sarv-in/mailguard/security')>();
  return { ...actual, assessEmailSecurity: vi.fn(actual.assessEmailSecurity) };
});
vi.mock('../../../../../src/components/email-detail/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../src/components/email-detail/utils')>();
  return { ...actual, stripSignatureFromHtmlOf: vi.fn(actual.stripSignatureFromHtmlOf) };
});

let state = readerStoreState(replyChain(1)[0]);
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign(
    (select?: (s: typeof state) => unknown) => (select ? select(state) : state),
    {
      getState: () => state,
      setState: (patch: Partial<typeof state>) => {
        state = { ...state, ...patch };
      },
    },
  ),
}));

const { EmailDetail } = await import('../../../../../src/components/email-detail/EmailDetail');

const decisions = vi.mocked(libraryAssess);
const strips = vi.mocked(stripSignatureFromHtmlOf);
const pgpOpen = vi.fn(async () => ({
  ok: true, wasEncrypted: true, signature: { status: 'none' }, contentType: 'html', body: '<p>secret</p>', attachments: [],
}));
const calendarLookup = vi.fn(async () => ({ success: true, ics: null }));

/**
 * A looped-in chain as ONE stored email: the newest message of a reply chain,
 * carrying every earlier one as nested quotes. It opens in the chat by itself,
 * and it is where the hidden card was most expensive — its body is the whole
 * conversation.
 */
const loopedIn = (id: string, over: Partial<EmailRecord> = {}): EmailRecord => ({
  ...replyChain(6, { idPrefix: id }).at(-1)!,
  id,
  tags: '|INBOX|read|',
  ...over,
});

let mounted: Mounted | undefined;
const open = async (single: EmailRecord, answers: EmailRecord[] = []) => {
  state = { ...readerStoreState(single), threadEmails: [single, ...answers] };
  mounted = render(<EmailDetail />);
  for (let i = 0; i < 3; i++) await settle();
  return mounted;
};
const toggleButton = (view: Mounted, name: string) => view.container.querySelector(`[aria-label="${name}"]`);
const switchTo = async (view: Mounted, name: 'Chat view' | 'List view') => {
  toggle(toggleButton(view, name));
  await settle();
};
const chatShown = (view: Mounted) => view.container.querySelector('[data-testid="thread-chat-view"]') !== null;
const cardBody = (view: Mounted) => view.container.querySelector<HTMLElement>('[data-testid="card-body"]');
/** The card's shield: the chat is a stand-in here, so any shield is the card's. */
const cardShield = (view: Mounted) => view.container.querySelector('[aria-label^="Security:"]');
/** Visible = in the tree and not inside the card's `hidden` wrapper. */
const cardBodyVisible = (view: Mounted) => {
  const body = cardBody(view);
  return !!body && !body.closest('.hidden');
};

beforeEach(() => {
  frames.mounts = 0;
  frames.unmounts = 0;
  clearSecurityAssessments();
  decisions.mockClear();
  strips.mockClear();
  pgpOpen.mockClear();
  calendarLookup.mockClear();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    drafts: { findForThread: async () => ({ success: false }) },
    agent: { getProposals: async () => ({ success: true, data: [] }) },
    ai: { getFirstSplit: async () => ({ success: false, error: 'not in this test' }) },
    pgp: { open: pgpOpen },
    emails: { getCalendarInvite: calendarLookup },
  };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  vi.restoreAllMocks();
});

describe('EmailDetail — the card behind the chat', () => {
  // Breaks: opening a looped-in chain (or any thread) in the chat builds the
  // hidden card anyway — the whole conversation handed to a body frame, its
  // links checked, its signature stripped, its invite looked up — for a card
  // the reader cannot see.
  it('does not build the hidden card while the chat is shown', async () => {
    const view = await open(loopedIn('hidden-1'));

    expect(chatShown(view)).toBe(true);
    expect(frames.mounts).toBe(0);
    expect(decisions).not.toHaveBeenCalled();
    expect(strips).not.toHaveBeenCalled();
    expect(calendarLookup).not.toHaveBeenCalled();
  });

  // Breaks: an encrypted message is decrypted behind the chat for a card that
  // never shows it.
  it('does not decrypt the hidden card’s message while the chat is shown', async () => {
    // As it is stored: no text to split, so an answer to it is what makes this a
    // chat. Both unread, which opens both cards of the List.
    const secret = loopedIn('hidden-pgp', { tags: '|INBOX|', pgpStatus: 'encrypted', rawBody: 'Encrypted message', cleanBody: 'Encrypted message', contentType: 'text' });
    const answer = { ...replyChain(1, { idPrefix: 'answer' })[0], threadId: secret.threadId, date: secret.date + 60, tags: '|INBOX|' };
    const view = await open(secret, [answer]);

    expect(chatShown(view)).toBe(true);
    expect(pgpOpen).not.toHaveBeenCalled();

    await switchTo(view, 'List view');
    expect(pgpOpen).toHaveBeenCalledTimes(1);
  });

  // Breaks: the card is never built at all, or comes back collapsed, when the
  // reader asks for the List.
  it('builds the card, expanded, when the reader switches to the List', async () => {
    const view = await open(loopedIn('hidden-2'));

    await switchTo(view, 'List view');

    expect(chatShown(view)).toBe(false);
    expect(cardBodyVisible(view)).toBe(true);
    expect(frames.mounts).toBe(1);
    expect(decisions).toHaveBeenCalled();
  });

  // Breaks: switching back and forth rebuilds the card each time and loses what
  // it held — the images the reader loaded, the frame they were reading.
  it('keeps the card, and what it holds, through Chat ↔ List once it has been shown', async () => {
    const view = await open(loopedIn('hidden-3'));
    await switchTo(view, 'List view');
    fire(view.container.querySelector('[data-testid="card-body"] button'), 'click');
    expect(view.container.querySelector('[data-testid="images-loaded"]')).not.toBeNull();

    await switchTo(view, 'Chat view');
    expect(chatShown(view)).toBe(true);
    expect(cardBodyVisible(view)).toBe(false);

    await switchTo(view, 'List view');
    expect(cardBodyVisible(view)).toBe(true);
    expect(view.container.querySelector('[data-testid="images-loaded"]')).not.toBeNull();
    expect(frames.mounts).toBe(1);
    expect(frames.unmounts).toBe(0);
  });

  // Breaks: a card that only stood in while the thread loaded (the list did
  // not know the thread's size) is kept, and built, behind the chat that
  // replaced it — though the reader never read it.
  it('does not keep a card that only stood in while the thread loaded', async () => {
    const [first, second] = replyChain(2, { idPrefix: 'hidden-loading' }).map((row) => ({ ...row, tags: '|INBOX|read|' }));
    state = { ...readerStoreState(first), threadEmails: [], loadingThread: true };
    mounted = render(<EmailDetail />);
    for (let i = 0; i < 3; i++) await settle();
    expect(chatShown(mounted)).toBe(false);
    expect(cardShield(mounted)).not.toBeNull();

    state = { ...state, threadEmails: [first, second], emails: [first, second], loadingThread: false };
    mounted.rerender(<EmailDetail />);
    for (let i = 0; i < 3; i++) await settle();

    expect(chatShown(mounted)).toBe(true);
    expect(cardShield(mounted)).toBeNull();
  });

  // Breaks: a card kept for one message is kept (and built) for the next one
  // the reader opens in the chat.
  it('does not build the card of the next message opened in the chat', async () => {
    const view = await open(loopedIn('hidden-4'));
    await switchTo(view, 'List view');
    await switchTo(view, 'Chat view');
    expect(frames.mounts).toBe(1);

    state = readerStoreState(loopedIn('hidden-5'));
    view.rerender(<EmailDetail />);
    for (let i = 0; i < 3; i++) await settle();

    expect(chatShown(view)).toBe(true);
    expect(cardBody(view)).toBeNull();
    expect(frames.unmounts).toBe(1);
  });
});
