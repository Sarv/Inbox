/**
 * How much work `htmlparser2` does on its stacks while a test runs: the
 * entries every `unshift`, `shift`, `indexOf` and `includes` on its stack of
 * open elements (and on the foreign-content stack beside it) moves or reads,
 * and the deepest the open elements got.
 *
 * That stack is where a hostile body's cost lives. Every start tag `unshift`s
 * onto it and every end tag `indexOf`s it, so a body that opens elements and
 * never closes them, or follows them with end tags that close nothing, costs
 * the square of its length. Counting the entries is counting the work, and,
 * unlike a timing, it cannot flake on a slow machine.
 *
 * Every copy of the parser the app reads mail with is counted: the CommonJS
 * build (mailparser's `html-to-text`), the ES module build (`html-to-text`
 * and `@sarv-in/mailguard/html` as the app's own code imports them), and
 * sanitize-html's own htmlparser2 12 (`cleanEmailHtmlForLLM`), which keeps
 * its stack the same way and also searches it with `includes`. A parser given
 * the linear stack (`parser/linear-parser-stack.ts`) is counted by that
 * stack's own tally of the entries it moved or read. This reads the parser's
 * private `stack` and `foreignContext` on purpose: their cost is what the
 * tests pin, and nothing public reports it.
 */
import { createRequire } from 'node:module';

import * as esmHtmlparser2 from 'htmlparser2';

import { LINEAR_STACK, type TopFirstStack } from '../parser/linear-parser-stack';

export interface ParserStackWork {
  /** Stack entries moved or read. */
  entries: number;
  /** The most elements the stack held at once. */
  deepest: number;
  /** Parser instances that read anything. */
  parsers: number;
  /** Of those, the ones whose stack was the linear one. */
  linearParsers: number;
}

type ParserClass = typeof esmHtmlparser2.Parser;

const requireHere = createRequire(__filename);
const cjsHtmlparser2 = requireHere('htmlparser2') as typeof esmHtmlparser2;
/**
 * The copy sanitize-html loads: resolved from sanitize-html itself, so it is
 * that very module (an ES module, loaded the way sanitize-html requires it).
 */
const sanitizeHtmlparser2 = createRequire(requireHere.resolve('sanitize-html'))('htmlparser2') as typeof esmHtmlparser2;

/** The parser classes to count, each once (the builds may be one in a bundled run). */
function parserClasses(): ParserClass[] {
  return [...new Set([esmHtmlparser2.Parser, cjsHtmlparser2.Parser, sanitizeHtmlparser2.Parser])];
}

/** Count an array stack's work into `work` (`deepest` only for the open elements). */
function instrument(stack: string[], work: ParserStackWork, { depth }: { depth: boolean }): void {
  stack.unshift = (...items: string[]): number => {
    work.entries += stack.length;
    const length = Array.prototype.unshift.apply(stack, items);
    if (depth) work.deepest = Math.max(work.deepest, length);
    return length;
  };
  stack.shift = (): string | undefined => {
    work.entries += Math.max(0, stack.length - 1);
    return Array.prototype.shift.call(stack) as string | undefined;
  };
  stack.indexOf = (name: string): number => {
    const at = Array.prototype.indexOf.call(stack, name);
    work.entries += at === -1 ? stack.length : at + 1;
    return at;
  };
  stack.includes = (name: string): boolean => stack.indexOf(name) !== -1;
}

/**
 * Run `run` and return the parser stack work done while it ran. Parsers are
 * counted from their first `write` or `end`, which every reader of a body
 * calls before the parser touches its stack.
 */
export async function measureParserStackWork(run: () => unknown): Promise<ParserStackWork> {
  const work: ParserStackWork = { entries: 0, deepest: 0, parsers: 0, linearParsers: 0 };
  const seen = new WeakSet<object>();
  const linear: Array<TopFirstStack<unknown>> = [];
  const restore: Array<() => void> = [];
  type Counted = { stack: string[]; foreignContext?: string[] };
  for (const Parser of parserClasses()) {
    const proto = Parser.prototype as unknown as Record<'write' | 'end', (this: Counted, chunk?: string) => void>;
    for (const method of ['write', 'end'] as const) {
      const original = proto[method];
      proto[method] = function counted(this: Counted, chunk?: string): void {
        if (!seen.has(this)) {
          seen.add(this);
          work.parsers += 1;
          if (Array.isArray(this.stack)) {
            instrument(this.stack, work, { depth: true });
            if (Array.isArray(this.foreignContext)) instrument(this.foreignContext, work, { depth: false });
          } else {
            work.linearParsers += 1;
            linear.push((this.stack as unknown as Record<symbol, TopFirstStack<unknown>>)[LINEAR_STACK]!);
            linear.push((this.foreignContext as unknown as Record<symbol, TopFirstStack<unknown>>)[LINEAR_STACK]!);
          }
        }
        original.call(this, chunk);
      };
      restore.push(() => {
        proto[method] = original;
      });
    }
  }
  try {
    await run();
  } finally {
    for (const undo of restore) undo();
  }
  for (const [index, stack] of linear.entries()) {
    work.entries += stack.work;
    // Even entries are the open elements, odd ones the foreign-content stack.
    if (index % 2 === 0) work.deepest = Math.max(work.deepest, stack.deepest);
  }
  return work;
}
