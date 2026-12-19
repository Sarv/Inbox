/**
 * Which messages are open in the reader right now: the pins the per-message
 * memos (message-memo.ts) never drop for size.
 *
 * The open thread's views ask about every one of its messages on every
 * render. A memo that dropped some of them for its size budget recomputed them
 * on the next pass, and in a long reply chain heavier than the budget that was
 * every message, on every render (seconds each in the List view). The open
 * thread's bodies are held by the store anyway, so pinning them costs only the
 * derived values; once the thread closes, the memos' bounds apply again.
 */
import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';

import type { MessagePins } from './message-memo';

const log = createLogger('OpenMessages');

export interface OpenMessages extends MessagePins {
  /**
   * The messages open from now on, replacing the ones before. Listeners hear
   * of it only when some message stopped being open.
   */
  set(ids: Iterable<string>): void;
}

export function createOpenMessages(): OpenMessages {
  let open = new Set<string>();
  const listeners = new Set<() => void>();

  return {
    has: (id) => open.has(id),
    set(ids) {
      const next = new Set(ids);
      let released = false;
      for (const id of open) {
        if (!next.has(id)) {
          released = true;
          break;
        }
      }
      open = next;
      if (!released) return;
      // Called from inside a store update: one listener's failure must neither
      // stop the others nor break the update that closed the thread.
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch (error) {
          log.error('release listener failed', errorDiagnostic(error));
        }
      }
    },
    onRelease(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The reader's open messages, shared by every message memo. */
export const openMessages = createOpenMessages();

interface OpenThreadState {
  threadEmails: ReadonlyArray<{ id: string }>;
}

/**
 * Keep `registry` naming the messages of the thread the store has open.
 *
 * Subscribed once, when the store is made, so it runs on every change before
 * any component renders it: the first pass over a newly opened thread already
 * finds its messages pinned.
 */
export function trackOpenThread<S extends OpenThreadState>(
  store: { getState(): S; subscribe(listener: (state: S, previous: S) => void): () => void },
  registry: OpenMessages = openMessages,
): () => void {
  registry.set(store.getState().threadEmails.map((email) => email.id));
  return store.subscribe((state, previous) => {
    if (state.threadEmails !== previous.threadEmails) {
      registry.set(state.threadEmails.map((email) => email.id));
    }
  });
}
