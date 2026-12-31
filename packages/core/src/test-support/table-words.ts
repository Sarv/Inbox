/**
 * What must hold for the text of HTML with tables, compared with html-to-text's own
 * text of it: the same letters in the same order, nothing that stood apart run
 * together, and a gap at every row and cell. Only gaps may be added.
 */

/** Whether `html` has a part of a table, and so a text that is not html-to-text's own. */
export const hasTable = (html: string): boolean => /<(?:table|tr|td|th)[\s>]/i.test(html);

/** `html` with a space before every row and cell, as html-to-text needs it to keep their words apart. */
export const spacedCells = (html: string): string => html.replace(/<(?:tr|td|th)(?=[\s>])/gi, ' $&');

/** The letters of a text in order, and after how many of them a gap stands. Quote marks and bullets are no words. */
function lettersAndGaps(text: string): { letters: string; gaps: Set<number> } {
  const gaps = new Set<number>();
  let letters = '';
  for (const word of text.split(/[\s\u200b]+/)) {
    if (!word || /^(?:>+|\*)$/.test(word)) continue;
    gaps.add(letters.length);
    letters += word;
  }
  return { letters, gaps };
}

/**
 * What is wrong with `text`, or null. `before` is html-to-text's text of the same
 * HTML, `spaced` its text of {@link spacedCells} of it.
 */
export function tableTextProblem(text: string, before: string, spaced: string): string | null {
  const now = lettersAndGaps(text);
  const was = lettersAndGaps(before);
  if (now.letters !== was.letters) return 'other letters, or another order';
  const around = (at: number): string => `${now.letters.slice(Math.max(0, at - 20), at)}|${now.letters.slice(at, at + 20)}`;
  for (const at of was.gaps) if (!now.gaps.has(at)) return `run together: ${around(at)}`;
  const wanted = lettersAndGaps(spaced);
  // In a <pre> a space is text, so the letters can only be compared where they are the same.
  if (wanted.letters === now.letters) for (const at of wanted.gaps) if (!now.gaps.has(at)) return `cells run together: ${around(at)}`;
  return null;
}
