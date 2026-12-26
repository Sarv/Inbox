// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Contacts } from '../../../../src/components/Contacts';
import { holdsUnsavedText } from '../../../../src/hooks/useUnsavedText';
import { useConfirmStore } from '../../../../src/store/confirm-service';
import { act, cleanup, fire, render, settle, typeInto } from '../../../helpers/render';

const enrichment = vi.hoisted(() => ({
  enrichContact: vi.fn(),
  status: { running: false, processed: 0, total: 0, pausedReason: 'ai_disabled' },
}));
vi.mock('../../../../src/services/contact-enrichment-service', () => ({
  enrichContact: enrichment.enrichContact,
  getEnrichmentStatus: () => enrichment.status,
  subscribeEnrichmentStatus: () => () => {},
}));
vi.mock('../../../../src/components/Avatar', () => ({ Avatar: () => <span aria-hidden="true" /> }));

const alice = {
  id: 'alice-id', email: 'alice@acme.example', name: 'Alice McDonald', displayName: null,
  avatarUrl: null, avatarStatus: null, organization: 'Acme', title: 'Engineering Lead', phone: null,
  firstSeen: 1700000000, lastSeen: 1700000000, emailCount: 5, sentCount: 2, receivedCount: 3,
  isFavorite: false, notes: null, tags: [], createdAt: 1700000000, updatedAt: 1700000000,
  contactType: 'colleague', contactTypeSource: 'rule', contactTypeConfidence: 0.9,
  enrichment: { designation: 'Engineering Lead', linkedinUrl: 'https://linkedin.com/in/alice' },
};
const bob = { ...alice, id: 'bob-id', email: 'bob@example.com', name: 'Bob Smith', title: 'Designer', enrichment: { designation: 'Designer' } };
let records: Array<typeof bob>;
let onContactsUpdated: () => void;
const api = {
  contacts: {
    list: vi.fn(), get: vi.fn(), scan: vi.fn(), findNumbers: vi.fn(), update: vi.fn(), delete: vi.fn(),
    getRelatedByPerson: vi.fn(), onAvatarsUpdated: vi.fn(), onUpdated: vi.fn(),
  },
  sender: { getStats: vi.fn(), listVip: vi.fn() },
  agent: { getNotes: vi.fn(), getContactTypeCounts: vi.fn(), autoClassifyContacts: vi.fn(), setContactType: vi.fn() },
};

beforeEach(() => {
  records = [structuredClone(alice), structuredClone(bob)];
  localStorage.clear();
  vi.clearAllMocks();
  api.contacts.list.mockImplementation(async (options) => {
    const matches = records.filter((contact) => (!options.contactType || contact.contactType === options.contactType)
      && (!options.search || contact.email.includes(options.search) || contact.name.includes(options.search)));
    return { success: true, data: { contacts: matches.slice(options.offset, options.offset + options.limit), total: matches.length } };
  });
  api.contacts.get.mockImplementation(async (id) => ({ success: true, data: records.find((contact) => contact.id === id) }));
  api.contacts.getRelatedByPerson.mockResolvedValue({ success: true, data: [] });
  api.contacts.onAvatarsUpdated.mockReturnValue(() => {});
  api.contacts.onUpdated.mockImplementation((listener) => { onContactsUpdated = listener; return () => {}; });
  api.sender.getStats.mockResolvedValue({ success: false });
  api.sender.listVip.mockResolvedValue({ success: true, data: [] });
  api.agent.getNotes.mockResolvedValue({ success: true, data: [] });
  api.agent.getContactTypeCounts.mockResolvedValue({ success: true, data: { colleague: 2 } });
  api.agent.autoClassifyContacts.mockResolvedValue({ success: true, data: { classified: 0 } });
  api.agent.setContactType.mockResolvedValue({ success: false, error: 'Could not save category' });
  enrichment.enrichContact.mockResolvedValue({ ok: true });
  api.contacts.findNumbers.mockResolvedValue({ success: true, data: { numbersAdded: 0 } });
  window.electronAPI = api as unknown as typeof window.electronAPI;
});
afterEach(cleanup);

const openContact = (view: ReturnType<typeof render>, name: string) => {
  const row = view.all('button').find((button) => button.textContent?.includes(name));
  fire(row!, 'click');
};

describe('Contacts profile and automatic updates', () => {
  it('shows every category, filters from overview tiles, and reviews without a manually configured profile email', async () => {
    const view = render(<Contacts />);
    await settle();
    expect(view.all('button[aria-pressed]')).toHaveLength(10);
    expect(view.container.textContent).toContain('Automatic AI enrichment is paused');
    fire(view.byLabel('Filter Automated contacts'), 'click');
    await settle();
    expect(api.contacts.list).toHaveBeenCalledWith(expect.objectContaining({ contactType: 'automated' }));
    fire(view.all('button').find((button) => button.textContent === 'Review categories')!, 'click');
    await settle();
    expect(api.agent.autoClassifyContacts).toHaveBeenCalledWith();
    expect(view.container.textContent).not.toContain('Set your email in Settings');
  });

  it('presents profile sections before engagement data and keeps email navigation', async () => {
    const onSearchMail = vi.fn();
    const view = render(<Contacts onSearchMail={onSearchMail} />);
    await settle();
    openContact(view, 'Alice McDonald');
    await settle();
    expect(view.container.textContent).toContain('Engineering Lead');
    expect(view.container.textContent).toContain('Online profiles');
    expect(view.container.textContent).toContain('Not found yet');
    fire(view.all('button').find((button) => button.textContent === alice.email)!, 'click');
    expect(onSearchMail).toHaveBeenCalledWith(alice.email);
    expect(view.all('a').some((link) => link.getAttribute('href')?.includes('linkedin.com/in/alice'))).toBe(true);
  });

  it('updates the selected profile after background signature enrichment without another click', async () => {
    const view = render(<Contacts />);
    await settle();
    openContact(view, 'Alice McDonald');
    await settle();
    records[0] = { ...records[0]!, title: 'Platform Director', enrichment: { designation: 'Platform Director' } };
    act(() => document.dispatchEvent(new CustomEvent('sarvinbox:contact-enriched', { detail: { contactId: alice.id } })));
    await settle();
    expect(view.container.textContent).toContain('Platform Director');
  });

  it('ignores a late enrichment response for a profile the user has left', async () => {
    const view = render(<Contacts />);
    await settle();
    openContact(view, 'Alice McDonald');
    await settle();
    let resolve!: (value: unknown) => void;
    api.contacts.get.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    act(() => document.dispatchEvent(new CustomEvent('sarvinbox:contact-enriched', { detail: { contactId: alice.id } })));
    await settle();
    openContact(view, 'Bob Smith');
    await settle();
    await act(async () => resolve({ success: true, data: alice }));
    expect(view.byLabel('Contact category')).not.toBeNull();
    const profile = view.find('#contact-profile-heading')?.closest('section');
    expect(profile?.textContent).toContain('Bob Smith');
    expect(profile?.textContent).not.toContain('Alice McDonald');
  });

  it('updates categories in the selected profile when the background classifier reports changes', async () => {
    const view = render(<Contacts />);
    await settle();
    openContact(view, 'Alice McDonald');
    await settle();
    records[0] = { ...records[0]!, contactType: 'vendor', contactTypeSource: 'behavior' };
    act(() => onContactsUpdated());
    await settle();
    expect((view.byLabel('Contact category') as HTMLSelectElement).value).toBe('vendor');
  });

  // Breaks: "nothing new" stands in red above the details that were found, or a review that worked ends without a word (audit AI-34).
  it('ends a review of signatures with a calm line, and only a failure in red', async () => {
    const view = render(<Contacts />);
    await settle(); openContact(view, 'Alice McDonald'); await settle();
    const review = async (answer: unknown) => {
      if (answer instanceof Error) enrichment.enrichContact.mockRejectedValueOnce(answer); else enrichment.enrichContact.mockResolvedValueOnce(answer);
      fire(view.all('button').find((button) => button.textContent === 'Review signatures now')!, 'click'); await settle();
      const line = view.all('section [role="status"], section [role="alert"], [role="alert"], [role="status"]').find((item) => /found|read|reviewed/.test(item.textContent ?? ''))!;
      return { text: line.textContent, red: line.className.includes('text-destructive'), role: line.getAttribute('role') };
    };
    expect(await review({ ok: false, reason: 'no_signals' })).toEqual({ text: 'Nothing new found in the latest emails.', red: false, role: 'status' });
    expect(await review({ ok: true, changed: false })).toEqual({ text: 'Up to date. Nothing new found in the latest emails.', red: false, role: 'status' });
    expect(await review({ ok: false, reason: 'mail_unavailable' })).toEqual({ text: "This contact's emails could not be read. Try again.", red: true, role: 'alert' });
    expect(await review(new Error('sentinel detail'))).toEqual({ text: 'The signatures could not be reviewed. Try again.', red: true, role: 'alert' });
    // It belongs to this contact, not to the next one.
    openContact(view, 'Bob Smith'); await settle();
    expect(view.container.textContent).not.toContain('could not be reviewed');
  });

  // Breaks (LT-052): the review leaves the phone number in the signature unread, or says "nothing new"
  // while it was just added and the page does not show it.
  it('looks for the phone number too, and shows it', async () => {
    const view = render(<Contacts />);
    await settle(); openContact(view, 'Alice McDonald'); await settle();
    const review = async (answer: unknown) => {
      enrichment.enrichContact.mockResolvedValueOnce(answer);
      fire(view.all('button').find((button) => button.textContent === 'Review signatures now')!, 'click'); await settle();
    };
    api.contacts.findNumbers.mockImplementationOnce(async () => {
      records[0] = { ...records[0]!, phone: '+919876543210' as never };
      return { success: true, data: { numbersAdded: 1 } };
    });
    await review({ ok: false, reason: 'no_signals' });
    expect(api.contacts.findNumbers).toHaveBeenCalledExactlyOnceWith(alice.id);
    expect(view.container.textContent).toContain('A phone number was found in the latest emails.');
    expect(view.container.textContent!.replace(/\s/g, '')).toContain('9876543210');
    // Nothing to read: nothing to look for.
    await review({ ok: false, reason: 'awaiting_body' });
    expect(api.contacts.findNumbers).toHaveBeenCalledTimes(1);
    // A search that fails does not take the review's own answer away.
    api.contacts.findNumbers.mockRejectedValueOnce(new Error('sentinel'));
    await review({ ok: true, changed: true });
    expect(view.container.textContent).toContain('Details updated from the latest emails.');
  });

  it('keeps the saved category and reports errors when an update fails', async () => {
    const view = render(<Contacts />);
    await settle();
    openContact(view, 'Alice McDonald');
    await settle();
    const select = view.byLabel('Contact category') as HTMLSelectElement;
    select.value = 'vendor';
    fire(select, 'change');
    await settle();
    expect(view.container.textContent).toContain('Could not save category');
    expect((view.byLabel('Contact category') as HTMLSelectElement).value).toBe('colleague');
  });

  it('hydrates VIPs with real contact IDs and complete profiles', async () => {
    api.sender.listVip.mockResolvedValue({ success: true, data: [{ email: alice.email }] });
    const view = render(<Contacts />);
    await settle();
    const vipCard = view.all('div').find((element) => element.textContent?.startsWith('VIPsPeople you have marked as important'));
    const row = vipCard?.querySelector('button');
    fire(row!, 'click');
    await settle();
    fire(view.all('button').find((button) => button.textContent === 'Review signatures now')!, 'click');
    await settle();
    expect(enrichment.enrichContact).toHaveBeenCalledWith({ contactId: alice.id, force: true });
    expect(view.container.textContent).toContain('Engineering Lead');
  });

  const button = (view: ReturnType<typeof render>, text: string) =>
    view.all('button').find((element) => element.textContent === text)!;
  const openEditor = async (name: string) => {
    const view = render(<Contacts />);
    await settle();
    openContact(view, name);
    await settle();
    fire(view.byLabel('Edit name'), 'click');
    return view;
  };

  // A wrong name taken from mail could not be corrected at all before. The typed
  // one goes to its own column, so nothing read from mail can replace it.
  it('saves the name the user types and shows it in the profile and the list', async () => {
    api.contacts.update.mockResolvedValue({ success: true });
    const view = await openEditor('Alice McDonald');
    expect((view.byLabel('Contact name') as HTMLInputElement).value).toBe('Alice McDonald');
    typeInto(view.byLabel('Contact name'), '  Ali M  ');
    fire(button(view, 'Save'), 'click');
    await settle();
    expect(api.contacts.update).toHaveBeenCalledExactlyOnceWith('alice-id', { displayName: 'Ali M' });
    expect(view.byLabel('Contact name')).toBeNull();
    expect(view.find('h2.text-2xl')?.textContent).toBe('Ali M');
    expect(view.all('button').some((row) => row.textContent?.includes('Ali Malice@acme.example'))).toBe(true);
  });

  // Without a way back, a mistyped name is permanent.
  // Breaks: a click on the next contact throws a name, or a note, half typed away without a word.
  it.each([
    ['name', (view: ReturnType<typeof render>) => { fire(view.byLabel('Edit name'), 'click'); return view.byLabel('Contact name') as HTMLInputElement; }],
    ['note', (view: ReturnType<typeof render>) => view.find('input[placeholder^="Add a memory pointer"]') as HTMLInputElement],
  ])('asks before another contact takes the place of one whose %s is half typed', async (_what, fieldOf) => {
    const view = render(<Contacts />);
    await settle();
    openContact(view, 'Alice McDonald');
    await settle();
    const field = fieldOf(view);
    expect(holdsUnsavedText()).toBe(false);
    typeInto(field, 'Half typed');
    expect(holdsUnsavedText()).toBe(true);
    openContact(view, 'Alice McDonald'); // it is open already
    expect(useConfirmStore.getState().current).toBeNull();
    openContact(view, 'Bob Smith');
    expect(useConfirmStore.getState().current?.title).toBe('Discard changes?');
    await act(async () => useConfirmStore.getState().resolve(false));
    expect([field.isConnected, field.value]).toEqual([true, 'Half typed']);
    openContact(view, 'Bob Smith');
    await act(async () => useConfirmStore.getState().resolve(true));
    await settle();
    expect([field.value === 'Half typed' && field.isConnected, holdsUnsavedText()]).toEqual([false, false]);
    expect(view.all('h2').some((heading) => heading.textContent === 'Bob Smith')).toBe(true);
  });

  it('goes back to the name from mail when the field is emptied', async () => {
    records[0] = { ...records[0]!, displayName: 'Ali M' as never };
    api.contacts.update.mockResolvedValue({ success: true });
    const view = await openEditor('Ali M');
    typeInto(view.byLabel('Contact name'), '   ');
    fire(view.byLabel('Contact name'), 'keydown', { key: 'Enter' });
    await settle();
    expect(api.contacts.update).toHaveBeenCalledExactlyOnceWith('alice-id', { displayName: null });
    expect(view.find('h2.text-2xl')?.textContent).toBe('Alice McDonald');
  });

  // A failed save that closes the field looks saved; the typed text must stay.
  it('says so and keeps the text when the name could not be saved, then saves on retry', async () => {
    api.contacts.update.mockResolvedValueOnce({ success: false }).mockRejectedValueOnce(new Error('gone')).mockResolvedValue({ success: true });
    const view = await openEditor('Alice McDonald');
    typeInto(view.byLabel('Contact name'), 'Ali M');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      fire(button(view, 'Save'), 'click');
      await settle();
      expect(view.find('[role="alert"]')?.textContent).toContain('Could not save the name');
      expect((view.byLabel('Contact name') as HTMLInputElement).value).toBe('Ali M');
    }
    fire(button(view, 'Save'), 'click');
    await settle();
    expect(view.find('h2.text-2xl')?.textContent).toBe('Ali M');
  });

  // Leaving the field without saving must write nothing, and a second Enter
  // while the first save runs must not write twice.
  it('writes nothing on Cancel, Escape or a composing Enter, and only once per save', async () => {
    const view = await openEditor('Alice McDonald');
    fire(view.byLabel('Contact name'), 'keydown', { key: 'Enter', isComposing: true });
    fire(view.byLabel('Contact name'), 'keydown', { key: 'Escape' });
    expect(view.byLabel('Contact name')).toBeNull();
    fire(view.byLabel('Edit name'), 'click');
    fire(button(view, 'Cancel'), 'click');
    expect(view.byLabel('Contact name')).toBeNull();
    expect(api.contacts.update).not.toHaveBeenCalled();

    let finish!: (value: unknown) => void;
    api.contacts.update.mockReturnValue(new Promise((done) => { finish = done; }));
    fire(view.byLabel('Edit name'), 'click');
    fire(view.byLabel('Contact name'), 'keydown', { key: 'Enter' });
    fire(view.byLabel('Contact name'), 'keydown', { key: 'Enter' });
    await act(async () => finish({ success: true }));
    expect(api.contacts.update).toHaveBeenCalledTimes(1);
  });

  // Breaks (LT-124): the app's name and "OK" of a browser box stand where the question should; the user
  // deletes for good what comes back with the next mail; or the question names somebody they do not know.
  it('asks about deleting a contact in the app\'s own question, by the name the user gave it', async () => {
    records[0] = { ...records[0]!, displayName: 'Ali M' as never };
    api.contacts.delete.mockResolvedValue({ success: true });
    const browserBox = vi.fn(() => true);
    vi.stubGlobal('confirm', browserBox);
    const view = render(<Contacts />);
    await settle();
    openContact(view, 'Ali M');
    await settle();
    const answer = async (confirmed: boolean) => {
      fire(button(view, 'Delete'), 'click');
      expect(useConfirmStore.getState().current).toMatchObject({
        title: 'Delete this contact?', confirmLabel: 'Delete', destructive: true,
        message: 'Ali M is removed from your contacts. New mail from this address, or Scan, adds the contact again.',
      });
      await act(async () => useConfirmStore.getState().resolve(confirmed));
      await settle();
    };
    await answer(false);
    expect(api.contacts.delete).not.toHaveBeenCalled();
    await answer(true);
    expect(api.contacts.delete).toHaveBeenCalledExactlyOnceWith(alice.id);
    expect(browserBox).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe('Contacts that stay still while they change', () => {
  const spinners = (view: ReturnType<typeof render>) => view.container.querySelectorAll('.animate-spin').length;
  const enriched = (contactId?: string) => act(() => {
    document.dispatchEvent(new CustomEvent('sarvinbox:contact-enriched', { detail: { contactId } }));
  });
  const opened = async () => {
    const view = render(<Contacts />);
    await settle();
    api.contacts.list.mockClear();
    api.contacts.get.mockClear();
    return view;
  };
  /** From here on, lists are answered only when the test says so. */
  const holdLists = () => {
    const waiting: Array<() => void> = [];
    const answer = api.contacts.list.getMockImplementation()!;
    api.contacts.list.mockImplementation((options) => new Promise((resolve) => {
      waiting.push(() => { void answer(options).then(resolve); });
    }));
    return async () => { await act(async () => { waiting.splice(0).forEach((release) => release()); }); await settle(); };
  };

  // Breaks: while details are filled in, the list and the overview vanish behind
  // a spinner every few seconds and jump back to the top.
  it('patches one changed contact in the list, the overview and the open profile', async () => {
    api.sender.listVip.mockResolvedValue({ success: true, data: [{ email: alice.email }] });
    const view = await opened();
    records[0] = { ...records[0]!, name: 'Alice New' };
    enriched(alice.id);
    await settle();
    expect(api.contacts.get).toHaveBeenCalledExactlyOnceWith(alice.id);
    expect(api.contacts.list).not.toHaveBeenCalled();
    // The list, "Most active", "Recently active" and "VIPs".
    expect(view.all('button').filter((row) => row.textContent?.includes('Alice New'))).toHaveLength(4);
    expect(view.container.textContent).not.toContain('Alice McDonald');
    expect(view.container.textContent).toContain('Bob Smith');

    openContact(view, 'Alice New');
    await settle();
    records[0] = { ...records[0]!, name: 'Alice Newer' };
    enriched(alice.id);
    await settle();
    expect(view.find('h2.text-2xl')?.textContent).toBe('Alice Newer');
  });

  // Breaks: a contact that is gone or unreadable empties a row or ends the page.
  it('keeps the rows when the changed contact cannot be read', async () => {
    const view = await opened();
    api.contacts.get.mockResolvedValueOnce({ success: false }).mockRejectedValueOnce(new Error('gone'));
    enriched(alice.id);
    enriched(alice.id);
    await settle();
    expect(view.all('button').some((row) => row.textContent?.includes('Alice McDonald'))).toBe(true);
    enriched();
    await settle();
    expect(api.contacts.list).toHaveBeenCalled();
  });

  // Breaks: a refresh, another page or another filter blanks what is on screen.
  it('shows a spinner only before the first answer', async () => {
    const release = holdLists();
    const view = render(<Contacts />);
    await settle();
    expect(spinners(view)).toBe(2); // the list and the overview
    await release();
    expect(spinners(view)).toBe(0);

    act(() => onContactsUpdated());
    await settle();
    fire(view.byLabel('Filter Automated contacts'), 'click');
    await settle();
    expect(spinners(view)).toBe(0);
    expect(view.all('button').some((row) => row.textContent?.includes('Alice McDonald'))).toBe(true);
    await release();
    expect(view.container.textContent).toContain('No contacts found');
  });

  // Breaks: each letter searches the whole address book, and reloads an overview
  // that does not depend on the search.
  it('searches once the typing pauses, and leaves the overview alone', async () => {
    const view = await opened();
    vi.useFakeTimers();
    try {
      for (const text of ['A', 'Al', 'Ali']) {
        typeInto(view.byLabel('Search contacts'), text);
        act(() => { vi.advanceTimersByTime(150); });
      }
      expect((view.byLabel('Search contacts') as HTMLInputElement).value).toBe('Ali');
      expect(api.contacts.list).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(60); });
      expect(api.contacts.list).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ search: 'Ali', offset: 0 }));
      typeInto(view.byLabel('Search contacts'), 'Alic');
      view.unmount();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(api.contacts.list).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  describe('what the user started ends with a line', () => {
    const press = async (view: ReturnType<typeof render>, name: string) => { fire(view.all('button').find((button) => button.textContent?.trim() === name)!, 'click'); await settle(); };
    const said = (view: ReturnType<typeof render>) => view.all('[role="status"], [role="alert"]').map((line) => `${line.getAttribute('role')}: ${line.textContent}`);

    // Breaks: Scan stops turning and says nothing (audit CAL-D23); or a failed scan looks like one that found nobody.
    it('after a scan', async () => {
      const view = await opened();
      api.contacts.scan.mockResolvedValueOnce({ success: true, data: { scanned: true, totalContacts: 2, newContacts: 0, unreadMailboxes: 0 } });
      await press(view, 'Scan'); expect(said(view)).toContain('status: No new contacts found.');
      api.contacts.scan.mockResolvedValueOnce({ success: false, error: 'Could not scan your mail for contacts.' });
      await press(view, 'Scan'); expect(said(view)).toContain('alert: Could not scan your mail for contacts.');
      expect(view.container.textContent).not.toContain('No new contacts found');
      api.contacts.scan.mockResolvedValueOnce({ success: true, data: { scanned: true, totalContacts: 2, newContacts: 0, numbersAdded: 2, unreadMailboxes: 0 } });
      await press(view, 'Scan'); expect(said(view)).toContain('status: Phone numbers found for 2 contacts.');
      api.contacts.scan.mockRejectedValueOnce(new Error('sentinel'));
      await press(view, 'Scan'); expect(said(view)).toContain('alert: Could not scan your mail for contacts. Try again.');
      expect(view.container.textContent).not.toContain('sentinel');
      api.contacts.scan.mockResolvedValueOnce({ success: true });
      await press(view, 'Scan'); expect(said(view)).toContain('status: No new contacts found.');
    });

    // Breaks: Review categories says nothing, or shows the text of an error.
    it('after a review of the categories', async () => {
      const view = await opened();
      await press(view, 'Review categories'); expect(said(view)).toContain('status: All categories are up to date.');
      api.agent.autoClassifyContacts.mockResolvedValueOnce({ success: true, data: { classified: 2 } });
      await press(view, 'Review categories'); expect(said(view)).toContain('status: 2 categories changed.');
      api.agent.autoClassifyContacts.mockResolvedValueOnce({ success: false, error: 'Could not classify your contacts.' });
      await press(view, 'Review categories'); expect(said(view)).toContain('alert: Could not classify your contacts.');
      api.agent.autoClassifyContacts.mockRejectedValueOnce(new Error('sentinel'));
      await press(view, 'Review categories'); expect(said(view)).toContain('alert: Could not review the categories. Try again.');
      expect(view.container.textContent).not.toContain('sentinel');
    });
  });

  // Breaks: "1 contacts" under the list and over the overview (audit CAL-D23).
  it('counts one contact as one', async () => {
    records = [records[0]!];
    const view = await opened();
    expect(view.container.textContent).toMatch(/(^|\D)1 contact(?!s)/);
    expect(view.container.textContent).not.toMatch(/(^|\D)1 contacts/);
  });

  // Breaks: a database that could not be read looks like an empty address book.
  it('says so when contacts could not be read at all', async () => {
    api.contacts.list.mockRejectedValue(new Error('locked'));
    const view = render(<Contacts />);
    await settle();
    expect(view.container.textContent).toContain('could not be loaded');
    expect(view.container.textContent).toContain('Could not load the contact overview.');
    expect(view.container.textContent).not.toContain('No contacts found');
    expect(view.container.textContent).not.toContain('locked');
  });

  // Breaks: a search that could not be read leaves the list it was typed over,
  // and that looks like its result.
  it('says so above the contacts that stay when a later search fails, until one works', async () => {
    const view = await opened();
    const shown = view.container.textContent;
    expect(shown).not.toContain('could not be loaded');
    const search = async (text: string) => {
      vi.useFakeTimers();
      try {
        typeInto(view.byLabel('Search contacts'), text);
        await act(async () => { await vi.advanceTimersByTimeAsync(400); });
      } finally { vi.useRealTimers(); }
      return view.container.querySelector('[role="alert"]')?.textContent ?? null;
    };
    const works = api.contacts.list.getMockImplementation()!;
    api.contacts.list.mockResolvedValue({ success: false, error: 'locked' });
    expect(await search('Zed')).toContain('could not be loaded');
    expect(view.container.textContent).not.toContain('locked');
    api.contacts.list.mockImplementation(works);
    expect(await search('Ali')).toBeNull();
  });
});

describe('sorting contacts', () => {
  const lastList = () => api.contacts.list.mock.calls.map(([options]) => options).filter((options) => options.limit > 8).at(-1);
  const choose = async (view: ReturnType<typeof render>, value: string) => {
    const field = view.byLabel('Sort contacts') as HTMLSelectElement;
    act(() => { field.value = value; field.dispatchEvent(new Event('change', { bubbles: true })); });
    await settle();
  };
  const orderButton = (view: ReturnType<typeof render>) => view.byLabel('Sort contacts')!.parentElement!.querySelector('button')!;

  // Breaks: "Name" starts at Z, or the button says "Z-A" about an order that has no letters.
  it('starts names and addresses at A, and says what the other orders start with', async () => {
    const view = render(<Contacts />); await settle();
    expect(lastList()).toMatchObject({ sortBy: 'relevance', sortOrder: 'desc' });
    expect(orderButton(view).textContent).toBe('Closest first');
    for (const [sortBy, sortOrder, label, turned] of [
      ['name', 'asc', 'A-Z', 'Z-A'], ['lastSeen', 'desc', 'Newest first', 'Oldest first'], ['email', 'asc', 'A-Z', 'Z-A'],
      ['emailCount', 'desc', 'Most first', 'Fewest first'], ['relevance', 'desc', 'Closest first', 'Closest last'],
    ] as const) {
      await choose(view, sortBy);
      expect(lastList()).toMatchObject({ sortBy, sortOrder, offset: 0 });
      expect(orderButton(view).textContent).toBe(label);
      fire(orderButton(view), 'click'); await settle();
      expect(lastList()).toMatchObject({ sortBy, sortOrder: sortOrder === 'asc' ? 'desc' : 'asc' });
      expect(orderButton(view).textContent).toBe(turned);
    }
  });
});

describe('a scan with a profile open', () => {
  const scanAndFind = () => api.contacts.scan.mockImplementation(async () => {
    records[0] = { ...records[0]!, title: 'Platform Director', enrichment: { ...records[0]!.enrichment, designation: 'Platform Director' } };
    return { success: true, data: { contactsCreated: 0 } };
  });
  const scan = async (view: ReturnType<typeof render>) => { fire(view.all('button').find((button) => button.textContent?.trim() === 'Scan')!, 'click'); await settle(); };

  // Breaks: "Phone numbers found for 6 contacts", and the profile beside it still says "Not found yet".
  it('shows in the profile what it has found', async () => {
    const view = render(<Contacts />); await settle();
    openContact(view, 'Alice McDonald'); await settle();
    scanAndFind(); await scan(view);
    expect(view.all('section').map((section) => section.textContent).join(' ')).toContain('Platform Director');
  });

  // Breaks: a name that is being typed is thrown away when a scan ends.
  it('leaves alone what is being typed', async () => {
    const view = render(<Contacts />); await settle();
    openContact(view, 'Alice McDonald'); await settle();
    fire(view.byLabel('Edit name')!, 'click');
    const field = view.all('input').find((input) => (input as HTMLInputElement).value === 'Alice McDonald') as HTMLInputElement;
    typeInto(field, 'Alice from Acme');
    const note = view.find('input[placeholder^="Add a memory pointer"]') as HTMLInputElement;
    typeInto(note, 'Met in Vilnius');
    scanAndFind(); await scan(view);
    expect(field.isConnected).toBe(true);
    expect(field.value).toBe('Alice from Acme');
    expect(note.isConnected).toBe(true);
    expect(note.value).toBe('Met in Vilnius');
  });

  // Breaks: a scan that worked reads as failed because one profile could not be read, or a profile the user left comes back.
  it('goes on without the profile when it cannot be read or was left', async () => {
    const view = render(<Contacts />); await settle();
    openContact(view, 'Alice McDonald'); await settle();
    scanAndFind();
    api.contacts.get.mockRejectedValueOnce(new Error('sentinel'));
    await scan(view);
    expect(view.container.textContent).not.toContain('sentinel');
    expect(view.container.textContent).toContain('Engineering Lead');
    let answer!: (value: unknown) => void;
    api.contacts.get.mockReturnValueOnce(new Promise((done) => { answer = done; }));
    await scan(view);
    openContact(view, 'Bob Smith'); await settle();
    act(() => answer({ success: true, data: { ...alice, title: 'Late answer' } })); await settle();
    expect(view.container.textContent).not.toContain('Late answer');
  });
});
