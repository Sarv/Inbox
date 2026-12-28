/**
 * Which parts of a message are FILES the reader must be offered, and which are
 * the message's own page (its pictures, fonts and Office leftovers).
 *
 * One rule, used by every place that lists a message's files: the body fetch
 * (`message-processor.ts`), the opened OpenPGP message (`pgp/opened-content.ts`)
 * and the cheap indicator read from the server's BODYSTRUCTURE at sync. It used
 * to be "anything marked inline is not a file", written twice. Apple Mail marks
 * a PDF or a photo placed in the text as inline, so those files were neither
 * drawn (the page cannot draw a PDF) nor listed: the mail simply looked as if
 * nothing had been sent.
 *
 * The rule: a part is a file, unless it is something the page draws itself AND
 * the page has a claim on it, either because the HTML names it by its
 * Content-ID or because it travels in the HTML's multipart/related group. A
 * message without a page (no HTML, or HTML with nothing on it) claims nothing.
 * When in doubt the file is listed: a picture shown twice is untidy, a missing
 * invoice is a lost document.
 */
import libmime from 'libmime';

import type { BodyStructure } from '../types/imap';

import { attachmentExtension, attachmentViewerKind } from './attachment-kind';
import { decodeCidRef, normalizeCid } from './cid-images';

/** A parsed part, as mailparser reports it: the fields the rule reads. */
export interface MessagePart {
  filename?: string;
  contentType?: string;
  contentDisposition?: string;
  /** In a multipart/related group with a Content-ID (mailparser's flag). */
  related?: boolean;
  /** Content-ID without its angle brackets. */
  cid?: string;
  /** IMAP-style part number, or null for a message that is one part. */
  partId?: string | null;
  headers?: Map<string, unknown>;
}

/** The message's HTML as the rule sees it (`messageFiles` in parse-mail.ts). */
export interface MessagePage {
  /** Whether there is HTML that shows anything at all. */
  shown: boolean;
  /** The Content-IDs it refers to, as {@link cidsReferencedIn} reads them. */
  cids: ReadonlySet<string>;
}

/** Files that exist only to build the page: styles, fonts, Outlook's drawing data. */
const PAGE_ONLY_EXTENSIONS: ReadonlySet<string> = new Set([
  'css', 'eot', 'otf', 'ttf', 'woff', 'woff2',
  'emf', 'emz', 'mso', 'thmx', 'wmf', 'wmz', 'xml', 'htm', 'html',
]);

const PAGE_ONLY_TYPES = /^(?:font\/|text\/(?:css|html|xml|x-amp-html)$|application\/(?:x-mso|xml|x-font|font-|vnd\.ms-(?:officetheme|fontobject)))/i;

/** Image types Chromium does not draw, so the page cannot be showing them. */
const UNDRAWABLE_IMAGE = /^image\/(?:hei[cf]|tiff?|x-tiff?)/i;

/** Whether the page itself can be what shows (or uses) this part. */
function isPagePart(name: string, contentType: string): boolean {
  if (/^image\//i.test(contentType)) return !UNDRAWABLE_IMAGE.test(contentType);
  if (PAGE_ONLY_TYPES.test(contentType)) return true;
  return attachmentViewerKind(name) === 'image' || PAGE_ONLY_EXTENSIONS.has(attachmentExtension(name));
}

/**
 * The part's own file name, or '' when it has none. mailparser's `filename` is
 * the primary source, but it occasionally comes back empty even when the part's
 * headers DO carry a name (unusual encodings, some Google Calendar PDFs), so
 * the same fields the BODYSTRUCTURE walk reads are tried next.
 */
export function messagePartName(part: MessagePart): string {
  const direct = (part.filename || '').trim();
  if (direct) return direct;
  const headerParam = (name: string, key: string): string | undefined => {
    const header = part.headers?.get(name) as { params?: Record<string, string> } | undefined;
    const value = header?.params?.[key];
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  };
  const raw =
    headerParam('content-disposition', 'filename') ||
    headerParam('content-type', 'name') ||
    headerParam('content-type', 'filename');
  return raw ? decodedName(raw) : '';
}

/** A header's name with its RFC 2047 encoded words decoded. */
function decodedName(raw: string): string {
  try {
    return libmime.decodeWords(raw).trim() || raw;
  } catch {
    return raw;
  }
}

/**
 * Whether this parsed part is a file to list. `page` is what the message's HTML
 * shows and refers to: it has to be read before the references are replaced by
 * the pictures themselves.
 */
export function isFilePart(part: MessagePart, page: MessagePage): boolean {
  const type = part.contentType || '';
  const inline = part.contentDisposition === 'inline';
  const name = messagePartName(part);
  // Without a name, an inline part is the page's own when it is of a kind pages are made of.
  if (!name) return (!inline && !part.related) || !page.shown || !isPagePart('', type);
  const usedByHtml = inline && part.cid !== undefined && page.cids.has(normalizeCid(part.cid));
  const claimed = (usedByHtml || part.related === true) && page.shown;
  return !claimed || !isPagePart(name, type);
}

/** Types that say nothing about the file, or whose extension would be a guess. */
const NO_EXTENSION: ReadonlySet<string> = new Set(['', 'bin']);

/**
 * The name a part without one is listed under: its part number, and the
 * extension of its declared type so that it opens in the right viewer. The
 * antivirus list names the same part the same way (attachment-scan-metadata.ts),
 * or a listed file could not be found to be scanned.
 */
export function madeUpPartName(partId: string | null | undefined, contentType: string | undefined): string {
  const extension = libmime.detectExtension((contentType || '').toLowerCase()) || '';
  return `Attachment ${partId || '1'}${NO_EXTENSION.has(extension) ? '' : `.${extension}`}`;
}

/** The name the reader lists a part under, which is also what it is asked for by. */
export function listedPartName(part: MessagePart): string {
  return messagePartName(part) || madeUpPartName(part.partId, part.contentType);
}

/** The Content-IDs an HTML body refers to, as {@link isFilePart} compares them. */
export function cidsReferencedIn(html: string | false | null | undefined): Set<string> {
  const found = new Set<string>();
  if (!html) return found;
  // One bounded, negated class: linear on any input.
  for (const [, ref] of html.matchAll(/\bcid:([^"'\s<>]{1,256})/gi)) {
    // A round bracket can be part of the id, or the end of a style's url(cid:…).
    for (const id of [ref!, ref!.split(/[()]/, 1)[0]!]) {
      // As written, and percent-decoded (RFC 2392 allows it): either may be the part's id.
      found.add(normalizeCid(id));
      found.add(normalizeCid(decodeCidRef(id)));
    }
  }
  return found;
}

/** What the structure alone says about one leaf, before its name is asked for. */
interface StructureLeaf {
  node: BodyStructure;
  name: string;
  contentType: string;
  inline: boolean;
  attached: boolean;
  related: boolean;
  /** Inside a message attached to this one: part of that file, never listed on its own. */
  nested: boolean;
}

const MERGED_INTO_BODY: ReadonlySet<string> = new Set(['text/plain', 'text/html', 'message/delivery-status']);

function structureLeaves(root: BodyStructure | null | undefined): StructureLeaf[] {
  const leaves: StructureLeaf[] = [];
  const walk = (node: BodyStructure | null | undefined, inRelated: boolean, nested: boolean): void => {
    if (!node) return;
    const type = (node.type || '').toLowerCase();
    const subtype = (node.subtype || '').toLowerCase();
    const disposition = node.disposition?.type?.toLowerCase();
    // Containers are not files; their children are.
    if (type !== 'multipart') {
      const params = node.params as Record<string, string> | undefined;
      const raw = node.disposition?.params?.filename || params?.name || params?.filename || '';
      leaves.push({
        node,
        name: raw ? decodedName(raw) : '',
        contentType: subtype ? `${type}/${subtype}` : type,
        inline: disposition === 'inline',
        attached: disposition === 'attachment',
        related: inRelated && Boolean(node.id),
        nested,
      });
    }
    const childrenInRelated = inRelated || (type === 'multipart' && subtype === 'related');
    const childrenNested = nested || (type === 'message' && disposition !== 'inline');
    if (Array.isArray(node.parts)) for (const child of node.parts) walk(child, childrenInRelated, childrenNested);
  };
  walk(root, false, false);
  return leaves;
}

/**
 * {@link isFilePart} for a leaf nobody has downloaded. The structure does not
 * say whether the HTML uses a part, so an inline picture with a Content-ID in a
 * message that has HTML is taken to be drawn; the body fetch settles it.
 */
function isFileLeaf(leaf: StructureLeaf, hasHtml: boolean): boolean {
  if (!leaf.name) return false;
  // A text part not marked as an attachment is joined to the message's own text, name or not.
  if (!leaf.attached && MERGED_INTO_BODY.has(leaf.contentType)) return false;
  const drawn = hasHtml && (leaf.related || (leaf.inline && Boolean(leaf.node.id)));
  return !drawn || !isPagePart(leaf.name, leaf.contentType);
}

/** Whether one of the leaves is the message's page: an attached report.html is not. */
const hasPage = (leaves: readonly StructureLeaf[]): boolean =>
  leaves.some((leaf) => leaf.contentType === 'text/html' && !leaf.attached && !leaf.nested);

/** The names of the files a BODYSTRUCTURE promises, in message order. */
export function fileNamesOfStructure(root: BodyStructure | null | undefined): string[] {
  const leaves = structureLeaves(root);
  const hasHtml = hasPage(leaves);
  return leaves.filter((leaf) => isFileLeaf(leaf, hasHtml)).map((leaf) => leaf.name);
}

/** Shown in its own way, never as a file, when it has no name: the invitation's card, the signature's badge. */
const SHOWN_OTHERWISE = /^(?:text\/calendar|application\/(?:ics|pgp-signature))$/;

/**
 * The part numbers of the files that have no name and are listed all the same
 * ({@link isFilePart}), for the antivirus list: what the reader lists must be
 * there to be scanned, or it can never be opened.
 */
export function unnamedFilePartsOf(root: BodyStructure | null | undefined): Set<string> {
  const leaves = structureLeaves(root);
  const page: MessagePage = { shown: hasPage(leaves), cids: new Set() };
  return new Set(leaves
    .filter(({ name, nested, contentType, inline, related }) => !name && !nested
      && !MERGED_INTO_BODY.has(contentType) && !SHOWN_OTHERWISE.test(contentType)
      && isFilePart({ contentType, related, contentDisposition: inline ? 'inline' : undefined }, page))
    // A message that is one part has no number of its own; IMAP calls it 1.
    .map(({ node }) => node.part || '1'));
}

/**
 * Whether this message holds a file older builds never listed, so its stored
 * attachments must be read again: there is an inline or related part that is a
 * file, and more files than the `listed` ones. A part without a name counts:
 * some servers return every BODYSTRUCTURE parameter with its value missing, and
 * one more download settles it.
 */
export function hasUnlistedFile(root: BodyStructure | null | undefined, listed: number): boolean {
  const leaves = structureLeaves(root);
  const hasHtml = hasPage(leaves);
  const files = leaves.filter((leaf) => !leaf.nested && (leaf.name || !SHOWN_OTHERWISE.test(leaf.contentType))
    && isFileLeaf(leaf.name ? leaf : { ...leaf, name: 'unnamed' }, hasHtml));
  return files.length > listed && files.some((leaf) => leaf.inline || leaf.related);
}
