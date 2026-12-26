// @vitest-environment happy-dom
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { InboxTab } from '../../../../../src/components/settings/InboxTab';
import { storeSettings } from '../../../../../src/components/settings/store-settings';
import type { AppSettings } from '../../../../../src/components/settings/types';
import { AGENT_CONFIG_KEY, DEFAULT_AGENT_SETTINGS } from '../../../../../src/services/agent-settings';
import { isSignatureDetectionEnabled, loadAIFeatures } from '../../../../../src/services/ai-service';
import { loadInboxSettings } from '../../../../../src/store/helpers';
import { sectionPreviewSize } from '../../../../../src/store/inbox-scope';
import { readAppSettings } from '../../../../../src/utils/app-settings';
import { act, cleanup, fire, render, toggle } from '../../../../helpers/render';

const store = vi.hoisted(() => ({ reloadInboxSettings: vi.fn(), goToEmailPage: vi.fn(), viewingSection: null, emails: [] as unknown[] }));
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: { getState: () => store, setState: (patch: (state: typeof store) => object) => Object.assign(store, patch(store)) },
}));

const FEATURES_KEY = 'sarvinbox-ai-features';
/** The page as the Settings screen shows it: a choice is stored, and the page shows what is stored. */
function Page({ start }: { start: Partial<AppSettings> }) {
  const [settings, setSettings] = useState<AppSettings>(() => ({ ...readAppSettings(), ...start }));
  const updateSettings = (patch: Partial<AppSettings>) => { if (storeSettings(patch)) setSettings((previous) => ({ ...previous, ...patch })); };
  return <InboxTab settings={settings} updateSettings={updateSettings} updateSetting={(key, value) => updateSettings({ [key]: value })} />;
}
const mount = (start: Partial<AppSettings> = { inboxType: 'default' }) => render(<Page start={start} />);
const sortSelect = (view: ReturnType<typeof mount>) => view.find('#inbox-sort-order') as HTMLSelectElement;
const signatures = (view: ReturnType<typeof mount>) =>
  view.all('label').find((label) => label.textContent?.includes('Hide signatures in messages'))!.querySelector('input')!;
const choose = (select: HTMLSelectElement, value: string) => {
  select.value = value;
  act(() => { select.dispatchEvent(new Event('change', { bubbles: true })); });
};
// Version 2: without it a stored "off" counts as the default of the first builds.
const AGENT_VERSION_KEY = 'sarvinbox-agent-config-version';
const saveAgent = (patch: object) => localStorage.setItem(AGENT_CONFIG_KEY, JSON.stringify({ ...DEFAULT_AGENT_SETTINGS, ...patch }));

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(AGENT_VERSION_KEY, '2');
  vi.clearAllMocks();
});
afterEach(cleanup);

describe('Hide signatures in messages', () => {
  // Breaks: a user who turned signature hiding off on the old AI page finds
  // signatures folded away again after the update.
  it('shows the choice made on the old Signatures tab', () => {
    localStorage.setItem(FEATURES_KEY, JSON.stringify([{ id: 'signature-detection', enabled: false }]));
    expect(signatures(mount()).checked).toBe(false);
  });

  // Breaks: a user of Chat view switches it off, still sees no signatures there, and
  // takes the setting for broken.
  it('says that it is about List view', () => {
    expect(mount().container.textContent).toMatch(/folded away in List view.*Chat view leaves them out by itself/);
  });

  // Breaks: the switch moves but the reader keeps its old behaviour, or the
  // chat view's own switches, stored in the same list, are lost with it.
  it('saves at once for the reader and keeps the other stored switches', () => {
    localStorage.setItem(FEATURES_KEY, JSON.stringify([{ id: 'conversation-mode', enabled: false }, { id: 'from-another-build', enabled: true }]));
    const view = mount();
    expect(signatures(view).checked).toBe(true);
    toggle(signatures(view));
    expect(signatures(view).checked).toBe(false);
    expect(isSignatureDetectionEnabled()).toBe(false);
    const stored = Object.fromEntries(loadAIFeatures().map((feature) => [feature.id, feature.enabled]));
    expect(stored).toMatchObject({ 'conversation-mode': false, 'from-another-build': true });
    toggle(signatures(view));
    expect(isSignatureDetectionEnabled()).toBe(true);
  });
});

describe('Sort by', () => {
  // Breaks: a new user's inbox opens in score order, with dates that jump about.
  it('is Newest on a new profile', () => {
    const view = mount();
    expect(sortSelect(view).value).toBe('newest');
    expect(view.container.textContent).toContain('in the order chosen under Sort by');
  });

  // Breaks: an existing user's order changes with the update, or the control
  // here disagrees with the list.
  it('shows and keeps the priority order an existing user chose', () => {
    localStorage.setItem('sarvinbox-agent-config-version', '4');
    saveAgent({ autoPrioritize: true, draftReplies: false });
    const view = mount();
    expect(sortSelect(view).value).toBe('priority');
    choose(sortSelect(view), 'newest');
    expect(sortSelect(view).value).toBe('newest');
    // Only the order changed: the other AI Assist choices are the user's.
    expect(JSON.parse(localStorage.getItem(AGENT_CONFIG_KEY)!)).toMatchObject({ autoPrioritize: false, draftReplies: false, enabled: true });
    expect(store.reloadInboxSettings).toHaveBeenCalledOnce();
  });

  // Breaks: Priority can be picked with AI Assist off, where nothing has a
  // score, so the choice seems to do nothing; or a record that cannot be read is
  // written over with defaults.
  it.each([
    ['AI Assist is off', JSON.stringify({ ...DEFAULT_AGENT_SETTINGS, enabled: false })],
    ['the AI Assist record cannot be read', '{broken'],
  ])('offers only Newest when %s', (_when, stored) => {
    localStorage.setItem(AGENT_CONFIG_KEY, stored);
    const view = mount();
    expect(view.find('option[value="priority"]')).toHaveProperty('disabled', true);
    expect(view.container.textContent).toContain('Priority needs AI Assist, which is off');
    choose(sortSelect(view), 'priority');
    if (stored === '{broken') expect(localStorage.getItem(AGENT_CONFIG_KEY)).toBe(stored);
    expect(store.reloadInboxSettings).not.toHaveBeenCalled();
  });
});

describe('Inbox type', () => {
  const chooseType = (view: ReturnType<typeof mount>, value: string) => choose(view.all('select')[0] as HTMLSelectElement, value);

  // Breaks: the inbox type is lost on restart unless Save is pressed too, or
  // settings that cannot be read are written over (or take the page down).
  it('saves a new type at once, and leaves settings it cannot read alone', () => {
    const view = mount();
    chooseType(view, 'unread_first');
    expect(JSON.parse(localStorage.getItem('sarvinbox-settings')!)).toMatchObject({ inboxType: 'unread_first' });
    expect(store.reloadInboxSettings).toHaveBeenCalledOnce();

    localStorage.setItem('sarvinbox-settings', '{broken');
    chooseType(view, 'important_first');
    expect(localStorage.getItem('sarvinbox-settings')).toBe('{broken');
    expect(store.reloadInboxSettings).toHaveBeenCalledOnce();
  });

  // Breaks: trying another inbox type for a moment throws away the sections the
  // user had arranged, with no way back but to build them again.
  it('gives a type its own sections back when the user returns to it', () => {
    const mine = [
      { id: 'a', filter: 'starred' as const, maxItems: 50, hideWhenEmpty: true },
      { id: 'b', filter: 'everything_else' as const, maxItems: 10, hideWhenEmpty: false },
    ];
    const view = mount({ inboxType: 'priority_first', inboxSections: mine });
    chooseType(view, 'unread_first');
    expect(loadInboxSettings().inboxSections.map((section) => section.filter)).toEqual(['unread', 'everything_else']);
    chooseType(view, 'default');
    expect(loadInboxSettings()).toMatchObject({ inboxType: 'default', inboxSections: [] });
    chooseType(view, 'priority_first');
    expect(loadInboxSettings()).toMatchObject({ inboxType: 'priority_first', inboxSections: mine });
  });

  // Breaks: the page explains only the type that is already chosen, so nobody
  // can compare before choosing.
  it('says what each type does before one is chosen', () => {
    const text = mount().container.textContent!;
    for (const words of ['Default: All emails in a single list', 'Important first: Important emails', 'Unread first: Unread emails', 'Priority Inbox: Up to 4 sections']) {
      expect(text).toContain(words);
    }
  });
});

describe('Inbox sections', () => {
  const byText = (view: ReturnType<typeof mount>, tag: string, text: string) => view.all(tag).find((el) => el.textContent?.includes(text)) as HTMLElement;
  const openOptions = (view: ReturnType<typeof mount>, index: number) => toggle(view.all('button').filter((b) => b.textContent?.includes('Options'))[index]!);
  const field = (view: ReturnType<typeof mount>, label: string) => {
    const id = view.all('label').find((el) => el.textContent === label)!.getAttribute('for')!;
    return document.getElementById(id) as HTMLSelectElement;
  };
  const sections = () => loadInboxSettings().inboxSections;

  // Breaks: a section's choices move on the page and the list goes on as before.
  it('changes what a section shows, how much, and whether it hides when empty', () => {
    const view = mount({ inboxType: 'unread_first', inboxSections: [] });
    openOptions(view, 0);
    choose(field(view, 'Show'), 'starred');
    choose(field(view, 'Show up to'), '10');
    toggle(byText(view, 'label', 'Hide section when empty').querySelector('input')!);
    expect(sections()[0]).toMatchObject({ filter: 'starred', maxItems: 10, hideWhenEmpty: true });
    expect(sectionPreviewSize(sections()[0])).toBe(10);
    // Each one reached the list, at once.
    expect(store.reloadInboxSettings).toHaveBeenCalledTimes(3);
  });

  // Breaks: a section with no number of its own shows 25 in the list and says
  // "No limit" here.
  it('shows the number the list really uses', () => {
    const view = mount({ inboxType: 'unread_first', inboxSections: [] });
    openOptions(view, 0);
    expect(sections()[0]!.maxItems).toBe(0);
    expect(field(view, 'Show up to').value).toBe(String(sectionPreviewSize(sections()[0])));
    expect(view.container.textContent).not.toContain('No limit');
  });

  // Breaks: the Options menu lies over the page until its own button is found again, or
  // the button that should close it opens it once more.
  it('closes Options for a click beside it, for Escape and for its button, not for a choice in it', () => {
    const view = mount({ inboxType: 'unread_first', inboxSections: [] });
    const button = () => view.all('button').find((b) => b.textContent?.includes('Options'))!;
    const isOpen = () => { const shown = !!byText(view, 'label', 'Show up to'); expect(button().getAttribute('aria-expanded')).toBe(String(shown)); return shown; };
    const press = (on: Element) => { fire(on, 'mousedown'); toggle(on); };
    expect(isOpen()).toBe(false);
    for (const close of [
      () => fire(document.body, 'mousedown'),
      () => fire(document.body, 'keydown', { key: 'Escape' }),
      () => press(button()),
    ]) {
      press(button());
      expect(isOpen()).toBe(true);
      press(view.all('label').find((label) => label.textContent?.includes('Hide section when empty'))!);
      choose(field(view, 'Show up to'), '10');
      expect(isOpen()).toBe(true);
      close();
      expect(isOpen()).toBe(false);
    }
    // Each says which section it is about.
    expect(view.all('button').map((b) => b.getAttribute('aria-label')).filter(Boolean)).toEqual(['Options for Unread', 'Options for Everything else']);
  });

  // Breaks: a section that was added is not in the list, a removed one stays,
  // or the last section can be taken away and the inbox is empty.
  it('adds and removes sections, up to four', () => {
    const view = mount({ inboxType: 'unread_first', inboxSections: [] });
    toggle(byText(view, 'button', 'Add another section'));
    toggle(byText(view, 'button', 'Add another section'));
    expect(sections()).toHaveLength(4);
    expect(byText(view, 'button', 'Add another section')).toBeUndefined();
    openOptions(view, 0);
    toggle(byText(view, 'button', 'Remove section'));
    expect(sections()).toHaveLength(3);
    expect(sections().some((section) => section.filter === 'everything_else')).toBe(true);
    // The section everything else falls into cannot be removed: mail would be missing.
    openOptions(view, 0);
    expect(byText(view, 'button', 'Remove section')).toBeUndefined();
  });
});

describe('Importance markers', () => {
  // Breaks: the arrows stay in the list after they were turned off, until a restart.
  it('turns the arrows in the list off and on', () => {
    const view = mount();
    const option = (text: string) => view.all('label').find((label) => label.textContent?.includes(text))!.querySelector('input')!;
    toggle(option('No markers'));
    expect(loadInboxSettings().showImportanceMarkers).toBe(false);
    toggle(option('Show markers'));
    expect(loadInboxSettings().showImportanceMarkers).toBe(true);
    expect(store.reloadInboxSettings).toHaveBeenCalledTimes(2);
  });
});
