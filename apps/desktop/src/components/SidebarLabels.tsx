import type { Label } from '@sarvinbox/core';
import { ChevronRight, ChevronDown, MoreVertical, Plus, Trash2, Pencil, Tag as TagIcon, X } from 'lucide-react';
import { useRef, useState, type JSX } from 'react';

import { LABEL_COLORS } from '../config/label-colors';
import { useEmailStore } from '../store/email-store';
import { askAndDeleteLabel } from '../utils/delete-label';
import { buildLabelTree, type LabelNode } from '../utils/label-tree';
import { showWhenAdded } from '../utils/scroll-into-view';

import { AnchoredMenu } from './AnchoredMenu';
import { useConfirm } from './ConfirmDialog';
import { NewLabelDialog } from './NewLabelDialog';
import { Tooltip } from './Tooltip';

export function SidebarLabels() {
  const { confirm, confirmDialog } = useConfirm();
  const labels = useEmailStore((s) => s.labels);
  const showLabel = useEmailStore((s) => s.showLabel);
  const saveLabel = useEmailStore((s) => s.saveLabel);
  const selectedVirtualFolder = useEmailStore((s) => s.selectedVirtualFolder);

  const [expanded, setExpanded] = useState(true);
  const [openNodes, setOpenNodes] = useState<Set<string>>(new Set());
  const [menuPath, setMenuPath] = useState<string | null>(null); // ⋮ menu open for this path
  const [colorMenu, setColorMenu] = useState(false); // color submenu inside ⋮
  const [editId, setEditId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  /** Why the name in the open editor was refused. */
  const [refusal, setRefusal] = useState<{ name: string; why: string } | null>(null);
  /** What the user should know about the last change. */
  const [notice, setNotice] = useState<string | null>(null);
  const saving = useRef(false);
  const editRef = useRef<HTMLInputElement>(null);
  // New-label dialog target: null = closed, '' = top-level, path = sublabel parent.
  const [createParent, setCreateParent] = useState<string | null>(null);
  const closeMenu = () => { setMenuPath(null); setColorMenu(false); };

  const tree = buildLabelTree(labels);

  const toggleOpen = (path: string) =>
    setOpenNodes((prev) => {
      const next = new Set(prev);
      next.has(path) ? next.delete(path) : next.add(path);
      return next;
    });

  const setColor = async (label: Label, color: string) => {
    closeMenu();
    setNotice((await saveLabel(label.id, { color })).error ?? null);
  };

  const startRename = (label: Label, name: string) => {
    setEditId(label.id);
    setEditName(name);
    setRefusal(null);
    setNotice(null);
    setMenuPath(null);
  };

  const saveRename = async (label: Label) => {
    if (saving.current) return; // Enter saves, and so does leaving the field.
    const name = editName.trim();
    // Preserve the parent path so an inline rename edits only the leaf segment.
    const parent = label.name.includes('/') ? label.name.slice(0, label.name.lastIndexOf('/') + 1) : '';
    // Left as it was, or left after a refusal: there is nothing to save.
    if (!name || parent + name === label.name || name === refusal?.name) { setEditId(null); return; }
    saving.current = true;
    const answer = await saveLabel(label.id, { name: parent + name });
    saving.current = false;
    if (answer.success) {
      setEditId(null);
      setNotice(answer.notice ?? null);
      return;
    }
    // The typed name stays, with the reason; the next click elsewhere gives up.
    setRefusal({ name, why: answer.error ?? '' });
    editRef.current?.focus();
  };

  const remove = async (label: Label) => {
    setMenuPath(null);
    setNotice(await askAndDeleteLabel(label, confirm));
  };

  const renderNode = (node: LabelNode, depth: number): JSX.Element => {
    const isOpen = openNodes.has(node.path);
    const hasChildren = node.children.length > 0;
    const active = selectedVirtualFolder === `label:${node.label?.name}`;
    return (
      <div key={node.path}>
        <div
          className={`group flex items-center gap-1 rounded-md text-foreground ${active ? 'bg-accent' : 'hover:bg-accent/50'}`}
          style={{ paddingLeft: `${depth * 12}px` }}
        >
          {hasChildren ? (
            <button onClick={() => toggleOpen(node.path)} className="p-1 text-muted-foreground hover:text-foreground" aria-label={isOpen ? 'Collapse' : 'Expand'}>
              {isOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            </button>
          ) : (
            <span className="w-5" />
          )}
          <button
            onClick={() => (node.label ? showLabel(node.label.name) : toggleOpen(node.path))}
            className="flex items-center gap-2 flex-1 min-w-0 py-2 text-left"
          >
            {node.label ? (
              <span className="h-3 w-3 rounded-full shrink-0" style={{ backgroundColor: node.label.color }} />
            ) : (
              <TagIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className="text-sm truncate">{node.name}</span>
          </button>
          {node.label && (
            <div className="relative flex pr-1">
              <Tooltip content="Label options" delayMs={40} hidden={menuPath === node.path}>
                <button
                  onClick={() => { setMenuPath(menuPath === node.path ? null : node.path); setColorMenu(false); }}
                  className={`p-1 rounded text-muted-foreground ${menuPath === node.path ? '' : 'opacity-0'} group-hover:opacity-100 focus-visible:opacity-100 hover:text-foreground hover:bg-muted/50`}
                  aria-label="Label options"
                  aria-expanded={menuPath === node.path}
                >
                  <MoreVertical className="h-4 w-4" />
                </button>
              </Tooltip>
              {menuPath === node.path && (
                <AnchoredMenu label="Label options" onClose={closeMenu} width={192} height={colorMenu ? 220 : 150} className="rounded-md bg-background p-1 text-sm">
                  <button onClick={() => setColorMenu((c) => !c)} className="w-full flex items-center justify-between px-2 py-1.5 rounded hover:bg-muted/50">
                    <span className="flex items-center gap-2"><span className="h-3 w-3 rounded-full" style={{ backgroundColor: node.label.color }} /> Label color</span>
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                  {colorMenu && (
                    <div className="flex flex-wrap gap-1.5 px-2 py-2">
                      {LABEL_COLORS.map((c) => (
                        <button key={c} onClick={() => setColor(node.label!, c)} aria-label={`Color ${c}`}
                          className={`h-5 w-5 rounded-full ${node.label!.color === c ? 'ring-2 ring-offset-1 ring-foreground/40' : ''}`}
                          style={{ backgroundColor: c }} />
                      ))}
                    </div>
                  )}
                  <button onClick={() => startRename(node.label!, node.name)} className="w-full flex items-center gap-2 px-2 py-1.5 rounded hover:bg-muted/50">
                    <Pencil className="h-3.5 w-3.5" /> Rename
                  </button>
                  <button onClick={() => { setCreateParent(node.path); setMenuPath(null); }} className="w-full flex items-center gap-2 px-2 py-1.5 rounded hover:bg-muted/50">
                    <Plus className="h-3.5 w-3.5" /> Add sublabel
                  </button>
                  <button onClick={() => remove(node.label!)} className="w-full flex items-center gap-2 px-2 py-1.5 rounded hover:bg-destructive/10 text-red-600 dark:text-red-400">
                    <Trash2 className="h-3.5 w-3.5" /> Remove label
                  </button>
                </AnchoredMenu>
              )}
            </div>
          )}
        </div>

        {/* Inline rename */}
        {editId === node.label?.id && (
          <div className="py-1" style={{ paddingLeft: `${depth * 12 + 28}px` }}>
            <input
              ref={editRef} aria-label="Label name" aria-invalid={!!refusal}
              autoFocus value={editName} onChange={(e) => { setEditName(e.target.value); setRefusal(null); }}
              onKeyDown={(e) => { if (e.key === 'Enter') saveRename(node.label!); if (e.key === 'Escape') setEditId(null); }}
              onBlur={() => saveRename(node.label!)}
              className="w-full px-2 py-1 border border-border rounded-md bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
            />
            {refusal && <p key={refusal.why} ref={showWhenAdded} role="alert" className="mt-1 text-xs text-destructive">{refusal.why}</p>}
          </div>
        )}

        {hasChildren && isOpen && node.children.map((c) => renderNode(c, depth + 1))}
      </div>
    );
  };

  return (
    <div className="mt-2">
      {confirmDialog}
      {createParent !== null && (
        <NewLabelDialog
          labels={labels}
          defaultParent={createParent}
          onClose={() => setCreateParent(null)}
          onCreated={() => { if (createParent) setOpenNodes((p) => new Set(p).add(createParent)); }}
        />
      )}
      <div className="w-full flex items-center gap-2 px-3 py-1.5 text-xs font-semibold text-muted-foreground uppercase tracking-wider">
        <button onClick={() => setExpanded(!expanded)} className="flex items-center gap-2 flex-1 hover:text-foreground">
          {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          Labels
        </button>
        <Tooltip content="Create label" delayMs={40}>
          <button onClick={() => { setCreateParent(''); setExpanded(true); }} className="hover:text-foreground" aria-label="Create label">
            <Plus className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      </div>

      {expanded && (
        <div className="mt-1 px-1">
          {notice && (
            <div key={notice} ref={showWhenAdded} role="status" className="mx-2 mb-1 flex items-start gap-1 rounded-md border border-border px-2 py-1.5 text-xs text-muted-foreground">
              <span className="flex-1">{notice}</span>
              <Tooltip content="Dismiss" delayMs={40}>
                <button onClick={() => setNotice(null)} className="hover:text-foreground" aria-label="Dismiss">
                  <X className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
            </div>
          )}
          {tree.length === 0 && (
            <p className="px-3 py-1 text-xs text-muted-foreground normal-case font-normal tracking-normal">No labels yet — click + to add one.</p>
          )}
          {tree.map((node) => renderNode(node, 0))}
        </div>
      )}
    </div>
  );
}
