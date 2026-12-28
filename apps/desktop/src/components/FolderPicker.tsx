import { Search } from 'lucide-react';
import type { KeyboardEvent, ReactNode } from 'react';
import { useState, useEffect, useId, useMemo } from 'react';

import { folderPathNames } from '../config/folder-mapping';
import { useAccountFolders } from '../hooks/useAccountFolders';
import { useEmailStore } from '../store/email-store';

import { AnchoredMenu } from './AnchoredMenu';
import { Tooltip } from './Tooltip';

interface FolderPickerProps {
  /** Called with the chosen folder id; the popover then closes. */
  onPick: (folderId: string) => void;
  /** Tooltip + aria label, e.g. "Move to folder" / "Copy to folder". */
  title: string;
  /** Trigger icon. */
  icon: ReactNode;
  /** Visible label beside the icon. Omit for an icon-only trigger (the default);
   *  the toolbar passes one when the reader asked for button labels. */
  label?: string;
  /** Draw the icon. False gives a text-only trigger — meaningless without `label`. */
  showIcon?: boolean;
  /** Placeholder in the filter box. */
  placeholder?: string;
  /** Hide this folder from the list (e.g. the current folder — no point moving to self). */
  excludeFolderId?: string | null;
  buttonClassName?: string;
  /** Whose folders to list. Default: the open email's account, else the active one. */
  accountId?: string;
  /** Why no folder can be picked now. Shown as the tooltip of a button that is off. */
  disabledReason?: string;
}

/**
 * Icon button + single-select popover of the account's folders — the picker
 * behind the Move / Copy toolbar and bulk-bar actions. Single-select (unlike the
 * multi-select LabelMenu it's modelled on): clicking a folder fires `onPick` and
 * closes. From the keyboard: type a part of its name, the arrow keys move, Enter
 * takes the marked one (the first, to begin with).
 */
export function FolderPicker({ onPick, title, icon, label, showIcon = true, placeholder, excludeFolderId, buttonClassName, accountId, disabledReason }: FolderPickerProps) {
  const viewAccountId = useEmailStore((s) => s.viewAccountId);
  const [open, setOpen] = useState(false);
  const { folders, loading, failed, retry } = useAccountFolders(accountId ?? viewAccountId, open);
  const [query, setQuery] = useState('');
  const [mark, setMark] = useState(0);
  const listId = useId();

  // Clear the filter whenever the menu closes.
  useEffect(() => { if (!open) setQuery(''); }, [open]);
  useEffect(() => { setMark(0); }, [open, query]);

  const q = query.trim().toLowerCase();
  const names = useMemo(() => (open ? folderPathNames(folders) : null), [open, folders]);
  const rows = folders
    .map((f) => ({ id: f.id, path: f.path, shown: names?.get(f.id) ?? f.name }))
    .filter((f) => f.id !== excludeFolderId)
    // By the name it shows, or by the server's.
    .filter((f) => !q || f.shown.toLowerCase().includes(q) || f.path.toLowerCase().includes(q))
    .sort((a, b) => a.shown.localeCompare(b.shown));
  // The folders are read again while the menu is open: a mark past their end is on the last one.
  const marked = Math.min(mark, rows.length - 1);

  const pick = (folderId: string) => { onPick(folderId); setOpen(false); };

  const onFilterKeyDown = (event: KeyboardEvent) => {
    // An Enter that ends a word being composed (Japanese, Chinese) is not a choice.
    if (event.nativeEvent.isComposing || rows.length === 0) return;
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (step) {
      const next = (marked + step + rows.length) % rows.length;
      setMark(next);
      document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter') {
      pick(rows[marked].id);
    } else return;
    event.preventDefault();
  };

  return (
    <div className="inline-flex items-center">
      <Tooltip content={disabledReason ?? title} delayMs={40} hidden={open}>
        <button
          // aria-disabled, not disabled: a disabled button fires no hover, so its
          // tooltip could never say why it is off.
          onClick={() => { if (!disabledReason) setOpen((o) => !o); }}
          aria-disabled={disabledReason ? true : undefined}
          className={`${buttonClassName ?? 'p-2 rounded-md hover:bg-muted/50 text-muted-foreground hover:text-foreground transition-colors'}${disabledReason ? ' opacity-40 cursor-not-allowed' : ''}`}
          aria-label={title}
          aria-expanded={open}
        >
          {showIcon && icon}
          {label && <span>{label}</span>}
        </button>
      </Tooltip>

      {open && (
        <AnchoredMenu label={title} onClose={() => setOpen(false)} width={264} height={330} className="flex flex-col rounded-md bg-background">
          <div className="p-2 border-b border-border">
            <div className="flex items-center gap-2 px-2 py-1.5 rounded bg-muted/50">
              <Search className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={onFilterKeyDown}
                role="combobox"
                aria-expanded={rows.length > 0}
                aria-controls={listId}
                aria-activedescendant={rows.length > 0 ? `${listId}-${marked}` : undefined}
                aria-label={placeholder ?? 'Filter folders'}
                placeholder={placeholder ?? 'Filter folders'}
                className="flex-1 min-w-0 bg-transparent text-sm focus:outline-none"
              />
            </div>
          </div>

          <div id={listId} role="listbox" aria-label={title} className="min-h-0 max-h-64 overflow-y-auto p-1">
            {failed ? (
              <div role="alert" className="px-3 py-2 text-xs text-muted-foreground">
                Could not load this account&apos;s folders.{' '}
                <button type="button" onClick={retry} className="font-medium underline">Try again</button>
              </div>
            ) : loading ? (
              <div role="status" className="px-3 py-2 text-xs text-muted-foreground">Loading folders…</div>
            ) : rows.length === 0 ? (
              <div className="px-3 py-2 text-xs text-muted-foreground">
                {folders.length === 0 ? 'No folders.' : 'No matching folders.'}
              </div>
            ) : (
              rows.map((f, index) => (
                <button
                  key={f.id}
                  id={`${listId}-${index}`}
                  role="option"
                  aria-selected={index === marked}
                  onClick={() => pick(f.id)}
                  className={`w-full flex items-center gap-2 px-2 py-1.5 rounded text-sm hover:bg-muted/50 text-left ${index === marked ? 'bg-muted' : ''}`}
                  title={f.path}
                >
                  <span className="flex-1 truncate">{f.shown}</span>
                </button>
              ))
            )}
          </div>
        </AnchoredMenu>
      )}
    </div>
  );
}
