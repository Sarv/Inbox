// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { cleanup, fire, render, settle } from '../../../../helpers/render';

/**
 * "Show original" shows the message the mail server holds, or says why it
 * cannot. What breaks for the user if this goes red: someone checking a
 * suspicious mail is shown a text the app put together itself, as if the sender
 * had sent it, or never learns that they are offline.
 */
const store = vi.hoisted(() => ({
  state: {
    rawSourceCache: {} as Record<string, string>,
    rawSourceLoading: new Set<string>(),
    prefetchRawSource: vi.fn(),
    threadEmails: [] as unknown[],
    threadAccountId: null as string | null,
    viewAccountId: null as string | null,
  },
  saveMessage: vi.fn(),
}));
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: (selector: (s: typeof store.state) => unknown) => selector(store.state),
}));
vi.mock('../../../../../src/utils/save-message', () => ({ saveMessage: store.saveMessage }));

const { ShowOriginalModal } = await import('../../../../../src/components/email-detail/ShowOriginalModal');

const email = { id: 'm1', messageId: 'id@x', fromAddress: 'ada@example.org', toAddress: 'bob@example.org', subject: 'Hello', rawBody: '<p>stored body</p>' };
const open = (over: object = {}) => render(<ShowOriginalModal email={{ ...email, ...over }} onClose={() => {}} />);
const button = (view: ReturnType<typeof render>, name: string) => view.all('button').find((el) => el.textContent?.includes(name)) as HTMLButtonElement;

beforeEach(() => {
  Object.assign(store.state, { rawSourceCache: {}, rawSourceLoading: new Set(), threadEmails: [], threadAccountId: null, viewAccountId: null });
  store.state.prefetchRawSource.mockReset().mockResolvedValue(undefined);
  store.saveMessage.mockReset().mockResolvedValue(undefined);
});
afterEach(cleanup);

// Breaks: offline, a made-up "original" is shown and can be copied or saved as if it were evidence.
it('says why there is no original, and shows, copies and saves nothing in its place', async () => {
  store.state.prefetchRawSource.mockResolvedValue('You are offline.');
  const view = open();
  await settle();
  expect(view.find('[role="alert"]')!.textContent).toContain('You are offline.');
  expect(view.find('pre')).toBeNull();
  expect(view.container.textContent).not.toContain('stored body');
  expect(button(view, 'Download Original').disabled).toBe(true);
  expect(button(view, 'Copy to Clipboard').disabled).toBe(true);
});

// Breaks: after reconnecting, the window has to be closed and opened again.
it('tries again on request', async () => {
  store.state.prefetchRawSource.mockResolvedValue(undefined);
  const view = open();
  await settle();
  expect(view.find('[role="alert"]')!.textContent).toContain('Could not load the original message.');
  store.state.prefetchRawSource.mockImplementation(async () => { store.state.rawSourceCache = { m1: 'Subject: the real one' }; });
  fire(button(view, 'Try again'), 'click');
  expect(view.find('[role="alert"]')).toBeNull();
  await settle();
  expect(store.state.prefetchRawSource).toHaveBeenCalledTimes(2);
  expect(view.find('pre')!.textContent).toBe('Subject: the real one');
});

// Breaks: in All Inboxes the active account is asked for another account's message (reader-18).
it.each([
  ['the row names its account', { accountId: 'second' }, {}, 'second'],
  ['the thread was read from one', {}, { threadEmails: [{}], threadAccountId: 'third' }, 'third'],
  ['one account only', {}, {}, undefined],
])('asks the account the message belongs to: %s', async (_case, row, state, asked) => {
  Object.assign(store.state, state);
  open(row);
  await settle();
  expect(store.state.prefetchRawSource).toHaveBeenCalledWith('m1', asked);
});

// Breaks: the saved file is built in the window again, with its bytes damaged.
it('hands the download to main', async () => {
  store.state.rawSourceCache = { m1: 'Subject: Hello' };
  const view = open({ accountId: 'second' });
  expect(store.state.prefetchRawSource).not.toHaveBeenCalled();
  let finish = () => {};
  store.saveMessage.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
  fire(button(view, 'Download Original'), 'click');
  expect(store.saveMessage).toHaveBeenCalledWith('m1', 'second');
  expect(button(view, 'Download Original').disabled).toBe(true);
  finish();
  await settle();
  expect(button(view, 'Download Original').disabled).toBe(false);
});

// Breaks: moving to another message shows the first one's failure for it.
it('starts over for another message', async () => {
  store.state.prefetchRawSource.mockResolvedValueOnce('You are offline.').mockReturnValue(new Promise(() => {}));
  const view = open();
  await settle();
  view.rerender(<ShowOriginalModal email={{ ...email, id: 'm2' }} onClose={() => {}} />);
  expect(view.find('[role="alert"]')).toBeNull();
  expect(view.container.textContent).toContain('Fetching original message');
});

// Breaks: the window offers "Try again" while the first fetch is still running.
it('waits for a fetch that is already running', async () => {
  store.state.rawSourceLoading = new Set(['m1']);
  const view = open();
  await settle();
  expect(view.find('[role="alert"]')).toBeNull();
  expect(view.container.textContent).toContain('Fetching original message');
});

// THE regression (R-24): Escape does nothing, or closes the mail behind the window instead.
it('closes with Escape, and only itself', async () => {
  const onClose = vi.fn();
  const behind = vi.fn();
  window.addEventListener('keydown', behind);
  render(<ShowOriginalModal email={email} onClose={onClose} />);
  await settle();
  fire(document.body, 'keydown', { key: 'Escape', bubbles: true, cancelable: true });
  window.removeEventListener('keydown', behind);
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(behind).not.toHaveBeenCalled();
});
