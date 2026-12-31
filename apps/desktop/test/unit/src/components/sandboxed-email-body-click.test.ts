// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';

import { followJump, frameLinkToOpen } from '../../../../src/components/SandboxedEmailBody';

/**
 * Which link clicks inside the standard view's framed body the app opens
 * itself, and which it leaves to the frame's default action.
 *
 * What breaks if this file goes red: the standard view and the chat view
 * disagree about the same link again. The listener here kept its own copy of
 * the rule, checked `mailto:` in lower case only, and so sent a sender's
 * `MAILTO:` link down the web-link path that `mailto:` never takes. The rule
 * is shared now (utils/open-external); this pins that the listener uses it.
 */

/** An element inside a frame-like document, as a click would target it. */
const inBody = (html: string, selector: string) => {
  document.body.innerHTML = html;
  return document.querySelector(selector);
};

describe('frameLinkToOpen', () => {
  // The feature: a web link is the app's to open (in the system browser).
  it('opens a web link', () => {
    expect(frameLinkToOpen(inBody('<a href="https://example.test/plan">Plan</a>', 'a'))).toBe(
      'https://example.test/plan',
    );
  });

  // A click lands on whatever is inside the anchor — an image, a span.
  it('finds the link from an element inside it', () => {
    const img = inBody('<a href="https://example.test/"><span><img src="x.png"></span></a>', 'img');
    expect(frameLinkToOpen(img)).toBe('https://example.test/');
  });

  // Plaintext-converted mail wraps a bare address in an anchor with no href.
  it('takes a bare URL from an anchor with no href', () => {
    expect(frameLinkToOpen(inBody('<a> https://example.test/bare </a>', 'a'))).toBe(
      'https://example.test/bare',
    );
  });

  // THE regression: `MAILTO:` is the same link as `mailto:` — both are left to
  // the frame's default action, neither taken for a web link.
  it.each(['mailto:bob@acme.example', 'MAILTO:bob@acme.example', 'Mailto:bob@acme.example'])(
    'leaves %s to the default action',
    (href) => {
      expect(frameLinkToOpen(inBody(`<a href="${href}">Bob</a>`, 'a'))).toBeNull();
    },
  );

  // An in-page jump scrolls the body; it is not the browser's.
  it.each(['#section-2', ' #section-2'])('leaves an in-page jump alone: "%s"', (href) => {
    expect(frameLinkToOpen(inBody(`<a href="${href}">Jump</a>`, 'a'))).toBeNull();
  });

  // Regression: a click on a button in an image map left the reader empty, and opened nothing.
  it('opens a link in an image map', () => {
    expect(frameLinkToOpen(inBody('<map name="m"><area href="https://example.test/sale"></map>', 'area'))).toBe('https://example.test/sale');
  });

  // Not a link at all, or an anchor with nothing to open.
  it('ignores a click on no link, or on an anchor with nothing to open', () => {
    expect(frameLinkToOpen(inBody('<p>Just text</p>', 'p'))).toBeNull();
    expect(frameLinkToOpen(inBody('<a>not a url</a>', 'a'))).toBeNull();
    expect(frameLinkToOpen(null)).toBeNull();
  });
});

/**
 * Regression: a link to a place in the same message ("Back to top", a list of contents) did not go there. The frame loaded
 * the app's own page in place of the message, which left the reader empty.
 */
describe('followJump', () => {
  /** What is brought into sight by a click on the link of `html`: its text, '' for nothing, or null if the click is none of this. */
  const jump = (html: string): string | null => {
    const link = inBody(html, 'a b, a, area');
    const shown = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
    try {
      if (!followJump(link)) return null;
      return shown.mock.contexts.map((place) => ((place as Element) === document.body ? 'the top' : (place as Element).textContent)).join();
    } finally {
      shown.mockRestore();
    }
  };

  it.each([
    ['an id', '<a href="#prices">Go</a><p>no</p><p id="prices">Prices</p>', 'Prices'],
    ['a name, as older mail has it', '<a href="#prices">Go</a><a name="prices">Prices</a>', 'Prices'],
    ['an id that is written encoded', '<a href="#f%C3%BCr%20Sie">Go</a><p id="für Sie">Für Sie</p>', 'Für Sie'],
    ['an id that has the code in it', '<a href="#a%20b">Go</a><p id="a%20b">Code</p>', 'Code'],
    ['an id with a stray %', '<a href="#100%">Go</a><p id="100%">All</p>', 'All'],
    ['the top', '<a href="#"><b>Go</b></a>', 'the top'],
    ['the top by its name', '<a href="#top">Go</a>', 'the top'],
    ['the top, with an empty address', '<a href="">Go</a>', 'the top'],
    ['a place from an image map', '<map name="m"><area href="#prices"></map><p id="prices">Prices</p>', 'Prices'],
    // The click is still over: as a navigation it would replace the message.
    ['no place that is there', '<a href="#gone">Go</a>', ''],
  ])('goes to %s', (_what, html, place) => {
    expect(jump(html)).toBe(place);
  });

  it.each(['<a href="https://example.test/#prices">Go</a>', '<a href="mailto:a@acme.example">Go</a>', '<a>Go</a>'])('leaves %s alone', (html) => {
    expect(jump(html)).toBeNull();
    expect(followJump(null)).toBe(false);
  });
});
