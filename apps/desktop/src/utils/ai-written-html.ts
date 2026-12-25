import DOMPurify from 'dompurify';
import postcss from 'postcss';
import valueParser from 'postcss-value-parser';

/**
 * HTML a model wrote for the user's own mail, before anything shows it.
 *
 * The model has read the conversation, and a sender can write instructions into
 * that. An image whose address carries text of the conversation is a request the
 * moment it is on screen, and a tracker in the mail once it is sent. So nothing
 * that loads comes from the model: text, its form and its links do.
 */
const NOTHING_THAT_LOADS = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ['style', 'picture', 'source', 'video', 'audio', 'track', 'input', 'template'],
  FORBID_ATTR: ['srcset', 'background', 'poster'],
  ALLOW_DATA_ATTR: false,
  RETURN_DOM: true as const,
};

/** Where a tag, a comment or a declaration can start; without one, HTML is text. */
const HAS_MARKUP = /<[a-z!/?]/i;

/** The functions a style may use. Every way to load something is another one: url(), image-set(), cross-fade(), or an escaped spelling of them. */
const STYLE_FUNCTIONS = new Set(['rgb', 'rgba', 'hsl', 'hsla', 'calc']);

/** The declarations of a style attribute that load nothing; '' when it cannot be read. */
function styleThatLoadsNothing(style: string): string {
  if (!/[(\\]/.test(style)) return style;
  try {
    const rule = postcss.parse(`a{${style}}`).first;
    if (rule?.type !== 'rule') return '';
    return rule.nodes.flatMap((node) => {
      if (node.type !== 'decl') return [];
      let loads = false;
      valueParser(node.value).walk((part) => { if (part.type === 'function' && !STYLE_FUNCTIONS.has(part.value.toLowerCase())) loads = true; });
      return loads ? [] : [`${node.prop}: ${node.value}`];
    }).join('; ');
  } catch {
    return '';
  }
}

/** The pictures the user put into a draft. Those of a message quoted below it are its sender's. */
function ownPictures(draftHtml: string): HTMLImageElement[] {
  const { body } = new DOMParser().parseFromString(draftHtml, 'text/html');
  const quote = body.querySelector('blockquote');
  return [...body.querySelectorAll('img')].filter((image) => image.getAttribute('src')
    && !(quote && (quote.contains(image) || quote.compareDocumentPosition(image) & Node.DOCUMENT_POSITION_FOLLOWING)));
}

/**
 * The model's `html` with no picture in it but the user's own.
 *
 * The model is given the draft as text, so it cannot return the pictures the user
 * put there. With `keepPictures`, where the answer takes the draft's place, they
 * follow at its end instead of being lost.
 */
export function withOnlyOwnPictures(html: string, draftHtml = '', { keepPictures = false } = {}): string {
  const own = draftHtml.includes('<img') ? ownPictures(draftHtml) : [];
  if (!HAS_MARKUP.test(html) && !(keepPictures && own.length)) return html;
  const body = DOMPurify.sanitize(html, NOTHING_THAT_LOADS);
  if (!body) return ''; // not to be read as HTML: nothing of it is shown
  const addresses = new Set(own.map((image) => image.getAttribute('src')));
  for (const image of body.querySelectorAll('img')) {
    if (addresses.has(image.getAttribute('src'))) addresses.delete(image.getAttribute('src'));
    else image.remove();
  }
  for (const element of body.querySelectorAll('[style]')) {
    const style = styleThatLoadsNothing(element.getAttribute('style') ?? '');
    if (style) element.setAttribute('style', style);
    else element.removeAttribute('style');
  }
  const missing = keepPictures ? own.filter((image) => addresses.delete(image.getAttribute('src'))) : [];
  return `${body.innerHTML}${missing.map((image) => image.outerHTML).join('')}`;
}
