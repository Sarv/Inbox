import { extractHtml } from '@sarv-in/mailguard/content';
import { asBrowserReads, stripHtmlTags } from '@sarvinbox/core/html-text';
import { html as standard, parse, type DefaultTreeAdapterMap } from 'parse5';
import { describe, expect, it } from 'vitest';

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { stripBlockingResources } from '../../../../src/utils/email-strip';

/**
 * The words and links the app reads out of a mail against those of the page that a browser builds, on random pages of
 * the marks they once disagreed about (`asBrowserReads` in core, whose own test names the cases). parse5 builds the
 * page by the standard, as Chromium does, from the mail as the chat view has it and as the list view cuts it. It stands
 * here and not in core because this app has parse5 and the reader.
 *
 * The app may read more than is shown, and does where it is not certain. It must never miss anything: then a sender can
 * show the user words that the list's preview, search, the AI and the spam filter do not have, or a false link that no
 * check sees.
 *
 * Left out are the elements whose content is text to the parser or to a browser: scripts, frames, titles and the like.
 * The app reads some of them in another way with a mark or without. And a <select>, in which Chromium reads every tag
 * and shows none of the words, while parse5 still leaves out most tags in it, a <style> too.
 */
type Node = DefaultTreeAdapterMap['childNode'] | DefaultTreeAdapterMap['document'];

const numbered = (text: string): string[] => text.match(/w\d+x/g) ?? [];

/** The numbered words that a browser shows of a page, and the addresses of its links. */
function shownOn(html: string): string[] {
  const shown: string[] = [];
  const read = (node: Node, isDrawn: boolean): void => {
    if ('value' in node && isDrawn) shown.push(...numbered(node.value));
    if (!('childNodes' in node) || node.nodeName === 'script' || node.nodeName === 'style') return;
    if (node.nodeName === 'a' && 'attrs' in node) shown.push(...node.attrs.filter(({ name }) => name === 'href').map(({ value }) => value));
    // An SVG draws words in a <text> only.
    const isInSvg = 'namespaceURI' in node && node.namespaceURI === standard.NS.SVG;
    const startsSvg = node.nodeName === 'svg';
    const draws = !isInSvg || node.nodeName === 'text' || (isDrawn && !startsSvg);
    for (const child of node.childNodes) read(child, draws);
  };
  read(parse(html, { scriptingEnabled: false }), true);
  return shown;
}

const VIEWS: Record<string, (html: string) => string> = {
  chat: (html) => html,
  list: (html) => `<!DOCTYPE html><html><head></head><body>${stripBlockingResources(html)}</body></html>`,
};

/** What the app misses of a page, by the view that shows it. */
function missedOf(html: string): object[] {
  const read = new Set([...numbered(stripHtmlTags(html)), ...extractHtml(asBrowserReads(html)).links.map(({ href }) => href)]);
  return Object.entries(VIEWS).flatMap(([view, build]) => {
    const missed = shownOn(build(html)).filter((part) => !read.has(part));
    return missed.length === 0 ? [] : [{ view, html, missed }];
  });
}

/** mulberry32: the same pages on every run. */
const seeded = (seed: number) => {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const MARKS = ['<![CDATA[', '<![CDATA[', '<![CDATA[', ']]>', ']]>', '>', '--!>', '<!>'];
const HTML = [
  '<p>', '</p>', '<div>', '</div>', '<b>', '</b>', '<br>', '<a title="', '">', '<!--', '-->', '<!--!>', '<!---!>', '<!---->', '<!-->',
  '</p >', '</b x>', '<br/>', '-', '--', '!', '<!->', '<!x>', '<', '&lt;', '&amp;', '<style>', '</style>', '\r\n', '\u{1F600}', '\0',
];

/** A page without one is not read by asBrowserReads, and comes out as it always did. */
const HAS_MARK = /<!\[CDATA\[|<!-?>|--!>/;

/** A page of `length` pieces: words, marks and markup in any order. */
function pageOfMarks(random: () => number, length: number): string {
  let html = '';
  let words = 0;
  for (let i = 0; i < length; i += 1) {
    const roll = random();
    const pieces = roll < 0.65 ? MARKS : HTML;
    html += roll < 0.35 ? ` w${(words += 1)}x ` : pieces[Math.floor(random() * pieces.length)];
  }
  return html;
}

const TANGLED = [
  'svg', 'svg', 'svg', 'svg', 'svg', 'math', 'math', 'g', 'g', 'text', 'text', 'font', 'desc', 'foreignObject', 'mi', 'annotation-xml', 'metadata',
  'b', 'i', 'a', 'nobr', 'p', 'div', 'form', 'table', 'tr', 'td', 'tbody', 'thead', 'li', 'ul', 'span', 'button', 'section', 'h1', 'h2', 'img', 'br', 'hr',
  'input', 'pre', 'dd', 'object', 'constructor',
];

/** Elements opened and closed in any order, with sections, marks and links among them. */
function tangledPage(random: () => number): string {
  const pick = (from: readonly string[]) => from[Math.floor(random() * from.length)]!;
  let words = 0;
  const word = () => ` w${(words += 1)}x `;
  const link = () => `<a href="/${words}">${word()}</a>`;
  let html = word();
  for (let i = 4 + Math.floor(random() * 10); i > 0; i -= 1) {
    const roll = random();
    const name = pick(TANGLED);
    if (roll < 0.15) html += word();
    else if (roll < 0.35) html += `<![CDATA[${pick(['', ' > ', ' > ', '<b>', '<!--', '<style>', '</svg>', '<a title="', '&amp;'])}${pick([word(), link(), ' > '])}${pick(['', ' > ', '<style>'])}]]>`;
    else if (roll < 0.4) html += pick(['<!>', '<!-- x --!>', '<!--!>', '-->']);
    else html += pick([`<${name}>`, `<${name}>`, `<${name}>`, `</${name}>`, `</${name}>`, `<${name}/>`, `</${name} >`, `<${name} color="red" encoding="text/html">`]);
  }
  return `${html}${word()}${link()}`;
}

describe('the words and links of a mail, as the reader shows them', { timeout: heavyTestTimeout(1_500) }, () => {
  it.each([['marks', 20261230, (random: () => number) => pageOfMarks(random, 3 + Math.floor(random() * 14))], ['badly closed elements', 1012027, tangledPage]])(
    'are read from every page of %s',
    (_what, seed, page) => {
      const random = seeded(seed);
      const pages = Array.from({ length: 5_000 }, () => page(random)).filter((html) => HAS_MARK.test(html));
      expect(pages.length).toBeGreaterThan(3_000);
      expect(pages.flatMap(missedOf).slice(0, 3)).toEqual([]);
    },
  );

  it.each(['svg', 'math'])('are read after every element in <%s>', (drawing) => {
    const names = [...new Set([...Object.values(standard.TAG_NAMES), 'g', 'text', 'path', 'mrow', 'constructor'])]
      .filter((name) => !['script', 'style', 'title', 'textarea', 'xmp', 'iframe', 'noembed', 'noframes'].includes(name));
    const pages = names.flatMap((name) =>
      [`<${name}>`, `<${name}/>`, `<${name} color="red" encoding="text/html">`, `<${name}></${name}>`, `</${name}>`]
        .map((tag) => `w1x <${drawing}>${tag}<text><![CDATA[ w2x > w3x <a href="/1"> w4x </a> ]]> w5x`));
    expect(names.length).toBeGreaterThan(100);
    expect(pages.flatMap(missedOf)).toEqual([]);
  });
});
