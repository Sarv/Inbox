// @vitest-environment happy-dom
import { assessEmailSecurity as libraryAssess } from '@sarv-in/mailguard/security';
import type { EmailRecord } from '@sarvinbox/core';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { clearSecurityAssessments } from '../../../../../src/utils/email-security';
import { cleanup, render } from '../../../../helpers/render';

import { ELEVEN_AM, email, TEN_AM } from './email-fixture';
import { replyChain, withBodyLanded } from './reply-chain-fixture';

/**
 * The thread's replies, in the standard (list) view.
 *
 * What breaks if this file goes red: the phishing warning goes back to being
 * rendered in exactly ONE place — EmailCard, which shows `displayEmail`, the
 * thread's OLDEST message. Every reply after it was unchecked, so a thread
 * whose first mail is genuine and whose newest is a spoof warned about nothing
 * at all. The check itself is per message and sender-based, so it always had an
 * answer here; nothing ever asked for it.
 */

// Everything below stands in for a child this component merely composes. The
// real ones build iframes, portal menus and reach for providers at import time
// — none of which decides whether a reply is checked for spoofing.
vi.mock('../../../../../src/components/SandboxedEmailBody', () => ({
  SandboxedEmailBody: (props: { html: string }) => <div data-testid="body">{props.html}</div>,
}));
vi.mock('../../../../../src/components/email-detail/EmailMenu', () => ({
  EmailMenu: () => <div data-testid="menu" />,
}));
vi.mock('../../../../../src/components/email-detail/EmailHeaderDetails', () => ({
  EmailHeaderDetails: () => <div data-testid="headers" />,
}));
vi.mock('../../../../../src/components/InlineReply', () => ({ InlineReply: () => null }));
vi.mock('../../../../../src/components/InlineForward', () => ({ InlineForward: () => null }));
vi.mock('../../../../../src/services/ai-service', () => ({
  isSignatureDetectionEnabled: () => false,
}));
// The identity cache asks the main process over IPC; there is none here.
// Alice's domain publishes a BIMI logo, Bob's publishes nothing.
vi.mock('../../../../../src/utils/sender-identity', () => ({
  useSenderIdentity: (address: string | null | undefined) =>
    address === 'alice@acme.example'
      ? { bimi: { status: 'logo', logo: 'data:image/svg+xml;base64,PHN2Zy8+' } }
      : null,
}));
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign(() => undefined, { getState: () => ({ clearSelectedEmail: vi.fn() }) }),
}));
// The security decision itself is real; it is only watched, for the long
// reply chain below.
vi.mock('@sarv-in/mailguard/security', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sarv-in/mailguard/security')>();
  return { ...actual, assessEmailSecurity: vi.fn(actual.assessEmailSecurity) };
});
const decisions = vi.mocked(libraryAssess);

const { ThreadList } = await import('../../../../../src/components/email-detail/ThreadList');

const ANCHOR = email({
  id: 'anchor',
  date: TEN_AM,
  fromName: 'Alice Chen',
  fromAddress: 'alice@acme.example',
  rawBody: '<p>Kicking this off.</p>',
  contentType: 'html',
});

/** A reply whose display name claims one domain and whose address is another —
 *  the classic display-name spoof, and the reported Keka shape. */
const SPOOFED = email({
  id: 'reply',
  date: ELEVEN_AM,
  fromName: 'Sarv.com',
  fromAddress: 'no-reply@kekamail.com',
  rawBody: '<p>Your daily digest.</p>',
  contentType: 'html',
});

/** A ThreadList context: the fields it reads, and a stub for every handler. */
const context = (threadEmails: EmailRecord[], expanded: string[]) =>
  new Proxy(
    {
      displayEmail: ANCHOR,
      threadEmails,
      duplicatesByEmailId: new Map<string, unknown[]>(),
      polishThreadContext: '',
      expandedThreads: new Set(expanded),
      showFullContent: new Set<string>(),
      showSignatures: new Set<string>(),
      loadingBodies: new Set<string>(),
      failedBodies: new Set<string>(),
    } as Record<string, unknown>,
    { get: (target, key) => (key in target ? target[key as string] : vi.fn()) },
  ) as never;

describe('ThreadList', () => {
  // Regression: this is the message the reader is actually looking at when new
  // mail arrives — the anchor above it is collapsed — and it used to carry no
  // warning whatsoever.
  it('warns on an expanded reply, not only on the thread anchor', () => {
    const view = render(<ThreadList ctx={context([ANCHOR, SPOOFED], ['reply'])} />);
    const alert = view.find('[role="alert"]')!;
    expect(alert).not.toBeNull();
    expect(alert.textContent).toContain('kekamail.com');
    view.unmount();
  });

  // The warning must sit above the body it is about — a reader who meets it
  // after reading the message has already done the thing it warns against.
  it('renders the warning above the reply body', () => {
    const view = render(<ThreadList ctx={context([ANCHOR, SPOOFED], ['reply'])} />);
    const alert = view.find('[role="alert"]')!;
    const body = view.find('[data-testid="body"]')!;
    expect(alert.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    view.unmount();
  });

  // A banner that fires on ordinary mail is a banner people stop reading.
  it('shows nothing for a reply whose sender is consistent', () => {
    const clean = email({
      id: 'reply',
      date: ELEVEN_AM,
      fromName: 'Bob Ray',
      fromAddress: 'bob@acme.example',
      rawBody: '<p>Looks good.</p>',
      contentType: 'html',
    });
    const view = render(<ThreadList ctx={context([ANCHOR, clean], ['reply'])} />);
    expect(view.find('[role="alert"]')).toBeNull();
    view.unmount();
  });

  // The assessment is body-independent, but it is rendered with the body — a
  // collapsed reply shows only its header, and a warning there would have
  // nothing to warn about yet.
  it('does not warn on a collapsed reply', () => {
    const view = render(<ThreadList ctx={context([ANCHOR, SPOOFED], [])} />);
    expect(view.find('[role="alert"]')).toBeNull();
    view.unmount();
  });
});

/** A reply whose name and address agree — nothing to say about it. */
const CLEAN = email({
  id: 'clean',
  date: ELEVEN_AM + 3600,
  fromName: 'Bob Ray',
  fromAddress: 'bob@acme.example',
  rawBody: '<p>Looks good.</p>',
  contentType: 'html',
});

describe('ThreadList: one warning, and the AI\'s opinion on its own message', () => {
  afterEach(cleanup);

  // Breaks: every suspicious reply repeats the same banner, and readers stop looking at it.
  it('shows the warning on the first suspicious reply only', () => {
    const second = email({ ...SPOOFED, id: 'reply-2', date: ELEVEN_AM + 1800 });
    const view = render(<ThreadList ctx={context([ANCHOR, SPOOFED, second, CLEAN], ['reply', 'reply-2', 'clean'])} />);
    const alerts = view.all('[role="alert"]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.closest('[id^="thread-"]')?.id).toBe('thread-reply');
    view.unmount();
  });

  // Breaks: the AI says one reply is spam and nothing in the conversation tells the reader,
  // because no other check warns about that message.
  it('says so on the reply the AI suspects, though nothing else warns about it', async () => {
    const getAiSpamOpinion = vi.fn(async (id: string) => ({ success: true, data: id === 'clean' }));
    (window as unknown as { electronAPI: unknown }).electronAPI = { agent: { getAiSpamOpinion } };
    try {
      const view = render(<ThreadList ctx={context([ANCHOR, SPOOFED, CLEAN], ['reply', 'clean'])} />);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      const hints = view.all('[role="status"]').filter((el) => el.textContent?.includes('AI thinks this may be spam'));
      expect(hints.map((el) => el.closest('[id^="thread-"]')?.id)).toEqual(['thread-clean']);
      expect(view.all('[role="alert"]').map((el) => el.closest('[id^="thread-"]')?.id)).toEqual(['thread-reply']);
      view.unmount();
    } finally {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    }
  });
});

describe('ThreadList — the per-message shield', () => {
  const levelOf = (view: { find: (selector: string) => HTMLElement | null }, id: string) =>
    view.find(`#thread-${id} [data-security-level]`)?.getAttribute('data-security-level') ?? null;

  // Regression: the shield used to render only on the anchor card, so a thread
  // showed exactly ONE verdict — the oldest message's — and every reply below
  // it was silent. The banner is once per thread on purpose; the shield is not
  // a warning but a per-message level, and a reader scanning a long thread has
  // no other way to see that reply 14 came from somewhere else.
  it('renders a shield on every reply row, collapsed included', () => {
    const view = render(<ThreadList ctx={context([ANCHOR, SPOOFED, CLEAN], [])} />);
    expect(view.all('[data-security-level]')).toHaveLength(2);
    view.unmount();
  });

  // Regression: a collapsed reply has no body yet, and the link checks then
  // read an empty string and reported "no deceptive links" — which handed the
  // message `verified`, the TOP level, for a body nobody had downloaded. The
  // reader saw a green shield on unread mail and, sometimes, an amber one a
  // second later. A spinner that resolves is honest; a green shield that is
  // taken back has already been believed.
  it('spins rather than scoring a reply whose body has not arrived', () => {
    const unfetched = email({ id: 'unfetched', date: ELEVEN_AM, rawBody: '', cleanBody: '' });
    const view = render(<ThreadList ctx={context([ANCHOR, unfetched], [])} />);
    expect(view.find('#thread-unfetched [data-security-pending]')).not.toBeNull();
    expect(levelOf(view, 'unfetched')).toBeNull();
    view.unmount();
  });

  // THE thing the spinner must not swallow. Authentication and the spam score
  // come from the headers, which arrived with the message — the warning is
  // final before the first byte of the body, and withholding it until a body
  // downloads is withholding it at the only moment it matters.
  it('shows the warning on an unfetched reply the headers already condemn', () => {
    const unfetchedSpoof = email({
      id: 'unfetched',
      date: ELEVEN_AM,
      fromName: 'Sarv.com',
      fromAddress: 'no-reply@kekamail.com',
      rawBody: '',
      cleanBody: '',
    });
    const view = render(<ThreadList ctx={context([ANCHOR, unfetchedSpoof], [])} />);
    expect(['caution', 'danger']).toContain(levelOf(view, 'unfetched'));
    expect(view.find('#thread-unfetched [data-security-pending]')).toBeNull();
    view.unmount();
  });

  // The whole point of a per-message shield: the two replies are assessed
  // separately, so the spoof cannot hide behind the clean mail beside it.
  it('gives each reply its own level rather than the thread\'s', () => {
    const view = render(<ThreadList ctx={context([ANCHOR, SPOOFED, CLEAN], [])} />);
    expect(['caution', 'danger']).toContain(levelOf(view, 'reply'));
    // Asserted present as well as unalarmed — a missing shield would satisfy
    // the line below on its own, and that is the bug this file exists for.
    expect(levelOf(view, 'clean')).not.toBeNull();
    expect(['caution', 'danger']).not.toContain(levelOf(view, 'clean'));
    view.unmount();
  });
});

describe('ThreadList — the sender avatar', () => {
  const DMARC_PASS = '{"spf":"pass","dkim":"pass","dmarc":"pass","overall":"pass"}';

  // Regression: this row hand-rolled its own initials circle while the anchor
  // card used SenderAvatar, so the SAME SENDER showed a brand logo at the top
  // of a thread and two grey letters three messages down. A reader cannot
  // tell that difference from a fact about the mail.
  it('draws the brand logo on a reply, the way the anchor card does', () => {
    const withLogo = email({
      id: 'reply',
      date: ELEVEN_AM,
      fromName: 'Alice Chen',
      fromAddress: 'alice@acme.example',
      authStatus: DMARC_PASS,
      rawBody: '<p>Following up.</p>',
      contentType: 'html',
    });
    const view = render(<ThreadList ctx={context([ANCHOR, withLogo], [])} />);
    expect(view.find('[data-avatar-source="bimi"]')).not.toBeNull();
    view.unmount();
  });

  // The fallback is the same one it always had — a logo nobody publishes must
  // not turn into a blank circle.
  it('falls back to initials for a domain with no logo', () => {
    const plain = email({
      id: 'reply',
      date: ELEVEN_AM,
      fromName: 'Bob Ray',
      fromAddress: 'bob@acme.example',
      rawBody: '<p>Looks good.</p>',
      contentType: 'html',
    });
    const view = render(<ThreadList ctx={context([plain], [])} />);
    const avatar = view.find('[data-avatar-source="initials"]')!;
    expect(avatar).not.toBeNull();
    expect(avatar.textContent).toContain('BR');
    view.unmount();
  });
});

describe('ThreadList — the rows it renders', () => {
  const rowIds = (view: { all: (selector: string) => HTMLElement[] }) =>
    view.all('[id^="thread-"]').map((row) => row.id.replace(/^thread-/, ''));

  // Regression: ThreadList kept its OWN `|draft|` filter on top of the members
  // it is handed, so it and the chat view answered "is this a draft?" with two
  // different rules. Its input is the conversation's members (useEmailDetail,
  // core `conversationMembers`); it renders every one of them but the anchor.
  it('renders exactly the member rows it is given, the anchor excepted', () => {
    // The reader's own reply, sent from Gmail: its Sent copy keeps the stale
    // `|draft|` tag from the compose. It IS a member — the chat view shows it —
    // and the old `|draft|` filter hid it here.
    const sentReply = email({
      id: 'sent',
      date: ELEVEN_AM + 7200,
      fromAddress: 'me@acme.example',
      tags: '|[Gmail]/Sent Mail|draft|',
      rawBody: '<p>My reply.</p>',
    });
    const view = render(<ThreadList ctx={context([ANCHOR, SPOOFED, CLEAN, sentReply], [])} />);
    expect(rowIds(view)).toEqual(['reply', 'clean', 'sent']);
    view.unmount();
  });

  // The one conversation order: an undated row goes LAST (it used to sort as
  // 1970, first), and equal timestamps tie-break by id, as main orders them.
  it('orders rows by the conversation order', () => {
    const undated = email({ id: 'aaa-undated', date: 0, rawBody: '<p>?</p>' });
    const tieB = email({ id: 'tie-b', date: ELEVEN_AM, rawBody: '<p>b</p>' });
    const tieA = email({ id: 'tie-a', date: ELEVEN_AM, rawBody: '<p>a</p>' });
    const view = render(<ThreadList ctx={context([ANCHOR, undated, tieB, tieA], [])} />);
    expect(rowIds(view)).toEqual(['tie-a', 'tie-b', 'aaa-undated']);
    view.unmount();
  });
});

// Heavy by design (whole bodies, corpora, builds): the CI time limit, see heavy-test-timeout.ts.
describe('ThreadList — a long reply chain', { timeout: heavyTestTimeout(650) }, () => {
  /** Every reply expanded, as an unread thread opens; a fresh id prefix per test. */
  const expandedChain = (prefix: string, count = 30) => {
    const thread = replyChain(count, { idPrefix: prefix });
    return { thread, ids: thread.map((row) => row.id) };
  };

  let parses: ReturnType<typeof vi.spyOn> | null = null;
  // A failed assertion must leave neither a mounted list nor the parse spy behind.
  afterEach(() => {
    cleanup();
    parses?.mockRestore();
    parses = null;
  });

  /** Count what rendering costs: security decisions and HTML parses (the quote strip). */
  const watch = () => {
    clearSecurityAssessments();
    decisions.mockClear();
    const spy = vi.spyOn(DOMParser.prototype, 'parseFromString');
    parses = spy;
    return {
      get decided() { return decisions.mock.calls.length; },
      get parsed() { return spy.mock.calls.length; },
    };
  };

  // Breaks: the list redoes every expanded reply's work whenever it renders —
  // and it renders on every body that lands and every spinner that starts or
  // stops. In a long reply chain each of those bodies is the whole
  // conversation, so an unread thread (every reply expanded) froze for
  // seconds per render.
  it('assesses and strips each reply once, however often the list renders', () => {
    const { thread, ids } = expandedChain('list-rerender');
    const cost = watch();
    const view = render(<ThreadList ctx={context(thread, ids)} />);
    const decided = cost.decided;
    const parsed = cost.parsed;
    expect(parsed).toBe(thread.length);

    // A store update: a new array (and new row objects) with the same content.
    for (let i = 0; i < 4; i += 1) {
      view.rerender(<ThreadList ctx={context(thread.map((row) => ({ ...row })), ids)} />);
    }

    expect(cost.decided).toBe(decided);
    expect(cost.parsed).toBe(parsed);
    view.unmount();
  });

  // Breaks: a body landing re-does the whole thread's work (quadratic over the
  // open), or — worse — does none, leaving that reply with the verdict and the
  // body it had before its content arrived.
  it('redoes the work for the reply whose body landed, and only that one', () => {
    const { thread: full, ids } = expandedChain('list-landing');
    const waiting = full.map((row, index) => (index === 7 ? { ...row, rawBody: '', cleanBody: '' } : row));
    const cost = watch();
    const view = render(<ThreadList ctx={context(waiting, ids)} />);
    const decided = cost.decided;
    const parsed = cost.parsed;
    expect(view.find('#thread-list-landing-7 [data-security-pending]')).not.toBeNull();

    view.rerender(<ThreadList ctx={context(withBodyLanded(waiting, full, 7), ids)} />);

    // Its shield and the thread's banner decision: one each, for that reply.
    expect(cost.decided - decided).toBe(2);
    expect(decisions.mock.calls.slice(decided).every(([input]) => input.html === full[7].rawBody)).toBe(true);
    expect(cost.parsed - parsed).toBe(1);
    expect(view.find('#thread-list-landing-7 [data-security-level]')).not.toBeNull();
    view.unmount();
  });
});
