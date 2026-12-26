import { Minimize2, X } from 'lucide-react';
import type { ReactNode, RefObject } from 'react';

import { IconButton } from './Tooltip';

/**
 * The box around a reply or a forward written under its message: the head with
 * Minimize and Close, and the bar it folds down to. Folded, the message stays
 * where it is, only hidden: taken away and built again, it came back without
 * its undo history and without the address half typed in To.
 */
export function InlineComposerFrame({ rootRef, embedded, minimized, icon, barText, title, onMinimize, onExpand, onClose, questions, children }: {
  /** From useComposerKeys. */
  rootRef: RefObject<HTMLDivElement | null>;
  /** Inside a conversation's card, which draws the border. */
  embedded: boolean;
  minimized: boolean;
  /** Beside the text of the bar. */
  icon: ReactNode;
  barText: string;
  /** The left part of the head. */
  title: ReactNode;
  onMinimize: () => void;
  onExpand: () => void;
  onClose: () => void;
  /** "Save this draft?" and "Discard this draft?": asked of the folded box too. */
  questions: ReactNode;
  children: ReactNode;
}) {
  // `clip` and not `hidden`: the format bar inside stays in view while the page scrolls.
  const box = embedded && !minimized ? 'bg-card' : 'border border-border rounded-lg bg-card mt-4';
  return (
    <div ref={rootRef} tabIndex={-1} data-composer className={`${box} overflow-clip outline-none`}>
      {questions}
      {minimized && (
        <div className="w-full pr-3 flex items-center justify-between hover:bg-accent/50 transition-colors">
          <button type="button" onClick={onExpand} className="min-w-0 flex-1 p-3 flex items-center gap-2 text-left text-muted-foreground">
            {icon}
            <span className="text-sm truncate">{barText}</span>
          </button>
          <IconButton tooltip="Close" icon={<X className="h-4 w-4 text-muted-foreground" />} size="sm" onClick={onClose} />
        </div>
      )}
      <div className={minimized ? 'hidden' : undefined}>
        <div className="flex items-center justify-between p-3 border-b border-border bg-muted/30">
          {title}
          <div className="flex items-center gap-1 text-muted-foreground">
            <IconButton tooltip="Minimize" icon={<Minimize2 className="h-4 w-4" />} size="sm" onClick={onMinimize} />
            <IconButton tooltip="Close" icon={<X className="h-4 w-4" />} size="sm" onClick={onClose} />
          </div>
        </div>
        {children}
      </div>
    </div>
  );
}
