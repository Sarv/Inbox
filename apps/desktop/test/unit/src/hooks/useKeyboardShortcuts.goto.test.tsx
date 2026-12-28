// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, cleanup, render } from '../../../helpers/render';

/**
 * "g then t" (Sent) and "g then d" (Drafts).
 *
 * What breaks if this file goes red: the keys do nothing, without a word, for
 * everybody whose mail server calls these folders anything but "Sent" and
 * "Drafts": a German Gmail, or INBOX.Sent on many web hosts. Which folder is
 * which is the sidebar's own rule (findFolderByType).
 */

const store = { folders: [] as unknown[], selectFolder: vi.fn() };
vi.mock('../../../../src/store/email-store', () => ({ useEmailStore: { getState: () => store } }));

const { useKeyboardShortcuts } = await import('../../../../src/hooks/useKeyboardShortcuts');
const { clearActionNotice, useActionNoticeStore } = await import('../../../../src/store/action-notice');

const setActiveSection = vi.fn();
function Harness() {
  useKeyboardShortcuts({ setActiveSection, focusSearch: vi.fn() });
  return null;
}
const goTo = (key: string) => {
  for (const pressed of ['g', key]) act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: pressed, bubbles: true, cancelable: true })); });
};
const folder = (path: string, specialUse?: string) => ({ id: path, path, name: path.split(/[./]/).at(-1)!, specialUse });
const notice = () => useActionNoticeStore.getState().notice?.text;

beforeEach(() => {
  localStorage.clear();
  store.selectFolder.mockReset();
  setActiveSection.mockReset();
  clearActionNotice();
  render(<Harness />);
});
afterEach(cleanup);

describe('g then t, g then d', () => {
  it.each([
    ['translated names the server marks', '[Gmail]/Gesendet', '[Gmail]/Entwürfe', '\\Sent', '\\Drafts'],
    ['names below INBOX', 'INBOX.Sent', 'INBOX.Drafts', '\\Sent', '\\Drafts'],
    ['names below INBOX the server does not mark', 'INBOX/Sent', 'INBOX/Drafts', undefined, undefined],
    ['the plain names', 'Sent', 'Drafts', undefined, undefined],
    ['Exchange', 'Sent Items', 'Drafts', undefined, undefined],
  ])('open the account\'s own folders: %s', (_name, sent, drafts, sentUse, draftsUse) => {
    store.folders = [folder('INBOX', '\\Inbox'), folder('Projects'), folder(sent, sentUse), folder(drafts, draftsUse)];
    goTo('t');
    expect(store.selectFolder.mock.calls).toEqual([[sent]]);
    goTo('d');
    expect(store.selectFolder.mock.calls).toEqual([[sent], [drafts]]);
    expect(setActiveSection).toHaveBeenCalledWith('mail');
    expect(notice()).toBeUndefined();
  });

  it.each([
    ['t', 'No Sent folder was found in this account.'],
    ['d', 'No Drafts folder was found in this account.'],
  ])('g then %s says so when there is no such folder', (key, text) => {
    store.folders = [folder('INBOX', '\\Inbox'), folder('Projects')];
    goTo(key);
    expect(store.selectFolder).not.toHaveBeenCalled();
    expect(notice()).toBe(text);
  });
});
