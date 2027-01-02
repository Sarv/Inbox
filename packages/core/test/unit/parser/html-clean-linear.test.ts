import { decodeHTML } from 'entities';
import { describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../src/test-support/heavy-test-timeout';

// cleanEmailHtmlForLLM reads mail a stranger wrote on the MAIN process: the
// background categorizer runs it on arriving mail, reply drafts, summaries and
// the Inbox Agent on what the user opens. What breaks if this file fails
// (CASA re-validation, HTML DoS): a crafted body holds the main process again —
// sanitize-html's own htmlparser2 (12) costs the square of a body that never
// closes its elements or repeats end tags that close nothing (`<div>` 20 000
// times then `</p>` 25 000 times took about 0.5-0.9 s per call, `<svg><title>`
// repeated about 0.2 s), and the text
// passes after it were backtracking regexes, quadratic on a long run of
// non-breaking spaces (over a minute at 200 000), on `<img` with no `>`, on a
// src of `mailgun` repeated, and on decoded `<span>` text — or the fix changes
// one character of what ordinary mail turns into.

/** Every value sanitize-html returned, in order: the sanitize stage's output, compared below. */
const sanitized = vi.hoisted(() => [] as string[]);
vi.mock('sanitize-html', async (importOriginal) => {
  const real = (await importOriginal<{ default: (html: string, options?: unknown) => string }>()).default;
  return {
    default: (html: string, options?: unknown): string => {
      const out = real(html, options);
      sanitized.push(out);
      return out;
    },
  };
});

const sanitizeHtml = (await import('sanitize-html')).default as unknown as (html: string, options: unknown) => string;
const { HTML_MAIL_CORPUS, randomHtmlBodies } = await import('../../../src/test-support/html-mail-corpus');
const { measureParserStackWork } = await import('../../../src/test-support/parser-stack-work');
const { cleanEmailHtmlForLLM, collapseBlankLines, replaceImages, unwrapSpanAndSmall } = await import('../../../src/parser/html-clean');
const { asBrowserReads } = await import('../../../src/utils/browser-markup');
const { isMailgunOpenPixel } = await import('../../../src/utils/tracker-image');

// ── The cleaner as it was before the fix, verbatim: the reference ──────────

const OLD_TRACKER = /track\.|\/o\/\?|\/open\?|\/pixel|\/tracking|\/beacon|\/__track|sendclean|hs-analytics|mailchimp\.com\/track|sendgrid\.net\/wf|mailgun.*\/o\/|salesforce\.com\/servlet\/servlet\.ImageServer/i;

function oldImageMarker(attrs: string): string {
  const w = attrs.match(/\bwidth\s*=\s*['"]?(\d+)/i);
  const h = attrs.match(/\bheight\s*=\s*['"]?(\d+)/i);
  if ((w && parseInt(w[1]!, 10) <= 2) || (h && parseInt(h[1]!, 10) <= 2)) return '';
  const srcMatch = attrs.match(/\bsrc\s*=\s*"([^"]*)"/i)
    || attrs.match(/\bsrc\s*=\s*'([^']*)'/i)
    || attrs.match(/\bsrc\s*=\s*([^\s>]+)/i);
  const src = srcMatch?.[1] || '';
  if (!src) return '';
  if (OLD_TRACKER.test(src)) return '';
  return ' [image] ';
}
const oldReplaceImages = (s: string): string => s.replace(/<img\b([^>]*)\/?>/gi, (_m, attrs: string) => oldImageMarker(attrs));
const oldCollapseBlankLines = (s: string): string => s.replace(/(\s*\n\s*){3,}/g, '\n\n');
const oldUnwrapSpanAndSmall = (s: string): string => s.replace(/<(span|small)>([\s\S]*?)<\/\1>/gi, '$2');

function cleanAsBefore(html: string, options: { maxLength?: number; dropLinkHrefs?: boolean } = {}): string {
  let s = html || '';
  if (!s) return '';
  if (s.length > 200_000) s = s.slice(0, 200_000);
  // CHANGED on purpose: a CDATA section that a drawing does not show is left out in front of sanitize-html. Of all
  // the bodies here it is in two, `<svg><![CDATA[raw…`; the others come out of this as they went in.
  s = oldReplaceImages(asBrowserReads(s));
  s = sanitizeHtml(s, {
    allowedTags: ['p', 'br', 'div', 'span', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'blockquote', 'pre', 'code', 'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'mark', 'sub', 'sup', 'small', 'hr', 'a'],
    allowedAttributes: { a: options.dropLinkHrefs ? [] : ['href'] },
    nonTextTags: ['style', 'script', 'head', 'title', 'noscript'],
    disallowedTagsMode: 'discard',
  });
  s = decodeHTML(s);
  s = s.replace(/[ \t]+/g, ' ');
  s = oldCollapseBlankLines(s);
  for (let i = 0; i < 8; i++) {
    const before = s;
    s = s.replace(/<(\w+)>\s*<\/\1>/g, '');
    s = oldUnwrapSpanAndSmall(s);
    if (s === before) break;
  }
  s = s.replace(/(<br\s*\/?>\s*){3,}/gi, '<br /><br />');
  s = s.trim();
  if (options.maxLength && s.length > options.maxLength) s = s.substring(0, options.maxLength);
  return s;
}

// ── Inputs ───────────────────────────────────────────────────────────────────

/** A deterministic pseudo-random source, so a failure reproduces. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** `count` strings of up to `maxTokens` tokens drawn from `tokens`. */
function randomStrings(tokens: readonly string[], count: number, maxTokens: number, seed: number): string[] {
  const random = seeded(seed);
  return Array.from({ length: count }, () => {
    let s = '';
    const length = Math.floor(random() * (maxTokens + 1));
    for (let i = 0; i < length; i += 1) s += tokens[Math.floor(random() * tokens.length)]!;
    return s;
  });
}

/** Every string of up to `maxTokens` tokens from `tokens`. */
function allStrings(tokens: readonly string[], maxTokens: number): string[] {
  let level = [''];
  const out = [''];
  for (let i = 0; i < maxTokens; i += 1) {
    level = level.flatMap((prefix) => tokens.map((token) => prefix + token));
    for (const s of level) out.push(s);
  }
  return out;
}

/** Mail-shaped bodies for the passes around sanitize-html: images, blank lines, inline wrappers. */
const TEXT_PASS_BODIES = [
  '<p>Logo <img src="https://cdn.example.com/logo.png" width="120"> and pixel <img src="https://t.example.com/open?id=1" width="1" height="1"/></p>',
  '<p>A <IMG SRC=\'https://mailgun.example.org/o/abc\'> and <img alt=x> and <img src=https://x.example/a.png> <img src="https://track.example/x.gif">',
  '<p>cut off <img src="https://cdn.example.com/a.png"',
  '<div>one</div>\n\n\n\n<div>two</div>\n \u00a0\n\r\n<p>three</p>\n\n<p>four</p>',
  '<p>&lt;span&gt;literal&lt;/span&gt; and <span>real <small>small</small></span> &lt;SMALL&gt;x&lt;/small&gt;</p>',
  '<p><span> </span><b></b>text<br><br><br><br>after<br/>\n<br />\n<br></p>',
  '<p>&nbsp;&nbsp;\n&nbsp;\n&nbsp;\n&nbsp;</p><p>x</p>',
];

/**
 * Bodies htmlparser2 12 (sanitize-html's) reads differently from 10 (the
 * app's own readers): a nested link or heading, a nested form, `image`,
 * `<title>` and CDATA inside SVG and MathML, integration points, raw-text
 * elements 12 knows. The fix must leave each exactly as sanitize-html read it.
 */
const PARSER_DIVERGENCE_BODIES = [
  '<h2><h2></h2><font></h2><h2>caf&eacute;',
  '<h1>one<h2>two</h1>three</h2>four',
  '<a href="https://one.example">x<a href="https://two.example">y</a><font>z</a>after',
  '<form><form><div>in</form>out</form>end',
  '<p><image src="x.png">after image</p>',
  '<svg><title>Logo <b>bold</b></title><desc>About <i>this</i></desc><text x="0">Label</text><path d="M0"/></svg><p>after</p>',
  '<svg><foreignObject><div>html <b>inside</b><div/>more</div></foreignObject><rect/></svg>tail',
  '<svg><![CDATA[raw <b>cdata</b>]]><clipPath id="c"></clippath></svg><p>x</p>',
  '<math><mi>x</mi><mo>+</mo><mtext><b>t</b></mtext><title>m</title></math><b>after</b>',
  '<div><iframe><div>frame text</div></iframe><xmp><b>xmp</b></xmp><noembed><i>n</i></noembed>end</div>',
  '<svg><title>word <svg><title>word </title></svg></title></svg><p>x</p>',
  '<table><tr><td><svg><style>.a{}</style><a href="https://x.example/">svg link</a></svg></td></tr></table>',
];

/**
 * Marketing mail as it arrives: a long CSS head, then a table layout of
 * text, links and images. One that fits the 200 000-character cap and one
 * whose text starts past it.
 */
function marketingMail(cssRules: number): string {
  const css = Array.from({ length: cssRules }, (_, i) => `.c${i} td a.btn-${i}:hover { color: #1a73e8; padding: ${i % 9}px; }`).join('\n');
  const rows = Array.from({ length: 40 }, (_, i) =>
    `<tr><td class="c${i}"><h2>Offer ${i}</h2><p>Save ${i}% on everything &mdash; this week only.</p>`
    + `<a href="https://shop.example/p/${i}?utm_source=mail&amp;id=${i}"><span>Shop now</span></a>`
    + `<img src="https://cdn.example/${i}.png" width="300"></td></tr>`).join('');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${css}</style></head>`
    + `<body><table width="100%"><tr><td><table width="600">${rows}</table></td></tr></table>`
    + '<img src="https://email.mailgun.example.org/o/eJw" width="1" height="1"></body></html>';
}
const MARKETING_BODIES = [marketingMail(1500), marketingMail(4000)];

const CORPUS = [...HTML_MAIL_CORPUS, ...randomHtmlBodies(300), ...TEXT_PASS_BODIES, ...PARSER_DIVERGENCE_BODIES, ...MARKETING_BODIES];
/** As the callers ask: the categorizer keeps 1 000 characters, a thread message 2 000, the first message 6 000. */
const OPTION_SETS = [{}, { dropLinkHrefs: true }, { maxLength: 400 }, { maxLength: 1000 }, { maxLength: 2000 }, { maxLength: 6000 }];

/** What sanitize-html returned, cleaning `html` now and as before. */
function sanitizeStage(html: string): { now: string[]; before: string[] } {
  sanitized.length = 0;
  cleanEmailHtmlForLLM(html);
  const now = [...sanitized];
  sanitized.length = 0;
  cleanAsBefore(html);
  return { now, before: [...sanitized] };
}

// Heavy by design (whole bodies, corpora, builds): the CI time limit, see heavy-test-timeout.ts.
describe('cleanEmailHtmlForLLM — every body cleans exactly as before', { timeout: heavyTestTimeout(1_250) }, () => {
  // Breaks if the linear stack changes one character of what sanitize-html
  // returns (the input to every pass after it), for any corpus body — the
  // ones htmlparser2 10 and 12 read differently included.
  it('gets the same output from sanitize-html for every corpus body', () => {
    const differ = CORPUS.filter((html) => {
      const { now, before } = sanitizeStage(html);
      return JSON.stringify(now) !== JSON.stringify(before);
    });
    expect(differ).toEqual([]);
  });

  // Breaks if the fix changes the cleaned text that becomes a prompt: the
  // linear stack or any of the rewritten passes — at the lengths the AI paths
  // keep too, on marketing mail whose CSS head fills most of the input cap.
  it('cleans every corpus body to the same text, with each option', () => {
    expect(MARKETING_BODIES[0]!.length).toBeLessThan(200_000);
    expect(MARKETING_BODIES[1]!.indexOf('<body>')).toBeGreaterThan(200_000);
    expect(cleanEmailHtmlForLLM(MARKETING_BODIES[0]!, { maxLength: 1000 })).toContain('Offer 0');
    const differ = CORPUS.flatMap((html) => OPTION_SETS
      .filter((options) => cleanEmailHtmlForLLM(html, options) !== cleanAsBefore(html, options))
      .map((options) => [html.slice(0, 80), options]));
    expect(differ).toEqual([]);
  });

  // Breaks if sanitize-html stops taking the linear stack (the option is
  // dropped, or the parser falls back), which would let the identities above
  // pass on the quadratic parser.
  it("reads every body with sanitize-html's parser on the linear stack", async () => {
    const work = await measureParserStackWork(() => {
      for (const html of CORPUS) cleanEmailHtmlForLLM(html);
    });
    expect(work.parsers).toBeGreaterThan(CORPUS.length - 10);
    expect(work.linearParsers).toBe(work.parsers);
  });
});

describe('the text passes are the regexes they replaced', { timeout: heavyTestTimeout(330) }, () => {
  // Each pass against the regex it replaced, on every short string of the
  // tokens that matter to it and on longer random ones. Breaks if a pass
  // drifts from what the cleaner did before. The regex for images also took an `<img` in another tag (`<b<img>`)
  // and an `<img">` for one, which a browser and the parser do not, and the words behind it went with it (html-clean.test.ts).
  const allAreImages = /^(?:[^<]|<(?!img")[^<>]*>)*(?:<[^<>]*)?$/i;
  const cases: Array<[string, (s: string) => unknown, (s: string) => unknown, readonly string[], RegExp?]> = [
    ['replaceImages', replaceImages, oldReplaceImages, ['<img', '<IMG', '<imgx', '>', '/', ' src=a', " src='t.example/track.x'", ' width=1', '"', 'x'], allAreImages],
    ['the tracker test', (src) => replaceImages(`<img src="${src}">`), (src) => oldReplaceImages(`<img src="${src}">`), ['mailgun', 'MailGun', '/o/', '/O/', '/o/?', '\n', '\r', '\u2028', 'x', 'track.', 'mailgu']],
    ['isMailgunOpenPixel', isMailgunOpenPixel, (src) => /mailgun.*\/o\//i.test(src), ['mailgun', 'MAILGUN', '/o/', '/O', 'o/', '\n', '\u2029', 'x']],
    ['collapseBlankLines', collapseBlankLines, oldCollapseBlankLines, [' ', '\n', '\u00a0', '\r', '\t', 'a']],
    ['unwrapSpanAndSmall', unwrapSpanAndSmall, oldUnwrapSpanAndSmall, ['<span>', '</span>', '<SPAN>', '</Span>', '<small>', '</SMALL>', 'x', '<', '</spanx>']],
  ];
  it.each(cases)('%s', (_name, now, before, tokens, only = /^/) => {
    const inputs = [...allStrings(tokens, 5), ...randomStrings(tokens, 3000, 24, 20261205)].filter((s) => only.test(s));
    expect(inputs.length).toBeGreaterThan(10_000);
    expect(inputs.filter((s) => JSON.stringify(now(s)) !== JSON.stringify(before(s)))).toEqual([]);
  });
});

// Heavy by design (whole bodies, corpora, builds): the CI time limit, see heavy-test-timeout.ts.
describe('cleanEmailHtmlForLLM — a hostile body is cleaned in linear work', { timeout: heavyTestTimeout(360) }, () => {
  /**
   * Each hostile shape as the unit it repeats, at a size whose double still
   * fits the 200 000-character cap (checked below), and whether every `word`
   * in it is text sanitize-html keeps (not inside `<title>`, which it drops).
   */
  const HOSTILE: Array<[string, (n: number) => string, number, boolean]> = [
    // The reported shape: elements never closed, then paragraph ends that close nothing.
    ['divs never closed, then paragraph ends that close nothing', (n) => `${'<div>word '.repeat(n)}${'</p>'.repeat(Math.round(1.25 * n))}`, 4000, true],
    ['elements never closed', (n) => '<span>word '.repeat(n), 4000, true],
    ['elements followed by end tags that close nothing', (n) => '<span>word </b>'.repeat(n), 4000, true],
    ['links never closed', (n) => '<a href="https://example.com/">word '.repeat(n), 2000, true],
    ['allowed blocks never closed', (n) => '<blockquote><ul><li>word '.repeat(n), 2000, true],
    // Shapes htmlparser2 12 nests where 10 does not (found by fuzzing
    // 2026-12-05; the first two measured 0.2 s at the cap before the fix).
    ['SVG titles never closed', (n) => '<svg><title>word '.repeat(n), 4000, false],
    ['SVG with a stray end tag, then a title', (n) => '<svg></div><title>word '.repeat(n), 4000, false],
    ['MathML titles around a font closed by a heading end', (n) => '<math><title><font></h1>word '.repeat(n), 2000, false],
    ['links that close nothing in htmlparser2 12', (n) => '<a><a>word </a><font></a>'.repeat(n), 2000, true],
    ['headings that close nothing in htmlparser2 12', (n) => '<h2><h2>word </h2><font></h2>'.repeat(n), 2000, true],
    ['integration points nested in lists and tables', (n) => '<li><p><table><svg><title><foreignObject>word '.repeat(n), 2000, false],
    ['images and selects that never close', (n) => '<div></image><select><image>word '.repeat(n), 2000, true],
    ['MathML integration points', (n) => '<math><dd><title><mi>word '.repeat(n), 2000, false],
  ];

  // THE regression, per shape: doubling the body at most doubles the work of
  // sanitize-html's htmlparser2 on its stacks (it used to quadruple), and the
  // words sanitize-html keeps are all still in the text.
  it.each(HOSTILE)('%s', async (_shape, body, n, keepsWords) => {
    expect(body(2 * n).length).toBeLessThanOrEqual(200_000);
    let text = '';
    const once = await measureParserStackWork(() => cleanEmailHtmlForLLM(body(n)));
    const twice = await measureParserStackWork(() => {
      text = cleanEmailHtmlForLLM(body(2 * n));
    });
    expect(once.parsers).toBe(1);
    expect(once.linearParsers).toBe(1);
    expect(twice.entries).toBeLessThanOrEqual(2.2 * once.entries);
    if (keepsWords) expect(text.match(/word/g)).toHaveLength(2 * n);
    else expect(text).toBe(cleanAsBefore(body(2 * n)));
  });

  // Breaks if the counter stops seeing sanitize-html's htmlparser2 (a
  // separate ES-module copy) and its stacks, which would let every assertion
  // above pass on nothing: the cleaner as it was must register its quadratic
  // work on the reported shape and on the shapes only htmlparser2 12 nests.
  it.each([
    ['divs never closed, then paragraph ends that close nothing', (n: number) => `${'<div>word '.repeat(n)}${'</p>'.repeat(Math.round(1.25 * n))}`],
    ['SVG titles never closed', (n: number) => '<svg><title>word '.repeat(n)],
    ['links that close nothing in htmlparser2 12', (n: number) => '<a><a>word </a><font></a>'.repeat(n)],
  ])('sees the quadratic work sanitize-html did before on %s', async (_shape, body) => {
    const once = await measureParserStackWork(() => cleanAsBefore(body(600)));
    const twice = await measureParserStackWork(() => cleanAsBefore(body(1200)));
    expect(once.parsers).toBe(1);
    expect(once.linearParsers).toBe(0);
    expect(twice.entries).toBeGreaterThan(3.5 * once.entries);
  });
});

describe('the text passes are linear on hostile text', () => {
  // Each input made the regex it replaced rescan the rest of the text from
  // every position of a run (measured 2026-12-05 on an M-series Mac: a
  // whitespace run took 79 s at the cleaner's 200 000-character cap); under
  // those regexes each case here takes 13-25 s there, past the test timeout,
  // and fails. The scans finish at once.
  it('collapses blank lines in one pass over a long run of non-breaking spaces', () => {
    const run = '\u00a0'.repeat(200_000);
    expect(collapseBlankLines(`a\n\n${run}b`)).toBe(`a\n\n${run}b`);
    expect(collapseBlankLines(`a\n\n${run}\nb`)).toBe('a\n\nb');
  });

  it('finds image tags in one pass when no `>` follows them', () => {
    const tags = '<img'.repeat(100_000);
    expect(replaceImages(tags)).toBe(tags);
    expect(replaceImages(`<img src="https://cdn.example.com/a.png">${tags}`)).toBe(` [image] ${tags}`);
    const comments = '<!-- '.repeat(400_000);
    expect(replaceImages(`<img src="https://cdn.example.com/a.png">${comments}`)).toBe(` [image] ${comments}`);
  });

  it('tests a src of `mailgun` repeated in one pass', () => {
    expect(isMailgunOpenPixel('mailgun'.repeat(100_000))).toBe(false);
    expect(isMailgunOpenPixel(`${'mailgun'.repeat(100_000)}/o/`)).toBe(true);
  });

  it('unwraps inline tags in one pass when no closing tag follows them', () => {
    const tags = '<span><small>'.repeat(100_000);
    expect(unwrapSpanAndSmall(tags)).toBe(tags);
  });

  // The same, end to end at the cap: the body as the categorizer passes it.
  it('cleans a body of 200 000 non-breaking spaces at once', () => {
    expect(cleanEmailHtmlForLLM(`<p>a\n\n${'&nbsp;'.repeat(33_000)}b</p>`)).toMatch(/^<p>a\n\n\u00a0+b<\/p>$/);
    expect(cleanEmailHtmlForLLM(`a\n\n${'\u00a0'.repeat(199_000)}b`)).toMatch(/^a\n\n\u00a0+b$/);
  });
});
