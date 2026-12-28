import type { Label } from '@sarvinbox/core';
import { describe, it, expect } from 'vitest';

import { buildLabelTree, deleteLabelQuestion, flattenLabelTree } from '../../../../src/utils/label-tree';

const label = (name: string, over: Partial<Label> = {}): Label => ({
  id: `id-${name}`,
  name,
  color: '#2563eb',
  createdAt: 0,
  updatedAt: 0,
  ...over,
});

describe('buildLabelTree', () => {
  // The sidebar, the apply-label menu and the Labels settings list all render
  // from this one tree — a disagreement here shows up as a label appearing at
  // the wrong nesting level in one surface but not the others.
  it('returns an empty tree for no labels', () => {
    expect(buildLabelTree([])).toEqual([]);
  });

  it('keeps a flat label at the root with its own label attached', () => {
    const tree = buildLabelTree([label('Work')]);
    expect(tree).toHaveLength(1);
    expect(tree[0].name).toBe('Work');
    expect(tree[0].path).toBe('Work');
    expect(tree[0].label?.id).toBe('id-Work');
    expect(tree[0].children).toEqual([]);
  });

  it('nests "Parent/Child" under its parent and uses the leaf segment as the name', () => {
    const tree = buildLabelTree([label('Work'), label('Work/Clients')]);
    expect(tree).toHaveLength(1);
    const child = tree[0].children[0];
    expect(child.name).toBe('Clients'); // leaf segment, not the full path
    expect(child.path).toBe('Work/Clients'); // full path for lookups
    expect(child.label?.id).toBe('id-Work/Clients');
  });

  it('synthesises ORPHAN parents as label-less containers', () => {
    // Only the deep label exists. The intermediate rows must still render (so
    // the child is reachable) but must NOT be clickable/editable as labels.
    const tree = buildLabelTree([label('a/b/c')]);
    expect(tree).toHaveLength(1);
    expect(tree[0].label).toBeUndefined();
    expect(tree[0].children[0].label).toBeUndefined();
    expect(tree[0].children[0].children[0].label?.id).toBe('id-a/b/c');
    expect(tree[0].children[0].children[0].path).toBe('a/b/c');
  });

  it('back-fills a container node when the real parent label arrives LATER', () => {
    // Registration order must not matter: "a/b" created the container "a", and
    // the later "a" label has to attach to that same node, not create a sibling.
    const tree = buildLabelTree([label('a/b'), label('a')]);
    expect(tree).toHaveLength(1);
    expect(tree[0].label?.id).toBe('id-a');
    expect(tree[0].children).toHaveLength(1);
  });

  it('trims whitespace around segments and drops empty ones', () => {
    // "Work / Clients" and "Work//Clients" are the same path as "Work/Clients";
    // without normalisation each variant would mint a duplicate tree branch.
    const tree = buildLabelTree([label(' Work / Clients ')]);
    expect(tree[0].path).toBe('Work');
    expect(tree[0].children[0].path).toBe('Work/Clients');

    const collapsed = buildLabelTree([label('Work//Clients')]);
    expect(collapsed[0].children[0].path).toBe('Work/Clients');
  });

  it('ignores a label whose name is only delimiters (no segments)', () => {
    expect(buildLabelTree([label('///')])).toEqual([]);
  });

  it('sorts siblings alphabetically at every depth', () => {
    const tree = buildLabelTree([
      label('Zebra'),
      label('Apple'),
      label('Apple/zulu'),
      label('Apple/alpha'),
    ]);
    expect(tree.map((n) => n.name)).toEqual(['Apple', 'Zebra']);
    expect(tree[0].children.map((n) => n.name)).toEqual(['alpha', 'zulu']);
  });

  it('does not duplicate a shared parent across two children', () => {
    const tree = buildLabelTree([label('p/one'), label('p/two')]);
    expect(tree).toHaveLength(1);
    expect(tree[0].children.map((n) => n.path)).toEqual(['p/one', 'p/two']);
  });
});

// Breaks (LT-127): a filter stops working, or goes on with half of what it did, and nobody was told.
describe('the question before a label is deleted', () => {
  const filter = (name: string, actions: Array<{ type: string; value?: string }>, enabled = true) => ({ name, enabled, actions }) as never;
  const label = { type: 'applyLabel', value: 'Orders' };
  const said = (...filters: never[]) => deleteLabelQuestion('Orders', filters).message.replace('Delete the label "Orders"? No email is deleted. Emails that have this label no longer show it.', '').trim();

  it('names the filters that use it, and what becomes of them', () => {
    expect(said()).toBe('');
    expect(said(filter('Other', [{ type: 'applyLabel', value: 'Orders B' }]), filter('Folder', [{ type: 'moveToFolder', value: 'Orders' }]))).toBe('');
    expect(said(filter('A', [label]))).toBe('The filter "A" uses this label and will be switched off.');
    expect(said(filter('A', [label, { type: 'star' }]), filter('B', [label], false))).toBe('The filters "A" and "B" use this label and no longer apply it.');
    expect(said(filter('A', [label]), filter('B', [label, { type: 'skipAI' }]))).toBe('The filter "A" uses this label and will be switched off. The filter "B" uses this label and no longer applies it.');
    expect(said(...['A', 'B', 'C', 'D', 'E'].map((name) => filter(name, [label])))).toBe('The filters "A", "B", "C" and 2 more use this label and will be switched off.');
  });

  it('does not say "none" when the filters could not be read', () => {
    expect(deleteLabelQuestion('Orders', null).message).toContain('A filter that applies this label no longer does, and is switched off if it does nothing else.');
  });
});

describe('flattenLabelTree', () => {
  // Drives the indented (non-collapsible) lists. Parents must precede their
  // children or the indentation reads as a broken hierarchy.
  it('emits parents before children with increasing depth', () => {
    const tree = buildLabelTree([label('a'), label('a/b'), label('a/b/c'), label('z')]);
    expect(flattenLabelTree(tree).map(({ node, depth }) => [node.path, depth])).toEqual([
      ['a', 0],
      ['a/b', 1],
      ['a/b/c', 2],
      ['z', 0],
    ]);
  });

  it('accepts a starting depth offset (for rendering a subtree)', () => {
    const tree = buildLabelTree([label('a/b')]);
    expect(flattenLabelTree(tree, 3).map(({ depth }) => depth)).toEqual([3, 4]);
  });

  it('returns an empty list for an empty tree', () => {
    expect(flattenLabelTree([])).toEqual([]);
  });
});
