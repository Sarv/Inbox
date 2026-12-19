/**
 * A memo of work derived from one message's content, shared by every view
 * that shows the message.
 *
 * Opening a long reply chain is where this matters. Every reply quotes the
 * whole conversation, so a 56-message thread carries tens of megabytes of
 * HTML, and the reader used to redo the same per-message work — the security
 * assessment, the inline-image walk, the quote strip — on every render, on
 * every remount of a chat bubble and in every view that shows the message.
 * Each of those is a pure function of the message's content, so it is
 * computed once and reused until the content changes.
 *
 * Keyed by message id, and an entry answers only when its inputs are the SAME
 * as the ones asked about (`same`), so it can never answer for content it was
 * not computed from: a body that lands later, or a message re-fetched with a
 * different body, is a miss and is computed afresh. The id only narrows the
 * search; equal inputs decide. Callers compare a body with `===`, which is free
 * for the very string the store holds and a native compare for an equal copy,
 * never with a hash: hashing reads every character of every body, which is the
 * cost this exists to remove.
 *
 * Several entries may live under one id (`variants`), because views ask about
 * one message with different inputs (the shield passes the sender's brand
 * standing, the thread's warning banner does not), and a single slot per id
 * would have them evict each other on every render.
 *
 * It holds the bodies it was asked about by reference, never copies, and
 * always the one it was LAST asked with: a hit keeps the caller's input, not
 * the one the value was first computed from. A re-fetched message arrives as a
 * new string equal to the old one, and `===` still matches it; keeping the old
 * one would hold a second copy of every re-fetched body for as long as the
 * entry lives. So while a thread is open the memo holds the store's own
 * strings and costs nothing extra.
 *
 * Bounded twice, the least recently used message dropped first: past
 * `capacity` messages, and past `maxWeight` characters, as `weight` counts
 * them, so that after the thread is closed it keeps neither more messages nor
 * more text alive than that. A message weighs as much as its heaviest entry:
 * its entries usually share one body (the shield and the banner ask with the
 * same one), which is held once.
 *
 * The open thread is the exception (`pins`): its messages are never dropped
 * for either bound while it is open, however long it is. Its views ask about
 * every message on every render, so a thread heavier than the budget would
 * otherwise push its own oldest messages out on each pass and recompute all
 * of them every time — the List view's banner walked a 128-million-character
 * reply chain that way for seconds on each render. Its bodies are the store's
 * own strings, which the store holds while the thread is open anyway. When it
 * closes, its messages are ordinary entries again and the bounds apply to them
 * at once.
 */
export interface MessageMemo<I, T> {
  /**
   * The value for this message and these inputs: remembered from an earlier
   * call with the same inputs, or computed by `compute` now and remembered.
   * A `compute` that throws remembers nothing.
   */
  get(id: string, input: I, compute: (input: I) => T): T;
  /** Forget everything. */
  clear(): void;
  /** How many messages it holds. */
  readonly size: number;
}

export interface MessageMemoOptions<I, T> {
  /** Whether two inputs would produce the same value. */
  same: (a: I, b: I) => boolean;
  /**
   * How many characters an entry keeps alive: the body in its input, and any
   * string its value made that is not that body. Asked once, when the value is
   * computed.
   */
  weight: (input: I, value: T) => number;
  /** The most messages held. Default 500, as many as the chat view's segment cache. */
  capacity?: number;
  /** The most characters held, as `weight` counts them. Default {@link MESSAGE_MEMO_CHARACTERS}. */
  maxWeight?: number;
  /** The most entries held under one message id. Default 4. */
  variants?: number;
  /**
   * The messages that are open now (the shared registry is `openMessages`):
   * never dropped for either bound, and the bounds applied again as soon as
   * any of them closes.
   */
  pins?: MessagePins;
}

/** Which messages are open now, and word when some stop being open. */
export interface MessagePins {
  /** Whether this message is open now. */
  has(id: string): boolean;
  /** Call `listener` whenever messages stop being open. Returns the unsubscribe. */
  onRelease(listener: () => void): () => void;
}

/** As many messages as the chat view's segment cache keeps (`createSegmentCache`). */
export const MESSAGE_MEMO_CAPACITY = 500;

/**
 * The most characters one memo keeps alive beyond the open thread: 96 million.
 *
 * It no longer has to hold a whole long thread: the open thread is pinned
 * (`pins`) and stays whatever it weighs. A real 56-message reply chain whose
 * newest message is 2.7 MB measured 128 million characters over its bodies,
 * more than any fixed budget meant to bound memory should allow. So this
 * bounds what closed threads keep: about one long thread's worth, where the
 * message count alone let 500 such bodies stay. While a thread heavier than
 * this is open, the memo holds that thread and nothing else.
 */
export const MESSAGE_MEMO_CHARACTERS = 96_000_000;

interface MemoEntry<I, T> {
  input: I;
  value: T;
  weight: number;
}

/** A message weighs as much as its heaviest entry (see the module comment). */
function weightOf<I, T>(bucket: ReadonlyArray<MemoEntry<I, T>>): number {
  let heaviest = 0;
  for (const entry of bucket) if (entry.weight > heaviest) heaviest = entry.weight;
  return heaviest;
}

export function createMessageMemo<I, T>(options: MessageMemoOptions<I, T>): MessageMemo<I, T> {
  const { same, weight } = options;
  const capacity = Math.max(1, options.capacity ?? MESSAGE_MEMO_CAPACITY);
  const maxWeight = Math.max(0, options.maxWeight ?? MESSAGE_MEMO_CHARACTERS);
  const variants = Math.max(1, options.variants ?? 4);
  const { pins } = options;
  // Map order is recency: a message used again moves to the end, so the first
  // key is always the least recently used.
  const entries = new Map<string, Array<MemoEntry<I, T>>>();
  let total = 0;
  /** The message asked about last, which a shrink never drops (see `get`). */
  let newest: string | undefined;

  /** Put a message's entries back as the most recently used, keeping the total. */
  const place = (id: string, bucket: Array<MemoEntry<I, T>>): void => {
    total += weightOf(bucket);
    entries.set(id, bucket);
  };
  const take = (id: string): Array<MemoEntry<I, T>> => {
    const bucket = entries.get(id) ?? [];
    total -= weightOf(bucket);
    entries.delete(id);
    return bucket;
  };
  /**
   * Drop the least recently used messages until within both bounds, skipping
   * the open ones and `keep`. Deleting the key being visited is safe in a Map
   * iteration, and the walk stops at the end even when only those remain.
   */
  const shrink = (keep: string | undefined): void => {
    for (const id of entries.keys()) {
      if (entries.size <= capacity && total <= maxWeight) return;
      if (id !== keep && !pins?.has(id)) take(id);
    }
  };
  // A thread that closes leaves its messages over the bounds: apply them now,
  // not at the next message some view happens to ask about.
  pins?.onRelease(() => shrink(newest));

  return {
    get(id, input, compute) {
      newest = id;
      const bucket = take(id);
      const index = bucket.findIndex((entry) => same(entry.input, input));
      if (index >= 0) {
        const [hit] = bucket.splice(index, 1);
        // The caller's input from now on, never the one first computed from:
        // equal, but possibly another copy the store no longer holds.
        hit.input = input;
        place(id, [hit, ...bucket]);
        return hit.value;
      }
      // Put back what was there before computing: a throw leaves the message
      // as it was, only more recently used.
      if (bucket.length > 0) place(id, bucket);
      const value = compute(input);
      take(id);
      place(id, [{ input, value, weight: Math.max(0, weight(input, value)) }, ...bucket].slice(0, variants));
      // The newest message always stays, even alone over the weight: dropping
      // the one just asked about would recompute it on every render.
      shrink(id);
      return value;
    },
    clear() {
      entries.clear();
      total = 0;
      newest = undefined;
    },
    get size() {
      return entries.size;
    },
  };
}
