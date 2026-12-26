// @vitest-environment happy-dom
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A label with "Show in webmail" is a folder on the mail server as well, and
 * another device can put mail into it. The real store, label menu and chips over
 * a real account database, through main's own handlers.
 *
 * What breaks if this file goes red: a mail is in no list any more once its label
 * was taken off, a change main refused stays on screen, or the mail in a label's
 * folder has no label and does not come in when the label is opened.
 */

const h = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => any>(), storage: null as any }));
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => h.handlers.set(name, fn), on: () => {} } }));
vi.mock('../../../../electron/shared', () => ({ requireStorage: () => h.storage }));
vi.mock('../../../../electron/services/account-target', () => ({
  resolveNamedOrActiveAccountTarget: async () => ({ storage: h.storage, syncEngine: { isConnected: () => true, createServerLabel: async () => true } }),
}));

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { registerLabelHandlers } from '../../../../electron/ipc/label-handlers';
import { FILED_LABEL_MESSAGE } from '../../../../electron/services/email-labels';
import { LabelChips } from '../../../../src/components/LabelChips';
import { LabelMenu } from '../../../../src/components/LabelMenu';
import { useEmailStore } from '../../../../src/store/email-store';
import { openTestAccount, TEST_ACCOUNT_FOLDERS, type TestAccount } from '../../../helpers/account-storage';
import { toldInNotices } from '../../../helpers/action-notices';
import { setQuietElectronAPI } from '../../../helpers/mail-window';
import { act, cleanup, fire, render, settle } from '../../../helpers/render';

vi.setConfig({ testTimeout: heavyTestTimeout(400), hookTimeout: heavyTestTimeout(400) });

const fresh = { ...useEmailStore.getState() };
const S = () => useEmailStore.getState();
const call = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!(null, ...args);
const own = (path: string) => ({ ...TEST_ACCOUNT_FOLDERS[0], id: `f-${path}`, name: path, path, specialUse: null });

let dir: string;
let mail: TestAccount;
let sync: ReturnType<typeof vi.fn>;
let setOnEmail: ReturnType<typeof vi.fn>;
let told: Awaited<ReturnType<typeof toldInNotices>>;
const settled = async () => { for (let i = 0; i < 6; i++) { await act(async () => { await new Promise((done) => { setTimeout(done, 2); }); }); await settle(); } };
const click = async (name: string) => {
  fire([...document.querySelectorAll<HTMLElement>('button')].find((el) => el.textContent?.trim() === name || el.getAttribute('aria-label') === name)!, 'click');
  await settled();
};
const stored = async (id: string) => (await mail.storage.getEmail(id))!;
const chips = () => [...document.querySelectorAll('[aria-label^="Remove label"]')].map((el) => el.getAttribute('aria-label'));

function Mail({ id }: { id: string }) {
  const tags = useEmailStore((s) => s.emails.find((row) => row.id === id)?.tags ?? s.threadEmails.find((row) => row.id === id)?.tags);
  return <>
    <LabelChips tags={tags} onRemove={(name) => void S().setEmailLabel(id, name, false)} />
    <LabelMenu applied={new Set((tags ?? '').split('|').filter(Boolean))} onToggle={(name, on) => void S().setEmailLabel(id, name, on)} />
  </>;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'webmail-label-'));
  localStorage.clear();
  h.handlers.clear();
  registerLabelHandlers();
  mail = await openTestAccount(dir, 'work');
  h.storage = mail.storage;
  await mail.storage.syncFolders([...TEST_ACCOUNT_FOLDERS, own('Akten'), own('INBOX.Members')]);
  for (const name of ['Akten', 'Members']) await mail.storage.createLabel({ name }, true);
  await mail.add('t1', { id: 'filed', folderId: 'f-Akten', tags: '|Akten|read|' });
  await mail.add('t2', { id: 'member', folderId: 'f-INBOX.Members', tags: '|INBOX.Members|read|' });
  await mail.add('t3', { id: 'plain', tags: '|INBOX|read|Akten|' });
  sync = vi.fn(async () => ({ success: true }));
  setOnEmail = vi.fn((id: string, label: string, on: boolean, accountId?: string) => call('emails:setLabel', id, label, on, accountId));
  setQuietElectronAPI({
    labels: { list: vi.fn(() => call('labels:list')), setOnEmail },
    folders: { list: async () => ({ success: true, data: await mail.storage.getFolders() }) },
    imap: { sync, isConnected: async () => true },
    ai: { getByCategory: async (name: string) => ({ success: true, data: await mail.storage.getEmailsByDynamicCategory(name, { limit: 500, offset: 0 }) }) },
  });
  act(() => useEmailStore.setState({ ...fresh, activeAccountId: 'work', emails: [], sectionData: {}, folders: [], connectionStatus: 'connected' } as never));
  told = await toldInNotices();
  await act(async () => { await S().loadFolders(); await S().loadLabels(); });
  // The Inbox opens first, and looks for new mail.
  await settled();
  sync.mockClear();
});
afterEach(async () => {
  cleanup();
  act(() => useEmailStore.setState(fresh as never));
  vi.restoreAllMocks();
  await mail.close();
  rmSync(dir, { recursive: true, force: true });
});
const open = async (label: string) => { await act(async () => { S().showLabel(label); }); await settled(); };

describe('a label whose folder on the server holds the mail', () => {
  // Breaks (LABEL-HIDES-MAIL): the x on the label takes the mail out of every list, without a word.
  it('stays on the mail, and the user reads why', async () => {
    await open('Akten');
    render(<Mail id="filed" />);
    await click('Remove label Akten');
    expect(told).toHaveBeenCalledWith(FILED_LABEL_MESSAGE);
    expect(chips()).toEqual(['Remove label Akten']);
    expect(S().emails.map((row) => row.id).sort()).toEqual(['filed', 'plain']);
    expect((await stored('filed')).tags).toBe('|Akten|read|');
  });

  // Breaks: the label cannot be taken off mail that lies in the Inbox either.
  it('comes off mail that lies elsewhere', async () => {
    await open('Akten');
    render(<Mail id="plain" />);
    await click('Remove label Akten');
    expect(told).not.toHaveBeenCalled();
    expect(chips()).toEqual([]);
    expect((await stored('plain')).tags).toBe('|INBOX|read|');
  });

  // Breaks (WEBMAIL-LABEL-EMPTY-ON-INBOX-ROOT): mail in "INBOX.Members" has no chip and no tick, and a
  // tick put there does nothing or takes the mail out of its list.
  it('is on the mail and ticked when the server calls the folder something else', async () => {
    await open('Members');
    expect(S().emails.map((row) => row.id)).toEqual(['member']);
    render(<Mail id="member" />);
    expect(chips()).toEqual(['Remove label Members']);
    await click('Label');
    await click('Members');
    await click('Apply');
    expect(told).toHaveBeenCalledWith(FILED_LABEL_MESSAGE);
    expect(chips()).toEqual(['Remove label Members']);
    expect((await stored('member')).tags).toBe('|INBOX.Members|read|');
    // Nothing was changed in the menu: nothing is written.
    setOnEmail.mockClear();
    await click('Label');
    await click('Apply');
    expect(setOnEmail).not.toHaveBeenCalled();
  });

  // Breaks: after the label is renamed, the mail in the folder loses its chip until it is read again.
  it('keeps its mail when it is renamed', async () => {
    await open('Members');
    const { id } = S().labels.find((label) => label.name === 'Members')!;
    (window as any).electronAPI.labels.update = (...args: unknown[]) => call('labels:update', ...args);
    render(<Mail id="member" />);
    await act(async () => { await S().saveLabel(id, { name: 'Guests' }); });
    await settled();
    expect(chips()).toEqual(['Remove label Guests']);
  });
});

describe('a label that could not be put on or taken off', () => {
  // Breaks (LABEL-WRITE-FAILURE-SILENT): the label is on screen, and gone at the next start.
  it.each([
    ['main refused', async () => ({ success: false, error: 'Email not found' }), 'Email not found'],
    ['main did not answer', async () => { throw new Error('No handler registered'); }, 'Could not change the label on this email.'],
  ])('is taken back on screen, and it is said (%s)', async (_how, answer, sentence) => {
    await open('Akten');
    const row = S().emails.find((email) => email.id === 'plain')!;
    act(() => useEmailStore.setState({
      emails: [row], threadEmails: [row], searchResults: [row],
      sectionData: { s: { emails: [row], threads: [] }, other: { emails: [], threads: [] } },
    } as never));
    const tags = () => [S().emails, S().threadEmails, S().searchResults, S().sectionData.s!.emails].map((rows) => rows[0].tags);
    const before = tags();
    setOnEmail.mockImplementation(answer as never);
    const change = S().setEmailLabel('plain', 'Members', true);
    expect(tags().every((list) => list!.includes('|Members|'))).toBe(true);
    await act(async () => { await change; });
    expect(tags()).toEqual(before);
    await act(async () => { await S().setEmailLabel('plain', 'Akten', false); });
    expect(tags().every((list) => list!.includes('|Akten|'))).toBe(true);
    expect(told.mock.calls).toEqual([[sentence], [sentence]]);
  });

  // Breaks: a refused second click takes a label off that was there before it.
  it('changes nothing on a mail that already had it', async () => {
    await open('Akten');
    setOnEmail.mockResolvedValue({ success: false, error: 'x' });
    await act(async () => { await S().setEmailLabel('plain', 'Akten', true); await S().setEmailLabel('plain', '  ', true); });
    expect(S().emails.find((email) => email.id === 'plain')!.tags).toContain('|Akten|');
    expect(setOnEmail).toHaveBeenCalledOnce();
  });
});

describe('opening a label', () => {
  // Breaks (WEBMAIL-LABEL-LATE): mail that another device moved into the label's folder is not there
  // when the label is opened, nor after Refresh.
  it('looks for new mail in the label\'s folder, and shows it', async () => {
    sync.mockImplementationOnce(async () => {
      await mail.add('t4', { id: 'late', folderId: 'f-INBOX.Members', tags: '|INBOX.Members|' });
      return { success: true };
    });
    await open('Members');
    expect(sync.mock.calls.map(([options]) => options.folders)).toEqual([['INBOX.Members']]);
    expect(S().emails.map((row) => row.id).sort()).toEqual(['late', 'member']);

    await act(async () => { await S().syncEmails(); });
    expect(sync.mock.calls.at(-1)![0].folders).toEqual(expect.arrayContaining(['INBOX.Members']));
  });

  // Breaks: a label of this app only starts a sync for nothing; or one that fails is an unhandled error.
  it('asks for nothing without such a folder, offline, or beside another sync', async () => {
    await mail.storage.createLabel({ name: 'Later' });
    await act(async () => { await S().loadLabels(); });
    await open('Later');
    act(() => useEmailStore.setState({ connectionStatus: 'disconnected' } as never));
    await open('Members');
    act(() => useEmailStore.setState({ connectionStatus: 'connected', syncing: true } as never));
    await open('Members');
    expect(sync).not.toHaveBeenCalled();
    act(() => useEmailStore.setState({ syncing: false, syncSingleFolder: async () => { throw new Error('gone'); } } as never));
    await open('Members');
    expect(S().emails.map((row) => row.id)).toEqual(['member']);
  });
});

// Breaks: a label made or renamed on another device's folder list keeps an old folder, or none, until the app is started again.
it('reads the labels again when the folders on the server changed, and only then', async () => {
  const list = (window as any).electronAPI.labels.list;
  list.mockClear();
  await act(async () => { await S().loadFolders(); });
  expect(list).not.toHaveBeenCalled();
  await mail.storage.createLabel({ name: 'New' }, true);
  await mail.storage.syncFolders([...TEST_ACCOUNT_FOLDERS, own('Akten'), own('INBOX.Members'), own('INBOX.New')]);
  await act(async () => { await S().loadFolders(); });
  await settled();
  expect(S().labels.find((label) => label.name === 'New')!.serverFolders).toEqual([{ id: 'f-INBOX.New', path: 'INBOX.New' }]);
});
