// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The windows that hold a form and close on a click beside them.
 *
 * What breaks if this file fails: selecting text and letting go beside the
 * window closes it, and everything typed in it is gone.
 */

const state: Record<string, unknown> = { loadLabels: vi.fn() };
vi.mock('../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign((select: (s: Record<string, unknown>) => unknown) => select(state), { getState: () => state }),
}));

import { NewLabelDialog } from '../../../../src/components/NewLabelDialog';
import { CategorizationTab } from '../../../../src/components/settings/ai/CategorizationTab';
import { defaultSettings } from '../../../../src/components/settings/types';
import { cleanup, fire, render, settle, typeInto, type Mounted } from '../../../helpers/render';

/** A selection dragged from `from` and let go on the backdrop: the browser clicks the backdrop. */
const dragOut = (from: Element, backdrop: Element) => { fire(from, 'mousedown'); fire(backdrop, 'mouseup'); fire(backdrop, 'click'); };
const clickBeside = (backdrop: Element) => { fire(backdrop, 'mousedown'); fire(backdrop, 'mouseup'); fire(backdrop, 'click'); };
let view: Mounted;

beforeEach(() => {
  (window as unknown as { electronAPI: unknown }).electronAPI = { ai: { getCategoryDefinitions: vi.fn(async () => ({ success: true, data: [] })) } };
});
afterEach(() => { cleanup(); });

describe('New label', () => {
  it('stays open for a drag that ends beside it, and closes for a click there', () => {
    const onClose = vi.fn();
    view = render(<NewLabelDialog labels={[]} onClose={onClose} />);
    const backdrop = view.find('[role="dialog"]')!;
    dragOut(view.find('input')!, backdrop);
    expect(onClose).not.toHaveBeenCalled();
    clickBeside(backdrop);
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe('New label with a name in it', () => {
  const name = () => view.find('input[type="text"]') as HTMLInputElement;

  // Breaks: a name typed for a label is lost with one slip of the mouse. Cancel and Escape still close.
  it('stays for a click beside it', () => {
    const onClose = vi.fn();
    view = render(<NewLabelDialog labels={[]} onClose={onClose} />);
    typeInto(name(), 'Clients');
    clickBeside(view.find('[role="dialog"]')!);
    expect(onClose).not.toHaveBeenCalled();
    expect(name().value).toBe('Clients');
    fire(name(), 'keydown', { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  // Breaks: Escape, pressed to answer a question that lies over the window, closes both.
  it('leaves Escape to a question over it', () => {
    const onClose = vi.fn();
    view = render(<><NewLabelDialog labels={[]} onClose={onClose} /><div data-confirm-dialog /></>);
    fire(name(), 'keydown', { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('Add custom category', () => {
  const title = () => view.all('h3').find((heading) => heading.textContent === 'Add Custom Category');
  const backdrop = () => title()!.closest('.fixed')!;
  const open = async () => {
    view = render(<CategorizationTab aiProviders={[]} settings={defaultSettings} updateSetting={vi.fn()} promptDrafts={{}} onPromptDraft={vi.fn()} onSavePrompt={vi.fn(async () => undefined)} />);
    await settle();
    fire(view.all('button').find((item) => item.textContent?.includes('Add'))!, 'click');
  };

  // Breaks: a long category description is lost with one slip of the mouse.
  it('keeps what was written, whatever happens beside it', async () => {
    await open();
    const field = backdrop().querySelector('input')!;
    typeInto(field, 'Invoices');
    dragOut(field, backdrop());
    clickBeside(backdrop());
    expect(title()).toBeDefined();
    expect(backdrop().querySelector('input')!.value).toBe('Invoices');
  });

  it('closes for a click beside it while nothing is written', async () => {
    await open();
    dragOut(backdrop().querySelector('input')!, backdrop());
    expect(title()).toBeDefined();
    clickBeside(backdrop());
    expect(title()).toBeUndefined();
  });
});
