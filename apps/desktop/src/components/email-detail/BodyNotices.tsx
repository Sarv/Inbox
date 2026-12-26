/**
 * What the reader says in place of a message's text: that it could not be
 * loaded, or that there is none. Two opposite facts, so two sentences, and the
 * same ones in every view.
 */
import { NO_TEXT_NOTICE } from './utils';

/** The message was read and carries no text: a scan, a photo, a bare invitation. */
export function NoTextNotice({ className = '' }: { className?: string }) {
  return <p className={`text-sm italic text-muted-foreground ${className}`}>{NO_TEXT_NOTICE}</p>;
}

interface BodyMissingProps {
  /** The last attempt failed, so opening the message again will not fetch it by itself. */
  failed: boolean;
  onRetry: () => void;
  /** A reply in the list, which is smaller than the message the pane is about. */
  compact?: boolean;
}

/** The message's text is not here (yet). */
export function BodyMissing({ failed, onRetry, compact = false }: BodyMissingProps) {
  return (
    <div className={`text-center text-muted-foreground ${compact ? 'py-4 text-sm' : 'py-8'}`}>
      {failed ? (
        <>
          <p className="text-amber-600 dark:text-amber-400">Unable to load email content</p>
          <p className="text-sm mt-1">The email body could not be fetched. It may be a temporary issue.</p>
        </>
      ) : (
        <p>No content available</p>
      )}
      <button
        type="button"
        onClick={(event) => { event.stopPropagation(); onRetry(); }}
        className={`mt-2 bg-primary/10 hover:bg-primary/20 text-primary rounded transition-colors ${compact ? 'px-2 py-1 text-xs' : 'px-3 py-1 text-sm'}`}
      >
        Try again
      </button>
    </div>
  );
}
