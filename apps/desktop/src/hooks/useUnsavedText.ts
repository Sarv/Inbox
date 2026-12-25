import { useCallback, useEffect, useRef, useState } from 'react';

import { UNSAVED_TEXT_QUESTION } from '../config/unsaved-text-question';
import { requestConfirm } from '../store/confirm-service';

/** One entry per form on screen that holds text which goes when the form does. */
const forms = new Set<object>();

/** Does a form on the screen hold something the user typed and did not save? */
export const holdsUnsavedText = (): boolean => forms.size > 0;

/**
 * Say while `unsaved` is true that this form holds typed text of its own. Every
 * way to another section, and from one tab to another, then asks before it takes
 * the form away: a notification, a banner's button, a key. Closing the app asks
 * too. For every form outside a composer (which keeps its draft). Text
 * that outlives its tab (the name, signatures, category prompts) is not the
 * form's own; its screen reports it with `onDirtyChange`.
 */
export function useUnsavedText(unsaved: boolean): void {
  useEffect(() => {
    if (!unsaved) return undefined;
    const form = {};
    forms.add(form);
    return () => { forms.delete(form); };
  }, [unsaved]);
}

/** The one question before typed text is thrown away by going somewhere else. */
export const confirmDiscardText = (): Promise<boolean> => requestConfirm({
  title: UNSAVED_TEXT_QUESTION.title,
  message: UNSAVED_TEXT_QUESTION.message,
  confirmLabel: UNSAVED_TEXT_QUESTION.discard,
  cancelLabel: UNSAVED_TEXT_QUESTION.stay,
});

/** Do something that takes the forms on the screen away: at once, or after asking when one holds typed text. `onStay` when the user keeps it. */
export function leaveForms(go: () => void, onStay?: () => void): void {
  if (!holdsUnsavedText()) { go(); return; }
  void confirmDiscardText().then((ok) => { if (ok) go(); else onStay?.(); });
}

/**
 * The open tab of a screen with forms on its tabs. Opening another one takes the forms of this
 * one off the screen, so it asks first when one of them holds text. `onStay` is
 * told when the user keeps the tab: what the other one was opened for is off.
 */
export function useSettingsTab<Tab extends string>(first: Tab): [Tab, (tab: Tab, onStay?: () => void) => void] {
  const [open, setOpen] = useState(first);
  const openRef = useRef(open);
  const goTo = useCallback((tab: Tab, onStay?: () => void) => {
    const show = () => { openRef.current = tab; setOpen(tab); };
    if (tab === openRef.current) show();
    else leaveForms(show, onStay);
  }, []);
  return [open, goTo];
}
