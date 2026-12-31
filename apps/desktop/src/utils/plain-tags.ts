import { canBeCutAsText } from '@sarvinbox/core/html-text';

import { serializeDocument } from './email-dark-mode';

/** What the reader never shows, or cuts out itself. The last three hold tags that are only text to a browser. */
const NEVER_SHOWN = 'script, link, template, iframe, frame, noembed, noframes';
/** Elements that show tags as they are written, and would be written out like that again. */
const SHOWS_TAGS = 'xmp, plaintext';
const HTML = 'http://www.w3.org/1999/xhtml';
/** Not in the name of any element or attribute that means something: `<a<link>` is one tag to a browser. */
const NO_NAME = /[<"'=]/;

/** `element` with another name. */
function rename(element: Element, name: string): Element {
  const renamed = element.ownerDocument.createElementNS(element.namespaceURI, name);
  for (const attribute of ['style', 'class']) {
    const value = element.getAttribute(attribute);
    if (value !== null) renamed.setAttribute(attribute, value);
  }
  renamed.append(...Array.from(element.childNodes));
  element.replaceWith(renamed);
  return renamed;
}

/** What {@link withoutOpen} puts in front of a name. */
const OPEN = 'x-open-';

/**
 * `html` with the start tags of `name` that nothing ends as those of an element
 * without a meaning. To a browser all the rest of the message is the text of
 * such an element. The reader has always shown it, for a sender who took
 * `<script src="…"/>` for a whole element.
 */
function withoutOpen(html: string, name: string): string {
  let end = 0;
  for (const found of html.matchAll(new RegExp(`</${name}`, 'gi'))) end = found.index;
  return html.slice(0, end) + html.slice(end).replace(new RegExp(`<(?=${name}[\\s/>])`, 'gi'), `<${OPEN}`);
}

/**
 * A message in which every `<` begins a tag that a browser takes for one.
 *
 * The reader cuts scripts, links, frames and empty lines out of the text of a
 * message ({@link stripBlockingResources}). In a value, a comment or a style
 * sheet, or where one tag is written into another, such a cut can turn hidden
 * text into words and links that nobody checked. Such a message, which ordinary
 * programs do not write, is taken apart by the browser first and written out
 * again. Any other is given back as it came.
 */
export function withPlainTags(html: string): string {
  if (canBeCutAsText(html) || typeof DOMParser === 'undefined') return html;
  const doc = new DOMParser().parseFromString(withoutOpen(withoutOpen(html, 'script'), 'iframe'), 'text/html');
  for (const element of Array.from(doc.querySelectorAll(NEVER_SHOWN))) element.remove();

  const comments: Comment[] = [];
  const walker = doc.createTreeWalker(doc, NodeFilter.SHOW_COMMENT);
  while (walker.nextNode()) comments.push(walker.currentNode as Comment);
  for (const comment of comments) comment.remove();

  for (const element of Array.from(doc.querySelectorAll(SHOWS_TAGS))) if (element.namespaceURI === HTML) rename(element, 'pre');
  for (const element of Array.from(doc.querySelectorAll('*'))) {
    const named = NO_NAME.test(element.localName) ? rename(element, element.namespaceURI === HTML ? 'span' : 'g') : element;
    for (const { name, value } of Array.from(named.attributes)) {
      if (NO_NAME.test(name)) named.removeAttribute(name);
      // In a value it was no tag.
      else if (value.includes(OPEN)) named.setAttribute(name, value.split(OPEN).join(''));
    }
  }

  // The text of a style sheet is the only one written out with its `<` as it is. To CSS the marks of a comment around
  // it are blanks, and so is one more behind the `<` of a condition (`400px<width`).
  for (const sheet of Array.from(doc.querySelectorAll('style'))) {
    const css = sheet.textContent ?? '';
    if (sheet.childElementCount === 0 && css.includes('<')) sheet.textContent = css.replace(/<!--|-->/g, ' ').replace(/<(?=[a-z/!?])/gi, '< ');
  }
  return serializeDocument(doc, html);
}
