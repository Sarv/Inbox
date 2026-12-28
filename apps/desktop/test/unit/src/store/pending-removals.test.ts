import { describe, expect, it } from 'vitest';

import { beginRemoval, pendingRemovalIds, readAroundRemovals } from '../../../../src/store/pending-removals';

/**
 * Mail that left the lists before main has answered, and the reads that run
 * meanwhile. What the user sees of it is in all-inboxes-view.test.tsx.
 */

/** A read that is under way; `end` answers with the ids it leaves out by then. */
function read(store: object) {
  let answer!: () => void;
  const running = readAroundRemovals(store, async (hidden) => {
    await new Promise<void>((done) => { answer = done; });
    return [...hidden].sort();
  });
  return { end: () => { answer(); return running; } };
}

describe('a read of a list, and mail taken off it', () => {
  // Breaks: an archived conversation comes back with a read from before, or from
  // while main was at it; or one that is long done hides mail that came back.
  it('leaves out what was taken before it and while it ran, until main has answered', async () => {
    const store = {};
    const answered = beginRemoval(store, ['before']);
    const first = read(store);
    beginRemoval(store, ['during']);
    expect(await first.end()).toEqual(['before', 'during']);
    answered();
    expect([...pendingRemovalIds(store)]).toEqual(['during']);
    expect(await read(store).end()).toEqual(['during']);
    // Another window's store knows nothing of it.
    expect(await read({}).end()).toEqual([]);
  });

  // Breaks: an archive main refused is put back, and taken away again by a read
  // that had begun before the refusal.
  it('lets through what main refused, and still leaves out what it did', async () => {
    const store = {};
    const running = read(store);
    beginRemoval(store, ['done', 'refused'])(['refused']);
    expect(await running.end()).toEqual(['done']);
    expect(pendingRemovalIds(store).size).toBe(0);
  });

  // Breaks: after a move out of a list of every folder the page is empty until a
  // slow mail server has followed, because the moved mail is still left out of it;
  // or mail main has not filed yet comes back for a moment.
  it('shows filed mail where it is now, before the mail server has followed', async () => {
    const store = {};
    const running = read(store);
    const answered = beginRemoval(store, ['filed', 'waits']);
    answered.placed(['filed', 'not-ours']);
    expect(await read(store).end()).toEqual(['waits']);
    // It began before the mail was filed, and may have found it in its old folder.
    expect(await running.end()).toEqual(['filed', 'waits']);
    // The rows are read once more when the answer is there: a refused one is back.
    expect(answered(['filed'])).toBe(true);
    expect(pendingRemovalIds(store).size).toBe(0);
  });

  // Breaks: the list is a row short after an archive, or is read again after
  // every one of them for nothing.
  it('tells whether a read ran meanwhile', async () => {
    const store = {};
    expect(beginRemoval(store, ['a'])()).toBe(false);
    const running = read(store);
    expect(beginRemoval(store, ['a'])()).toBe(true);
    await running.end();
    const answered = beginRemoval(store, ['a']);
    await read(store).end();
    expect(answered()).toBe(true);
    expect(beginRemoval(store, ['a'])()).toBe(false);
  });

  // Breaks: a read that throws is waited for until the app is closed.
  it('is over when it fails', async () => {
    const store = {};
    await expect(readAroundRemovals(store, async () => { throw new Error('no'); })).rejects.toThrow('no');
    expect(beginRemoval(store, ['a'])()).toBe(false);
  });
});
