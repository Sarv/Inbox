import type { SkippedCalendarEntry } from '../../types/local-calendar';

import { dateLabel } from './calendar-view';

/** Which events of an imported file are not on the calendar, and why. */
export function SkippedCalendarEntries({ entries }: { entries?: SkippedCalendarEntry[] }) {
  if (!entries?.length) return null;
  return <div role="group" aria-label="Events that were not imported" className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
    <p className="font-medium">{entries.length === 1 ? '1 entry was not imported:' : `${entries.length} entries were not imported:`}</p>
    <ul className="mt-2 max-h-48 space-y-2 overflow-y-auto text-xs leading-5">
      {entries.map((entry, index) => <li key={index}><span className="break-words font-medium">{entry.title}</span>{entry.date && <span className="text-muted-foreground"> · {dateLabel(entry.date, { day: 'numeric', month: 'short', year: 'numeric' })}</span>}<span className="block text-muted-foreground">{entry.reason}</span></li>)}
    </ul>
  </div>;
}
