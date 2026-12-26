/**
 * Which elements of an email are its signature, and hiding them without ever
 * hiding the message.
 *
 * The selectors are the ones popular mail programs mark a signature with. Some
 * of them also mark something else: Outlook has wrapped a WHOLE reply in
 * `<div id="Signature">`, and removing every match left the reader with an empty
 * message and a "Show signature" button. Two rules prevent that:
 *
 * 1. A match of a generic selector is a signature only while it is short.
 * 2. When nothing readable would be left, nothing is hidden, however short it is.
 *
 * Works on an already parsed document (a `DOMParser` one in the renderer), so
 * it is typed by the few DOM members it uses; core has no DOM types.
 */
import { hasNothingToRead } from './empty-body';

/** The part of a DOM node these functions read. A real `Node` is one. */
export interface DomNodeLike {
  readonly nodeType: number;
  readonly nodeName: string;
  readonly nodeValue: string | null;
  readonly parentNode: DomNodeLike | null;
  readonly firstChild: DomNodeLike | null;
  readonly nextSibling: DomNodeLike | null;
}

/** The part of a DOM element these functions use. A real `Element` is one. */
export interface DomElementLike extends DomNodeLike {
  matches(selector: string): boolean;
  getAttribute(name: string): string | null;
  querySelectorAll(selector: string): ArrayLike<DomElementLike>;
  remove(): void;
}

/** Marks a mail program puts on a signature and on nothing else. */
const CERTAIN = [
  'div.gmail_signature',
  '[data-smartmail="gmail_signature"]',
  'div.AppleMailSignature',
  'div.email-signature',
  'table.signature',
  '.sig',
].join(', ');

/** Marks that are usually a signature, and sometimes a wrapper around the whole reply. */
const GENERIC = '#Signature, #signature, div[id*="signature" i], div.signature';

/** A generic match with this much text is a message, not a signature. */
export const SIGNATURE_MAX_TEXT_CHARS = 500;

const ELEMENT = 1;
const TEXT = 3;

/** Never drawn, so their text is nothing a reader sees. */
const NOT_DRAWN = new Set(['STYLE', 'SCRIPT', 'TITLE', 'HEAD', 'TEMPLATE', 'NOSCRIPT']);
const PICTURES = new Set(['IMG', 'SVG', 'VIDEO', 'CANVAS', 'PICTURE']);

/**
 * Visit `root` and everything under it in document order. `visit` answers
 * `'skip'` to leave a node's children out and `'stop'` to end the walk. Not
 * recursive: a sender chooses how deep a message nests.
 */
function walk(root: DomNodeLike, visit: (node: DomNodeLike) => 'skip' | 'stop' | void): void {
  let node: DomNodeLike | null = root;
  while (node) {
    const answer = visit(node);
    if (answer === 'stop') return;
    let next: DomNodeLike | null = answer === 'skip' ? null : node.firstChild;
    while (!next && node && node !== root) {
      next = node.nextSibling;
      if (!next) node = node.parentNode;
    }
    node = next;
  }
}

/** Whether the element holds less than {@link SIGNATURE_MAX_TEXT_CHARS} of text; stops counting there. */
function isShort(element: DomElementLike): boolean {
  let chars = 0;
  walk(element, (node) => {
    if (node.nodeType === TEXT) chars += (node.nodeValue ?? '').trim().length;
    return chars >= SIGNATURE_MAX_TEXT_CHARS ? 'stop' : undefined;
  });
  return chars < SIGNATURE_MAX_TEXT_CHARS;
}

function isTinyOrHidden(element: DomElementLike): boolean {
  if (/display\s*:\s*none/i.test(element.getAttribute('style') ?? '')) return true;
  if (element.nodeName.toUpperCase() !== 'IMG') return false;
  return ['width', 'height'].some((side) => /^\s*[012](?:px)?\s*$/i.test(element.getAttribute(side) ?? ''));
}

/** The message's signature elements, outermost only, in document order. */
export function signatureElements(root: DomElementLike): DomElementLike[] {
  const found: DomElementLike[] = [];
  const taken = new Set<DomNodeLike>();
  for (const element of Array.from(root.querySelectorAll(`${CERTAIN}, ${GENERIC}`))) {
    // Document order, so an enclosing match was seen first.
    let above: DomNodeLike | null = element.parentNode;
    while (above && above !== root && !taken.has(above)) above = above.parentNode;
    if (above && taken.has(above)) continue;
    if (!element.matches(CERTAIN) && !isShort(element)) continue;
    taken.add(element);
    found.push(element);
  }
  return found;
}

/**
 * Whether a reader sees anything under `root`: readable text, or a picture
 * larger than a tracking pixel. What stands inside a `hidden` element does not
 * count.
 */
export function hasVisibleContent(root: DomElementLike, hidden: Iterable<DomElementLike> = []): boolean {
  const left = new Set<DomNodeLike>(hidden);
  let visible = false;
  walk(root, (node) => {
    if (node.nodeType === TEXT) {
      if (hasNothingToRead(node.nodeValue ?? '')) return undefined;
      visible = true;
      return 'stop';
    }
    if (node.nodeType !== ELEMENT) return undefined;
    if (left.has(node) || NOT_DRAWN.has(node.nodeName.toUpperCase()) || isTinyOrHidden(node as DomElementLike)) return 'skip';
    if (!PICTURES.has(node.nodeName.toUpperCase())) return undefined;
    visible = true;
    return 'stop';
  });
  return visible;
}

/**
 * Take the signatures out of `root`. Answers whether any were taken out;
 * `false` leaves it untouched, also when the message is nothing but what the
 * signature marks enclose.
 */
export function hideSignatures(root: DomElementLike): boolean {
  const signatures = signatureElements(root);
  if (signatures.length === 0 || !hasVisibleContent(root, signatures)) return false;
  for (const signature of signatures) signature.remove();
  return true;
}
