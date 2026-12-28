/**
 * The greeting and the sign-off a person really writes, read from one line of
 * their mail. They are given to the AI word for word ("Sign-off: Thanks,"), so a
 * line that merely starts like one is no example: "Thanks, I will check and come
 * back" was cut at 30 characters and offered as a sign-off.
 *
 * Both accept or refuse, and never shorten. What an older version stored cut fails
 * them too, so ask them when reading as well as when learning.
 */

const REGARDS = '(?:best |kind |kindest |warm |warmest |many )?(?:regards|wishes)';
const SIGN_OFF = new RegExp(
  `^(?:${REGARDS}|(?:many |warm )?thanks(?: again| a lot| so much| very much| in advance)?(?: ?(?:and|&|,) ?${REGARDS})?`
  + '|thank you(?: again| so much| very much| in advance)?|best|all the best|cheers|sincerely|yours (?:sincerely|truly|faithfully))(?![\\p{L}\\p{N}])[ ,.!-]{0,4}',
  'iu',
);
/** At most three words that can be a name: capitalised, or of a script without capitals. */
const NAME = /^(?:[\p{Lu}\p{Lo}][\p{L}\p{M}.'’-]{0,24} ?){0,3}$/u;
const GREETING = /^(?:hi|hey|hello|dear|good (?:morning|afternoon|evening))(?![\p{L}\p{N}])/iu;

/** One line, its runs of spaces made one. Long lines are never a greeting or a sign-off. */
const shortLine = (line: string): string | null => {
  const text = line.length > 200 ? '' : line.trim().replace(/\s+/g, ' ');
  return text && text.length <= 40 ? text : null;
};

/** `line` when all of it is a sign-off, with or without a name after it ("Thanks, Ravi"); else null. */
export function signOffOf(line: string): string | null {
  const text = shortLine(line);
  const phrase = text?.match(SIGN_OFF)?.[0];
  return text && phrase !== undefined && NAME.test(text.slice(phrase.length)) ? text : null;
}

/** The greeting `line` opens with: all of it, or up to its comma ("Hi Bob, thanks for…" is "Hi Bob,"); else null. */
export function greetingOf(line: string): string | null {
  const end = line.slice(0, 200).search(/[,!:]/);
  const text = shortLine(end < 0 ? line : line.slice(0, end + 1));
  const opening = text?.match(GREETING)?.[0];
  // Without a comma, more words than a name takes are the message itself.
  return text && opening && text.slice(opening.length).trim().split(' ').length <= 4 ? text : null;
}
