import { createRequire } from 'node:module';

import * as htmlparser2v10 from 'htmlparser2';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LinearStackTokenizer, LinearStackUnsupportedError, TopFirstStack, topFirstArray } from '../../../src/parser/linear-parser-stack';
import { heavyTestTimeout } from '../../../src/test-support/heavy-test-timeout';
import { HTML_MAIL_CORPUS, randomHtmlBodies } from '../../../src/test-support/html-mail-corpus';
import { captureLogs } from '../../../src/test-support/log-capture';
import { getLogLevel, setLogLevel, setLogSink } from '../../../src/utils/logger';

// What breaks if this file fails (CASA re-validation, HTML DoS): the linear
// stack that keeps sanitize-html's htmlparser2 linear on hostile mail answers
// one question differently from the array it replaces — and the cleaner's
// prompt text changes for some body — or an htmlparser2 update starts using
// its stack in a way the linear stack does not support, and nobody notices
// until mail is cleaned the quadratic way again.

/** sanitize-html's own htmlparser2 (12): the parser the linear stack is for. */
const htmlparser2v12 = createRequire(createRequire(__filename).resolve('sanitize-html'))('htmlparser2') as typeof htmlparser2v10;

/** A deterministic pseudo-random source, so a failure reproduces. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

describe('TopFirstStack', () => {
  // Breaks if any operation the parser uses answers differently from an
  // array whose top is index 0 — over long random sequences of all of them.
  it('answers every operation exactly as the array it replaces', () => {
    const random = seeded(20261205);
    const values = ['p', 'div', 'a', 'svg', 'li', 'table'];
    const pick = (): string => values[Math.floor(random() * values.length)]!;
    for (let round = 0; round < 200; round += 1) {
      const array: string[] = [];
      const fast = topFirstArray<string>([]);
      for (let step = 0; step < 300; step += 1) {
        const op = Math.floor(random() * 8);
        const value = pick();
        if (op === 0) expect(fast.unshift(value)).toBe(array.unshift(value));
        else if (op === 1) {
          const second = pick();
          expect(fast.unshift(value, second)).toBe(array.unshift(value, second));
        }
        else if (op === 2) expect(fast.shift()).toBe(array.shift());
        else if (op === 3) expect(fast.indexOf(value)).toBe(array.indexOf(value));
        else if (op === 4) expect(fast.includes(value)).toBe(array.includes(value));
        else if (op === 5) {
          const index = Math.floor(random() * (array.length + 2));
          expect(fast[index]).toBe(array[index]);
        } else if (op === 6 && random() < 0.1) {
          const length = Math.floor(random() * (array.length + 1));
          fast.length = length;
          array.length = length;
        } else {
          expect(fast.length).toBe(array.length);
        }
      }
      expect(Array.from({ length: fast.length }, (_, i) => fast[i])).toEqual(array);
    }
  });

  // Breaks if a new way of using the stack (an htmlparser2 update) gets a
  // wrong answer instead of an error the cleaner falls back on — and that
  // error must be the stack's own refusal, the one class the cleaner retries.
  it('throws its own refusal on anything the parser does not do with its stack', () => {
    const fast = topFirstArray(['a']);
    expect(() => (fast as unknown as { push: (v: string) => void }).push('b')).toThrow(LinearStackUnsupportedError);
    expect(() => [...fast]).toThrow(LinearStackUnsupportedError);
    // Names that only look like indexes are not read as one.
    for (const name of ['', '01', '1234567890123456']) {
      expect(() => (fast as unknown as Record<string, unknown>)[name]).toThrow(LinearStackUnsupportedError);
    }
    expect(() => {
      fast[0] = 'b';
    }).toThrow(LinearStackUnsupportedError);
    // Still a TypeError, as the array it stands in for would throw.
    expect(new LinearStackUnsupportedError('x')).toBeInstanceOf(TypeError);
    // An invalid length is what an array refuses too: not a refusal of the stack.
    expect(() => {
      fast.length = -1;
    }).toThrow(RangeError);
    let invalidLength: unknown;
    try {
      fast.length = -1;
    } catch (error) {
      invalidLength = error;
    }
    expect(invalidLength).not.toBeInstanceOf(LinearStackUnsupportedError);
  });

  // Breaks if a parser the tokenizer cannot set up (an htmlparser2 built
  // differently) throws something the cleaner does not recognise as the
  // stack's refusal, so it stops cleaning mail instead of falling back.
  it('refuses, as itself, a parser it cannot set up', () => {
    class NotAParser {}
    let refusal: unknown;
    try {
      new LinearStackTokenizer({}, new NotAParser());
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(LinearStackUnsupportedError);
    expect((refusal as LinearStackUnsupportedError).cause).toBeInstanceOf(TypeError);
  });

  // Breaks if the stack is no longer O(1) per operation: the work it counts
  // must not depend on how deep it is.
  it('does each operation in constant work at any depth', () => {
    const stack = new TopFirstStack<string>();
    for (let i = 0; i < 100_000; i += 1) stack.unshift('div');
    const before = stack.work;
    expect(stack.indexOf('p')).toBe(-1);
    expect(stack.includes('div')).toBe(true);
    stack.unshift('p');
    expect(stack.indexOf('p')).toBe(0);
    stack.shift();
    expect(stack.work - before).toBe(5);
    expect(stack.deepest).toBe(100_001);
  });
});

/** Every event a parser sends, with where in the source it sent it. */
function events(Parser: typeof htmlparser2v10.Parser, html: string, options: object = {}): string[] {
  const log: string[] = [];
  // eslint-disable-next-line prefer-const -- read by the handlers below once assigned.
  let parser: htmlparser2v10.Parser;
  const at = (): string => `@${parser.startIndex}-${parser.endIndex}`;
  const record = (name: string) => (...args: unknown[]) => log.push(`${name}${JSON.stringify(args)}${at()}`);
  parser = new Parser({
    onopentagname: record('opentagname'),
    onattribute: record('attribute'),
    onopentag: record('opentag'),
    onclosetag: record('closetag'),
    ontext: record('text'),
    oncomment: record('comment'),
    oncommentend: record('commentend'),
    oncdatastart: record('cdatastart'),
    oncdataend: record('cdataend'),
    onprocessinginstruction: record('pi'),
    onend: record('end'),
    onerror: record('error'),
  }, { decodeEntities: true, ...options });
  parser.end(html);
  return log;
}

/** Bodies to read both ways: mail-shaped, the shapes 12 reads differently from 10, hostile ones, and fuzz. */
function parityBodies(): string[] {
  const tokens = [
    '<a href="x">', '</a>', '<h1>', '<h2>', '</h1>', '</h2>', '<p>', '</p>', '<font>', '</font>', '<div>', '</div>', '<div/>',
    '<form>', '</form>', '<svg>', '</svg>', '<foreignObject>', '</foreignObject>', '<clipPath>', '</clippath>', '<math>', '</math>',
    '<mi>', '<mtext>', '<image>', '</image>', '<b/>', '<li>', '<table>', '<tr>', '<td>', '</tr>', '<option>', '<select>', '<dd>',
    '<dt>', '<button>', '<input>', '<title>', '</title>', '<desc>', '<textarea>', '</textarea>', '<xmp>', '</xmp>', '<iframe>',
    '</iframe>', '<noembed>', '<plaintext>', '<style>', '</style>', '<script>', '</script>', '<![CDATA[c]]>', '<!-- c -->',
    '<br>', '</br>', 'word ', '&amp; ', '<', '>',
  ];
  const random = seeded(7);
  const fuzz = Array.from({ length: 3000 }, () => {
    let body = '';
    const length = 1 + Math.floor(random() * 40);
    for (let i = 0; i < length; i += 1) body += tokens[Math.floor(random() * tokens.length)];
    return body;
  });
  const hostile = [
    `${'<div>word '.repeat(300)}${'</p>'.repeat(400)}`,
    '<svg><title>word '.repeat(300),
    '<svg></div><title>word '.repeat(300),
    '<math><title><font></h1>word '.repeat(300),
    '<a><a>word </a><font></a>'.repeat(300),
    '<li><p><table><svg><title><foreignObject>word '.repeat(300),
  ];
  return [...HTML_MAIL_CORPUS, ...randomHtmlBodies(300), ...hostile, ...fuzz];
}

// Heavy by design (whole bodies, corpora, builds): the CI time limit, see heavy-test-timeout.ts.
describe('LinearStackTokenizer', { timeout: heavyTestTimeout(330) }, () => {
  // THE guarantee: with the linear stack, sanitize-html's htmlparser2 sends
  // exactly the events it sends without it — same names, attributes, text,
  // implied closes and source positions — on every body. Breaks if the stack
  // changes how any body is read, or if an htmlparser2 update starts using
  // the stack in a way that would (the run then throws or differs here).
  it("leaves every event of sanitize-html's htmlparser2 as it was", () => {
    const differ = parityBodies().filter((html) =>
      JSON.stringify(events(htmlparser2v12.Parser, html, { Tokenizer: LinearStackTokenizer }))
        !== JSON.stringify(events(htmlparser2v12.Parser, html)));
    expect(differ).toEqual([]);
  });

  // Breaks if the option stops reaching the parser's stacks (a renamed
  // field), which would leave the parity test above comparing the plain
  // parser with itself.
  it("puts both of the parser's stacks on the linear stack, and keeps its own tokenizer", () => {
    const plain = new htmlparser2v12.Parser({});
    const linear = new htmlparser2v12.Parser({}, { Tokenizer: LinearStackTokenizer as never });
    const fields = linear as unknown as { stack: unknown; foreignContext: unknown; tokenizer: object };
    expect(Array.isArray(fields.stack)).toBe(false);
    expect(Array.isArray(fields.foreignContext)).toBe(false);
    expect(fields.tokenizer.constructor).toBe((plain as unknown as { tokenizer: object }).tokenizer.constructor);
    plain.end('<svg><g><foreignObject><p>x');
    linear.end('<svg><g><foreignObject><p>x');
    const contents = (parser: object, field: 'stack' | 'foreignContext'): unknown[] => {
      const stack = (parser as Record<string, unknown[]>)[field]!;
      return Array.from({ length: stack.length }, (_, i) => stack[i]);
    };
    expect(contents(linear, 'stack')).toEqual(contents(plain, 'stack'));
    expect(contents(linear, 'foreignContext')).toEqual(contents(plain, 'foreignContext'));
    expect(contents(plain, 'stack')).toEqual(['p', 'foreignObject', 'g', 'svg']);
    // Whatever the parser stores there next is kept on the linear stack too.
    (linear as unknown as Record<string, unknown>).stack = ['div'];
    expect(Array.isArray(fields.stack)).toBe(false);
    expect((fields.stack as string[])[0]).toBe('div');
    (linear as unknown as Record<string, unknown>).stack = null;
    expect(fields.stack).toBeNull();
  });
});

describe('cleanEmailHtmlForLLM without the linear stack', () => {
  afterEach(() => {
    vi.doUnmock('../../../src/parser/linear-parser-stack');
    vi.resetModules();
  });

  // Breaks if a parser that refuses the linear stack (a future htmlparser2)
  // loses the cleaned text, or the log line says more than that it happened —
  // or says it on every message.
  it('cleans as before when the parser refuses it, and says so once in the log, quoting nothing', async () => {
    const { cleanEmailHtmlForLLM: cleanLinear } = await import('../../../src/parser/html-clean');
    const bodies = ['<p>SENTINEL one <b>bold</b></p>', '<div>SENTINEL <a href="https://x.example/">two</a></div>'];
    const expected = bodies.map((html) => cleanLinear(html));

    vi.resetModules();
    vi.doMock('../../../src/parser/linear-parser-stack', async (importOriginal) => {
      const original = await importOriginal<typeof import('../../../src/parser/linear-parser-stack')>();
      return {
        ...original,
        LinearStackTokenizer: class {
          constructor() {
            throw new original.LinearStackUnsupportedError('The linear parser stack does not support splice');
          }
        },
      };
    });
    const { cleanEmailHtmlForLLM: cleanRefused } = await import('../../../src/parser/html-clean');
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      expect(bodies.map((html) => cleanRefused(html))).toEqual(expected);
      expect(logs.containing('SENTINEL')).toEqual([]);
      expect(logs.lines).toEqual([
        "[WARN] [html-clean] [html-clean] the HTML parser refused the linear stack; sanitizing without it { name: 'LinearStackUnsupportedError' }",
      ]);
    } finally {
      logs.stop();
    }
  });

  // Breaks if any other error from sanitize-html is taken for the linear
  // stack's refusal: the log then says the stack was refused when it was not,
  // and the body is sanitized a second time only to fail the same way.
  it('throws any other sanitize-html error at once: not retried, not logged as a refusal', async () => {
    vi.resetModules();
    const failure = new RangeError('Maximum call stack size exceeded');
    const sanitize = vi.fn(() => {
      throw failure;
    });
    vi.doMock('sanitize-html', () => ({ default: sanitize }));
    try {
      const { cleanEmailHtmlForLLM: clean } = await import('../../../src/parser/html-clean');
      const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
      try {
        expect(() => clean('<p>SENTINEL</p>')).toThrow(failure);
        expect(() => clean('<p>SENTINEL again</p>')).toThrow(failure);
        expect(sanitize).toHaveBeenCalledTimes(2);
        expect(logs.lines).toEqual([]);
      } finally {
        logs.stop();
      }
    } finally {
      vi.doUnmock('sanitize-html');
    }
  });
});
