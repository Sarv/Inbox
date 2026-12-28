import { saveInboxOrder, useListOrder } from '../../utils/inbox-order';

/**
 * Says that the list is in priority order, and changes it back to newest first.
 * Without it, mail dated out of order looks like a fault. Newest first is what
 * everybody expects, so that order needs no note. It stands in every mail list
 * that is not a search, so it is also what notices an order changed elsewhere.
 */
export function SortOrderNote() {
  if (useListOrder() !== 'priority') return null;
  return (
    <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
      <span>Sorted by priority</span>
      <button type="button" onClick={() => saveInboxOrder('newest')} className="text-primary hover:underline">
        Show newest first
      </button>
    </div>
  );
}
