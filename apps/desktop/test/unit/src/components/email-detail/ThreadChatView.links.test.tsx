// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, cleanup, render } from '../../../../helpers/render';

import { ELEVEN_AM, email, TEN_AM } from './email-fixture';
import { readerContext } from './reader-views-fixture';

/**
 * A click on a link in a chat bubble, with the REAL chat library.
 *
 * What breaks if this file goes red: a click on a mail address or a web link in
 * the chat view does nothing, or takes the app's own window to the link. The
 * library stops every such click and leaves the opening to the app, so a link
 * the app's handler refuses is a dead one, and a stand-in for the library
 * (the other ThreadChatView suites) cannot show that.
 */

vi.mock('../../../../../src/components/InlineReply', () => ({ InlineReply: () => null }));
vi.mock('../../../../../src/components/InlineForward', () => ({ InlineForward: () => null }));
vi.mock('../../../../../src/services/ai-service', () => ({ getCurrentUserEmail: () => 'me@acme.example' }));
vi.mock('../../../../../src/services/image-cache', () => ({ resolveRefsInHtml: (html: string) => html }));
vi.mock('../../../../../src/utils/remote-images', () => ({
  remoteImageFactsOf: (message: unknown) => message,
  shouldAutoLoadRemoteImages: () => false,
  useImageTrustSelector: <T,>(select: () => T) => select(),
}));

const storeState = { failedBodies: new Set<string>(), fetchEmailBody: vi.fn(), markMessageStarred: vi.fn(), clearSelectedEmail: vi.fn() };
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign(
    (select: (state: typeof storeState) => unknown) => select(storeState),
    { getState: () => storeState, setState: vi.fn() },
  ),
}));

const { ThreadChatView } = await import('../../../../../src/components/email-detail/ThreadChatView');

const openExternal = vi.fn(async (_url: string) => ({ success: true }));
beforeEach(() => {
  openExternal.mockClear();
  (window as unknown as { electronAPI: unknown }).electronAPI = { app: { openExternal } };
});
afterEach(() => {
  cleanup();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

/** Click the link with this text in the answer's bubble, as the browser does. */
function clickLink(href: string): MouseEvent {
  const view = render(<ThreadChatView ctx={readerContext([
    email({ id: 'opener', date: TEN_AM, rawBody: '<p>Who has the numbers?</p>' }),
    email({ id: 'answer', date: ELEVEN_AM, rawBody: `<p>Please ask <a href="${href}"><b>this one</b></a> today.</p>` }),
  ], { chatViewActive: true })} />);
  const target = view.all('.sec-body a b').find((each) => each.textContent === 'this one');
  if (!target) throw new Error('the link is not in a bubble');
  const click = new MouseEvent('click', { bubbles: true, cancelable: true });
  act(() => { target.dispatchEvent(click); });
  return click;
}

describe('a click on a link in a chat bubble', () => {
  // THE regression: a click on a mail address in the chat view did nothing.
  it.each(['mailto:bob@acme.example?subject=Numbers', 'MAILTO:bob@acme.example'])('hands %s to main', (href) => {
    const click = clickLink(href);
    expect(openExternal.mock.calls).toEqual([[href]]);
    expect(click.defaultPrevented).toBe(true); // the window itself goes nowhere
  });

  // Breaks: a web link is dead, or leaves the app without the link warning.
  it('hands a web link to main', () => {
    const click = clickLink('https://example.test/plan');
    expect(openExternal.mock.calls).toEqual([['https://example.test/plan']]);
    expect(click.defaultPrevented).toBe(true);
  });
});
