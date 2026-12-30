import { useLayoutEffect, useRef, type MouseEvent, type ReactNode } from 'react';

import { contactLabel, type ContactSuggestion } from '../utils/contact-suggestions';
import { scrollTopToReveal } from '../utils/menu-placement';

import { Avatar } from './Avatar';

/** So long after the wheel turned, a row that comes under the pointer got there by it. */
const AFTER_WHEEL_MS = 300;
/** The two presses of a double click come this close together at most. */
const DOUBLE_CLICK_MS = 600;

/** The list is gone after the first click: the second of a double click would press what lies under it, a Send button too. */
function ignoreSecondClick(): void {
  const kinds = ['mousedown', 'mouseup', 'click'];
  const ignore = (event: Event) => {
    if ((event as UIEvent).detail > 1) { event.preventDefault(); event.stopPropagation(); }
    // The first press of another click: a double click there is meant.
    else if (event.type === 'mousedown') stop();
  };
  const stop = () => kinds.forEach((kind) => document.removeEventListener(kind, ignore, true));
  kinds.forEach((kind) => document.addEventListener(kind, ignore, true));
  setTimeout(stop, DOUBLE_CLICK_MS);
}

interface ContactOptionsProps<T> {
  /** The id of the `listbox` around them; a row is `<listId>-<index>` for `aria-activedescendant`. */
  listId: string;
  /** The people found. A new array is a new answer: the list starts at its top again. */
  contacts: readonly T[];
  /** The highlighted row, the only one: Enter takes it. -1 for none. */
  selectedIndex: number;
  onPick: (contact: T) => void;
  /**
   * The user pointed at a row. A list opens at the cursor, often under a pointer
   * that rests there: that, and a scroll by the arrow keys, points at nobody.
   */
  onPoint: (index: number) => void;
  /** Scroll the highlighted row into view: it was reached with the keyboard. */
  reveal: boolean;
  /** What stands at the end of a row. */
  badge: (contact: T) => ReactNode;
}

/** The people to choose from, one row each. Put them, and nothing else, into an element with `role="listbox"` that scrolls. */
export function ContactOptions<T extends Pick<ContactSuggestion, 'email' | 'name' | 'displayName'>>({
  listId, contacts, selectedIndex, onPick, onPoint, reveal, badge,
}: ContactOptionsProps<T>) {
  const firstRow = useRef<HTMLButtonElement>(null);
  const wheelTurned = useRef(-Infinity);

  useLayoutEffect(() => {
    const list = firstRow.current?.parentElement;
    if (list) list.scrollTop = 0;
  }, [contacts]);

  useLayoutEffect(() => {
    const list = firstRow.current?.parentElement;
    const row = list?.children[selectedIndex] as HTMLElement | undefined;
    if (reveal && list && row) list.scrollTop = scrollTopToReveal(list.scrollTop, list.clientHeight, row.offsetTop, row.offsetHeight);
  }, [reveal, selectedIndex]);

  const pointed = (index: number) => (event: MouseEvent) => {
    if (event.movementX || event.movementY || event.timeStamp - wheelTurned.current < AFTER_WHEEL_MS) onPoint(index);
  };

  return contacts.map((contact, index) => {
    const label = contactLabel(contact);
    const mark = badge(contact);
    return (
      <button
        key={contact.email}
        ref={index === 0 ? firstRow : undefined}
        id={`${listId}-${index}`}
        type="button"
        role="option"
        aria-selected={index === selectedIndex}
        tabIndex={-1}
        onClick={() => { ignoreSecondClick(); onPick(contact); }}
        onMouseEnter={pointed(index)}
        onMouseMove={pointed(index)}
        onWheel={(event) => { wheelTurned.current = event.timeStamp; }}
        className={`w-full flex items-center gap-3 px-3 py-2 text-left transition-colors ${index === selectedIndex ? 'bg-accent' : ''}`}
      >
        {/* Avatar: colored initials + Gravatar photo when available */}
        <Avatar email={contact.email} name={label} size={32} />
        <div className="flex-1 min-w-0">
          <div className="text-sm font-medium truncate">{label}</div>
          <div className="text-xs text-muted-foreground truncate">{contact.email}</div>
        </div>
        {mark !== null && (
          <div className="text-[10px] text-muted-foreground bg-muted px-1.5 py-0.5 rounded flex-shrink-0">{mark}</div>
        )}
      </button>
    );
  });
}
