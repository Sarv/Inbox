import { foldText } from '@sarvinbox/core';
import type Database from 'better-sqlite3';

const prepared = new WeakSet<Database.Database>();

/**
 * Make `fold_text(x)` ({@link foldText}) known to this connection. SQLite's own
 * LIKE and LOWER ignore case for A-Z only, and accents never. Call it before
 * preparing a statement that uses the function: a function belongs to one
 * connection, so nothing stored (an index, a view, a trigger) may use it.
 */
export function withFoldText(db: Database.Database): Database.Database {
  if (!prepared.has(db)) {
    // Each word of a search asks for the same row's text again, one after the other.
    let last = '';
    let folded = '';
    db.function('fold_text', { deterministic: true }, (value: unknown) => {
      if (typeof value !== 'string') return value;
      if (value !== last) { folded = foldText(value); last = value; }
      return folded;
    });
    prepared.add(db);
  }
  return db;
}
