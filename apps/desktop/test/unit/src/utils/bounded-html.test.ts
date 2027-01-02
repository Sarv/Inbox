import * as logging from '@sarvinbox/core/logger';
import { defaultTreeAdapter as tree, parse, Parser, type DefaultTreeAdapterTypes } from 'parse5';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { boundedHtml } from '../../../../src/utils/bounded-html';

// A browser needs minutes for 400 KB of `<span>x` that nothing ends, and 300 tables in each other end the page. Such a
// mail is stored, so it froze the window each time it was opened, answered or printed. The guard puts what stands too
// deep beside the elements around it. What breaks if this file goes red: a mail freezes the window again, or loses words
// or links, or an ordinary mail is changed on its way to the screen.

type Node = DefaultTreeAdapterTypes.Node;
const childrenOf = (node: Node): Node[] => ('content' in node ? node.content.childNodes : 'childNodes' in node ? node.childNodes : []);
const inlineNames = new Set(['a', 'b', 'font', 'i', 'span', 'u', 'x-y']);

/** What a page is made of, in a frame that runs no scripts; read without a call in a call. */
function look(html: string) {
  const seen = { deepest: 0, inline: 0, elements: 0, text: '', names: new Map<string, number>() };
  const left: { node: Node; depth: number; inline: number; isStyle?: boolean }[] = [{ node: parse(html, { scriptingEnabled: false }), depth: 0, inline: 0 }];
  for (let next = left.pop(); next; next = left.pop()) {
    const { node } = next;
    // A sign that a browser draws around a quote is written where the quote is not one any more.
    if (tree.isTextNode(node as never) && !next.isStyle) seen.text += (node as DefaultTreeAdapterTypes.TextNode).value.replace(/[“”]/g, '');
    const isElement = 'tagName' in node;
    if (isElement) {
      seen.elements += 1;
      seen.names.set(node.tagName, (seen.names.get(node.tagName) ?? 0) + 1);
      if (node.tagName === 'br' || node.tagName === 'p') seen.text += ' ';
    }
    const depth = next.depth + (isElement ? 1 : 0);
    const inline = isElement ? (inlineNames.has(node.tagName) ? next.inline + 1 : 0) : next.inline;
    seen.deepest = Math.max(seen.deepest, depth);
    seen.inline = Math.max(seen.inline, inline);
    for (const child of [...childrenOf(node)].reverse()) left.push({ node: child, depth, inline, isStyle: isElement && node.tagName === 'style' });
  }
  return { ...seen, words: seen.text.split(/\s+/).filter(Boolean) };
}

/** How many of these stand in each other. */
function inEachOther(html: string, ...names: string[]): number {
  let most = 0;
  const left: { node: Node; count: number }[] = [{ node: parse(html, { scriptingEnabled: false }), count: 0 }];
  for (let next = left.pop(); next; next = left.pop()) {
    const count = next.count + ('tagName' in next.node && names.includes(next.node.tagName) ? 1 : 0);
    most = Math.max(most, count);
    for (const child of childrenOf(next.node)) left.push({ node: child, count });
  }
  return most;
}

/** What is around each word, from the nearest on. */
function around(html: string, word: string): DefaultTreeAdapterTypes.Element[] {
  const left: { node: Node; path: DefaultTreeAdapterTypes.Element[] }[] = [{ node: parse(html, { scriptingEnabled: false }), path: [] }];
  for (let next = left.pop(); next; next = left.pop()) {
    const { node, path } = next;
    if (tree.isTextNode(node as never) && (node as DefaultTreeAdapterTypes.TextNode).value.split(/\s+/).includes(word)) return path;
    const inside = 'tagName' in node ? [node, ...path] : path;
    for (const child of [...childrenOf(node)].reverse()) left.push({ node: child, path: inside });
  }
  throw new Error(`no ${word}`);
}
const valueOf = (element: DefaultTreeAdapterTypes.Element | undefined, name: string): string | undefined => element?.attrs.find((one) => one.name === name)?.value;

/** The address of the link each word is in. */
function linksIn(html: string): Map<string, string | undefined> {
  const links = new Map<string, string | undefined>();
  const left: { node: Node; link?: string }[] = [{ node: parse(html, { scriptingEnabled: false }) }];
  for (let next = left.pop(); next; next = left.pop()) {
    const { node } = next;
    if (tree.isTextNode(node as never)) for (const word of (node as DefaultTreeAdapterTypes.TextNode).value.split(/\s+/)) links.set(word, next.link);
    const link = 'tagName' in node && node.tagName === 'a' ? valueOf(node, 'href') : next.link;
    for (const child of [...childrenOf(node)].reverse()) left.push({ node: child, link });
  }
  links.delete('');
  return links;
}

const numbered = (part: string, count: number): string => Array.from({ length: count }, (_, at) => part.replace(/%/g, String(at))).join('');
const nested = (start: string, end: string, count: number, inside = 'inside'): string => `${numbered(start, count)}${inside}${end.repeat(count)}`;

const gmailReply = (depth: number): string =>
  nested('<div dir="ltr">Answer %</div><br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Monday, X wrote:<br></div><blockquote class="gmail_quote" style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">', '</blockquote></div>', depth, '<div>First mail</div>');

describe('an ordinary mail', () => {
  // Breaks: what the user sees is no longer what was sent. The very same string comes back, so nothing of it is written out again.
  it.each<[string, string]>([
    ['nothing', ''],
    ['a text', 'Hello, a < b'],
    ['a short mail', '<p>Hello <b>Asha</b></p>'],
    ['a newsletter', `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd"><html><head><title>N</title><style>.a{column-count:2}</style><!--[if mso]><xml></xml><![endif]--></head><body>${nested('<table><tbody><tr><td style="padding:0">', '</td></tr></tbody></table>', 12)}${'<!--[if mso]><td><![endif]--><a href="https://a.example"><img src="x.png"></a>'.repeat(300)}</body></html>`],
    ['60 answers in each other', gmailReply(60)],
    ['a <font> that nothing ends over 500 paragraphs', `<font face="Arial" size="2">${numbered('<p>Paragraph %</p>', 500)}`],
    ['20 inline elements in each other', nested('<span style="color:#111">', '</span>', 20)],
    ['a list of 3,000 links in lines', numbered('<a href="https://a.example/%">Link %</a><br>', 3_000)],
    ['a table with 5,000 rows', `<table>${numbered('<tr><td>%<td>x', 5_000)}</table>`],
    ['link styles in each other around an old price', nested('<span style="text-decoration:none">', '</span>', 20, '<s>10</s> 8')],
    ['1,000 ticked boxes', numbered('<label><input type="checkbox" checked>%</label> ', 1_000)],
    ['a drawing that uses one of its parts 100 times', `<svg><defs><path id="p" d="M0 0"/></defs>${numbered('<use href="#p" x="%"/>', 100)}</svg>`],
    ['5,000 words of Hebrew', `<p dir="rtl">${'שלום עולם, '.repeat(2_500)}</p>`],
    ['a list with its own numbers', `<ol reversed>${numbered('<li value="%">x</li>', 1_000)}</ol>`],
    ['a style sheet with rules in rules', `<style>@media screen{@supports (color:red){.a{color:red}}}</style>${'<p>x</p>'.repeat(10)}`],
    ['a table with a wide head', `<table><tr><td colspan="100">x</td></tr>${numbered('<tr><td>%</td></tr>', 1_000)}</table>`],
    ['boxes in columns of a flexible layout', nested('<div style="display:flex;flex-direction:column;grid-template-columns:1fr 1fr">', '</div>', 20)],
    ['fonts written with escapes', nested('<div style="font-family:\\5FAE\\8F6F">', '</div>', 20)],
    ['Hebrew and English', numbered('<p>שלום % hello עולם</p>', 2_000)],
    ['a drawing', `<svg viewBox="0 0 9 9">${nested('<g>', '</g>', 30, '<path d="M0 0"/>')}</svg>`],
    ['a long address', `<p><a href="https://a.example">https://a.example/${'x'.repeat(4_900)}</a></p>${'<br>'.repeat(10)}`],
    ['a long word that is no text', `<style>.a{b:"${'x'.repeat(9_000)}"}</style><textarea>${'x'.repeat(9_000)}</textarea><svg><text>${'x'.repeat(9_000)}</text></svg>`],
    ['Hindi', '<p>नमस्ते दुनिया, यह एक पत्र है।</p>'.repeat(500)],
    ['frames', `<frameset cols="1,2">${'<frame src="x">'.repeat(12)}</frameset>`],
    ['a form', `<form><fieldset>${numbered('<label>% <input type="radio" checked></label>', 100)}</fieldset></form>`],
  ])('comes back as it was: %s', (_, html) => {
    expect(boundedHtml(html)).toBe(html);
  });

  // Breaks: a mail with photos in it is read letter by letter, some 20 times on its way to the screen, and opens late.
  it('is not read through its pictures', () => {
    const read = vi.spyOn(Parser.prototype, 'onStartTag');
    const picture = 'iVBORw0KGgo+/'.repeat(200_000);
    const page = `<p>Photo</p>`.repeat(10) + `<img alt="a" src="data:image/png;base64,${picture}A==">`.repeat(3);
    expect(boundedHtml(page)).toBe(page);
    const sources = read.mock.calls.filter(([{ tagName }]) => tagName === 'img').map(([{ attrs }]) => attrs.at(-1)!.value);
    // A number for each, so that two tags with different pictures are still not the same.
    expect(sources).toEqual(['data:image/png;base64,0==', 'data:image/png;base64,2==', 'data:image/png;base64,4==']);
    read.mockRestore();
  });

  // Breaks: a mail is taken apart again by each of the steps on its way to the screen.
  it('is read once, and what it became is not read again', () => {
    const read = vi.spyOn(Parser.prototype, 'onEof');
    const page = `${numbered('<div>%', 300)}<p>once</p>`;
    const bounded = boundedHtml(page);
    const readings = read.mock.calls.length;
    expect(readings).toBeGreaterThan(0);
    expect(boundedHtml(page)).toBe(bounded);
    expect(boundedHtml(bounded)).toBe(bounded);
    expect(read).toHaveBeenCalledTimes(readings);
    read.mockRestore();
  });

  // Breaks: the pages of the whole day stay in memory.
  it('is forgotten after a while', () => {
    const read = vi.spyOn(Parser.prototype, 'onEof');
    const page = '<p>first of many</p>'.repeat(10);
    boundedHtml(page);
    for (let other = 0; other < 60; other += 1) boundedHtml(`<p>other ${other}</p>`.repeat(10));
    read.mockClear();
    boundedHtml(page);
    expect(read).toHaveBeenCalledTimes(1);
    // One that is larger than all that is kept is still kept until the next one.
    const large = `<p>${'x'.repeat(1_000)}</p>`.repeat(11_000);
    boundedHtml(large);
    boundedHtml(large);
    expect(read).toHaveBeenCalledTimes(2);
    boundedHtml(page);
    expect(read).toHaveBeenCalledTimes(3);
    read.mockRestore();
  }, heavyTestTimeout(1_800));
});

describe('a mail that would hold the window', () => {
  const N = 3_000;
  /** Each is slow, or the end of the page, for another reason. */
  const HOSTILE: Record<string, string> = {
    'spans that nothing ends': numbered('<span>w% ', N),
    'bold text that nothing ends': numbered('<b>w% ', N),
    'unknown elements that nothing ends': numbered('<x-y>w% ', N),
    'boxes that nothing ends': numbered('<div>w% ', N),
    'boxes that are ended': nested('<div>w% ', '</div>', N),
    'tables in each other': numbered('<table><tr><td>w% ', N),
    'lists in each other': numbered('<ul><li>w% ', N),
    'answers in each other': numbered('<blockquote>w% ', N),
    'formats opened again in each paragraph': `${numbered('<b class="c%">', 400)}${numbered('<p>w% ', N)}`,
    'formats around boxes': numbered('<b><div>w% </b>', N),
    'links around boxes': numbered('<a href="#%"><div>w% </a>', N),
    'underlined text in underlined text': nested('<u>w% ', '</u>', 400),
    'boxes with columns in each other': nested('<div style="columns:2">w% ', '</div>', 12),
    'columns written to be overlooked': nested('<div style="\\63 olumn-count/**/:2">w% ', '</div>', 12),
    'running text in itself': nested('<marquee>w% ', '</marquee>', 300),
    'words over words': numbered('<ruby><rt>w% ', N),
    'a word cut up by end tags': numbered('w% </b>', N) + '<p>'.repeat(20) + 'x</i>'.repeat(20_000),
    'small tags that nothing ends, by the thousand': numbered('<big>w% ', 20_000),
    'texts in quotes in quotes': numbered('<q>w% ', N),
    'boxes to open in each other': numbered('<details>w% ', N),
    'parts of a table without a table around them': numbered('<div><td><tr>w% ', N),
    'formulas that nothing ends': `<math>${numbered('<mi>w% ', N)}</math>`,
    'a long name for each text that is opened again': `<p><b title="${'x'.repeat(60_000)}">${numbered('<p>w% ', N)}`,
    'a picture in such a name': `<p><b title="data:a/b;base64,${'A'.repeat(60_000)}">${numbered('<p>w% ', N)}`,
    'links side by side': numbered('<a href="#%">w%</a> ', 12_000),
    'places to break a word': numbered('w% <wbr>', 12_000),
    'children of a group of fields': `<fieldset>${numbered('<i>w% </i>', N)}</fieldset>`,
    'children of an isolated text': `<bdi>${numbered('<i>w% </i>', N)}</bdi>`,
    'children of a text of unknown direction': `<div dir="auto">${numbered('<i>w% </i>', N)}</div>`,
    'texts of two directions': `<p>${numbered('w% שלום ', 6_000)}</p>`,
    'comments behind the page': `<p>w0 w1</p></body></html>${'<!--c-->'.repeat(N)}`,
    'comments in front of the page': `${'<!--c-->'.repeat(N)}<p>w0 w1</p>`,
    'a second <body> again and again': numbered('<body a%="b">w% ', N),
    'tags in a list of choices': `<select>${numbered('<div>w% ', N)}</select>`,
    'many attributes': `<p ${numbered('a% ', 5_000)}>w0 w1</p>${'<i></i>'.repeat(10)}`,
    'addresses for all links': `${'<base href="https://a.example">'.repeat(N)}<p>w0 w1</p>`,
    'buttons of which one can be chosen': `${'<input type="radio" checked>'.repeat(N)}<p>w0 w1</p>`,
    'empty style sheets': `${'<style></style>'.repeat(N)}<p>w0 w1</p>`,
    'forms that hold nothing': `${'<form></form>'.repeat(N)}<p>w0 w1</p>`,
    'boxes for a page without scripts': numbered('<noscript>w% ', N),
    'boxes for such a page that hold nothing': `${'<noscript>'.repeat(N)}<p>w0 w1</p>`,
    'boxes behind a set of frames': `<frameset></frameset>${numbered('<div>w% ', N)}`,
    'drawings that use drawings': `<svg><g id="g0"><path d="M0 0"/></g>${Array.from({ length: 20 }, (_, at) => `<g id="g${at + 1}"><use href="#g${at}"/><use href="#g${at}"/></g>`).join('')}</svg><p>w0 w1</p>`,
    'a drawing used by the thousand': `<svg><g id="all">${'<path d="M0 0"/>'.repeat(500)}</g>${'<use href="#all"/>'.repeat(500)}</svg><p>w0 w1</p>`,
    'filters with many steps': `<svg><filter>${'<feBlend/>'.repeat(40)}</filter></svg><p>w0 w1</p>`,
    'cells that span the whole table': `<table>${numbered('<tr><td colspan="1000" rowspan="60000">w% </td></tr>', 100)}</table>`,
    'lists with their own numbers': `<ol reversed>${numbered('<li value="%">w% </li>', 4_000)}</ol>`,
    'brackets in brackets': `<style>${'a{'.repeat(60)}</style><style media="${'('.repeat(60)}">b{}</style><p style="x:${'('.repeat(60)}">w0 w1</p>`,
    'functions of a style sheet': `<style>@\\66unction --a(){result:1}</style>${'<p>w0 w1</p>'.repeat(10)}`,
    'pictures to choose from': `<picture>${'<img src="a">'.repeat(N)}</picture><p>w0 w1</p>`,
  };

  // Breaks: that mail freezes the window, or words of it are missing or in another order.
  it.each(Object.keys(HOSTILE))('is cheap to show, and has all its words: %s', (name) => {
    const html = HOSTILE[name]!;
    const bounded = boundedHtml(html);
    expect(bounded).not.toBe(html);
    const page = look(bounded);
    // A browser shows nothing behind a set of frames, but the reader puts the page into one of its own.
    expect(page.words).toEqual(look(html.replace('<frameset></frameset>', '')).words);
    expect(page.words.filter((word) => word.startsWith('w')).slice(0, 2)).toEqual(['w0', 'w1']);
    expect(page.deepest).toBeLessThanOrEqual(203);
    expect(page.inline).toBeLessThanOrEqual(33);
    expect(bounded.length).toBeLessThan(html.length * 5 + 1_000_000);
    expect(boundedHtml(bounded)).toBe(bounded);
  }, heavyTestTimeout(950));

  /** How often `part` is in the page that is shown. */
  const count = (html: string, part: RegExp): number => boundedHtml(html).match(part)?.length ?? 0;

  // Breaks: one of the limits is there and does nothing, or takes everything.
  it('keeps as much of each kind as a browser can draw', () => {
    const deep = (name: string, ...names: string[]): number => inEachOther(boundedHtml(HOSTILE[name]!), ...names);
    expect(deep('underlined text in underlined text', 'u')).toBe(16);
    expect(deep('running text in itself', 'marquee')).toBe(16);
    expect(deep('boxes to open in each other', 'details')).toBe(16);
    expect(deep('small tags that nothing ends, by the thousand', 'big')).toBe(32);
    expect(deep('tables in each other', 'table')).toBeGreaterThan(30);
    expect(count(HOSTILE['small tags that nothing ends, by the thousand']!, /<big>/g)).toBe(20_000);
    expect(count(HOSTILE['words over words']!, /<ruby>/g)).toBe(201);
    expect(count(HOSTILE['boxes to open in each other']!, /<details>/g)).toBe(500);
    expect(count(HOSTILE['texts in quotes in quotes']!, /<q>/g)).toBe(2_000);
    expect(count(HOSTILE['boxes with columns in each other']!, /columns/g)).toBe(0);
    expect(count(HOSTILE['columns written to be overlooked']!, /olumn-count/g)).toBe(0);
    expect(count(HOSTILE['drawings that use drawings']!, /<use /g)).toBe(10);
    expect(count(HOSTILE['a drawing used by the thousand']!, /<use /g)).toBe(99);
    expect(count(HOSTILE['filters with many steps']!, /<feBlend>/g)).toBe(16);
    expect(count(HOSTILE['addresses for all links']!, /<base /g)).toBe(200);
    expect(count(HOSTILE['buttons of which one can be chosen']!, /checked/g)).toBe(200);
    expect(count(HOSTILE['buttons of which one can be chosen']!, /<input/g)).toBe(N);
    expect(count(HOSTILE['forms that hold nothing']!, /<form>/g)).toBe(1_000);
    expect(count(HOSTILE['empty style sheets']!, /<style>/g)).toBe(200);
    expect(count(HOSTILE['brackets in brackets']!, /a\{|media|x:/g)).toBe(0);
    expect(count(HOSTILE['brackets in brackets']!, /<style>b\{\}/g)).toBe(1);
    expect(count(HOSTILE['functions of a style sheet']!, /<style>/g)).toBe(0);
    expect(count(HOSTILE['many attributes']!, / a\d+=""/g)).toBe(1_000);
    expect(count(HOSTILE['links side by side']!, /<br>/g)).toBe(2);
    expect(count(HOSTILE['links side by side']!, /<a href="#\d+">/g)).toBe(12_000);
    expect(count(HOSTILE['texts of two directions']!, /<span style="display:inline-block">/g)).toBe(1);
    expect(count(HOSTILE['children of a group of fields']!, /<fieldset>/g)).toBe(0);
    expect(count(HOSTILE['pictures to choose from']!, /<picture>/g)).toBe(0);
    expect(count(HOSTILE['pictures to choose from']!, /<img /g)).toBe(N);
    expect(count(HOSTILE['cells that span the whole table']!, /border-collapse:separate!important/g)).toBe(1);
    expect(count(HOSTILE['lists with their own numbers']!, /reversed|value=/g)).toBe(0);
  }, heavyTestTimeout(1_150));

  // Breaks: a page of a megabyte, in which each level is paid for by many more elements, holds the window for ten seconds.
  it('has fewer levels in a very long page', () => {
    const long = (tag: string): string => `<${tag}>x`.repeat(50_001);
    expect(inEachOther(boundedHtml(long('big')), 'big')).toBe(16);
    expect(inEachOther(boundedHtml(long('u')), 'u')).toBe(4);
    expect(boundedHtml(long('u')).match(/<u>/g)).toHaveLength(50_001);
  }, heavyTestTimeout(1_550));

  // Breaks: the page is drawn by the old rules of a browser, or by the new ones, where it was the other way round.
  it('is still a page of the kind it was', () => {
    const boxes = HOSTILE['boxes that nothing ends']!;
    expect(boundedHtml(`<!doctype html><html><body>${boxes}`)).toMatch(/^<!DOCTYPE html><html><head><\/head><body><div>/);
    expect(boundedHtml(`<body class="a">${boxes}`)).toMatch(/^<html><head><\/head><body class="a"><div>/);
    // A part of a page is still one: the reader puts rules of its own in front of it.
    expect(boundedHtml(`<!doctype html>${boxes}`)).toMatch(/^<!DOCTYPE html><div>/);
    expect(boundedHtml(boxes)).toMatch(/^<div>/);
  });

  /** In a button nothing gets out of it, so at some depth the tags are left out. */
  const inButton = (inside: string, deep = 60): string => `${numbered('<div>', 180)}<button>${numbered('<div>', deep)}${inside}</button>`;

  // Breaks: where a paragraph or a cell was left out, its last word and the next one are one word.
  it('has a new line where a paragraph was, and a blank between two cells', () => {
    expect(boundedHtml(inButton('<section>one</section><section>two</section>three'))).toContain('one<br>two<br>three');
    expect(boundedHtml(inButton('<table><col width="9"><tr><td>one</td><td>two</td></tr><tr><td>three</td></tr></table>'))).toContain('one two <br>three');
    // Elsewhere it is put beside what is around it, and stays what it is.
    const deep = numbered('<div>', 250);
    expect(boundedHtml(`${deep}<section>one</section><p>two</p>three`)).toContain('<section>one</section><p>two</p>three');
    expect(boundedHtml(`${deep}<table><tr><td>one</td></tr></table>`)).toContain('<table><tbody><tr><td>one</td></tr></tbody></table>');
  });

  // Breaks: a word of a megabyte holds the window, or a letter is cut in two where it is given places to break.
  it('has places to break in a word that does not end', () => {
    const word = 'สวัสดี'.repeat(2_000);
    const whole = '<span style="font-kerning:none!important">';
    expect(boundedHtml(word)).toBe(`${whole}${word.slice(0, 5_000)}<wbr>${word.slice(5_000, 10_000)}<wbr>${word.slice(10_000)}</span>`);
    expect(boundedHtml(`one ${'x&'.repeat(4_000)} two`)).toMatch(/^one <span [^>]*>(?:x&amp;){2500}<wbr>(?:x&amp;){1500}<\/span> two$/);
    expect(boundedHtml(`a${'😀'.repeat(3_000)}`)).toBe(`${whole}a${'😀'.repeat(2_499)}<wbr>${'😀'.repeat(501)}</span>`);
  });

  // Breaks: text that nobody was meant to see, a style sheet or a hidden line, stands in the middle of the mail.
  it('shows nothing that was not shown before', () => {
    const hidden = ['style', 'script', 'title', 'template', 'noframes', 'video'].map((name) => `<${name}>unseen{}</${name}>`).join('');
    const more = '<div hidden>unseen</div><section style="color:red; display : none">unseen</section>';
    const bounded = boundedHtml(inButton(`${hidden}${more}<p>seen</p>`));
    expect(look(bounded).text).not.toMatch(/unseen(?!\{\})/);
    expect(bounded).toMatch(/<br>seen<br>/);
    // Beside what is around it, a hidden box is still one.
    const beside = boundedHtml(`${numbered('<span>', 33)}<span hidden>no<b>unseen</b></span> seen`);
    expect(around(beside, 'unseen').some(({ attrs }) => attrs.some(({ name }) => name === 'hidden'))).toBe(true);
    expect(around(beside, 'seen').some(({ attrs }) => attrs.length > 0)).toBe(false);
    // Where there is no room for what hides the text, the text goes too.
    const costly = boundedHtml(`<p><b hidden title="${'x'.repeat(60_000)}">${numbered('<p>unseen', N)}</b><p>seen`);
    expect(look(costly).names.get('b')).toBeLessThan(100);
    expect(around(costly, 'unseen').some(({ attrs }) => attrs.some(({ name }) => name === 'hidden'))).toBe(true);
    // The last `display` is the one that counts, unless one of them is said to.
    expect(boundedHtml(inButton('<p style="display:none;display:block">seen</p>'))).toContain('seen');
    expect(boundedHtml(inButton('<section style="display:none!important;display:block">unseen</section>', 250))).not.toContain('unseen');
  }, heavyTestTimeout(500));

  // Breaks: a long mail in which each paragraph sets its colour once more, and never ends it, is shown in the first colour only.
  it('shows each word in what is nearest to it', () => {
    const colours = boundedHtml(`${numbered('<font color="#%">w% ', 60)}last</font>`);
    for (const at of [0, 31, 32, 40, 59]) expect(valueOf(around(colours, `w${at}`)[0], 'color')).toBe(`#${at}`);
    expect(valueOf(around(colours, 'last')[0], 'color')).toBe('#59');
    // A price that is struck out is still struck out behind the last of the levels.
    const prices = boundedHtml(`${numbered('<span>', 32)}<s>10</s> <sup>2</sup> ${numbered('<span>', 32)}<s>20</s>`);
    expect(around(prices, '10')[0]!.tagName).toBe('s');
    expect(around(prices, '2')[0]!.tagName).toBe('sup');
    expect(around(prices, '20')[0]!.tagName).toBe('s');
  });

  // Breaks: a word is in the link before it or in none, so a click goes to another page than the mail says, or nowhere.
  it.each([
    ['links around boxes', N],
    ['links side by side', 12_000],
  ])('has each word in its own link: %s', (name, words) => {
    const links = linksIn(boundedHtml(HOSTILE[name]!));
    expect(links).toEqual(linksIn(HOSTILE[name]!));
    expect(links.size).toBe(words);
    expect(links.get('w33')).toBe('#33');
  }, heavyTestTimeout(300));

  // Breaks: a list of links behind a text format that nothing ends has words instead of links from the 30th on.
  it('has all links of a mail that never ends its formats', () => {
    const links = linksIn(boundedHtml(numbered('<p><font size="%"><a href="#%">w%</a>', 400)));
    expect([...links]).toEqual(Array.from({ length: 400 }, (_, at) => [`w${at}`, `#${at}`]));
  }, heavyTestTimeout(400));

  // Breaks: the answers further down in a very long conversation are gone, or their links.
  it('has all answers and links of a conversation of 400 mails', () => {
    const html = gmailReply(400).replace(/<\/div><br>/g, '<a href="https://a.example">link</a></div><br>');
    const page = look(boundedHtml(html));
    expect(page.words).toEqual(look(html).words);
    expect(page.names.get('a')).toBe(400);
  });

  // Breaks: a page is taken for a harmless one since the guard reads other tags than the browser does.
  it('is found behind what looks like a picture', () => {
    const many = numbered('<span>w% ', N);
    const data = 'A'.repeat(1_500);
    const starts = [`<b x"data:a/b;base64,${data}/="><style>">`, `<b ;base64,${data}="><style>">`, `<b a="q"data:a/b;base64,${data}="><style>">`, `<img src="data:a/b;base64,${data}">`];
    for (const start of starts) {
      const page = look(boundedHtml(start + many));
      expect(page.inline).toBeLessThanOrEqual(33);
      expect(page.words).toEqual(look(start + many).words);
    }
  }, heavyTestTimeout(300));

  // Breaks: what stands around each word is written again for it, and a page of 100 KB becomes one of hundreds of MB.
  it('copies what is around a word only so often', () => {
    const page = (attributes: string, count: number): string => `${`<span${attributes}>`.repeat(31)}${numbered('<span><span>w% </span></span>x% ', count)}`;
    const many = page('', 4_000);
    const bounded = boundedHtml(many);
    expect(look(bounded).words).toEqual(look(many).words);
    // 20,000 copies, and no more.
    expect(look(bounded).names.get('span')).toBe(31 + 2 * 4_000 + 20_000);
    const long = page(` title="${'x'.repeat(20_000)}"`, 300);
    expect(look(long).words).toEqual(look(boundedHtml(long)).words);
    expect(boundedHtml(long).length).toBeLessThan(long.length * 4 + 1_000_000);
  }, heavyTestTimeout(1_200));

  // Breaks: this parser and a browser read such a page in two ways, so a link can be somewhere else than the guard thought.
  it('is shown as words where a browser could read other tags', () => {
    const choices = boundedHtml(`<select>${numbered('<div><a href="https://a.example">w%</a> ', 200)}</select>`);
    expect(choices).not.toContain('a.example');
    expect(look(choices).names.get('div')).toBe(1);
    const template = boundedHtml(`<template><tr><td></template>${numbered('<div>w% ', 300)}`);
    expect(look(template).names.get('div')).toBe(1);
    expect(look(template).words.slice(0, 2)).toEqual(['w0', 'w1']);
  });

  // Breaks: Hebrew text stands on the wrong side, since what said "as its first letter" is gone.
  it('has its text on the side it was', () => {
    const many = (word: string): string => numbered(`<i>${word}</i> `, 2_100);
    expect(boundedHtml(`<div dir="auto">${many('שלום')}</div>`)).toMatch(/^<div dir="rtl">/);
    expect(boundedHtml(`<div dir="auto"><p><style>a{}</style>${many('1')}</p><b dir="ltr">a</b><bdi>a</bdi></div>`)).toMatch(/^<div dir="ltr"><p>/);
    expect(boundedHtml(`<bdi><span>${many('שלום')}</span></bdi>`)).toMatch(/^<bdi dir="rtl">/);
    // A box of its own for each part of a paragraph that turns too often, with the formats around it.
    const turns = boundedHtml(`<p><b class="x">${numbered('w% שלום ', 6_000)}</b></p>`);
    expect(look(turns).names.get('span')).toBe(1);
    expect(around(turns, 'w5999').map(({ tagName }) => tagName).slice(0, 3)).toEqual(['b', 'span', 'p']);
    // A line that ends is as good.
    expect(boundedHtml(`<p>${numbered(`${'1 שלום '.repeat(400)}<br>`, 20)}</p>`)).toContain('<br><span style="display:inline-block">');
  }, heavyTestTimeout(600));

  // Breaks: one paragraph with boxes in text formats is laid out as one line of a hundred thousand parts.
  it('begins a new part of a paragraph with too many boxes in its formats', () => {
    const page = boundedHtml(`<section>${numbered('<b><div>w% </div></b>', 25_000)}</section>`);
    expect(page).toMatch(/<\/b><div><b><div>w20000 /);
    expect(look(page).names.get('div')).toBe(25_001);
  }, heavyTestTimeout(700));

  // Breaks: a formula in which text stands for a sign would be read as another page than it is.
  it('has no sign of a formula outside of one', () => {
    expect(boundedHtml(`<p><mglyph>one</mglyph></p>${HOSTILE['boxes that nothing ends']}`)).toMatch(/^<p>one<\/p><div>/);
    const formula = '<math><mi><mglyph></mglyph></mi></math>';
    expect(boundedHtml(`${formula}${HOSTILE['boxes that nothing ends']}`)).toContain(formula);
  });

  // Breaks: a mail with more tags than there is memory for ends the window.
  it('is shown as words where there are two million tags', () => {
    const parsed = vi.spyOn(Parser.prototype, 'onEof');
    const bounded = boundedHtml(`<p>first</p>${'<i>'.repeat(2_000_000)}last &lt;b&gt; https://a.example/x`);
    expect(parsed).not.toHaveBeenCalled();
    expect(look(bounded).words).toEqual(['first', 'last', '<b>', 'https://a.example/x']);
    expect(bounded).toContain('href="https://a.example/x"');
    parsed.mockRestore();
  }, heavyTestTimeout(3_100));
});

describe('a mail that cannot be taken apart', () => {
  afterEach(() => vi.restoreAllMocks());

  // Breaks: a page that is another one each time it is read goes to the browser as it is.
  it('is shown as its words if it is never within the limits', () => {
    const { onEof } = Parser.prototype;
    const read = vi.spyOn(Parser.prototype, 'onEof').mockImplementation(function tooMuch(this: { isTooMuch?: boolean }, token) {
      this.isTooMuch = true;
      onEof.call(this as never, token);
    });
    const shown = boundedHtml('<p>never</p><p>settled</p>'.repeat(10));
    expect(shown).toMatch(/never(?:<br>)+settled/);
    expect(shown).not.toContain('<p>');
    expect(read).toHaveBeenCalledTimes(5);
  });

  // Breaks: an error in the guard takes the whole window down, or the mail goes on to the browser unread; or its words are in the log.
  it('is shown as its words, and the log says nothing of them', () => {
    vi.spyOn(Parser.prototype, 'onEof').mockImplementation(() => {
      throw new RangeError('secret words');
    });
    const logs = captureLogs(logging);
    try {
      expect(boundedHtml('<p>secret</p><p>words</p>'.repeat(10))).toContain('secret<br>');
      expect(logs.containing('RangeError')).toHaveLength(1);
      expect(logs.containing('secret')).toEqual([]);
    } finally {
      logs.stop();
    }
  });
});
