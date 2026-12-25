/** How far back to look: an end that is all empty markup is not worth reading. */
const MAX_STEPS = 200;
const BLANK = /[\s\u00a0\u200b]/;
const ENTITY = '&nbsp;';
/** Tags that show something themselves, so the text before them is not the end. */
const SHOWS = /^<(?:img|hr|video|audio|input|button|iframe|object|svg)\b/i;

/** The end of `text` without what draws nothing: blanks and, in HTML, tags. */
function endOfText(text: string, end: number, isHtml: boolean): number {
  let at = end;
  for (let step = 0; step < MAX_STEPS && at > 0; step += 1) {
    if (BLANK.test(text[at - 1]!)) at -= 1;
    else if (isHtml && text.endsWith(ENTITY, at)) at -= ENTITY.length;
    else if (isHtml && text[at - 1] === '>') {
      const tag = text.lastIndexOf('<', at - 1);
      if (tag < 0 || SHOWS.test(text.slice(tag, tag + 10))) return at;
      at = tag;
    } else return at;
  }
  return at;
}

/** Tags that begin or end a line. Of the rest (`<b>`, `<span>`) the line goes on. */
const BREAKS = /^<\/?(?:p|div|br|hr|h[1-6]|blockquote|pre|table|tbody|tr|ul|ol|center|address|section|article|header|footer|body|html)\b/i;
/** A place for one value: "--" in it says "none". */
const CELL = /^<(?:td|th|li|dd|dt)\b/i;

/**
 * Does a line of the HTML begin at `end`? Not in the middle of one ("Total:
 * <b>--</b>"), and not where the dashes are all there is in a table cell. The
 * tags are read backwards: past the one that begins the line, only more opening
 * ones can still lead to a cell.
 */
function beginsLine(html: string, end: number): boolean {
  let at = end;
  let begun = false;
  for (let step = 0; step < MAX_STEPS && at > 0; step += 1) {
    if (BLANK.test(html[at - 1]!)) at -= 1;
    else if (html.endsWith(ENTITY, at)) at -= ENTITY.length;
    else {
      const tag = html[at - 1] === '>' ? html.lastIndexOf('<', at - 1) : -1;
      // Text, or a ">" that somebody wrote.
      if (tag < 0 || html.slice(tag, at - 1).includes('>')) return begun;
      const name = html.slice(tag, tag + 14);
      if (CELL.test(name)) return false;
      if (BREAKS.test(name)) {
        begun = true;
        if (name[1] === '/' || /^<[bh]r\b/i.test(name)) return true;
      } else if (SHOWS.test(name)) return begun;
      at = tag;
    }
  }
  return begun;
}

/**
 * A body without a last line that is only "--": the mark that begins a
 * signature, with no signature after it. It is not something the sender wrote
 * to be read.
 */
export function withoutLoneDelimiter(body: string, isHtml: boolean): string {
  const end = endOfText(body, body.length, isHtml);
  if (!body.endsWith('--', end)) return body;
  let start = end - 2;
  while (start > 0 && /[ \t\u00a0]/.test(body[start - 1]!)) start -= 1;
  const alone = isHtml ? beginsLine(body, start) : start === 0 || body[start - 1] === '\n';
  // A comment ends in "-->", and a mail that says nothing else keeps its "--".
  if (!alone || endOfText(body, start, isHtml) === 0) return body;
  return body.slice(0, start) + body.slice(end);
}
