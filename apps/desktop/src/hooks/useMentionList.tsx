import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';
import type { SuggestionKeyDownProps, SuggestionProps } from '@tiptap/suggestion';
import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { closeMentionList, composerMention } from '../components/composer-mention';
import { ContactOptions } from '../components/ContactOptions';
import { CONTACT_SEARCH_DELAY_MS, MIN_CONTACT_SEARCH, searchContactSuggestions, startsWithTyped } from '../utils/contact-suggestions';
import { mentionCandidates, type MentionPerson, type Mentions } from '../utils/mention-people';

import { useEscapeToClose } from './useEscapeToClose';
import { usePlacedMenu } from './usePlacedMenu';

const logger = createLogger('Mention');

const LIST_WIDTH = 288;
const LIST_HEIGHT = 240;

type ListProps = SuggestionProps<MentionPerson, MentionPerson>;

interface MentionList {
  people: MentionPerson[];
  /** The text after the "@" that `people` answers; null before the first answer. */
  answers: string | null;
  /** The text there now: while its people are looked up, the list shows the earlier ones. */
  typed: string;
  selected: number;
  /** The row was reached with the arrow keys, so it has to be scrolled into view. */
  byKeys: boolean;
}

const rest = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/**
 * The people an "@" in a composer's text offers: from the contacts, found and
 * ordered as in the To field, with the people of this message marked. Choosing
 * one writes "@Name" as a link to their address and tells the composer.
 *
 * Give `extension` to the editor and draw `list` anywhere in the composer. The
 * cursor stays in the text all the time: the arrow keys, Enter and Tab choose
 * while the list is open, Escape closes the list and nothing else.
 */
export function useMentionList(mentions: Mentions | undefined): { extension: ReturnType<typeof composerMention>; list: ReactNode } {
  const [open, setOpen] = useState<MentionList | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  /** What the plugin said last: the text to replace, and where it stands. */
  const session = useRef<ListProps | null>(null);
  const latest = useRef(mentions);
  latest.current = mentions;

  const [extension] = useState(() => {
    /** A search that found nobody: with more text after it there is nobody either. */
    let nobodyFor: string | null = null;

    const items = async ({ query, signal }: { query: string; signal: AbortSignal }): Promise<MentionPerson[]> => {
      if (!latest.current) return [];
      const typed = query.trim();
      const people = () => latest.current?.people ?? [];
      if (typed.length < MIN_CONTACT_SEARCH) return mentionCandidates(typed, [], people());
      if (nobodyFor !== null && typed.startsWith(nobodyFor)) return [];
      await rest(CONTACT_SEARCH_DELAY_MS);
      if (signal.aborted) return [];
      try {
        const found = mentionCandidates(typed, await searchContactSuggestions(typed), people());
        nobodyFor = found.length === 0 ? typed : null;
        return found;
      } catch (error) {
        logger.warn('Contact suggestions failed:', errorDiagnostic(error));
        return mentionCandidates(typed, [], people());
      }
    };

    const follow = (props: ListProps) => {
      session.current = props;
      const typed = props.query.trim();
      // The list may answer this text already (a space, a letter taken back): then it stays as the user has it.
      setOpen((shown) => (props.loading || (shown?.answers === typed && shown.people.length > 0)
        ? { ...(shown ?? { people: [], answers: null, selected: 0, byKeys: false }), typed }
        : { people: props.items, answers: typed, typed, selected: 0, byKeys: false }));
    };

    return composerMention({
      items,
      onMention: (person) => latest.current?.onMention(person),
      onMentionUndone: (person) => latest.current?.onMentionUndone(person) ?? false,
      render: () => ({
        onStart: (props) => { nobodyFor = null; follow(props); },
        onUpdate: follow,
        onExit: () => { session.current = null; setOpen(null); },
        onKeyDown: (props) => keyDown.current(props),
      }),
    });
  });

  const people = open?.people ?? [];
  const isOpen = people.length > 0;
  const choose = (person: MentionPerson) => session.current?.command(person);

  // The plugin keeps the function it was made with: this one always sees the list on screen.
  const keyDown = useRef<(props: SuggestionKeyDownProps) => boolean>(() => false);
  keyDown.current = ({ event }) => {
    if (!open || event.isComposing || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return false;
    const isCurrent = open.answers === open.typed;
    // Somebody who no longer fits what was typed since is not meant.
    const person = isOpen && (isCurrent || startsWithTyped(people[open.selected]!, open.typed)) ? people[open.selected]! : null;
    // The people are being looked up. Tab must not leave the text meanwhile: the
    // next button can be Send, and the space after the name would press it.
    if (event.key === 'Tab' && !isCurrent && !person) return true;
    if (!isOpen) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      // The list still answers an earlier text; the right one is on its way.
      if (isCurrent) {
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setOpen({ ...open, selected: (open.selected + step + people.length) % people.length, byKeys: true });
      }
      return true;
    }
    if (!person || (event.key !== 'Enter' && event.key !== 'Tab')) return false;
    choose(person);
    return true;
  };

  const dismiss = () => { if (session.current) closeMentionList(session.current.editor.view); };
  // Before the composer hears the key: it would ask to close the message.
  useEscapeToClose(isOpen, dismiss);

  const style = usePlacedMenu(listRef, {
    open: isOpen, anchor: () => session.current?.clientRect?.(), width: LIST_WIDTH, height: LIST_HEIGHT, edge: 'left', moved: open?.typed,
  });

  // The cursor is in the text, so that is where a screen reader hears of the list.
  const text = useEffectEvent(() => session.current?.editor.view.dom);
  const selected = open?.selected ?? 0;
  useEffect(() => {
    const field = isOpen ? text() : undefined;
    if (!field) return;
    field.setAttribute('aria-controls', listId);
    field.setAttribute('aria-activedescendant', `${listId}-${selected}`);
    return () => {
      field.removeAttribute('aria-controls');
      field.removeAttribute('aria-activedescendant');
    };
  }, [isOpen, selected, listId]);

  const list = isOpen && open && createPortal(
    <div
      ref={listRef}
      id={listId}
      role="listbox"
      aria-label="People to mention"
      style={{ ...style, width: LIST_WIDTH, maxHeight: Math.min(LIST_HEIGHT, Number(style.maxHeight ?? LIST_HEIGHT)) }}
      // The cursor stays in the text.
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => event.stopPropagation()}
      className="fixed z-[100] overflow-y-auto bg-popover border border-border rounded-md shadow-lg"
    >
      <ContactOptions
        listId={listId}
        contacts={people}
        selectedIndex={open.selected}
        reveal={open.byKeys}
        onPick={choose}
        // Not when an answer has replaced these people since they were drawn.
        onPoint={(selected) => setOpen((shown) => (shown?.people === people ? { ...shown, selected, byKeys: false } : shown))}
        badge={(person) => person.field ?? null}
      />
    </div>,
    document.body,
  );

  return { extension, list };
}
