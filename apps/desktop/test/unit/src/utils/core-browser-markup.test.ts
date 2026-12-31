// @vitest-environment happy-dom
import { extractHtml } from '@sarv-in/mailguard/content';
import { asBrowserReads, stripHtmlTags } from '@sarvinbox/core/html-text';
import { html as standard, parse, type DefaultTreeAdapterMap } from 'parse5';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { buildPrintDocument } from '../../../../src/components/email-detail/print-document';
import { buildSrcdoc } from '../../../../src/components/SandboxedEmailBody';
import { StandardDomParser } from '../../../helpers/standard-dom-parser';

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
 * Left out are a <select>, in which Chromium reads every tag, while parse5 still leaves out most of them, and an
 * <option>, which shows the text of a title or a style sheet in it. Core's own test has cases of both.
 */
type Node = DefaultTreeAdapterMap['childNode'] | DefaultTreeAdapterMap['document'];

const numbered = (text: string): string[] => text.match(/w\d+x/g) ?? [];

/** Beside scripts and style sheets. A formula has no such elements, and shows what is in them. */
const NOT_SHOWN: ReadonlySet<string> = new Set(['title', 'iframe', 'noembed', 'noframes', 'template']);

/** The numbered words that a browser shows of a page, and the addresses of its links. */
function shownOn(html: string): string[] {
  const shown: string[] = [];
  const read = (node: Node, isDrawn: boolean): void => {
    if ('value' in node && isDrawn) shown.push(...numbered(node.value));
    if (!('childNodes' in node) || node.nodeName === 'script' || node.nodeName === 'style') return;
    if (NOT_SHOWN.has(node.nodeName) && 'namespaceURI' in node && node.namespaceURI !== standard.NS.MATHML) return;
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
  list: (html) => buildSrcdoc(html, '', false, false),
  print: (html) => buildPrintDocument({ date: 0, rawBody: html, contentType: 'html' }, false),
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

const TEXT_ELEMENTS = ['script', 'style', 'title', 'textarea', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext', 'template'];
const AROUND_TEXT = [
  'svg', 'math', 'p', 'b', 'div', 'a', 'link', 'mtext', 'foreignObject', 'desc', 'html', 'head', 'body', 'table', 'td', 'g', 'text', 'mi', 'frame',
  'annotation-xml', 'form', 'button', 'span',
];

/** Elements in which tags are text to a browser or to the parser, in and around tags, values and comments in any order. */
function pageOfText(random: () => number): string {
  const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
  let words = 0;
  const word = () => ` w${(words += 1)}x `;
  const link = () => `<a href="/${words}">${word()}</a>`;
  const inValue = (depth: number): string => {
    const open = pick(['"', "'", '']);
    const content = Array.from({ length: 1 + Math.floor(random() * 3) }, () => pick([
      word, () => '<!--', () => '-->', () => '>', () => '"', () => `</${pick(TEXT_ELEMENTS)}>`, () => `<${pick(TEXT_ELEMENTS)}>`, () => `<${pick(['a', 'link', 'script', 'svg'])}`,
      () => (depth > 0 ? tag(depth - 1) : 'v'),
    ])()).join('');
    return ` ${pick(['x', 'title', 'src', 'href', 'x<link'])}${pick(['=', '=', ' = ', ''])}${open}${content}${open}`;
  };
  const tag = (depth: number): string => {
    const name = pick(random() < 0.6 ? TEXT_ELEMENTS : AROUND_TEXT);
    const values = random() < 0.3 ? inValue(depth) : '';
    return pick([`<${name}${values}>`, `<${name}${values}>`, `<${name}${values}/>`, `<${name} / >`, `</${name}>`, `</${name}>`, `</${name}/>`, `</${name}${values}>`, `</ ${name}>`, `<${name}`, `</${name}`]);
  };
  let html = '';
  for (let i = 2 + Math.floor(random() * 9); i > 0; i -= 1) {
    html += pick([
      word, word, link, link, () => tag(1), () => tag(1), () => tag(1), () => tag(0),
      () => pick(['<!--', '-->', '--!>', '<!>', '<!-->', '<![CDATA[', ']]>', '"', "'", '>', '<', '<?', '<!x', '&lt;', '\x1c', '\x0f', '\x0b', '\u00a0', '@import "', ';']),
      () => pick(['<svg><a xlink:href="/x">', '<style/>', '</head>', ' ==">', '<!<link>', '<?<link>']),
    ])();
  }
  return `${html}${word()}${link()}`;
}

const CUT = [
  '<style>', '</style>', '<', '/style>', '</sty', 'le>', '@import "x";', '@font-face{}', '{', '<p', '<p>', ' title="', '"', "'", '>', '> ', ' ', '</p>', '<br>', '<br><br><br>',
  '<link', '<link>', '<script>', '<script', '</script>', '<iframe', '<iframe>', '<div', '</div>', ' href=/x', '<a', '</a>', '<!--', '-->', '<svg>', '<math>', '</svg>', '/', '<span', '</span>', '<b', '<noembed>', '</noembed>', '<title>', '</title>',
];

/** What the reader's list view cuts out of a mail, and what stands around it, in any order. */
function pageOfCuts(random: () => number): string {
  let words = 0;
  let html = '';
  for (let i = 4 + Math.floor(random() * 14); i > 0; i -= 1) {
    const roll = random();
    if (roll < 0.15) html += ` w${(words += 1)}x `;
    else if (roll < 0.25) html += `<a href=/${(words += 1)}>w${words}x</a>`;
    else html += CUT[Math.floor(random() * CUT.length)];
  }
  return `${html} w${words + 1}x`;
}

describe('the words and links of a mail, as the reader shows them', { timeout: heavyTestTimeout(1_500) }, () => {
  beforeAll(() => {
    vi.stubGlobal('DOMParser', StandardDomParser);
    // happy-dom reports every frame as one it does not load.
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // Breaks: an element in which tags are text to one of the two hides words, or a link, from the app. These need no mark.
  it('are read from every page with elements in which tags are text', () => {
    const random = seeded(31122026);
    const pages = Array.from({ length: 5_000 }, () => pageOfText(random));
    expect(pages.flatMap(missedOf).slice(0, 3)).toEqual([]);
  });

  // Breaks: what the list view, or the print page, cuts out of a mail turns hidden text into words, or into a false link that no check has seen.
  it('are read from every page with pieces that the reader cuts out', () => {
    const random = seeded(1012028);
    const pages = Array.from({ length: 5_000 }, () => pageOfCuts(random));
    expect(pages.flatMap(missedOf).slice(0, 3)).toEqual([]);
  });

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
      .filter((name) => !['select', 'option'].includes(name));
    const pages = names.flatMap((name) =>
      [`<${name}>`, `<${name}/>`, `<${name} color="red" encoding="text/html">`, `<${name}></${name}>`, `</${name}>`]
        .map((tag) => `w1x <${drawing}>${tag}<text><![CDATA[ w2x > w3x <a href="/1"> w4x </a> ]]> w5x`));
    expect(names.length).toBeGreaterThan(100);
    expect(pages.flatMap(missedOf)).toEqual([]);
  });
});
