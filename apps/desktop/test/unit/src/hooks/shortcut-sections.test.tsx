// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Which keys work on which screen, and whose key it is when a dialog, a menu
// or a composer is up.
//
// What breaks if this file goes red: Mail stays loaded behind every other
// screen, with its email still selected. A key armed on the wrong screen
// deletes, archives or answers a mail the user cannot see.

const h = vi.hoisted(() => ({ state: {} as Record<string, any> }));
vi.mock('../../../../src/store/email-store', () => ({ useEmailStore: { getState: () => h.state } }));
vi.mock('../../../../src/store/confirm-service', () => ({ requestConfirm: vi.fn(async () => true) }));

import { APP_SECTIONS, type AppSection } from '../../../../src/components/app-sections';
import { AssistantWorkspace } from '../../../../src/components/assistant/AssistantWorkspace';
import type { InboxAssistantViewState } from '../../../../src/components/assistant/InboxAssistant';
import { Calendar } from '../../../../src/components/calendar/Calendar';
import { ConfirmDialogView } from '../../../../src/components/ConfirmDialog';
import { ShortcutsHelpModal } from '../../../../src/components/ShortcutsHelpModal';
import { DEFAULT_GOTO_SHORTCUTS, DEFAULT_SHORTCUTS, type ShortcutAction } from '../../../../src/config/keyboard-shortcuts';
import { useAssistantShortcutGate } from '../../../../src/hooks/useAssistantShortcutGate';
import { NOTHING_TO_UNDO, useKeyboardShortcuts } from '../../../../src/hooks/useKeyboardShortcuts';
import { toldInNotices } from '../../../helpers/action-notices';
import { act, cleanup, render, settle } from '../../../helpers/render';

const goTo = vi.fn();
const focusSearch = vi.fn();
const inlineReply = vi.fn();

function Shell({ section, source = null, children }: { section: AppSection; source?: object | null; children?: React.ReactNode }) {
  const { setAssistantFocused: _unused, ...shortcuts } = useAssistantShortcutGate({ onboarding: false, section, source });
  useKeyboardShortcuts({ setActiveSection: goTo, focusSearch, ...shortcuts });
  return <>{children}</>;
}

function press(key: string, target: EventTarget = document.body, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
}

/** Every key of every action except those that only open something, and undo: its notice shows in every section. */
const EVERYWHERE: ReadonlySet<ShortcutAction> = new Set<ShortcutAction>(['SHORTCUTS_HELP', 'COMPOSE', 'UNDO_DELETE']);
const mailKeys = DEFAULT_SHORTCUTS.filter(s => !EVERYWHERE.has(s.action)).flatMap(s => s.keys.map(key => ({ key, shiftKey: !!s.shift })));

/** Store calls that change mail, move the selection or leave the open email. */
const TOUCHES_MAIL = ['archiveEmail', 'deleteEmail', 'moveToSpam', 'bulkRemoveEmails', 'bulkMarkRead', 'bulkMarkStarred', 'markImportant',
  'selectEmail', 'clearSelectedEmail', 'clearSearch', 'undoDelete', 'undoSend'];
const mailTouched = () => TOUCHES_MAIL.filter(name => h.state[name].mock.calls.length > 0);

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  const open = { id: 'open-email', accountId: 'account', tags: '|INBOX|', date: 100 };
  h.state = {
    selectedEmailId: 'open-email', highlightedEmailId: 'open-email', threadAccountId: 'account', threadEmails: [open],
    emails: [open], searchResults: [], searchQuery: '', compose: { isOpen: false }, pendingDeletes: [{ emailId: 'gone' }], pendingSend: null,
    folders: [{ id: 'f-inbox', path: 'INBOX', name: 'INBOX' }, { id: 'f-drafts', path: 'Drafts', name: 'Drafts' }],
    selectedFolderId: 'f-inbox', selectedVirtualFolder: null,
    getNavigationThreads: vi.fn(() => [{ threadId: 'open-thread', emails: [open], latestEmail: open }]),
    usesSectionNav: () => false, openCompose: vi.fn(), closeCompose: vi.fn(), selectFolder: vi.fn(),
    ...Object.fromEntries(TOUCHES_MAIL.map(name => [name, vi.fn()])),
  };
  document.addEventListener('sarvinbox:inline-reply', inlineReply);
  document.addEventListener('sarvinbox:inline-forward', inlineReply);
});
afterEach(() => {
  cleanup();
  document.querySelectorAll('[data-test-overlay]').forEach(el => el.remove());
  document.removeEventListener('sarvinbox:inline-reply', inlineReply);
  document.removeEventListener('sarvinbox:inline-forward', inlineReply);
  vi.useRealTimers();
});

const SECTIONS_WITHOUT_MAIL = APP_SECTIONS.filter(section => section !== 'mail' && section !== 'assistant');

describe('keys per section', () => {
  // THE regression: d in Calendar opened the Day view AND deleted the mail left
  // open in Mail; r in Contacts opened a reply nobody could see.
  it.each(SECTIONS_WITHOUT_MAIL)('%s: no mail key runs, and ?, c and "g then ..." still work', async (section) => {
    vi.useFakeTimers();
    const help = vi.fn();
    document.addEventListener('sarvinbox:shortcuts-help', help);
    render(<Shell section={section} />);
    for (const { key, shiftKey } of mailKeys) press(key, document.body, { shiftKey });
    for (const { keys } of DEFAULT_GOTO_SHORTCUTS) press(keys[0]);
    act(() => { vi.advanceTimersByTime(2000); });
    expect(mailTouched()).toEqual([]);
    expect(inlineReply).not.toHaveBeenCalled();
    expect(focusSearch).not.toHaveBeenCalled();
    expect(goTo).not.toHaveBeenCalled();
    expect(h.state.openCompose).not.toHaveBeenCalled();

    press('?', document.body, { shiftKey: true });
    expect(help).toHaveBeenCalledOnce();
    press('c');
    expect(h.state.openCompose).toHaveBeenCalledExactlyOnceWith('new');
    press('g'); press('d');
    expect(goTo).toHaveBeenCalledExactlyOnceWith('mail');
    expect(h.state.selectFolder).toHaveBeenCalledExactlyOnceWith('f-drafts');
    document.removeEventListener('sarvinbox:shortcuts-help', help);
  });

  // Breaks: the keys stop working where they belong.
  it('mail: d deletes the open email, e archives it and r answers it', () => {
    vi.useFakeTimers();
    render(<Shell section="mail" />);
    press('d');
    expect(h.state.deleteEmail).toHaveBeenCalledExactlyOnceWith('open-email');
    press('e');
    expect(h.state.archiveEmail).toHaveBeenCalledExactlyOnceWith('open-email');
    press('r');
    act(() => { vi.advanceTimersByTime(100); });
    expect(inlineReply).toHaveBeenCalledOnce();
  });

  // THE regression: the notice says 'Press "u" to undo' in every section, and u did
  // nothing in Calendar: mail the user tried to hold back was sent.
  it.each(['calendar', 'contacts', 'settings'] as const)('%s: u takes back the last send or delete', (section) => {
    render(<Shell section={section} />);
    h.state.pendingSend = { undoOrder: 2 };
    h.state.pendingDeletes = [{ emailId: 'gone', undoOrder: 1 }];
    press('u');
    expect(mailTouched()).toEqual(['undoSend']);
    h.state.pendingSend = null;
    press('u');
    expect(h.state.undoDelete).toHaveBeenCalledOnce();
    expect(h.state.undoSend).toHaveBeenCalledOnce();
  });

  // Breaks: a question typed at the Inbox Agent after its field lost the focus
  // takes back a send. There the Undo button of the notice is the way.
  it('assistant: a u typed at the chat undoes nothing', () => {
    render(<Shell section="assistant" />);
    h.state.pendingSend = { undoOrder: 2 };
    press('u');
    expect(mailTouched()).toEqual([]);
  });

  // Breaks: "u" right after a delete stops the message sent just before it, which then never
  // leaves, and the mail stays deleted: the send always won.
  it('mail: u takes back what was done last, a send or a delete', () => {
    render(<Shell section="mail" />);
    const undone = () => [h.state.undoSend.mock.calls.length, h.state.undoDelete.mock.calls.length];
    h.state.pendingSend = { undoOrder: 1 };
    h.state.pendingDeletes = [{ emailId: 'gone', undoOrder: 2 }];
    press('u');
    expect(undone()).toEqual([0, 1]);
    h.state.pendingDeletes = [];
    press('u');
    expect(undone()).toEqual([1, 1]);
    h.state.pendingDeletes = [{ emailId: 'gone', undoOrder: 0 }];
    press('u');
    expect(undone()).toEqual([2, 1]);
    h.state.pendingSend = null; h.state.pendingDeletes = [];
    press('u');
    expect(undone()).toEqual([2, 1]);
  });

  // Breaks: d typed at the chat deletes the last open mail, or a cited email
  // opened beside the chat cannot be handled by keyboard.
  it('assistant: nothing without a cited email; its own keys with one', () => {
    const view = render(<Shell section="assistant" />);
    for (const { key, shiftKey } of mailKeys) press(key, document.body, { shiftKey });
    expect(mailTouched()).toEqual([]);
    view.rerender(<Shell section="assistant" source={{ emailId: 'open-email' }} />);
    press('d');
    expect(h.state.deleteEmail).toHaveBeenCalledExactlyOnceWith('open-email');
  });

  // THE regression: r answered everyone, whatever "Default reply behavior" said.
  // Breaks also: a new choice counts only after a restart, or not for a mail
  // opened beside the Inbox Agent; or a and 1 follow the setting too.
  it.each(['mail', 'assistant'] as const)('%s: r answers whom the setting says, at every press; a and 1 never change', (section) => {
    vi.useFakeTimers();
    render(<Shell section={section} source={{ emailId: 'open-email' }} />);
    const answers = (key: string) => {
      inlineReply.mockClear();
      press(key);
      act(() => { vi.advanceTimersByTime(100); });
      return inlineReply.mock.calls.map(([event]) => event.detail.mode);
    };
    expect(answers('r')).toEqual(['reply']);
    for (const [choice, mode] of [['replyAll', 'replyAll'], ['reply', 'reply'], ['Reply all?', 'reply']] as const) {
      localStorage.setItem('sarvinbox-settings', JSON.stringify({ defaultReplyBehavior: choice }));
      expect(answers('r')).toEqual([mode]);
      expect(answers('a')).toEqual(['replyAll']);
      expect(answers('1')).toEqual(['reply']);
    }
  });

  // Breaks: r in a conversation whose saved answer is on screen drops the people
  // it is addressed to, or a and 1 no longer choose who gets it.
  it('only r goes on writing the answer on screen', () => {
    vi.useFakeTimers();
    render(<Shell section="mail" />);
    for (const key of ['r', 'a', '1']) press(key);
    act(() => { vi.advanceTimersByTime(100); });
    expect(inlineReply.mock.calls.map(([event]) => event.detail.goesOnWriting)).toEqual([true, false, false]);
  });

  // Breaks: Escape in Settings or Contacts throws the user into the Inbox.
  it('Escape goes to the Inbox in Mail only', () => {
    h.state.selectedEmailId = null;
    const view = render(<Shell section="contacts" />);
    press('Escape');
    expect(goTo).not.toHaveBeenCalled();
    view.rerender(<Shell section="mail" />);
    press('Escape');
    expect(h.state.selectFolder).toHaveBeenCalledExactlyOnceWith('f-inbox');
  });
});

describe('Calendar with an email still open in Mail', () => {
  const calendar = { id: 'c', name: 'Home', color: '#000000', provider: 'local', visible: true, blocksAvailability: true, isDefault: true };
  const preferences = { timeZone: 'UTC', workingDays: [1], workingStart: '09:00', workingEnd: '17:00', durationMinutes: 30, bufferBeforeMinutes: 0, bufferAfterMinutes: 0, minimumNoticeMinutes: 60, slotIntervalMinutes: 15 };
  const viewName = () => document.querySelector('[aria-label="Calendar view"] [aria-pressed="true"]')?.textContent;
  beforeEach(() => {
    Object.assign(window, { electronAPI: { calendar: {
      snapshot: async () => ({ success: true, data: { calendars: [calendar], preferences, occurrences: [] } }), onChanged: () => () => {}, onOpenEvent: () => () => {},
    } } });
  });

  // Breaks: d in Calendar deletes mail instead of only opening the Day view.
  it('d opens the Day view and leaves the mail alone', async () => {
    render(<Shell section="calendar"><Calendar /></Shell>); await settle(); await settle();
    expect(viewName()).not.toBe('Day');
    press('d'); await settle();
    expect(viewName()).toBe('Day');
    expect(mailTouched()).toEqual([]);
  });

  // Breaks: "g then d" goes to Drafts and silently switches Calendar to Day too.
  it('"g then d" goes to Drafts without changing the calendar view', async () => {
    render(<Shell section="calendar"><Calendar /></Shell>); await settle(); await settle();
    const before = viewName();
    press('g'); press('d'); await settle();
    expect(h.state.selectFolder).toHaveBeenCalledExactlyOnceWith('f-drafts');
    expect(viewName()).toBe(before);
  });
});

describe('"g then ..."', () => {
  // Breaks: "g then e", a slip of the finger, archives the open email.
  it('swallows a second key that is not a place, once', () => {
    render(<Shell section="mail" />);
    press('g');
    expect(press('e').defaultPrevented).toBe(true);
    expect(h.state.archiveEmail).not.toHaveBeenCalled();
    press('e');
    expect(h.state.archiveEmail).toHaveBeenCalledOnce();
  });

  // Breaks: a go-to key the user set to a capital can never be reached, because
  // pressing Shift for it ended the sequence.
  it('waits through Shift for a key set to a capital letter', () => {
    localStorage.setItem('sarvinbox-keyboard-shortcuts', JSON.stringify({ goto: { drafts: ['D'] } }));
    render(<Shell section="settings" />);
    press('g'); press('Shift', document.body, { shiftKey: true }); press('D', document.body, { shiftKey: true });
    expect(h.state.selectFolder).toHaveBeenCalledExactlyOnceWith('f-drafts');
  });

  // Breaks: a letter pressed long after g still jumps away.
  it('gives up after a second', () => {
    vi.useFakeTimers();
    render(<Shell section="mail" />);
    press('g');
    act(() => { vi.advanceTimersByTime(1001); });
    press('d');
    expect(h.state.selectFolder).not.toHaveBeenCalled();
    expect(h.state.deleteEmail).toHaveBeenCalledOnce();
  });

  // Breaks: "g", then a click into a field, then typing "s" leaves the screen.
  it('is over once the next key is typed into a field or belongs to a dialog', () => {
    render(<Shell section="settings"><input aria-label="Name" /></Shell>);
    press('g');
    expect(press('s', document.querySelector('input')!).defaultPrevented).toBe(false);
    expect(goTo).not.toHaveBeenCalled();
    press('s');
    expect(goTo).not.toHaveBeenCalled();
  });
});

describe('"g then ..." across a change', () => {
  // THE regression: g, a click on Calendar, and a minute later d for the Day
  // view threw the user back into Mail, because g was still waiting.
  it.each([['by a click', true], ['some other way', false]])('is over a second later when the section changed %s', (_how, clicked) => {
    vi.useFakeTimers();
    const view = render(<Shell section="mail" />);
    press('g');
    if (clicked) act(() => { document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); });
    view.rerender(<Shell section="calendar" />);
    act(() => { vi.advanceTimersByTime(clicked ? 0 : 1001); });
    expect(press('d').defaultPrevented).toBe(false);
    expect(goTo).not.toHaveBeenCalled();
    expect(mailTouched()).toEqual([]);
  });

  // Breaks: the screen draws itself again between the two keys (new mail came
  // in), and the d of "g then d" deletes the open email instead.
  it('survives a new drawing of the same screen', () => {
    function Unsteady({ round }: { round: number }) {
      useKeyboardShortcuts({ setActiveSection: section => goTo(section), focusSearch: () => focusSearch(round) });
      return null;
    }
    const view = render(<Unsteady round={1} />);
    press('g');
    view.rerender(<Unsteady round={2} />);
    press('d');
    expect(h.state.selectFolder).toHaveBeenCalledExactlyOnceWith('f-drafts');
    expect(mailTouched()).toEqual([]);
  });

  // Breaks: the wait of a closed window writes to the log after it is gone.
  it('leaves no timer behind', () => {
    vi.useFakeTimers();
    const view = render(<Shell section="mail" />);
    press('g');
    expect(vi.getTimerCount()).toBe(1);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a key held down', () => {
  // THE regression: after a removal the next conversation is under the highlight
  // or open, so what a held key sends acted on mail nobody chose.
  it('does nothing after its first press, for every key but those that scroll', () => {
    render(<Shell section="mail" />);
    for (const { key, shiftKey } of mailKeys) press(key, document.body, { shiftKey, repeat: true });
    for (const { keys } of DEFAULT_GOTO_SHORTCUTS) press(keys[0], document.body, { repeat: true });
    for (const key of ['c', '?', 'u']) press(key, document.body, { shiftKey: key === '?', repeat: true });
    expect(mailTouched()).toEqual([]);
    expect(goTo).not.toHaveBeenCalled();
    expect(focusSearch).not.toHaveBeenCalled();
    expect(inlineReply).not.toHaveBeenCalled();
    expect(h.state.openCompose).not.toHaveBeenCalled();
  });

  // Breaks: the d of "g then d" held a moment too long opens Drafts and deletes
  // the draft that is highlighted there.
  it('"g then d" opens Drafts once, however long either key is held', () => {
    render(<Shell section="mail" />);
    press('g'); press('g', document.body, { repeat: true });
    press('d');
    for (let i = 0; i < 4; i++) press('d', document.body, { repeat: true });
    expect(h.state.selectFolder).toHaveBeenCalledExactlyOnceWith('f-drafts');
    expect(mailTouched()).toEqual([]);
  });

  // Breaks: holding j in a long email scrolls one step and stops.
  it('j and k keep scrolling the open email', () => {
    render(<Shell section="mail"><div data-email-detail-scroll="" /></Shell>);
    const pane = document.querySelector('[data-email-detail-scroll]')!;
    const scrollBy = vi.fn();
    Object.assign(pane, { scrollBy });
    press('j');
    for (let i = 0; i < 3; i++) press('j', document.body, { repeat: true });
    expect(scrollBy).toHaveBeenCalledTimes(4);
  });

  // Breaks: Enter held on the reader's Archive button presses it for every
  // conversation that opens under it. Elsewhere it is the screen's own key.
  it('Enter presses a focused button once', () => {
    const view = render(<Shell section="mail" />);
    const archive = overlay('<button>Archive</button>').querySelector('button')!;
    expect(press('Enter', archive).defaultPrevented).toBe(false);
    expect(press('Enter', archive, { repeat: true }).defaultPrevented).toBe(true);
    view.rerender(<Shell section="contacts" />);
    expect(press('Enter', archive, { repeat: true }).defaultPrevented).toBe(false);
  });
});

/** Put markup on the page that is not part of the tested component. */
function overlay(html: string, parent: Element = document.body): HTMLElement {
  const host = document.createElement('div');
  host.setAttribute('data-test-overlay', '');
  host.innerHTML = html;
  parent.appendChild(host);
  return host;
}
const DESTRUCTIVE = ['d', 'Backspace', 'Delete', '#', 'e', '!', 's', 'r', 'Escape'];

describe('keys while something else is on screen', () => {
  // Breaks: a letter pressed at a question ("Delete 30 emails?") also acts on
  // the mail behind it.
  it.each([
    ['a dialog marked aria-modal', '<div role="dialog" aria-modal="true"><p>Sure?</p></div>'],
    ['an older dialog that only covers the window', '<div class="fixed inset-0 bg-black/50"><p>Original</p></div>'],
    // Advanced search, Snooze and Categories: the focus stays on the page or on
    // the button that opened them, so e archived the mail under the popup.
    ['an open popup that has not taken the focus', '<div role="dialog" aria-label="Snooze until"><button>Tomorrow</button></div>'],
    ['an open menu that has not taken the focus', '<div role="menu"><button role="menuitem">Read</button></div>'],
    ['a warning', '<div role="alertdialog"><p>Not scanned</p></div>'],
  ])('no mail key runs behind %s', (_name, html) => {
    render(<Shell section="mail" />);
    const host = overlay(html);
    for (const key of [...DESTRUCTIVE, 'c', 'g', 'i']) press(key);
    expect(mailTouched()).toEqual([]);
    expect(h.state.openCompose).not.toHaveBeenCalled();
    expect(goTo).not.toHaveBeenCalled();
    host.remove();
    press('d');
    expect(h.state.deleteEmail).toHaveBeenCalledOnce();
  });

  // Breaks: under a question or a menu u does nothing, while the notice above it
  // still says to press it. With nothing to take back the key stays the dialog's.
  it('u undoes from under a dialog or a menu, also with the focus in it', () => {
    render(<Shell section="mail" />);
    const host = overlay('<div role="dialog" aria-modal="true"><div role="menu"><button>Copy</button></div></div>');
    const inside = host.querySelector('button')!;
    press('u');
    press('u', inside);
    expect(h.state.undoDelete).toHaveBeenCalledTimes(2);
    h.state.pendingDeletes = [];
    expect(press('u', inside).defaultPrevented).toBe(false);
    expect(mailTouched()).toEqual(['undoDelete']);
  });

  // Breaks: a u meant for nothing takes back a send while "Send without the file?"
  // is on screen, and the message comes back under its own question. The key is
  // the question's until it is answered, and undoes again after that.
  it('u waits until a question is answered', async () => {
    const answers = { onConfirm: vi.fn(), onCancel: vi.fn(), onSecondary: vi.fn() };
    const app = (asks: boolean) => <Shell section="mail">{asks && <ConfirmDialogView message="Send without the file?" {...answers} />}</Shell>;
    const view = render(app(true));
    await settle();
    expect(document.activeElement?.closest('[role="dialog"]')).not.toBeNull();
    press('u', document.activeElement!);
    press('u');
    expect(mailTouched()).toEqual([]);
    for (const answer of Object.values(answers)) expect(answer).not.toHaveBeenCalled();
    view.rerender(app(false));
    press('u');
    expect(mailTouched()).toEqual(['undoDelete']);
  });

  // Breaks (MAIL-03): after a selection was deleted, "Press u to undo" is a key that does nothing, and
  // nobody knows where the mail is. Or the notice comes while a question or a field has the key.
  it('u says so when there is nothing to undo, and only to the mail screen', async () => {
    const told = await toldInNotices();
    h.state.pendingDeletes = [];
    const view = render(<Shell section="mail" />);
    press('u');
    expect(told.mock.calls).toEqual([[NOTHING_TO_UNDO]]);
    expect(mailTouched()).toEqual([]);

    const overlay = document.body.appendChild(document.createElement('div'));
    overlay.dataset.testOverlay = '';
    overlay.innerHTML = '<input />';
    press('u', overlay.querySelector('input')!);
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    press('u', overlay);
    overlay.remove();
    cleanup();
    render(<><Shell section="mail" /><ConfirmDialogView title="Delete?" message="" onConfirm={() => {}} onCancel={() => {}} /></>);
    press('u');
    cleanup();
    render(<Shell section="calendar" />);
    press('u');
    expect(told).toHaveBeenCalledOnce();
    view.unmount();
  });

  // Breaks: a u typed into a dialog's field or into a message being written takes
  // back a send or a delete.
  it('u typed into a field or in a composer is text', () => {
    render(<Shell section="calendar" />);
    const host = overlay('<div role="dialog"><input aria-label="Title"></div><div id="inline-reply-compose"><button>Attach</button></div>');
    press('u', host.querySelector('input')!);
    press('u', host.querySelector('button')!);
    act(() => { host.querySelector('button')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); });
    press('u', host);
    expect(mailTouched()).toEqual([]);
  });

  // Breaks: Escape pressed to close a menu, dialog or composer also closes the
  // email, or jumps to the Inbox.
  it('a key another handler already used does nothing more', () => {
    render(<Shell section="mail"><div onKeyDown={e => e.preventDefault()}><span id="used">x</span></div></Shell>);
    press('Escape', document.getElementById('used')!);
    press('d', document.getElementById('used')!);
    expect(mailTouched()).toEqual([]);
  });

  it.each([
    ['a menu', '<div role="menu"><button>Copy</button></div>'],
    ['a dialog beside the mail', '<div role="dialog"><button>OK</button></div>'],
    ['the inline reply', '<div id="inline-reply-compose"><button>Attach</button></div>'],
    ['the inline forward', '<div id="inline-forward-compose"><button>Attach</button></div>'],
    ['a floating window', '<div class="fixed bottom-0"><button>Restore</button></div>'],
  ])('keys pressed inside %s stay there', (_name, html) => {
    render(<Shell section="mail" />);
    const host = overlay(html);
    for (const key of DESTRUCTIVE) press(key, host.querySelector('button')!);
    expect(mailTouched()).toEqual([]);
  });

  // Breaks: a letter pressed on a row of the folder or label picker, which is
  // drawn outside the app's root, deletes the open mail.
  it('keys pressed in a picker drawn outside the app stay there', () => {
    const root = document.createElement('div');
    root.id = 'root';
    root.innerHTML = '<div tabindex="-1" id="row">row</div>';
    document.body.appendChild(root);
    try {
      render(<Shell section="mail" />);
      const host = overlay('<div><button>Work</button></div>');
      for (const key of DESTRUCTIVE) press(key, host.querySelector('button')!);
      expect(mailTouched()).toEqual([]);
      press('d', document.getElementById('row')!);
      expect(h.state.deleteEmail).toHaveBeenCalledOnce();
    } finally { root.remove(); }
  });

  // Breaks: Escape in a text field (renaming a label) closes the open email.
  it('Escape typed into a field does not touch the mail', () => {
    render(<Shell section="mail"><input aria-label="Rename label" /></Shell>);
    press('Escape', document.querySelector('input')!);
    expect(mailTouched()).toEqual([]);
    expect(goTo).not.toHaveBeenCalled();
  });

  // Breaks: Escape throws away the text in an open compose window without asking.
  it('never closes a composer itself', () => {
    h.state.compose = { isOpen: true };
    render(<Shell section="mail" />);
    press('Escape');
    expect(h.state.closeCompose).not.toHaveBeenCalled();
  });
});

describe('after a click on the empty space of a composer', () => {
  const click = (el: Element) => act(() => { el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); });

  // Breaks: the focus falls back to the page, and the words typed next run as
  // mail commands on the conversation being answered.
  it.each([
    ['the inline reply', '<div id="inline-reply-compose"><p>To: Ada</p></div>'],
    ['the compose window', '<div class="fixed bottom-0"><p>New message</p><input data-compose-subject="true"></div>'],
  ])('keys still belong to %s until the user clicks elsewhere', (_name, html) => {
    render(<Shell section="mail"><div id="mail-row">row</div></Shell>);
    const host = overlay(html);
    click(host.querySelector('p')!);
    for (const key of DESTRUCTIVE) press(key);
    expect(mailTouched()).toEqual([]);
    click(document.getElementById('mail-row')!);
    press('d');
    expect(h.state.deleteEmail).toHaveBeenCalledOnce();
  });

  // Breaks: Mail's keys stay dead after a composer is closed or minimized.
  it('gives the keys back once the composer is closed or minimized', () => {
    render(<Shell section="mail" />);
    const reply = overlay('<div id="inline-reply-compose"><p>To: Ada</p></div>');
    click(reply.querySelector('p')!);
    reply.remove();
    press('d');
    expect(h.state.deleteEmail).toHaveBeenCalledTimes(1);
    const popup = overlay('<div class="fixed"><p>New message</p><input data-compose-subject="true"></div>');
    click(popup.querySelector('p')!);
    popup.querySelector('input')!.remove(); // the title bar alone is left
    press('d');
    expect(h.state.deleteEmail).toHaveBeenCalledTimes(2);
  });
});

describe('Enter on a focused control', () => {
  beforeEach(() => { h.state.selectedEmailId = null; });

  // Breaks: Enter on Compose (or a row's star) presses it AND opens the
  // highlighted conversation, which marks it read.
  it.each([
    ['a button', '<button>Compose</button>'],
    ['a link', '<a href="#x">Help</a>'],
    ['a summary', '<details><summary>More</summary></details>'],
    ['an element acting as a button', '<div role="button" tabindex="0">Inbox</div>'],
    ['an icon inside a button', '<button><svg><path></path></svg></button>'],
  ])('%s does not open the conversation', (_name, html) => {
    render(<Shell section="mail" />);
    const host = overlay(html);
    const control = host.querySelector('path, summary, button, a, [role="button"]')!;
    expect(press('Enter', control).defaultPrevented).toBe(false);
    expect(h.state.selectEmail).not.toHaveBeenCalled();
    press('o', control); // a letter does nothing to a button, so it still opens
    expect(h.state.selectEmail).toHaveBeenCalledOnce();
  });

  it('opens the highlighted conversation anywhere else', () => {
    render(<Shell section="mail"><div id="plain">list</div></Shell>);
    press('Enter', document.getElementById('plain')!);
    expect(h.state.selectEmail).toHaveBeenCalledExactlyOnceWith('open-email');
  });
});

describe('the keyboard shortcuts window', () => {
  // Breaks: a screen reader does not announce it, and mail keys pressed while
  // reading the list act on the mail behind it.
  it('is a modal dialog with a name, and holds the mail keys while it is open', () => {
    render(<Shell section="mail"><ShortcutsHelpModal /></Shell>);
    press('?', document.body, { shiftKey: true });
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(dialog.getAttribute('aria-labelledby')!)?.textContent).toBe('Keyboard Shortcuts');
    for (const key of ['d', 'e', 'r', 'g', 'i']) press(key);
    expect(mailTouched()).toEqual([]);
    press('Escape');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(mailTouched()).toEqual([]);
  });
});

describe('the Inbox Agent panel over Mail', () => {
  const work: InboxAssistantViewState = { chatId: 'chat', title: 'Chat', requestId: 'r1', running: true, status: 'Reading' };
  let report: (state: InboxAssistantViewState) => void = () => {};

  function Over({ section }: { section: AppSection }) {
    const { setAssistantFocused, ...shortcuts } = useAssistantShortcutGate({ onboarding: false, section, source: null });
    useKeyboardShortcuts({ setActiveSection: goTo, focusSearch, ...shortcuts });
    return <AssistantWorkspace section={section} onOpenInbox={() => {}} onOpenAssistant={() => {}} onFocusChange={setAssistantFocused}
      renderAssistant={({ onStateChange }) => { report = onStateChange; return <input aria-label="Message" />; }}><p>Mail</p></AssistantWorkspace>;
  }

  // Breaks: the answer comes while the user types the next question in the panel, the panel
  // goes with the cursor, and the letters that follow archive, delete, star or answer the
  // open mail.
  it('stays under the cursor when the answer comes, and no letter of the next question reaches the mail', async () => {
    const view = render(<Over section="assistant" />); await settle();
    act(() => report(work));
    view.rerender(<Over section="mail" />); await settle();
    const box = () => view.byLabel('Message') as HTMLInputElement;
    act(() => { box().focus(); });
    const type = (text: string) => { for (const key of text) press(key, document.activeElement!); };
    type('did');
    act(() => report({ ...work, running: false, requestId: null, status: 'Ready' })); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('pip');
    expect(document.activeElement).toBe(box());
    type(' he reply, because she asked');
    // A control that goes away under the cursor leaves it on the page: still the user's question.
    act(() => { box().blur(); });
    type('de#sra');
    expect(mailTouched()).toEqual([]);
    expect(inlineReply).not.toHaveBeenCalled();
    // Closed by the user, the keys are Mail's again.
    act(() => { (view.byLabel('Hide AI view') as HTMLElement).click(); }); await settle();
    press('e');
    expect(mailTouched()).toContain('archiveEmail');
  });
});
