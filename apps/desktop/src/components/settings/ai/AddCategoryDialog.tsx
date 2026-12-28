import { X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';

import { useBackdropClose } from '../../../hooks/useBackdropClose';
import { useUnsavedText } from '../../../hooks/useUnsavedText';
import { requestConfirm } from '../../../store/confirm-service';
import { trapDialogTab } from '../../../utils/modal-focus';
import { COLOR_MAP, ICON_MAP, type CategoryDefinition } from '../../aibox/types';
import { IconButton, Tooltip } from '../../Tooltip';

import { ipcRefusal } from './category-changes';

const AVAILABLE_ICONS = Object.keys(ICON_MAP).filter((name) => name !== 'LayoutDashboard');
const COLOR_DOT_MAP: Record<string, string> = {
  blue: 'bg-blue-500',
  red: 'bg-red-500',
  green: 'bg-green-500',
  yellow: 'bg-yellow-500',
  orange: 'bg-orange-500',
  purple: 'bg-purple-500',
  cyan: 'bg-cyan-500',
  pink: 'bg-pink-500',
};

const INPUT = 'w-full px-3 py-2 bg-background border border-input rounded-lg focus:outline-none focus:ring-2 focus:ring-ring';

/** Name, instructions and look of a new category. Main decides whether the name is free. */
export function AddCategoryDialog({ onClose, onAdded }: { onClose: () => void; onAdded: (added: CategoryDefinition) => void }) {
  const id = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const [form, setForm] = useState({ name: '', description: '', prompt: '', icon: 'Tag', color: 'blue' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const change = (patch: Partial<typeof form>) => { setForm((now) => ({ ...now, ...patch })); setError(null); };

  useEffect(() => {
    const opener = document.activeElement;
    nameInput.current?.focus({ preventScroll: true });
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true }); };
  }, []);

  const typed = !!(form.name.trim() || form.description.trim() || form.prompt.trim());
  useUnsavedText(typed);

  const close = async () => {
    if (saving) return;
    if (typed && !(await requestConfirm({ message: 'Discard this new category?', confirmLabel: 'Discard', cancelLabel: 'Keep editing' }))) return;
    onClose();
  };

  // Not for a drag that began in a field: selecting text there and letting go beside the dialog.
  const backdrop = useBackdropClose(() => { void close(); });

  const add = async () => {
    setSaving(true);
    setError(null);
    const answer = await ipcRefusal(() => window.electronAPI.ai.createCategoryDefinition(form), 'Could not add the category.');
    setSaving(false);
    if (answer.error !== undefined) setError(answer.error);
    else onAdded(answer.data as CategoryDefinition);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Kept from the mailbox shortcuts behind the dialog.
    event.stopPropagation();
    if (event.key === 'Escape') { event.preventDefault(); void close(); }
    else trapDialogTab(event, dialog.current);
  };

  const PreviewIcon = ICON_MAP[form.icon] || ICON_MAP.Tag;
  const previewColor = COLOR_MAP[form.color] || COLOR_MAP.blue;

  // On the body: inside the settings page the overlay took over the page's top margin and
  // left a strip of it uncovered.
  return createPortal(
    <div
      ref={dialog} role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} onKeyDown={onKeyDown}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      {...backdrop}
    >
      <div className="bg-background border border-border rounded-xl shadow-xl w-full max-w-lg mx-4 max-h-[85vh] overflow-y-auto">
        <div className="flex items-center justify-between px-5 py-4 border-b border-border">
          <h3 id={`${id}-title`} className="text-base font-semibold">Add Custom Category</h3>
          <IconButton icon={<X className="h-4 w-4" />} tooltip="Close" size="sm" onClick={() => void close()} disabled={saving} />
        </div>

        <div className="px-5 py-4 space-y-4">
          <div>
            <label htmlFor={`${id}-name`} className="block text-xs font-medium mb-1">Name</label>
            <input
              id={`${id}-name`} ref={nameInput} type="text" value={form.name} placeholder="e.g. Travel" className={`${INPUT} text-sm`}
              onChange={(event) => change({ name: event.target.value })}
            />
          </div>
          <div>
            <label htmlFor={`${id}-description`} className="block text-xs font-medium mb-1">Description</label>
            <input
              id={`${id}-description`} type="text" value={form.description} placeholder="Short description..." className={`${INPUT} text-sm`}
              onChange={(event) => change({ description: event.target.value })}
            />
          </div>
          <div>
            <label htmlFor={`${id}-prompt`} className="block text-xs font-medium mb-1">AI Prompt</label>
            <textarea
              id={`${id}-prompt`} value={form.prompt} className={`${INPUT} text-xs font-mono min-h-[100px] resize-y`}
              placeholder="Instructions for the AI to determine if an email belongs to this category..."
              onChange={(event) => change({ prompt: event.target.value })}
            />
          </div>

          <div role="group" aria-labelledby={`${id}-icon`}>
            <div id={`${id}-icon`} className="block text-xs font-medium mb-2">Icon</div>
            <div className="flex flex-wrap gap-1.5">
              {AVAILABLE_ICONS.map((name) => {
                const Icon = ICON_MAP[name]!;
                const selected = form.icon === name;
                return (
                  <Tooltip key={name} content={name} delayMs={40}>
                    <button
                      type="button" aria-label={name} aria-pressed={selected} onClick={() => change({ icon: name })}
                      className={`p-2 rounded-lg border transition-colors ${selected
                        ? 'border-primary bg-primary/10 text-primary'
                        : 'border-transparent hover:bg-accent text-muted-foreground hover:text-foreground'}`}
                    >
                      <Icon className="h-4 w-4" />
                    </button>
                  </Tooltip>
                );
              })}
            </div>
          </div>

          <div role="group" aria-labelledby={`${id}-color`}>
            <div id={`${id}-color`} className="block text-xs font-medium mb-2">Color</div>
            <div className="flex flex-wrap gap-2">
              {Object.entries(COLOR_DOT_MAP).map(([color, dot]) => {
                const selected = form.color === color;
                return (
                  <Tooltip key={color} content={color} delayMs={40}>
                    <button
                      type="button" aria-label={color} aria-pressed={selected} onClick={() => change({ color })}
                      className={`w-8 h-8 rounded-full border-2 transition-all ${dot} ${selected
                        ? 'border-foreground scale-110 ring-2 ring-ring ring-offset-2 ring-offset-background'
                        : 'border-transparent hover:scale-105'}`}
                    />
                  </Tooltip>
                );
              })}
            </div>
          </div>

          {form.name && (
            <div className="flex items-center gap-3 p-3 rounded-lg border border-border bg-muted/30">
              <div className={`p-2 rounded-lg ${previewColor.bg}`}><PreviewIcon className={`h-5 w-5 ${previewColor.text}`} /></div>
              <div className="min-w-0">
                <div className="text-sm font-medium break-words">{form.name}</div>
                {form.description && <div className="text-xs text-muted-foreground break-words">{form.description}</div>}
              </div>
            </div>
          )}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </div>

        <div className="flex items-center justify-end gap-2 px-5 py-4 border-t border-border">
          <button
            type="button" onClick={() => void close()} disabled={saving}
            className="px-4 py-2 text-sm text-muted-foreground hover:text-foreground hover:bg-accent rounded-lg transition-colors"
          >
            Cancel
          </button>
          <button
            type="button" onClick={() => void add()} disabled={saving || !form.name.trim() || !form.prompt.trim()}
            className="px-4 py-2 bg-primary text-primary-foreground rounded-lg text-sm font-medium hover:bg-primary/90 disabled:opacity-50 transition-colors"
          >
            Add Category
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
