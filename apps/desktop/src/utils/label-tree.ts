import type { FilterRule, Label } from '@sarvinbox/core';

/** A node in the label hierarchy derived from slash-delimited label names. */
export interface LabelNode {
  name: string; // leaf segment (e.g. "test 2" for "test/test 2")
  path: string; // full slash-path (e.g. "test/test 2")
  label?: Label; // set when a real label exists at this exact path
  children: LabelNode[];
}

/**
 * Build a tree from slash-delimited label names ("Parent/Child" nests under
 * "Parent"). Intermediate segments with no matching label become containers
 * (node.label undefined). Shared single source used by the sidebar tree, the
 * apply-label menu, and the Labels settings list so they can never disagree
 * about how nesting is derived.
 */
export function buildLabelTree(labels: Label[]): LabelNode[] {
  const root: LabelNode[] = [];
  const byPath = new Map<string, LabelNode>();
  for (const label of labels) {
    const parts = label.name.split('/').map((p) => p.trim()).filter(Boolean);
    let acc = '';
    let siblings = root;
    parts.forEach((part, i) => {
      acc = i === 0 ? part : `${acc}/${part}`;
      let node = byPath.get(acc);
      if (!node) {
        node = { name: part, path: acc, children: [] };
        byPath.set(acc, node);
        siblings.push(node);
      }
      if (i === parts.length - 1) node.label = label;
      siblings = node.children;
    });
  }
  const sort = (nodes: LabelNode[]) => {
    nodes.sort((a, b) => a.name.localeCompare(b.name));
    nodes.forEach((n) => sort(n.children));
  };
  sort(root);
  return root;
}

/**
 * Flatten a label tree into depth-annotated rows (parents before their
 * children), for indented lists that show hierarchy without collapse/expand —
 * the apply-label menu and the Labels settings list.
 */
export function flattenLabelTree(
  nodes: LabelNode[],
  depth = 0,
): Array<{ node: LabelNode; depth: number }> {
  return nodes.flatMap((node) => [
    { node, depth },
    ...flattenLabelTree(node.children, depth + 1),
  ]);
}

type LabelFilter = Pick<FilterRule, 'name' | 'enabled' | 'actions'>;

/** "The filter "A" uses this label and …", for one, two or many filters. */
function filtersSentence(filters: readonly LabelFilter[], one: string, many: string): string {
  if (filters.length === 0) return '';
  const names = filters.slice(0, 3).map((filter) => `"${filter.name}"`);
  if (filters.length > 3) names.push(`${filters.length - 3} more`);
  const listed = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
  return filters.length === 1 ? ` The filter ${listed} uses this label and ${one}.` : ` The filters ${listed} use this label and ${many}.`;
}

/**
 * The question before a label is deleted: what happens to the mail that has
 * it, and to the filters that apply it. `filters`: the account's, or null when
 * they could not be read.
 */
export function deleteLabelQuestion(name: string, filters: readonly LabelFilter[] | null) {
  const using = (filters ?? []).filter((filter) => filter.actions.some((action) => action.type === 'applyLabel' && action.value === name));
  // The same rule main deletes by: a filter without another action is switched off.
  const endsWithIt = (filter: LabelFilter) => filter.enabled && filter.actions.every((action) => action.type === 'applyLabel' && action.value === name);
  const inFilters = filters === null
    ? ' A filter that applies this label no longer does, and is switched off if it does nothing else.'
    : filtersSentence(using.filter(endsWithIt), 'will be switched off', 'will be switched off')
      + filtersSentence(using.filter((filter) => !endsWithIt(filter)), 'no longer applies it', 'no longer apply it');
  return {
    title: 'Delete label',
    message: `Delete the label "${name}"? No email is deleted. Emails that have this label no longer show it.${inFilters}`,
    confirmLabel: 'Delete',
  };
}
