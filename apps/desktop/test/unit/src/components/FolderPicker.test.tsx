// @vitest-environment happy-dom
import type { ComponentProps } from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BulkActionBar } from '../../../../src/components/email-list/BulkActionBar';
import { selectedAccountIdsOf } from '../../../../src/components/email-list/selection-accounts';
import { FolderPicker } from '../../../../src/components/FolderPicker';
import { cleanup, fire, render, settle, typeInto, type Mounted } from '../../../helpers/render';

// "Move to folder" and "Copy to folder". THE regression (mail-list-19): in "All
// Inboxes" the menu listed the active account's folders whatever was ticked, so
// a move failed, or landed in a folder of the same name in the wrong account,
// and mail of a second account vanished from the list without being moved.

const store = vi.hoisted(() => ({} as Record<string, any>));
vi.mock('../../../../src/store/email-store', () => ({
  useEmailStore: (select?: (state: typeof store) => unknown) => (select ? select(store) : store),
}));

const list = vi.fn();
const folder = (id: string, path = id) => ({ id, path, name: path });
const entries = (view: Mounted) => view.all('button[title]').map((b) => b.getAttribute('title'));
const text = () => document.body.textContent ?? '';

beforeEach(() => {
  for (const key of Object.keys(store)) delete store[key];
  Object.assign(store, { folders: [folder('Mine')], activeAccountId: 'mine', viewAccountId: null, sendingStatus: null });
  list.mockReset().mockResolvedValue({ success: true, data: [folder('Invoices'), folder('Clients')] });
  vi.stubGlobal('window', Object.assign(globalThis.window, { electronAPI: { folders: { list } } }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('whose folders the menu lists', () => {
  const picker = (over: Partial<ComponentProps<typeof FolderPicker>> = {}) => render(<FolderPicker title="Move" icon={<i />} onPick={() => {}} {...over} />);

  it('is the active account\'s for its own mail, without asking main', async () => {
    const view = picker({ accountId: 'mine' });
    fire(view.byLabel('Move'), 'click');
    await settle();
    expect(entries(view)).toEqual(['Mine']);
    expect(list).not.toHaveBeenCalled();
  });

  // Breaks: an email of another account opened in "All Inboxes" is offered my folders.
  it.each([
    ['of the ticked mail', { accountId: 'other' }, null],
    ['of the open email', {}, 'other'],
  ])('is the account\'s %s', async (_name, props, viewAccountId) => {
    store.viewAccountId = viewAccountId;
    const onPick = vi.fn();
    const view = picker({ ...props, onPick });
    expect(list).not.toHaveBeenCalled(); // asked for only when the menu opens
    fire(view.byLabel('Move'), 'click');
    expect(text()).toContain('Loading folders…');
    await settle();
    expect(list).toHaveBeenCalledExactlyOnceWith('other');
    expect(entries(view)).toEqual(['Clients', 'Invoices']);
    fire(view.find('button[title="Invoices"]'), 'click');
    expect(onPick).toHaveBeenCalledExactlyOnceWith('Invoices');
  });

  // Breaks: a list that could not be read reads as "this account has no folders".
  it.each([
    ['answers a failure', () => list.mockResolvedValueOnce({ success: false, error: 'x' })],
    ['throws', () => list.mockRejectedValueOnce(new Error('x'))],
  ])('says so when main %s, and tries again', async (_name, arrange) => {
    arrange();
    const view = picker({ accountId: 'other' });
    fire(view.byLabel('Move'), 'click');
    await settle();
    expect(text()).toContain("Could not load this account's folders.");
    expect(text()).not.toContain('No folders.');
    fire(view.all('button').find((b) => b.textContent === 'Try again')!, 'click');
    await settle();
    expect(entries(view)).toEqual(['Clients', 'Invoices']);
  });

  // Breaks: a slow answer for one account fills the menu of another.
  it('ignores an answer for an account that is no longer chosen', async () => {
    let late!: (value: unknown) => void;
    list.mockReturnValueOnce(new Promise((resolve) => { late = resolve; }));
    const view = picker({ accountId: 'slow' });
    fire(view.byLabel('Move'), 'click');
    view.rerender(<FolderPicker title="Move" icon={<i />} onPick={() => {}} accountId="other" />);
    await settle();
    await act(async () => { late({ success: true, data: [folder('Wrong')] }); });
    expect(entries(view)).toEqual(['Clients', 'Invoices']);
  });
});

// THE regression (5-31): typing a folder's name and Enter did nothing, and the
// menu called folders by the server's names ("INBOX.Junk"), not the sidebar's.
describe('choosing a folder', () => {
  const named = (path: string, specialUse?: string) => ({ ...folder(path), name: path.split(/[./]/).pop()!, specialUse });
  const open = (props: Partial<ComponentProps<typeof FolderPicker>> = {}) => {
    const onPick = vi.fn();
    const view = render(<FolderPicker title="Move" icon={<i />} onPick={onPick} {...props} />);
    fire(view.byLabel('Move'), 'click');
    return { view, onPick, box: view.find('input')! as HTMLInputElement };
  };
  const shown = (view: Mounted) => view.all('[role="option"]').map((row) => row.textContent);
  const marked = (view: Mounted) => view.all('[aria-selected="true"]').map((row) => row.textContent);
  const key = (box: HTMLElement, name: string, over: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...over });
    act(() => { box.dispatchEvent(event); });
    return event;
  };

  it('takes the only match with Enter, once', () => {
    store.folders = [folder('Alpha'), folder('Beta')];
    const { view, onPick, box } = open();
    typeInto(box, 'bet');
    expect(key(box, 'Enter').defaultPrevented).toBe(true);
    expect(onPick).toHaveBeenCalledExactlyOnceWith('Beta');
    expect(view.find('input')).toBeNull();
  });

  it('moves with the arrow keys, round the ends, and begins at the first match again', () => {
    store.folders = ['Alpha', 'Beta', 'Gamma'].map((path) => folder(path));
    const { view, onPick, box } = open();
    expect(marked(view)).toEqual(['Alpha']);
    key(box, 'ArrowDown');
    expect(marked(view)).toEqual(['Beta']);
    expect(view.find(`#${CSS.escape(box.getAttribute('aria-activedescendant')!)}`)?.textContent).toBe('Beta');
    key(box, 'ArrowUp'); key(box, 'ArrowUp');
    expect(marked(view)).toEqual(['Gamma']);
    typeInto(box, 'a');
    expect(marked(view)).toEqual(['Alpha']);
    key(box, 'ArrowUp'); key(box, 'Enter');
    expect(onPick).toHaveBeenCalledExactlyOnceWith('Gamma');
  });

  // Breaks: Enter with nothing found moves the mail somewhere, or the Enter that
  // ends a Japanese word picks a folder half-way through typing its name.
  it('does nothing without a match, or while a word is being composed', () => {
    store.folders = [folder('Alpha')];
    const { onPick, box } = open();
    key(box, 'Enter', { isComposing: true });
    typeInto(box, 'zzz');
    key(box, 'Enter'); key(box, 'ArrowDown');
    expect(onPick).not.toHaveBeenCalled();
  });

  // Breaks: a folder is removed on the server while the menu is open, and Enter
  // then stops the whole window instead of taking the folder that is marked.
  it('keeps a mark when the folders become fewer meanwhile', () => {
    store.folders = ['Alpha', 'Beta', 'Gamma'].map((path) => folder(path));
    const { view, onPick, box } = open();
    key(box, 'ArrowUp');
    expect(marked(view)).toEqual(['Gamma']);
    store.folders = store.folders.slice(0, 1);
    view.rerender(<FolderPicker title="Move" icon={<i />} onPick={onPick} />);
    expect(marked(view)).toEqual(['Alpha']);
    key(box, 'Enter');
    expect(onPick).toHaveBeenCalledExactlyOnceWith('Alpha');
  });

  it('calls folders what the sidebar calls them, and finds them by either name', () => {
    store.folders = [named('INBOX'), named('INBOX.Junk', '\\Junk'), named('INBOX.Trash', '\\Trash'), named('INBOX.Clients.2026'), named('Clients/2026'), named('INBOX.Notes')];
    const { view, box } = open();
    expect(shown(view)).toEqual(['Clients.2026', 'Clients/2026', 'Inbox', 'Notes', 'Spam', 'Trash']);
    typeInto(box, 'spam');
    expect(shown(view)).toEqual(['Spam']);
    typeInto(box, 'junk');
    expect(shown(view)).toEqual(['Spam']);
  });

  // Breaks: two folders read the same, and mail goes to the wrong one.
  it('shows the whole path of two folders that would read the same', () => {
    store.folders = [named('INBOX/Notes'), named('Notes'), named('[Gmail]/Sent Mail', '\\Sent'), named('Sent')];
    const { view } = open();
    expect(shown(view)).toEqual(['[Gmail]/Sent Mail', 'INBOX/Notes', 'Notes', 'Sent']);
  });

  // Breaks: the button's tooltip lies over the first folder of the menu.
  it('puts the tooltip away while the menu is open', () => {
    vi.useFakeTimers();
    try {
      const view = render(<FolderPicker title="Move it" icon={<i />} onPick={() => {}} />);
      const hover = () => { fire(view.byLabel('Move it')!.parentElement, 'mouseover'); act(() => { vi.advanceTimersByTime(100); }); };
      hover();
      expect(text()).toContain('Move it');
      fire(view.byLabel('Move it'), 'click');
      expect(text()).not.toContain('Move it');
    } finally { vi.useRealTimers(); }
  });
});

describe('the bulk bar\'s Move and Copy', () => {
  const bar = (selectedAccountIds?: string[]) => {
    // The bar's other handlers are not used here.
    const props = { selectedCount: 2, totalCount: 5, hasSelection: true, selectedAccountIds } as unknown as ComponentProps<typeof BulkActionBar>;
    return render(<BulkActionBar {...props} />);
  };

  it.each(['Move to folder', 'Copy to folder'])('%s: off when mail of two accounts is ticked', async (label) => {
    const view = bar(['mine', 'other']);
    const button = view.byLabel(label)!;
    expect(button.getAttribute('aria-disabled')).toBe('true');
    fire(button, 'click');
    await settle();
    expect(view.find('input[placeholder]')).toBeNull();
    expect(list).not.toHaveBeenCalled();
  });

  it.each(['Move to folder', 'Copy to folder'])('%s: lists the folders of the one account that is ticked', async (label) => {
    const view = bar(['other']);
    fire(view.byLabel(label), 'click');
    await settle();
    expect(list).toHaveBeenCalledExactlyOnceWith('other');
  });

  it('keeps working in a view whose rows name no account', () => {
    expect(bar().byLabel('Move to folder')!.hasAttribute('aria-disabled')).toBe(false);
  });
});

// Breaks: Move is offered for a mixed selection, or refused for a plain folder.
describe('the accounts of the ticked mail', () => {
  const threads = [
    { threadId: 'a', emails: [{ accountId: 'other' }, { accountId: 'other' }] },
    { threadId: 'b', emails: [{}, { accountId: null }] },
    { threadId: 'c', emails: [{ accountId: 'third' }] },
  ];
  it('are read from the ticked rows only; a row without one is the active account\'s', () => {
    expect(selectedAccountIdsOf(threads, new Set(['a']), 'mine')).toEqual(['other']);
    expect(selectedAccountIdsOf(threads, new Set(['b']), 'mine')).toEqual(['mine']);
    expect(selectedAccountIdsOf(threads, new Set(['a', 'b']), 'mine')).toEqual(['other', 'mine']);
    expect(selectedAccountIdsOf(threads, new Set(['b']), null)).toEqual([]);
  });
});
