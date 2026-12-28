import { useEffect, useRef } from 'react';

/**
 * What went wrong, right above the button that was pressed, and scrolled into
 * view (Enter in a field can leave the button out of sight): at the top of a
 * long form it was never seen, and a refused password looked like a dead button.
 */
export function SetupError({ message }: { message: string }) {
  const line = useRef<HTMLParagraphElement>(null);
  useEffect(() => { line.current?.scrollIntoView?.({ block: 'nearest' }); }, [message]);
  if (!message) return null;
  return <p ref={line} role="alert" className="rounded-lg border border-destructive/20 bg-destructive/5 p-3 text-sm text-destructive">{message}</p>;
}
