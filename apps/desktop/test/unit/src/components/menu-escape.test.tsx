// @vitest-environment happy-dom
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Escape in the menus of the mail list, the reader and the sidebar, with the
// real menus and the real keys.
//
// What breaks if this file goes red: Escape pressed to close a menu closes the
// email the user is reading, and leaves the menu open over the list.

const h = vi.hoisted(() => ({ state: {} as Record<string, any> }));
vi.mock('../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign((selector?: (s: unknown) => unknown) => (selector ? selector(h.state) : h.state), { getState: () => h.state }),
}));

import { AccountSwitcher } from '../../../../src/components/AccountSwitcher';
import { CategoryMenu } from '../../../../src/components/CategoryMenu';
import { SectionHeader } from '../../../../src/components/email-list/SectionHeader';
import { SnoozeDropdown } from '../../../../src/components/email-list/SnoozeDropdown';
import type { SectionHeaderProps } from '../../../../src/components/email-list/types';
import { FolderPicker } from '../../../../src/components/FolderPicker';
import { LabelMenu } from '../../../../src/components/LabelMenu';
import { SidebarLabels } from '../../../../src/components/SidebarLabels';
import { ViewModeDropdown } from '../../../../src/components/ViewModeDropdown';
import { useKeyboardShortcuts } from '../../../../src/hooks/useKeyboardShortcuts';
import { isPopupOpen } from '../../../../src/utils/keyboard-scope';
import { clickInMailBody } from '../../../helpers/click-in-mail-body';
import { act, cleanup, fire, render, settle } from '../../../helpers/render';

const goTo = vi.fn();
function Mail({ children }: { children: React.ReactNode }) {
  useKeyboardShortcuts({ setActiveSection: goTo, focusSearch: vi.fn() });
  return <>{children}</>;
}
function ViewMode() {
  const [open, setOpen] = useState(false);
  return <ViewModeDropdown showDropdown={open} setShowDropdown={setOpen} />;
}
function SnoozeHost() {
  const [open, setOpen] = useState(false);
  return <div className="relative"><button aria-label="Snooze" onClick={() => setOpen(true)} />
    {open && <SnoozeDropdown emailId="open" onSnooze={vi.fn()} onClose={() => setOpen(false)} />}</div>;
}
function Section() {
  const [menu, setMenu] = useState<string | null>(null);
  const props = { sectionId: 's', label: 'Unread', count: 1, totalInSection: 1, isCollapsed: false, onToggleCollapse: vi.fn(), onManageSettings: vi.fn() };
  return <SectionHeader {...(props as unknown as SectionHeaderProps)} showMenu={menu === 's'} onSetSectionMenuId={setMenu} />;
}

const press = (key: string, target: EventTarget = document.body) => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  act(() => { target.dispatchEvent(event); });
};
const shows = (text: string) => document.body.textContent!.includes(text) || !!document.querySelector(`[placeholder="${text}"]`);
const button = (text: string) => [...document.querySelectorAll<HTMLElement>('button')].find((el) => el.textContent?.trim() === text)!;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  h.state = {
    selectedEmailId: 'open', highlightedEmailId: 'open', threadEmails: [], emails: [], searchResults: [], searchQuery: '',
    folders: [{ id: 'f-clients', path: 'Clients', name: 'Clients' }], labels: [{ id: 'l1', name: 'Work', color: '#2563eb' }],
    accounts: [{ id: 'account-a', email: 'me@example.test' }], accountUnread: {}, backgroundSecurityRefusals: {},
    activeAccountId: 'account-a', selectedVirtualFolder: null, viewMode: 'vertical', setViewMode: vi.fn(), loadLabels: vi.fn(async () => {}),
    getNavigationThreads: () => [], selectEmail: vi.fn(), clearSearch: vi.fn(), refreshCategoryCounts: vi.fn(async () => {}),
  };
  const setEmailCategory = vi.fn(() => new Promise(() => {})); // a save that has not finished
  window.electronAPI = {
    ai: {
      getCategoryDefinitions: async () => ({ success: true, data: [{ slug: 'important', name: 'Important', isEnabled: true }] }),
      getEmailCategoriesBatch: async () => ({ success: true, data: {} }), setEmailCategory,
    },
  } as unknown as typeof window.electronAPI;
});
afterEach(cleanup);

const menus: [string, React.ReactElement, string, string][] = [
  ['the reader\'s Categories menu', <CategoryMenu emailId="open" />, 'button[aria-label="Categories"]', 'Select categories.'],
  ['the View mode menu', <ViewMode />, 'button[title="View mode"]', 'Horizontal split'],
  ['the menu of an Inbox section', <Section />, 'button[aria-label="Section options"]', 'Manage Inbox settings'],
  ['the label menu', <LabelMenu applied={new Set()} onToggle={vi.fn()} />, 'button[aria-label="Label"]', 'Create new label'],
  ['the folder menu', <FolderPicker title="Move to folder" icon={null} onPick={vi.fn()} />, 'button[aria-label="Move to folder"]', 'Filter folders'],
  ['the account list', <AccountSwitcher />, 'button[title="Switch account"]', 'Add account'],
  ['the menu of a sidebar label', <SidebarLabels />, 'button[aria-label="Label options"]', 'Remove label'],
];

/** Every menu above, and the one a row opens. */
const allMenus = [...menus, ['the Snooze menu', <SnoozeHost />, 'button[aria-label="Snooze"]', ''] as (typeof menus)[number]];

describe('a mail key while a menu is open', () => {
  // THE regression (5-07): e pressed with Categories or Snooze open archived the
  // mail, and the menu stayed open over the next one: the next click changed the
  // wrong mail.
  beforeEach(() => Object.assign(h.state, {
    archiveEmail: vi.fn(async () => {}), threadAccountId: 'account-a', threadEmails: [{ id: 'open', threadId: 't', tags: '|INBOX|', date: 1 }],
  }));

  it.each(allMenus)('does nothing under %s, and works again once it is closed', async (_name, element, trigger) => {
    render(<Mail>{element}</Mail>);
    fire(document.querySelector(trigger), 'click');
    await settle();
    // On the toolbar button that opened it, and on the page after a click inside.
    press('e', document.querySelector(trigger)!);
    press('e');
    expect(h.state.archiveEmail).not.toHaveBeenCalled();
    press('Escape');
    press('e');
    expect(h.state.archiveEmail).toHaveBeenCalledOnce();
  });

  // Breaks: a click on a mail leaves the menu open, and from then on no mail key
  // does anything. The View mode menu did that; Categories and the account list
  // did after a click in the text of the open mail, which is a page of its own.
  it.each(allMenus)('works again after a click beside %s, which closes it', async (_name, element, trigger) => {
    render(<Mail>{element}<div id="row" /></Mail>);
    const clicks = [() => fire(document.querySelector('#row'), 'mousedown'), clickInMailBody];
    for (const [index, clickElsewhere] of clicks.entries()) {
      fire(document.querySelector(trigger), 'click');
      await settle();
      expect(isPopupOpen()).toBe(true);
      clickElsewhere();
      expect(isPopupOpen()).toBe(false);
      press('e');
      expect(h.state.archiveEmail).toHaveBeenCalledTimes(index + 1);
    }
  });
});

describe('Escape', () => {
  // THE regression (ui-consistency-8): the menu stayed and the email closed; a
  // second Escape threw the user into the Inbox with the menu still open.
  it.each(menus)('closes %s and nothing else, wherever the focus is; the next one reaches the mail', async (_name, element, trigger, content) => {
    render(<Mail>{element}</Mail>);
    // The focus is on the menu's button, or (after a click on empty space) on the page.
    for (const focus of [() => document.querySelector(trigger)!, () => document.body]) {
      fire(document.querySelector(trigger), 'click');
      await settle();
      expect(shows(content)).toBe(true);
      press('Escape', focus());
      expect(shows(content)).toBe(false);
    }
    expect(h.state.selectEmail).not.toHaveBeenCalled();
    expect(goTo).not.toHaveBeenCalled();
    press('Escape');
    expect(h.state.selectEmail).toHaveBeenCalledExactlyOnceWith(null);
  });

  // Breaks: Escape while the choice is being saved closes the email behind it.
  it('does nothing while the Categories menu saves', async () => {
    render(<Mail><CategoryMenu emailId="open" /></Mail>);
    fire(document.querySelector('button[aria-label="Categories"]'), 'click');
    await settle();
    fire(button('Important'), 'click');
    fire(button('Apply'), 'click');
    press('Escape');
    expect(shows('Select categories.')).toBe(true);
    expect(h.state.selectEmail).not.toHaveBeenCalled();
  });

  // Breaks: Escape in "New label" closes the menu under it and leaves the dialog.
  it('closes the new-label dialog first, then the label menu', async () => {
    render(<Mail><LabelMenu applied={new Set()} onToggle={vi.fn()} /></Mail>);
    fire(document.querySelector('button[aria-label="Label"]'), 'click');
    fire(button('Create new label'), 'click');
    expect(shows('New label')).toBe(true);
    press('Escape');
    expect(shows('New label')).toBe(false);
    expect(shows('Create new label')).toBe(true);
    press('Escape');
    expect(shows('Create new label')).toBe(false);
    expect(h.state.selectEmail).not.toHaveBeenCalled();
  });
});
