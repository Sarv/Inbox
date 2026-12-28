/**
 * Tells the open composers which messages the user just deleted: one of them may be the
 * saved draft of what is being written. Without it, deleting a draft from the reader or
 * the list closed its composer, and the composer saved the edited text on closing: the
 * deleted draft was back.
 *
 * A delete is not over when it is asked for: main can refuse it, and Undo takes it back.
 * `gone` answers how it ended, so nothing that was written is thrown away before that.
 */
type Listener = (messageIds: ReadonlySet<string>, gone: Promise<boolean>) => void;

const composers = new Set<Listener>();

/** Called by each open composer; returns how to stop listening. */
export function onMessagesDeleted(listener: Listener): () => void {
  composers.add(listener);
  return () => { composers.delete(listener); };
}

/**
 * The user deleted these messages (their Message-IDs), once any question about it was
 * answered. Returns how to say how that ended: true when they are gone and Undo is no
 * longer on offer, false when main refused or the user took it back.
 */
export function messagesDeleted(messageIds: Iterable<string | null | undefined>): (gone: boolean) => void {
  let settle!: (gone: boolean) => void;
  const gone = new Promise<boolean>((resolve) => { settle = resolve; });
  const known = new Set([...messageIds].filter((id): id is string => !!id));
  if (known.size > 0) for (const listener of [...composers]) listener(known, gone);
  return settle;
}
