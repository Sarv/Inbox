import { describe, expect, it, vi } from 'vitest';

import { createMessageMemo, MESSAGE_MEMO_CHARACTERS } from '../../../../src/utils/message-memo';
import { createOpenMessages } from '../../../../src/utils/open-messages';

/**
 * The per-message memo behind the reader's security verdicts, image walks and
 * quote strips.
 *
 * What breaks if this goes red: either the reader goes back to redoing every
 * message's work on every render (the 50-second freeze opening a long reply
 * chain), or — far worse — a message is shown a verdict or a body that was
 * worked out for different content: the one that lands later, or another
 * message altogether.
 */

interface Body { html: string }
const sameBody = (a: Body, b: Body) => a.html === b.html;
const bodyWeight = (input: Body) => input.html.length;

const counter = () => vi.fn((input: Body) => `derived:${input.html}`);

describe('createMessageMemo', () => {
  // Breaks: every render (and every remount) recomputes per-message work.
  it('computes once for the same message and inputs, however often it is asked', () => {
    const memo = createMessageMemo<Body, string>({ same: sameBody, weight: bodyWeight });
    const compute = counter();

    for (let i = 0; i < 5; i += 1) expect(memo.get('m1', { html: '<p>a</p>' }, compute)).toBe('derived:<p>a</p>');

    expect(compute).toHaveBeenCalledTimes(1);
  });

  // Breaks: a body that lands later (or a re-fetched message whose content
  // changed) keeps the answer worked out for the old content.
  it('computes again when the inputs change, and never answers with the old value', () => {
    const memo = createMessageMemo<Body, string>({ same: sameBody, weight: bodyWeight });
    const compute = counter();

    memo.get('m1', { html: '' }, compute);
    expect(memo.get('m1', { html: '<p>the body</p>' }, compute)).toBe('derived:<p>the body</p>');

    expect(compute).toHaveBeenCalledTimes(2);
  });

  // Breaks: two messages with the same content would share one id's entry if
  // the id were not part of the key — and the multi-account case is exactly
  // that (one mail delivered to two of the reader's accounts).
  it('keeps each message to its own entries', () => {
    const memo = createMessageMemo<Body, string>({ same: () => true, weight: bodyWeight });
    const compute = vi.fn((input: Body) => input.html);

    expect(memo.get('acct-a/m1', { html: 'first' }, compute)).toBe('first');
    expect(memo.get('acct-b/m1', { html: 'second' }, compute)).toBe('second');

    expect(compute).toHaveBeenCalledTimes(2);
  });

  // Breaks: the shield (with brand standing) and the banner (without) ask about
  // the same message with different inputs; one slot per id would make them
  // evict each other and recompute on every render.
  it('holds several inputs for one message without them evicting each other', () => {
    const memo = createMessageMemo<Body, string>({ same: sameBody, weight: bodyWeight });
    const compute = counter();

    for (let i = 0; i < 3; i += 1) {
      memo.get('m1', { html: 'with brand' }, compute);
      memo.get('m1', { html: 'without brand' }, compute);
    }

    expect(compute).toHaveBeenCalledTimes(2);
  });

  // Breaks: a message asked with endless different inputs grows without bound.
  it('keeps at most `variants` inputs per message, dropping the least recently used', () => {
    const memo = createMessageMemo<Body, string>({ same: sameBody, weight: bodyWeight, variants: 2 });
    const compute = counter();

    memo.get('m1', { html: 'a' }, compute);
    memo.get('m1', { html: 'b' }, compute);
    memo.get('m1', { html: 'a' }, compute); // a is now the most recent
    memo.get('m1', { html: 'c' }, compute); // drops b
    memo.get('m1', { html: 'a' }, compute);
    expect(compute).toHaveBeenCalledTimes(3);

    memo.get('m1', { html: 'b' }, compute);
    expect(compute).toHaveBeenCalledTimes(4);
  });

  // Breaks: an unbounded memo keeps every message ever opened (and its body)
  // for the rest of the session.
  it('forgets the least recently used message past its capacity', () => {
    const memo = createMessageMemo<Body, string>({ same: sameBody, weight: bodyWeight, capacity: 2 });
    const compute = counter();

    memo.get('m1', { html: '1' }, compute);
    memo.get('m2', { html: '2' }, compute);
    memo.get('m1', { html: '1' }, compute); // m1 is now the most recent
    memo.get('m3', { html: '3' }, compute); // drops m2
    expect(memo.size).toBe(2);

    memo.get('m1', { html: '1' }, compute);
    expect(compute).toHaveBeenCalledTimes(3);
    memo.get('m2', { html: '2' }, compute);
    expect(compute).toHaveBeenCalledTimes(4);
  });

  // Breaks: a failure is remembered as an answer (or wipes what was known), so
  // the next render shows nothing or a wrong value instead of trying again.
  it('remembers nothing when the computation throws, and keeps what it knew', () => {
    const memo = createMessageMemo<Body, string>({ same: sameBody, weight: bodyWeight });
    const compute = counter();
    memo.get('m1', { html: 'good' }, compute);

    const failing = vi.fn((): string => { throw new Error('parse failed'); });
    expect(() => memo.get('m1', { html: 'bad' }, failing)).toThrow('parse failed');
    expect(() => memo.get('m1', { html: 'bad' }, failing)).toThrow('parse failed');
    expect(failing).toHaveBeenCalledTimes(2);

    expect(memo.get('m1', { html: 'good' }, compute)).toBe('derived:good');
    expect(compute).toHaveBeenCalledTimes(1);
  });

  // Breaks: a throw on a message never seen before leaves an empty entry behind.
  it('leaves no entry for a first computation that throws', () => {
    const memo = createMessageMemo<Body, string>({ same: sameBody, weight: bodyWeight });

    expect(() => memo.get('m1', { html: 'x' }, () => { throw new Error('boom'); })).toThrow('boom');

    expect(memo.size).toBe(0);
  });

  it('forgets everything on clear', () => {
    const memo = createMessageMemo<Body, string>({ same: sameBody, weight: bodyWeight });
    const compute = counter();
    memo.get('m1', { html: 'a' }, compute);

    memo.clear();

    expect(memo.size).toBe(0);
    memo.get('m1', { html: 'a' }, compute);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  // Breaks: a zero or negative bound turns the memo into one that keeps nothing
  // (or throws), rather than the smallest working memo.
  it('treats a bound below one as one', () => {
    const memo = createMessageMemo<Body, string>({ same: sameBody, weight: bodyWeight, capacity: 0, variants: 0 });
    const compute = counter();

    memo.get('m1', { html: 'a' }, compute);
    memo.get('m1', { html: 'a' }, compute);

    expect(compute).toHaveBeenCalledTimes(1);
    expect(memo.size).toBe(1);
  });

  // Breaks: a hit keeps the input the value was first computed from. A
  // re-fetched message arrives as a new body equal to the old one, `===`
  // still matches, and the memo keeps the OLD copy alive beside the store's
  // new one, for every re-fetched message, for as long as the entry lives.
  it('keeps the input it was last asked with, not the one it first computed from', () => {
    const same = vi.fn(sameBody);
    const memo = createMessageMemo<Body, string>({ same, weight: bodyWeight });
    const first = { html: '<p>body</p>' };
    const refetched = { html: '<p>body</p>' };
    const later = { html: '<p>body</p>' };

    memo.get('m1', first, counter());
    memo.get('m1', refetched, counter());
    same.mockClear();
    memo.get('m1', later, counter());

    expect(same).toHaveBeenCalledTimes(1);
    expect(same.mock.calls[0]![0]).toBe(refetched);
  });

  // Breaks: the memo is bounded by message count alone, so a few long reply
  // chains (every body megabytes) keep hundreds of megabytes of text alive
  // after their threads are closed.
  it('forgets the least recently used message past its character budget', () => {
    const memo = createMessageMemo<Body, string>({ same: sameBody, weight: bodyWeight, maxWeight: 10 });
    const compute = counter();

    memo.get('m1', { html: 'aaaa' }, compute);
    memo.get('m2', { html: 'bbbb' }, compute);
    memo.get('m1', { html: 'aaaa' }, compute); // m1 is now the most recent
    memo.get('m3', { html: 'cccc' }, compute); // 12 characters: drops m2
    expect(memo.size).toBe(2);
    expect(compute).toHaveBeenCalledTimes(3);

    memo.get('m1', { html: 'aaaa' }, compute);
    memo.get('m3', { html: 'cccc' }, compute);
    expect(compute).toHaveBeenCalledTimes(3);
    memo.get('m2', { html: 'bbbb' }, compute);
    expect(compute).toHaveBeenCalledTimes(4);
  });

  // Breaks: a message heavier than the whole budget is recomputed on every
  // render, because it is dropped as soon as it is stored.
  it('keeps the message just asked about even when it alone is over the budget', () => {
    const memo = createMessageMemo<Body, string>({ same: sameBody, weight: bodyWeight, maxWeight: 3 });
    const compute = counter();

    memo.get('m1', { html: 'aaaa' }, compute);
    memo.get('m1', { html: 'aaaa' }, compute);
    expect(compute).toHaveBeenCalledTimes(1);

    memo.get('m2', { html: 'bbbb' }, compute); // drops m1, keeps m2
    expect(memo.size).toBe(1);
  });

  // Breaks: the shield and the banner ask about one message with the same
  // body; counted twice, a thread that fits would be evicted as it renders.
  it('weighs a message by its heaviest entry, not the sum of its entries', () => {
    interface Asked { html: string; brand: boolean }
    const memo = createMessageMemo<Asked, string>({
      same: (a, b) => a.html === b.html && a.brand === b.brand,
      weight: (input) => input.html.length,
      maxWeight: 10,
    });
    const compute = vi.fn((input: Asked) => input.html);

    memo.get('m1', { html: 'aaaaaa', brand: true }, compute);
    memo.get('m1', { html: 'aaaaaa', brand: false }, compute);
    memo.get('m2', { html: 'bbbb', brand: true }, compute); // 6 + 4 = 10: both stay
    memo.get('m1', { html: 'aaaaaa', brand: true }, compute);
    memo.get('m1', { html: 'aaaaaa', brand: false }, compute);
    expect(memo.size).toBe(2);
    expect(compute).toHaveBeenCalledTimes(3);
  });

  // Breaks: an entry pushed out of its message's variants keeps counting
  // against the budget, which then evicts messages it does not hold.
  it('stops counting an entry once it is dropped from its message', () => {
    const memo = createMessageMemo<Body, string>({ same: sameBody, weight: bodyWeight, maxWeight: 8, variants: 1 });
    const compute = counter();

    memo.get('m1', { html: 'aaaaaaaa' }, compute);
    memo.get('m1', { html: 'b' }, compute); // replaces the 8-character entry
    memo.get('m2', { html: 'cccccc' }, compute); // 1 + 6 = 7: both stay
    memo.get('m1', { html: 'b' }, compute);
    expect(compute).toHaveBeenCalledTimes(3);
  });

  // Breaks: the budget is too small for a long reply chain, so opening one
  // recomputes every message on every render again (the freeze the memos
  // exist to end). 56 messages, the newest 2.7 MB, each a reply longer than
  // the one before: about 77 million characters.
  it('holds every message of a 56-message, 2.7 MB reply chain', () => {
    interface Sized { id: number; size: number }
    const memo = createMessageMemo<Sized, number>({ same: (a, b) => a.id === b.id, weight: (input) => input.size });
    const compute = vi.fn((input: Sized) => input.size);
    const thread = Array.from({ length: 56 }, (_, i) => ({ id: i, size: Math.round(((i + 1) * 2_700_000) / 56) }));
    expect(thread.reduce((sum, message) => sum + message.size, 0)).toBeLessThan(MESSAGE_MEMO_CHARACTERS);

    for (let render = 0; render < 3; render += 1) {
      for (const message of thread) memo.get(`m${message.id}`, message, compute);
    }

    expect(compute).toHaveBeenCalledTimes(56);
    expect(memo.size).toBe(56);
  });

  // Breaks: clear leaves the old total behind, and the emptied memo evicts as
  // if it were still full.
  it('starts its budget again after clear', () => {
    const memo = createMessageMemo<Body, string>({ same: sameBody, weight: bodyWeight, maxWeight: 8 });
    const compute = counter();
    memo.get('m1', { html: 'aaaaaaaa' }, compute);
    memo.clear();

    memo.get('m2', { html: 'bbbb' }, compute);
    memo.get('m3', { html: 'cccc' }, compute);
    expect(memo.size).toBe(2);
  });
});

describe('createMessageMemo — the open thread (pins)', () => {
  interface Sized { id: number; size: number }
  const sameSized = (a: Sized, b: Sized) => a.id === b.id;
  const sizeOf = (input: Sized) => input.size;
  /** The real chain: 56 messages, 127,889,595 characters over their bodies. */
  const longChain = () => Array.from({ length: 56 }, (_, i) => ({ id: i, size: Math.round(127_889_595 / 56) }));

  // Breaks: the List view freeze. A thread heavier than the budget pushed its
  // own oldest messages out on every pass, so every render recomputed (and
  // re-parsed) all 56 bodies: 3.3 s per view switch, 2.2 s per star.
  it('computes each message of an open thread heavier than the budget once, however often it renders', () => {
    const pins = createOpenMessages();
    const memo = createMessageMemo<Sized, number>({ same: sameSized, weight: sizeOf, pins });
    const compute = vi.fn(sizeOf);
    const thread = longChain();
    expect(thread.reduce((sum, message) => sum + message.size, 0)).toBeGreaterThan(MESSAGE_MEMO_CHARACTERS);
    pins.set(thread.map((message) => `m${message.id}`));

    for (let render = 0; render < 3; render += 1) {
      for (const message of thread) memo.get(`m${message.id}`, message, compute);
    }

    expect(compute).toHaveBeenCalledTimes(56);
    expect(memo.size).toBe(56);
  });

  // Breaks: nothing — this is the bound doing its job for a thread that is
  // NOT open. Kept beside the test above so the difference pins make is on
  // record: the same passes without them recompute every message every time.
  it('recomputes every pass when the same heavy thread is not pinned', () => {
    const memo = createMessageMemo<Sized, number>({ same: sameSized, weight: sizeOf });
    const compute = vi.fn(sizeOf);
    const thread = longChain();

    for (let render = 0; render < 3; render += 1) {
      for (const message of thread) memo.get(`m${message.id}`, message, compute);
    }

    expect(compute).toHaveBeenCalledTimes(56 * 3);
  });

  // Breaks: a closed long thread keeps all of its text alive until some view
  // happens to ask about another message, instead of going back within the
  // budget the moment it closes.
  it('goes back within its bounds as soon as the thread closes, keeping the newest message', () => {
    const pins = createOpenMessages();
    const memo = createMessageMemo<Body, string>({ same: sameBody, weight: bodyWeight, maxWeight: 5, pins });
    const compute = counter();
    pins.set(['m1', 'm2', 'm3']);
    memo.get('m1', { html: 'aaaa' }, compute);
    memo.get('m2', { html: 'bbbb' }, compute);
    memo.get('m3', { html: 'cccc' }, compute);
    expect(memo.size).toBe(3);

    pins.set([]);

    expect(memo.size).toBe(1);
    memo.get('m3', { html: 'cccc' }, compute);
    expect(compute).toHaveBeenCalledTimes(3);
  });

  // Breaks: opening another thread drops the new thread's messages to make
  // room for the old one's, or the other way round, keeps the old one whole.
  it('drops the closed thread, not the newly opened one, when threads change', () => {
    const pins = createOpenMessages();
    const memo = createMessageMemo<Body, string>({ same: sameBody, weight: bodyWeight, maxWeight: 8, pins });
    const compute = counter();
    pins.set(['a1', 'a2']);
    memo.get('a1', { html: 'aaaa' }, compute);
    memo.get('a2', { html: 'aaaa' }, compute);

    pins.set(['b1', 'b2']);
    memo.get('b1', { html: 'bbbb' }, compute);
    memo.get('b2', { html: 'bbbb' }, compute);

    expect(memo.size).toBe(2);
    memo.get('b1', { html: 'bbbb' }, compute);
    memo.get('b2', { html: 'bbbb' }, compute);
    expect(compute).toHaveBeenCalledTimes(4);
  });

  // Breaks: an open message is evicted because it happens to be the least
  // recently used, while a closed one it outranks stays.
  it('drops the least recently used message that is not open, passing over open ones', () => {
    const pins = createOpenMessages();
    const memo = createMessageMemo<Body, string>({ same: sameBody, weight: bodyWeight, maxWeight: 8, pins });
    const compute = counter();
    pins.set(['m1']);
    memo.get('m1', { html: 'aaaa' }, compute); // oldest, but open
    memo.get('m2', { html: 'bbbb' }, compute);
    memo.get('m3', { html: 'cccc' }, compute); // 12 characters: drops m2, not m1

    memo.get('m1', { html: 'aaaa' }, compute);
    memo.get('m3', { html: 'cccc' }, compute);
    expect(compute).toHaveBeenCalledTimes(3);
    memo.get('m2', { html: 'bbbb' }, compute);
    expect(compute).toHaveBeenCalledTimes(4);
  });

  // Breaks: an open thread longer than `capacity` messages (the strip memos
  // hold 200) thrashes on the count bound the way a heavy one did on weight.
  it('holds every open message past its capacity too', () => {
    const pins = createOpenMessages();
    const memo = createMessageMemo<Body, string>({ same: sameBody, weight: bodyWeight, capacity: 2, pins });
    const compute = counter();
    pins.set(['m1', 'm2', 'm3']);

    for (let render = 0; render < 2; render += 1) {
      for (const id of ['m1', 'm2', 'm3']) memo.get(id, { html: id }, compute);
    }

    expect(compute).toHaveBeenCalledTimes(3);
    expect(memo.size).toBe(3);
  });

  // Breaks: a message asked about while the open thread fills the budget (a
  // reply just sent, a message from another view) is dropped as soon as it is
  // stored and recomputed on every render.
  it('still keeps the message just asked about when open messages fill the budget', () => {
    const pins = createOpenMessages();
    const memo = createMessageMemo<Body, string>({ same: sameBody, weight: bodyWeight, maxWeight: 8, pins });
    const compute = counter();
    pins.set(['m1', 'm2']);
    memo.get('m1', { html: 'aaaa' }, compute);
    memo.get('m2', { html: 'bbbb' }, compute);

    memo.get('m3', { html: 'cccc' }, compute);
    memo.get('m3', { html: 'cccc' }, compute);
    expect(compute).toHaveBeenCalledTimes(3);
    expect(memo.size).toBe(3);

    memo.get('m4', { html: 'dddd' }, compute); // m3 is no longer the newest
    expect(memo.size).toBe(3);
    memo.get('m3', { html: 'cccc' }, compute);
    expect(compute).toHaveBeenCalledTimes(5);
  });

  // Breaks: opening a thread (pins added, none released) evicts or reorders
  // anything, or closing one the memo never saw drops messages within bounds.
  it('changes nothing it holds when pins come and go within its bounds', () => {
    const pins = createOpenMessages();
    const memo = createMessageMemo<Body, string>({ same: sameBody, weight: bodyWeight, maxWeight: 100, pins });
    const compute = counter();
    memo.get('m1', { html: 'aaaa' }, compute);
    memo.get('m2', { html: 'bbbb' }, compute);

    pins.set(['x1', 'x2']);
    pins.set([]);

    expect(memo.size).toBe(2);
    memo.get('m1', { html: 'aaaa' }, compute);
    memo.get('m2', { html: 'bbbb' }, compute);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  // Breaks: after clear, a release keeps a message that was forgotten as the
  // "newest", or throws on an empty memo.
  it('applies its bounds on release after clear without error', () => {
    const pins = createOpenMessages();
    const memo = createMessageMemo<Body, string>({ same: sameBody, weight: bodyWeight, maxWeight: 4, pins });
    pins.set(['m1']);
    memo.get('m1', { html: 'aaaa' }, counter());
    memo.clear();

    expect(() => pins.set([])).not.toThrow();
    expect(memo.size).toBe(0);
  });
});
