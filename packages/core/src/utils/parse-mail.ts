/**
 * The ONE way the app parses a message's MIME source: `simpleParser`'s result,
 * with the HTML-to-text conversion done in linear time.
 *
 * WHY. mailparser converts an HTML part to `text` itself, with `html-to-text`
 * and no options, whenever a message has no text/plain alternative for it (an
 * HTML-only message, or an HTML part beside a text part outside
 * multipart/alternative: an HTML message quoted inline in a bounce, for one).
 * `html-to-text` reads the HTML with `htmlparser2`, whose stack of open
 * elements costs as much per tag as the document is deep: a body that opens
 * elements and never closes them, or follows them with end tags that close
 * nothing, costs the square of its length. Any sender can send one, and every
 * incoming body is parsed: about 1.5 MB of it held ingest for seconds on the
 * main process, and past that `html-to-text` overflowed its stack, mailparser
 * gave up on the whole message, and the raw MIME source was stored as the
 * body.
 *
 * HOW. The parse runs with `skipHtmlToText`, so mailparser itself never reads
 * HTML. Where it would have converted an HTML part, `textOfHtmlPart` does
 * (html-text.ts), with mailparser's own settings, on `htmlForTextConversion` of it:
 * `normalizeHtmlStructure` (`@sarv-in/mailguard/html`) drops end tags that
 * close nothing and flattens nesting past 512 levels, every other byte as
 * written, and a body whose nesting would still make html-to-text's own
 * formatting multiply it (hundreds of nested links or blockquotes) is
 * flattened further. `htmlparser2` reads the result in linear time, and for
 * ordinary mail it sends the same events as for the part as written, so
 * `text` is exactly what `simpleParser` gave (test/unit/utils/parse-mail.test.ts
 * pins it, field by field, against `simpleParser` itself). Two differences are
 * meant, both words the reader sees and `simpleParser` dropped: those outside the
 * `<body>` of a page, such as an answer above a quoted whole page, and those after
 * a comment that a browser ends earlier, or in a CDATA section that a drawing shows
 * (browser-markup.ts). The HTML, the attachments and everything else come from the
 * part as written, with one difference meant there too: a "cid:…" in the words of a
 * message with pictures stays words ({@link withoutPictureRefsInWords}).
 *
 * Why not `simpleParser` plus a conversion of `parsed.html` afterwards: only
 * an HTML-only message's `parsed.html` is the part that was converted. Beside
 * a text part, mailparser joins every part into one `text` and one `html`, so
 * a conversion afterwards cannot put the text back where it belonged. The
 * text has to be there where mailparser wants it, per part, so this module
 * drives `MailParser` (mailparser's documented streaming class) the way
 * `simpleParser` does, and replaces its `getTextContent` for the one message.
 *
 * TABLES are the other difference that is meant, in `text` and `textAsHtml`:
 * `simpleParser` writes the cells of a table, and its rows, with nothing between
 * them but the space the sender happened to leave between the tags ("ItemPriceLamp12"
 * for a minified receipt). Here rows are lines and cells a space apart
 * (`tableSelectors`, html-text.ts); the words and their order are the same.
 *
 * Coupled to mailparser 3.9.36's `lib/mail-parser.js` (`getTextContent`, the
 * part tree and `linkifyWork`) and `lib/simple-parser.js`, whose steps
 * {@link parseMail} repeats. A mailparser release that changes either is
 * caught by the tests: the identity corpus compares every field with
 * `simpleParser`'s, and the hostile bodies must still convert, with their
 * words, in linear work. If the replacement stops being called, mailparser
 * converts nothing (`skipHtmlToText` stays on), so the failure is missing
 * text, never the quadratic parse back.
 */
import { BoundedParser } from '@sarv-in/mailguard/html';
import { MailParser, type Attachment, type MailParserOptions, type ParsedMail } from 'mailparser';

import { cidsReferencedIn, isFilePart, listedPartName } from './attachment-parts';
import { hasNothingToRead } from './empty-body';
import { textOfHtmlPart } from './html-text';
import { SIMPLE_PARSER_OPTIONS } from './mail-parse';

/** A part as mailparser's tree holds it: the fields read here. */
interface MailPart {
  contentType?: string;
  /** The decoded content of a text/plain or text/html part. */
  textContent?: string;
  root?: boolean;
  /** Always set, empty for a leaf. */
  children: MailPart[];
}

/** What `getTextContent` returns, and mailparser pushes as its `text` data. */
interface TextContent {
  type: 'text';
  html?: string;
  text?: string;
  textAsHtml?: string;
}

/** The parts of mailparser's `MailParser` this module reads or replaces. */
interface MailParserInternals {
  options: MailParserOptions;
  tree: MailPart | false;
  /** Whether the message has a text/plain (or delivery-status) part. */
  hasText: boolean;
  /** Whether it has an HTML part, and so `html` to put together. */
  hasHtml: boolean;
  /** Linkify work spent on this message's text parts, against a per-message budget. */
  linkifyWork: number;
  html: string | false;
  headerLines: ParsedMail['headerLines'];
  getTextContent(): TextContent;
  updateImageLinks(
    replace: (attachment: Attachment, done: (error: unknown, url?: string) => void) => void,
    done: (error: unknown, html: string | false) => void,
  ): void;
}

/** The headers `simpleParser` copies onto the result, under their camel-cased names. */
const COPIED_HEADERS = [
  ['subject', 'subject'],
  ['references', 'references'],
  ['date', 'date'],
  ['to', 'to'],
  ['from', 'from'],
  ['cc', 'cc'],
  ['bcc', 'bcc'],
  ['message-id', 'messageId'],
  ['in-reply-to', 'inReplyTo'],
  ['reply-to', 'replyTo'],
] as const;

const TEXT_KEYS = ['text', 'html', 'textAsHtml'] as const;

/** Every part in the tree, depth first, with whether it sits inside multipart/alternative. */
function walkParts(tree: MailPart | false, visit: (part: MailPart, inAlternative: boolean) => void): void {
  const walk = (part: MailPart, inAlternative: boolean): void => {
    visit(part, inAlternative);
    const childrenInAlternative = inAlternative || part.contentType === 'multipart/alternative';
    for (const child of part.children) walk(child, childrenInAlternative);
  };
  if (tree) walk(tree, false);
}

/**
 * The HTML parts of this message that mailparser converts to text: its own test,
 * from `getTextContent`. Were mailparser to convert a part this misses, that part's
 * text would be missing (`skipHtmlToText`), not read the slow way.
 */
function convertedParts(tree: MailPart | false, hasText: boolean): MailPart[] {
  const parts: MailPart[] = [];
  walkParts(tree, (part, inAlternative) => {
    if (part.contentType !== 'text/html' || !part.textContent) return;
    if ((!inAlternative && hasText) || (part.root === true && !hasText)) parts.push(part);
  });
  return parts;
}

/**
 * Put `part`'s text in place of its HTML, as the text part mailparser then takes it
 * for. Two are left to mailparser: a part it refuses as too long without reading it,
 * and one with no text at all, which has to stay a part (mailparser skips an empty
 * one, and the message would have no `text`): one space of HTML converts to ''.
 */
function convert(part: MailPart, maxLength: number | undefined): void {
  const html = part.textContent as string;
  if (typeof maxLength === 'number' && html.length > maxLength) return;
  const text = textOfHtmlPart(html);
  if (text) part.contentType = 'text/plain';
  part.textContent = text || ' ';
}

/**
 * `getTextContent` for one parser: mailparser's own, twice when the message
 * has HTML to convert. First as written with nothing converted, for the HTML
 * and as the whole answer when nothing is converted; then with the text of
 * every such part in its place, for `text` and `textAsHtml` only. No HTML is put
 * together that second time, so no link is looked for in text nobody gets, and
 * the budget for links is there for `textAsHtml` alone: in a mail with dozens of
 * addresses of thousands of characters it has them all, where `simpleParser` stopped.
 */
function linearTextContent(parser: MailParserInternals, own: () => TextContent): TextContent {
  const { linkifyWork, hasHtml } = parser;
  const asWritten = own();
  const parts = convertedParts(parser.tree, parser.hasText).map((part) => ({ part, written: { ...part } }));
  if (parts.length === 0) return asWritten;

  let converted: TextContent;
  try {
    for (const { part } of parts) convert(part, parser.options.maxHtmlLengthToParse);
    parser.linkifyWork = linkifyWork;
    parser.hasHtml = false;
    parser.options.skipHtmlToText = false;
    converted = own();
  } finally {
    parser.options.skipHtmlToText = true;
    parser.hasHtml = hasHtml;
    for (const { part, written } of parts) Object.assign(part, written);
  }
  // The HTML as written, for the result and for `updateImageLinks`, which reads
  // it from the parser. There is some: a part converted is an HTML part.
  const html = asWritten.html as string;
  parser.html = html;
  return { ...converted, html };
}

/** Elements whose content is no words of the message. A style's `url(cid:…)` is a real reference. */
const NOT_WORDS: ReadonlySet<string> = new Set(['style', 'script']);

/**
 * `html` with the colon of every "cid:" in its WORDS written as `&#58;`: it reads
 * the same and nothing takes it for a picture any more.
 *
 * mailparser puts a picture in place of every `cid:<id>` it finds in the HTML,
 * words included. A mail that wrote about its picture ("see cid:logo@shop") showed
 * thousands of characters of picture data instead of those words, and the picture
 * itself was not listed as a file, because the page seemed to draw it. References
 * in tags and styles are kept as written. One linear read, of the HTML as written: a
 * "cid:" in the words after one of the marks of browser-markup.ts is not found.
 */
function withoutPictureRefsInWords(html: string): string {
  if (!/\bcid:/i.test(html)) return html;
  const kept: string[] = [];
  let from = 0;
  let notWords = 0;
  const parser: BoundedParser = new BoundedParser({
    onopentag(name) {
      if (NOT_WORDS.has(name)) notWords += 1;
    },
    onclosetag(name) {
      if (NOT_WORDS.has(name)) notWords -= 1;
    },
    ontext(text) {
      if (notWords > 0 || !/\bcid:/i.test(text)) return;
      // The parser reports where a text ends. A decoded entity is one character, never a "cid:".
      const end = parser.endIndex + 1;
      kept.push(html.slice(from, end - text.length), text.replace(/\b(cid):/gi, '$1&#58;'));
      from = end;
    },
  });
  parser.end(html);
  return from === 0 ? html : kept.join('') + html.slice(from);
}

/** What each parsed message's HTML referred to, kept beside the result so its fields stay `simpleParser`'s. */
const cidsOf = new WeakMap<object, ReadonlySet<string>>();
const NO_CIDS: ReadonlySet<string> = new Set();

/**
 * The files the reader lists for a parsed message, in message order, each under
 * the name it is listed and asked for by. What the page draws is left out
 * (`isFilePart`), judged by the Content-IDs its HTML referred to as it was
 * written: `parsed.html` cannot say, because the references in it are already
 * replaced by the pictures.
 */
export function messageFiles(parsed: ParsedMail): Array<{ part: Attachment; name: string; contentType: string }> {
  let shown: boolean | undefined;
  const page = {
    // Read only when a part's place depends on it: it may take the whole page.
    get shown(): boolean {
      return (shown ??= Boolean(parsed.html) && !hasNothingToRead('', parsed.html || ''));
    },
    cids: cidsOf.get(parsed) ?? NO_CIDS,
  };
  return (parsed.attachments || [])
    .filter((part) => isFilePart(part, page))
    .map((part) => ({ part, name: listedPartName(part), contentType: part.contentType || 'application/octet-stream' }));
}

/**
 * Parse a message's source as `simpleParser(source, SIMPLE_PARSER_OPTIONS)`
 * would, field for field, with every HTML-to-text conversion in linear time
 * and nothing a reader sees left out of `text`.
 * Every parse of mail in the app goes through here; a source guard
 * (test/unit/utils/mail-parse-guard.test.ts) fails on a direct `simpleParser`.
 *
 * Fails as `simpleParser` does: throws for a missing source, and rejects on a
 * malformed one and on an HTML part longer than {@link SIMPLE_PARSER_OPTIONS}'
 * cap that would be converted.
 */
export function parseMail(source: Buffer | string): Promise<ParsedMail> {
  if (source === null || source === undefined) throw new TypeError('Input cannot be null or undefined.');
  return new Promise<ParsedMail>((resolve, reject) => {
    // mailparser may emit an error and still end: the first outcome wins.
    let settled = false;
    const settle = (error: unknown, mail?: ParsedMail): void => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(mail as ParsedMail);
    };

    const parser = new MailParser({ ...SIMPLE_PARSER_OPTIONS, skipHtmlToText: true });
    const internals = parser as unknown as MailParserInternals;
    const own = internals.getTextContent.bind(parser);
    internals.getTextContent = () => linearTextContent(internals, own);

    const mail: Record<string, unknown> & { attachments: Attachment[] } = { attachments: [] };

    parser.on('error', (error: unknown) => settle(error));
    parser.on('headers', (headers: ParsedMail['headers']) => {
      mail.headers = headers;
      mail.headerLines = internals.headerLines;
    });

    let reading = false;
    const read = (): void => {
      reading = true;
      const data = parser.read() as (TextContent & Record<string, unknown>) | (Attachment & {
        type: 'attachment';
        content: NodeJS.ReadableStream | Buffer;
        release: () => void;
      }) | null;
      if (data === null) {
        reading = false;
        return;
      }
      if (data.type === 'attachment') {
        mail.attachments.push(data as Attachment);
        const stream = data.content as NodeJS.ReadableStream;
        const chunks: Buffer[] = [];
        let length = 0;
        stream.on('readable', () => {
          let chunk: Buffer | null;
          while ((chunk = stream.read() as Buffer | null) !== null) {
            chunks.push(chunk);
            length += chunk.length;
          }
        });
        stream.on('end', () => {
          data.content = Buffer.concat(chunks, length);
          data.release();
          read();
        });
        return;
      }
      if (data.type === 'text') for (const key of TEXT_KEYS) if (key in data) mail[key] = data[key];
      read();
    };
    parser.on('readable', () => {
      if (!reading) read();
    });

    parser.on('end', () => {
      const headers = mail.headers as ParsedMail['headers'] | undefined;
      for (const [name, key] of COPIED_HEADERS) {
        if (headers && headers.has(name)) mail[key] = headers.get(name);
      }
      if (internals.html && mail.attachments.some((attachment) => attachment.cid)) {
        internals.html = withoutPictureRefsInWords(internals.html);
        cidsOf.set(mail, cidsReferencedIn(internals.html));
      }
      internals.updateImageLinks(
        (attachment, done) => done(false, `data:${attachment.contentType};base64,${attachment.content.toString('base64')}`),
        (error, html) => {
          if (error) {
            settle(error);
            return;
          }
          mail.html = html;
          settle(null, mail as unknown as ParsedMail);
        },
      );
    });

    parser.end(typeof source === 'string' ? Buffer.from(source) : source);
  });
}
