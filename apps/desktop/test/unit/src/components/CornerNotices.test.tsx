// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CornerNotices } from '../../../../src/components/CornerNotices';
import { PANEL_INSET_PROPERTY } from '../../../../src/components/extensions/panel-inset';
import { useEmailStore } from '../../../../src/store/email-store';
import { showSendNotice, useSendNoticeStore } from '../../../../src/store/send-notice';
import { act, cleanup, fire, render, settle } from '../../../helpers/render';

// What breaks if this file goes red (LT-062, and what the reviewers found after it): two
// things that come up in one corner lie on top of each other. "This message was not sent"
// stood under the card with a verification code, and one of two Undo buttons under the other.
let card: (card: Record<string, unknown>) => void;
beforeEach(() => {
  (window as unknown as { electronAPI: unknown }).electronAPI = { extensions: { onNotify: (show: typeof card) => { card = show; return () => {}; }, cardAction: async () => ({ success: true }) } };
  useSendNoticeStore.setState({ notices: [] });
  useEmailStore.setState({ pendingSend: null, pendingDeletes: [] });
});
afterEach(() => {
  cleanup();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  useEmailStore.setState({ pendingSend: null, pendingDeletes: [] });
});

const code = { id: 'otp:1', extensionId: 'otp', title: 'Verification code', fields: [{ label: 'Code', value: '493027' }] };
const send = (undoOrder: number) => ({ undoDelayMs: 5000, sendId: 1, optimisticEmailId: 'x', undoOrder });
const deleted = (emailId: string, undoOrder: number) => ({ emailId, undoOrder });
const store = (state: object) => act(() => useEmailStore.setState(state as never));

describe('the lower right corner', () => {
  it('has the notice about a message above the cards of extensions, in one column', async () => {
    const view = render(<CornerNotices />);
    await settle();
    act(() => { card(code); showSendNotice('This message was not sent.', { problem: true }); });
    const notice = view.find('[role="alert"]')!;
    const column = notice.closest('.fixed')!;
    const shown = [...column.children].map((part) => part.textContent);
    expect(shown).toHaveLength(2);
    expect([shown[0], shown[1]]).toEqual([expect.stringContaining('This message was not sent.'), expect.stringContaining('493027')]);
    expect([...column.classList]).toEqual(expect.arrayContaining(['flex', 'flex-col', 'max-h-full', 'overflow-y-auto']));
    // Neither has a place of its own any more: that is how one came to lie on the other.
    expect(column.querySelectorAll('.fixed, .absolute')).toHaveLength(0);
    expect(view.all('.fixed')).toHaveLength(2);
  });

  // Breaks: the notice lies over the Send button of an open reply. A test sees no layout:
  // it holds the place, which was looked at in the app at 900x700 and 1200x768.
  it('keeps the notice off a composer\'s bottom row while it is there alone', async () => {
    const view = render(<CornerNotices />);
    act(() => showSendNotice('Will be sent tomorrow.', {}));
    const notices = view.find('[role="status"]')!.parentElement!;
    expect([notices.classList.contains('last:mb-16'), notices.parentElement!.lastElementChild === notices]).toEqual([true, true]);
    act(() => card(code));
    expect(notices.parentElement!.lastElementChild === notices).toBe(false);
  });

  // Breaks: they lie over the buttons of an open extension panel.
  it('stands beside an open extension panel', () => {
    const view = render(<CornerNotices />);
    act(() => card(code));
    // usePanelInset publishes how far the panel reaches in.
    expect((view.find('.overflow-y-auto') as HTMLElement).style.right).toContain(`var(${PANEL_INSET_PROPERTY}`);
  });

  // Breaks: an empty column swallows the clicks on what is under it.
  it('lets clicks through beside and without cards', () => {
    const view = render(<CornerNotices />);
    const columns = view.all('.fixed');
    expect(columns.map((column) => [column.childElementCount, column.classList.contains('empty:hidden')])).toEqual([[0, true], [0, true]]);
    expect([...columns[1]!.classList]).toEqual(expect.arrayContaining(['pointer-events-none', '*:pointer-events-auto']));
  });

  // Breaks: a card somebody places by hand in one of these corners is under, or over, the others again.
  it('is the only one that places them', () => {
    const of = (name: string) => readFileSync(resolve(__dirname, `../../../../src/components/${name}.tsx`), 'utf8');
    for (const name of ['SendNotices', 'UndoSendToast', 'UndoDeleteToast', 'UndoToastCard', 'ExtensionNotification']) expect(of(name)).not.toMatch(/className="[^"]*\bfixed\b/);
  });
});

describe('the lower left corner', () => {
  it('shows the Undo of a send and of a delete one above the other, each its own', async () => {
    const undoSend = vi.fn(); const undoDelete = vi.fn();
    store({ pendingSend: send(1), pendingDeletes: [deleted('e1', 2), deleted('e2', 3)], undoSend, undoDelete });
    const view = render(<CornerNotices />);
    const column = view.find('.beside-app-sidebar')!;
    const cards = [...column.querySelectorAll('.shadow-2xl')];
    expect(cards.map((one) => one.querySelector('p')!.textContent)).toEqual(['Sending email...', 'Email deleted', 'Email deleted']);
    expect(column.querySelectorAll('.fixed, .absolute')).toHaveLength(0);
    fire(cards[0]!.querySelector('button'), 'click');
    fire(cards[1]!.querySelector('button'), 'click');
    expect([undoSend.mock.calls.length, undoDelete.mock.calls]).toEqual([1, [['e1']]]);
  });

  // Breaks: the card says "u" takes it back, and "u" takes another one back.
  it.each([
    ['the send', send(9), ['Sending email...']],
    ['the latest delete', send(1), ['Email deleted of e2']],
  ])('offers "u" on %s when that was done last', (_what, pendingSend, keyed) => {
    store({ pendingSend, pendingDeletes: [deleted('e1', 2), deleted('e2', 3)], undoSend: vi.fn(), undoDelete: vi.fn() });
    const view = render(<CornerNotices />);
    const cards = view.all('.beside-app-sidebar .shadow-2xl');
    expect(cards.flatMap((one, i) => (one.textContent!.includes('Press "u" to undo') ? [i] : []))).toEqual(keyed[0] === 'Sending email...' ? [0] : [2]);
  });
});
