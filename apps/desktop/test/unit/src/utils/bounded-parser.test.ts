// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';

import { installBoundedParser } from '../../../../src/utils/bounded-html';

// Not only the reader takes a mail apart: the chat view, the editor and the libraries under them do, each with the
// parser of the browser. What breaks if this file goes red: answering or summing up a mail that nothing ends freezes the
// window, though it opens.

describe('the parser of the window', () => {
  let uninstall = (): void => undefined;
  afterEach(() => uninstall());

  /** How many spans stand in each other. */
  const countIn = (html: string, type: DOMParserSupportedType = 'text/html'): number => {
    const depthOf = (element: Element | null): number => (element ? depthOf(element.parentElement) + (element.localName === 'span' ? 1 : 0) : 0);
    return Math.max(...[...new DOMParser().parseFromString(html, type).querySelectorAll('span')].map(depthOf));
  };

  // Breaks: one way to take a mail apart goes past the guard.
  it('gets each page as the guard leaves it, and nothing else', () => {
    const spans = `${'<span>'.repeat(300)}text`;
    const xml = `<a>${'<span>'.repeat(40)}${'</span>'.repeat(40)}</a>`;
    expect(countIn(spans)).toBe(300);
    uninstall = installBoundedParser();
    expect(countIn(spans)).toBe(32);
    expect(new DOMParser().parseFromString(spans, 'text/html').body.textContent).toBe('text');
    expect(countIn('<p><span>one</span> <span>two</span></p>')).toBe(1);
    expect(countIn(xml, 'text/xml')).toBe(40);
    uninstall();
    expect(countIn(spans)).toBe(300);
  });
});
