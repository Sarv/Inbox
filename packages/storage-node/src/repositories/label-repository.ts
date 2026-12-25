// Label Repository - CRUD for user-defined labels

import {
  categoryNames, generateId, isAllMailSuperset, isAppTag, labelFolderFinder, labelNameProblem, labelPath, renamedLabelName, sanitizeTagName, tagsOfLabel, UserFacingError,
  type FilterAction, type Label, type LabelInput,
} from '@sarvinbox/core';

import { BaseRepository } from './base-repository';
import { hasTagClause } from './tag-membership';

const DEFAULT_COLOR = '#2563eb';

interface StoredFolder { id: string; path: string; name: string; specialUse: string | null }

export class LabelRepository extends BaseRepository {
  /** The labels these rows are, each with the folders on the mail server that are it. */
  private toLabels(rows: any[]): Label[] {
    if (rows.length === 0) return [];
    const folders = this.folders();
    const foldersOf = labelFolderFinder(folders);
    return rows.map((row) => {
      const tag = sanitizeTagName(row.name);
      const serverFolders = row.synced_to_server ? foldersOf(row.name) : folders.filter((folder) => folder.path === tag);
      return {
        id: row.id,
        name: row.name,
        color: row.color || DEFAULT_COLOR,
        syncedToServer: !!row.synced_to_server,
        ...(serverFolders.length > 0 ? { serverFolders: serverFolders.map(({ id, path }) => ({ id, path })) } : {}),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
  }

  list(): Label[] {
    return this.toLabels(this.db.prepare('SELECT * FROM labels ORDER BY name COLLATE NOCASE ASC').all());
  }

  get(id: string): Label | null {
    return this.toLabels(this.db.prepare('SELECT * FROM labels WHERE id = ?').all(id))[0] ?? null;
  }

  /** The folders whose mail a list of the tag `name` holds as well: those of the label of that name. */
  folderPathsOf(name: string): string[] {
    const labels = this.toLabels(this.db.prepare('SELECT * FROM labels WHERE name = ?').all(name));
    return labels.flatMap((label) => tagsOfLabel(label)).filter((tag) => tag !== sanitizeTagName(name));
  }

  /**
   * Why a new label cannot have this name (a sentence for the user), or
   * undefined. `except`: labels that are being renamed, whose own names are
   * free. `ownFolder`: its folder was just made on the server for it.
   */
  nameProblem(name: string, { except, ownFolder = false }: { except?: ReadonlySet<string>; ownFolder?: boolean } = {}): string | undefined {
    const path = labelPath(name).toLowerCase();
    if (this.list().some((label) => !except?.has(label.id) && labelPath(label.name).toLowerCase() === path)) {
      return `There is already a label "${name}". Choose another name.`;
    }
    return ownFolder ? undefined : labelNameProblem(name, this.folders(), categoryNames(this.categories()));
  }

  private folders(): StoredFolder[] {
    return this.db.prepare('SELECT id, path, name, special_use AS specialUse FROM folders').all() as StoredFolder[];
  }

  private categories(): Array<{ slug: string; name: string | null }> {
    return this.db.prepare('SELECT slug, name FROM ai_category_definitions').all() as Array<{ slug: string; name: string | null }>;
  }

  /**
   * On which mail a label's tag stays when the label gives it up, because it says
   * something else there: on `all` of it when it is a category's or a flag's as
   * well, and when it is a folder's, on the mail of that folder (its id). The rest
   * only had the label, and would be listed in the folder too. On Gmail a message
   * is in many folders at once and has nothing but these tags to say so.
   */
  private keptOn(): (tag: string) => 'all' | { folderId: string } | null {
    const folders = this.folders();
    const folderIds = new Map(folders.map((folder) => [folder.path, folder.id]));
    const inMany = folders.some(isAllMailSuperset);
    const categories = new Set(this.categories().map((category) => category.slug));
    return (tag) => {
      if (categories.has(tag) || isAppTag(tag)) return 'all';
      const folderId = folderIds.get(tag);
      if (folderId === undefined) return null;
      return inMany ? 'all' : { folderId };
    };
  }

  /** Take the tag `old` off all mail but that of the folder `keep`, or put `replacement` in its place. */
  private changeTag(old: string, replacement: string | null, keep: { folderId: string } | null): void {
    this.db.prepare(`
      UPDATE emails SET tags = CASE
        WHEN @new IS NULL OR instr(tags, @new) > 0 THEN replace(tags, @old, '|')
        ELSE replace(tags, @old, @new) END
      WHERE ${hasTagClause().replace('?', '@tag')} AND folder_id IS NOT @keep`)
      .run({ tag: old, old: `|${old}|`, new: replacement === null ? null : `|${replacement}|`, keep: keep?.folderId ?? null });
  }

  /** @throws UserFacingError when the name is taken, or one the app uses itself. */
  create(input: LabelInput, syncedToServer = false): Label {
    const problem = this.nameProblem(input.name.trim(), { ownFolder: syncedToServer });
    if (problem) throw new UserFacingError(problem);
    const id = generateId();
    const now = this.now();
    this.db
      .prepare('INSERT INTO labels (id, name, color, synced_to_server, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, input.name.trim(), input.color || DEFAULT_COLOR, syncedToServer ? 1 : 0, now, now);
    return this.get(id)!;
  }

  /**
   * Change a label's colour or name. A new name goes everywhere the old one
   * was, or nowhere (see {@link rename}).
   *
   * @throws UserFacingError when the new name cannot be had.
   */
  update(id: string, updates: Partial<LabelInput>): Label | null {
    return this.db.transaction((): Label | null => {
      const existing = this.get(id);
      if (!existing) return null;
      const name = updates.name?.trim() || existing.name;
      if (name !== existing.name) this.rename(existing.name, name);
      this.db.prepare('UPDATE labels SET color = ?, updated_at = ? WHERE id = ?')
        .run(updates.color || existing.color, this.now(), id);
      return this.get(id);
    })();
  }

  /**
   * Rename a label and every label under it: the rows, the tag on the mail
   * that has them, and the filters that apply them. Inside {@link update}'s
   * transaction, so a crash or a refusal half way leaves the old name on all
   * of it; the mail of a label renamed by its row alone is in no list any more.
   *
   * A tag that is also a folder's, a category's or a flag's stays where it says
   * that, beside the new one ({@link keptOn}): taking it off would take the mail
   * out of that folder. That is the case for a label that was made on the mail
   * server too, whose folder there keeps its name; from now on it is a label of
   * this app only, and the mail of that folder has it as well.
   */
  private rename(from: string, to: string): void {
    const moves = this.list().flatMap((label) => {
      const name = renamedLabelName(label.name, from, to);
      return name === null ? [] : [{ id: label.id, old: label.name, name, tags: tagsOfLabel(label) }];
    });
    const except = new Set(moves.map((move) => move.id));
    for (const { name } of moves) {
      const problem = this.nameProblem(name, { except });
      if (problem) throw new UserFacingError(problem);
    }
    // "Work" to "Work/Old" with a "Work/Old" under it: the longer name first,
    // or the two meet on the way. The other way round, the shorter one.
    const longestFirst = to.length > from.length ? -1 : 1;
    moves.sort((a, b) => longestFirst * (a.old.length - b.old.length));

    const keptOn = this.keptOn();
    const setName = this.db.prepare('UPDATE labels SET name = ?, synced_to_server = 0, updated_at = ? WHERE id = ?');
    const addTag = this.db.prepare(`
      UPDATE emails SET tags = tags || substr(@new, 2)
      WHERE ${hasTagClause().replace('?', '@tag')} AND instr(tags, @new) = 0`);
    const now = this.now();
    for (const { id, old, name, tags } of moves) {
      setName.run(name, now, id);
      const kept = keptOn(sanitizeTagName(old));
      if (kept !== 'all') this.changeTag(sanitizeTagName(old), name, kept);
      // What is left of the old name, and the mail in the label's folder under another name.
      for (const tag of tags) addTag.run({ tag, new: `|${name}|` });
    }
    this.changeInFilters(new Map(moves.map((move) => [move.old, move.name])));
  }

  /**
   * Give the filters that apply these labels their new names; without a new
   * name (null) the action goes, and a filter that did nothing else is switched off.
   */
  private changeInFilters(names: ReadonlyMap<string, string | null>): void {
    const save = this.db.prepare('UPDATE filter_rules SET actions = ?, enabled = CASE WHEN ? THEN 0 ELSE enabled END, updated_at = ? WHERE id = ?');
    for (const row of this.db.prepare('SELECT id, actions FROM filter_rules').all() as Array<{ id: string; actions: string | null }>) {
      const actions = this.parseJsonField<FilterAction[]>(row.actions, []);
      if (!Array.isArray(actions)) continue;
      const changed = actions.flatMap((action) => {
        const name = action?.type === 'applyLabel' ? names.get(action.value ?? '') : undefined;
        if (name === null) return [];
        return [name === undefined ? action : { ...action, value: name }];
      });
      if (changed.length === actions.length && changed.every((action, i) => action === actions[i])) continue;
      save.run(JSON.stringify(changed), changed.length === 0 ? 1 : 0, this.now(), row.id);
    }
  }

  /**
   * Delete a label: the row, its tag on the mail, and the action of the filters
   * that apply it, or nothing of it. A tag left behind would put today's mail
   * under a label of that name made next year, and a filter would go on doing so.
   *
   * As in {@link rename}, a tag that is something else's too stays where it says
   * that, and so does the folder of a label that was made on the mail server.
   */
  delete(id: string): void {
    this.db.transaction(() => {
      const label = this.get(id);
      if (!label) return;
      this.db.prepare('DELETE FROM labels WHERE id = ?').run(id);
      const tag = sanitizeTagName(label.name);
      const kept = this.keptOn()(tag);
      const isAnothers = this.list().some((other) => sanitizeTagName(other.name) === tag);
      if (kept !== 'all' && !isAnothers) this.changeTag(tag, null, kept);
      this.changeInFilters(new Map([[label.name, null]]));
    })();
  }
}
