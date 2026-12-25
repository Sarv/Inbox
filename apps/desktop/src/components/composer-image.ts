import Image from '@tiptap/extension-image';

import { getRemoteImageMode, remoteImageSourcesOf } from '../utils/remote-images';

/**
 * The pictures of a message being written. The editor, unlike the reader's
 * frame, loads every picture it holds, and a reopened forward holds someone
 * else's message: loading its pictures would tell that sender it was opened.
 * They are held back: kept in the message, under an attribute that loads
 * nothing, until `withHeldPictures` puts the address back in what is saved and
 * sent.
 *
 * Held back is the remote picture of a quote. The quote always comes last, and
 * its own markup can close it early, so everything from the first one on
 * counts; what the user put above it is shown. Nothing is held for a user who
 * always loads remote images.
 *
 * Only the editor needs this. Mail HTML in a string, or in a parsed document,
 * loads nothing.
 */
const CLASS = 'max-w-full h-auto';
const HELD = 'data-remote-src';
const REMOTE_SRC = /^\s*(?:https?:)?\/\//i;

function isQuotedRemotePicture(image: Element): boolean {
  if (!REMOTE_SRC.test(image.getAttribute('src') ?? '')) return false;
  const quote = image.ownerDocument.querySelector('blockquote');
  return !!quote && (quote.contains(image) || !!(quote.compareDocumentPosition(image) & Node.DOCUMENT_POSITION_FOLLOWING));
}

export const ComposerImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      src: { default: null, parseHTML: (image: Element) => image.getAttribute(HELD) ?? image.getAttribute('src') },
      held: {
        default: false,
        rendered: false,
        // The attribute itself: a held picture that was cut and pasted.
        parseHTML: (image: Element) => image.hasAttribute(HELD) || (isQuotedRemotePicture(image) && !remoteImageSourcesOf(getRemoteImageMode()).always),
      },
    };
  },
  // Embedded pictures too, which the extension leaves out: a forwarded message
  // and a draft from another mail app have them.
  parseHTML() {
    return [...(this.parent?.() ?? []), { tag: 'img[src^="data:image/"]' }, { tag: `img[${HELD}]` }];
  },
  // Not only what is on screen: the HTML of the whole message is built from
  // these elements on every change, and an <img> with a `src` loads there too.
  renderHTML({ node, HTMLAttributes }) {
    const attributes = Object.entries({ class: CLASS, ...HTMLAttributes });
    return ['img', Object.fromEntries(attributes.map(([name, value]) => [node.attrs.held && name === 'src' ? HELD : name, value]))];
  },
});

// As the serializer writes a held picture. In text the `<` is escaped, and in an
// attribute the quotes are, so this can only be one.
const HELD_PICTURE = `<img class="${CLASS}" ${HELD}="`;

/**
 * HTML pasted from elsewhere, without its embedded pictures: they are sent as
 * they stand, and many mail apps do not show them, so the writer would see a
 * picture the reader never gets. One moved within the message stays.
 */
export function withoutPastedEmbeddedPictures(html: string): string {
  if (html.includes('data-pm-slice') || !/<img/i.test(html)) return html;
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  body.querySelectorAll('img[src^="data:"]').forEach((image) => image.remove());
  return body.innerHTML;
}

/**
 * The picture files of a paste that has nothing else to put into the text: a
 * screenshot, a picture copied from a folder. A copied spreadsheet or page
 * brings a picture of itself beside its text; the text is what was meant.
 */
export function pastedPictures(data: DataTransfer | null): File[] {
  const pictures = [...(data?.files ?? [])].filter((file) => file.type.startsWith('image/'));
  if (!data || pictures.length === 0) return [];
  const { body } = new DOMParser().parseFromString(withoutPastedEmbeddedPictures(data.getData('text/html')), 'text/html');
  return body.textContent?.trim() || body.querySelector('img') ? [] : pictures;
}

/** Whether the editor's HTML has a picture it did not load. */
export const hasHeldPictures = (editorHtml: string): boolean => editorHtml.includes(HELD_PICTURE);

/** The editor's HTML as it is saved and sent: every picture with its address. */
export const withHeldPictures = (editorHtml: string): string => editorHtml.split(HELD_PICTURE).join(`<img class="${CLASS}" src="`);
