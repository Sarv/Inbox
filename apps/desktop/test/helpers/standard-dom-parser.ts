import { html as standard, parse, type DefaultTreeAdapterMap } from 'parse5';

type Built = DefaultTreeAdapterMap['childNode'];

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
      // To a browser `<o:p>` is an element of that name. happy-dom takes the `o:` for a namespace.
      if (built.tagName.includes(':')) Object.defineProperty(element, 'localName', { value: built.tagName });
      for (const { prefix, name: local, value } of built.attrs) {
        const name = prefix ? `${prefix}:${local}` : local;
        // happy-dom takes no odd names. The reader drops those with a `<` in them: plain-tags.test.ts has one.
        if (/^[a-z_][\w:.-]*$/i.test(name)) element.setAttribute(name, value);
      }
      parent.appendChild(element);
      const content = 'content' in built && built.namespaceURI === standard.NS.HTML ? built.content : built;
      const into = element.localName === 'template' && 'content' in element ? (element as HTMLTemplateElement).content : element;
      for (const child of content.childNodes) this.add(doc, into, child);
    }
  }
}
