import { senderNameFor } from '@sarvinbox/core/sender-name';
import { useEffect, useEffectEvent, useId, useState } from 'react';

import { SenderNameLine } from '../SenderNameLine';

interface SenderNameFieldProps {
  /** The account's own address. */
  address: string;
  /** The name saved for the account, if any. */
  name: string | undefined;
  /** Full Name from the same page (About you): used when the account has no name of its own. */
  fullName: string;
  /** Save the name; empty means "use the default". */
  onChange: (name: string) => void;
}

/**
 * "Name shown to recipients" of one account. Saved when the user leaves the
 * field or presses Enter, also when the page goes under it (a notification was
 * clicked); the line under it says what recipients see meanwhile.
 */
export function SenderNameField({ address, name, fullName, onChange }: SenderNameFieldProps) {
  const id = useId();
  const [draft, setDraft] = useState(name ?? '');

  const save = () => {
    const next = draft.trim();
    setDraft(next);
    if (next !== (name ?? '')) onChange(next);
  };
  // A field that is taken off the screen reports no blur.
  const saveOnLeaving = useEffectEvent(save);
  useEffect(() => () => saveOnLeaving(), []);

  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-sm font-semibold text-muted-foreground uppercase tracking-wider">Name shown to recipients</label>
      <input
        id={id}
        type="text"
        value={draft}
        maxLength={100}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } }}
        placeholder={senderNameFor(address, null, fullName) ?? 'No name'}
        className="w-full px-3 py-2 bg-background border border-input rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-ring"
      />
      <SenderNameLine address={address} accountName={draft} fullName={fullName} noNameHint="Type a name above." />
    </div>
  );
}
