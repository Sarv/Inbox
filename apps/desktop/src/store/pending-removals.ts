/**
 * Mail the user took off the lists (archive, delete, spam, move) while main has
 * not answered yet. Until then the database still has it where it was, so a read
 * that began before the answer finds it there: the conversation just archived
 * came back on screen, and stayed until the next refresh.
 *
 * Kept per store. A removal says when it begins and when it is answered; a read
 * says when it begins and ends, and leaves out what was removed around it.
 */
interface Removal { ids: Set<string>; readMeanwhile: boolean }
interface Pending { removals: Set<Removal>; reads: Set<Set<string>> }

const pendingByStore = new WeakMap<object, Pending>();

function pendingOf(store: object): Pending {
  let pending = pendingByStore.get(store);
  if (!pending) {
    pending = { removals: new Set(), reads: new Set() };
    pendingByStore.set(store, pending);
  }
  return pending;
}

/** The mail of every removal main has not answered. */
export const pendingRemovalIds = (store: object): Set<string> =>
  new Set([...pendingOf(store).removals].flatMap((removal) => [...removal.ids]));

interface BegunRemoval {
  (failedIds?: Iterable<string>): boolean;
  /**
   * Main has filed these where the action puts them, though its answer still
   * waits for the mail server. The database is right about them from now on: a
   * read that begins now shows them where they are (moved mail stays in a list
   * of every folder), one that is running still leaves them out.
   */
  placed: (ids: Iterable<string>) => void;
}

/**
 * `ids` leave the lists now. Call the result with main's answer: the ids it could
 * not do are let through again. It tells whether a read ran meanwhile, whose
 * rows then have to be read once more to be what the database says.
 */
export function beginRemoval(store: object, ids: Iterable<string>): BegunRemoval {
  const { removals, reads } = pendingOf(store);
  const removal: Removal = { ids: new Set(ids), readMeanwhile: reads.size > 0 };
  removals.add(removal);
  for (const hidden of reads) for (const id of removal.ids) hidden.add(id);
  const answered = (failedIds: Iterable<string> = []) => {
    removals.delete(removal);
    for (const id of failedIds) for (const hidden of reads) hidden.delete(id);
    return removal.readMeanwhile;
  };
  return Object.assign(answered, {
    placed: (filed: Iterable<string>) => { for (const id of filed) removal.ids.delete(id); },
  });
}

/** Run a read of a list. `hidden` holds the ids to leave out of its answer, those removed while it runs included. */
export async function readAroundRemovals<T>(store: object, read: (hidden: ReadonlySet<string>) => Promise<T>): Promise<T> {
  const { removals, reads } = pendingOf(store);
  const hidden = pendingRemovalIds(store);
  for (const removal of removals) removal.readMeanwhile = true;
  reads.add(hidden);
  try {
    return await read(hidden);
  } finally {
    reads.delete(hidden);
  }
}
