// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cleanup, fire, render } from '../../../../helpers/render';

/**
 * "Show original" as a window of its own.
 *
 * What breaks if this file goes red: a screen reader is not told that a window
 * opened, Tab walks through the mail behind it, or the keys are lost when it
 * closes.
 */
const store = vi.hoisted(() => ({
  state: { rawSourceCache: { m1: 'Subject: Hi\r\n\r\nHello' } as Record<string, string>, rawSourceLoading: new Set<string>(), prefetchRawSource: vi.fn() },
}));
vi.mock('../../../../../src/store/email-store', () => ({ useEmailStore: (select: (s: typeof store.state) => unknown) => select(store.state) }));

const { ShowOriginalModal } = await import('../../../../../src/components/email-detail/ShowOriginalModal');
const EMAIL = { id: 'm1', messageId: '<m1@test>', fromName: null, fromAddress: '', toAddress: 'bob@test', subject: 'Hi', cleanBody: 'Hello' };

afterEach(() => { cleanup(); document.body.innerHTML = ''; });

describe('the Original Message window', () => {
  // THE regression (LT-089): plain boxes, and the focus stayed on the page behind them.
  it('is a dialog with a name, takes the keys while it is up, and gives them back', () => {
    const opener = document.body.appendChild(document.createElement('button'));
    opener.focus();
    const view = render(<ShowOriginalModal email={EMAIL} onClose={vi.fn()} />);
    const dialog = view.find('[role="dialog"]')!;
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(dialog.getAttribute('aria-labelledby')!)?.textContent).toBe('Original Message');
    expect(document.activeElement).toBe(dialog);

    // Tab stays inside, both ways round.
    const buttons = [...dialog.querySelectorAll('button')];
    buttons.at(-1)!.focus();
    fire(buttons.at(-1)!, 'keydown', { key: 'Tab' });
    expect(document.activeElement).toBe(buttons[0]);
    fire(buttons[0]!, 'keydown', { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(buttons.at(-1));

    view.unmount();
    expect(document.activeElement).toBe(opener);
  });

  // Breaks: the menu it was opened from is gone, so after Escape Space and End no longer scroll the
  // mail; or, with no mail open any more, closing it ends in an error.
  it('gives the keys to the mail when what opened it is no longer there', () => {
    const mail = document.body.appendChild(document.createElement('div'));
    mail.tabIndex = -1;
    mail.setAttribute('data-email-detail-scroll', '');
    const item = document.body.appendChild(document.createElement('button'));
    item.focus();
    const view = render(<ShowOriginalModal email={EMAIL} onClose={vi.fn()} />);
    item.remove();
    view.unmount();
    expect(document.activeElement).toBe(mail);

    mail.blur();
    render(<ShowOriginalModal email={EMAIL} onClose={vi.fn()} />).unmount();
    expect(document.activeElement).toBe(mail);

    mail.remove();
    render(<ShowOriginalModal email={EMAIL} onClose={vi.fn()} />).unmount();
    expect(document.activeElement).toBe(document.body);
  });

  // THE regression (LT-089): the window of a mail without a sender said "From" and nothing else.
  // It also stands above the Attachments panel, which covered its Copy button (LT-087).
  it('says that there is no sender, and lies above the Attachments panel', () => {
    const view = render(<ShowOriginalModal email={EMAIL} onClose={vi.fn()} />);
    expect(view.all('tr').map((row) => [...row.children].map((cell) => cell.textContent))).toContainEqual(['From', '—']);
    expect(view.find('[role="dialog"]')!.closest('.fixed')!.classList).toContain('z-[100]');
  });
});
