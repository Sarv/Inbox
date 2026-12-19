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
 * HTML. Where it would have converted an HTML part, mailparser's own
 * conversion runs again on `htmlForTextConversion` of that part (html-text.ts):
 * `normalizeHtmlStructure` (`@sarv-in/mailguard/html`) drops end tags that
 * close nothing and flattens nesting past 512 levels, every other byte as
 * written, and a body whose nesting would still make html-to-text's own
 * formatting multiply it (hundreds of nested links or blockquotes) is
 * flattened further. `htmlparser2` reads the result in linear time, and for
 * ordinary mail it sends the same events as for the part as written, so
 * `text` is exactly what `simpleParser` gave (test/unit/utils/parse-mail.test.ts
 * pins it, field by field, against `simpleParser` itself). The HTML, the
 * attachments and everything else come from the part as written.
 *
 * Why not `simpleParser` plus a conversion of `parsed.html` afterwards: only
 * an HTML-only message's `parsed.html` is the part that was converted. Beside
 * a text part, mailparser joins every part into one `text` and one `html`, so
 * a conversion afterwards cannot put the text back where it belonged. The
 * conversion has to happen where mailparser does it, per part, so this module
 * drives `MailParser` (mailparser's documented streaming class) the way
 * `simpleParser` does, and replaces its `getTextContent` for the one message.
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
import { MailParser, type Attachment, type MailParserOptions, type ParsedMail } from 'mailparser';

import { htmlForTextConversion } from './html-text';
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
 * Whether mailparser converts any HTML part of this message to text: its own
 * test, from `getTextContent`. Only decides whether the second pass below is
 * needed. Were mailparser to convert a part this misses, that part's text
 * would be missing (`skipHtmlToText`), not read the slow way.
 */
function convertsHtml(tree: MailPart | false, hasText: boolean): boolean {
  let converts = false;
  walkParts(tree, (part, inAlternative) => {
    if (part.contentType !== 'text/html' || !part.textContent) return;
    if ((!inAlternative && hasText) || (part.root === true && !hasText)) converts = true;
  });
  return converts;
}

/**
 * The HTML a part is converted from: `htmlForTextConversion` of the part
 * (normalised, and flattened when its nesting would make the converter's own
 * formatting multiply it), unless mailparser refuses the part as too long
 * without reading it (kept, so it refuses it exactly as before). A part of
 * nothing but end tags that close nothing normalises to '', which mailparser
 * would skip as an empty part; it is kept as written, where every one of
 * those tags meets an empty stack and costs one step.
 */
function convertibleHtml(written: string, maxLength: number | undefined): string {
  if (typeof maxLength === 'number' && written.length > maxLength) return written;
  return htmlForTextConversion(written) || written;
}

/**
 * `getTextContent` for one parser: mailparser's own, twice when the message
 * has HTML to convert. First as written with nothing converted, for the HTML
 * and as the whole answer when nothing is converted; then with every HTML part
 * normalised and conversion on, for `text` and `textAsHtml` only.
 */
function linearTextContent(parser: MailParserInternals, own: () => TextContent): TextContent {
  const linkifyWork = parser.linkifyWork;
  const asWritten = own();
  if (!convertsHtml(parser.tree, parser.hasText)) return asWritten;

  const parts: Array<{ part: MailPart; written: string }> = [];
  walkParts(parser.tree, (part) => {
    if (part.contentType === 'text/html' && part.textContent) parts.push({ part, written: part.textContent });
  });
  let converted: TextContent;
  try {
    for (const entry of parts) {
      entry.part.textContent = convertibleHtml(entry.written, parser.options.maxHtmlLengthToParse);
    }
    // The second pass spends the linkify budget as the only pass would have.
    parser.linkifyWork = linkifyWork;
    parser.options.skipHtmlToText = false;
    converted = own();
  } finally {
    parser.options.skipHtmlToText = true;
    for (const { part, written } of parts) part.textContent = written;
  }
  // The HTML as written, for the result and for `updateImageLinks`, which reads
  // it from the parser. There is some: a part converted is an HTML part.
  const html = asWritten.html as string;
  parser.html = html;
  return { ...converted, html };
}

/**
 * Parse a message's source as `simpleParser(source, SIMPLE_PARSER_OPTIONS)`
 * would, field for field, with every HTML-to-text conversion in linear time.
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
