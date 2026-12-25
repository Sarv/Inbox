// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { cleanup, render, type Mounted } from '../../../helpers/render';

// Room for a slow CI runner, never a bound on the work: see heavy-test-timeout.ts.
vi.setConfig({ testTimeout: heavyTestTimeout(1_400) });

/**
 * The height of the message frame. The frame has no scroll bar of its own, so a
 * height that is too small cuts the end of the mail off.
 */
vi.mock('../../../../src/components/email-list/CategoryBadges', () => ({
  getCachedCategorySlugs: () => [] as string[],
  warmCategoryDefs: vi.fn(),
  subscribeCategoryDefs: () => () => {},
  getCategoryDefsVersion: () => 0,
}));

/** How tall each document is: there is no layout here. */
const heights = new WeakMap<Document, number>();
let nextHeight = 100;
const measured: Document[] = [];
vi.mock('@sarv-in/email-chat-view', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@sarv-in/email-chat-view')>()),
  measureFrameHeight: (doc: Document) => {
    measured.push(doc);
    if (!heights.has(doc)) heights.set(doc, nextHeight);
    return heights.get(doc)!;
  },
}));

/**
 * Frames, which this DOM does not load. As in Chromium: a `srcdoc` makes a new
 * document a moment later, and until then the frame holds the one it had.
 */
const documents = new WeakMap<HTMLIFrameElement, Document>();
const sources: string[] = [];
const frames = HTMLIFrameElement.prototype;
Object.defineProperty(frames, 'contentDocument', { configurable: true, get(this: HTMLIFrameElement) { return documents.get(this) ?? null; } });
Object.defineProperty(frames, 'srcdoc', {
  configurable: true,
  set(this: HTMLIFrameElement, html: string) {
    sources.push(html);
    setTimeout(() => {
      documents.set(this, new DOMParser().parseFromString(html, 'text/html'));
      if (lateLoad) return;
      this.dispatchEvent(new Event('load'));
    }, 5);
  },
});
/** The frame's own `load` waits for every picture, so it can be seconds away. */
let lateLoad = false;

const { SandboxedEmailBody } = await import('../../../../src/components/SandboxedEmailBody');
const { setAppearance } = await import('../../../../src/appearance');

const HTML = '<p>Hello</p><img src="https://images.example.test/banner.png" alt=""><p>The end</p>';

/** Let the frame load its document and the follow-up measurements run. */
const settle = (ms = 60) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
const frame = (view: Mounted) => view.find('iframe') as HTMLIFrameElement;
const shownHeight = (view: Mounted) => frame(view).style.height;
const loadImages = (view: Mounted) => act(() => { view.all('button').find((b) => b.textContent === 'Load images')!.click(); });

beforeEach(() => {
  measured.length = 0;
  sources.length = 0;
  lateLoad = false;
  nextHeight = 100;
  localStorage.clear();
  (window as unknown as { electronAPI: unknown }).electronAPI = {};
});
afterEach(cleanup);

describe('the height of the message frame', () => {
  // Breaks: "Load images" on a long newsletter shows it up to where it ended
  // without its pictures; the rest cannot be reached.
  it('is measured again in the document "Load images" makes, before its pictures are there', async () => {
    lateLoad = true;
    const view = render(<SandboxedEmailBody html={HTML} />);
    await settle();
    expect(shownHeight(view)).toBe('100px');
    const before = frame(view).contentDocument!;

    nextHeight = 900;
    loadImages(view);
    await settle();
    const after = frame(view).contentDocument!;
    expect(after).not.toBe(before);
    expect(shownHeight(view)).toBe('900px');

    // A picture that arrives later, or never, moves the end again.
    heights.set(after, 1500);
    after.querySelector('img')!.dispatchEvent(new Event('load'));
    await settle();
    expect(shownHeight(view)).toBe('1500px');
    heights.set(after, 1400);
    after.querySelector('img')!.dispatchEvent(new Event('error'));
    await settle();
    expect(shownHeight(view)).toBe('1400px');
  });

  // Breaks: a mail with a margin around it (a parcel notice, a card) loses its
  // last line every second time it is measured: the library's height leaves the
  // margin out once the frame is tall enough.
  it('includes the margin a message keeps around itself', async () => {
    const view = render(<SandboxedEmailBody html={HTML} />);
    await settle(900);
    const doc = frame(view).contentDocument!;
    heights.set(doc, 131);
    doc.documentElement.getBoundingClientRect = () => ({ bottom: 210.4 }) as DOMRect;
    doc.querySelector('img')!.dispatchEvent(new Event('load'));
    await settle();
    expect(shownHeight(view)).toBe('211px');
  });

  /** The frame's own size as its page sees it: the height it is given, and what is drawn in it. */
  const drawnIn = (view: Mounted, contentIn: (frameHeight: number) => number) => {
    const doc = frame(view).contentDocument!;
    const frameHeight = () => parseInt(shownHeight(view), 10);
    Object.defineProperty(doc.documentElement, 'clientHeight', { configurable: true, get: frameHeight });
    doc.documentElement.getBoundingClientRect = () => ({ bottom: contentIn(frameHeight()) }) as DOMRect;
    return doc;
  };

  // THE regression (LT-012, the rest of it): a mail with a part placed by the height of its window
  // gets longer and longer for as long as it is open.
  it('does not follow a message that follows the frame', async () => {
    const view = render(<SandboxedEmailBody html={HTML} />);
    await settle();
    const doc = drawnIn(view, (frameHeight) => frameHeight + 30);
    for (let turn = 0; turn < 12; turn += 1) {
      act(() => { doc.body.append(doc.createElement('i')); }); // its body was resized, and says so
      await settle(20);
    }
    const height = shownHeight(view);
    expect(parseInt(height, 10)).toBeLessThanOrEqual(100 + 6 * 30);
    // A picture that comes later is still made room for.
    drawnIn(view, () => 700);
    doc.querySelector('img')!.dispatchEvent(new Event('load'));
    await settle();
    expect(shownHeight(view)).toBe('700px');
  });

  // Breaks: a mail with parts to open (<details>) is cut off after the fifth one.
  it('makes room for each part the reader opens in the message', async () => {
    const view = render(<SandboxedEmailBody html={HTML} />);
    await settle(900);
    let content = 100;
    const doc = drawnIn(view, () => content);
    for (let opened = 1; opened <= 8; opened += 1) {
      content += 50;
      act(() => { doc.body.append(doc.createElement('i')); });
      await settle();
      expect(shownHeight(view)).toBe(`${content}px`);
    }
  });

  // Breaks: the last lines of a long mail are missing: it was measured, and got longer, five times
  // while it was still being read, and that was taken for a frame that follows itself.
  it('keeps up with a message that is still being read', async () => {
    const view = render(<SandboxedEmailBody html={HTML} />);
    await settle();
    const doc = drawnIn(view, (frameHeight) => frameHeight + 30);
    Object.defineProperty(doc, 'readyState', { configurable: true, value: 'loading' });
    for (let turn = 0; turn < 12; turn += 1) {
      act(() => { doc.body.append(doc.createElement('i')); });
      await settle(40);
    }
    expect(parseInt(shownHeight(view), 10)).toBeGreaterThan(100 + 8 * 30);
  });

  // Breaks: the end of a mail with pictures of one size, that come right after each other, is cut off.
  it('keeps up with pictures that arrive one after the other', async () => {
    const view = render(<SandboxedEmailBody html={HTML} />);
    await settle();
    let [content, left] = [100, 12];
    // The next one comes as soon as the frame has its new height: at the latest while that is
    // measured again, so nothing ever finds the message as tall as its frame.
    const next = (frameHeight: number) => {
      if (frameHeight !== content || left === 0) return;
      left -= 1;
      content += 50;
      doc.querySelector('img')!.dispatchEvent(new Event('load'));
    };
    const doc = drawnIn(view, (frameHeight) => { next(frameHeight); return content; });
    for (let turn = 0; turn < 500 && left > 0; turn += 1) {
      next(parseInt(shownHeight(view), 10));
      await settle(0);
    }
    await settle();
    expect(left).toBe(0);
    expect(shownHeight(view)).toBe(`${content}px`);
  });

  // Breaks: `100vh` reaches the frame, where it means the height of the message itself.
  it('is given no length that follows the window', () => {
    render(<SandboxedEmailBody html={'<html><head><style>.hero{min-height:100vh}</style></head><body><div style=height:50vh>Hi</div></body></html>'} />);
    expect(sources.at(-1)).toContain('.hero{min-height:0}');
    expect(sources.at(-1)).toContain('<div style="height:400px">Hi</div>');
  });

  // Breaks: a mail with 5,000 blocked pictures stops the window for minutes:
  // each one that fails lays the whole message out again.
  it('answers thousands of failed pictures with a few measurements', async () => {
    const view = render(<SandboxedEmailBody html={HTML} />);
    await settle(900); // the timed follow-ups are done
    const doc = frame(view).contentDocument!;
    const picture = doc.querySelector('img')!;
    measured.length = 0;
    heights.set(doc, 640);
    for (let i = 0; i < 5000; i += 1) picture.dispatchEvent(new Event('error'));
    expect(measured).toHaveLength(0);
    await settle();
    expect(measured.length).toBeGreaterThan(0);
    expect(measured.length).toBeLessThanOrEqual(3);
    expect(shownHeight(view)).toBe('640px');
  });

  // Breaks: a mail that was closed goes on being laid out behind the next one.
  it('measures nothing once the message is closed', async () => {
    const view = render(<SandboxedEmailBody html={HTML} />);
    await settle();
    frame(view).contentDocument!.querySelector('img')!.dispatchEvent(new Event('error'));
    view.unmount();
    measured.length = 0;
    await settle(900);
    expect(measured).toHaveLength(0);
  });

  // Breaks: a bigger reading size cuts the end of the open message off.
  it('is measured again when a reading setting makes a new document', async () => {
    const view = render(<SandboxedEmailBody html="<p>Hello</p>" />);
    await settle();
    nextHeight = 300;
    act(() => setAppearance({ readingSize: 22 } as never));
    await settle();
    expect(shownHeight(view)).toBe('300px');
  });

  // Breaks: a message opened a moment before "Load images" is set back to the
  // height of the document that is gone.
  it('takes no measurement from a document that was replaced', async () => {
    const view = render(<SandboxedEmailBody html={HTML} />);
    await settle(20);
    const before = frame(view).contentDocument!;
    nextHeight = 900;
    loadImages(view);
    await settle();
    measured.length = 0;
    await settle(900); // the old document's follow-ups fall due
    expect(measured.length).toBeGreaterThan(0);
    expect(measured).not.toContain(before);
    expect(shownHeight(view)).toBe('900px');
  });

  // Breaks: links stop asking before they open once the pictures are loaded.
  it('still catches a link in the document "Load images" makes', async () => {
    const openExternal = vi.fn();
    (window as unknown as { electronAPI: unknown }).electronAPI = { app: { openExternal } };
    const view = render(<SandboxedEmailBody html={`${HTML}<a href="https://acme.example/">go</a>`} />);
    await settle();
    loadImages(view);
    await settle();
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    frame(view).contentDocument!.querySelector('a')!.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(openExternal).toHaveBeenCalledTimes(1);
  });

  // Breaks: the next message in the same frame loads its trackers for a moment,
  // because the one before it was allowed to load its pictures.
  it('never gives one message\'s "Load images" to the next', async () => {
    const view = render(<SandboxedEmailBody html={HTML} />);
    loadImages(view);
    expect(sources.at(-1)).toMatch(/img-src [^;]*https:/);
    sources.length = 0;
    view.rerender(<SandboxedEmailBody html={HTML.replace('Hello', 'Other')} />);
    view.rerender(<SandboxedEmailBody html={HTML} />);
    expect(sources.length).toBeGreaterThanOrEqual(2);
    for (const each of sources) expect(each).not.toMatch(/img-src [^;]*https:/);
    await settle();
  });
});
