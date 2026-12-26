import { Pencil } from 'lucide-react';
import { useState, type KeyboardEvent } from 'react';

import { useUnsavedText } from '../../hooks/useUnsavedText';
import { Tooltip } from '../Tooltip';

import { contactDisplayName, type ContactProfileSource } from './contact-profile';

const MAX_NAME_LENGTH = 200;

/**
 * A contact's name with a way to change it. What the user types is saved as the
 * contact's own display name, which every list, suggestion and the Inbox Agent
 * prefer to a name taken from mail. An empty name goes back to that one.
 *
 * `onSave` answers whether the name was saved. Give it a `key` per contact, so
 * a half-typed name never carries over to the next one.
 */
export function ContactNameField({ contact, onSave }: {
  contact: ContactProfileSource;
  onSave: (name: string | null) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const shown = contact.displayName || contact.name || '';
  useUnsavedText(draft !== null && draft.trim() !== shown.trim());

  if (draft === null) {
    return (
      <>
        <h2 className="text-2xl font-semibold">{contactDisplayName(contact)}</h2>
        <Tooltip content="Edit name" delayMs={40}>
          <button
            type="button"
            onClick={() => { setFailed(false); setDraft(shown); }}
            aria-label="Edit name"
            className="p-1 hover:bg-accent rounded"
          >
            <Pencil className="h-4 w-4 text-muted-foreground" />
          </button>
        </Tooltip>
      </>
    );
  }

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setFailed(false);
    const saved = await onSave(draft.trim() || null);
    setSaving(false);
    if (saved) setDraft(null);
    else setFailed(true);
  };
  const handleKeyDown = (event: KeyboardEvent) => {
    // Enter also ends an input-method composition; that one is not a save.
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void save(); }
    if (event.key === 'Escape') { event.stopPropagation(); setDraft(null); }
  };

  return (
    <div className="min-w-0 flex-1">
      <div className="flex items-center gap-2">
        <input
          type="text"
          autoFocus
          value={draft}
          maxLength={MAX_NAME_LENGTH}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={handleKeyDown}
          aria-label="Contact name"
          className="min-w-0 flex-1 px-2 py-1 text-lg bg-background border border-input rounded-md focus:outline-none focus:ring-2 focus:ring-ring"
        />
        <button type="button" onClick={() => void save()} disabled={saving} className="px-3 py-1.5 text-sm bg-primary text-primary-foreground rounded hover:bg-primary/90 disabled:opacity-50">Save</button>
        <button type="button" onClick={() => setDraft(null)} className="px-3 py-1.5 text-sm rounded hover:bg-accent">Cancel</button>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">Leave empty to use the name from their email.</p>
      {failed && <p role="alert" className="mt-1 text-xs text-destructive">Could not save the name. Try again.</p>}
    </div>
  );
}
