// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Sidebar } from '../../../../src/components/Sidebar';
import { useEmailStore } from '../../../../src/store/email-store';
import { setQuietElectronAPI } from '../../../helpers/mail-window';
import { act, cleanup, render, settle } from '../../../helpers/render';

/**
 * Which folders the sidebar lists, and what it says beside them.
 *
 * What breaks if this file goes red: mail is in a folder the user cannot open,
 * or a number in the sidebar is the one of a minute, or an account, ago.
 */

const fresh = { ...useEmailStore.getState() };
const folder = (path: string, more: Record<string, unknown> = {}) =>
  ({ id: `f-${path}`, path, name: path.split('/').pop(), unreadCount: 0, totalCount: 0, ...more });

function show(folders: ReturnType<typeof folder>[], state: Record<string, unknown> = {}) {
  setQuietElectronAPI({ folders: { list: vi.fn(async () => ({ success: true, data: folders })) } });
  act(() => useEmailStore.setState({
    ...fresh, activeAccountId: 'work', accounts: [{ id: 'work', email: 'work@example.test' }], folders, ...state,
  } as never));
  return render(<Sidebar />);
}

/** The rows below the heading, up to the next one. */
function rowsUnder(container: HTMLElement, heading: string): string[] {
  const buttons = [...container.querySelectorAll('button')].map((button) => button.textContent?.trim() ?? '');
  const from = buttons.indexOf(heading);
  if (from < 0) return [];
  const rest = buttons.slice(from + 1);
  const end = rest.findIndex((text) => ['System', 'Labels', 'Folders'].includes(text));
  return end < 0 ? rest : rest.slice(0, end);
}

beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { cleanup(); act(() => useEmailStore.setState(fresh)); vi.restoreAllMocks(); });

describe('a sidebar without folders', () => {
  // THE fault (LT-114). Breaks: a mailbox that could not be opened says "No folders
  // yet", and asks for a Sync button that is not there.
  it('says why there are none', async () => {
    const said = async (answer: unknown, state: Record<string, unknown> = {}) => {
      cleanup();
      setQuietElectronAPI({ folders: { list: vi.fn(async () => answer) } });
      act(() => useEmailStore.setState({ ...fresh, checkingConnection: false, activeAccountId: 'work', accounts: [{ id: 'work', email: 'work@example.test' }], folders: [], ...state } as never));
      const { container } = render(<Sidebar />);
      await settle();
      return container.textContent;
    };
    expect(await said({ success: true, data: [] })).toContain('No folders yet. They appear after the first sync.');
    expect(await said({ success: false, error: 'x' })).toContain('The mailbox of this account could not be opened on this computer.');
    // While the app starts it only means "not opened yet".
    expect(await said({ success: false, error: 'x' }, { checkingConnection: true })).not.toContain('could not be opened');
  });

  // THE fault (LT-116). Breaks: every start and quit without an account writes four
  // errors to app.log, about a mailbox nobody has.
  it('asks main for nothing before there is an account', async () => {
    const list = vi.fn(async () => ({ success: true, data: [] }));
    const count = vi.fn(async () => ({ success: true, data: 3 }));
    setQuietElectronAPI({ folders: { list }, snooze: { count, onWakeup: vi.fn() } });
    act(() => useEmailStore.setState({ ...fresh, activeAccountId: null, accounts: [], folders: [] } as never));
    render(<Sidebar />);
    await settle();
    expect(list).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
    // The first account: now there is something to ask for.
    act(() => useEmailStore.setState({ activeAccountId: 'work', accounts: [{ id: 'work', email: 'work@example.test' }] } as never));
    await settle();
    expect(list).toHaveBeenCalled();
    expect(count).toHaveBeenCalled();
  });
});

describe('the status line', () => {
  // THE fault (LT-118). Breaks: during a first download the text ends in "1,680 ema…"
  // and the rest is to be read nowhere.
  it('is said in full when it is pointed at', async () => {
    const view = show([folder('INBOX')], { syncing: true, connectionStatus: 'connected', syncStatus: { foldersCompleted: 1, foldersTotal: 2, percentComplete: 40, messagesProcessed: 680 } });
    const line = view.all('span').find((one) => one.textContent === '680 emails · 1/2' && !one.childElementCount)!;
    vi.useFakeTimers();
    try {
      act(() => { line.parentElement!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
      act(() => { vi.advanceTimersByTime(1000); });
      expect(document.body.textContent).toContain('680 emails downloaded, 1 of 2 folders done');
    } finally { vi.useRealTimers(); }
  });
});

describe('the folders in the sidebar', () => {
  // Breaks: R-6 / S7-16. e files mail in Archive, and Archive is nowhere to be
  // opened; the same for a user's own "Important" and "Projects/Archive".
  it('are all the user\'s folders, whatever they are called', () => {
    const view = show([
      folder('INBOX'), folder('Sent'), folder('Archive', { specialUse: '\\Archive' }), folder('Important'), folder('Reports/All Mail'), folder('Projects/Archive'),
    ]);
    expect(rowsUnder(view.container, 'System')).toEqual(['Sent', 'Archive']);
    // Nested folders open under their parent's row.
    expect(rowsUnder(view.container, 'Folders').filter(Boolean)).toEqual(expect.arrayContaining(['Important', 'Projects', 'Reports']));
  });

  // THE regression (LT-089): "INBOX.Treasurer", on a server that files everything below the Inbox.
  // Two folders that would then have one name keep their whole path, and both stay.
  it('go by their own names, without the prefix the server puts before them', () => {
    const own = (...paths: string[]) => {
      const view = show([folder('INBOX'), folder('INBOX.Sent', { specialUse: '\\Sent' }), ...paths.map((path) => folder(path))]);
      const rows = rowsUnder(view.container, 'Folders').filter(Boolean);
      view.unmount();
      return rows;
    };
    expect(own('INBOX.Clients.2026', 'INBOX.Treasurer')).toEqual(['Clients.2026', 'Treasurer']);
    expect(own('INBOX.Treasurer', 'Treasurer')).toEqual(['INBOX.Treasurer', 'Treasurer']);
    expect(own('[Work]')).toEqual(['Work']);
  });

  // Breaks (LT-128): on a server that parts names with a dot, a label with "Show in
  // webmail" stands in the sidebar twice: as a label and as the folder it made.
  it('leave out the folders that are labels, whatever the server puts between the names', () => {
    const synced = (name: string) => ({ id: name, name, color: '#16a34a', syncedToServer: true });
    const view = show(
      [folder('INBOX'), folder('INBOX.Members'), folder('INBOX.Members.2026'), folder('INBOX.Fairs')],
      { labels: [synced('Members'), synced('Members/2026'), { ...synced('Fairs'), syncedToServer: false }] },
    );
    const rows = rowsUnder(view.container, 'Folders').join('|');
    expect(rows).toContain('Fairs');
    expect(rows).not.toContain('Members');
  });

  // Breaks: an old "Archives" or "Sent" of thousands of messages cannot be
  // opened until nearly all of it is on this computer.
  it('have a second one of a role from its first sync on, under its own name', () => {
    const view = show([
      folder('INBOX'), folder('Sent Items', { specialUse: '\\Sent', uidValidity: 1 }), folder('Sent Mail', { uidValidity: 1 }),
      folder('Archive', { specialUse: '\\Archive', uidValidity: 2, serverMessageCount: 200, totalCount: 200 }),
      folder('Archives', { uidValidity: 3, serverMessageCount: 5000, totalCount: 3000 }),
    ]);
    expect(rowsUnder(view.container, 'System')).toEqual(['Sent', 'Archive']);
    expect(rowsUnder(view.container, 'Folders').filter(Boolean)).toEqual(['Archives']);
  });
});
