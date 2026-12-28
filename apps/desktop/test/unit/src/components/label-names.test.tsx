// @vitest-environment happy-dom
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { labelNameProblem } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Naming and renaming a label from the click to the mail: the real sidebar,
 * settings page and store, over real account databases, through main's own
 * handlers.
 *
 * What breaks if this file goes red: a renamed label is empty and its filter
 * uses the old name; a name that hides the mail is accepted; or a refusal is
 * not shown and the user thinks the label has its new name.
 */

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  storage: null as any,
  /** Labels asked for on the mail server. */
  onServer: [] as string[],
  connected: true,
}));
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => h.handlers.set(name, fn), on: () => {} } }));
vi.mock('../../../../electron/shared', () => ({ requireStorage: () => h.storage }));
vi.mock('../../../../electron/services/account-target', () => ({
  resolveNamedOrActiveAccountTarget: async () => ({
    storage: h.storage,
    syncEngine: { isConnected: () => h.connected, createServerLabel: async (name: string) => { h.onServer.push(name); return true; } },
  }),
}));

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { keptFolderNotice, registerLabelHandlers } from '../../../../electron/ipc/label-handlers';
import { LabelsTab } from '../../../../src/components/settings/LabelsTab';
import { SidebarLabels } from '../../../../src/components/SidebarLabels';
import { useEmailStore } from '../../../../src/store/email-store';
import { openTestAccount, type TestAccount } from '../../../helpers/account-storage';
import { setQuietElectronAPI } from '../../../helpers/mail-window';
import { act, cleanup, fire, render, settle, typeInto } from '../../../helpers/render';

vi.setConfig({ testTimeout: heavyTestTimeout(400), hookTimeout: heavyTestTimeout(400) });

const fresh = { ...useEmailStore.getState() };
const S = () => useEmailStore.getState();
const call = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!(null, ...args);

let dir: string;
let mail: TestAccount;
const settled = async () => { for (let i = 0; i < 6; i++) { await act(async () => { await new Promise((done) => { setTimeout(done, 2); }); }); await settle(); } };
const button = (name: string) => [...document.querySelectorAll<HTMLElement>('button')].find((el) => el.textContent?.trim() === name || el.getAttribute('aria-label') === name)!;
const click = async (name: string) => { fire(button(name), 'click'); await settled(); };
const said = (role: string) => document.querySelector(`[role="${role}"]`)?.textContent ?? null;
const nameField = () => document.querySelector<HTMLInputElement>('input[aria-label="Label name"]');
const enter = async () => { fire(nameField(), 'keydown', { key: 'Enter' }); await settled(); };
const leave = async () => { act(() => { nameField()!.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); }); await settled(); };
const names = async () => (await mail.storage.getLabels()).map((label) => label.name);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'label-names-'));
  localStorage.clear();
  Object.assign(h, { onServer: [], connected: true });
  h.handlers.clear();
  registerLabelHandlers();
  mail = await openTestAccount(dir, 'work');
  h.storage = mail.storage;
  await mail.add('t1', { id: 'e1', tags: '|INBOX|read|Clients|' });
  await mail.add('t2', { id: 'e2', tags: '|INBOX|Clients/2026|' });
  setQuietElectronAPI({
    labels: {
      list: () => call('labels:list'),
      create: (input: unknown, accountId?: string) => call('labels:create', input, accountId),
      update: vi.fn((id: string, updates: unknown) => call('labels:update', id, updates)),
      delete: vi.fn((id: string) => call('labels:delete', id)),
    },
    filters: { list: async () => ({ success: true, data: await mail.storage.getFilterRules() }) },
    ai: { getByCategory: async (name: string) => ({ success: true, data: await mail.storage.getEmailsByDynamicCategory(name, { limit: 500, offset: 0 }) }) },
  });
  act(() => useEmailStore.setState({ ...fresh, activeAccountId: 'work', emails: [], sectionData: {} } as never));
});
afterEach(async () => {
  cleanup();
  act(() => useEmailStore.setState(fresh as never));
  vi.restoreAllMocks();
  await mail.close();
  rmSync(dir, { recursive: true, force: true });
});

const openSidebar = async (...labels: string[]) => {
  for (const name of labels) await mail.storage.createLabel({ name });
  await act(async () => { await S().loadLabels(); });
  render(<SidebarLabels />);
};
const startRename = async (name: string) => {
  const row = [...document.querySelectorAll<HTMLElement>('.group')].find((el) => el.textContent === name)!;
  fire(row.querySelector('[aria-label="Label options"]'), 'click');
  await click('Rename');
};

// THE regression (LT-082): a plain block around a tooltip, which is an inline box, adds the room of a
// text line below it, and the three dots of a label stood above its name.
it('puts no plain block around the three dots of a label', async () => {
  await openSidebar('Clients');
  expect(document.querySelector('[aria-label="Label options"]')!.closest('.relative')!.classList.contains('flex')).toBe(true);
});

describe('renaming a label in the sidebar', () => {
  // Breaks (workflow-tools-4, the report): 200 emails labelled "Clients", the
  // label renamed, and an empty list under the new name.
  it('shows the same mail under the new name', async () => {
    await mail.storage.createFilterRule({ name: 'F', conditions: [], actions: [{ type: 'applyLabel', value: 'Clients' }] });
    await openSidebar('Clients', 'Clients/2026');
    await act(async () => { S().showLabel('Clients'); });
    await settled();
    expect(S().emails.map((email) => email.id)).toEqual(['e1']);

    await startRename('Clients');
    expect(nameField()!.value).toBe('Clients');
    typeInto(nameField(), 'Customers');
    await enter();

    expect(nameField()).toBeNull();
    expect(await names()).toEqual(['Customers', 'Customers/2026']);
    expect(document.body.textContent).toContain('Customers');
    // The label that was open is still open, with its mail.
    expect([S().selectedVirtualFolder, S().emails.map((email) => email.id)]).toEqual(['label:Customers', ['e1']]);
    expect((await mail.storage.getFilterRules())[0].actions).toEqual([{ type: 'applyLabel', value: 'Customers' }]);
    expect(said('status')).toBeNull();
  });

  // Breaks: the label is gone from the rows of a search, the inbox and the open
  // conversation until each of them is read again; or the rows of another
  // account, with a label of that name of its own, lose or gain one.
  it('is on the rows on screen at once, those of this account', async () => {
    await openSidebar('Clients', 'Clients/2026');
    const row = (id: string, tags: string | null, accountId?: string) => ({ id, threadId: id, tags, accountId });
    act(() => useEmailStore.setState({
      emails: [row('e1', '|INBOX|Clients|')],
      threadEmails: [row('e1', '|INBOX|Clients|', 'work')],
      searchResults: [row('x', '|INBOX|Clients|', 'home'), row('e2', '|INBOX|Clients/2026|', 'work'), row('e3', '|INBOX|')],
      sectionData: { unread: { emails: [row('e1', '|INBOX|Clients|')], threads: [], total: 1 } },
    } as never));
    await startRename('Clients');
    typeInto(nameField(), 'Customers');
    await enter();
    const tags = (list: Array<{ tags: string }>) => list.map((email) => email.tags);
    expect(tags(S().emails)).toEqual(['|INBOX|Clients|Customers|']);
    expect(tags(S().threadEmails)).toEqual(['|INBOX|Clients|Customers|']);
    expect(tags(S().searchResults)).toEqual(['|INBOX|Clients|', '|INBOX|Clients/2026|Customers/2026|', '|INBOX|']);
    expect(tags(S().sectionData.unread.emails)).toEqual(['|INBOX|Clients|Customers|']);
    expect(S().sectionData.unread.threads).toHaveLength(1);
  });

  // Breaks: a refused name is forgotten without a word, as it was: the field
  // closes, and the label still has its old name.
  it('keeps the name in the field and says why it was refused', async () => {
    await openSidebar('Clients', 'Taxes');
    await startRename('Taxes');
    typeInto(nameField(), 'clients');
    await enter();
    expect(said('alert')).toBe('There is already a label "clients". Choose another name.');
    expect(nameField()!.value).toBe('clients');
    typeInto(nameField(), 'Trash');
    expect(said('alert')).toBeNull();
    // Leaving the field saves, too, and is refused the same way.
    await leave();
    expect(said('alert')).toBe('"Trash" cannot be a label name. Choose another name.');
    // Leaving it again gives up, and asks main nothing.
    const { update } = (window as any).electronAPI.labels;
    update.mockClear();
    await leave();
    expect(nameField()).toBeNull();
    expect(update).not.toHaveBeenCalled();
    expect(await names()).toEqual(['Clients', 'Taxes']);
  });

  // Breaks: Enter and the field losing the focus rename the label twice, and
  // the second one is refused; or a name left as it was is written again.
  it('saves once, and not at all when nothing was changed', async () => {
    await openSidebar('Clients', 'Clients/2026');
    fire(button('Expand'), 'click');
    const { update } = (window as any).electronAPI.labels;
    await startRename('2026');
    await enter();
    expect(update).not.toHaveBeenCalled();
    await startRename('2026');
    typeInto(nameField(), '2027');
    act(() => { nameField()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); nameField()!.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
    await settled();
    expect(update).toHaveBeenCalledOnce();
    expect(await names()).toEqual(['Clients', 'Clients/2027']);
    await startRename('2027');
    typeInto(nameField(), '');
    fire(nameField(), 'keydown', { key: 'Escape' });
    expect(nameField()).toBeNull();
  });

  // Breaks: the label is renamed here, a folder with the old name turns up in
  // the sidebar, and nothing says where it comes from.
  it('says that the folder on the server keeps its name', async () => {
    await mail.storage.createLabel({ name: 'Tax 2026' }, true);
    await openSidebar();
    await startRename('Tax 2026');
    typeInto(nameField(), 'Tax office');
    await enter();
    expect(said('status')).toBe('The label has its new name in this app. The folder on the mail server is still called "Tax 2026" and is listed with your folders.');
    await click('Dismiss');
    expect(said('status')).toBeNull();
  });

  // Breaks: a colour that was not saved looks saved until the app is restarted.
  it('says when a colour could not be saved', async () => {
    await openSidebar('Clients');
    const { labels } = (window as any).electronAPI;
    labels.update.mockRejectedValueOnce(new Error('SENTINEL'));
    fire(button('Label options'), 'click');
    await click('Label color');
    fire(document.querySelector('[aria-label^="Color "]'), 'click');
    await settled();
    expect(said('status')).toBe('Could not save the label. Try again.');
    fire(button('Label options'), 'click');
    await click('Label color');
    fire(document.querySelector('[aria-label^="Color "]'), 'click');
    await settled();
    expect(said('status')).toBeNull();
  });
});

/** Every element that was scrolled into sight, by its text. */
const watchScrolling = () => {
  const shown: string[] = [];
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value(this: HTMLElement) { shown.push(this.textContent ?? ''); } });
  return { shown, stop: () => { delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView; } };
};

// Breaks (LT-131): with the label at the bottom of the sidebar the reason is drawn below its edge, and Enter seems to do nothing.
it('brings the reason for a refusal, and a notice, into sight', async () => {
  const scrolling = watchScrolling();
  try {
    await mail.storage.createLabel({ name: 'Tax' }, true);
    await openSidebar('Clients');
    await startRename('Tax');
    for (const name of ['Trash', 'Read']) {
      typeInto(nameField(), name);
      await enter();
      expect(scrolling.shown.at(-1)).toBe(`"${name}" cannot be a label name. Choose another name.`);
    }
    typeInto(nameField(), 'Taxes');
    await enter();
    expect(scrolling.shown.at(-1)).toContain('The folder on the mail server is still called "Tax"');
  } finally { scrolling.stop(); }
});

describe('deleting a label', () => {
  const remove = async (name: string, answer = 'Delete') => {
    const row = [...document.querySelectorAll<HTMLElement>('.group')].find((el) => el.textContent === name)!;
    fire(row.querySelector('[aria-label="Label options"]'), 'click');
    await click('Remove label');
    const question = document.body.textContent!;
    await click(answer);
    return question;
  };

  // Breaks (LT-130): the label is gone from the sidebar, and its list stays open under its name.
  it('leaves its list for the Inbox, and only when it was open', async () => {
    const folders = await mail.storage.getFolders();
    act(() => useEmailStore.setState({ folders } as never));
    await openSidebar('Clients', 'Orders');
    await act(async () => { S().showLabel('Clients'); });
    await settled();
    await remove('Orders');
    expect(S().selectedVirtualFolder).toBe('label:Clients');
    await remove('Clients', 'Cancel');
    expect([await names(), S().selectedVirtualFolder]).toEqual([['Clients'], 'label:Clients']);
    await remove('Clients');
    expect([await names(), S().selectedVirtualFolder, S().selectedFolderId]).toEqual([[], null, 'f-inbox']);
    expect((await mail.storage.getEmail('e1'))!.tags).toBe('|INBOX|read|');
  });

  // Breaks (LT-127): the filter that puts the label on new mail goes on, and nobody was told.
  it('names the filter that uses it, and switches it off', async () => {
    await mail.storage.createFilterRule({ name: 'Shop', conditions: [], actions: [{ type: 'applyLabel', value: 'Clients' }] });
    await openSidebar('Clients');
    expect(await remove('Clients')).toContain('The filter "Shop" uses this label and will be switched off.');
    expect((await mail.storage.getFilterRules())[0]).toMatchObject({ enabled: false, actions: [] });
  });

  // Breaks: a delete that failed looks done until the label is there again.
  it.each(['sidebar', 'settings'])('says when it failed, in the %s', async (where) => {
    const { labels, filters } = (window as any).electronAPI;
    filters.list = async () => { throw new Error('SENTINEL'); };
    if (where === 'sidebar') await openSidebar('Clients');
    else { await mail.storage.createLabel({ name: 'Clients' }); render(<LabelsTab />); await settled(); }
    const press = async () => {
      if (where === 'sidebar') return remove('Clients');
      await click('Delete label');
      const question = document.body.textContent!;
      await click('Delete');
      return question;
    };
    const line = () => said(where === 'sidebar' ? 'status' : 'alert');
    labels.delete.mockResolvedValueOnce({ success: false, error: 'Could not delete the label.' });
    expect(await press()).toContain('is switched off if it does nothing else');
    expect(line()).toBe('Could not delete the label.');
    labels.delete.mockRejectedValueOnce(new Error('SENTINEL'));
    await press();
    expect(line()).toBe('Could not delete the label. Try again.');
    expect(await names()).toEqual(['Clients']);
    await press();
    expect([await names(), line()]).toEqual([[], null]);
    expect(document.body.textContent).not.toContain('Clients');
  });
});

describe('making a label', () => {
  const make = async (name: string, inWebmail = false) => {
    await click('Create label');
    typeInto(document.querySelector('input[placeholder="Label name"]'), name);
    if (inWebmail) fire([...document.querySelectorAll('input[type="checkbox"]')].at(-1)!, 'click');
    await click('Create');
  };

  // Breaks (workflow-tools-21): a label "Trash" or "read" is made, and the mail
  // it is put on leaves the lists or is marked read. Or it is refused only
  // after its folder was made on the server.
  it('refuses a name the app uses itself, before anything is made on the server', async () => {
    await openSidebar();
    await make('Read', true);
    expect(document.body.textContent).toContain('"Read" cannot be a label name. Choose another name.');
    expect([await names(), h.onServer]).toEqual([[], []]);
    typeInto(document.querySelector('input[placeholder="Label name"]'), 'Receipts');
    await click('Create');
    expect([await names(), h.onServer]).toEqual([['Receipts'], ['Receipts']]);
  });

  // Breaks: "A / B" is saved as "A/B", and the filter or the mail it was made
  // for gets "A / B", which is no label.
  it('gives the name back as it was saved', async () => {
    const { NewLabelDialog } = await import('../../../../src/components/NewLabelDialog');
    const created = vi.fn();
    render(<NewLabelDialog labels={[]} onClose={() => {}} onCreated={created} />);
    typeInto(document.querySelector('input[placeholder="Label name"]'), 'Clients / 2026 ');
    await click('Create');
    expect(created).toHaveBeenCalledExactlyOnceWith('Clients/2026');
    expect(await names()).toEqual(['Clients/2026']);
  });
});

describe('Settings, Labels', () => {
  const edit = async () => { await click('Edit label'); return document.querySelector<HTMLInputElement>('input[type="text"]')!; };

  // Breaks (LT-131): the reason for a refusal is above the edge of a long list, and Save seems to do nothing.
  it('brings the reason for a refusal, and a notice, into sight', async () => {
    const scrolling = watchScrolling();
    try {
      await mail.storage.createLabel({ name: 'Clients' }, true);
      render(<LabelsTab />);
      await settled();
      typeInto(await edit(), 'Junk');
      await click('Save label');
      expect(scrolling.shown.at(-1)).toBe('"Junk" cannot be a label name. Choose another name.');
      typeInto(document.querySelector('input[type="text"]'), 'Customers');
      await click('Save label');
      expect(scrolling.shown.at(-1)).toContain('The folder on the mail server is still called "Clients"');
    } finally { scrolling.stop(); }
  });

  // Breaks: a refusal is shown and stays there for ever, or a rename there
  // leaves the mail behind.
  it('renames with the mail, and shows a refusal until the next try', async () => {
    await mail.storage.createLabel({ name: 'Clients' }, true);
    render(<LabelsTab />);
    await settled();
    typeInto(await edit(), 'Junk');
    await click('Save label');
    expect(said('alert')).toBe('"Junk" cannot be a label name. Choose another name.');
    expect(await names()).toEqual(['Clients']);
    typeInto(document.querySelector('input[type="text"]'), 'Customers');
    await click('Save label');
    expect(said('alert')).toBeNull();
    expect(said('status')).toContain('The folder on the mail server is still called "Clients"');
    expect((await mail.storage.getEmail('e1'))!.tags).toBe('|INBOX|read|Customers|');
    await edit();
    expect(said('status')).toBeNull();
    typeInto(document.querySelector('input[type="text"]'), '  ');
    await click('Save label');
    expect(await names()).toEqual(['Customers']);
  });

  // Breaks: a label from before there was a rule cannot get another colour,
  // because the page sends its name along.
  it('still changes the colour of a label with a name it could not get today', async () => {
    mail.run("INSERT INTO labels (id, name, color) VALUES ('old', 'read', '#2563eb')");
    expect(labelNameProblem('read', [])).toBeDefined();
    expect(await call('labels:update', 'old', { name: 'read', color: '#16a34a' })).toMatchObject({ success: true, data: { name: 'read', color: '#16a34a' } });
  });
});

describe('keptFolderNotice', () => {
  const label = (id: string, name: string, syncedToServer: boolean) => ({ id, name, syncedToServer, color: '', createdAt: 0, updatedAt: 0 });
  // Breaks: a rename with labels under it names one folder of several, or the
  // user is told about folders when there are none.
  it('speaks of the folders that stay, and only then', () => {
    const before = [label('a', 'Tax', true), label('b', 'Tax/2026', true), label('c', 'Clients', false), label('d', 'Kept', true)];
    const after = [label('a', 'Taxes', false), label('b', 'Taxes/2026', false), label('c', 'Customers', false), label('d', 'Kept', true)];
    expect(keptFolderNotice(before, after)).toBe('The labels have their new names in this app. The folders on the mail server keep their old names and are listed with your folders.');
    expect(keptFolderNotice([before[0]], after)).toContain('still called "Tax"');
    expect(keptFolderNotice(before.slice(2), after)).toBeUndefined();
    expect(keptFolderNotice(before, [])).toBeUndefined();
  });
});
