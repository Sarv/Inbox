import { html as standard, parse, type DefaultTreeAdapterMap } from 'parse5';

type Built = DefaultTreeAdapterMap['childNode'];

/** What stands for a `<` and a `>` of a value until it is written out: see {@link asBrowserWrites}. */
const LESS = '\uE000';
const GREATER = '\uE001';
const swap = (text: string, from: string, to: string): string => text.split(from).join(to);

/** What was written out of such a document, as Chromium writes it since version 138: with every `<` and `>` of a value escaped. */
export const asBrowserWrites = (html: string): string => swap(swap(html, LESS, '&lt;'), GREATER, '&gt;');

/**
 * A `DOMParser` that takes a page apart as a browser does. happy-dom has a parser of its own that knows few of the
 * rules a sender can play with (tags in the style sheet of a drawing, `<style/>`), so parse5 reads the page here, and
 * happy-dom only holds what it found. For tests of `withPlainTags`; the file needs the happy-dom environment.
 */
export class StandardDomParser {
  parseFromString(html: string): Document {
    const doc = document.implementation.createHTMLDocument('');
    doc.documentElement.remove();
    for (const child of parse(html, { scriptingEnabled: false }).childNodes) this.add(doc, doc, child);
    return doc;
  }

  private add(doc: Document, parent: Node, built: Built): void {
    if (built.nodeName === '#documentType') return;
    if ('value' in built) parent.appendChild(doc.createTextNode(built.value));
    else if ('data' in built) parent.appendChild(doc.createComment(built.data));
    else if ('tagName' in built) {
      const element = doc.createElementNS(built.namespaceURI, built.tagName);
      for (const { name, value } of built.attrs) {
        // happy-dom takes no odd names. The reader drops those with a `<` in them: plain-tags.test.ts has one.
        if (/^[a-z_][\w:.-]*$/i.test(name)) element.setAttribute(name, swap(swap(value, '<', LESS), '>', GREATER));
      }
      parent.appendChild(element);
      const content = 'content' in built && built.namespaceURI === standard.NS.HTML ? built.content : built;
      const into = element.localName === 'template' && 'content' in element ? (element as HTMLTemplateElement).content : element;
      for (const child of content.childNodes) this.add(doc, into, child);
    }
  }
}
