/**
 * Adding attributes to the tags of an email's HTML, before a browser reads it.
 *
 * What looks like a tag here may be none to the browser: it can stand in the value of an attribute, or in a comment. So
 * what is added has no quotes and stands first, right behind the name of the tag. There it ends no value and no comment
 * around it, and in a real tag the first of two attributes of one name is the one that counts. Quoted values, or
 * attributes at the end of the tag, showed text and links in the mail that the sender had hidden from every check, and
 * hid others.
 */

/** One attribute (https://html.spec.whatwg.org/#before-attribute-name-state). None has a `<` in it, so a tag is never read further than to the next one. */
const ATTRIBUTE =
  /[ \t\n\f\r/]*([^ \t\n\f\r/<>][^ \t\n\f\r/<>=]*)(?:[ \t\n\f\r]*=[ \t\n\f\r]*(?:"([^"<]*)"|'([^'<]*)'|([^ \t\n\f\r<>"'][^ \t\n\f\r<>]*)))?/y;
/** A quoted value that has a `<` in it, or no end. */
const LEFT_OPEN = /[ \t\n\f\r]*=[ \t\n\f\r]*["']/y;
const END = /[ \t\n\f\r/]*>/y;

/** Where `what` ends if it stands at `at`, or -1. */
function endOf(what: RegExp, html: string, at: number): number {
  what.lastIndex = at;
  return what.test(html) ? what.lastIndex : -1;
}

/**
 * The address of the link whose tag name ends at `from`, also the one of a link in a drawing (`xlink:href`), and where
 * the tag ends: -1 if a `<` in it, or a quote that is left open, hides the rest.
 */
export function readLink(html: string, from: number): { href?: string; end: number } {
  const values = new Map<string, string>();
  let end = -1;
  for (let at = from; ;) {
    end = endOf(END, html, at);
    if (end !== -1) break;
    ATTRIBUTE.lastIndex = at;
    const found = ATTRIBUTE.exec(html);
    if (!found) break;
    at = ATTRIBUTE.lastIndex;
    const value = found[2] ?? found[3] ?? found[4];
    if (value === undefined && endOf(LEFT_OPEN, html, at) !== -1) break;
    const name = found[1]!.toLowerCase();
    if (!values.has(name)) values.set(name, value ?? '');
  }
  return { href: values.get('href') ?? values.get('xlink:href'), end };
}

/**
 * `html` with `add` in each start tag `name`: attributes without quotes, or '' for none. It is given where the name ends.
 *
 * A tag with a `/` or a `=` behind its name, which nobody writes, is left alone. In a value without quotes, the space in
 * front of an attribute would end that value at the `/`; in the name of an attribute, it would take the value from it.
 */
export function addToStartTags(html: string, name: string, add: (from: number) => string): string {
  return html.replace(new RegExp(`<${name}(?=[ \\t\\n\\f\\r>])(?![ \\t\\n\\f\\r]*=)`, 'gi'), (opener: string, at: number) => {
    const attributes = add(at + opener.length);
    return attributes ? `${opener} ${attributes}` : opener;
  });
}
