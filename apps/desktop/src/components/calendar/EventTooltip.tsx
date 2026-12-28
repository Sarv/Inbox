import type { ReactNode } from 'react';

import type { LocalCalendarOccurrence } from '../../types/local-calendar';
import { Tooltip } from '../Tooltip';

import { eventWhen } from './calendar-view';

interface EventTooltipProps { item: LocalCalendarOccurrence; timeZone: string; changed: string | null; className: string; children: ReactNode }

/** The whole of an event while the pointer is on it. In a grid its title is cut to the room there is. */
export function EventTooltip({ item, timeZone, changed, className, children }: EventTooltipProps) {
  return <Tooltip className={className} maxWidth={320} content={<span className="calendar-canvas-tooltip"><strong>{item.event.title || '(Untitled event)'}</strong><span>{eventWhen(item, timeZone)}</span>{item.event.location && <span className="calendar-canvas-tooltip-place">{item.event.location}</span>}{changed && <span>{changed}</span>}</span>}>{children}</Tooltip>;
}
