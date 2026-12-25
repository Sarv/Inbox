// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { OPEN_MAIL_EVENT, openMailScreen, returnHomeBeforeMail } from '../../../../src/utils/open-mail-screen';

/**
 * Going to the mail list from anywhere. What breaks if this file goes red: the
 * user keeps the text they were writing in Settings, and the app changes the
 * account or the message behind it all the same.
 */
const listeners: ((event: Event) => void)[] = [];
const listen = (listener: (event: Event) => void) => { document.addEventListener(OPEN_MAIL_EVENT, listener); listeners.push(listener); };
afterEach(() => { for (const listener of listeners.splice(0)) document.removeEventListener(OPEN_MAIL_EVENT, listener); });

describe('openMailScreen', () => {
  // Breaks: the work is done before the user agreed to leave.
  it('leaves the rest to the app when the app takes it', () => {
    const then = vi.fn();
    let taken: (() => void) | undefined;
    listen((event) => { event.preventDefault(); taken = (event as CustomEvent<{ then?: () => void }>).detail.then; });
    openMailScreen(then);
    expect(then).not.toHaveBeenCalled();
    taken!();
    expect(then).toHaveBeenCalledOnce();
  });

  // Breaks: a click on a notification does nothing in a window where the app shell is not listening.
  it('does it itself when nobody takes it, after going there', () => {
    const order: string[] = [];
    listen(() => order.push('mail'));
    openMailScreen(() => order.push('then'));
    expect(order).toEqual(['mail', 'then']);
    expect(() => openMailScreen()).not.toThrow();
  });

  // Breaks: the switch back to the user's own account comes after the clicked mail was
  // opened, and closes it again; or a refused switch swallows the click.
  it.each([
    ['done', async () => true],
    ['refused', async () => { throw new Error('ipc secret'); }],
  ])('goes on only when the own account is back on screen, or cannot be (%s)', async (_how, answer) => {
    const order: string[] = [];
    let land!: () => void;
    const off = returnHomeBeforeMail(() => { order.push('home asked'); return new Promise<void>((resolve) => { land = resolve; }).then(answer); });
    openMailScreen(() => order.push('then'));
    expect(order).toEqual(['home asked']);
    land();
    await vi.waitFor(() => expect(order).toEqual(['home asked', 'then']));
    off();
  });

  // Breaks: every click on a notification waits for nothing, or a page that is gone
  // still moves the user to another account.
  it('goes on at once when it is there already, or the page is closed', () => {
    const back = vi.fn(() => undefined);
    const off = returnHomeBeforeMail(back);
    const then = vi.fn();
    openMailScreen(then);
    expect(then).toHaveBeenCalledOnce();
    expect(back).toHaveBeenCalledOnce();
    const next = vi.fn(() => undefined);
    const offNext = returnHomeBeforeMail(next);
    off(); // the older page closes after the new one opened: the new one stays registered
    openMailScreen(then);
    offNext();
    openMailScreen(then);
    expect(next).toHaveBeenCalledOnce();
    expect(back).toHaveBeenCalledOnce();
    expect(then).toHaveBeenCalledTimes(3);
  });
});
