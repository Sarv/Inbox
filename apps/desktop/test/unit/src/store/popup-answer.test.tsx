// @vitest-environment happy-dom
import type { EmailRecord } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMailWindow, mail, MAILBOX_FOLDERS } from '../../../helpers/mail-window';
import { act, cleanup, render, settle } from '../../../helpers/render';

/**
 * Shift+F, Shift+R and Shift+A, from the list and from an open email, with the
 * real keys and store.
 *
 * What breaks if this file goes red: a forward goes out with the first lines of
 * the message and without its files, or an answer goes out from the wrong
 * account. Nothing on screen says so, and mail that was sent cannot be fixed.
 */

let box = createMailWindow([]);
const { useEmailStore } = await import('../../../../src/store/email-store');
const { useSelectionStore } = await import('../../../../src/store/selection-store');
const { useActionNoticeStore } = await import('../../../../src/store/action-notice');
const { LOADING_WHOLE_MESSAGE, openAnswerPopup, WHOLE_MESSAGE_FAILED } = await import('../../../../src/store/popup-answer');
const { useKeyboardShortcuts } = await import('../../../../src/hooks/useKeyboardShortcuts');

function Keys() {
  useKeyboardShortcuts({ setActiveSection: vi.fn(), focusSearch: vi.fn() });
  return null;
}
const press = async (key: string) => {
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey: true, bubbles: true, cancelable: true })); });
};
const compose = () => useEmailStore.getState().compose as { isOpen: boolean; mode: string; replyToEmail?: Record<string, unknown> };
const notice = () => useActionNoticeStore.getState().notice?.text ?? null;

const FILES = { hasAttachments: true, attachmentNames: '["contract.pdf"]', attachmentSizes: '[1200]' };
/** The whole message in main, and the row the list has of it: a preview, no files named. */
const whole = mail('m1', 'M', '|INBOX|read|', { ...FILES, rawBody: '<p>The whole text</p>', cleanBody: 'The whole text', pgpStatus: 'encrypted' } as Partial<EmailRecord>);
const listRow = { ...whole, rawBody: null, cleanBody: 'The wh', attachmentNames: null, attachmentSizes: null } as unknown as EmailRecord;

const initial = { ...useEmailStore.getState() };
const seed = (state: Record<string, unknown> = {}) => {
  box = createMailWindow([whole]);
  act(() => useEmailStore.setState({
    ...initial, activeAccountId: 'account-a', folders: MAILBOX_FOLDERS as never, selectedFolderId: 'f-INBOX', inboxType: 'default',
    emails: [listRow], highlightedEmailId: 'm1', ...state,
  } as never));
  render(<Keys />);
};

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  useSelectionStore.setState({ ticked: new Set(), tickedIn: '', onScreen: null, leftovers: new Set(), leftoversIn: '' });
  useActionNoticeStore.setState({ notice: null });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('from the list', () => {
  // THE regression (compose-7): the popup had a preview of the text, no files and no account.
  it('Shift+F opens a forward with the whole text, the files and the account', async () => {
    seed();
    await press('F');
    await settle();
    expect(box.emails.fetchBody).toHaveBeenCalledExactlyOnceWith('m1', 'account-a');
    expect(compose()).toMatchObject({
      isOpen: true, mode: 'forward', replyToEmail: { id: 'm1', rawBody: '<p>The whole text</p>', cleanBody: 'The whole text', accountId: 'account-a', pgpStatus: 'encrypted', ...FILES },
    });
  });

  // Breaks: a reply quotes a preview, or answers encrypted mail in the clear. Or
  // Shift+R writes to everybody although the user never chose that in Settings.
  it.each([
    ['R', undefined, 'reply'], ['R', 'reply', 'reply'], ['R', 'replyAll', 'replyAll'],
    ['A', undefined, 'replyAll'], ['A', 'reply', 'replyAll'],
  ])('Shift+%s with "Default reply behavior" %s opens a %s with the whole text', async (key, choice, mode) => {
    localStorage.setItem('sarvinbox-settings', JSON.stringify({ defaultReplyBehavior: choice }));
    seed();
    await press(key);
    await settle();
    expect(compose()).toMatchObject({ mode, replyToEmail: { rawBody: '<p>The whole text</p>', messageId: whole.messageId, accountId: 'account-a', pgpStatus: 'encrypted' } });
  });

  // THE multi-account case: in All Inboxes, mail of the work account was
  // answered from the personal one.
  it('answers from the account the message is in', async () => {
    seed({ emails: [{ ...listRow, accountId: 'account-b' }], selectedFolderId: null, selectedVirtualFolder: 'virtual-unified' });
    await press('F');
    await settle();
    expect(box.emails.fetchBody).toHaveBeenCalledWith('m1', 'account-b');
    expect(compose().replyToEmail).toMatchObject({ accountId: 'account-b' });
  });
});

describe('from an open email', () => {
  // Breaks: a loaded message is fetched again and the popup opens late, or an
  // email cited from another account is answered from the active one.
  it('opens at once with what is loaded, from the account of the thread', async () => {
    seed({ emails: [], selectedEmailId: 'm1', highlightedEmailId: null, threadEmails: [whole], threadAccountId: 'account-b' });
    await act(async () => { void openAnswerPopup('forward', whole); });
    expect(box.emails.fetchBody).not.toHaveBeenCalled();
    expect(compose().replyToEmail).toMatchObject({ accountId: 'account-b', ...FILES });
  });

  // Breaks: a message whose text is loaded but whose files are not named yet
  // is forwarded without them.
  it('loads the names of the files when only the text is there', async () => {
    seed({ selectedEmailId: 'm1', threadEmails: [{ ...whole, attachmentNames: null, attachmentSizes: null }] });
    await press('F');
    await settle();
    expect(box.emails.fetchBody).toHaveBeenCalledOnce();
    expect(compose().replyToEmail).toMatchObject(FILES);
  });

  // Breaks: offline, Shift+R on a mail the user is reading opens nothing,
  // because the sizes of its files were never stored. A reply sends no files.
  it.each(['reply', 'replyAll'] as const)('a %s opens at once without the names of the files, offline too', async (mode) => {
    seed({ selectedEmailId: 'm1', threadEmails: [whole] });
    box.emails.fetchBody.mockResolvedValue({ success: false, error: 'Not connected to IMAP' } as never);
    await act(async () => { void openAnswerPopup(mode, { ...whole, attachmentSizes: null }); });
    expect(box.emails.fetchBody).not.toHaveBeenCalled();
    expect(compose()).toMatchObject({ isOpen: true, mode, replyToEmail: { id: 'm1', rawBody: '<p>The whole text</p>' } });
    expect(notice()).toBeNull();
  });
});

describe('when the message cannot be loaded', () => {
  // Breaks: offline, a forward opens with a fragment and the user sends it.
  it.each([
    ['main says no', () => Promise.resolve({ success: false, error: 'Not connected to IMAP' })],
    ['the message is still being moved', () => Promise.resolve({ success: false, error: 'x', retryable: true })],
    ['the request fails', () => Promise.reject(new Error('secret words'))],
  ])('%s: nothing opens, the user is told, and the next press works', async (_why, answer) => {
    seed();
    box.emails.fetchBody.mockImplementationOnce(answer as never);
    await press('F');
    await settle();
    expect(compose().isOpen).toBe(false);
    expect(notice()).toBe(WHOLE_MESSAGE_FAILED);
    await press('F');
    await settle();
    expect(compose().isOpen).toBe(true);
  });
});

describe('while the message loads', () => {
  const slowFetch = () => {
    const waiting: (() => void)[] = [];
    box.emails.fetchBody.mockImplementation(async () => { await new Promise<void>((done) => { waiting.push(done); }); return { success: true, data: whole }; });
    return async (which = 0) => { await act(async () => { waiting[which](); }); await settle(); };
  };

  // Breaks: a slow server makes the key look dead.
  it('says so after half a second, and stops saying so when it opens', async () => {
    seed();
    const finish = slowFetch();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await press('F');
    act(() => { vi.advanceTimersByTime(400); });
    expect(notice()).toBeNull();
    act(() => { vi.advanceTimersByTime(200); });
    expect(notice()).toBe(LOADING_WHOLE_MESSAGE);
    vi.useRealTimers();
    await finish();
    expect(notice()).toBeNull();
    expect(compose().isOpen).toBe(true);
  });

  // Breaks: a second press opens the forward twice and drops what was typed.
  it('opens once however often the key is pressed', async () => {
    seed();
    const finish = slowFetch();
    const openCompose = vi.spyOn(useEmailStore.getState(), 'openCompose');
    act(() => useEmailStore.setState({ openCompose: openCompose as never }));
    await press('F');
    await press('F');
    await finish(0);
    expect(openCompose).not.toHaveBeenCalled();
    await finish(1);
    expect(openCompose).toHaveBeenCalledOnce();
  });

  // Breaks: a window for the previous mail opens over the one being read, or
  // replaces a message the user has started to write.
  it.each([
    ['another email', { highlightedEmailId: 'other' }], ['an open email', { selectedEmailId: 'other' }],
    ['a new message', { compose: { isOpen: true, mode: 'new' } }],
  ])('opens nothing once the user is on %s', async (_what, change) => {
    seed();
    const finish = slowFetch();
    await press('F');
    act(() => useEmailStore.setState(change as never));
    await finish();
    expect(compose().mode).toBe('new');
    expect(compose().replyToEmail).toBeUndefined();
    expect(notice()).toBeNull();
  });
});
