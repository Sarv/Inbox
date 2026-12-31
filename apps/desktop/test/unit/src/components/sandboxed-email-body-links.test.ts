// @vitest-environment happy-dom
import { parse, serialize } from 'parse5';
import { describe, expect, it } from 'vitest';

import { fixBareLinks, forceLinksExternal, makeImagesNonBlocking } from '../../../../src/components/SandboxedEmailBody';

/** As a browser reads it. (happy-dom takes the last of two attributes of one name.) */
const parsed = (html: string): Document => new DOMParser().parseFromString(serialize(parse(html)), 'text/html');
const linkIn = (html: string): Element => parsed(html).querySelector('a')!;

/**
 * Links inside an email body must leave the app, not load inside it.
 *
 * THE incident: a hotel booking mail ("Your … token has been generated") whose
 * "Online Account" link loaded the remote page INSIDE the reading pane. The
 * iframe's sandbox is `allow-same-origin allow-popups` — no
 * `allow-top-navigation`, so a link cannot hijack the window, but nothing stops
 * it navigating the iframe itself and replacing the message with a live web
 * page in the user's inbox.
 *
 * The runtime click listener that was supposed to catch this attaches only once
 * the iframe document has parsed and gives up after ~1s of polling, so a large
 * marketing email — the kind full of links — loses that race silently. Rewriting
 * the markup removes the race: `target="_blank"` makes the click a window-open
 * request, which Electron hands to setWindowOpenHandler, which opens the real
 * browser and denies the popup. No JavaScript in the component has to run.
 */
describe('forceLinksExternal', () => {
  // THE regression: an ordinary http link must be forced out of the frame.
  it('forces a plain link to open outside the frame', () => {
    const link = linkIn(forceLinksExternal('<a href="https://x.com">Online Account</a>'));
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('href')).toBe('https://x.com');
  });

  // The opened page must never get a handle back to the frame, and a mail's
  // link should not leak where it was clicked from: `noreferrer` does both.
  it('adds noreferrer', () => {
    expect(linkIn(forceLinksExternal('<a href="https://x.com">X</a>')).getAttribute('rel')).toBe('noreferrer');
  });

  // An earlier version matched only as far as `href=`, so this guard inspected a
  // string that stopped before the VALUE and never fired. Every `#anchor` got
  // target="_blank", became a window-open of a fragment, and was denied — which
  // silently broke jump links inside long emails.
  it.each(['<a href="#section">Jump</a>', '<a href=" #section">Jump</a>', '<a href="">Top</a>'])('leaves an in-page link completely alone: %s', (html) => {
    expect(forceLinksExternal(html)).toBe(html);
  });

  /**
   * Regression: a click on an e-mail address left an empty reader, and no mail program opened. This was left alone, on the
   * belief that the frame's own way leads to the OS handler. In a release the page's security policy stops that way, which a
   * development run, without the policy, never shows. The window-open request goes to the same gate as a web link's.
   */
  it.each(['<a href="mailto:a@b.com">Mail</a>', '<a href="MAILTO:Ravi <a@b.com>">Mail</a>'])('asks for a window for %s', (html) => {
    expect(linkIn(forceLinksExternal(html)).getAttribute('target')).toBe('_blank');
  });

  // Regression: the same for a link in an image map.
  it('forces the links of an image map to open outside too', () => {
    const page = parsed(forceLinksExternal('<img usemap="#m"><map name="m"><area shape=rect coords="0,0,9,9" href="https://x.com" target=_self><area href="#top"></map>'));
    expect([...page.querySelectorAll('area')].map((area) => area.getAttribute('target'))).toEqual(['_blank', null]);
  });

  // Breaks: the sender's own `target` or `rel` counts, and the page opens in the
  // place of the mail, or gets a handle to it. Of two attributes of one name a
  // browser takes the first.
  it.each(['target="_self" rel="nofollow"', 'rel=opener target=x', 'TARGET="_top" REL="opener"'])('comes before the sender\'s %s', (own) => {
    for (const html of [`<a href="https://x.com" ${own}>X</a>`, `<a ${own} href="https://x.com">X</a>`]) {
      const link = linkIn(forceLinksExternal(html));
      expect([link.getAttribute('target'), link.getAttribute('rel')]).toEqual(['_blank', 'noreferrer']);
    }
  });

  // Real mail is not tidy: unquoted attribute values and uppercase tags are
  // both common from older senders and template engines.
  it('handles an unquoted href and an uppercase tag', () => {
    for (const html of ['<a href=https://x.com class=b>X</a>', '<A HREF="https://x.com">X</A>']) {
      expect(linkIn(forceLinksExternal(html)).getAttribute('target')).toBe('_blank');
    }
  });

  // An anchor used purely as a named destination has nothing to navigate to;
  // rewriting it would add attributes that mean nothing.
  it('leaves an anchor with no href untouched', () => {
    const html = '<a name="top">X</a>';
    expect(forceLinksExternal(html)).toBe(html);
  });

  it('rewrites every link in a message, not just the first', () => {
    const page = parsed(forceLinksExternal('<a href="https://a.com">A</a> and <a href="https://b.com">B</a>'));
    expect(page.querySelectorAll('a[target="_blank"]')).toHaveLength(2);
  });

  /**
   * Regression: `target=` or `rel=` was looked for anywhere in the tag. In the address of a link it was written over, and the
   * click opened "https://shop.example/go?rel=".
   */
  it.each([
    ['href="https://shop.example/go?rel=mail&target=sale"', 'https://shop.example/go?rel=mail&target=sale'],
    [`href='https://shop.example/?target=1' title="target='x"`, 'https://shop.example/?target=1'],
    ['title="Home > Sale" href=https://shop.example/go', 'https://shop.example/go'],
    // Another attribute that only ends in "href" was taken for the address, and the link opened in the frame.
    ['data-href="#top" href="https://shop.example/"', 'https://shop.example/'],
    ['href="https://shop.example/" href="#top"', 'https://shop.example/'],
    // The rest of the tag is not read, so it cannot be told that it is no jump link.
    ['title="a < b" href="https://shop.example/"', 'https://shop.example/'],
    ['href="https://shop.example/?a<b"', 'https://shop.example/?a<b'],
  ])('leaves the address of <a %s> as it is', (attributes, address) => {
    const link = linkIn(forceLinksExternal(`<a ${attributes}>Sale</a>`));
    expect(link.getAttribute('href')).toBe(address);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.textContent).toBe('Sale');
  });

  // Breaks: a link written this way opens the page in the place of the mail.
  it.each(['<a\nhref = "https://x.com" title="a<b">X</a>', '<svg><a xlink:href="https://x.com"><text>X</text></a></svg>'])('forces %s to open outside too', (html) => {
    expect(linkIn(forceLinksExternal(html)).getAttribute('target')).toBe('_blank');
  });

  // Non-link markup must survive untouched — this runs over the whole body.
  it('does not disturb surrounding markup', () => {
    const out = forceLinksExternal('<p>before</p><a href="https://x.com">X</a><img src="y.png">');
    expect(out).toContain('<p>before</p>');
    expect(out).toContain('<img src="y.png">');
  });
});

describe('fixBareLinks', () => {
  // Breaks: the text of a link becomes attributes of it, and its quotes hide what follows in the mail.
  it.each([`<a>https://x.com" b=' c="</a>`, '<svg><![CDATA[<a>https://x.com/]]</a>]]></svg>', '<a>https://x.com now</a>', '<a>https://x.com<b></b></a>', '<a>www.x.com</a>'])('makes no address of the text of %s', (html) => {
    expect(fixBareLinks(html)).toBe(html);
  });

  // Breaks: the text of a link that has an address of its own, or of what is no link, becomes one.
  it.each(['<a href="https://y.com">https://x.com</a>', '<a title="a>b" HREF=/y>https://x.com</a>', '<abbr>https://x.com</abbr></a>', '<a title="<b">https://x.com</a>', 'https://y.com</a><a title="<b">https://x.com</a>'])('leaves %s alone', (html) => {
    expect(fixBareLinks(html)).toBe(html);
  });

  it.each(['<a>https://x.com/p?a=1&amp;b=2</a>', '<a class="c>d" title=x>https://x.com/p?a=1&amp;b=2</a>', '<a >https://x.com/p?a=1&amp;b=2</A>', '<a>https://x.com/p?a=1&amp;b=2 \n</a>'])('gives %s its address', (html) => {
    expect(linkIn(fixBareLinks(html)).getAttribute('href')).toBe('https://x.com/p?a=1&b=2');
  });

  // Regression: the end of a tag was looked for in the value of an attribute, and the link got the address in there. No check of the mail saw it.
  it('takes no address out of a value', () => {
    const html = '<a title="x>https://evil.example</a>" href="https://bank.example/">bank.example</a>';
    expect(linkIn(fixBareLinks(html)).getAttribute('href')).toBe('https://bank.example/');
  });
});

describe('makeImagesNonBlocking', () => {
  // Regression: a `>` in the description of a picture was taken for the end of its tag. The picture was gone, and the rest of the tag stood in the mail as text.
  it.each(['<img alt="Home > Sale" src="https://shop.example/a.png">', "<img title='a > b' src=https://shop.example/a.png>", '<img src = "https://shop.example/a.png" alt="x" / >', '<IMG loading=eager referrerpolicy="unsafe-url" src="https://shop.example/a.png" alt=>'])('keeps %s whole', (html) => {
    const page = parsed(`${makeImagesNonBlocking(html)}after`);
    const picture = page.querySelector('img')!;
    expect(picture.getAttribute('src')).toBe('https://shop.example/a.png');
    expect(['loading', 'decoding', 'referrerpolicy'].map((name) => picture.getAttribute(name))).toEqual(['lazy', 'async', 'no-referrer']);
    expect(picture.getAttribute('alt') ?? '').not.toContain('loading');
    expect(page.body.textContent).toBe('after');
  });

  it('adds nothing to a tag that is not one', () => {
    for (const html of ['<img-x src="a.png">', '<img', '<img/src=a.png>', '<image src="a.png">']) expect(makeImagesNonBlocking(html)).toBe(html);
  });
});

/**
 * Regression: what is no tag to a browser got quotes and attributes too. They ended the value or kept the comment around
 * it open, so the reader showed a false bank link that was in no check, or left out words of an honest mail.
 */
describe('a tag in a value or a comment', () => {
  const shown = (html: string): string => parsed(forceLinksExternal(fixBareLinks(makeImagesNonBlocking(html)))).body.textContent!.replace(/\s+/g, ' ').trim();

  it.each([
    'Hello <span title="<a href=x><a href=https://evil.example/login>https://bank.example/login</a>"></span>bye',
    `Hello <span title="<a>https://x.example/</a><img src='a'><a href='https://evil.example/login'>bank.example</a>"></span>bye`,
    `Hello <span title='<a href="https://evil.example/">x</a>'></span>bye`,
    'Hello <img src="cid:a" title="See <a href=\'https://shop.example/\'>our shop</a> now" alt="Logo">bye',
    'Hello <!-- <img src="logo.png" width="100" -->bye<!-- end -->',
    'Hello <!--<img src=x-->bye<!-- end -->',
    'Hello <!-- <img alt="Home > Sale" src="logo.png" -->bye<!-- end -->',
    'Hello <!-- <a href="x" target=_blank-->bye<!-- end -->',
    'Hello <!--<a -->bye<!--<a>https://x.example</a>-->',
    `Hello <b title='<a href=x rel="'></b>bye<i title="x"></i>`,
    // The address became the end of the tag, and closed the comment.
    ...['--', '--!'].map((end) => `Hello <!--<a>https://x.example/${end}</a><a href=https://evil.example/login>bank.example</a>-->bye`),
    // In the name of an attribute, a space takes the value from it.
    ...['a', 'img'].map((name) => `Hello <b x<${name} ="><a href=https://evil.example/login>bank.example</a>"></b>bye`),
    // In a value without quotes, a space ends it.
    ...['a', 'img'].map((name) => `Hello <b x=<${name}/y=' z="'><a href=https://evil.example/login>bank.example</a>"></b>bye`),
  ])('changes nothing that is shown of %s', (html) => {
    expect(shown(html)).toMatch(/^Hello ?bye$/);
    expect(parsed(html).querySelectorAll('a')).toHaveLength(0);
    expect(parsed(forceLinksExternal(fixBareLinks(makeImagesNonBlocking(html)))).querySelectorAll('a')).toHaveLength(0);
  });
});
