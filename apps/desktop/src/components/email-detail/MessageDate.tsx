import { Tooltip } from '../Tooltip';

import { formatFullDate, relativeDateParts } from './utils';

/**
 * When a message was sent, with the whole date on hover. It stands in a header
 * that opens and closes the message; a click on it does neither. In a narrow
 * head "(2 days ago)" gives its room to the sender's name (message-head.css).
 */
export function MessageDate({ date, className }: { date: number; className?: string }) {
  const { when, ago } = relativeDateParts(date);
  return (
    <span className={className} onClick={(event) => event.stopPropagation()}>
      <Tooltip content={formatFullDate(date)} delayMs={40}>
        {/* One box: the tooltip's trigger lays its children out in a row, which drops the space between them. */}
        <span>{when}{ago && <span className="message-head-ago"> ({ago})</span>}</span>
      </Tooltip>
    </span>
  );
}
