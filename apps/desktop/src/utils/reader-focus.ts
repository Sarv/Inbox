/**
 * Give the open mail the keys that scroll it (Space, Page Down, End), unless
 * something else has them: a field being written in, or a button in use. What
 * is around the reader has none of its own: a click on a row of the list leaves
 * the focus on the app's outermost element.
 */
export function giveReaderTheKeys(reader: HTMLElement | null = document.querySelector('[data-email-detail-scroll]')): void {
  const active = document.activeElement;
  if (reader && (!active || active.contains(reader))) reader.focus({ preventScroll: true });
}
