// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { render } from '../../../helpers/render';

// What breaks if this suite goes red: the Undo bar empties on its own clock.
// With a 30s window the bar hit zero after 5 seconds, so the button looked
// dead while the mail was still cancellable — the user re-sends, or gives up.

const undoSend = vi.fn();
const showOutbox = vi.fn();
let pendingSend: Record<string, unknown> | null = null;

vi.mock('../../../../src/store/email-store', () => ({
  useEmailStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ pendingSend, pendingDeletes: [], undoSend, showOutbox }),
}));

const { closeOutboxNotices, SEND_NOTICE_MS, showSendNotice, useSendNoticeStore } = await import('../../../../src/store/send-notice');
const { SendNotices } = await import('../../../../src/components/SendNotices');
const { UndoSendToast } = await import('../../../../src/components/UndoSendToast');

/** Width of THIS toast's progress bar, as the number in `width: NN%`. Scoped to
 *  the container: `find` also searches the document, where a previous test's
 *  un-unmounted toast still sits at 100%. */
const progress = (view: ReturnType<typeof render>): number => {
  const bar = view.container.querySelector<HTMLElement>('.bg-primary');
  return Number.parseFloat((bar?.style.width ?? '').replace('%', ''));
};

const held = (undoDelayMs: number) => ({ undoDelayMs, sendId: 1, optimisticEmailId: 'x' });

beforeEach(() => {
  // `Date` explicitly: the toast measures elapsed time with Date.now(), so a
  // clock that does not move leaves the bar at 100% however far the timers run.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  pendingSend = null;
  undoSend.mockReset();
  showOutbox.mockReset();
  useSendNoticeStore.setState({ notices: [] });
});

afterEach(() => vi.useRealTimers());

describe('UndoSendToast', () => {
  it('renders nothing when no send is pending', () => {
    const view = render(<UndoSendToast />);
    expect(view.container.textContent).toBe('');
  });

  it('shows the undo affordance while a send is held', () => {
    pendingSend = held(5000);
    const view = render(<UndoSendToast />);
    expect(view.container.textContent).toContain('Undo');
  });

  // Regression: the bar is the only indication of how long is left. Counting
  // down 5s of a 30s window is a lie in the direction that loses the mail.
  it('counts down against the window this send was held for', () => {
    pendingSend = held(30000);
    const view = render(<UndoSendToast />);
    act(() => void vi.advanceTimersByTime(5000));
    expect(progress(view)).toBeGreaterThan(80);
    expect(progress(view)).toBeLessThan(85);
  });

  it('empties exactly at the end of a short window', () => {
    pendingSend = held(5000);
    const view = render(<UndoSendToast />);
    act(() => void vi.advanceTimersByTime(5000));
    expect(progress(view)).toBe(0);
  });

  it('calls undoSend when the button is clicked', () => {
    pendingSend = held(5000);
    const view = render(<UndoSendToast />);
    const button = view.container.querySelector('button')!;
    act(() => void button.click());
    expect(undoSend).toHaveBeenCalledTimes(1);
  });
});

describe('what became of a message', () => {
  const texts = (view: ReturnType<typeof render>) => [...view.container.querySelectorAll('p')].map((p) => p.textContent);

  // Breaks (W18): "Send later" shows a green "Sent" and never says when.
  it('is told for a while, with the way to the Outbox from any page', () => {
    const openMail = vi.fn();
    document.addEventListener('sarvinbox:open-mail', openMail);
    const view = render(<SendNotices />);
    act(() => showSendNotice('Will be sent Fri, 25 Dec, 8:00.', { outbox: true }));
    expect(view.container.querySelector('[role="status"]')?.textContent).toContain('Will be sent Fri, 25 Dec, 8:00.');
    act(() => void [...view.container.querySelectorAll('button')].find((b) => b.textContent === 'Outbox')!.click());
    expect(showOutbox).toHaveBeenCalledTimes(1);
    expect(openMail).toHaveBeenCalledTimes(1);
    expect(texts(view)).toEqual([]);

    act(() => showSendNotice('Too late.'));
    expect(texts(view)).toEqual(['Too late.']);
    act(() => void vi.advanceTimersByTime(SEND_NOTICE_MS));
    expect(texts(view)).toEqual([]);
    document.removeEventListener('sarvinbox:open-mail', openMail);
  });

  // Breaks (W1): that somebody did not get the message is gone from the screen
  // before the user has looked, or is replaced by the next message's notice.
  it('stays until it is closed when something went wrong', () => {
    const view = render(<SendNotices />);
    act(() => { showSendNotice('First problem', { problem: true }); showSendNotice('Later: Will be sent', {}); });
    act(() => { showSendNotice('Second problem', { problem: true }); showSendNotice('First problem', { problem: true }); });
    act(() => void vi.advanceTimersByTime(SEND_NOTICE_MS * 10));
    expect(texts(view)).toEqual(['Second problem', 'First problem']);
    expect(view.container.querySelectorAll('[role="alert"]')).toHaveLength(2);
    act(() => void view.container.querySelector<HTMLButtonElement>('button[aria-label="Close this notice"]')!.click());
    expect(texts(view)).toEqual(['First problem']);
  });

  // Breaks (LT-062): "It is in the Outbox, where you can choose Retry" above an
  // empty Outbox; or a notice about something else goes with it, unread.
  it('goes once the Outbox is on screen, if that is where it points', () => {
    const view = render(<SendNotices />);
    act(() => { showSendNotice('Not sent.', { problem: true, outbox: true }); showSendNotice('Something else', { problem: true }); });
    act(closeOutboxNotices);
    expect(texts(view)).toEqual(['Something else']);
  });
});
