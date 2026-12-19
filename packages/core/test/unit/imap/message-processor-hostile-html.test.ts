import { describe, expect, it } from 'vitest';

import { MessageProcessor } from '../../../src/imap/message-processor';
import { heavyTestTimeout } from '../../../src/test-support/heavy-test-timeout';
import { htmlOnlyMessage, multipartMessages } from '../../../src/test-support/html-mail-corpus';
import { measureParserStackWork } from '../../../src/test-support/parser-stack-work';
import { OVERLOADED_CONVERSION_DEPTH } from '../../../src/utils/html-text';

// Ingest parses EVERY incoming body (parseBody), and an HTML-only message's
// clean_body (the list snippet, filters, search and every AI prompt) is the
// text mailparser converts from its HTML. That conversion read the HTML as
// written with htmlparser2, whose stack of open elements makes a body that
// never closes its elements, or repeats end tags that close nothing, cost the
// square of its length. Any sender could send one. Measured before the fix
// with the app's own libraries: 1.5 MB held the main process for seconds,
// then html-to-text overflowed its stack, the parse failed and the raw MIME
// source was stored as the body. These run the real ingest parse
// (MessageProcessor.parseBody) on those bodies.

/** The latin1 string the fetch layer hands parseBody: one char per byte. */
const asFetched = (raw: Buffer): string => raw.toString('latin1');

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

// Heavy by design (whole bodies, corpora, builds): the CI time limit, see heavy-test-timeout.ts.
describe('parseBody — a hostile HTML-only body is read in linear work', { timeout: heavyTestTimeout(750) }, () => {
  const mp = new MessageProcessor({ headersOnly: false });

  // THE regression (CASA re-validation, ingest DoS), per shape: doubling the
  // body may at most double the parser's stack work, the stack never holds
  // more than 512 elements, and the message is stored as what it is (HTML,
  // as written, with every word in clean_body), not as its raw source.
  it.each(HOSTILE_BODIES)('%s', async (_shape, body) => {
    const n = 4000;
    let parsed: Awaited<ReturnType<MessageProcessor['parseBody']>> | undefined;
    const once = await measureParserStackWork(() => mp.parseBody(asFetched(htmlOnlyMessage(body(n)))));
    const twice = await measureParserStackWork(async () => {
      parsed = await mp.parseBody(asFetched(htmlOnlyMessage(body(2 * n))));
    });
    expect(once.parsers).toBeGreaterThan(0);
    expect(twice.entries).toBeLessThanOrEqual(2.2 * once.entries);
    expect(twice.deepest).toBeLessThanOrEqual(MAX_STACK);
    expect(parsed?.contentType).toBe('html');
    expect(parsed?.rawBody).toBe(`${body(2 * n)}\n`);
    expect(parsed?.cleanBody.match(/word/g)).toHaveLength(2 * n);
  });

  // The same, for a hostile HTML part beside a text part (mailparser converts
  // those too): the text part and the HTML part's words both reach clean_body.
  it('keeps a hostile HTML part beside a text part linear', async () => {
    const body = (n: number): string => '<span>word </b>'.repeat(n);
    const mixed = (n: number): Buffer => (multipartMessages(body(n))[1] as [string, Buffer])[1];
    let parsed: Awaited<ReturnType<MessageProcessor['parseBody']>> | undefined;
    const once = await measureParserStackWork(() => mp.parseBody(asFetched(mixed(4000))));
    const twice = await measureParserStackWork(async () => {
      parsed = await mp.parseBody(asFetched(mixed(8000)));
    });
    expect(twice.entries).toBeLessThanOrEqual(2.2 * once.entries);
    expect(twice.deepest).toBeLessThanOrEqual(MAX_STACK);
    expect(parsed?.cleanBody).toContain('A text part first');
    expect(parsed?.cleanBody.match(/word/g)).toHaveLength(8000);
  });

  // The charset repair parses the message a second time (transcoded), and
  // must be linear too: a hostile body whose declared charset is wrong goes
  // through both parses.
  it('keeps the charset-repair re-parse linear', async () => {
    const mislabelled = (n: number): Buffer => Buffer.concat([
      htmlOnlyMessage('<p>Caf').subarray(0, -2),
      Buffer.from([0xe9]), // "é" in Windows-1252, declared as UTF-8
      Buffer.from(`</p>${'<span>word </b>'.repeat(n)}\r\n`, 'latin1'),
    ]);
    let parsed: Awaited<ReturnType<MessageProcessor['parseBody']>> | undefined;
    const once = await measureParserStackWork(() => mp.parseBody(asFetched(mislabelled(4000))));
    const twice = await measureParserStackWork(async () => {
      parsed = await mp.parseBody(asFetched(mislabelled(8000)));
    });
    expect(twice.entries).toBeLessThanOrEqual(2.2 * once.entries);
    expect(twice.deepest).toBeLessThanOrEqual(MAX_STACK);
    expect(parsed?.cleanBody).toContain('Café');
    expect(parsed?.cleanBody.match(/word/g)).toHaveLength(8000);
  });

  // The converter's own formatting multiplies a body by how deep certain
  // elements nest (each nested link keeps another copy of the text inside
  // it): 500 nested links around 1.5 MB of words took the app's whole 2 GB
  // heap before the fix, which ends the process on arrival. Ingest now
  // flattens such a body before converting it, keeping every word.
  it('stores a body inside hundreds of nested links with every word, unmultiplied', async () => {
    const html = `${'<a href="https://example.com/">'.repeat(500)}${'word '.repeat(60_000)}`;
    const parsed = await mp.parseBody(asFetched(htmlOnlyMessage(html)));
    expect(parsed.contentType).toBe('html');
    expect(parsed.rawBody).toBe(`${html}\n`);
    expect(parsed.cleanBody.match(/word/g)).toHaveLength(60_000);
    expect(parsed.cleanBody.length).toBeLessThanOrEqual(2 * 60_000 * 'word '.length);
    // The converter writes a link's href after its text once per link it was
    // given: the nesting it saw was flattened, not 500 deep.
    expect(parsed.cleanBody.split('[https://example.com/]').length - 1).toBeLessThanOrEqual(OVERLOADED_CONVERSION_DEPTH);
  });

  // Idempotent re-run: parsing the same hostile body again gives the same
  // record (nothing the linear conversion swaps in is left behind).
  it('parses the same hostile body the same way twice', async () => {
    const raw = asFetched(htmlOnlyMessage('<span>word </b>'.repeat(3000)));
    const first = await mp.parseBody(raw);
    const second = await mp.parseBody(raw);
    expect(second).toStrictEqual(first);
  });
});
