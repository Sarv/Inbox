// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ pendingDeletes: [] as Array<{ emailId: string }>, undoDelete: vi.fn(async (_id: string) => {}) }));
vi.mock('../../../../src/store/email-store', () => ({ useEmailStore: (select: (state: unknown) => unknown) => select(store) }));

import { UNDO_WINDOW_MS } from '../../../../electron/services/held-mail-change';
import { UndoDeleteToast } from '../../../../src/components/UndoDeleteToast';
import { UNDO_DELETE_MS } from '../../../../src/store/slices/email-actions-slice';
import { cleanup, fire, render } from '../../../helpers/render';

beforeEach(() => { vi.useFakeTimers(); store.pendingDeletes = []; store.undoDelete.mockClear(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

const bars = () => [...document.querySelectorAll<HTMLElement>('.bg-primary[style]')].map((bar) => bar.style.width);

describe('"Email deleted — Undo"', () => {
  // Breaks: the message offers Undo longer than main can still take the delete
  // back (the click then only answers "too late"), or goes while it still could.
  it('stands as long as main holds the delete back', () => {
    expect(UNDO_DELETE_MS).toBe(UNDO_WINDOW_MS);
    store.pendingDeletes = [{ emailId: 'e1' }];
    render(<UndoDeleteToast />);
    act(() => { vi.advanceTimersByTime(UNDO_WINDOW_MS / 2); });
    expect(bars()).toEqual(['50%']);
    act(() => { vi.advanceTimersByTime(UNDO_WINDOW_MS / 2); });
    expect(bars()).toEqual(['0%']);
  });

  // Breaks: with two deletes on screen, Undo brings the wrong email back.
  it('undoes the delete it belongs to', () => {
    store.pendingDeletes = [{ emailId: 'e1' }, { emailId: 'e2' }];
    const view = render(<UndoDeleteToast />);
    const undo = view.all('button');
    expect(undo).toHaveLength(2);
    fire(undo[1]!, 'click');
    expect(store.undoDelete.mock.calls).toEqual([['e2']]);
  });

  it('is not there without one', () => {
    expect(render(<UndoDeleteToast />).container.textContent).toBe('');
  });
});
