/**
 * What in a plain-text reply the sender wrote, and what is the mail it answers.
 *
 * Shared by the two views that treat quoted history differently: the list hides
 * it behind "Show quoted content", and the chat hands it to its library, which
 * turns it into the bubbles it came from. Both used to give up at the first
 * quoted line: an answer written below or between the quotes, the way mailing
 * lists and many colleagues write, was not shown at all.
 */
import {
  plainTextBlock,
  textToInlineHtml,
  type LinkBudget,
} from '@sarvinbox/core/plain-text-html';

export type TextRunKind =
  /** What the sender wrote. */
  | 'own'
  /** Lines quoted with `>`. */
  | 'quoted'
  /** "On … wrote:" and the like, right above quoted lines. */
  | 'attribution'
  /** Older mail pasted below without marks, to the end of the text. */
  | 'history'
  /** "Sent from my phone". */
  | 'sent-from'
  /** A list's or a company's lines below the last quote. */
  | 'footer';

export interface TextRun {
  kind: TextRunKind;
  text: string;
}

const ATTRIBUTION = /^On .+ wrote:$/i;
/** Mail programs break a long attribution over two or three lines. */
const ATTRIBUTION_LINES = 4;
const ATTRIBUTION_CHARS = 420;
const HISTORY_RULE = /^(?:-{3,}\s*(?:Original|Forwarded) Message\s*-{3,}|Begin forwarded message:)$/i;
const HEADER_FIELD = /^\*?(?:Sent|Date|To|Cc|Subject):/i;
const SENT_FROM = /^Sent from my\b/i;
/** "-- ", "________": what mail systems put above the lines they add. */
const FOOTER_RULE = /^(?:--|[-_=*]{5,})$/;

const isQuotedLine = (line: string): boolean => line.startsWith('>');
const isBlank = (line: string): boolean => line.trim() === '';

/** How many lines from `at` on are one attribution, or 0. */
function attributionLength(lines: readonly string[], at: number): number {
  if (!/^On /i.test(lines[at]!)) return 0;
  let joined = '';
  for (let count = 1; count <= ATTRIBUTION_LINES && at + count <= lines.length; count += 1) {
    joined = `${joined} ${lines[at + count - 1]!}`.trim();
    if (joined.length > ATTRIBUTION_CHARS || isBlank(lines[at + count - 1]!)) return 0;
    if (ATTRIBUTION.test(joined)) return count;
  }
  return 0;
}

/** Outlook's pasted header block: "From: …" with another header field right below it. */
function isHeaderBlock(lines: readonly string[], at: number): boolean {
  return /^\*?From:\s*\S/i.test(lines[at]!) && lines.slice(at + 1, at + 4).some((line) => HEADER_FIELD.test(line));
}

/** The first line from `at` on that is not blank. */
function nextWritten(lines: readonly string[], at: number): string | undefined {
  for (let i = at; i < lines.length; i += 1) if (!isBlank(lines[i]!)) return lines[i];
  return undefined;
}

/** The text cut into runs, in order; their texts joined by newlines are the text again. */
export function textRunsOf(text: string): TextRun[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const runs: TextRun[] = [];
  const add = (kind: TextRunKind, from: number, to: number): void => {
    const cut = lines.slice(from, to).join('\n');
    const last = runs[runs.length - 1];
    if (last?.kind === kind) last.text += `\n${cut}`;
    else runs.push({ kind, text: cut });
  };

  let at = 0;
  while (at < lines.length) {
    const line = lines[at]!;
    if (isQuotedLine(line)) {
      add('quoted', at, at + 1);
      at += 1;
      continue;
    }
    // A mark for older mail: what follows says whether it is quoted line by line.
    const attribution = attributionLength(lines, at);
    if (attribution > 0 || HISTORY_RULE.test(line.trim()) || isHeaderBlock(lines, at)) {
      const length = Math.max(1, attribution);
      if (nextWritten(lines, at + length)?.startsWith('>')) {
        add('attribution', at, at + length);
        at += length;
        continue;
      }
      // Over several lines only quoted lines below prove it: "On Monday we met.
      // She wrote:" is a sentence.
      if (attribution <= 1) {
        add('history', at, lines.length);
        break;
      }
    }
    add(SENT_FROM.test(line) ? 'sent-from' : 'own', at, at + 1);
    at += 1;
  }

  const last = runs[runs.length - 1];
  const afterQuote = runs.some((run) => run.kind === 'quoted');
  if (last?.kind === 'own' && afterQuote && FOOTER_RULE.test((nextWritten(last.text.split('\n'), 0) ?? '').trim())) {
    last.kind = 'footer';
  }
  return runs;
}

/**
 * The text without what it quotes. Everything the sender wrote stays, also
 * below and between the quotes. When that leaves nothing to read (a mail
 * forwarded without a word), nothing is hidden.
 */
export function withoutQuotedText(text: string): { newContent: string; hasQuoted: boolean } {
  const runs = textRunsOf(text);
  const own = runs.filter((run) => run.kind === 'own').map((run) => run.text).join('\n').replace(/\s+$/, '');
  if (runs.every((run) => run.kind === 'own') || own.trim() === '') return { newContent: text, hasQuoted: false };
  // The blank lines around a quote are left with it: a paragraph break, not a hole.
  return { newContent: own.replace(/\n(?:[ \t]*\n){2,}/g, '\n\n').replace(/^\n+/, ''), hasQuoted: true };
}

/**
 * On a line of its own it begins a signature (RFC 3676). Exactly that: "--"
 * without the space is also the rule people draw between two parts of a text,
 * and nothing says which it is. Some programs take the space off the mark; the
 * signature under it is shown then, rather than half a mail hidden.
 */
const SIGNATURE_MARK = '-- ';

/** How many of the sender's `lines` are left without the signature at their end; all of them when they have none. */
function signatureStart(lines: readonly string[]): number {
  const at = lines.lastIndexOf(SIGNATURE_MARK);
  return at < 0 || lines.slice(at + 1).every(isBlank) ? lines.length : at;
}

/**
 * The text without the signature under what the sender wrote, for the "Show
 * signature" button. Quoted mail keeps its own, and stays where it is. A mail
 * that is only a signature is left as it is.
 */
export function withoutTextSignature(text: string): { newContent: string; hasSignature: boolean } {
  const parts: Array<{ isSenders: boolean; lines: string[] }> = [];
  for (const run of textRunsOf(text)) {
    const isSenders = run.kind === 'own' || run.kind === 'sent-from' || run.kind === 'footer';
    const last = parts.at(-1);
    if (last?.isSenders && isSenders) last.lines.push(...run.text.split('\n'));
    else parts.push({ isSenders, lines: run.text.split('\n') });
  }
  const left = parts.map((part) => (part.isSenders ? { ...part, lines: part.lines.slice(0, signatureStart(part.lines)) } : part));
  const hasSignature = left.some((part, index) => part.lines.length < parts[index]!.lines.length);
  const isReadable = left.some((part) => part.isSenders && part.lines.some((line) => !isBlank(line)));
  if (!hasSignature || !isReadable) return { newContent: text, hasSignature: false };
  return { newContent: left.map((part) => part.lines.join('\n')).join('\n').trimEnd(), hasSignature: true };
}

/** Quotes inside quotes are drawn this deep; deeper ones keep their marks. */
const MAX_QUOTE_DEPTH = 8;

function quotesToHtml(text: string, budget: LinkBudget, depth: number): string {
  return textRunsOf(text).map(({ kind, text: run }) => {
    // On one line, which is where the library looks for "On … wrote:".
    if (kind === 'attribution') return `${textToInlineHtml(run.replace(/\s*\n\s*/g, ' ').trim(), budget)}<br>`;
    if (kind !== 'quoted' || depth >= MAX_QUOTE_DEPTH) return `${textToInlineHtml(run, budget)}<br>`;
    const inner = run.split('\n').map((line) => line.replace(/^> ?/, '')).join('\n');
    return `<blockquote type="cite">${quotesToHtml(inner, budget, depth + 1)}</blockquote>`;
  }).join('').replace(/<br>$/, '');
}

/**
 * The text as the HTML the chat view's library reads: lines, links, and quoted
 * lines as quotes, which it can match with the messages they came from.
 *
 * The library cuts a message at "On … wrote:" and takes all below it for older
 * mail. That is right for a reply above its quote. When the answers stand below
 * or between the quotes, the introduction is left out and the quotes keep their
 * `>` marks, so the message stays whole and is the sender's.
 */
export function plainTextToChatHtml(text: string): string {
  const runs = textRunsOf(text);
  const budget: LinkBudget = { spent: 0 };
  const firstQuote = runs.findIndex((run) => run.kind === 'quoted');
  const answeredBelow = firstQuote !== -1
    && runs.some((run, index) => index > firstQuote && run.kind === 'own' && !isBlank(run.text));
  if (!answeredBelow) return plainTextBlock(quotesToHtml(text, budget, 0));
  return plainTextBlock(textToInlineHtml(runs.filter((run) => run.kind !== 'attribution').map((run) => run.text).join('\n'), budget));
}
