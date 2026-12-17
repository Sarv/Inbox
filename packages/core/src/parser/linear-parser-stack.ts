/**
 * htmlparser2's stack of open elements, kept so that every operation the
 * parser does on it costs the same at any depth — for the parser inside
 * sanitize-html, which reads mail a stranger wrote on the main process.
 *
 * WHY. htmlparser2 keeps the open elements in an array whose TOP is index 0:
 * every start tag `unshift`s onto it, moving every entry already there, and
 * every end tag `indexOf`s it, all the way down when it closes nothing. A body
 * that opens elements and leaves them open costs the square of its length.
 * `normalizeHtmlStructure` (`@sarv-in/mailguard/html`) bounds that for the
 * htmlparser2 10 the app's own readers use, by reading the body as 10 does —
 * but sanitize-html brings its own htmlparser2 12, which reads differently
 * (12 closes an `<a>` at a nested `<a>` and a heading at a nested heading,
 * reads `<title>` inside `<svg>` as markup, ignores a nested `<form>`…), so a
 * body 10 sees as shallow can still nest without end in 12: `<svg><title>`
 * repeated held a call for about 0.2 s at the cleaner's 200 000-character
 * cap. And normalising by 10's reading moved where elements end in 12's
 * output on such bodies.
 *
 * HOW. Not by changing what the parser reads — by changing what its stack
 * costs. `Parser` takes a `Tokenizer` option (its documented extension point);
 * {@link LinearStackTokenizer} is handed the parser as it is built, gives it
 * a stack (and the foreign-content stack beside it) with the same contents and
 * the same answers, in O(1) per operation, then returns the parser's own
 * default tokenizer. The parser does exactly what it did — the same events,
 * the same output, for every input — without the square.
 *
 * WHAT IT RELIES ON. The fields `stack` and `foreignContext`, and that the
 * parser uses on them only `unshift`, `shift`, `indexOf`, `includes`, `[i]`,
 * `length` and `length = n`. Anything else is unsupported and THROWS
 * {@link LinearStackUnsupportedError} rather than answering wrong, and
 * `cleanEmailHtmlForLLM` then sanitizes without it.
 * `test/unit/parser/linear-parser-stack.test.ts` runs sanitize-html's
 * htmlparser2 both ways over every corpus and hostile body and fails if the
 * events ever differ, so an htmlparser2 update that changes this is caught
 * before it ships.
 *
 * Pure: no imports. Zero cost to construct beyond two small objects.
 */

/** Whether a property name is an array index (`"0"`, `"17"`), as the Proxy below sees it. */
function isArrayIndex(prop: string): boolean {
  if (prop.length === 0 || prop.length > 15) return false;
  for (let i = 0; i < prop.length; i += 1) {
    const code = prop.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return prop === '0' || prop[0] !== '0';
}

/**
 * A stack whose top is index 0, as htmlparser2 keeps its open elements, with
 * the operations it uses in O(1): the values are stored bottom first, and
 * where each value sits is remembered, so "how far down is the nearest `p`"
 * is one lookup instead of a search.
 */
export class TopFirstStack<T> {
  /** Bottom first: the top is the LAST entry. */
  private items: T[] = [];
  /** Where each value is stored, in rising order (the last is the nearest the top). */
  private positions = new Map<T, number[]>();
  /** Entries moved or read, for the tests that count the parser's work. */
  work = 0;
  /** The most entries held at once. */
  deepest = 0;

  constructor(initial: readonly T[] = []) {
    for (let i = initial.length - 1; i >= 0; i -= 1) this.pushTop(initial[i] as T);
  }

  get size(): number {
    return this.items.length;
  }

  private pushTop(value: T): void {
    const at = this.items.length;
    this.items.push(value);
    const positions = this.positions.get(value);
    if (positions) positions.push(at);
    else this.positions.set(value, [at]);
    this.work += 1;
    if (this.items.length > this.deepest) this.deepest = this.items.length;
  }

  private popTop(): T | undefined {
    if (this.items.length === 0) return undefined;
    const value = this.items.pop() as T;
    const positions = this.positions.get(value) as number[];
    positions.pop();
    if (positions.length === 0) this.positions.delete(value);
    this.work += 1;
    return value;
  }

  /** `Array.prototype.unshift`: the values go on top, the first one topmost. */
  unshift(...values: T[]): number {
    for (let i = values.length - 1; i >= 0; i -= 1) this.pushTop(values[i] as T);
    return this.items.length;
  }

  /** `Array.prototype.shift`: the top comes off. */
  shift(): T | undefined {
    return this.popTop();
  }

  /** `Array.prototype.indexOf` (from the top): how far down the nearest `value` is, or -1. */
  indexOf(value: T): number {
    this.work += 1;
    const positions = this.positions.get(value);
    if (!positions) return -1;
    return this.items.length - 1 - (positions[positions.length - 1] as number);
  }

  /** `Array.prototype.includes`. */
  includes(value: T): boolean {
    return this.indexOf(value) !== -1;
  }

  /** `stack[index]`, counting from the top. */
  at(index: number): T | undefined {
    this.work += 1;
    return index < this.items.length ? this.items[this.items.length - 1 - index] : undefined;
  }

  /** `stack.length = length`: as an array does, keeps the `length` entries nearest the top. */
  truncate(length: number): void {
    if (!Number.isInteger(length) || length < 0) throw new RangeError('Invalid array length');
    if (length >= this.items.length) return;
    this.work += this.items.length - length;
    const kept = this.items.slice(this.items.length - length);
    this.items = [];
    this.positions = new Map();
    for (const value of kept) {
      this.items.push(value);
      const positions = this.positions.get(value);
      if (positions) positions.push(this.items.length - 1);
      else this.positions.set(value, [this.items.length - 1]);
    }
  }
}

/**
 * The linear stack declining something it does not support, as itself: a
 * use of the stack it was not built for, or a parser it cannot set up (see the
 * module comment). The one failure `cleanEmailHtmlForLLM` answers by
 * sanitizing without it; any other error is the parser's own and is not.
 * A `TypeError`, as the array it stands in for would throw.
 */
export class LinearStackUnsupportedError extends TypeError {
  /** What failed underneath, for a refusal to set up. */
  readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'LinearStackUnsupportedError';
    if (cause !== undefined) this.cause = cause;
  }
}

/** Marks the arrays this module hands out, for the tests that count parser work. */
export const LINEAR_STACK = Symbol('linear-parser-stack');

/**
 * A {@link TopFirstStack} that answers as the array it replaces: `[i]`,
 * `length` and `length = n` besides its methods. Any other use throws
 * (see the module comment), never answers wrong.
 */
export function topFirstArray<T>(initial: readonly T[] = []): T[] {
  const stack = new TopFirstStack<T>(initial);
  const supported = new Set<PropertyKey>(['unshift', 'shift', 'indexOf', 'includes']);
  return new Proxy(stack, {
    get(target, prop) {
      if (prop === 'length') return target.size;
      if (typeof prop === 'string' && isArrayIndex(prop)) return target.at(Number(prop));
      if (prop === LINEAR_STACK) return target;
      if (supported.has(prop)) {
        const method = target[prop as 'unshift' | 'shift' | 'indexOf' | 'includes'] as (...args: unknown[]) => unknown;
        return (...args: unknown[]) => method.apply(target, args);
      }
      throw new LinearStackUnsupportedError(`The linear parser stack does not support ${String(prop)}`);
    },
    set(target, prop, value) {
      if (prop === 'length') {
        target.truncate(value as number);
        return true;
      }
      throw new LinearStackUnsupportedError(`The linear parser stack does not support setting ${String(prop)}`);
    },
  }) as unknown as T[];
}

/** The two fields of htmlparser2's `Parser` this keeps linear. */
const LINEAR_FIELDS = ['stack', 'foreignContext'] as const;

/**
 * Give `parser` linear stacks: each field becomes an accessor that wraps
 * whatever array the parser stores there (the constructor sets
 * `foreignContext` after building its tokenizer).
 */
function keepLinear(parser: Record<string, unknown>): void {
  for (const field of LINEAR_FIELDS) {
    const initial = parser[field];
    let current: unknown = topFirstArray(Array.isArray(initial) ? initial : []);
    Object.defineProperty(parser, field, {
      configurable: true,
      enumerable: true,
      get: () => current,
      set: (value: unknown) => {
        current = Array.isArray(value) ? topFirstArray(value) : value;
      },
    });
  }
}

type TokenizerClass = new (options: object, parser: object) => object;
type ParserClass = new (handler: object, options?: object) => { tokenizer: { constructor: TokenizerClass } };

/** Each Parser class's own default tokenizer, found once by building a parser without the option. */
const defaultTokenizers = new WeakMap<ParserClass, TokenizerClass>();

function defaultTokenizerOf(Parser: ParserClass): TokenizerClass {
  let Tokenizer = defaultTokenizers.get(Parser);
  if (!Tokenizer) {
    Tokenizer = new Parser({}, {}).tokenizer.constructor;
    defaultTokenizers.set(Parser, Tokenizer);
  }
  return Tokenizer;
}

/**
 * htmlparser2's `Tokenizer` option: `{ parser: { Tokenizer: LinearStackTokenizer } }`
 * in sanitize-html's options. Called by `Parser` as it is built, with the
 * parser itself; makes its stacks linear and returns the parser's own default
 * tokenizer, so tokenizing is exactly as before.
 */
export class LinearStackTokenizer {
  constructor(options: object, parser: object) {
    let Tokenizer: TokenizerClass;
    try {
      keepLinear(parser as Record<string, unknown>);
      Tokenizer = defaultTokenizerOf((parser as { constructor: ParserClass }).constructor);
    } catch (error) {
      // A parser this cannot set up (an htmlparser2 that is built differently)
      // is a refusal like any other: the caller sanitizes without it.
      throw new LinearStackUnsupportedError('The linear parser stack cannot be set up for this parser', error);
    }
    // A constructor may return another object: the parser gets its own tokenizer.
    return new Tokenizer(options, parser) as LinearStackTokenizer;
  }
}
