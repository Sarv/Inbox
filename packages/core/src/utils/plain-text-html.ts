/**
 * A plain-text message as HTML: its own characters, its own line breaks, and
 * the addresses in it as links.
 *
 * The chat view, the reader and Print each need it. The chat view and Print
 * handed the text to an HTML renderer as it was, so every line ran into the
 * next one and a `<https://…>` or `<name@host>` disappeared as an unknown tag;
 * the reader kept the lines but had no links.
 *
 * Addresses are found by linkify-it, the library mailparser and markdown-it
 * use. Its cost grows with the square of one unbroken run of characters, so a
 * hostile message is bounded the way mailparser bounds it: one white-space-free
 * run at a time, none longer than a real address, and a total amount of work
 * per message. Past a bound the text is still shown; only links are missing.
 *
 * What may be linked: http, https and mailto, nothing else. The link is only
 * markup; opening it goes through the app's external link check like any other.
 *
 * Renderer-safe: imports linkify-it (pure JavaScript) and the escaper only.
 */
import LinkifyIt from 'linkify-it';

import { escapeHtml } from './html-escape';

/** One stretch of the text; `href` when it is a link. */
export interface TextPiece {
  text: string;
  href?: string;
}

/**
 * How much link finding one message has used. Pass one budget to every call
 * for the same message, so cutting a message in pieces does not multiply it.
 */
export interface LinkBudget {
  spent: number;
}

/** Longer than any address mail carries; a longer run is not scanned. */
export const MAX_LINK_RUN_CHARS = 4096;
/** Host labels a run may chain when one is punycode, which linkify-it tries in 2^N ways. */
const MAX_PUNYCODE_LABELS = 6;
/** In units of `length * (length + 1024)`, about what scanning one run costs: under a second in all. */
export const MAX_LINK_WORK = 512 * 1024 * 1024;

const LINKED = /^(?:https?:|mailto:)/i;

/** `notes.md` and `run.sh` are file names, although md and sh are country domains. */
const FILE_NAME = /^[^/:@\s]+\.(?:md|pl|ps|py|rs|sh|so)$/i;

const linkify = new LinkifyIt({ fuzzyLink: true, fuzzyEmail: true, fuzzyIP: false }).add('ftp:', null).add('//', null);

function worthScanning(run: string): boolean {
  if (run.length > MAX_LINK_RUN_CHARS || !/[.:@/]/.test(run)) return false;
  return !/xn--/i.test(run) || run.split('.').length <= MAX_PUNYCODE_LABELS;
}

/** The text cut into plain stretches and links, in order; joined, it is the text again. */
export function linkPieces(text: string, budget: LinkBudget = { spent: 0 }): TextPiece[] {
  const pieces: TextPiece[] = [];
  let last = 0;
  // White space never belongs to a link, so run by run finds what the whole would.
  for (const found of text.matchAll(/\S+/g)) {
    const run = found[0];
    if (!worthScanning(run)) continue;
    budget.spent += run.length * (run.length + 1024);
    if (budget.spent > MAX_LINK_WORK) break;
    for (const match of linkify.match(run) ?? []) {
      if (!LINKED.test(match.url) || (!match.schema && FILE_NAME.test(match.raw))) continue;
      const start = found.index + match.index;
      if (start > last) pieces.push({ text: text.slice(last, start) });
      last = found.index + match.lastIndex;
      pieces.push({ text: text.slice(start, last), href: match.url });
    }
  }
  if (last < text.length) pieces.push({ text: text.slice(last) });
  return pieces;
}

/**
 * The text as HTML to put inside a block: every character escaped, so nothing in
 * it can become markup, line breaks as `<br>`, addresses as links.
 */
export function textToInlineHtml(text: string, budget?: LinkBudget): string {
  return linkPieces(text.replace(/\r\n?/g, '\n'), budget)
    .map(({ text: shown, href }) => (href ? `<a href="${escapeHtml(href)}">${escapeHtml(shown)}</a>` : escapeHtml(shown)))
    .join('')
    .replace(/\n/g, '<br>');
}

/** {@link textToInlineHtml} content in the block that keeps runs of spaces and breaks a long address. */
export function plainTextBlock(inlineHtml: string): string {
  return `<div style="white-space: pre-wrap; overflow-wrap: anywhere">${inlineHtml}</div>`;
}

/** The whole text as one HTML block. */
export function plainTextToHtml(text: string): string {
  return plainTextBlock(textToInlineHtml(text));
}
