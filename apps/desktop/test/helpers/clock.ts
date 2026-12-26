import { clockTime, setSystemClock, type SystemClock } from '../../src/utils/clock';

/** Times of day as the app shows them on this test's clock: "14:30" as "2:30 PM", or as "14:30". */
export const clock = (hhmm: string): string => clockTime(Date.parse(`2026-01-01T${hhmm}Z`), 'UTC');

/** From here on times are written as on a computer with this clock, until the returned function is called. */
export function onClock(value: SystemClock): () => void {
  setSystemClock(value);
  return () => setSystemClock({ hourCycle: 'h12' });
}
