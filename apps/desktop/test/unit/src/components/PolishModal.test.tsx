// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PolishModal } from '../../../../src/components/PolishModal';
import type { PolishContext } from '../../../../src/services/ai-service';
import { act, cleanup, fire, render, settle } from '../../../helpers/render';

/**
 * The Polish dialog shows the user their rewritten draft; the log gets none of it.
 *
 * What breaks if this file fails: the polished draft (`[PolishModal] Received
 * result: {subject, body}`) or a failure message that quotes it is written to
 * app.log, which the renderer forwards in release builds — or the dialog stops
 * showing the result or the error to the user.
 */

const SENTINEL = 'SENTINEL-DRAFT-4d0a';
const h = vi.hoisted(() => ({ polishText: vi.fn() }));
vi.mock('../../../../src/services/ai-service', () => ({
  polishText: h.polishText,
  getDefaultProvider: () => null,
}));
vi.mock('../../../../src/components/SandboxedEmailBody', () => ({
  SandboxedEmailBody: ({ html }: { html: string }) => <div data-testid="polished">{html}</div>,
}));

const context: PolishContext = { mode: 'new', polishMode: 'full' };
const consoleLines = (): string[] => (['log', 'info', 'warn', 'error', 'debug'] as const)
  .flatMap((method) => vi.mocked(console[method]).mock.calls)
  .map((args) => args.map((arg) => (typeof arg === 'string' ? arg : arg instanceof Error ? `${arg.stack} ${arg.message}` : JSON.stringify(arg))).join(' '));

beforeEach(() => {
  h.polishText.mockReset();
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('PolishModal logging', () => {
  // Breaks: the polished draft is logged when it arrives.
  it('shows the polished draft and logs nothing of it', async () => {
    h.polishText.mockResolvedValue({ subject: `Re: ${SENTINEL}`, body: `<p>${SENTINEL} body</p>` });
    const mounted = render(<PolishModal originalText={`draft ${SENTINEL}`} originalSubject={SENTINEL} context={context} onAccept={vi.fn()} onClose={vi.fn()} />);
    await settle();
    expect(mounted.find('[data-testid="polished"]')?.textContent).toBe(`<p>${SENTINEL} body</p>`);
    expect(mounted.container.textContent).toContain(`Re: ${SENTINEL}`);
    for (const line of consoleLines()) expect(line).not.toContain(SENTINEL);
  });

  // Breaks: a failure is logged with its message — which the user still sees —
  // instead of only what it was.
  it('shows a failure to the user and logs only its class and status', async () => {
    h.polishText.mockRejectedValue(Object.assign(new Error(`API request failed: 400 - near "${SENTINEL}"`), { status: 400 }));
    const mounted = render(<PolishModal originalText={`draft ${SENTINEL}`} context={context} onAccept={vi.fn()} onClose={vi.fn()} />);
    await settle();
    expect(mounted.container.textContent).toContain(`near "${SENTINEL}"`);
    const lines = consoleLines();
    expect(lines.some((line) => line.includes('polish failed {"name":"Error","status":400}'))).toBe(true);
    for (const line of lines) expect(line).not.toContain(SENTINEL);
  });
});

describe('PolishModal with the keyboard', () => {
  const press = (key: string, init: KeyboardEventInit = {}) => act(() => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
  });
  const open = async (onClose = vi.fn()) => {
    const mounted = render(<PolishModal originalText="draft" context={context} onAccept={vi.fn()} onClose={onClose} />);
    await settle();
    return { mounted, onClose, dialog: mounted.find('[role="dialog"]')! };
  };
  const button = (mounted: ReturnType<typeof render>, text: string) => mounted.all('button').find((b) => b.textContent?.includes(text))!;

  // Breaks: after a failed second try the keyboard is with nothing, and Escape leaves the
  // dialog standing over the draft.
  it('closes on Escape after a failed Try Again, and keeps the keyboard until then', async () => {
    h.polishText.mockRejectedValue(new Error('The AI provider did not answer.'));
    const { mounted, onClose, dialog } = await open();
    const again = button(mounted, 'Try Again');
    again.focus();
    expect(document.activeElement).toBe(again);
    fire(again, 'click');
    await settle();
    expect(h.polishText).toHaveBeenCalledTimes(2);
    expect(dialog.contains(document.activeElement)).toBe(true);
    press('Escape');
    expect(onClose).toHaveBeenCalledOnce();
  });

  // Breaks: Escape in the dialog also reaches what lies under it (the composer, the open
  // email), which then closes as well.
  it('keeps Escape for itself', async () => {
    h.polishText.mockResolvedValue({ subject: '', body: 'better' });
    const under = vi.fn();
    document.addEventListener('keydown', under);
    const { onClose } = await open();
    press('Escape');
    document.removeEventListener('keydown', under);
    expect(onClose).toHaveBeenCalledOnce();
    expect(under).not.toHaveBeenCalled();
  });

  // Breaks: a screen reader is not told that a dialog opened, or what it and its x are.
  it('is a named dialog with a named close button', async () => {
    h.polishText.mockResolvedValue({ subject: '', body: 'better' });
    const { mounted, onClose, dialog } = await open();
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(dialog.getAttribute('aria-labelledby')!)?.textContent).toMatch(/Polish/);
    fire(mounted.byLabel('Close'), 'click');
    expect(onClose).toHaveBeenCalledOnce();
  });

  // Breaks: Tab walks out of the dialog into the draft behind it.
  it('keeps Tab inside', async () => {
    h.polishText.mockRejectedValue(new Error('no answer'));
    const { mounted, dialog } = await open();
    const controls = [...dialog.querySelectorAll('button')].filter((b) => !b.disabled);
    controls.at(-1)!.focus();
    press('Tab');
    expect(document.activeElement).toBe(controls[0]);
    press('Tab', { shiftKey: true });
    expect(document.activeElement).toBe(controls.at(-1));
    mounted.unmount();
  });

  // Breaks: closing the dialog leaves the keyboard with nothing instead of the draft, or
  // takes the cursor from the editor the accepted text went into.
  it('gives the keyboard back when it closes, unless something has it by then', async () => {
    h.polishText.mockResolvedValue({ subject: '', body: 'better' });
    const editor = document.body.appendChild(document.createElement('textarea'));
    const other = document.body.appendChild(document.createElement('textarea'));
    editor.focus();
    const first = await open();
    expect(document.activeElement).toBe(first.dialog);
    first.mounted.unmount();
    expect(document.activeElement).toBe(editor);
    const second = await open();
    other.focus();
    second.mounted.unmount();
    expect(document.activeElement).toBe(other);
    editor.remove();
    other.remove();
  });
});
