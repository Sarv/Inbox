// @vitest-environment happy-dom
import { senderIdentityPolicyFromSettings } from '@sarvinbox/core/sender-identity-policy';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The heavy tabs are their own suites' business. Accounts shows its real "About
// you" fields, and General a signature button that changes what the real one does
// (the real one: Settings.signatures.test.tsx).
const stub = vi.hoisted(() => () => null);
vi.mock('../../../../../src/components/settings/AccountsTab', async () => {
  const { ProfileSection } = await import('../../../../../src/components/settings/ProfileSection');
  return { AccountsTab: (props: SettingsTabProps) => <ProfileSection {...props} account={undefined} /> };
});
vi.mock('../../../../../src/components/settings/SignatureSettings', () => ({
  SignatureSettings: ({ updateSetting }: SettingsTabProps) => (
    <>
      <button onClick={() => { updateSetting('signatures', [{ id: 'sig-1', name: 'Work', html: '<p>Regards</p>' }]); updateSetting('defaultSignatureNew', 'sig-1'); }}>
        Create signature
      </button>
      <button onClick={() => updateSetting('defaultSignatureReply', '')}>No signature in replies</button>
    </>
  ),
}));
vi.mock('../../../../../src/components/settings/UpdatesSection', () => ({ UpdatesSection: stub }));
vi.mock('../../../../../src/components/settings/EraseLocalDataSection', () => ({ EraseLocalDataSection: stub }));
vi.mock('../../../../../src/components/settings/AppearanceTab', () => ({ AppearanceTab: stub }));
vi.mock('../../../../../src/components/settings/EncryptionTab', () => ({ EncryptionTab: stub }));
vi.mock('../../../../../src/components/settings/FiltersTab', () => ({ FiltersTab: stub }));
vi.mock('../../../../../src/components/settings/FoldersTab', () => ({ FoldersTab: () => <p>The folders</p> }));
vi.mock('../../../../../src/components/settings/KeyboardShortcutsTab', () => ({ KeyboardShortcutsTab: stub }));
const store = vi.hoisted(() => ({ reloadInboxSettings: vi.fn() }));
const ask = vi.hoisted(() => vi.fn(async () => false));
vi.mock('../../../../../src/store/confirm-service', () => ({ requestConfirm: ask }));
vi.mock('../../../../../src/store/email-store', () => ({ useEmailStore: { getState: () => store } }));

import { Settings } from '../../../../../src/components/settings/Settings';
import type { SettingsTab, SettingsTabProps } from '../../../../../src/components/settings/types';
import { getBodyDownloadLimit, getMaxEmailsPerFolder, getPageSizeForState } from '../../../../../src/store/helpers';
import { sectionPreviewSize } from '../../../../../src/store/inbox-scope';
import { LABEL_VIEW_PREFIX } from '../../../../../src/store/list-rows';
import { readAppSettings, readUndoSendDelayMs, repliesToAllByDefault } from '../../../../../src/utils/app-settings';
import { checkAttachmentBeforeSend } from '../../../../../src/utils/attachment-reminder';
import { act, cleanup, fire, render, settle, toggle, typeInto, type Mounted } from '../../../../helpers/render';

/**
 * The Settings screen: a choice is kept and does its work the moment it is made.
 *
 * What breaks if this file goes red: a control that moves and changes nothing, a
 * choice that is lost because the user left without pressing Save, half a typed
 * name that goes out in a mail, or a choice that could not be stored and looks
 * as if it was.
 */
const KEY = 'sarvinbox-settings';
const notifications = { setConfig: vi.fn(async (_config: unknown) => ({ success: true })), test: vi.fn() };
const agent = { setConfig: vi.fn(async (_config: unknown) => ({ success: true })), setCategoryLabels: vi.fn(async (_choice: unknown) => ({ success: true })) };
const onDirtyChange = vi.fn();
let view: Mounted;

const open = (tab: SettingsTab, props: Record<string, unknown> = {}) => {
  view = render(<Settings initialTab={tab} onDirtyChange={onDirtyChange} {...props} />);
};
const button = (text: string) => view.all('button').find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined;
const box = (text: string) => view.all('label').find((l) => l.textContent?.trim().startsWith(text))!.querySelector('input') as HTMLInputElement;
const select = (label: string, value: string) => {
  const element = view.byLabel(label) as HTMLSelectElement;
  element.value = value;
  fire(element, 'change');
};
const note = () => view.find('[role="status"]')?.textContent;
const field = (label: string) => document.getElementById((view.all('label').find((l) => l.textContent === label) as HTMLLabelElement).htmlFor) as HTMLInputElement;
const refuseWrites = () => vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(KEY, JSON.stringify({ emailsPerPage: 25 }));
  vi.clearAllMocks();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    notifications, agent,
    diagnostics: { getCrashReports: vi.fn(async () => ({ success: true, data: 'no' })) },
    storage: { getUsage: vi.fn(async () => ({ success: true, data: [] })) },
  };
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('each control on General does its work at once', () => {
  beforeEach(() => open('general'));

  // Breaks: "Mark as read" is off on the page and mail is marked read all the same.
  // (What an opened mail does with it: email-detail/useEmailDetail.mark-read-setting.)
  it('Mark mail as read when I open it', () => {
    expect(box('Mark as read').checked).toBe(true);
    toggle(box('Mark as read'));
    expect(readAppSettings().markReadOnOpen).toBe(false);
  });

  // Breaks: the list keeps its old page length until the next launch, or the page
  // promises something for the sections of an inbox, which have their own number.
  it('Emails per page', () => {
    const inbox = { folders: [{ id: 'f', path: 'INBOX', name: 'INBOX' }], selectedFolderId: 'f' };
    const own = { folders: [{ id: 'f', path: 'Projects', name: 'Projects' }], selectedFolderId: 'f' };
    const sent = { selectedVirtualFolder: 'virtual-all' };
    const fixed = getPageSizeForState(sent);
    select('Emails per page', '50');
    for (const list of [inbox, own, { ...own, viewingAICategory: 'Finance' }, { selectedVirtualFolder: `${LABEL_VIEW_PREFIX}Clients` }]) expect(getPageSizeForState(list)).toBe(50);
    expect(store.reloadInboxSettings).toHaveBeenCalledOnce();
    // Not for these, and the page says so.
    expect(getPageSizeForState(sent)).toBe(fixed);
    expect(sectionPreviewSize({ maxItems: 0 })).toBe(25);
    expect(view.container.textContent).toContain('In your own folders and labels, in search and AI categories, and in an inbox of the type Default. An inbox with sections has a number for each section instead, on the Inbox tab.');
  });

  // Breaks: Undo goes away before the time the user asked for.
  it('Undo send', () => {
    select('Undo send', '60');
    expect(readUndoSendDelayMs()).toBe(60_000);
  });

  // Breaks: the question comes although it was turned off, or never comes.
  it('Missing attachment warning', async () => {
    const send = () => checkAttachmentBeforeSend({ subject: 'Report', body: 'The file is attached.', attachmentCount: 0, subjectIsOwn: true });
    expect(await send()).toBe(false);
    expect(ask).toHaveBeenCalledOnce();
    toggle(box('Warn me'));
    expect(await send()).toBe(true);
    expect(ask).toHaveBeenCalledOnce();
  });

  // Breaks: main goes on showing notifications, or playing the sound, as before.
  it('New mail, Notification sound and Working hours', () => {
    toggle(box('Off'));
    expect(notifications.setConfig).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'off', sound: true }));
    toggle(box('All new emails'));
    expect(notifications.setConfig).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'all' }));
    toggle(box('Play a sound'));
    expect(notifications.setConfig).toHaveBeenLastCalledWith(expect.objectContaining({ sound: false }));
    toggle(box('Use working hours'));
    toggle(view.byLabel('Monday'));
    select('Hour', '08');
    expect(notifications.setConfig).toHaveBeenLastCalledWith({
      mode: 'all', sound: false, workingHours: { enabled: true, days: [2, 3, 4, 5], start: '08:00', end: '18:00' },
    });
    toggle(view.byLabel('Monday'));
    const until = view.all('select').filter((el) => el.getAttribute('aria-label') === 'Minute')[1] as HTMLSelectElement;
    until.value = '30';
    fire(until, 'change');
    toggle(box('Important only'));
    expect(notifications.setConfig).toHaveBeenLastCalledWith({
      mode: 'important', sound: false, workingHours: { enabled: true, days: [1, 2, 3, 4, 5], start: '08:00', end: '18:30' },
    });
  });

  // Breaks: a lookup the user turned off goes on, or one they never turned on starts.
  it('Pictures beside sender names', () => {
    const policy = () => senderIdentityPolicyFromSettings(readAppSettings());
    toggle(box('Company logos'));
    toggle(box('Website icons'));
    expect(policy()).toEqual({ logos: false, favicons: false, gravatar: false });
    toggle(box('Contact photos from Gravatar'));
    expect(policy()).toEqual({ logos: false, favicons: false, gravatar: true });
  });

  // Breaks: keys go on acting on mail after shortcuts were turned off.
  it('Keyboard shortcuts', () => {
    const row = view.all('div').find((el) => el.textContent === 'Keyboard shortcuts')!.parentElement!.parentElement!;
    toggle(row.querySelectorAll('input')[1]!);
    expect(JSON.parse(localStorage.getItem(KEY)!).keyboardShortcuts).toBe(false);
    toggle(row.querySelectorAll('input')[0]!);
    expect(JSON.parse(localStorage.getItem(KEY)!).keyboardShortcuts).toBe(true);
  });

  // Breaks: somebody chooses "Reply", presses r and answers everyone, or the page
  // promises something else than the keys do.
  it('Default reply behavior decides whom r answers, and says so', () => {
    expect(repliesToAllByDefault()).toBe(false);
    toggle(box('Reply all'));
    expect(readAppSettings().defaultReplyBehavior).toBe('replyAll');
    expect(repliesToAllByDefault()).toBe(true);
    toggle(view.all('label').find((l) => l.textContent === 'Reply')!.querySelector('input')!);
    expect(readAppSettings().defaultReplyBehavior).toBe('reply');
    expect(repliesToAllByDefault()).toBe(false);
    expect(view.container.textContent).toContain('Whom the r key answers: the sender, or everyone.');
    expect(view.container.textContent).not.toMatch(/no effect/);
  });
});

describe('General, the rest of the page', () => {
  // Breaks: the user is not told what became of the sample, or sees a raw error.
  it('says what became of the test notification', async () => {
    open('general');
    notifications.test.mockResolvedValueOnce({ success: true, supported: false });
    toggle(button('Send test')!);
    await settle();
    expect(view.container.textContent).toContain('This computer cannot show notifications from Sarv Inbox.');
    notifications.test.mockRejectedValueOnce(new Error('ipc secret'));
    toggle(button('Send test')!);
    await settle();
    expect(view.container.textContent).toContain('The test notification could not be sent.');
    expect(view.container.textContent).not.toContain('ipc secret');
  });

  // Breaks: the way to the calendar's own preferences goes nowhere, or a dead button is shown.
  it('links to the calendar preferences where the app can open them', () => {
    const openCalendar = vi.fn();
    open('general', { onOpenCalendarPreferences: openCalendar });
    toggle(button('Open calendar preferences')!);
    expect(openCalendar).toHaveBeenCalledOnce();
    cleanup();
    open('general');
    expect(button('Open calendar preferences')).toBeUndefined();
  });
});

describe('Advanced: what is fetched first', () => {
  // Breaks: the numbers move and the next sync still uses the old ones, or the page
  // says "limit" again and people think that older mail is lost.
  it('is used by the next sync, and says that older mail follows', async () => {
    open('advanced');
    await settle();
    select('Emails fetched first in each folder', '250');
    select('Full messages fetched first', '5000');
    expect(getMaxEmailsPerFolder()).toBe(250);
    expect(getBodyDownloadLimit()).toBe(5000);
    expect(view.container.textContent).toContain('These numbers decide what is fetched first, not what you keep. Older mail follows in the background.');
    expect(view.all('option').filter((o) => o.textContent?.includes('(Default)')).map((o) => o.textContent)).toEqual(['1,000 (Default)', '1,000 (Default)']);
  });

  // Breaks: sizes that could not be read look like "no mail on this computer".
  it('does not say there is no mail when the sizes cannot be read', async () => {
    for (const answer of [async () => ({ success: false }), async () => { throw new Error('locked'); }]) {
      (window.electronAPI.storage.getUsage as ReturnType<typeof vi.fn>).mockImplementation(answer);
      open('advanced');
      await settle();
      expect(view.container.textContent).toContain('The size of your mail could not be measured just now.');
      expect(view.container.textContent).not.toContain('There is no mail on this computer');
      cleanup();
    }
  });
});

describe('a choice is kept without a Save button', () => {
  // Breaks: the user changes a setting, leaves at once, and it was never kept.
  it('is stored even if the screen is left at once, and nothing asks to save', () => {
    open('general');
    toggle(box('Mark as read'));
    expect(button('Save Changes')).toBeUndefined();
    expect(onDirtyChange).not.toHaveBeenCalledWith(true);
    view.unmount();
    open('general');
    expect(box('Mark as read').checked).toBe(false);
  });

  // Breaks: nobody can tell that a choice was kept, or the note stays for ever.
  it('says "Saved" for a moment', () => {
    vi.useFakeTimers();
    open('general');
    expect(note()).toBe('');
    toggle(box('Mark as read'));
    expect(note()).toBe('Saved');
    act(() => { vi.advanceTimersByTime(1500); });
    toggle(box('Mark as read'));
    act(() => { vi.advanceTimersByTime(1500); });
    expect(note()).toBe('Saved'); // the second choice has its own two seconds
    act(() => { vi.advanceTimersByTime(600); });
    expect(note()).toBe('');
  });

  // Breaks: a choice that could not be stored shows as made, and is gone after a restart.
  it('says so and goes on showing what is stored, when a choice cannot be kept', () => {
    open('general');
    const refused = refuseWrites();
    toggle(box('Mark as read'));
    expect(view.find('[role="alert"]')?.textContent).toBe('This change could not be saved. Restart Sarv Inbox and try again.');
    expect(note()).toBe('');
    expect(box('Mark as read').checked).toBe(true);
    toggle(box('Off'));
    expect(notifications.setConfig).not.toHaveBeenCalled(); // main is told only what is stored
    refused.mockRestore();
    toggle(box('Mark as read'));
    expect(view.find('[role="alert"]')).toBeNull();
    expect(readAppSettings().markReadOnOpen).toBe(false);
  });
});

describe('stored settings that cannot be read', () => {
  const START = 'Start with fresh settings';
  const damaged = () => view.all('[role="alert"]').some((el) => el.textContent?.includes('Your saved settings are damaged'));
  beforeEach(() => {
    localStorage.setItem(KEY, '{"signature":"Reg');
    ask.mockResolvedValue(false);
  });
  afterEach(() => { ask.mockResolvedValue(false); });

  // Breaks: every choice is refused for ever, with the advice to restart, which does not help.
  it('are told about, and replaced only when the user agrees', async () => {
    open('general');
    expect(damaged()).toBe(true);
    toggle(box('Mark as read'));
    expect(view.all('[role="alert"]')[0]!.textContent).toBe('This change could not be saved.');
    toggle(button(START)!);
    await settle();
    expect(ask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: 'Start with fresh settings?', message: expect.stringContaining('your name and your signatures') }));
    expect(localStorage.getItem(KEY)).toBe('{"signature":"Reg'); // "Cancel" touches nothing
    expect(damaged()).toBe(true);

    ask.mockResolvedValue(true);
    toggle(button(START)!);
    await settle();
    expect(damaged()).toBe(false);
    expect(note()).toBe('Saved');
    // Whoever acts on the settings goes by the fresh ones too.
    expect(store.reloadInboxSettings).toHaveBeenCalledOnce();
    expect(notifications.setConfig).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: 'important', sound: true }));
    expect(agent.setConfig).toHaveBeenCalledOnce();
    expect(agent.setCategoryLabels).toHaveBeenLastCalledWith({ enabled: false, folderMode: 'copy' });
    toggle(box('Mark as read'));
    expect(readAppSettings().markReadOnOpen).toBe(false);
    expect(view.find('[role="alert"]')).toBeNull();
  });

  // Breaks: the name the user was typing is thrown away with the damaged settings.
  it('keep what is typed and not saved yet', async () => {
    ask.mockResolvedValue(true);
    open('accounts');
    typeInto(field('Full Name'), 'Asha Rao');
    toggle(button(START)!);
    await settle();
    expect(field('Full Name').value).toBe('Asha Rao');
    toggle(button('Save Changes')!);
    expect(readAppSettings().profileName).toBe('Asha Rao');
  });

  // Breaks: "Saved" although the fresh settings could not be written.
  it('stay as they are when the fresh ones cannot be stored', async () => {
    ask.mockResolvedValue(true);
    open('general');
    const refused = refuseWrites();
    toggle(button(START)!);
    await settle();
    expect(note()).toBe('');
    expect(damaged()).toBe(true);
    expect(notifications.setConfig).not.toHaveBeenCalled();
    refused.mockRestore();
    expect(localStorage.getItem(KEY)).toBe('{"signature":"Reg');
  });

  // Breaks: settings damaged while the page is open still get the advice to restart.
  it('are noticed while the page is open', () => {
    localStorage.setItem(KEY, '{}');
    open('general');
    expect(damaged()).toBe(false);
    localStorage.setItem(KEY, '{broken');
    toggle(box('Mark as read'));
    expect(damaged()).toBe(true);
  });
});

describe('typed text waits for "Save Changes"', () => {
  // Breaks: half a name is stored and goes out in the From line of a mail, or
  // the user is not asked when they leave with text they did not save.
  it('stores the text on Save, not before', () => {
    open('accounts');
    typeInto(field('Full Name'), 'Asha R');
    typeInto(field('Job Title'), 'Editor');
    expect(readAppSettings().profileName).toBe('');
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    toggle(button('Save Changes')!);
    expect(readAppSettings()).toMatchObject({ profileName: 'Asha R', profileTitle: 'Editor' });
    expect(agent.setConfig).toHaveBeenLastCalledWith({ userName: 'Asha R', profileTitle: 'Editor', profileCompany: '' });
    expect(button('Save Changes')).toBeUndefined();
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(note()).toBe('Saved');
  });

  // Breaks: a choice on another tab saves or loses the text that waits.
  it('keeps waiting while a choice on another tab is stored', () => {
    open('accounts');
    typeInto(field('Company'), 'Example Ltd');
    toggle(button('General')!);
    toggle(box('Mark as read'));
    expect(readAppSettings()).toMatchObject({ markReadOnOpen: false, profileCompany: '' });
    expect(button('Save Changes')).toBeDefined();
    toggle(button('Accounts')!);
    expect(field('Company').value).toBe('Example Ltd');
  });

  // Breaks: the text is gone from the screen after a Save that did not work.
  it('keeps the text and the button when it cannot be stored', () => {
    open('accounts');
    typeInto(field('Full Name'), 'Asha Rao');
    const refused = refuseWrites();
    toggle(button('Save Changes')!);
    expect(view.find('[role="alert"]')).not.toBeNull();
    expect(field('Full Name').value).toBe('Asha Rao');
    refused.mockRestore();
    toggle(button('Save Changes')!);
    expect(readAppSettings().profileName).toBe('Asha Rao');
  });

  // Breaks: "use this signature" is stored while the signature itself is not, so
  // new mail points at a signature that does not exist.
  it('stores a new signature and the choice of it together', () => {
    open('general');
    toggle(button('No signature in replies')!); // nothing waits: a plain choice
    expect(JSON.parse(localStorage.getItem(KEY)!)).toMatchObject({ defaultSignatureReply: '' });
    toggle(button('Create signature')!);
    expect(readAppSettings()).toMatchObject({ signatures: [], defaultSignatureNew: '' });
    toggle(button('Save Changes')!);
    expect(readAppSettings()).toMatchObject({ signatures: [{ id: 'sig-1' }], defaultSignatureNew: 'sig-1' });
  });

  // Breaks: leaving the screen for good keeps the app asking about text that is gone.
  it('reports nothing to save once the screen is closed', () => {
    open('accounts');
    typeInto(field('Phone'), '1');
    view.unmount();
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });
});

describe('tabs', () => {
  const scrollBox = () => view.container.querySelector('.overflow-y-auto')!;

  // Breaks: a tab opens half way down, where the tab before it was scrolled to.
  it('opens each tab at its top', () => {
    open('general');
    const before = scrollBox();
    before.scrollTop = 900;
    toggle(button('Folders')!);
    expect(view.container.textContent).toContain('The folders');
    expect(scrollBox()).not.toBe(before);
    expect(scrollBox().scrollTop).toBe(0);
  });

  // Breaks: "Manage filters" or a banner's button does nothing while Settings is open
  // already, because the tab it asks for is the one it asked for last time.
  it('follows a link to a tab while Settings is open, and every time', () => {
    open('folders', { tabRequestId: 1 });
    toggle(button('Accounts')!);
    expect(view.container.textContent).not.toContain('The folders');
    view.rerender(<Settings initialTab="folders" tabRequestId={2} onDirtyChange={onDirtyChange} />);
    expect(view.container.textContent).toContain('The folders');
    // The gear asks for no tab: the one that is open stays.
    view.rerender(<Settings tabRequestId={3} onDirtyChange={onDirtyChange} />);
    expect(view.container.textContent).toContain('The folders');
  });
});
