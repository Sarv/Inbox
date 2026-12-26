// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { cleanup, fire, render } from '../../../helpers/render';

// What breaks if this file goes red (LT-070): for as long as a message can be taken
// back, the note that says so lies on the Settings and Security buttons, or on the
// Reply button of the message just sent.
vi.mock('../../../../src/store/email-store', () => ({
  useEmailStore: (selector: (state: Record<string, unknown>) => unknown) => selector({
    pendingSend: { undoDelayMs: 5000, sendId: 1, optimisticEmailId: 'x' }, undoSend: vi.fn(), showOutbox: vi.fn(),
    pendingDeletes: [{ emailId: 'e1' }], undoDelete: vi.fn(),
  }),
}));

const { AppSidebar } = await import('../../../../src/components/AppSidebar');
const { CornerNotices } = await import('../../../../src/components/CornerNotices');

const css = readFileSync(resolve(__dirname, '../../../../src/index.css'), 'utf8');
/** Tailwind's w-14 and w-48, in rem. */
const WIDTHS = { narrow: 3.5, wide: 12 };

afterEach(cleanup);

describe('the Undo messages', () => {
  it.each([['of a send', 'Sending email...'], ['of a deletion', 'Email deleted']])('%s stand beside the bar of icons', (_what, text) => {
    const { classList } = render(<CornerNotices />).all('p').find((line) => line.textContent === text)!.closest('.fixed')!;
    expect(classList.contains('beside-app-sidebar')).toBe(true);
    expect([...classList].filter((name) => name.startsWith('left-'))).toEqual([]);
  });

  // The folder list is 16rem wide, and the notes start half a rem into it.
  it('are no wider than the folder list', () => {
    const card = render(<CornerNotices />).find('.shadow-2xl')!;
    expect(card.classList.contains('w-60')).toBe(true);
    expect(css).toContain(`.beside-app-sidebar {\n  left: calc(${WIDTHS.narrow}rem + 0.5rem);`);
    expect(readFileSync(resolve(__dirname, '../../../../src/components/Sidebar.tsx'), 'utf8')).toContain('"w-64 min-w-64 ');
  });

  it('move with it when it gets wide', () => {
    const bar = render(<AppSidebar activeSection="mail" onSectionChange={vi.fn()} />).container.querySelector<HTMLElement>('[data-app-sidebar]')!;
    expect(bar.dataset.appSidebar).toBe('narrow');
    expect(bar.classList.contains('w-14')).toBe(true);
    expect(css).toContain(`.beside-app-sidebar {\n  left: calc(${WIDTHS.narrow}rem + `);

    fire([...bar.querySelectorAll('button')].at(-1)!, 'click');
    expect(bar.dataset.appSidebar).toBe('wide');
    expect(bar.classList.contains('w-48')).toBe(true);
    expect(css).toContain(`[data-app-sidebar='wide']) .beside-app-sidebar {\n  left: calc(${WIDTHS.wide}rem + `);
  });
});
