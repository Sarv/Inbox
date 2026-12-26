// @vitest-environment happy-dom
import type { EmailRecord } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, cleanup, render, type Mounted } from '../../../../helpers/render';

import { ELEVEN_AM, email, TEN_AM } from './email-fixture';
import { readerContext } from './reader-views-fixture';

/**
 * The head of an opened message, on its first card and in the list below it:
 * who it went to, when, and what a click there does.
 *
 * What breaks if this file goes red: a click on the shield or the date, to read
 * what it says, closes the message; or the head hides that people were in Cc.
 */
vi.mock('../../../../../src/components/SandboxedEmailBody', () => ({ SandboxedEmailBody: ({ html }: { html: string }) => <div data-body>{html}</div> }));
vi.mock('../../../../../src/components/email-detail/EmailMenu', () => ({ EmailMenu: () => null }));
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

const collapse = vi.fn();
const OPENER = email({ id: 'opener', date: TEN_AM });
const views = [
  ['the first card', (message: EmailRecord) => render(<EmailCard ctx={readerContext([message], { setMainEmailExpanded: collapse })} />)],
  ['a message below it', (message: EmailRecord) => render(<ThreadList ctx={readerContext([OPENER, message], { toggleThread: collapse })} />)],
] as const;
const message = (over: Partial<EmailRecord> = {}) => email({ id: 'm1', date: ELEVEN_AM, rawBody: '<p>Hi</p><div>--</div>', ...over });
const press = (element: Element) => act(() => { element.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const dateOf = (view: Mounted) => view.all('span').find((each) => each.children.length <= 1 && /^[A-Z][a-z]{2} \d+, |\bago\)|just now/.test(each.textContent ?? ''))!;

beforeEach(() => { (window as unknown as { electronAPI: unknown }).electronAPI = {}; });
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.useRealTimers(); });

describe.each(views)('%s', (_name, show) => {
  // THE regression (R-33): the message closes.
  it('stays open when the shield or the date is clicked, and closes at its name', () => {
    const view = show(message());
    press(view.find('[role="img"][aria-label^="Security"]')!);
    press(dateOf(view));
    expect(collapse).not.toHaveBeenCalled();
    press(view.all('span').find((each) => each.textContent === 'Alice Chen')!);
    expect(collapse).toHaveBeenCalledTimes(1);
  });

  // THE regression (R-22): the whole date is only under "Show details".
  it('has the whole date in a tooltip', () => {
    vi.useFakeTimers();
    const view = show(message());
    act(() => { (dateOf(view).querySelector('div, span') ?? dateOf(view)).dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
    act(() => { vi.advanceTimersByTime(40); });
    expect(view.all('.fixed').map((tip) => tip.textContent)).toEqual([expect.stringMatching(/^[A-Z][a-z]+day, [A-Z][a-z]+ \d+, \d{4} at \d+:\d\d [AP]M$/)]);
  });

  // THE regression (LT-048): beside the longer date the sender's name had no room left at all.
  // What a narrow head hides is the part in brackets, and only that (message-head.css).
  it('gives the sender the room of "(… ago)" when it is narrow', () => {
    vi.useFakeTimers({ now: (ELEVEN_AM + 2 * 86_400) * 1000 });
    const view = show(message());
    const ago = view.all('.message-head-ago').at(-1)!;
    expect(ago.textContent).toBe(' (2 days ago)');
    expect(ago.parentElement!.textContent).toMatch(/^[A-Z][a-z]{2} \d+, \d+:\d\d [AP]M \(2 days ago\)$/);
    // One box in the tooltip's row of boxes: apart, the space before the bracket is gone ("PM(2 days ago)").
    expect(ago.parentElement!.className).not.toContain('flex');
    const row = ago.closest('.message-head .message-head-row')!;
    expect([...row.children].map((part) => part.classList.item(0))).toEqual(['message-head-sender', 'message-head-facts']);
    expect(row.querySelector('.message-head-sender')!.textContent).toContain('Alice Chen');
  });

  // THE regression (LT-089): mail without a From has an empty circle and no name at all.
  it('says that there is no sender', () => {
    const view = show(message({ fromName: null, fromAddress: '' }));
    expect(view.all('.message-head-sender .truncate').map((each) => each.textContent)).toContain('(no sender)');
    expect(view.all('[data-avatar-source] > span').map((each) => each.textContent)).toContain('?');
  });

  // THE regression (R-33): "to asha@acme.example" for a mail that ten people in Cc read.
  it('counts the people in Cc', () => {
    const to = (over: Partial<EmailRecord>) => {
      const view = show(message(over));
      const line = /to (.*?)Show details/.exec(view.container.textContent ?? '')?.[1];
      view.unmount();
      return line;
    };
    expect(to({ toAddress: 'asha@acme.example', ccAddress: 'bo@acme.example, cy@acme.example' })).toBe('asha@acme.example, +2 more');
    expect(to({ toAddress: 'asha@acme.example', ccAddress: null })).toBe('asha@acme.example');
    expect(to({ toAddress: '', ccAddress: 'bo@acme.example' })).toBe('bo@acme.example');
  });

  // THE regression (LT-086): "Hide signatures in messages" did nothing for plain-text mail.
  it('folds the signature of a plain-text mail behind the same button', () => {
    const text = 'The report is in.\n\n-- \nPaula Stone\nQuarry Ltd';
    const toggled: string[] = [];
    const plain = message({ contentType: 'text', rawBody: text, cleanBody: text } as Partial<EmailRecord>);
    const button = (view: Mounted) => view.all('button').find((each) => /signature/.test(each.textContent ?? ''));
    const folded = _name === 'the first card'
      ? render(<EmailCard ctx={readerContext([plain], { toggleSignature: (id: string) => { toggled.push(id); } })} />)
      : render(<ThreadList ctx={readerContext([OPENER, plain], { toggleSignature: (id: string) => { toggled.push(id); }, expandedThreads: new Set(['m1']) })} />);
    expect(folded.container.textContent).toContain('The report is in.');
    expect(folded.container.textContent).not.toContain('Quarry Ltd');
    expect(button(folded)?.textContent).toBe('Show signature');
    press(button(folded)!);
    expect(toggled).toEqual(['m1']);
    folded.unmount();
    const shown = _name === 'the first card'
      ? render(<EmailCard ctx={readerContext([plain], { showSignatures: new Set(['m1']) })} />)
      : render(<ThreadList ctx={readerContext([OPENER, plain], { showSignatures: new Set(['m1']), expandedThreads: new Set(['m1']) })} />);
    expect(shown.container.textContent).toContain('Quarry Ltd');
    expect(button(shown)?.textContent).toBe('Hide signature');
  });

  // THE regression (R-33): a stray "--" under the text of a mail without a signature.
  it('does not show a "--" that nothing follows', () => {
    const view = show(message());
    expect(view.find('[data-body]')!.textContent).toBe('<p>Hi</p><div></div>');
  });
});
