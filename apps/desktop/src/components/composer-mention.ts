import { Extension } from '@tiptap/core';
import { closeHistory, isHistoryTransaction, redoDepth } from '@tiptap/pm/history';
import { Fragment, Slice, type Mark, type Node, type ResolvedPos } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { exitSuggestion, Suggestion, type SuggestionMatch, type SuggestionOptions } from '@tiptap/suggestion';

import { startsWithTyped } from '../utils/contact-suggestions';
import { mentionText, type MentionPerson } from '../utils/mention-people';

/** Longer than this it is a sentence with an "@" in it, not a name being typed. */
const MAX_QUERY = 40;
/** "Anna Maria de Souza": a name has spaces, and not many. */
const MAX_SPACES = 3;
/** Stands for a picture or a line break in the text of a paragraph: one character, as each takes one position. */
const NOT_TEXT = '\ufffc';
/**
 * An "@" after one of these belongs to an address or a web link (anna@example.com,
 * site.test/@anna). Not after the letters of scripts that put no space between
 * words: there an "@" in the middle of a sentence is the usual one.
 */
const INSIDE_A_WORD = /(?![\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}])[\p{L}\p{M}\p{N}_.+\-/@]$/u;
const WORD_END = /(?<=[\p{L}\p{M}\p{N}])(?![\p{L}\p{M}\p{N}])/gu;
const LETTER = /^[\p{L}\p{M}\p{N}]/u;
const LETTERS = /^[\p{L}\p{M}\p{N}]*/u;
const LETTER_END = /[\p{L}\p{M}\p{N}]$/u;
/** Typed right behind a mention, these take the place of the space that was put there. */
const TAKES_THE_SPACE = /^[\s,.:;!?)।]/u;

const mentionKey = new PluginKey('mention');
/**
 * The "@name" the user has typed, as far as they typed it: the cursor can stand in
 * its middle, and a word of theirs right behind it. Kept while the list is closed.
 */
const typedKey = new PluginKey<{ from: number; to: number }>('mentionTyped');

/** Whether text after an "@" can be a name that is being typed. */
const canBeName = (query: string): boolean =>
  query.length <= MAX_QUERY && !query.includes(NOT_TEXT) && !/^\s|\s\s/.test(query) && query.split(/\s/).length <= MAX_SPACES + 1;

/** The text of the paragraph after `$position`, as far as a name can reach. */
const textAfter = ({ parent, parentOffset }: ResolvedPos): string =>
  parent.textBetween(parentOffset, Math.min(parent.content.size, parentOffset + MAX_QUERY), undefined, NOT_TEXT);

/**
 * The "@name" before the cursor, or null. What stands behind the cursor is not
 * part of it: a name is often put in front of words that are there already.
 * Reads only the last few characters, whatever the length of the paragraph.
 */
export function findMention($position: ResolvedPos): SuggestionMatch {
  const { parent, parentOffset } = $position;
  const start = Math.max(0, parentOffset - MAX_QUERY - 2);
  const before = parent.textBetween(start, parentOffset, undefined, NOT_TEXT);
  for (let at = before.lastIndexOf('@'); at >= 0; at = at > 0 ? before.lastIndexOf('@', at - 1) : -1) {
    if (INSIDE_A_WORD.test(before.slice(0, at))) continue;
    const query = before.slice(at + 1);
    return canBeName(query) ? { range: { from: $position.start() + start + at, to: $position.pos }, query, text: `@${query}` } : null;
  }
  return null;
}

/** Not in code, and not in a link: a mention that is already there is one. */
function mayMention(state: EditorState, from: number, to: number): boolean {
  const { link, code } = state.schema.marks;
  return !state.doc.resolve(from).parent.type.spec.code
    && ![link, code].some((mark) => mark && state.doc.rangeHasMark(from, to, mark));
}

/** Text was put in before `end`: not deleted, formatted, put in further on, or only the cursor moved. */
const isWritten = ({ mapping }: Transaction, end: number): boolean => mapping.maps.some((map) => {
  let isBefore = false;
  map.forEach((_oldFrom, _oldTo, from, to) => { isBefore ||= from < to && to <= end; });
  return isBefore;
});

/** Put there with the clipboard or the mouse, not typed. */
const isPasted = (transaction: Transaction): boolean => {
  const first: Transaction = transaction.getMeta('appendedTransaction') ?? transaction;
  return ['paste', 'drop'].includes(first.getMeta('uiEvent'));
};

const isMailLink = ({ type, attrs }: Mark): boolean => type.name === 'link' && String(attrs.href).startsWith('mailto:');
const withoutLink = (marks: readonly Mark[]): Mark[] => marks.filter((mark) => mark.type.name !== 'link');

/** The link of a mention: an address that is only written out is a link too, and mentions nobody. */
const mentionLinkOf = (node: Node | null): Mark | undefined => (node?.text?.startsWith('@') ? node.marks.find(isMailLink) : undefined);

/** The link of a mention that ends right before `$position`. */
function mentionEndingAt({ nodeBefore, nodeAfter }: ResolvedPos): Mark | undefined {
  const link = mentionLinkOf(nodeBefore);
  return link && !link.isInSet(nodeAfter?.marks ?? []) ? link : undefined;
}

/**
 * Take a selected mention out before something else is written over it, which would
 * go on in its link. Not with more than its paragraph: whole bullets would go with it,
 * and the new text into the next paragraph. Never handles the event itself.
 */
function removeSelectedMention({ state, dispatch }: EditorView): false {
  const { empty, $from, $to } = state.selection;
  const link = empty || !$from.sameParent($to) ? undefined : mentionLinkOf($from.nodeAfter);
  if (link && !link.isInSet($from.nodeBefore?.marks ?? [])) dispatch(state.tr.deleteSelection());
  return false;
}

/**
 * How much of the text behind the cursor belongs to the name: the first `own`
 * characters, which the user typed as part of it (the cursor is in its middle),
 * and then only whole words that complete it. Any other word stays: "@dan" in
 * front of "I think" is Daniel, and the "I" is the user's.
 */
function restOfName(person: MentionPerson, typed: string, after: string, own: number): number {
  const isOther = LETTER_END.test(typed + after.slice(0, own)) && LETTER.test(after.slice(own));
  const fits = (end: number, whole: boolean) => startsWithTyped(person, typed + after.slice(0, end), whole);
  const ends = [...after.matchAll(WORD_END)].map(({ index }) => index).filter((end) => (end <= own || !isOther) && fits(end, true));
  return Math.max(ends.at(-1) ?? 0, fits(own, false) ? own : 0);
}

/** Put `person` in the place of `range`, linked, and the cursor where the writing goes on. `typedTo`: the end of what was typed. */
function writeMention(tr: Transaction, { from, to }: { from: number; to: number }, person: MentionPerson, typedTo: number): void {
  const { text, href } = mentionText(person);
  const { schema } = tr.doc.type;
  const $to = tr.doc.resolve(to);
  const end = to + restOfName(person, tr.doc.textBetween(from + 1, to), textAfter($to), typedTo - to);
  const next = textAfter(tr.doc.resolve(end)).charAt(0);
  // Bold or coloured text goes on as it was, or as the user has just switched it. Code would keep the link out.
  const marks = (tr.storedMarks ?? $to.marks()).filter((mark) => mark.type.name !== 'code');
  // No space in front of a comma or a full stop, nor a second one.
  const space = !next || /[\p{L}\p{N}@\ufffc]/u.test(next);
  // A step of its own: Undo gives back exactly what was typed.
  closeHistory(tr).replaceWith(from, end, [
    schema.text(text, schema.marks.link!.create({ href }).addToSet(marks)),
    ...(space ? [schema.text(' ', marks)] : []),
  ]);
  tr.setSelection(TextSelection.create(tr.doc, from + text.length + (space || /\s/.test(next) ? 1 : 0))).setStoredMarks(marks);
}

/** The links of everybody mentioned in the message. */
function mentionsIn(doc: Node): Set<string> {
  const links = new Set<string>();
  doc.descendants((node) => {
    const link = mentionLinkOf(node);
    if (link) links.add(link.attrs.href);
  });
  return links;
}

/** Close the list of people. The "@" and what follows stay as typed, and it does not open again for them. */
export const closeMentionList = (view: EditorView): void => exitSuggestion(view, mentionKey);

type MentionOptions = Pick<SuggestionOptions<MentionPerson, MentionPerson>, 'items' | 'render'> & {
  /** Somebody was chosen, or Redo brought them back. */
  onMention: (person: MentionPerson) => void;
  /** Undo took the choice back. False: they were not to get the message any more, so Redo does not bring them back. */
  onMentionUndone: (person: MentionPerson) => boolean;
};

/**
 * "@" in the text: finds what is being typed (TipTap's own suggestion plugin),
 * and puts the chosen person in its place. Who is offered and how that looks
 * is the caller's (`useMentionList`).
 */
export const composerMention = ({ items, render, onMention, onMentionUndone }: MentionOptions) => Extension.create({
  name: 'mention',
  // Before the editor's own Enter and Tab: with the list open they choose from it.
  priority: 1000,

  addProseMirrorPlugins() {
    /** Everybody chosen in this message, by their link; `undone`: Undo has taken the choice back. */
    const chosen = new Map<string, { person: MentionPerson; undone: boolean }>();
    /** The text as the last choice left it: nothing has been typed since. */
    let asChosen: Node | null = null;

    return [Suggestion<MentionPerson, MentionPerson>({
      pluginKey: mentionKey,
      editor: this.editor,
      items,
      render,
      // Closed with Escape it stays closed for this "@", also after a space.
      allowSpaces: true,
      findSuggestionMatch: ({ $position }) => findMention($position),
      allow: ({ state, range }) => mayMention(state, range.from, range.to),
      shouldShow: ({ editor, range, text, transaction }) => {
        const before = mentionKey.getState(editor.state);
        const isOpen = !!before?.active;
        // The cursor went elsewhere in the window: closed until the next letter. Another program in front is not that.
        if (transaction.getMeta('blur')) return isOpen && !document.hasFocus();
        // The same "@" as before: in its place, or moved by what was done to the text around it.
        const goesOn = isOpen && (range.from === before.range.from || text === before.text);
        if (goesOn || !editor.isFocused) return goesOn;
        // Undo of a choice gives back the "@" as typed, to choose somebody else.
        if (isHistoryTransaction(transaction)) return !!mentionLinkOf(editor.state.doc.resolve(Math.min(range.from, editor.state.doc.content.size)).nodeAfter);
        // Opens for what the user types, not for a click into old text or a text put there (pasted, Polish, a reopened draft),
        // nor when that text is made a list or centred, or Backspace leads back to it.
        return isWritten(transaction, range.to) && !isPasted(transaction) && findMention(editor.state.selection.$from)?.text !== text;
      },
      command: ({ editor, range, props: person }) => {
        chosen.set(mentionText(person).href, { person, undone: false });
        editor.commands.command(({ tr }) => { writeMention(tr, range, person, Math.max(range.to, typedKey.getState(editor.state)!.to)); return true; });
        // What is typed next is a step of its own, too.
        editor.view.dispatch(closeHistory(editor.state.tr));
        asChosen = editor.state.doc;
        onMention(person);
      },
    }), new Plugin<{ from: number; to: number }>({
      key: typedKey,
      state: {
        init: () => ({ from: -1, to: 0 }),
        apply(tr, before, _old, state) {
          const typed = { from: tr.mapping.map(before.from), to: tr.mapping.map(before.to) };
          const { active, query, range } = mentionKey.getState(state);
          if (!active) return typed;
          const { $to } = state.selection;
          if (range.from === typed.from) return tr.docChanged ? { from: range.from, to: Math.max(typed.to, $to.pos) } : typed;
          // Written into an "@name" that was there already: it goes to the end of its word. Undo of a choice gives back only what was typed.
          return { from: range.from, to: $to.pos + (query && !isHistoryTransaction(tr) ? LETTERS.exec(textAfter($to))![0].length : 0) };
        },
      },
      props: {
        // A comma typed at the end of a mention is not part of its link, nor is what is typed over a selected mention.
        handleTextInput(view, from, to, text, insert) {
          // An input method writes its text itself: with the page redrawn meanwhile, it comes twice.
          if (view.composing) return false;
          const { doc, storedMarks } = view.state;
          const $from = doc.resolve(from);
          // "@Anna, hello", not "@Anna , hello".
          const isAtEnd = !$from.nodeAfter || $from.nodeAfter.type.name === 'hardBreak';
          if (doc === asChosen && from === to && $from.nodeBefore?.text === ' ' && isAtEnd && TAKES_THE_SPACE.test(text)) {
            view.dispatch(view.state.tr.insertText(text, from - 1, from).scrollIntoView());
            return true;
          }
          const marks = storedMarks ?? (from === to ? $from.marks() : $from.marksAcross(doc.resolve(to))) ?? [];
          const link = marks.find(isMailLink);
          const isOutside = from === to
            ? !!mentionEndingAt($from) && !LETTER.test(text)
            : !!mentionLinkOf($from.nodeAfter) && !link?.isInSet($from.nodeBefore?.marks ?? []);
          if (!link || !isOutside) return false;
          view.dispatch(insert().removeMark(from, from + text.length, link).setStoredMarks(withoutLink(marks)));
          return true;
        },
        // The same for plain text that is pasted or dropped: it would take over the link at that place.
        clipboardTextParser(text, $at) {
          const marks = $at.marks();
          const link = marks.find(isMailLink);
          const isOutside = link && (!!mentionEndingAt($at) || !link.isInSet($at.nodeBefore?.marks ?? []));
          // Null: read as any other text. The type does not know it, ProseMirror does.
          if (!isOutside) return null as unknown as Slice;
          const { schema } = $at.doc.type;
          return new Slice(Fragment.from(text.split(/[\r\n]+/).map((line) =>
            schema.nodes.paragraph!.create(null, line ? schema.text(line, withoutLink(marks)) : null))), 1, 1);
        },
        // An address pasted over a mention would only become its link, under the old name.
        handlePaste: (view, _event, slice) => slice.size > 0 && removeSelectedMention(view),
        handleDOMEvents: { compositionstart: removeSelectedMention },
      },
      appendTransaction(transactions, _before, state) {
        const { empty, $from } = state.selection;
        if (!empty) return null;
        // In front of a mention, or where one was deleted, the editor would go on in its link:
        // the next name typed there would lead to the person before.
        const marks = state.storedMarks ?? $from.marks();
        const next = marks.find(isMailLink);
        if (next && !next.isInSet($from.nodeBefore?.marks ?? [])) return state.tr.setStoredMarks(withoutLink(marks));
        if (!transactions.some((transaction) => transaction.docChanged)) return null;
        // The same for a mention of which only the "@" is left, or the first name and a space.
        const link = mentionEndingAt($from);
        const plain = link && /^@$|\s+$/.exec($from.nodeBefore!.text!)?.[0].length;
        // No stored marks here: an input method that is still writing would write its text twice.
        return plain ? state.tr.removeMark($from.pos - plain, $from.pos, link) : null;
      },
      view: () => ({
        update({ state }, before) {
          if (chosen.size === 0 || state.doc === before.doc) return;
          const isUndo = redoDepth(state) > redoDepth(before);
          if (!isUndo && ![...chosen.values()].some(({ undone }) => undone)) return;
          const links = mentionsIn(state.doc);
          const had = isUndo ? mentionsIn(before.doc) : links;
          for (const [href, choice] of chosen) {
            if (choice.undone && links.has(href)) {
              choice.undone = false;
              onMention(choice.person);
            } else if (isUndo && had.has(href) && !links.has(href)) {
              choice.undone = onMentionUndone(choice.person);
            }
          }
        },
      }),
    })];
  },
});
