// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMailWindow, mail, MAILBOX_FOLDERS } from '../../../../helpers/mail-window';
import { act, cleanup, render, settle } from '../../../../helpers/render';

/**
 * The rows on screen and the way through them (the keys, "3 of 40", Newer and
 * Older, the next mail after a delete) are one order. The real list and store.
 *
 * What breaks if this file goes red: the first mail of the Snoozed list says
 * "3 of 3", Older is off although mail stands below it, and after a delete a
 * mail from somewhere else in the list opens.
 */
vi.mock('../../../../../src/components/email-list/CategoryFilterBar', () => ({ CategoryFilterBar: () => null }));
vi.mock('../../../../../src/components/SearchBar', () => ({ SearchBar: () => null }));

let box = createMailWindow([]);
const { useEmailStore } = await import('../../../../../src/store/email-store');
const { readerPlace, needsReaderPage, turnReaderPage } = await import('../../../../../src/store/reader-place');
const { loadAgentSettings, saveAgentSettings } = await import('../../../../../src/services/agent-settings');
const { EmailList } = await import('../../../../../src/components/email-list/EmailList');

const S = () => useEmailStore.getState();
const onScreen = () => [...document.querySelectorAll<HTMLElement>('[data-thread-id]')].map((el) => el.dataset.threadId);
const walk = () => S().getNavigationThreads().map((thread) => thread.threadId);

const now = Math.floor(Date.now() / 1000);
const HOUR = 3600;
/** Older mail comes back sooner: the two orders are each other's reverse. */
const SNOOZED = [
  mail('soon', 'SOON', '|INBOX|read|snoozed|', { date: now - 90 * HOUR, snoozeUntil: now + HOUR }),
  mail('mid', 'MID', '|INBOX|read|snoozed|', { date: now - 50 * HOUR, snoozeUntil: now + 2 * HOUR }),
  mail('late', 'LATE', '|INBOX|read|snoozed|', { date: now - HOUR, snoozeUntil: now + 25 * HOUR }),
];
/** The older the mail, the higher the AI puts it. */
const SCORED = [['new', 'NEW', 1], ['middle', 'MIDDLE', 50], ['old', 'OLD', 99]].map(([id, thread, priorityScore], i) =>
  mail(id as string, thread as string, '|INBOX|read|', { date: now - (i + 1) * HOUR, priorityScore } as never));

const fresh: Record<string, unknown> = { ...useEmailStore.getState() };
const open = async (view: Record<string, unknown>) => {
  box = createMailWindow([...SNOOZED, ...SCORED]);
  act(() => useEmailStore.setState({
    ...fresh, activeAccountId: 'account-a', folders: MAILBOX_FOLDERS as never, inboxType: 'default', viewMode: 'no-split', ...view,
  } as never));
  render(<EmailList />);
  await settle();
};
const inSnoozed = { selectedFolderId: null, viewingSnoozed: true, emails: SNOOZED, emailsTotal: 3 };

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  HTMLElement.prototype.scrollIntoView = () => {};
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('a click on a row', () => {
  // THE regression (LT-036, split view): a second click on the row of the open mail gave the keys to
  // the app's outermost element, and Space, Page Down and End did nothing until the mail was clicked.
  it('gives the keys to the mail beside the list, also when that is open already', async () => {
    await open({ selectedFolderId: 'f-INBOX', viewMode: 'vertical', emails: SCORED, emailsTotal: 3 });
    cleanup();
    render(<div tabIndex={-1} data-app><EmailList /><div tabIndex={-1} data-email-detail-scroll /></div>);
    await settle();
    const clickRow = async () => {
      // As a real click does: a row takes no focus, so what is around it gets it.
      act(() => document.querySelector<HTMLElement>('[data-app]')!.focus());
      await act(async () => { document.querySelector<HTMLElement>('[data-thread-id="NEW"]')!.click(); });
      await settle();
      return document.activeElement?.hasAttribute('data-email-detail-scroll');
    };
    expect([await clickRow(), S().selectedEmailId]).toEqual([true, 'new']);
    expect([await clickRow(), S().selectedEmailId]).toEqual([true, 'new']);
  });
});

describe('the way through a list', () => {
  // THE regression: each of these lists had one order on screen and another for the reader.
  it.each([
    ['Snoozed: what comes back first', inSnoozed, ['SOON', 'MID', 'LATE']],
    ['a search: newest first', { searchQuery: 'words', searchResults: SCORED, searchTotal: 3, emails: [] }, ['NEW', 'MIDDLE', 'OLD']],
    ['a folder: by priority', { selectedFolderId: 'f-Clients', emails: SCORED, emailsTotal: 3 }, ['OLD', 'MIDDLE', 'NEW']],
  ])('is the order on screen with Smart Prioritize on: %s', async (_name, view, order) => {
    saveAgentSettings({ ...loadAgentSettings(), enabled: true, autoPrioritize: true });
    await open(view);
    expect(onScreen()).toEqual(order);
    expect(walk()).toEqual(order);
    act(() => useEmailStore.setState({ selectedEmailId: order[0].toLowerCase() }));
    expect(readerPlace(S())).toMatchObject({ position: 1, total: 3, hasNewer: false, hasOlder: true });
  });

  // Breaks: the reader turns the page from the wrong row of Snoozed and skips the mail between.
  it('turns the page of Snoozed at its last row, and only there', async () => {
    const next = mail('later', 'LATER', '|INBOX|read|snoozed|', { date: now - 99 * HOUR, snoozeUntil: now + 80 * HOUR });
    const goToEmailPage = vi.fn(async () => { useEmailStore.setState({ emails: [next], emailsPage: 1 } as never); });
    await open({ ...inSnoozed, emailsTotal: 4, emailsPage: 0, hasMoreEmails: true, loadingMoreEmails: false, goToEmailPage });
    const needsAt = (id: string) => { act(() => useEmailStore.setState({ selectedEmailId: id })); return needsReaderPage(1); };
    expect([needsAt('soon'), needsAt('mid'), needsAt('late')]).toEqual([false, false, true]);
    let opened: Awaited<ReturnType<typeof turnReaderPage>> = null;
    await act(async () => { opened = await turnReaderPage(1); });
    expect(opened).toMatchObject({ threadId: 'LATER' });
  });

  // Breaks: a mail is deleted from Snoozed, and one from the other end of the list opens.
  it('goes on with the row below after a delete', async () => {
    await open({ ...inSnoozed, selectedEmailId: 'soon' });
    await act(async () => { await S().deleteEmail('soon'); });
    expect(S().selectedEmailId).toBe('mid');
    expect(box.emails.moveToTrash).toHaveBeenCalled();
  });
});
