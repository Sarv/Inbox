// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Sidebar } from '../../../../src/components/Sidebar';
import { useEmailStore } from '../../../../src/store/email-store';
import { setQuietElectronAPI } from '../../../helpers/mail-window';
import { act, cleanup, render } from '../../../helpers/render';

/**
 * A snoozed mail that comes back while a view is open.
 *
 * What breaks if this file goes red: the mail is back in the mailbox, but the
 * list on screen does not show it until it is opened again.
 */

const fresh = { ...useEmailStore.getState() };
const folders = [{ id: 'f-inbox', path: 'INBOX', name: 'Inbox' }, { id: 'f-sent', path: 'Sent', name: 'Sent' }];
let wake: (data: { count: number }) => void;
const reads = { refreshInboxView: vi.fn(async () => {}), refreshVirtualFolder: vi.fn(async () => {}), mergeNewEmails: vi.fn(async () => {}), goToEmailPage: vi.fn(async () => {}) };
const count = vi.fn(async (_accountIds?: string[]): Promise<{ success: boolean; data?: number }> => ({ success: true, data: 0 }));

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  setQuietElectronAPI({ folders: { list: vi.fn(async () => ({ success: true, data: folders })) }, snooze: {
    count, onWakeup: (listener: typeof wake) => { wake = listener; }, removeWakeupListener: vi.fn(),
  } });
  Object.values(reads).forEach((read) => read.mockClear());
  count.mockReset().mockResolvedValue({ success: true, data: 0 });
});
afterEach(() => { cleanup(); act(() => useEmailStore.setState(fresh)); vi.restoreAllMocks(); });

describe('a snoozed mail that wakes up', () => {
  it.each<[string, Record<string, unknown>, keyof typeof reads | null, unknown[]]>([
    ['Inbox', { selectedFolderId: 'f-inbox' }, 'refreshInboxView', []],
    ['All Inboxes', { selectedVirtualFolder: 'virtual-unified' }, 'refreshInboxView', []],
    ['Starred', { selectedVirtualFolder: 'virtual-starred' }, 'refreshVirtualFolder', ['starred']],
    ['another folder', { selectedFolderId: 'f-sent' }, 'mergeNewEmails', ['f-sent']],
    // Changed deliberately: opening the view again closed the email being read
    // and went back to its first page.
    ['Snoozed', { viewingSnoozed: true, emailsPage: 2 }, 'goToEmailPage', [2]],
    ['a category', { selectedFolderId: 'f-inbox', viewingAICategory: 'invoice', aiCategoryCountsLastUpdate: 1 }, null, []],
  ])('shows in %s at once', async (_name, view, read, args) => {
    act(() => useEmailStore.setState({
      ...fresh, ...reads, activeAccountId: 'work', accounts: [{ id: 'work', email: 'work@example.test' }], selectedFolderId: null, selectedVirtualFolder: null,
      folders, ...view,
    } as never));
    render(<Sidebar />);
    await act(async () => { await Promise.resolve(); });
    Object.values(reads).forEach((each) => each.mockClear());
    await act(async () => { wake({ count: 1 }); await Promise.resolve(); });
    expect(Object.entries(reads).filter(([, mock]) => mock.mock.calls.length).map(([name, mock]) => [name, mock.mock.calls])).toEqual(read ? [[read, [args]]] : []);
    // The list of a category reads itself again when this moves.
    if (!read) expect(useEmailStore.getState().aiCategoryCountsLastUpdate).toBeGreaterThan(1);
  });
});

describe('the number beside Snoozed', () => {
  const open = async (view: Record<string, unknown>) => {
    act(() => useEmailStore.setState({
      ...fresh, ...reads, activeAccountId: 'work', selectedFolderId: 'f-inbox', selectedVirtualFolder: null, folders,
      accounts: [{ id: 'work', email: 'work@example.test' }, { id: 'home', email: 'home@example.test' }, { id: 'left-out', email: 'x@example.test', includeInUnified: false }], ...view,
    } as never));
    render(<Sidebar />);
    await settle();
  };
  const settle = () => act(async () => { await new Promise((done) => { setTimeout(done, 5); }); });
  const shown = () => [...document.querySelectorAll('button')].find((row) => row.textContent?.startsWith('Snoozed'))!.textContent!.replace('Snoozed', '');

  // Breaks: from All Inboxes the number is that of one account, and the view
  // behind it lists others.
  it('is that of the accounts the view would list', async () => {
    count.mockImplementation(async (ids) => ({ success: true, data: ids ? ids.length + 5 : 3 }));
    await open({});
    expect(count).toHaveBeenLastCalledWith(undefined);
    expect(shown()).toBe('3');
    act(() => useEmailStore.setState({ selectedFolderId: null, selectedVirtualFolder: 'virtual-unified' }));
    await settle();
    expect(count).toHaveBeenLastCalledWith(['work', 'home']);
    expect(shown()).toBe('7');
    // And stays that, in the view itself.
    act(() => useEmailStore.setState({ selectedVirtualFolder: null, viewingSnoozed: true, snoozedInAllInboxes: true }));
    await settle();
    expect(shown()).toBe('7');
  });

  // Breaks: it stays as it was when the app started, whatever is snoozed, comes
  // back or which account is shown.
  it('is read again after a snooze, a return and another account', async () => {
    await open({});
    const calls = () => count.mock.calls.length;
    let before = calls();
    act(() => useEmailStore.setState({ folders: [...folders] } as never));
    await settle();
    expect(calls()).toBe(++before);
    act(() => wake({ count: 1 }));
    await settle();
    expect(calls()).toBe(++before);
    act(() => useEmailStore.setState({ activeAccountId: 'home' }));
    await settle();
    expect(calls()).toBe(++before);
  });

  // Breaks: a count that could not be read says that nothing is snoozed; or the
  // answer for the account before is shown for this one.
  it('stays when it cannot be read, and takes no late answer', async () => {
    count.mockResolvedValue({ success: true, data: 4 });
    await open({});
    count.mockResolvedValueOnce({ success: false });
    act(() => wake({ count: 1 }));
    await settle();
    expect(shown()).toBe('4');
    count.mockRejectedValueOnce(new Error('gone'));
    act(() => wake({ count: 1 }));
    await settle();
    expect(shown()).toBe('4');
    let answer!: (value: { success: boolean; data: number }) => void;
    count.mockImplementationOnce(() => new Promise((done) => { answer = done; }));
    act(() => wake({ count: 1 }));
    count.mockResolvedValue({ success: true, data: 1 });
    act(() => useEmailStore.setState({ activeAccountId: 'home' }));
    await settle();
    await act(async () => { answer({ success: true, data: 99 }); });
    expect(shown()).toBe('1');
  });
});
