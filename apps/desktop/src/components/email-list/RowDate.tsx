import { formatListDate } from '../../utils/format-time';

/**
 * The date of a row, the same in every list and split view. Without a tooltip:
 * while the pointer is on the row, the row's buttons lie over the date.
 */
export function RowDate({ seconds, className = '' }: { seconds: number; className?: string }) {
  return <div className={`text-xs text-muted-foreground whitespace-nowrap ${className}`}>{formatListDate(seconds)}</div>;
}
