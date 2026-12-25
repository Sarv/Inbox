import { useRef } from 'react';

/**
 * The React key of an inline composer: one instance per message it answers and
 * per draft handed to it.
 *
 * A composer reads its draft once, when it mounts. Handing another draft to one
 * that is already open (Undo of an earlier reply while a new one is being
 * written) therefore showed nothing, while Discard and Send went on to clean up
 * the draft that was handed over. With a new key the open one closes, which
 * saves its text as a draft, and the other opens.
 *
 * A draft that merely goes away does not count: the reader drops it once it has
 * been read, and the text being written must stay.
 */
export function useComposerInstance(targetId: string, draft: object | null | undefined): string {
  const seen = useRef({ draft, count: 0 });
  if (draft && seen.current.draft !== draft) seen.current = { draft, count: seen.current.count + 1 };
  return `${targetId}:${seen.current.count}`;
}
