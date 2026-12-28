// A folder that has another name on the server now.
//
// Its path is written in more places than its own row: it is the tag on each of
// its mails, and it names the folder in waiting actions and in filters. They all
// change in one transaction. Half of it done, the folder would be open and empty,
// or an action would be sent to a folder that is not there.

import { DESTINATION_MARK_KEY, isAppTag, sanitizeTagName, type FilterAction } from '@sarvinbox/core';
import type Database from 'better-sqlite3';

import { EMAIL_TAGS_TABLE, hasTagClause, labelTagsIn } from './tag-membership';

/** What a waiting action's data says about a folder: where a move goes, the label (a folder) it sets. */
const FOLDER_NAMES_IN_ACTIONS = ['destPath', 'label'] as const;

/**
 * Give the folder `id` the name the server has for it. False, and nothing
 * changed, when it is not known here or another folder has that path.
 */
export function renameFolder(db: Database.Database, id: string, to: { path: string; name: string }): boolean {
  return db.transaction((): boolean => {
    const folder = db.prepare('SELECT path FROM folders WHERE id = ?').get(id) as { path: string } | undefined;
    if (!folder || db.prepare('SELECT 1 FROM folders WHERE path = ? AND id != ?').get(to.path, id)) return false;
    db.prepare('UPDATE folders SET path = ?, name = ? WHERE id = ?').run(to.path, to.name, id);
    renameOnMail(db, sanitizeTagName(folder.path), sanitizeTagName(to.path));
    renameInActions(db, folder.path, to.path);
    renameInFilters(db, folder.path, to.path);
    return true;
  })();
}

/**
 * The tag `from` on every mail that has it. One that is also a label's, a
 * category's or a flag's stays beside the new one: it says that too.
 */
function renameOnMail(db: Database.Database, from: string, to: string): void {
  if (from === to) return;
  const names = { from: `|${from}|`, to: `|${to}|` };
  const usedElsewhere = isAppTag(from)
    || labelTagsIn(db).has(from)
    || !!db.prepare('SELECT 1 FROM ai_category_definitions WHERE slug = ?').get(from);
  db.prepare(`
    UPDATE emails SET tags = ${usedElsewhere ? 'tags || substr(@to, 2)' : `replace(tags, @from, CASE WHEN instr(tags, @to) > 0 THEN '|' ELSE @to END)`}
    WHERE ${hasTagClause().replace('?', '@tag')} ${usedElsewhere ? `AND id NOT IN (SELECT email_id FROM ${EMAIL_TAGS_TABLE} WHERE tag = @newTag)` : ''}
  `).run({ ...(usedElsewhere ? { to: names.to, newTag: to } : names), tag: from });
  // Where a snoozed mail goes back to.
  db.prepare(`
    UPDATE emails SET snooze_original_tags = replace(snooze_original_tags, @from, CASE WHEN instr(snooze_original_tags, @to) > 0 THEN '|' ELSE @to END)
    WHERE snooze_until IS NOT NULL AND instr(snooze_original_tags, @from) > 0
  `).run(names);
}

function renameInActions(db: Database.Database, from: string, to: string): void {
  db.prepare('UPDATE OR REPLACE pending_operations SET folder_path = ? WHERE folder_path = ?').run(to, from);
  const save = db.prepare('UPDATE pending_operations SET data = ? WHERE id = ?');
  for (const row of db.prepare('SELECT id, data FROM pending_operations WHERE data IS NOT NULL').all() as Array<{ id: number; data: string }>) {
    const data = parsed<Record<string, unknown>>(row.data);
    const renamed: Record<string, unknown> = Object.fromEntries(FOLDER_NAMES_IN_ACTIONS.filter((field) => data?.[field] === from).map((field) => [field, to]));
    // What the queue noted of that folder before it copied mail there: without it the mail is copied a second time.
    // Archive, Trash and Spam have only that: they name no folder.
    const mark = data?.[DESTINATION_MARK_KEY] as { path?: unknown } | null | undefined;
    if (mark?.path === from) renamed[DESTINATION_MARK_KEY] = { ...mark, path: to };
    if (Object.keys(renamed).length > 0) save.run(JSON.stringify({ ...data, ...renamed }), row.id);
  }
}

function renameInFilters(db: Database.Database, from: string, to: string): void {
  const save = db.prepare('UPDATE filter_rules SET actions = ?, updated_at = unixepoch() WHERE id = ?');
  const movesThere = (action: FilterAction | null) => action?.type === 'moveToFolder' && action.value === from;
  for (const row of db.prepare("SELECT id, actions FROM filter_rules WHERE instr(actions, 'moveToFolder') > 0").all() as Array<{ id: string; actions: string }>) {
    const actions = parsed<FilterAction[]>(row.actions);
    if (!Array.isArray(actions) || !actions.some(movesThere)) continue;
    save.run(JSON.stringify(actions.map((action) => (movesThere(action) ? { ...action, value: to } : action))), row.id);
  }
}

/** A stored JSON value; null for one that cannot be read, which must not keep the folder from its new name. */
function parsed<T>(json: string): T | null {
  try {
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}
