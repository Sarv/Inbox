/**
 * Whose key is it? The questions a global mail shortcut asks before it runs,
 * so a key pressed for a dialog, a menu, a composer or a focused button can
 * never archive, delete or close the mail behind it.
 */

/** The inline reply and forward boxes under a message, in every reader view. */
const INLINE_COMPOSERS = '#inline-reply-compose, #inline-forward-compose';

/** Surfaces that answer their own keys while the focus is inside them. */
const OWN_KEYBOARD = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

/** Controls Enter presses by itself. */
const PRESSED_BY_ENTER = 'button, a[href], summary, [role="button"], [role="link"], [role^="menuitem"]';

/** The compose window's subject field: there while the window is open, not while it is minimized. */
const POPUP_SUBJECT = '[data-compose-subject]';

const asElement = (target: EventTarget | null): Element | null =>
  (target as Node | null)?.nodeType === 1 ? (target as Element) : null;

/**
 * Something covers the whole window: a modal dialog, or one of the older
 * dialogs that cover it without saying `aria-modal`. Every `fixed inset-0`
 * element in the app is such a dialog.
 */
export function isWindowCovered(): boolean {
  return document.querySelector('[aria-modal="true"], .fixed.inset-0') !== null;
}

/**
 * A popup lies over the mail: a dialog (Advanced search, Snooze, Categories) or
 * a menu. Most of them leave the focus on the button that opened them, or on
 * the page after a click inside, so where the focus is says nothing: while one
 * is open, a mail key would archive the mail under it and leave the popup over
 * the next one. Each of them is on the page only while it is open, and closes
 * itself with Escape.
 */
export function isPopupOpen(): boolean {
  return document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]') !== null;
}

/** The composer `target` sits in: an inline one, or the open compose window. */
export function composerAround(target: EventTarget | null): Element | null {
  const element = asElement(target);
  if (!element) return null;
  const inline = element.closest(INLINE_COMPOSERS);
  if (inline) return inline;
  const popup = document.querySelector(POPUP_SUBJECT)?.closest('.fixed');
  return popup?.contains(element) ? popup : null;
}

/** Still a composer on screen: not closed, and not minimized to its title bar. */
export function isOpenComposer(element: Element | null): element is Element {
  return !!element?.isConnected && (element.matches(INLINE_COMPOSERS) || element.querySelector(POPUP_SUBJECT) !== null);
}

/**
 * The focus is inside a surface that answers its own keys: a composer, a menu,
 * a dialog, a floating window, or a menu drawn outside the app's root (the
 * folder and label pickers).
 */
export function isInsideOverlay(target: EventTarget | null): boolean {
  const element = asElement(target);
  if (!element || element === document.body || element === document.documentElement) return false;
  if (element.closest(`${OWN_KEYBOARD}, .fixed`) || composerAround(element)) return true;
  const root = document.getElementById('root');
  return !!root && !root.contains(element);
}

/** Enter on this element presses it, so Enter must not also open the conversation. */
export function isPressedByEnter(target: EventTarget | null): boolean {
  return !!asElement(target)?.closest(PRESSED_BY_ENTER);
}
