// @vitest-environment happy-dom
import type { EmailRecord } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cleanup, render, settle, toggle, type Mounted } from '../../../../helpers/render';

import { ELEVEN_AM, email, TEN_AM } from './email-fixture';

/**
 * What the standard view shows where a message's text goes, in the anchor card
 * and in every reply below it: the text with its links, "This message has no
 * text", or that it could not be loaded, with a "Try again" that works.
 */
vi.mock('../../../../../src/components/SandboxedEmailBody', () => ({
  SandboxedEmailBody: (props: { html: string }) => <div data-testid="body">{props.html}</div>,
}));
vi.mock('../../../../../src/components/email-detail/EmailMenu', () => ({ EmailMenu: () => null }));
vi.mock('../../../../../src/components/email-detail/EmailHeaderDetails', () => ({ EmailHeaderDetails: () => null }));
vi.mock('../../../../../src/components/email-detail/CalendarInviteBanner', () => ({ CalendarInviteBanner: () => null }));
vi.mock('../../../../../src/components/email-detail/UnsubscribeButton', () => ({ UnsubscribeButton: () => null }));
vi.mock('../../../../../src/components/InlineReply', () => ({ InlineReply: () => null }));
vi.mock('../../../../../src/components/InlineForward', () => ({ InlineForward: () => null }));
vi.mock('../../../../../src/services/ai-service', () => ({ isSignatureDetectionEnabled: () => true }));
vi.mock('../../../../../src/utils/sender-identity', () => ({ useSenderIdentity: () => null }));
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign(() => undefined, { getState: () => ({ clearSelectedEmail: vi.fn() }) }),
}));

const { EmailCard } = await import('../../../../../src/components/email-detail/EmailCard');
const { ThreadList } = await import('../../../../../src/components/email-detail/ThreadList');

const openExternal = vi.fn();
const openPgp = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  (window as unknown as { electronAPI: unknown }).electronAPI = { app: { openExternal }, pgp: { open: openPgp } };
});
afterEach(cleanup);

const retryBody = vi.fn();
const toggleThread = vi.fn();
const OPENER = email({ id: 'opener', date: TEN_AM, rawBody: '<p>First.</p>', cleanBody: 'First.' });

/** The same message as the anchor card and as a reply in the list below it. */
const views = [
  ['the anchor card', (message: EmailRecord, over: Record<string, unknown> = {}) =>
    render(<EmailCard ctx={context(message, [message], over)} />)],
  ['a reply in the list', (message: EmailRecord, over: Record<string, unknown> = {}) =>
    render(<ThreadList ctx={context(OPENER, [OPENER, message], over)} />)],
] as const;

function context(displayEmail: EmailRecord, threadEmails: EmailRecord[], over: Record<string, unknown>) {
  const open = over.open !== false;
  return new Proxy(
    {
      displayEmail,
      threadEmails,
      duplicatesByEmailId: new Map(),
      isStarred: false,
      attachments: [{ name: 'scan.pdf', size: '4 kB' }],
      mainEmailExpanded: open,
      expandedThreads: new Set(open ? threadEmails.map((each) => each.id) : []),
      showFullHeaders: false,
      showFullContent: new Set<string>(),
      showSignatures: new Set<string>(),
      showInlineReply: false,
      replyingToEmail: null,
      chatViewActive: false,
      loadingBodies: new Set<string>(),
      failedBodies: new Set<string>(),
      polishThreadContext: '',
      retryBody,
      toggleThread,
      ...over,
    } as Record<string, unknown>,
    { get: (target, key) => (key in target ? target[key as string] : vi.fn()) },
  ) as never;
}

const reply = (over: Partial<EmailRecord>) => email({ id: 'm1', date: ELEVEN_AM, ...over });
const text = (view: Mounted) => view.container.textContent ?? '';
const button = (view: Mounted, label: string) => view.all('button').find((el) => el.textContent?.trim() === label) ?? null;

describe.each(views)('the message text in %s', (_name, show) => {
  // Breaks: a scan sent without a word opens as its headers and base64, or as a
  // failure, and the reader does not see that the file below is all there is.
  it('says that a message has no text, above its attachment', () => {
    const view = show(reply({
      rawBody: '\n', cleanBody: '', contentType: 'text', bodyEmpty: true,
      hasAttachments: true, attachmentCount: 1, attachmentNames: '["scan.pdf"]', attachmentSizes: '[4096]',
    }));
    expect(text(view)).toContain('This message has no text');
    expect(text(view).indexOf('This message has no text')).toBeLessThan(text(view).indexOf('scan.pdf'));
    expect(button(view, 'Try again')).toBeNull();
  });

  // Breaks: an HTML message of blank paragraphs shows an empty white box.
  it('says so for an HTML message with nothing in it', () => {
    const view = show(reply({ rawBody: '<p>&nbsp;</p>', cleanBody: '', bodyEmpty: true }));
    expect(text(view)).toContain('This message has no text');
    expect(view.find('[data-testid="body"]')?.textContent ?? '').not.toContain('nbsp');
  });

  // Breaks: a message whose text did not arrive looks like one that has none.
  it('says that the text could not be loaded, and "Try again" asks for it', () => {
    const view = show(reply({ rawBody: '', cleanBody: '' }), { failedBodies: new Set(['m1']) });
    expect(text(view)).toContain('Unable to load email content');
    expect(text(view)).not.toContain('This message has no text');
    toggle(button(view, 'Try again'));
    expect(retryBody.mock.calls).toEqual([['m1']]);
    expect(toggleThread).not.toHaveBeenCalled(); // the click must not close the message
  });

  // Breaks: a text that was never asked for has no way to be asked for.
  it('offers to load a text that has not been fetched', () => {
    const view = show(reply({ rawBody: '', cleanBody: '' }));
    expect(text(view)).toContain('No content available');
    toggle(button(view, 'Try again'));
    expect(retryBody.mock.calls).toEqual([['m1']]);
  });

  // THE regression (SET-D21): the reading font and size of Settings, Appearance change HTML mail only.
  it('draws a text message in the font and size chosen for reading', () => {
    const view = show(reply({ contentType: 'text', rawBody: 'See you there', cleanBody: 'See you there' }));
    const box = view.all('div').find((each) => each.textContent === 'See you there' && each.children.length === 0) as HTMLElement;
    expect([box.style.fontFamily, box.style.fontSize]).toEqual(['var(--reading-font)', 'var(--reading-size)']);
  });

  // Breaks: links in a text message are dead words, or one leaves the app
  // without the link check, or navigates the window itself.
  it('makes the links of a text message open through the link check', () => {
    const view = show(reply({ contentType: 'text', rawBody: 'See https://acme.example/plan.\nWrite to ann@example.org <b>now</b>', cleanBody: 'See https://acme.example/plan.\nWrite to ann@example.org <b>now</b>' }));
    const links = view.all('a[href]').filter((el) => /plan|mailto/.test(el.getAttribute('href')!));
    expect(links.map((el) => [el.textContent, el.getAttribute('href')])).toEqual([
      ['https://acme.example/plan', 'https://acme.example/plan'],
      ['ann@example.org', 'mailto:ann@example.org'],
    ]);
    expect(text(view)).toContain('plan.\nWrite to ann@example.org <b>now</b>'); // lines kept, markup is text
    for (const link of links) {
      const click = new MouseEvent('click', { bubbles: true, cancelable: true });
      link.dispatchEvent(click);
      expect(click.defaultPrevented).toBe(true);
    }
    expect(openExternal.mock.calls).toEqual([['https://acme.example/plan'], ['mailto:ann@example.org']]);
  });

  // Breaks: a mail whose sender's program wraps all of it in a signature
  // element opens blank.
  it('shows a message that is all signature, and hides a signature under a text', () => {
    const whole = show(reply({ rawBody: '<div class="gmail_signature"><p>The whole message</p></div>', cleanBody: 'x' }));
    expect(whole.find('[data-testid="body"]')?.textContent ?? '').toContain('The whole message');
    expect(button(whole, 'Show signature')).toBeNull();
    whole.unmount();
    const signed = show(reply({ rawBody: '<p>Hello</p><div class="gmail_signature">Bob, Acme</div>', cleanBody: 'x' }));
    expect(signed.find('[data-testid="body"]')!.textContent).toContain('Hello');
    expect(signed.find('[data-testid="body"]')!.textContent).not.toContain('Bob, Acme');
    expect(button(signed, 'Show signature')).not.toBeNull();
  });

  // Breaks: a closed message previews its markup, or "(no content)" where there is a file.
  it('previews text, never markup, and says when there is none', () => {
    const markup = '<!DOCTYPE html><html><head><style>p{color:red}</style></head><body><p>Your order</p><p>is here</p></body></html>';
    const view = show(reply({ cleanBody: markup, rawBody: '<p>x</p>' }), { open: false });
    expect(text(view)).toContain('Your order is here');
    expect(text(view)).not.toMatch(/DOCTYPE|color:red/);
    view.unmount();
    expect(text(show(reply({ rawBody: '\n', cleanBody: '', contentType: 'text', bodyEmpty: true }), { open: false }))).toContain('This message has no text');
  });

  // Breaks: an encrypted message, whose stored text is a placeholder, says it is empty.
  it('leaves the text of an encrypted message to the one that opens it', async () => {
    openPgp.mockResolvedValue({ ok: true, wasEncrypted: true, signature: { status: 'none' }, contentType: 'text', body: 'Secret at https://acme.example/s', attachments: [] });
    const view = show(reply({ rawBody: '\n', cleanBody: '', contentType: 'text', bodyEmpty: true, pgpStatus: 'encrypted' } as Partial<EmailRecord>));
    for (let i = 0; i < 3; i += 1) await settle();
    expect(text(view)).toContain('Secret at');
    expect(text(view)).not.toContain('This message has no text');
    expect(view.all('a[href="https://acme.example/s"]')).toHaveLength(1);
  });
});

describe.each(views)('a message the user marked Not spam, in %s', (_name, show) => {
  const PASS = JSON.stringify({ spf: 'pass', dkim: 'pass', dmarc: 'pass', overall: 'pass' });
  const filed = (over: Partial<EmailRecord> = {}) => reply({
    fromAddress: 'news@acme.example', authStatus: PASS, rawBody: '<p>Sale.</p>', spamScore: 6,
    spamReasons: '[{"id":"bulk","points":6,"detail":"Looks like bulk mail"}]', ...over,
  });
  const shield = (view: Mounted) => view.all('[data-security-level]').at(-1)?.getAttribute('data-security-level');

  // Breaks: each open says "The spam filter flagged this message" about a mail
  // the user has already taken out of Spam.
  it('opens without the spam filter\'s warning', () => {
    const flagged = show(filed());
    expect(flagged.find('[role="alert"]')!.textContent).toContain('The spam filter flagged this message');
    expect(shield(flagged)).toBe('caution');
    flagged.unmount();

    const overruled = show(filed({ spamUserVerdict: 'ham' }));
    expect(overruled.find('[role="alert"]')).toBeNull();
    expect(shield(overruled)).toBe('verified');
  });

  // Breaks: a lying link in that mail is blamed on the filter the user overruled, or not shown at all.
  it('still warns about a deceptive link, in its own words', () => {
    const view = show(filed({ spamUserVerdict: 'ham', rawBody: '<a href="https://evil.example/x">paypal.com</a>' }));
    expect(view.find('[role="alert"]')!.textContent).toContain('Be careful with this message');
    expect(view.find('[role="alert"]')!.textContent).not.toContain('Looks like bulk mail');
  });
});

describe.each(views)('a text mail with HTML in its words, in %s', (_name, show) => {
  const PASS = JSON.stringify({ spf: 'pass', dkim: 'pass', dmarc: 'pass', overall: 'pass' });
  const about = 'Our feed sends <description><![CDATA[<p><a href="https://feeds.example.net/1">https://blog.shop.example/q3</a></p>]]></description>.';

  // Breaks: a colleague's question about a feed is shown as it is written, without any link, and warns of a false one.
  it('warns of no link, for there is none to click', () => {
    const view = show(reply({ fromAddress: 'ravi@acme.example', authStatus: PASS, contentType: 'text', rawBody: about, cleanBody: about }));
    expect(view.find('[role="alert"]')).toBeNull();
    expect(view.all('[data-security-level]').at(-1)?.getAttribute('data-security-level')).toBe('verified');
  });
});
