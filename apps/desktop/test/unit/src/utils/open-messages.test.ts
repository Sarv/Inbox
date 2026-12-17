import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core/logger';
import { describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { createOpenMessages, trackOpenThread } from '../../../../src/utils/open-messages';

/**
 * The registry of the reader's open messages, which the per-message memos
 * never drop for size.
 *
 * What breaks if this goes red: either the open thread is not pinned (a long
 * reply chain recomputes every message's security verdict, image walk and
 * quote strip on every render again: seconds per view switch or star), or a
 * closed thread stays pinned and its megabytes of text are never let go.
 */

describe('createOpenMessages', () => {
  // Breaks: the memos ask about the wrong set: the previous thread stays
  // pinned beside the new one, or the new one is not pinned at all.
  it('names exactly the messages it was last given', () => {
    const open = createOpenMessages();
    expect(open.has('m1')).toBe(false);

    open.set(['m1', 'm2']);
    expect(open.has('m1')).toBe(true);
    expect(open.has('m2')).toBe(true);

    open.set(['m3']);
    expect(open.has('m1')).toBe(false);
    expect(open.has('m3')).toBe(true);
  });

  // Breaks: every store update that touches the thread (a body landing, a
  // star) makes every memo walk its entries, or a closed thread is never
  // shrunk because nobody heard that it closed.
  it('tells its listeners only when a message stops being open', () => {
    const open = createOpenMessages();
    const listener = vi.fn();
    open.onRelease(listener);

    open.set(['m1', 'm2']); // opened
    open.set(['m1', 'm2']); // the same thread re-rendered
    open.set(['m1', 'm2', 'm3']); // a reply arrived
    expect(listener).not.toHaveBeenCalled();

    open.set(['m3']); // m1 and m2 closed
    expect(listener).toHaveBeenCalledTimes(1);

    open.set([]);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  // Breaks: a memo that is thrown away (a test's, a future per-window one)
  // keeps being called after it unsubscribed.
  it('stops telling a listener once it unsubscribes', () => {
    const open = createOpenMessages();
    const listener = vi.fn();
    const unsubscribe = open.onRelease(listener);
    open.set(['m1']);

    unsubscribe();
    open.set([]);

    expect(listener).not.toHaveBeenCalled();
  });

  // Breaks: one memo's failure while shrinking stops the others from
  // shrinking, or throws out of the store update that closed the thread
  // (the thread switch itself fails). The log line names the failure's class
  // only: whatever threw may have quoted a body.
  it('keeps telling the other listeners, and does not throw, when one fails', () => {
    const open = createOpenMessages();
    const after = vi.fn();
    open.onRelease(() => { throw new Error('SENTINEL-BODY-TEXT'); });
    open.onRelease(after);
    open.set(['m1']);

    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      expect(() => open.set([])).not.toThrow();
    } finally {
      logs.stop();
    }

    expect(after).toHaveBeenCalledTimes(1);
    expect(logs.containing('release listener failed')).toHaveLength(1);
    expect(logs.containing('SENTINEL-BODY-TEXT')).toEqual([]);
  });
});

describe('trackOpenThread', () => {
  interface State { threadEmails: Array<{ id: string }>; starred: number }
  const makeStore = (threadEmails: Array<{ id: string }> = []) =>
    create<State>()(() => ({ threadEmails, starred: 0 }));

  // Breaks: a thread already open when the tracker starts (the store is made
  // with one) is not pinned until it changes.
  it('pins the thread the store already has open', () => {
    const open = createOpenMessages();
    trackOpenThread(makeStore([{ id: 'm1' }]), open);

    expect(open.has('m1')).toBe(true);
  });

  // Breaks: opening a thread does not pin it, or closing one leaves it pinned.
  it('follows the open thread as it changes', () => {
    const open = createOpenMessages();
    const store = makeStore();
    trackOpenThread(store, open);

    store.setState({ threadEmails: [{ id: 'a1' }, { id: 'a2' }] });
    expect(open.has('a2')).toBe(true);

    store.setState({ threadEmails: [{ id: 'b1' }] });
    expect(open.has('a1')).toBe(false);
    expect(open.has('b1')).toBe(true);

    store.setState({ threadEmails: [] });
    expect(open.has('b1')).toBe(false);
  });

  // Breaks: the first render of a newly opened thread runs before its
  // messages are pinned, and on a long thread that first pass thrashes.
  // Components subscribe after the store is made, so they hear after this.
  it('has pinned the new thread before any later subscriber hears of it', () => {
    const open = createOpenMessages();
    const store = makeStore();
    trackOpenThread(store, open);
    const seen: boolean[] = [];
    store.subscribe((state) => seen.push(open.has(state.threadEmails[0]?.id ?? '')));

    store.setState({ threadEmails: [{ id: 'm1' }] });

    expect(seen).toEqual([true]);
  });

  // Breaks: every unrelated store update (a sync tick, a counter) rebuilds the
  // pin set from the thread.
  it('leaves the pins alone when something other than the thread changes', () => {
    const open = createOpenMessages();
    const set = vi.spyOn(open, 'set');
    const store = makeStore([{ id: 'm1' }]);
    trackOpenThread(store, open);
    set.mockClear();

    store.setState({ starred: 1 });

    expect(set).not.toHaveBeenCalled();
  });

  // Breaks: a tracker that is stopped keeps pinning threads.
  it('stops following the store once unsubscribed', () => {
    const open = createOpenMessages();
    const store = makeStore();
    const stop = trackOpenThread(store, open);

    stop();
    store.setState({ threadEmails: [{ id: 'm1' }] });

    expect(open.has('m1')).toBe(false);
  });
});
