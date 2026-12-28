// @vitest-environment happy-dom
import type { EmailRecord } from '@sarvinbox/core';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LARGE_BODY_CHARS, type FirstEmailFacts } from '../../../../../src/components/email-detail/ai-view-compose';
import { useFirstEmailFacts } from '../../../../../src/components/email-detail/hooks/useFirstEmailFacts';
import { cleanup, render } from '../../../../helpers/render';

import { email } from './email-fixture';
import { loopedInEmail } from './looped-in-fixture';

/** Idle moments the test hands out. */
let idle: Array<() => void> = [];
const seen: FirstEmailFacts[] = [];
function Harness({ first }: { first: EmailRecord | null }) {
  seen.push(useFirstEmailFacts(first, 1));
  return null;
}
const large = (id: string) => email({ id, rawBody: `<p>${'word '.repeat(LARGE_BODY_CHARS / 4)}</p>` });

beforeEach(() => {
  idle = [];
  seen.length = 0;
  vi.stubGlobal('requestIdleCallback', (run: () => void) => idle.push(run));
  vi.stubGlobal('cancelIdleCallback', (handle: number) => { idle[handle - 1] = () => {}; });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useFirstEmailFacts', () => {
  // Breaks: the chat view of an ordinary conversation opens a moment late.
  it('answers at once for an ordinary mail', () => {
    render(<Harness first={loopedInEmail()} />);
    expect(seen).toEqual([expect.objectContaining({ kind: 'known', quoteCount: 3 })]);
    expect(idle).toHaveLength(0);
  });

  // Breaks: a mail of several megabytes is read whole before any of it is shown.
  it('reads a very large mail only once the window is idle', () => {
    render(<Harness first={large('big')} />);
    expect(seen).toEqual([{ kind: 'unknown' }]);
    act(() => idle[0]());
    expect(seen.at(-1)).toMatchObject({ kind: 'known', quoteCount: 0 });
  });

  // Breaks: the next large mail is read while drawing, because the one before it was ready.
  it('waits again for the next large mail, and drops the wait of a closed one', () => {
    const view = render(<Harness first={large('one')} />);
    view.rerender(<Harness first={large('two')} />);
    act(() => idle[0]());
    expect(seen.at(-1)).toEqual({ kind: 'unknown' });
    act(() => idle[1]());
    expect(seen.at(-1)).toMatchObject({ kind: 'known' });
    view.rerender(<Harness first={null} />);
    expect(seen.at(-1)).toEqual({ kind: 'unknown' });
  });
});
