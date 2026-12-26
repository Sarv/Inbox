// @vitest-environment happy-dom
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The Advanced search form over the mail list, with the app's real mail keys.
//
// What breaks if this file goes red: a letter typed while the form is open
// archives, deletes or stars the mail behind it (SET-D07, live: it moved mail on
// the server), or Escape in the form closes the open mail.

const h = vi.hoisted(() => ({ state: {} as Record<string, any> }));
vi.mock('../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign(() => h.state, { getState: () => h.state }),
}));

import { SearchBar } from '../../../../src/components/SearchBar';
import { useKeyboardShortcuts } from '../../../../src/hooks/useKeyboardShortcuts';
import { act, cleanup, fire, render, settle, typeInto } from '../../../helpers/render';

const search = vi.fn();
const goTo = vi.fn();

function Mail() {
  useKeyboardShortcuts({ setActiveSection: goTo, focusSearch: vi.fn() });
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  return <SearchBar placeholder="Search" localSearchQuery={text} setLocalSearchQuery={setText} onSearch={vi.fn()} onClear={vi.fn()}
    showClearButton={false} searchFocused={false} setSearchFocused={vi.fn()} showAdvancedSearch={open} setShowAdvancedSearch={setOpen}
    getSearchContext={() => null} search={search} viewMode="vertical" initialQuery={text} />;
}

const press = (key: string, target: EventTarget = document.activeElement ?? document.body) => {
  act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
};
const field = (label: string) => document.querySelector<HTMLInputElement>(`[role="dialog"] input[aria-label="${label}"]`)!;
const form = () => document.querySelector('[role="dialog"][aria-label="Advanced search"]');
const suggestion = () => [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('tom@x.example'));
const open = () => fire(document.querySelector('button[aria-label="Advanced search"]'), 'click');
/** Let the suggestion timer run and the contacts arrive. */
const suggest = async () => { act(() => { vi.advanceTimersByTime(200); }); await settle(); };

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  vi.clearAllMocks();
  const row = { id: 'behind', accountId: 'a', threadId: 't', tags: '|INBOX|', date: 1 };
  h.state = {
    selectedEmailId: null, highlightedEmailId: 'behind', emails: [row], threadEmails: [], searchResults: [], searchQuery: '',
    folders: [], accounts: [], labels: [], selectedFolderId: null, selectedVirtualFolder: null, pendingDeletes: [], pendingSend: null,
    getNavigationThreads: () => [{ threadId: 't', emails: [row], latestEmail: row }], usesSectionNav: () => false,
    archiveEmail: vi.fn(async () => {}), deleteEmail: vi.fn(async () => {}), bulkRemoveEmails: vi.fn(async () => {}),
    bulkMarkStarred: vi.fn(), bulkMarkRead: vi.fn(), selectEmail: vi.fn(), clearSearch: vi.fn(), chooseSearchRange: vi.fn(),
  };
  window.electronAPI = { contacts: { list: vi.fn(async () => ({
    success: true, data: { contacts: [{ id: 'c1', email: 'tom@x.example', name: 'Tom Example', displayName: null }] },
  })) } } as unknown as typeof window.electronAPI;
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

const mailTouched = () => ['archiveEmail', 'deleteEmail', 'bulkRemoveEmails', 'bulkMarkStarred', 'bulkMarkRead', 'selectEmail']
  .filter((name) => h.state[name].mock.calls.length > 0);

describe('the Advanced search form', () => {
  // Breaks: "e" typed right after opening the form archives the highlighted mail.
  it('opens with the cursor in its first field', () => {
    render(<Mail />);
    open();
    expect(document.activeElement).toBe(field('From'));
  });

  // THE regression: choosing a contact dropped the focus on the page, and the
  // next letter archived the mail behind the form.
  it('keeps the cursor in the field after a contact was chosen', async () => {
    render(<Mail />);
    open();
    typeInto(field('From'), 'tom');
    await suggest();
    fire(suggestion()!, 'click');
    expect(field('From').value).toBe('tom@x.example');
    expect(suggestion()).toBeUndefined();
    expect(document.activeElement).toBe(field('From'));
    // Typing on asks for suggestions again.
    typeInto(field('From'), 'tom@');
    await suggest();
    expect(suggestion()).toBeDefined();
  });

  // Breaks: after a click on the form's empty space the focus is on the page, and
  // e, d or s there acts on the mail behind it.
  it('lets no mail key through while it is open, wherever the focus is', () => {
    render(<Mail />);
    open();
    for (const key of ['e', 'd', 's', '#', 'Enter', 'j']) press(key, document.body);
    expect(mailTouched()).toEqual([]);
    press('Escape', document.body);
    expect(form()).toBeNull();
    press('e', document.body);
    expect(h.state.archiveEmail).toHaveBeenCalledOnce();
  });

  // Breaks: Escape pressed to close the suggestions throws away the filled-in
  // form, or closes the search and the mail behind it.
  it('closes the suggestions first, then itself, and nothing behind it', async () => {
    h.state.searchQuery = 'old';
    render(<Mail />);
    open();
    typeInto(field('To'), 'tom');
    await suggest();
    expect(suggestion()).toBeDefined();
    press('Escape');
    expect(suggestion()).toBeUndefined();
    expect(field('To').value).toBe('tom');
    press('Escape');
    expect(form()).toBeNull();
    expect(h.state.clearSearch).not.toHaveBeenCalled();
    expect(goTo).not.toHaveBeenCalled();
  });

  // Breaks: the list of one contact field stays open over the next one, so a
  // click meant for "To" lands on a suggestion for "From".
  it('shows the suggestions of one field at a time and closes them on a click elsewhere', async () => {
    render(<Mail />);
    open();
    typeInto(field('From'), 'tom');
    await suggest();
    expect(suggestion()).toBeDefined();
    fire(field('Subject'), 'mousedown');
    expect(suggestion()).toBeUndefined();
    fire(field('From'), 'click');
    expect(suggestion()).toBeDefined();
    // The press on a suggestion does not close the list before the click counts.
    fire(suggestion()!, 'mousedown');
    expect(suggestion()).toBeDefined();
  });

  // Breaks: opening the form with "from:tom" in the box covers the fields under
  // it with suggestions nobody asked for.
  it('shows no suggestions before the user types or clicks', async () => {
    render(<Mail />);
    typeInto(document.querySelector('input[placeholder="Search"]'), 'from:tom');
    open();
    await suggest();
    expect(field('From').value).toBe('tom');
    expect(suggestion()).toBeUndefined();
  });
});
