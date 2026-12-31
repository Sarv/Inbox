import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { MailParser, simpleParser } from 'mailparser';
import { describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../src/test-support/heavy-test-timeout';
import {
  HTML_MAIL_CORPUS,
  NON_HTML_MESSAGES,
  htmlOnlyMessage,
  multipartMessages,
  randomHtmlBodies,
  replyChainHtml,
} from '../../../src/test-support/html-mail-corpus';
import { measureParserStackWork } from '../../../src/test-support/parser-stack-work';
import { hasTable, spacedCells, tableTextProblem } from '../../../src/test-support/table-words';
import { OVERLOADED_CONVERSION_DEPTH } from '../../../src/utils/html-text';
import { MAX_HTML_PARSE_BYTES, SIMPLE_PARSER_OPTIONS } from '../../../src/utils/mail-parse';
import { messageFiles, parseMail } from '../../../src/utils/parse-mail';

// parseMail is every parse of a message's source in the app: ingest's body
// parse and its charset repair, the attachment download fallback, the MIME
// parser and the PGP reader. Two promises, both pinned here:
//   1. For every message, it returns exactly what simpleParser returned, field
//      by field, but for the differences that are meant, each with its tests here:
//      the words outside a page's body, a Content-ID in the words, and the text of
//      tables. There is no backfill: clean_body, the snippet and search text are
//      derived from `text` once, at ingest, and a changed `text` splits old mail
//      from new for good.
//   2. A body built to make htmlparser2's stack quadratic (elements never
//      closed, end tags that close nothing) is read in linear work, and its
//      words still reach `text`.

/** simpleParser as every call site used to call it: the reference. */
const reference = (source: Buffer | string) => simpleParser(source, SIMPLE_PARSER_OPTIONS);

const PGP_FIXTURES = ['gpg-signed.eml', 'gpg-encrypted-signed.eml'].map((name) =>
  readFileSync(join(__dirname, '../pgp/fixtures', name)));

/** Every shape of message around one HTML body. */
const messagesOf = (html: string): Array<[string, Buffer]> => [['html-only', htmlOnlyMessage(html)], ...multipartMessages(html)];

/** Every message of the identity corpus, named for the failure message. Those with a table: {@link tableCorpus}. */
function identityCorpus(): Array<[string, Buffer]> {
  const messages: Array<[string, Buffer]> = [...NON_HTML_MESSAGES];
  PGP_FIXTURES.forEach((source, index) => messages.push([`pgp fixture ${index}`, source]));
  HTML_MAIL_CORPUS.forEach((html, index) => {
    if (hasTable(html)) return;
    for (const [shape, source] of messagesOf(html)) messages.push([`${shape} #${index}`, source]);
  });
  // The encodings a body arrives in: the HTML is decoded before it is read.
  messages.push(['html-only, base64', htmlOnlyMessage(HTML_MAIL_CORPUS[30] as string, 'base64')]);
  messages.push(['html-only, quoted-printable', htmlOnlyMessage(HTML_MAIL_CORPUS[8] as string, 'quoted-printable')]);
  return messages;
}

/** Every message around a body with a table, and the same one with space between its cells. */
const tableCorpus = (): Array<[string, Buffer, Buffer]> => HTML_MAIL_CORPUS.flatMap((html, index) => {
  if (!hasTable(html)) return [];
  const spaced = messagesOf(spacedCells(html));
  return messagesOf(html).map(([shape, source], at): [string, Buffer, Buffer] => [`${shape} #${index}`, source, (spaced[at] as [string, Buffer])[1]]);
});

/** A message with tables: every field simpleParser's but the text, and in that only gaps are added. */
async function expectOnlyGapsAdded(source: Buffer, spaced: Buffer): Promise<void> {
  const { text, textAsHtml, ...rest } = await parseMail(source);
  const { text: before, textAsHtml: beforeAsHtml, ...theirs } = await reference(source);
  expect(rest).toStrictEqual(theirs);
  expect(tableTextProblem(text ?? '', before ?? '', (await reference(spaced)).text ?? '')).toBeNull();
  expect([typeof text, typeof textAsHtml]).toEqual([typeof before, typeof beforeAsHtml]);
}

// Heavy by design (whole bodies, corpora, builds): the CI time limit, see heavy-test-timeout.ts.
describe('parseMail — ordinary mail parses exactly as simpleParser parsed it', { timeout: heavyTestTimeout(1_900) }, () => {
  // THE identity: every field (text, html, textAsHtml, attachments with their
  // bytes and checksums, headers, addresses) equal to simpleParser's, keys
  // present or absent alike. Breaks if the linear conversion changes one
  // character of anyone's text, if the HTML or an attachment is taken from
  // the normalised copy, or if a mailparser upgrade changes simpleParser in a
  // way parseMail does not follow.
  it.each(identityCorpus())('%s', async (_name, source) => {
    const ours = await parseMail(source);
    const theirs = await reference(source);
    expect(ours).toStrictEqual(theirs);
  });

  // The shapes nobody wrote down: random markup with tags closed, closed
  // twice and closed when never opened, as an HTML-only message and beside a
  // text part. Breaks if normalising changes how html-to-text reads any of it.
  it('parses 300 random bodies exactly as simpleParser did', async () => {
    const mismatches: string[] = [];
    for (const html of randomHtmlBodies(300).map((body) => body.replace(/<\/?(?:table|tr|td)>/g, ''))) {
      for (const source of [htmlOnlyMessage(html), (multipartMessages(html)[1] as [string, Buffer])[1]]) {
        const ours = await parseMail(source);
        const theirs = await reference(source);
        if (ours.text !== theirs.text || ours.html !== theirs.html || ours.textAsHtml !== theirs.textAsHtml) mismatches.push(html);
      }
    }
    expect(mismatches).toEqual([]);
  });

  // Breaks if the corpus stops exercising the conversion it exists to pin:
  // the HTML-only and text-beside-HTML shapes must really put the HTML's
  // words into `text` (simpleParser's own behaviour, which parseMail repeats).
  it('really converts HTML in the shapes mailparser converts', async () => {
    const html = '<p>converted <b>words</b></p>';
    expect((await parseMail(htmlOnlyMessage(html))).text).toBe('converted words');
    const [, mixed] = multipartMessages(html)[1] as [string, Buffer];
    expect((await parseMail(mixed)).text).toContain('converted words');
    const [, bounce] = multipartMessages(html)[3] as [string, Buffer];
    expect((await parseMail(bounce)).text).toContain('converted words');
    const [, alternative] = multipartMessages(html)[0] as [string, Buffer];
    expect((await parseMail(alternative)).text).not.toContain('converted');
  });

  // Breaks if the text of a table loses, repeats or reorders a word, joins two that
  // stood apart, or leaves two cells or rows joined; or if converting a part ourselves
  // changes anything else of the message, in any shape a table arrives in.
  it.each(tableCorpus())('but for the gaps in its tables: %s', async (_name, source, spaced) => {
    await expectOnlyGapsAdded(source, spaced);
  });

  // The same for tables nobody wrote down: cells never closed, outside a row, in a
  // list, closed twice.
  it('parses 300 random bodies with tables as simpleParser did, but for the gaps', async () => {
    for (const html of randomHtmlBodies(300)) await expectOnlyGapsAdded(htmlOnlyMessage(html), htmlOnlyMessage(spacedCells(html)));
  });

  // Breaks if the guard against multiplying nesting (htmlForTextConversion)
  // starts flattening ordinary mail: a long, large thread, a blockquote per
  // reply, still parses as simpleParser parsed it, but for the gaps in its tables.
  it('parses a 2.6 MB, 56-reply thread as simpleParser did', async () => {
    const html = replyChainHtml(56, 24_000);
    await expectOnlyGapsAdded(htmlOnlyMessage(html), htmlOnlyMessage(spacedCells(html)));
  });

  // Breaks if a string source (the MIME parser takes one) parses differently
  // from the same bytes as a Buffer.
  it('parses a string source as simpleParser does', async () => {
    const source = htmlOnlyMessage('<p>from a string</p>').toString('utf8');
    expect(await parseMail(source)).toStrictEqual(await reference(source));
  });

  // Idempotent re-run: the parse restores what it swaps in, so the same
  // source parses the same way twice, and parses running at once (the sync
  // pool parses several messages together) do not share any state.
  it('parses the same source the same way again, and in parallel', async () => {
    const sources = HTML_MAIL_CORPUS.slice(0, 12).map((html) => htmlOnlyMessage(`${html}</b></span>`));
    const first = await Promise.all(sources.map((source) => parseMail(source)));
    const second = await Promise.all(sources.map((source) => parseMail(source)));
    expect(second).toStrictEqual(first);
    for (const [index, source] of sources.entries()) {
      expect(first[index]).toStrictEqual(await reference(source));
    }
  });
});

// One place where `text` is not simpleParser's, on purpose: its converter reads the
// first <body> it finds and nothing else, and here that is the quoted one.
describe('parseMail — an answer above a quoted whole page', () => {
  const quoted = '<blockquote><html><head><title>Old title</title></head><body><p>Your old question text</p></body></html></blockquote>';
  const html = `<div>Yes, I accept the zebra price.</div>${quoted}`;

  // Breaks (LT-040): such a mail shows the reader's own old words in the list, search
  // does not find the answer, and the AI sorts and answers it without having read it.
  it('is in the text of an HTML-only mail, above the quote', async () => {
    const source = htmlOnlyMessage(html);
    expect((await reference(source)).text).not.toContain('zebra');
    const parsed = await parseMail(source);
    expect(parsed.text).toBe('Yes, I accept the zebra price.\n\n> Your old question text');
    expect(parsed.html).toBe(`${html}\n`);
  });

  // Breaks: the same for the HTML part of a bounce, or of a mail with a text part beside it.
  it('is in the text of an HTML part beside a text part', async () => {
    const [, bounce] = multipartMessages(html)[3] as [string, Buffer];
    expect((await parseMail(bounce)).text).toContain('Yes, I accept the zebra price.\n\n> Your old question text');
  });
});

describe('parseMail — words after a comment that a browser ends earlier', () => {
  const html = '<p>Pay today <![CDATA[ x > but only if the goods arrived. ]]> Thanks</p>';

  // Breaks: the preview, search and the Inbox Agent say "Pay today Thanks" of a mail that shows more.
  it('are in the text, and the HTML stays as the sender wrote it', async () => {
    const source = htmlOnlyMessage(html);
    expect((await reference(source)).text).toBe('Pay today Thanks');
    const parsed = await parseMail(source);
    expect(parsed.text).toBe('Pay today but only if the goods arrived. ]]> Thanks');
    expect(parsed.html).toBe(`${html}\n`);
  });

  // Breaks: a mail whose first words are such a mark is stored as a mail with nothing in it.
  it('are read in a mail that is one CDATA section, or a drawing with one', async () => {
    expect((await parseMail(htmlOnlyMessage('<![CDATA[<p>Hello Asha</p>]]>'))).text).toContain('Hello Asha');
    expect((await parseMail(htmlOnlyMessage('<svg><text><![CDATA[raw]]></text><desc><b>html</b></desc></svg>'))).text).toBe('rawhtml');
  });
});

// The other place `text` is not simpleParser's, on purpose: it writes the cells and rows
// of a table with nothing between them but the space the sender left between the tags.
describe('parseMail — the text of a table', () => {
  const table = '<table><tr><th>Item</th><th>Price</th></tr><tr><td>Lamp &amp; shade</td><td>12</td></tr></table>';

  // Breaks: the preview of a receipt reads "ItemPriceLamp & shade12", a search for "Lamp"
  // does not find it, and the AI reads joined words.
  it('has a line for each row and its cells apart, in an HTML-only mail', async () => {
    const source = htmlOnlyMessage(table);
    expect((await reference(source)).text).toBe('ItemPriceLamp & shade12');
    const parsed = await parseMail(source);
    expect(parsed.text).toBe('Item Price\nLamp & shade 12');
    expect(parsed.textAsHtml).toBe('<p>Item Price<br/>Lamp &amp; shade 12</p>');
    // The page itself is as it was written.
    expect(parsed.html).toBe(`${table}\n`);
  });

  // Breaks: the text of such a part is missing, stands in the wrong place or is there twice.
  it('stands where the part stood, between two text parts', async () => {
    const [, mixed] = multipartMessages(table)[1] as [string, Buffer];
    const { text } = await parseMail(mixed);
    expect(text).toMatch(/^A text part first, see https:\/\/example\.com\/a\n+Item Price\nLamp & shade 12\n+and a text part last\n*$/);
  });

  // Breaks: a mail laid out with nothing but distance has no `text` at all, where
  // simpleParser gave one, or the addresses of its pictures and links are lost.
  it('is empty for a table that says nothing, and has the addresses simpleParser wrote', async () => {
    expect((await parseMail(htmlOnlyMessage('<table><tr><td>&nbsp;</td><td><br></td></tr></table>'))).text).toBe('');
    const picture = '<table><tr><td><img src="https://x.example/a.png"></td><td><a href="https://x.example/b"></a></td><td><img></td></tr></table>';
    expect((await parseMail(htmlOnlyMessage(picture))).text).toBe('[https://x.example/a.png] https://x.example/b');
  });

  // Breaks: the text step, which runs twice, spends the message's budget for links twice,
  // and the links of `textAsHtml` stop half way. simpleParser's own stop earlier still.
  it('leaves the links of a text part beside it as they were, however long they are', async () => {
    const address = `https://x.example/${'a'.repeat(4000)}`;
    const source = Buffer.from([
      'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=B', '', '--B', 'Content-Type: text/plain', '',
      Array.from({ length: 30 }, () => address).join('\r\n\r\n'), '--B', 'Content-Type: text/html', '', table, '--B--', '',
    ].join('\r\n'));
    const links = (html: string | false | undefined): number => (html || '').split('<a href').length - 1;
    const [parsed, theirs] = [await parseMail(source), await reference(source)];
    expect(parsed.html).toBe(theirs.html);
    expect([links(parsed.html), links(parsed.textAsHtml)]).toEqual([30, 30]);
    expect(links(theirs.textAsHtml)).toBeLessThan(30);
  });

  // Breaks: a sender's one huge row of cells, or tables in tables, hold up every sync.
  it('is read in linear work', async () => {
    const body = (n: number): string => `<table><tr>${'<td><p>word</p>'.repeat(n)}`;
    const once = await measureParserStackWork(() => parseMail(htmlOnlyMessage(body(4000))));
    let text: string | undefined;
    const twice = await measureParserStackWork(async () => {
      ({ text } = await parseMail(htmlOnlyMessage(body(8000))));
    });
    expect(twice.entries).toBeLessThanOrEqual(2.2 * once.entries);
    expect(text?.match(/\bword\b/g)).toHaveLength(8000);
  });
});

// The one place `html` is not simpleParser's, on purpose: it puts a picture in place of
// every "cid:<id>" in the HTML, the words a person reads included.
describe('parseMail — a Content-ID in the words of a message', () => {
  const PICTURE = 'data:image/png;base64,iVBORw0K';
  const withPicture = (html: string, headers = ['Content-ID: <a@x>']): Buffer => Buffer.from([
    'From: a@x.example', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=B', '',
    '--B', 'Content-Type: text/html', '', html,
    '--B', 'Content-Type: image/png; name=a.png', 'Content-Disposition: inline; filename=a.png', 'Content-Transfer-Encoding: base64', ...headers, '', 'iVBORw0K', '--B--', '',
  ].join('\r\n'));
  const files = async (source: Buffer) => messageFiles(await parseMail(source)).map((file) => file.name);

  // Breaks: those words turn into picture data; or a letter beside them is lost.
  it.each([
    ['in a paragraph', '<p>see cid:a@x, or CID:a@x</p>', '<p>see cid&#58;a@x, or CID&#58;a@x</p>'],
    ['after an entity and a stray bracket', '<p>&lt;img&gt; &amp;cid:a@x 1 < 2 cid:a@x</p >cid:a@x', '<p>&lt;img&gt; &amp;cid&#58;a@x 1 < 2 cid&#58;a@x</p >cid&#58;a@x'],
    ['twice, and at the end', 'cid:a@x cid:a@x', 'cid&#58;a@x cid&#58;a@x'],
    ['after a style sheet', '<style>p{color:red}</style>cid:a@x', '<style>p{color:red}</style>cid&#58;a@x'],
  ])('stays words %s, and the picture is a file', async (_where, html, expected) => {
    expect((await parseMail(withPicture(html))).html).toBe(expected);
    expect(await files(withPicture(html))).toEqual(['a.png']);
  });

  // Breaks: a picture the page draws is blank, or is listed a second time as a file,
  // because its reference is taken for words.
  it.each([
    ['an image', '<img src="cid:a@x">', `<img src="${PICTURE}">`],
    ['an unclosed image', '<p><img src="cid:a@x" alt="cid"', `<p><img src="${PICTURE}" alt="cid"`],
    ['a style attribute', '<td style="background:url(\'cid:a@x\')">x</td>', `<td style="background:url('${PICTURE}')">x</td>`],
    ['a style sheet', '<style>td{background:url("cid:a@x")}</style><td>x</td>', `<style>td{background:url("${PICTURE}")}</style><td>x</td>`],
    ['Outlook\'s comment', '<!--[if mso]><v:fill src="cid:a@x"/><![endif]-->x', `<!--[if mso]><v:fill src="${PICTURE}"/><![endif]-->x`],
    ['an image beside its words', '<img src="cid:a@x">cid:a@x', `<img src="${PICTURE}">cid&#58;a@x`],
  ])('is drawn in %s', async (_where, html, expected) => {
    expect((await parseMail(withPicture(html))).html).toBe(expected);
    expect(await files(withPicture(html))).toEqual([]);
  });

  // Breaks: a mail without such a picture no longer keeps its HTML as written.
  it('changes nothing in a message whose parts have no Content-ID', async () => {
    const source = withPicture('<p>cid:a@x</p>', []);
    expect(await parseMail(source)).toStrictEqual(await reference(source));
  });
});

describe('parseMail — failures are the ones simpleParser had', () => {
  // Breaks if a missing source (a caller bug) stops failing loudly: the MIME
  // parser relies on the throw to report it.
  it('throws for a missing source, as simpleParser does', () => {
    expect(() => reference(null as unknown as string)).toThrow('Input cannot be null or undefined.');
    expect(() => parseMail(null as unknown as string)).toThrow('Input cannot be null or undefined.');
    expect(() => parseMail(undefined as unknown as string)).toThrow(TypeError);
  });

  // Breaks if the 5 MB cap on converted HTML is lost (the original DoS guard)
  // or if parseMail starts accepting what simpleParser refused: an HTML part
  // over the cap that mailparser would convert still rejects the parse.
  it('rejects an HTML-only message over the HTML cap, as simpleParser does', async () => {
    const source = htmlOnlyMessage(`<p>${'a'.repeat(MAX_HTML_PARSE_BYTES)}</p>`);
    await expect(reference(source)).rejects.toThrow('HTML too long for parsing');
    await expect(parseMail(source)).rejects.toThrow('HTML too long for parsing');
  });

  // Breaks if a failure while inlining cid: images (mailparser's last step)
  // stops failing the parse and resolves a half-built message instead.
  it('rejects when inlining images fails, as simpleParser does', async () => {
    const failure = new Error('inline failed');
    const spy = vi.spyOn(MailParser.prototype as unknown as { updateImageLinks: (...args: unknown[]) => void }, 'updateImageLinks')
      .mockImplementation((_replace: unknown, done: unknown) => (done as (error: unknown) => void)(failure));
    try {
      const source = htmlOnlyMessage('<p>x</p>');
      await expect(reference(source)).rejects.toBe(failure);
      await expect(parseMail(source)).rejects.toBe(failure);
    } finally {
      spy.mockRestore();
    }
  });

  // Breaks if an oversized HTML part that is never converted (it has a text
  // alternative) starts failing the parse: simpleParser accepted it.
  it('accepts an oversized HTML part that has a text alternative, as simpleParser does', async () => {
    const [, source] = multipartMessages(`<p>${'a'.repeat(MAX_HTML_PARSE_BYTES)}</p>`)[0] as [string, Buffer];
    const ours = await parseMail(source);
    expect(ours).toStrictEqual(await reference(source));
    expect(ours.text).toContain('The plain version');
  });
});

/**
 * The most a parser's stack may hold: the 512 levels normalising keeps, plus
 * the empty paragraph a `</p>` with nothing to close opens for a moment.
 */
const MAX_STACK = 512 + 1;

/** Each hostile shape, as the unit it repeats. */
const HOSTILE_BODIES: Array<[string, (n: number) => string]> = [
  ['elements never closed', (n) => '<span>word '.repeat(n)],
  ['elements followed by end tags that close nothing', (n) => '<span>word </b>'.repeat(n)],
  ['links never closed', (n) => '<a href="https://example.com/">word '.repeat(n)],
  // Each `</p>` with no paragraph open searches the whole stack, then opens
  // and closes one: 1.5 MB of this held the parse for 48 s before the fix.
  ['paragraph ends that close nothing, deep inside elements', (n) => `${'<div>word '.repeat(n)}${'</p>'.repeat(n)}`],
];

describe('parseMail — a hostile body is read in linear work', () => {
  // THE regression (CASA re-validation, ingest DoS): any sender could make
  // ingest's HTML-to-text conversion quadratic. Measured before the fix with
  // the app's own libraries: 1.5 MB of these held the main process for
  // seconds, then html-to-text overflowed its stack, the parse failed and the
  // raw MIME source was stored as the body. Now doubling the body may at most
  // double the parser's stack work, the stack never holds more than 512
  // elements, and every word of the body reaches `text`.
  it.each(HOSTILE_BODIES)('%s', async (_shape, body) => {
    const n = 4000;
    let once: Awaited<ReturnType<typeof parseMail>> | undefined;
    let twice: Awaited<ReturnType<typeof parseMail>> | undefined;
    const workOnce = await measureParserStackWork(async () => {
      once = await parseMail(htmlOnlyMessage(body(n)));
    });
    const workTwice = await measureParserStackWork(async () => {
      twice = await parseMail(htmlOnlyMessage(body(2 * n)));
    });
    expect(workOnce.parsers).toBeGreaterThan(0);
    expect(workTwice.entries).toBeLessThanOrEqual(2.2 * workOnce.entries);
    expect(workTwice.deepest).toBeLessThanOrEqual(MAX_STACK);
    expect(once?.text?.match(/word/g)).toHaveLength(n);
    expect(twice?.text?.match(/word/g)).toHaveLength(2 * n);
    // The HTML itself is kept as written: only the text is read normalised.
    expect(twice?.html).toBe(`${body(2 * n)}\n`);
  });

  // The same regression for an HTML part beside a text part, which mailparser
  // converts too (a bounce quoting a hostile message, for one).
  it('keeps a hostile HTML part beside a text part linear too', async () => {
    const body = (n: number): string => '<span>word </b>'.repeat(n);
    const [, small] = multipartMessages(body(4000))[3] as [string, Buffer];
    const [, large] = multipartMessages(body(8000))[3] as [string, Buffer];
    let parsed: Awaited<ReturnType<typeof parseMail>> | undefined;
    const once = await measureParserStackWork(() => parseMail(small));
    const twice = await measureParserStackWork(async () => {
      parsed = await parseMail(large);
    });
    expect(twice.entries).toBeLessThanOrEqual(2.2 * once.entries);
    expect(twice.deepest).toBeLessThanOrEqual(MAX_STACK);
    expect(parsed?.text).toContain('Your message could not be delivered.');
    expect(parsed?.text?.match(/word/g)).toHaveLength(8000);
  });

  // Breaks if the counter stops seeing mailparser's parser (a moved module, a
  // second copy), which would let every linear-work assertion above pass on
  // nothing: simpleParser on a body as written must register its quadratic
  // work. Kept small, it is the cost the fix removes.
  it('sees the quadratic work simpleParser does on the same body', async () => {
    const body = (n: number): string => '<span>word </b>'.repeat(n);
    const once = await measureParserStackWork(() => reference(htmlOnlyMessage(body(600))));
    const twice = await measureParserStackWork(() => reference(htmlOnlyMessage(body(1200))));
    expect(once.parsers).toBeGreaterThan(0);
    expect(twice.entries).toBeGreaterThan(3.5 * once.entries);
    expect(twice.deepest).toBe(1200);
  });
});

// Heavy by design (whole bodies, corpora, builds): the CI time limit, see heavy-test-timeout.ts.
describe('parseMail — nesting that makes the converter multiply a body is bounded', { timeout: heavyTestTimeout(1_400) }, () => {
  // THE regression (CASA re-validation, ingest DoS): nesting under 512 deep
  // needs no normalising, yet mailparser's converter (html-to-text, wrapping
  // at 80) multiplies the body by its depth. Measured before the fix with 1.5
  // MB of words: 500 nested links took the app's whole 2 GB heap (the process
  // ends), 500 nested blockquotes made 76 MB of text in 7 s, 56 blockquotes
  // around a line break per word ended the process too; and normalising a
  // deeper body leaves it 512 deep, so the hostile bodies above would have
  // gone from "rejected" to that. Now every word still reaches `text`, and
  // the text stays within a small multiple of the words.
  it.each([
    ['nested links', `${'<a href="https://example.com/">'.repeat(500)}${'word '.repeat(60_000)}`],
    ['nested blockquotes', `${'<blockquote>'.repeat(500)}${'word '.repeat(60_000)}`],
    ['nested lists', `${'<ol><li>'.repeat(500)}${'word '.repeat(120_000)}`],
    ['blockquotes around a line break per word', `${'<blockquote>'.repeat(56)}${'word<br>'.repeat(120_000)}`],
  ])('%s', async (_shape, html) => {
    const words = (html.match(/word/g) ?? []).length;
    const parsed = await parseMail(htmlOnlyMessage(html));
    expect(parsed.text?.match(/word/g)).toHaveLength(words);
    expect(parsed.text?.length).toBeLessThanOrEqual(5 * words * 'word '.length);
    // The converter writes a link's href after its text, once per link it
    // was given: at most the flattened depth of them, not 500.
    expect((parsed.text ?? '').split('[https://example.com/]').length - 1).toBeLessThanOrEqual(OVERLOADED_CONVERSION_DEPTH);
    expect(parsed.html).toBe(`${html}\n`);
  });

  // THE regression (CASA re-validation review), on the ingest path: a body
  // over the load was flattened with its block tags removed and nothing in
  // their place, so the `text` mailparser builds (clean_body, snippets,
  // search, AI input) read "Row 17.50" for a table's "Row 1 | 7.50", ran
  // paragraphs together, and showed a <style> inside <body> as text. A reply
  // chain of about 130 replies (2.6 MB) is over the load.
  it('keeps the words of an overloaded reply chain apart, and its style sheets out', async () => {
    const html = `<html><body><style>.leak{color:red}</style>${replyChainHtml(130, 10_000)}</body></html>`;
    const text = (await parseMail(htmlOnlyMessage(html))).text ?? '';
    for (let r = 0; r < 3; r += 1) expect(text).not.toContain(`Row ${r}${r * 7}.50`);
    expect(text).not.toContain('Friday.Thanks');
    expect(text).not.toContain('.leak');
    expect(text).toContain('Reply 130: thanks');
  });

  // Breaks if flattening lengthens a body under mailparser's HTML cap past
  // it (a `<br>` for each bare `<p>`): mailparser then emits "HTML too long
  // for parsing" and the whole message fails to parse, where it parsed before.
  it('parses an overloaded body just under the HTML cap, whose flattening is longer', async () => {
    const html = `${'<blockquote>'.repeat(500)}${'<p>x'.repeat(1_250_000)}`;
    expect(html.length).toBeLessThan(MAX_HTML_PARSE_BYTES);
    const parsed = await parseMail(htmlOnlyMessage(html));
    expect((parsed.text ?? '').match(/x/g)!.length).toBeGreaterThan(1_000_000);
  }, heavyTestTimeout(6_000)); // a 5 MB message

  // Breaks if the shape stops showing what the guard is for: simpleParser
  // multiplied the same kind of body by its depth.
  it('multiplied such a body before', async () => {
    const source = htmlOnlyMessage(`${'<blockquote>'.repeat(200)}${'word '.repeat(150_000)}`);
    expect((await reference(source)).text?.length).toBeGreaterThan(15 * 150_000 * 'word '.length);
    expect((await parseMail(source)).text?.length).toBeLessThan(2 * 150_000 * 'word '.length);
  });
});
