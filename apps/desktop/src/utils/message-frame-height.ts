import { measureFrameHeight } from '@sarv-in/email-chat-view';

import { serializeDocument } from './email-dark-mode';

/** Where a box ends in the page, with the space it keeps free below itself. */
function endOf(box: Element, scrolled: number): number {
  const below = parseFloat(box.ownerDocument.defaultView?.getComputedStyle(box).marginBottom ?? '');
  return box.getBoundingClientRect().bottom + scrolled + (below > 0 ? below : 0);
}

/**
 * How tall a message's frame has to be to show all of it.
 *
 * The library's own measure starts at the top of the `<body>`, and counts what
 * lies above it only while the page is taller than the frame. So a message that
 * keeps a margin around itself (`<body style="margin:20px">`, `<html
 * style="margin:30px auto">`), starts with something that does (`<h1>`, a card
 * with `margin:40px auto`) or moves its body (`position:relative;top:30px`)
 * measured too short every second time: the frame has no scroll bar, and the
 * last lines were cut off. So this looks for the lowest edge in the page: of
 * the page's own box, of the body, wherever it was put, and of what is in it.
 *
 * The frame's stylesheet keeps the page's box at the height of its content
 * ({@link FRAME_PAGE_CSS}), so it does not depend on the height given here.
 */
export function messageFrameHeight(doc: Document | null | undefined): number {
  const measured = measureFrameHeight(doc);
  if (!(measured > 0) || !doc?.documentElement) return measured;
  const { documentElement: page, body } = doc;
  const scrolled = doc.defaultView?.scrollY ?? 0;
  const lowest = Math.ceil(Math.max(
    endOf(page, scrolled),
    endOf(body, scrolled),
    body.getBoundingClientRect().top + scrolled + body.clientTop + body.scrollHeight,
  ));
  return Number.isFinite(lowest) ? Math.max(measured, lowest) : measured;
}

/** `html, body { height: 100% }` in a message means a window; the frame is as tall as the message. */
export const FRAME_PAGE_CSS = 'html { height: auto !important; min-height: 0 !important; }';

/** What `100vh` is taken for: a usual window. */
const WINDOW_HEIGHT_PX = 800;
/** A length that follows the height of the window. Tried from the start of a number only: a long run of digits costs one pass. */
const WINDOW_LENGTH = /(?<![\w.])(\d+(?:\.\d+)?|\.\d+)[dls]?(vh|vmin|vmax|vb)\b/gi;
const HAS_WINDOW_LENGTH = /\d[dls]?(?:vh|vmin|vmax|vb)\b/i;

function withoutWindowLengths(css: string): string {
  if (!HAS_WINDOW_LENGTH.test(css)) return css;
  return css
    // "At least" or "at most as tall as the window" is about the page around the
    // content, and here the page is the content: nothing to fill, nothing to cut.
    // (A closing bracket without its opening one is a media query, which stays.)
    .replace(/\b(min|max)(-height\s*:)([^;{}"']*)/gi, (whole, bound: string, name: string, value: string) => {
      if (!HAS_WINDOW_LENGTH.test(value) || /^[^(]*\)/.test(value)) return whole;
      return `${bound}${name}${bound.toLowerCase() === 'min' ? '0' : 'none'}${/!\s*important/i.test(value) ? ' !important' : ''}`;
    })
    .replace(WINDOW_LENGTH, (_whole, amount: string, unit: string) => {
      const px = `${Math.round(Number(amount) * WINDOW_HEIGHT_PX) / 100}px`;
      // The smaller side of the window: that can be its width, which stays what it is.
      return unit.toLowerCase() === 'vmin' ? `min(${amount}vw, ${px})` : px;
    });
}

/**
 * The message with its window-relative heights (`100vh`) made fixed ones.
 *
 * The frame is made as tall as the message. A part that is as tall as the
 * frame, with anything above or below it, then makes the frame taller, which
 * makes the part taller: such a mail grew by thousands of pixels for as long as
 * it was open. Only style sheets and `style` attributes are touched, never
 * text, and a message without such a length in them is given back as it came.
 */
export function withFixedWindowHeights(html: string): string {
  if (!HAS_WINDOW_LENGTH.test(html) || typeof DOMParser === 'undefined') return html;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  let isChanged = false;
  const fixed = (css: string): string | null => {
    const without = withoutWindowLengths(css);
    if (without === css) return null;
    isChanged = true;
    return without;
  };
  for (const sheet of Array.from(doc.querySelectorAll('style'))) {
    const css = fixed(sheet.textContent ?? '');
    if (css !== null) sheet.textContent = css;
  }
  // A drawing takes the same lengths in its own attribute.
  for (const name of ['style', 'height']) {
    for (const element of Array.from(doc.querySelectorAll(name === 'style' ? '[style]' : 'svg[height]'))) {
      const css = fixed(element.getAttribute(name) ?? '');
      if (css !== null) element.setAttribute(name, css);
    }
  }
  return isChanged ? serializeDocument(doc, html) : html;
}

/**
 * After this many raises that do not get smaller, and this many pixels of them,
 * a frame only follows itself. One that comes closer to an end gets there in
 * less: its last raises are a pixel or two each, and rounded.
 */
const MAX_FOLLOWING_RAISES = 4;
const MAX_FOLLOWING_PX = 100;

/** Decides whether a frame may take the height its message was just measured at ({@link createFrameGrowth}). */
export interface FrameGrowth {
  /** `height` was measured in a frame of this size. False: the frame stays as it is. */
  allows(height: number, frameHeight: number, frameWidth: number): boolean;
  /** Raised more than once: measure again as soon as the frame has its new height. */
  isRepeating(): boolean;
  /** The message itself is still changing (being read, a picture came): what it measures next is its own doing. */
  messageChanged(): void;
}

/**
 * The end of a frame that chases its own message.
 *
 * {@link withFixedWindowHeights} takes the usual cause away. What it does not
 * know (a body placed at `top:100%`, a length written with escapes) made the
 * frame grow without end: every raise moves the end of the message down by as
 * much again. A message that grows by itself (a picture, a part the reader
 * opens) is measured at the height it was given in between, and one that comes
 * closer to an end is raised by less each time.
 */
export function createFrameGrowth(): FrameGrowth {
  let given = 0;
  let width = 0;
  let firstRaise = 0;
  let raises = 0;
  let raisedBy = 0;
  let refused = 0;
  const messageChanged = (): void => { raises = 0; raisedBy = 0; refused = 0; };
  return {
    messageChanged,
    isRepeating: () => raises > 1 && refused === 0,
    allows(height, frameHeight, frameWidth) {
      if (frameWidth !== width) messageChanged();
      width = frameWidth;
      const raise = height - frameHeight;
      // Moved although the frame stood still: that was the message.
      if (raise <= 0 || (refused > 0 && Math.abs(height - refused) > 1)) messageChanged();
      // Not counted while the frame does not have the height it was given.
      if (raise > 0 && Math.abs(frameHeight - given) <= 1) {
        if (raises === 0 || raise < firstRaise - 1) {
          firstRaise = raise;
          raises = 0;
          raisedBy = 0;
        }
        raises += 1;
        raisedBy += raise;
      }
      refused = raises > MAX_FOLLOWING_RAISES && raisedBy > MAX_FOLLOWING_PX ? height : 0;
      if (refused === 0) given = height;
      return refused === 0;
    },
  };
}
