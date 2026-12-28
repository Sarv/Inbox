/**
 * Group rows into per-folder lists — one FETCH per folder instead of one per
 * message. Pure, so the batching is testable without a socket.
 */
export function groupByFolder<T extends { folderPath: string }>(rows: readonly T[]): Map<string, T[]> {
  const byFolder = new Map<string, T[]>();
  for (const row of rows) {
    const list = byFolder.get(row.folderPath) ?? [];
    list.push(row);
    byFolder.set(row.folderPath, list);
  }
  return byFolder;
}
