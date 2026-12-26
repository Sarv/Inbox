import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { useBackdropClose } from '../hooks/useBackdropClose';
import { linkAddressFrom } from '../utils/link-address';
import { trapDialogTab } from '../utils/modal-focus';

/**
 * Asks where a link leads, for the message editor and the signature editor.
 * Electron has no `window.prompt`: it throws, and the button did nothing.
 *
 * `address` is that of the link the cursor is in. `onDone` gets the new one,
 * null to take the link off the text, and undefined when nothing is to change.
 */
export function LinkDialog({ address = '', onDone }: { address?: string; onDone: (address?: string | null) => void }) {
  const [typed, setTyped] = useState(address);
  const [refused, setRefused] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const id = useId();
  const backdrop = useBackdropClose(() => onDone(), { keepTyped: true });

  const save = () => {
    if (!typed.trim() && address) { onDone(null); return; }
    const link = linkAddressFrom(typed);
    if (link) onDone(link);
    else { setRefused(true); field.current?.focus(); }
  };

  useEffect(() => { field.current?.select(); }, []);
  // Its keys are its own, as with a question (ConfirmDialogView): Escape must not close the message under it, nor Enter send it.
  const onKey = useEffectEvent((event: KeyboardEvent) => {
    event.stopPropagation();
    if (event.key === 'Escape') { event.preventDefault(); onDone(); }
    else if (event.key === 'Enter' && !event.isComposing && !(event.target instanceof HTMLButtonElement)) { event.preventDefault(); save(); }
    else trapDialogTab(event, dialog.current);
  });
  useEffect(() => {
    const listen = (event: KeyboardEvent) => onKey(event);
    window.addEventListener('keydown', listen, true);
    return () => window.removeEventListener('keydown', listen, true);
  }, []);

  const button = 'px-3 py-1.5 rounded-md text-sm font-medium transition-colors';
  return createPortal(
    <div
      ref={dialog}
      {...backdrop}
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${id}-title`}
      data-confirm-dialog
      className="fixed inset-0 z-[300] flex items-center justify-center bg-black/50 p-4"
    >
      <div className="w-full max-w-sm rounded-lg border border-border bg-background p-5 shadow-xl">
        <h3 id={`${id}-title`} className="text-base font-semibold mb-3">{address ? 'Edit link' : 'Add link'}</h3>
        <label htmlFor={id} className="block text-sm text-muted-foreground mb-1.5">Web or email address</label>
        <input
          ref={field}
          id={id}
          autoFocus
          type="text"
          spellCheck={false}
          value={typed}
          onChange={(event) => { setTyped(event.target.value); setRefused(false); }}
          placeholder="https://"
          aria-invalid={refused}
          aria-describedby={refused ? `${id}-problem` : undefined}
          className="w-full px-3 py-2 border border-border rounded-md bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
        />
        {refused && <p id={`${id}-problem`} role="alert" className="mt-2 text-xs text-destructive">Enter a web address (http or https) or an email address.</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={() => onDone()} className={`${button} border border-border hover:bg-muted/50`}>Cancel</button>
          {address && <button type="button" onClick={() => onDone(null)} className={`${button} border border-border hover:bg-muted/50`}>Remove link</button>}
          <button type="button" onClick={save} disabled={!typed.trim() && !address} className={`${button} bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50`}>{address ? 'Save' : 'Add link'}</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
