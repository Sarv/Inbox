// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { EmailDetailContext } from '../../../../../src/components/email-detail/types';
import { act, cleanup, render, settle } from '../../../../helpers/render';

import { email, TEN_AM } from './email-fixture';

/**
 * The toolbar's Label button with the REAL menu behind it, for a mail opened
 * from All Inboxes whose account is not the active one.
 *
 * What breaks if this file goes red: the mail's own label stands unticked, so
 * it cannot be taken off, and ticking it does nothing.
 */
vi.mock('../../../../../src/components/email-list/SnoozeDropdown', () => ({ SnoozeDropdown: () => null }));
vi.mock('../../../../../src/components/FolderPicker', () => ({ FolderPicker: () => null }));
vi.mock('../../../../../src/components/email-detail/EmailMenu', () => ({ EmailMenu: () => null }));
vi.mock('../../../../../src/components/CategoryMenu', () => ({ CategoryMenu: ({ emailId }: { emailId: string }) => <span data-categories-of={emailId} /> }));
const state = { labels: [{ id: 'a1', name: 'Work', color: '#111111' }], activeAccountId: 'acct-a', selectedFolderId: null, viewAccountId: null, folders: [] };
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign((select: (from: typeof state) => unknown) => select(state), { getState: () => state }),
}));

const { EmailToolbar } = await import('../../../../../src/components/email-detail/EmailToolbar');

const setLabel = vi.fn();
const context = (tags: string, over: Record<string, unknown> = {}) => new Proxy({
  displayEmail: { ...email({ id: 'm1', date: TEN_AM }), tags, accountId: 'acct-b' }, latestThreadEmail: undefined, isRead: true, isInTrash: false, isInSpam: false,
  isRestoring: false, viewingAICategory: null, aiBoxActiveTab: null, hasNextEmail: false, hasPreviousEmail: false, listPosition: null, handleSetLabelThread: setLabel, threadEmails: [], ...over,
} as Record<string, unknown>, { get: (target, name) => (name in target ? target[name as string] : vi.fn()) }) as unknown as EmailDetailContext;
const row = (name: string) => [...document.querySelectorAll('button')].find((button) => button.textContent === name)!;

beforeEach(() => {
  localStorage.clear();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    labels: { list: vi.fn(async () => ({ success: true, data: [{ id: 'b1', name: 'Moss', color: '#00ff00' }, { id: 'b2', name: 'Fern', color: '#222222' }] })) },
  };
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

// THE regression (5-26): the ticks were looked up among the ACTIVE account's labels.
it("a mail of another account has its label ticked, and unticking takes it off", async () => {
  const view = render(<EmailToolbar ctx={context('|INBOX|read|Moss|')} />);
  act(() => view.byLabel('Label')!.click());
  await settle();
  expect([row('Moss').querySelector('svg') !== null, row('Fern').querySelector('svg') !== null]).toEqual([true, false]);
  act(() => row('Moss').click());
  act(() => row('Apply').click());
  expect(setLabel.mock.calls).toEqual([['Moss', false]]);
});

// THE regression (LT-041): the category goes on the user's own reply, the newest
// message, where neither the row nor the category's list ever shows it.
it('the Categories button changes the newest mail that was received, not the reply after it', () => {
  const received = { ...email({ id: 'received', date: TEN_AM }), tags: '|INBOX|read|' };
  const reply = { ...email({ id: 'reply', date: TEN_AM + 60 }), tags: '|Sent|read|' };
  const target = (over: Record<string, unknown>) => {
    const view = render(<EmailToolbar ctx={context('|INBOX|read|', over)} />);
    const id = view.find('[data-categories-of]')?.getAttribute('data-categories-of');
    cleanup();
    return id;
  };
  expect(target({ threadEmails: [received, reply], displayEmail: reply })).toBe('received');
  // The conversation is still being read: the mail that is open.
  expect(target({ threadEmails: [], displayEmail: received })).toBe('received');
});
