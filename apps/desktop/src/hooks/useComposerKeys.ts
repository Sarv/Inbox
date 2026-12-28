import type { Editor } from '@tiptap/react';
import { useCallback, useEffect, useEffectEvent, useRef, type RefObject } from 'react';

/** The rich-text body inside a composer. */
const EDITOR = '.ProseMirror, [contenteditable="true"]';

/** Put the cursor into the text inside `root`. False: there is none yet. */
export function focusTextIn(root: Element | null): boolean {
  // The editor's own focus: it puts the cursor back where it was in the text.
  // The browser's alone puts it before the first word.
  const field = root?.querySelector<HTMLElement & { editor?: Editor }>(EDITOR);
  if (field?.editor?.isInitialized && !field.editor.isDestroyed) field.editor.view.focus();
  else field?.focus();
  return !!field;
}

/**
 * Whether the cursor is somewhere in the composer `inside` belongs to already: its
 * first field takes it a moment after opening, and must not take it from where the
 * user has clicked by then.
 */
export function composerHasCursor(inside: Element | null): boolean {
  const composer = inside?.closest('[data-composer]');
  return !!composer && composer !== document.activeElement && composer.contains(document.activeElement);
}

export interface ComposerKeysOptions {
  /** Collapsed to its title bar: no key may act on a message the user cannot see. */
  minimized: boolean;
  /** The composer's own state: a send is already on its way. */
  sending: boolean;
  /** The Save / Discard question is on screen and owns the keyboard. */
  isAsking: () => boolean;
  /** Closes the composer's own overlay (AI polish, the discard question); null while none is open. */
  closeOverlay?: (() => void) | null;
  /** What has to be settled before `onSend` runs. False: this send is off. The message sent is the one on screen when it answers. */
  beforeSend?: () => boolean | Promise<boolean>;
  /** Send this message. Never called twice at once, whichever way it is asked for. */
  onSend: (sendAt?: number) => void | Promise<void>;
  /** Escape: ask to save, discard or keep editing. */
  onClose: () => void;
  /** Reveal the To row; left out by a composer that always shows it. */
  onShowTo?: () => void;
  /** Reveal the Cc row; left out by a composer that has none. */
  onShowCc?: () => void;
  /** Reveal the Bcc row; left out by a composer that has none. */
  onShowBcc?: () => void;
}

export interface ComposerKeys {
  /**
   * Put this on the composer's outermost element, in every expanded layout,
   * with `tabIndex={-1}` and `data-composer`: a click on its empty parts then
   * keeps the cursor inside, so its keys go on working, and a composer that
   * opens by itself can see that the cursor is taken.
   */
  rootRef: RefObject<HTMLDivElement | null>;
  /** The one way to send: Cmd/Ctrl+Enter and the Send button both call it. */
  send: (sendAt?: number) => Promise<void>;
  /** Focus something inside this composer, never in another one on screen. */
  focusWithin: (selector: string) => void;
  /** Open the row of a recipient field, if it is folded away, and put the cursor in it; `text` is the message itself. */
  focusField: (field: 'to' | 'cc' | 'bcc' | 'text') => void;
  /** Focus this composer's text. */
  focusEditor: () => void;
  /** The same as a composer opens: only while no composer, this one or another, holds the cursor already. */
  focusEditorIfFree: () => void;
  /** Open the Cc row and put the cursor in it (the key and the "Cc" button). */
  revealCc: () => void;
  /** Open the Bcc row and put the cursor in it. */
  revealBcc: () => void;
}

/**
 * The keyboard of one composer: Cmd/Ctrl+Enter sends, Cmd/Ctrl+Shift+C / B open
 * Cc / Bcc, Escape asks to close.
 *
 * Several composers can be on screen at once: a popup over a conversation whose
 * saved or AI-written draft opened by itself. A key therefore acts only on the
 * composer that holds the cursor: the event's target must be inside its root.
 * There is no exception for "only one composer is open", because a draft the
 * user never touched would then be the one that is sent.
 *
 * The listener runs in the capture phase so TipTap does not take the key first.
 * Everything a composer looks up in the page goes through its own root for the
 * same reason.
 */
export function useComposerKeys(options: ComposerKeysOptions): ComposerKeys {
  const rootRef = useRef<HTMLDivElement>(null);
  const inFlight = useRef(false);
  const latest = useRef(options);
  latest.current = options;

  // `sending` alone is not enough: a send asks about a forgotten attachment
  // before that state is set, and a second key press in between sent twice.
  const send = useCallback(async (sendAt?: number) => {
    if (inFlight.current || latest.current.sending) return;
    inFlight.current = true;
    try {
      if (latest.current.beforeSend && !(await latest.current.beforeSend())) return;
      // Closing or changing the message by now ("Save or discard?", the AI
      // polish): it must not go out from under that question.
      if (latest.current.isAsking() || latest.current.closeOverlay) return;
      await latest.current.onSend(sendAt);
    } finally {
      inFlight.current = false;
    }
  }, []);

  const focusWithin = useCallback((selector: string) => {
    rootRef.current?.querySelector<HTMLElement>(selector)?.focus();
  }, []);
  const focusEditor = useCallback(() => { focusTextIn(rootRef.current); }, []);
  const focusEditorIfFree = useCallback(() => {
    if (!document.activeElement?.closest('[data-composer]')) focusEditor();
  }, [focusEditor]);
  // The cursor has to follow: the "Cc" button is gone once its row is open, and
  // a composer without the cursor no longer hears its own keys.
  const focusField = useCallback((field: 'to' | 'cc' | 'bcc' | 'text') => {
    if (field === 'text') {
      focusEditor();
      return;
    }
    const { onShowTo, onShowCc, onShowBcc } = latest.current;
    ({ to: onShowTo, cc: onShowCc, bcc: onShowBcc })[field]?.();
    requestAnimationFrame(() => focusWithin(`[data-${field}-input] input`));
  }, [focusWithin, focusEditor]);
  const revealCc = useCallback(() => focusField('cc'), [focusField]);
  const revealBcc = useCallback(() => focusField('bcc'), [focusField]);

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (options.minimized || options.isAsking()) return;
    if (!(event.target instanceof Node) || !rootRef.current?.contains(event.target)) return;
    const mod = event.metaKey || event.ctrlKey;
    const consume = () => {
      event.preventDefault();
      event.stopPropagation();
    };

    if (event.key === 'Escape') {
      // Consumed, so the mailbox behind it does not also close its email or
      // jump to the Inbox.
      consume();
      if (options.closeOverlay) options.closeOverlay();
      else options.onClose();
      return;
    }
    // An overlay in front of the text: the message under it is not what the
    // user is looking at.
    if (!mod || options.closeOverlay) return;
    if (event.key === 'Enter') {
      consume();
      void send();
      return;
    }
    if (!event.shiftKey) return;
    const key = event.key.toLowerCase();
    if (key === 'c' && options.onShowCc) {
      consume();
      revealCc();
    } else if (key === 'b' && options.onShowBcc) {
      consume();
      revealBcc();
    }
  });

  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKeyDown(event);
    document.addEventListener('keydown', listener, true);
    return () => document.removeEventListener('keydown', listener, true);
  }, []);

  return { rootRef, send, focusWithin, focusField, focusEditor, focusEditorIfFree, revealCc, revealBcc };
}
