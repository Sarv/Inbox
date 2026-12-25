import { useCallback, useEffect, useRef, useState } from 'react';

import { dialogControls, trapDialogTab } from '../utils/modal-focus';

/**
 * Which button the user pressed. `cancel` also covers Escape and a backdrop
 * click, so a dismissed dialog is never mistaken for a choice.
 */
export type ConfirmChoice = 'confirm' | 'secondary' | 'cancel';

export interface ConfirmOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Style the confirm button as a destructive action (red). Default true. */
  destructive?: boolean;
  /**
   * Optional THIRD button, for a question with two real answers rather than a
   * yes/no — "download 500 now" vs "download all 4,000". Omit it and the dialog
   * is the usual two-button confirm.
   *
   * Only {@link useConfirm().choose} can report it; `confirm()` keeps its
   * boolean contract and reads anything but the primary as "no".
   */
  secondaryLabel?: string;
}

interface DialogState extends ConfirmOptions {
  open: boolean;
  resolve?: (choice: ConfirmChoice) => void;
}

/**
 * Reusable, promise-based confirmation dialog.
 *
 *   const { confirm, confirmDialog } = useConfirm();
 *   ...
 *   if (!(await confirm({ message: 'Delete this filter?' }))) return;
 *   ...
 *   return <>{confirmDialog}{rest}</>;
 *
 * Backdrop click and Escape cancel; Enter confirms, Cmd/Ctrl+Enter (the send
 * key) answers nothing.
 */
export function useConfirm() {
  const [state, setState] = useState<DialogState>({ open: false, message: '' });

  /** Ask a question with up to three answers. */
  const choose = useCallback((opts: ConfirmOptions) => {
    return new Promise<ConfirmChoice>((resolve) => {
      setState({ ...opts, open: true, resolve });
    });
  }, []);

  /** The yes/no form. Anything but the primary button is a "no". */
  const confirm = useCallback(
    (opts: ConfirmOptions) => choose(opts).then((c) => c === 'confirm'),
    [choose],
  );

  const close = useCallback((choice: ConfirmChoice) => {
    setState((s) => {
      s.resolve?.(choice);
      return { ...s, open: false, resolve: undefined };
    });
  }, []);

  const confirmDialog = state.open ? (
    <ConfirmDialogView
      {...state}
      onConfirm={() => close('confirm')}
      onSecondary={() => close('secondary')}
      onCancel={() => close('cancel')}
    />
  ) : null;

  return { confirm, choose, confirmDialog };
}

export function ConfirmDialogView({
  title,
  message,
  confirmLabel = 'Delete',
  cancelLabel = 'Cancel',
  destructive = true,
  secondaryLabel,
  onConfirm,
  onSecondary,
  onCancel,
}: ConfirmOptions & {
  onConfirm: () => void;
  onCancel: () => void;
  onSecondary?: () => void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    // Capture before focusing: React's autoFocus would already have lost the
    // originating setup control by the time this effect runs.
    const opener = document.activeElement;
    const parentDialog = (opener instanceof HTMLElement ? opener.closest<HTMLElement>('[role="dialog"]') : null)
      ?? [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].reverse()
        .find((candidate) => candidate !== dialog.current && !candidate.contains(dialog.current));
    confirmButton.current?.focus({ preventScroll: true });
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) {
        opener.focus({ preventScroll: true });
        if (document.activeElement === opener && opener !== document.body) return;
      }
      // Connection controls can still be disabled until the awaiting promise
      // resumes. Keep focus in the parent setup while it finishes that work.
      if (parentDialog?.isConnected) {
        const heading = parentDialog.querySelector<HTMLElement>('h1[tabindex="-1"], h2[tabindex="-1"], h3[tabindex="-1"]');
        (heading ?? dialogControls(parentDialog)[0])?.focus({ preventScroll: true });
      }
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A nested confirmation owns the key even when it closes synchronously;
      // it must never dismiss its parent or reach mailbox shortcuts afterward.
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
      else if (e.key === 'Enter') {
        e.preventDefault();
        // Cmd/Ctrl+Enter is the send key. Pressed twice, it must not answer the
        // question the first press raised ("Send without an attachment?").
        if (e.metaKey || e.ctrlKey) return;
        if (e.target instanceof HTMLButtonElement && dialog.current?.contains(e.target)) e.target.click();
        else onConfirm();
      } else trapDialogTab(e, dialog.current);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onConfirm, onCancel]);

  // z-300: a confirmation is always raised BY something — often a z-200 overlay
  // such as the add-account wizard — so it must outrank every other overlay
  // rather than tie with them and depend on DOM order to paint on top.
  return (
    <div
      ref={dialog}
      className="fixed inset-0 z-[300] flex items-center justify-center bg-black/50 p-4"
      onClick={onCancel}
      role="dialog"
      aria-modal="true"
      data-confirm-dialog
    >
      <div
        className="w-full max-w-sm rounded-lg border border-border bg-background p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        {title && <h3 className="text-base font-semibold mb-2">{title}</h3>}
        {/* pre-line so callers can separate paragraphs with \n\n; single-line
            messages are unaffected. */}
        <p className="text-sm text-muted-foreground whitespace-pre-line">{message}</p>
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="px-3 py-1.5 rounded-md text-sm font-medium border border-border hover:bg-muted/50 transition-colors"
          >
            {cancelLabel}
          </button>
          {secondaryLabel && onSecondary && (
            <button
              type="button"
              onClick={onSecondary}
              className="px-3 py-1.5 rounded-md text-sm font-medium border border-border hover:bg-muted/50 transition-colors"
            >
              {secondaryLabel}
            </button>
          )}
          <button
            type="button"
            ref={confirmButton}
            onClick={onConfirm}
            className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${
              destructive
                ? 'bg-destructive text-destructive-foreground hover:bg-destructive/90'
                : 'bg-primary text-primary-foreground hover:bg-primary/90'
            }`}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
