// @vitest-environment happy-dom
import { StrictMode, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The menus that open at a button in the list, the reader and the sidebar.
 *
 * What breaks if this file goes red: the snooze menu of a row low in the list,
 * or a label's menu at the end of the sidebar, is cut off by the list it is in
 * ("Next week" and "Remove label" can be neither seen nor clicked), or a click
 * in a menu opens the mail behind it.
 */
const h = vi.hoisted(() => ({ state: {} as Record<string, any> }));
vi.mock('../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign((selector?: (s: unknown) => unknown) => (selector ? selector(h.state) : h.state), { getState: () => h.state }),
}));

import { AnchoredMenu } from '../../../../src/components/AnchoredMenu';
import { SnoozeDropdown } from '../../../../src/components/email-list/SnoozeDropdown';
import { LabelMenu } from '../../../../src/components/LabelMenu';
import { SidebarLabels } from '../../../../src/components/SidebarLabels';
import { isPopupOpen } from '../../../../src/utils/keyboard-scope';
import { act, cleanup, fire, render, settle, typeInto } from '../../../helpers/render';

const VIEW = { width: 1000, height: 700 };
/** Where every element is, as far as the page's layout goes. */
let at = { top: 100, bottom: 120, left: 400, right: 430 };
const menu = () => document.querySelector<HTMLElement>('[role="dialog"]');
const button = (text: string) => [...document.querySelectorAll<HTMLElement>('button')].find((el) => el.textContent?.trim() === text)!;
const press = (target: EventTarget) => act(() => { target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });

beforeEach(() => {
  at = { top: 100, bottom: 120, left: 400, right: 430 };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => at as DOMRect);
  vi.stubGlobal('innerWidth', VIEW.width);
  vi.stubGlobal('innerHeight', VIEW.height);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

/** A row with a button that opens a menu, like the clock of a mail row. */
function Row({ onRowClick, edge, held, onClose }: { onRowClick?: () => void; edge?: 'left' | 'right'; held?: boolean; onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div data-testid="list" style={{ overflow: 'hidden' }} onClick={onRowClick}>
      <div>
        <button aria-label="open" onClick={(e) => { e.stopPropagation(); setOpen(!open); }} />
        {open && (
          <AnchoredMenu label="Choices" width={200} height={300} edge={edge} held={held} onClose={() => { onClose?.(); setOpen(false); }}>
            <p>nothing here</p><button aria-label="inside" />
          </AnchoredMenu>
        )}
      </div>
      <button aria-label="elsewhere" />
    </div>
  );
}
const openRow = (props: Parameters<typeof Row>[0] = {}) => {
  const view = render(<Row {...props} />);
  view.byLabel('open')!.focus();
  fire(view.byLabel('open'), 'click');
  return view;
};

describe('where the menu is drawn', () => {
  it('is over the page, not in the list that would cut it off', () => {
    const view = openRow();
    expect(menu()!.parentElement).toBe(document.body);
    expect(view.find('[data-testid="list"]')!.contains(menu())).toBe(false);
    // The mail keys rest while it is open: "e" in a menu must not archive.
    expect(isPopupOpen()).toBe(true);
  });

  it('is under the button, along its right edge', () => {
    openRow();
    expect(menu()!.style).toMatchObject({ top: '124px', left: '230px', width: '200px' });
  });

  it('or along its left edge, and never past the window', () => {
    openRow({ edge: 'left' });
    expect(menu()!.style.left).toBe('400px');
    cleanup();
    at = { ...at, left: 950, right: 980 };
    openRow({ edge: 'left' });
    expect(menu()!.style.left).toBe('792px');
  });

  // THE regression (5-11): the clock of the last row in sight.
  it('opens upward at the bottom of the window', () => {
    at = { ...at, top: 660, bottom: 680 };
    openRow();
    expect(menu()!.style.bottom).toBe('44px');
    expect(menu()!.style.top).toBe('');
  });

  it('goes with its button when the list scrolls or the window changes, but not when the menu itself scrolls', () => {
    openRow();
    at = { ...at, top: 50, bottom: 70 };
    act(() => { menu()!.dispatchEvent(new Event('scroll')); });
    expect(menu()!.style.top).toBe('124px');
    act(() => { document.querySelector('[data-testid="list"]')!.dispatchEvent(new Event('scroll')); });
    expect(menu()!.style.top).toBe('74px');
    at = { ...at, top: 60, bottom: 80 };
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(menu()!.style.top).toBe('84px');
  });
});

describe('what a click does', () => {
  it('on the empty space of the menu is not one on the mail behind it', () => {
    const onRowClick = vi.fn();
    openRow({ onRowClick });
    press(menu()!.querySelector('p')!);
    fire(menu()!.querySelector('p'), 'click');
    expect(onRowClick).not.toHaveBeenCalled();
    expect(menu()).not.toBeNull();
  });

  it('elsewhere closes the menu; on its own button it closes once', () => {
    const onClose = vi.fn();
    const view = openRow({ onClose });
    press(view.byLabel('elsewhere')!);
    expect(menu()).toBeNull();
    fire(view.byLabel('open'), 'click');
    press(view.byLabel('open')!);
    expect(menu()).not.toBeNull(); // the press is not a click away, or the click would open it again
    fire(view.byLabel('open'), 'click');
    expect(menu()).toBeNull();
    expect(onClose).toHaveBeenCalledOnce();
  });
});

// Breaks: a click or Escape in a dialog the menu opened closes the menu under it too.
it('waits while a dialog of its own lies over it', () => {
  const view = openRow({ held: true });
  press(view.byLabel('elsewhere')!);
  act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
  expect(menu()).not.toBeNull();
});

// Breaks: a keyboard user opens the menu and the Tab key walks through the mail list behind it.
describe('the keyboard', () => {
  it.each([['', false], [' (a development run)', true]])('is in the menu while it is open, and back on the button after%s', (_name, strict) => {
    const view = render(strict ? <StrictMode><Row /></StrictMode> : <Row />);
    view.byLabel('open')!.focus();
    fire(view.byLabel('open'), 'click');
    expect(document.activeElement).toBe(menu());
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(view.byLabel('open'));
  });

  it('stays where the user has put it since', () => {
    const view = openRow();
    view.byLabel('elsewhere')!.focus();
    press(view.byLabel('elsewhere')!);
    expect(document.activeElement).toBe(view.byLabel('elsewhere'));
  });
});

// Breaks: the last choices of the snooze menu are cut off again.
describe('the snooze menu', () => {
  it('is drawn over the page, and choosing a time still snoozes that mail', () => {
    const onSnooze = vi.fn(); const onClose = vi.fn();
    render(<div style={{ overflow: 'hidden' }}><SnoozeDropdown emailId="m1" onSnooze={onSnooze} onClose={onClose} /></div>);
    expect(menu()!.parentElement).toBe(document.body);
    expect(menu()!.getAttribute('aria-label')).toBe('Snooze until');
    fire(menu()!.querySelectorAll('button')[1]!, 'click');
    expect(onSnooze).toHaveBeenCalledExactlyOnceWith('m1', expect.any(Number));
    expect(onClose).toHaveBeenCalled();
  });
});

describe('a label\'s menu in the sidebar', () => {
  const saveLabel = vi.fn(async () => ({ success: true }));
  const remove = vi.fn(async () => ({ success: true }));
  beforeEach(() => {
    saveLabel.mockClear(); remove.mockClear();
    h.state = { labels: [{ id: 'l1', name: 'Work', color: '#2563eb' }], loadLabels: vi.fn(async () => {}), saveLabel, selectedVirtualFolder: null, activeAccountId: 'a' };
    window.electronAPI = { labels: { delete: remove } } as unknown as typeof window.electronAPI;
  });
  const openMenu = () => {
    const view = render(<SidebarLabels />);
    fire(view.byLabel('Label options'), 'click');
    return view;
  };

  // THE regression (x-settings-3): "Remove label" of the last label was below the window.
  it('is drawn over the page, and a click elsewhere closes it', () => {
    openMenu();
    expect(menu()!.parentElement).toBe(document.body);
    expect(menu()!.textContent).toContain('Remove label');
    press(document.body);
    expect(menu()).toBeNull();
  });

  // Breaks: choosing a colour in the menu counts as a click away and does nothing.
  it('changes the colour', async () => {
    openMenu();
    press(button('Label color'));
    fire(button('Label color'), 'click');
    const swatch = [...menu()!.querySelectorAll<HTMLElement>('button')].find((b) => b.style.backgroundColor)!;
    press(swatch); fire(swatch, 'click');
    await settle();
    expect(saveLabel).toHaveBeenCalledExactlyOnceWith('l1', { color: expect.any(String) });
    expect(menu()).toBeNull();
  });

  // Breaks (5-38): the question says the mail keeps a tag "until re-labeled",
  // which is not so: nothing shows the label any more, and no mail is deleted.
  it('says what deleting a label does, and deletes it only on a yes', async () => {
    openMenu();
    fire(button('Remove label'), 'click');
    await settle(); // the filters that use the label are read first
    const question = document.body.textContent!;
    expect(question).toContain('Delete the label "Work"? No email is deleted. Emails that have this label no longer show it.');
    expect(question).not.toContain('re-labeled');
    fire(button('Cancel'), 'click');
    await settle();
    expect(remove).not.toHaveBeenCalled();
    fire(document.querySelector('[aria-label="Label options"]'), 'click');
    fire(button('Remove label'), 'click');
    await settle();
    fire(button('Delete'), 'click');
    await settle();
    expect(remove).toHaveBeenCalledExactlyOnceWith('l1');
  });
});

// Breaks (5-21): a new label made with the mouse closes the menu under the
// dialog, so the label exists and the mail does not have it.
describe('the Label menu under its New label dialog', () => {
  it('stays open for the mouse too, with the new label ticked', async () => {
    const onToggle = vi.fn();
    h.state = { labels: [{ id: 'l1', name: 'Work', color: '#2563eb' }], loadLabels: vi.fn(async () => { h.state.labels = [...h.state.labels, { id: 'l2', name: 'Quartz', color: '#16a34a' }]; }), activeAccountId: 'a' };
    window.electronAPI = { labels: { create: vi.fn(async () => ({ success: true, data: { id: 'l2', name: 'Quartz' } })) } } as unknown as typeof window.electronAPI;
    const view = render(<LabelMenu applied={new Set()} onToggle={onToggle} />);
    fire(view.byLabel('Label'), 'click');
    fire(button('Create new label'), 'click');
    typeInto(view.find('input[placeholder="Label name"]'), 'Quartz');
    press(button('Create'));
    fire(button('Create'), 'click');
    await settle();
    expect(view.find('input[placeholder="Label name"]')).toBeNull();
    fire(button('Apply'), 'click');
    expect(onToggle).toHaveBeenCalledExactlyOnceWith('Quartz', true);
  });
});
