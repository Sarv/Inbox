import { useState } from 'react';

/**
 * Whether a view that can be hidden belongs in the tree: whenever it is shown,
 * and — once the reader has had it on screen for this `key` — also while it is
 * hidden.
 *
 * For the message card behind the chat (EmailDetail). The chat is the reading
 * surface for most threads, and the card it hides used to be built anyway: its
 * body frame handed the whole message (for a looped-in chain, every quoted
 * message, megabytes of HTML), its security check, its signature strip, its
 * decryption and its calendar lookup, on every open, for a card nobody could
 * see. Now it is not built until the reader shows it. After that it stays,
 * hidden by its own class as before, so switching Chat ↔ List keeps what it
 * holds: the images loaded, the message decrypted, the frame as it was read.
 *
 * `settled` is false while the shown view is only a placeholder — the card
 * stands in while a thread whose size the list did not know loads, and the
 * chat replaces it once it has. A card shown only then was never read, and is
 * not kept behind the chat.
 *
 * A new `key` (another message opened) starts over.
 */
export function useMountedOnceShown(key: string | null | undefined, shown: boolean, settled = true): boolean {
  const [keptFor, setKeptFor] = useState<string | null>(null);
  const current = key ?? null;
  // Recorded during render (React's "information from previous renders"
  // pattern): the next render, the one that hides the view, already knows.
  if (shown && settled && current !== null && keptFor !== current) setKeptFor(current);
  return shown || (current !== null && keptFor === current);
}
