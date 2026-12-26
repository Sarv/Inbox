import { tagsOfLabel } from '@sarvinbox/core/label-folders';
import { Tag as TagIcon, Check, Plus, Search } from 'lucide-react';
import { useState, useEffect } from 'react';

import { useEmailStore } from '../store/email-store';
import { accountLabels, useLabelsOf } from '../utils/account-labels';
import { buildLabelTree, flattenLabelTree } from '../utils/label-tree';

import { AnchoredMenu } from './AnchoredMenu';
import { NewLabelDialog } from './NewLabelDialog';
import { Tooltip } from './Tooltip';

interface LabelMenuProps {
  /** What the mail is tagged with, labels among it: those are checked. */
  applied: Set<string>;
  onToggle: (name: string, on: boolean) => void;
  buttonClassName?: string;
  /** Visible label beside the icon. Omit for an icon-only trigger (the default);
   *  the toolbar passes one when the reader asked for button labels. */
  label?: string;
  /** Draw the icon. False gives a text-only trigger — meaningless without `label`. */
  showIcon?: boolean;
  /** Owning account of the target message. In the unified "All Inboxes" view this
   *  can differ from the active account; the picker then shows THAT account's
   *  labels (labels are per-account). Omit for normal single-account views. */
  accountId?: string;
}

/**
 * Icon button + popover checklist of the user's labels. Reused by the email
 * detail toolbar and the bulk-action bar. Multi-select: clicking a row toggles
 * that label and leaves the popover open so several can be applied in one go.
 */
export function LabelMenu({ applied, onToggle, buttonClassName, accountId, label, showIcon = true }: LabelMenuProps) {
  const activeAccountId = useEmailStore((s) => s.activeAccountId);
  // When the target message belongs to a non-active account (unified view), show
  // THAT account's labels, read again when the menu opens, instead of the active account's.
  const isForeign = !!accountId && accountId !== activeAccountId;
  const labels = useLabelsOf(accountId);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  // Staged selection: checkboxes edit `pending`, and Apply commits the diff
  // against `applied` in one go — so several labels can be (un)checked first.
  const [pending, setPending] = useState<Set<string>>(new Set());

  // The mail's tags when the menu opened: what differs from them on Apply was
  // clicked here. `applied` moves on meanwhile (the mail is read on the phone, AI
  // sorts it, it is archived elsewhere), and such a change is not the user's to undo.
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const openMenu = () => {
    // Mail in a label's folder on the server has the folder's path, not always the label's name.
    const names = labels.filter((item) => tagsOfLabel(item).some((tag) => applied.has(tag))).map((item) => item.name);
    const now = new Set([...applied, ...names]);
    setOpened(now);
    setPending(now);
    setOpen(true);
  };

  const applyChanges = () => {
    for (const name of new Set([...opened, ...pending])) {
      if (pending.has(name) !== opened.has(name)) onToggle(name, pending.has(name));
    }
    setOpen(false);
  };

  const togglePending = (name: string) =>
    setPending((prev) => {
      const next = new Set(prev);
      next.has(name) ? next.delete(name) : next.add(name);
      return next;
    });

  // Clear the filter whenever the menu closes.
  useEffect(() => { if (!open) setQuery(''); }, [open]);

  useEffect(() => {
    if (open && isForeign) void accountLabels.reload(accountId);
  }, [open, isForeign, accountId]);

  // Indented rows (parents before children) so nested labels read as a tree.
  const rows = flattenLabelTree(buildLabelTree(labels));
  const q = query.trim().toLowerCase();
  const filtered = q ? rows.filter(({ node }) => node.path.toLowerCase().includes(q)) : rows;

  return (
    // inline-flex (not a plain block div) so the icon lines up with the other
    // Tooltip-wrapped toolbar buttons.
    <div className="inline-flex items-center">
      <Tooltip content="Label" delayMs={40} hidden={open}>
        <button
          onClick={() => (open ? setOpen(false) : openMenu())}
          className={buttonClassName ?? 'p-2 rounded-md hover:bg-muted/50 text-muted-foreground hover:text-foreground transition-colors'}
          aria-label="Label"
          aria-expanded={open}
        >
          {showIcon && <TagIcon className="h-4 w-4" />}
          {label && <span>{label}</span>}
        </button>
      </Tooltip>

      {open && (
        // The "new label" dialog over it is not a click elsewhere: the label made there is ticked here.
        <AnchoredMenu label="Label" onClose={() => setOpen(false)} width={264} height={430} held={showCreate} className="flex flex-col rounded-md bg-background">
          {/* Filter */}
          <div className="p-2 border-b border-border">
            <div className="flex items-center gap-2 px-2 py-1.5 rounded bg-muted/50">
              <Search className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter labels"
                className="flex-1 min-w-0 bg-transparent text-sm focus:outline-none"
              />
            </div>
          </div>

          {/* Checklist */}
          <div className="min-h-0 max-h-64 overflow-y-auto p-1">
            {filtered.length === 0 ? (
              <div className="px-3 py-2 text-xs text-muted-foreground">
                {labels.length === 0 ? 'No labels yet.' : 'No matching labels.'}
              </div>
            ) : (
              filtered.map(({ node, depth }) => {
                const indent = { paddingLeft: `${depth * 14 + 8}px` };
                // Container segment with no label of its own — a non-applyable header.
                if (!node.label) {
                  return (
                    <div
                      key={node.path}
                      className="flex items-center gap-2 pr-2 py-1 text-xs text-muted-foreground truncate"
                      style={indent}
                    >
                      <TagIcon className="h-3 w-3 shrink-0" />
                      <span className="truncate">{node.name}</span>
                    </div>
                  );
                }
                const on = pending.has(node.label.name);
                return (
                  <button
                    key={node.label.id}
                    onClick={() => togglePending(node.label!.name)}
                    className="w-full flex items-center gap-2 pr-2 py-1.5 rounded text-sm hover:bg-muted/50 text-left"
                    style={indent}
                  >
                    <span className={`h-4 w-4 rounded border flex items-center justify-center shrink-0 ${on ? 'bg-primary border-primary' : 'border-muted-foreground/40'}`}>
                      {on && <Check className="h-3 w-3 text-primary-foreground" />}
                    </span>
                    <span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ backgroundColor: node.label.color }} />
                    <span className="flex-1 truncate">{node.name}</span>
                  </button>
                );
              })
            )}
          </div>

          {/* Create on the go */}
          <button
            onClick={() => setShowCreate(true)}
            className="w-full flex items-center gap-2 px-3 py-2 border-t border-border text-sm text-primary hover:bg-muted/50 text-left"
          >
            <Plus className="h-4 w-4 shrink-0" /> Create new label
          </button>

          {/* Apply the staged selection */}
          <div className="flex items-center justify-end gap-2 px-2 py-2 border-t border-border">
            <button
              onClick={() => setOpen(false)}
              className="px-3 py-1.5 rounded-md text-sm font-medium hover:bg-muted/50 transition-colors"
            >
              Cancel
            </button>
            <button
              onClick={applyChanges}
              className="px-3 py-1.5 rounded-md text-sm font-medium bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
            >
              Apply
            </button>
          </div>
        </AnchoredMenu>
      )}

      {showCreate && (
        <NewLabelDialog
          labels={labels}
          accountId={isForeign ? accountId : undefined}
          onClose={() => setShowCreate(false)}
          onCreated={(name) => { setPending((prev) => new Set(prev).add(name)); if (isForeign) void accountLabels.reload(accountId); }}
        />
      )}
    </div>
  );
}
