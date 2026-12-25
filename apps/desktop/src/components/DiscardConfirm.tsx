import { useEffect, useRef, useState, type ReactNode } from 'react';

import { useEscapeToClose } from '../hooks/useEscapeToClose';
import { trapDialogTab } from '../utils/modal-focus';

/** "Don't ask me again". A managed app setting (config/managed-app-settings.ts). */
const SKIP_KEY = 'sarvinbox-skip-discard-confirm';

function DiscardConfirm({ onCancel, onConfirm }: { onCancel: () => void; onConfirm: (dontAskAgain: boolean) => void }) {
  const [dontAsk, setDontAsk] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEscapeToClose(true, onCancel);
  useEffect(() => cancel.current?.focus(), []);
  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-[300]" onClick={onCancel}>
      <div
        ref={dialog}
        onKeyDown={(event) => trapDialogTab(event, dialog.current)}
        role="dialog"
        aria-modal="true"
        aria-label="Discard this draft?"
        className="bg-card border border-border rounded-lg shadow-xl w-full max-w-sm p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-base font-semibold mb-2">Discard this draft?</h3>
        <p className="text-sm text-muted-foreground mb-4">
          Your draft will be permanently deleted.
        </p>
        <label className="flex items-center gap-2 text-sm mb-4 cursor-pointer">
          <input
            type="checkbox"
            checked={dontAsk}
            onChange={(e) => setDontAsk(e.target.checked)}
            className="h-4 w-4 accent-primary"
          />
          <span>Don't ask me again</span>
        </label>
        <div className="flex justify-end gap-2">
          <button
            ref={cancel}
            type="button"
            onClick={onCancel}
            className="px-3 py-1.5 text-sm border border-input rounded-lg hover:bg-accent"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => onConfirm(dontAsk)}
            className="px-3 py-1.5 text-sm bg-red-500 text-white rounded-lg hover:bg-red-600"
          >
            Discard
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * A composer's bin. It asks first, in every composer: the bin of the reply and
 * forward boxes used to throw away what was written at once, one slip beside
 * Attach. Nothing is asked where there is nothing to lose (`hasWork`), or once
 * the user ticked "Don't ask me again".
 */
export function useDiscardPrompt({ hasWork, onDiscard }: { hasWork: () => boolean; onDiscard: () => void }): {
  requestDiscard: () => void;
  /** Closes the question; null while it is not open. */
  closeDiscardPrompt: (() => void) | null;
  discardPrompt: ReactNode;
} {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return {
    requestDiscard: () => {
      if (!hasWork() || localStorage.getItem(SKIP_KEY) === 'true') onDiscard();
      else setOpen(true);
    },
    closeDiscardPrompt: open ? close : null,
    discardPrompt: open ? (
      <DiscardConfirm
        onCancel={close}
        onConfirm={(dontAskAgain) => {
          if (dontAskAgain) localStorage.setItem(SKIP_KEY, 'true');
          close();
          onDiscard();
        }}
      />
    ) : null,
  };
}
