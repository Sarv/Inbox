/**
 * A `ref` for a line that appears where the user may not be looking (why
 * something was refused, how it ended): it is scrolled into sight as soon as it
 * is on the page, and nothing moves when it already is. Give the element a
 * `key` of its text, so that the next message is shown as well.
 */
export const showWhenAdded = (element: HTMLElement | null): void => element?.scrollIntoView?.({ block: 'nearest' });
