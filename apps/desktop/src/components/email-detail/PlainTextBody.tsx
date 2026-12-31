import { linkPieces } from '@sarvinbox/core/plain-text-html';
import { Fragment, useMemo, type MouseEvent } from 'react';

import { openMessageLink } from '../../utils/open-external';

/**
 * Open an address found in a text message. Always through main's external-link
 * check, which warns with the host first; the click never navigates the window.
 */
function openTextLink(event: MouseEvent, href: string): void {
  event.preventDefault();
  event.stopPropagation();
  openMessageLink(href);
}

/**
 * A plain-text message as the reader shows it: its own line breaks and spaces,
 * and its addresses as links, in the font and size chosen for reading mail
 * (Settings, Appearance). The text is only ever text here, never markup.
 */
export function PlainTextBody({ text }: { text: string }) {
  const pieces = useMemo(() => linkPieces(text), [text]);
  return (
    <div
      className="whitespace-pre-wrap break-words text-foreground leading-relaxed"
      style={{ fontFamily: 'var(--reading-font)', fontSize: 'var(--reading-size)' }}
    >
      {pieces.map((piece, index) => (piece.href ? (
        <a
          key={index}
          href={piece.href}
          rel="noopener noreferrer"
          className="text-primary underline underline-offset-2 hover:opacity-80"
          onClick={(event) => openTextLink(event, piece.href!)}
        >
          {piece.text}
        </a>
      ) : <Fragment key={index}>{piece.text}</Fragment>))}
    </div>
  );
}
