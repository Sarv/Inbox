import { CalendarDays, X } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';

import { useEscapeOutsidePanel } from '../../hooks/useEscapeOutsidePanel';
import { trapDialogTab } from '../../utils/modal-focus';

interface CalendarDrawerProps {
  heading: string;
  summary: string;
  /** Work is being saved: the panel cannot be closed, and keeps the focus its disabled fields lose. */
  busy?: boolean;
  /** Kept as it is under another panel that was opened from it. */
  covered?: boolean;
  /** Start on the panel itself: it has no field to start in. */
  focusPanel?: boolean;
  /** The X, Escape, or a press beside the panel. */
  onClose: () => void;
  children: ReactNode;
}

/** The panel an event is read and edited in. Closing it gives the focus back to what opened it. */
export function CalendarDrawer({ heading, summary, busy = false, covered = false, focusPanel = false, onClose, children }: CalendarDrawerProps) {
  const panel = useRef<HTMLElement>(null);
  const opener = useRef(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  useEffect(() => {
    const returnFocus = opener.current;
    return () => { if (returnFocus?.isConnected) returnFocus.focus(); };
  }, []);
  useEffect(() => { if (focusPanel || busy) panel.current?.focus(); }, [focusPanel, busy]);
  const close = () => { if (!busy) onClose(); };
  useEscapeOutsidePanel(panel, !covered, close);
  const pressedBeside = useRef(false);
  const id = covered ? undefined : 'calendar-event';
  // A press that begins and ends beside the panel closes it; text selected in the panel and let go outside does not.
  return <div hidden={covered} className="absolute inset-0 z-30 bg-black/10"
    onMouseDown={press => { pressedBeside.current = press.target === press.currentTarget; if (pressedBeside.current) press.preventDefault(); }}
    onClick={press => { if (pressedBeside.current && press.target === press.currentTarget) close(); }}>
    <aside ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={id && `${id}-heading`} aria-describedby={id && `${id}-summary`} onKeyDown={key => { key.stopPropagation(); trapDialogTab(key, key.currentTarget); if (key.key === 'Escape') close(); }} className="absolute inset-y-0 right-0 flex w-full max-w-[30rem] flex-col border-l border-border bg-background shadow-xl outline-none">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-5 py-4">
        <div className="flex min-w-0 items-center gap-3">
          <span className="rounded-lg border border-border p-2 text-muted-foreground"><CalendarDays aria-hidden="true" className="h-4 w-4" /></span>
          <div className="min-w-0"><h2 id={id && `${id}-heading`} className="text-base font-semibold">{heading}</h2><p id={id && `${id}-summary`} className="mt-0.5 text-xs text-muted-foreground">{summary}</p></div>
        </div>
        <button type="button" disabled={busy} onClick={close} aria-label="Close event details" className="shrink-0 rounded-lg p-2 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-50"><X aria-hidden="true" className="h-4 w-4" /></button>
      </header>
      {children}
    </aside>
  </div>;
}
