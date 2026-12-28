import type { EmailRecord } from '@sarvinbox/core';
import { useEffect, useMemo, useState } from 'react';

import { firstEmailFacts, hasLargeBody, type FirstEmailFacts } from '../ai-view-compose';
import { onIdle } from '../chat-prewarm';

const NOT_READ_YET: FirstEmailFacts = { kind: 'unknown' };

/**
 * The open thread's first-email facts ({@link firstEmailFacts}).
 *
 * A very large body answers `unknown` until the window has drawn it and is idle:
 * reading several megabytes while drawing kept the mail off the screen. The
 * chat rules decide nothing on `unknown`, as while a body is still on its way.
 */
export function useFirstEmailFacts(first: EmailRecord | null, distinctSenders: number): FirstEmailFacts {
  const [readable, setReadable] = useState<string | null>(null);
  const waiting = hasLargeBody(first) && readable !== first?.id;
  const id = first?.id ?? null;
  useEffect(() => (waiting ? onIdle(() => setReadable(id)) : undefined), [waiting, id]);
  return useMemo(
    () => (waiting ? NOT_READ_YET : firstEmailFacts(first, distinctSenders)),
    [waiting, first, distinctSenders],
  );
}
