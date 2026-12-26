// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';

import { createFrameGrowth, FRAME_PAGE_CSS, messageFrameHeight, withFixedWindowHeights } from '../../../../src/utils/message-frame-height';

/** Where a page's parts are, as Chromium says: `[top, bottom]`, and the space kept free below. */
interface Layout {
  html: [number, number];
  htmlMargin?: string;
  body: [number, number];
  bodyMargin?: string;
  border?: number;
  bodyScroll: number;
  /** All there is to scroll to; a page that is not taller than the frame says the frame's height. */
  rootScroll: number;
  /** What the text and the parts in the body cover. */
  range: [number, number];
}

/** A laid-out page in a frame `viewport` tall, scrolled down by `scrolled`. */
function page(layout: Layout, viewport: number, scrolled = 0): Document {
  const { html, htmlMargin = '0px', body, bodyMargin = '0px', border = 0, bodyScroll, rootScroll, range } = layout;
  const doc = document.implementation.createHTMLDocument('');
  const box = ([top, bottom]: [number, number]) => () => ({ top: top - scrolled, bottom: bottom - scrolled, height: bottom - top }) as DOMRect;
  const view = { scrollY: scrolled, getComputedStyle: (element: Element) => ({ marginBottom: element === doc.body ? bodyMargin : htmlMargin }) };
  Object.defineProperty(doc, 'defaultView', { value: view });
  doc.body.getBoundingClientRect = box(body);
  doc.documentElement.getBoundingClientRect = box(html);
  Object.defineProperty(doc.body, 'scrollHeight', { value: bodyScroll });
  Object.defineProperty(doc.body, 'clientTop', { value: border });
  Object.defineProperty(doc.documentElement, 'clientHeight', { value: viewport });
  Object.defineProperty(doc.documentElement, 'scrollHeight', { value: Math.max(viewport, rootScroll) });
  doc.createRange = () => ({ selectNodeContents: () => {}, getBoundingClientRect: box(range) }) as unknown as Range;
  return doc;
}

describe('the height of a message', () => {
  // Two paragraphs, 700 px wide, with the reader's own stylesheet, read off Electron 44. `text` is
  // where the last line ends. THE regression (LT-012): below it, the frame has no scroll bar.
  it.each<[string, Layout, { text: number; height: number }]>([
    ['nothing around it', { html: [0, 91.5], body: [15, 76.5], bodyScroll: 62, rootScroll: 91, range: [15, 76.5] }, { text: 73.25, height: 92 }],
    ['a margin on the body', { html: [0, 141.5], body: [40, 101.5], bodyMargin: '40px', bodyScroll: 62, rootScroll: 141, range: [40, 101.5] }, { text: 98.25, height: 142 }],
    ['a margin above the page', { html: [50, 141.5], body: [65, 126.5], bodyScroll: 62, rootScroll: 141, range: [65, 126.5] }, { text: 123.25, height: 142 }],
    ['a margin around the page', { html: [30, 121.5], htmlMargin: '30px', body: [45, 106.5], bodyScroll: 62, rootScroll: 151, range: [45, 106.5] }, { text: 103.25, height: 152 }],
    ['a body moved down', { html: [0, 91.5], body: [45, 106.5], bodyScroll: 62, rootScroll: 106, range: [45, 106.5] }, { text: 103.25, height: 107 }],
    ['a body placed by position', { html: [0, 0], body: [70, 161.5], bodyMargin: '30px', bodyScroll: 92, rootScroll: 161, range: [85, 146.5] }, { text: 143.25, height: 192 }],
    ['a part placed below a moved body', { html: [0, 63.25], body: [30, 93.25], border: 5, bodyScroll: 223, rootScroll: 258, range: [50, 258.25] }, { text: 255, height: 258 }],
  ])('is all of a message with %s, whatever the frame is now', (_what, layout, { text, height }) => {
    // The estimate a frame starts with, short or tall; then the height it was given itself.
    for (const viewport of [44, 360, height]) expect(messageFrameHeight(page(layout, viewport))).toBe(height);
    expect(height).toBeGreaterThanOrEqual(text);
    // Find in page, or a link inside the mail, can scroll the frame while it is still too short.
    expect(messageFrameHeight(page(layout, 44, 20))).toBeGreaterThanOrEqual(height);
  });

  // Breaks: a mail whose page is not laid out yet is shown as an empty strip.
  it('is nothing while there is nothing to measure', () => {
    const nothing: Layout = { html: [0, 0], body: [0, 0], bodyScroll: 0, rootScroll: 0, range: [0, 0] };
    expect(messageFrameHeight(null)).toBe(0);
    expect(messageFrameHeight(page(nothing, 100))).toBe(0);
    const broken = page({ ...nothing, body: [0, 80], bodyScroll: 80, range: [0, 80] }, 100);
    broken.documentElement.getBoundingClientRect = () => ({ bottom: Number.NaN }) as DOMRect;
    expect(messageFrameHeight(broken)).toBe(80);
    // Without its window there is no margin to ask for, and no scrolling.
    const closed = document.implementation.createHTMLDocument('');
    Object.defineProperty(closed.body, 'scrollHeight', { value: 80 });
    expect(closed.defaultView).toBeNull();
    expect(messageFrameHeight(closed)).toBe(80);
  });

  // Breaks: `html { height: 100% }` keeps the frame at whatever height it had.
  it('does not let the page follow the frame', () => {
    expect(FRAME_PAGE_CSS).toMatch(/^html \{[^}]*height: auto !important;[^}]*min-height: 0 !important;/);
  });
});

describe('heights that follow the window', () => {
  // Breaks: a mail with a part "as tall as the window" grows by thousands of
  // pixels for as long as it is open, and its end is never reached.
  it('are fixed ones, in style sheets and style attributes', () => {
    expect(withFixedWindowHeights('<style>.hero{height:100vh;color:red}.half{height:calc(50dvh - 10px)}</style><div style="height:12.5vh">x</div>'))
      .toBe('<style>.hero{height:800px;color:red}.half{height:calc(400px - 10px)}</style><div style="height:100px">x</div>');
    for (const unit of ['100vmax', '100VH', '100svh', '100lvmax', '100dvb']) {
      expect(withFixedWindowHeights(`<div style="height:${unit}">x</div>`)).toBe('<div style="height:800px">x</div>');
    }
    // The smaller side of a window can be its width.
    expect(withFixedWindowHeights('<p style="font-size:5vmin;min-height:100vmin">x</p>')).toBe('<p style="font-size:min(5vw, 40px);min-height:0">x</p>');
  });

  // Breaks: a two-line mail with `min-height:100vh` stands on a page of blank,
  // or `max-height:100vh` cuts a long one off.
  it('neither fill nor limit the message', () => {
    expect(withFixedWindowHeights('<style>body{min-height:100vh !important;margin:0}.box{MAX-height:calc(100vh - 4em)}</style>'))
      .toBe('<style>body{min-height:0 !important;margin:0}.box{MAX-height:none}</style>');
    expect(withFixedWindowHeights('<style>@media (min-height:50vh) {p{min-height:40px}}</style>'))
      .toBe('<style>@media (min-height:400px) {p{min-height:40px}}</style>');
  });

  // Breaks: the words of a mail about web pages change, or a link does.
  it('are left alone in the text, in links and in widths', () => {
    const text = '<p>Set it to 100vh.</p><a href="https://example.test/?h=100vh" title="100vh">100vh</a><div style="width:50vw">x</div>';
    expect(withFixedWindowHeights(text)).toBe(text);
    const plain = '<p>Hello</p>';
    expect(withFixedWindowHeights(plain)).toBe(plain);
  });

  // THE regression (LT-012, the rest of it): a style without quotes, or behind a ">" in another
  // attribute, was not found, and the mail grew by thousands of pixels for as long as it was open.
  it.each([
    ['a style without quotes', '<div style=min-height:100vh>x</div>'],
    ['a ">" in an attribute before it', '<div title="a > b" style="min-height:100vh">x</div>'],
    ['a quote in the middle of a tag', `<div it's style="min-height:100vh">x</div>`],
    ['a drawing\'s own height', '<div style="min-height:1vh">x</div><svg height="100vh"></svg>'],
    ['characters written as entities', '<div style="min-height&#58;100&#118;h; top:1vh">x</div>'],
  ])('are found in %s', (_what, html) => {
    const doc = new DOMParser().parseFromString(withFixedWindowHeights(html), 'text/html');
    expect(doc.querySelector('div')!.getAttribute('style')).toMatch(/^min-height:0(?:; top:8px)?$/);
    expect(doc.body.textContent).toBe('x');
    expect(doc.querySelector('svg')?.getAttribute('height') ?? '800px').toBe('800px');
  });

  // Breaks: a message loses its style sheet, or gets the reader's fonts instead of its own, because
  // it comes back in another shape than it came in.
  it('leave the message in the shape it had', () => {
    const [sheet, fixed] = ['<style>p{height:1vh}</style>', '<style>p{height:8px}</style>'];
    for (const shape of [
      (css: string) => `<!DOCTYPE html><html lang="de"><head>${css}</head><body class="a"><p>x</p></body></html>`,
      (css: string) => `${css}<p>x</p>`,
      (css: string) => `<p>x</p>${css}`,
    ]) expect(withFixedWindowHeights(shape(sheet))).toBe(shape(fixed));
    // Without its <html>, what stood in the <head> stands before the <body>.
    expect(withFixedWindowHeights(`<head>${sheet}</head><body class="a"><p>x</p></body>`)).toBe(`${fixed}<body class="a"><p>x</p></body>`);
  });

  // Breaks: "1e2vh" becomes a length of a million screens.
  it('are left alone where they are not understood', () => {
    const odd = '<div style="height:1e2vh;width:var(--x100vh)">x</div>';
    expect(withFixedWindowHeights(odd)).toBe(odd);
  });

  // Breaks: a crafted mail stops the window: read again from every "min-height:",
  // unclosed <style> or digit of a number, these take minutes instead of a moment.
  it('are found in one pass over a hostile message', () => {
    const styleOf = (html: string) => new DOMParser().parseFromString(withFixedWindowHeights(html), 'text/html').querySelector('p')!.getAttribute('style');
    expect(withFixedWindowHeights(`<style>height:1vh${'<style>min-height:'.repeat(200_000)}</style>`)).toContain('height:8px<style>');
    expect(styleOf(`<p style="${'min-height:'.repeat(200_000)}1vh">x</p>`)).toBe('min-height:0');
    const digits = '1'.repeat(200_000);
    expect(styleOf(`<p style="width:${digits};height:.5vh;top:-1.5vh">x</p>`)).toBe(`width:${digits};height:4px;top:-12px`);
  });
});

/**
 * What {@link withFixedWindowHeights} does not know still makes a frame chase its
 * own message: `<svg height="100vh">`, a body at `top:100%`.
 */
describe('a frame that follows itself', () => {
  /** The frame, given what it is allowed; `messageIn` is how tall the message is in a frame of that height. */
  const settle = (messageIn: (frame: number) => number, turns = 60) => {
    const heights: number[] = [];
    const growth = createFrameGrowth();
    let frame = 100;
    for (let turn = 0; turn < turns; turn += 1) {
      const height = messageIn(frame);
      if (growth.allows(height, frame, 700)) frame = height;
      heights.push(frame);
    }
    return { heights, growth, last: frame };
  };

  // Breaks: such a mail gets longer and longer while it is open, and its end is never reached.
  it('stops after a few raises that each bring the next one', () => {
    const { heights, last } = settle((frame) => frame + 30);
    expect(last).toBeLessThanOrEqual(100 + 6 * 30);
    expect(new Set(heights.slice(10)).size).toBe(1);
    // By one pixel at a time as well.
    expect(settle((frame) => frame + 1, 400).last).toBeLessThan(210);
  });

  // Breaks: the end of a mail is cut off although it was coming closer to it by itself.
  it.each([0.1, 0.5, 0.8, 0.9, 0.95])('is not one that comes closer to the end each time, by %f of its height', (part) => {
    // A part placed that far down in the frame, with 60 px of text in it.
    const messageIn = (frame: number) => Math.ceil(frame * part + 60);
    const { last } = settle(messageIn, 400);
    expect(messageIn(last)).toBe(last);
  });

  // Breaks: parts the reader opens one after the other (<details>) are cut off after the fifth.
  it('is not one whose message grew by itself, and settled in between', () => {
    const growth = createFrameGrowth();
    let frame = 100;
    for (let opened = 1; opened <= 12; opened += 1) {
      const height = 100 + opened * 50;
      expect(growth.allows(height, frame, 700)).toBe(true);
      frame = height;
      expect(growth.isRepeating()).toBe(false);
      expect(growth.allows(height, frame, 700)).toBe(true);
    }
  });

  // Breaks: pictures that arrive one by one, a long mail that is still being read, or a window that
  // is made narrower, leave the frame short of the end.
  it('goes on when the message changed, or its width', () => {
    const { growth, last } = settle((frame) => frame + 30);
    expect(growth.allows(last + 30, last, 700)).toBe(false);
    expect(growth.isRepeating()).toBe(false);
    growth.messageChanged();
    expect(growth.allows(last + 30, last, 700)).toBe(true);

    const narrower = settle((frame) => frame + 30);
    expect(narrower.growth.allows(narrower.last + 30, narrower.last, 650)).toBe(true);

    // It moved while the frame stood still: that was the message.
    const moved = settle((frame) => frame + 30);
    expect(moved.growth.allows(moved.last + 80, moved.last, 700)).toBe(true);
  });

  // Breaks: a frame that has not been drawn at its new height yet is taken for one that follows itself.
  it('counts only raises of a frame that has the height it was given', () => {
    const growth = createFrameGrowth();
    for (let turn = 0; turn < 20; turn += 1) expect(growth.allows(900, 100, 700)).toBe(true);
    expect(growth.isRepeating()).toBe(false);
  });
});
