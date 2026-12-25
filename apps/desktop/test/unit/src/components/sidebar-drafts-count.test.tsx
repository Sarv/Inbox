// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { Sidebar } from '../../../../src/components/Sidebar';
import { useEmailStore } from '../../../../src/store/email-store';
import { setQuietElectronAPI } from '../../../helpers/mail-window';
import { act, cleanup, render } from '../../../helpers/render';

const fresh = { ...useEmailStore.getState() };
const folder = (name: string, totalCount: number, unreadCount: number) => ({ id: `f-${name}`, path: name, name, totalCount, unreadCount });

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { cleanup(); act(() => useEmailStore.setState(fresh)); vi.restoreAllMocks(); });

// Breaks (W26, AI-28): "Drafts 1" over thirteen drafts, or no number at all,
// because it counted the unread ones; or Sent shows everything ever kept.
it('counts every draft beside Drafts, and unread mail beside the rest', async () => {
  const folders = [folder('INBOX', 40, 2), folder('Drafts', 13, 0), folder('Sent', 900, 0), folder('Trash', 50, 7)];
  setQuietElectronAPI({ folders: { list: vi.fn(async () => ({ success: true, data: folders })) } });
  act(() => useEmailStore.setState({ ...fresh, activeAccountId: 'work', accounts: [{ id: 'work', email: 'work@example.test' }], selectedFolderId: 'f-INBOX', folders } as never));
  const view = render(<Sidebar />);
  await act(async () => { await Promise.resolve(); });
  const shown = (name: string) => view.all('button.nav-row').map((row) => row.textContent).find((text) => text?.startsWith(name));
  expect(shown('Drafts')).toBe('Drafts13');
  expect(shown('Sent')).toBe('Sent');
  expect(shown('Trash')).toBe('Trash7');
});
