/**
 * Put the rows of `original` named by `ids` back into `current` where they were,
 * next to the neighbours that are still there. Rows that are present already stay
 * as they are, in their order. Answers `current` itself when nothing came back.
 */
export function restoreRows<T extends { id: string }>(current: T[], original: readonly T[], ids: ReadonlySet<string>): T[] {
  const restored = [...current];
  const present = new Set(current.map((row) => row.id));
  for (let index = 0; index < original.length; index++) {
    const row = original[index];
    if (!ids.has(row.id) || present.has(row.id)) continue;
    const nextId = original.slice(index + 1).find((next) => present.has(next.id))?.id;
    const priorId = original.slice(0, index).reverse().find((prior) => present.has(prior.id))?.id;
    const position = nextId
      ? restored.findIndex((next) => next.id === nextId)
      : priorId ? restored.findIndex((prior) => prior.id === priorId) + 1 : Math.min(index, restored.length);
    restored.splice(position, 0, row);
    present.add(row.id);
  }
  return restored.length === current.length ? current : restored;
}
