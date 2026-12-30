// @vitest-environment happy-dom
// The To/Cc/Bcc box. If these fail, a mail goes to a person the user never
// chose, or a contact cannot be found by their full name.
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/components/Avatar', () => ({ Avatar: () => null }));

import { EmailInput } from '../../../../src/components/EmailInput';
import { act, cleanup, fire, mouseOver, render, settle, typeInto } from '../../../helpers/render';

type Contact = { id: string; email: string; name: string | null; displayName: string | null };
const contact = (email: string, name: string | null = null): Contact => ({ id: email, email, name, displayName: null });

const list = vi.fn();
const answer = (...contacts: Contact[]) => ({ success: true, data: { contacts } });
const tabOut = vi.fn();
let value = '';
let pending = '';

function Field() {
  const [current, setCurrent] = useState('');
  value = current;
  return <EmailInput value={current} onChange={setCurrent} onTabOut={tabOut} onPendingChange={(text) => { pending = text; }} />;
}

const open = () => {
  const view = render(<Field />);
  const input = view.find('input') as HTMLInputElement;
  const type = async (text: string, wait = 200) => {
    typeInto(input, text);
    act(() => { vi.advanceTimersByTime(wait); });
    await settle();
  };
  const press = (key: string) => {
    let prevented = false;
    const seen = (e: Event) => { prevented = e.defaultPrevented; };
    window.addEventListener('keydown', seen);
    fire(input, 'keydown', { key });
    window.removeEventListener('keydown', seen);
    return prevented;
  };
  const paste = (text: string) => {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { getData: () => text } });
    act(() => { input.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  const rows = () => view.all('button').filter((b) => b.className.includes('w-full'));
  const highlighted = () => rows().findIndex((b) => b.className.split(/\s+/).includes('bg-accent'));
  return { view, input, type, press, paste, rows, highlighted };
};

beforeEach(() => {
  vi.useFakeTimers();
  list.mockReset().mockResolvedValue(answer());
  tabOut.mockReset();
  value = '';
  pending = '';
  window.electronAPI = { contacts: { list } } as unknown as typeof window.electronAPI;
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('a complete typed address', () => {
  // THE swap: bigjohn@gmail.com contains "john@gmail.com", was preselected, and got the mail.
  it.each(['Enter', 'Tab'])('is used as typed on %s, whatever the suggestions show', async (key) => {
    list.mockResolvedValue(answer(contact('bigjohn@gmail.com', 'Big John')));
    const { type, press, rows, highlighted } = open();
    await type('john@gmail.com');
    expect(rows()).toHaveLength(1);
    // What is highlighted is what Enter does: nobody.
    expect(highlighted()).toBe(-1);
    expect(press(key)).toBe(true);
    expect(value).toBe('john@gmail.com');
    expect(rows()).toHaveLength(0);
  });

  // A pointer that rests where the list opens, or passes over it, is no choice.
  it('is not replaced by the row under the pointer', async () => {
    list.mockResolvedValue(answer(contact('bigjohn@gmail.com')));
    const { type, press, rows, highlighted } = open();
    await type('john@gmail.com');
    mouseOver(rows()[0]!, 0);
    expect(highlighted()).toBe(-1);
    press('ArrowDown');
    mouseOver(rows()[0]!);
    press('Enter');
    expect(value).toBe('john@gmail.com');
  });

  // Choosing a person with the arrow keys is a choice, and stays one.
  it('gives way to a row chosen with the arrow keys', async () => {
    list.mockResolvedValue(answer(contact('bigjohn@gmail.com', 'big john'), contact('littlejohn@gmail.com')));
    const { type, press, highlighted } = open();
    await type('john@gmail.com');
    press('ArrowDown');
    expect(highlighted()).toBe(0);
    press('Enter');
    expect(value).toBe('Big John <bigjohn@gmail.com>');

    await type('john@gmail.com');
    press('ArrowUp'); // from "nobody" up to the last row
    press('Tab');
    expect(value).toBe('Big John <bigjohn@gmail.com>, littlejohn@gmail.com');
  });

  // Breaks: the arrow keys choose a person below the edge of the list, whom the
  // user cannot see; or the row that comes under a resting pointer takes over.
  it('brings a row reached with the arrow keys into view, and leaves the list alone for the pointer', async () => {
    list.mockResolvedValue(answer(contact('a@x.com'), contact('b@x.com'), contact('c@x.com')));
    const { view, type, press, rows, highlighted } = open();
    await type('x.com');
    const box = view.find('[role="listbox"]')!;
    Object.defineProperty(box, 'clientHeight', { value: 80 });
    rows().forEach((row, i) => Object.defineProperties(row, { offsetTop: { value: i * 50 }, offsetHeight: { value: 50 } }));
    mouseOver(rows()[2]!);
    expect(highlighted()).toBe(2);
    expect(box.scrollTop).toBe(0);
    press('ArrowUp');
    expect(box.scrollTop).toBe(20);
    mouseOver(rows()[0]!, 0);
    expect(highlighted()).toBe(1);
    // THE unseen person: the next answer highlights its first row, which was above the edge.
    await type('x.co');
    expect(highlighted()).toBe(0);
    expect(box.scrollTop).toBe(0);
  });

  // Breaks: somebody who is in the field already is offered, and gets a second chip.
  it('does not offer who is in the field already', async () => {
    list.mockResolvedValue(answer(contact('Ann@x.com', 'Ann'), contact('anna@x.com', 'Anna')));
    const { type, press, rows } = open();
    await type('ann');
    press('Enter');
    await type('ann');
    expect(rows().map((row) => row.textContent)).toEqual([expect.stringContaining('anna@x.com')]);
  });

  // Typing a known address in full must still show the person's name to them and to the reader.
  it('brings the name of its own contact', async () => {
    list.mockResolvedValue(answer(contact('bigjohn@gmail.com', 'Big John'), contact('John@gmail.com', 'john roe')));
    const { type, press, highlighted } = open();
    await type('john@gmail.com');
    expect(highlighted()).toBe(0);
    press('Enter');
    expect(value).toBe('John Roe <john@gmail.com>');
  });

  // "Dr. Raj Rao" could be chosen but not written to: the send was refused. The
  // field quotes such a name; the person on screen reads it without the quotes.
  it('keeps a contact whose name has a dot, and shows the name plainly', async () => {
    list.mockResolvedValue(answer(contact('raj@x.com', 'dr. raj rao')));
    const { view, type, press } = open();
    await type('raj@x.com');
    press('Enter');
    expect(value).toBe('"Dr. Raj Rao" <raj@x.com>');
    expect(view.container.textContent).toContain('Dr. Raj Rao');
    expect(view.container.textContent).not.toContain('"');
    // And it is still one person, who is not added twice.
    await type('RAJ@x.com');
    press('Enter');
    expect(value).toBe('"Dr. Raj Rao" <raj@x.com>');
  });

  // The commoner route to the swap: pause after "joh", type the rest fast, press Enter.
  it('is not replaced by a list that answers an earlier text', async () => {
    list.mockResolvedValue(answer(contact('johanna@x.com')));
    const { type, press } = open();
    await type('joh');
    await type('john@gmail.com', 50);
    press('Enter');
    expect(value).toBe('john@gmail.com');
  });

  // Commas, semicolons and spaces separate addresses, as before.
  it.each([',', ';', ' '])('is added on %j', async (key) => {
    const { type, press, input } = open();
    await type('john@gmail.com');
    expect(press(key)).toBe(true);
    expect(value).toBe('john@gmail.com');
    expect(input.value).toBe('');
  });

  // "Name <address>" is one person, spaces and all.
  it('may carry a name', async () => {
    const { type, press } = open();
    await type('Priya Rao <priya@x.com>');
    press('Enter');
    expect(value).toBe('Priya Rao <priya@x.com>');
  });

  // Two chips for one person send the mail twice on some servers.
  it('is added once', async () => {
    const { view, type, press, input } = open();
    await type('john@gmail.com');
    press('Enter');
    await type('John@Gmail.com');
    press('Enter');
    expect(value).toBe('john@gmail.com');
    expect(input.value).toBe('');
    expect(view.container.textContent).toContain('Email already added');
  });

  // THE extra recipient: an address still in the box is added a moment after the cursor leaves it, and that
  // brought back whoever had been removed (or left out by a change to Reply) in that moment.
  it('left in the box, brings nobody back who was removed meanwhile', async () => {
    const { view, input, type, paste } = open();
    act(() => { input.focus(); });
    paste('boss@x.example, kim@x.example');
    await type('tom@x.example');
    act(() => { input.blur(); vi.advanceTimersByTime(80); });
    fire(view.find('button[aria-label="Remove boss@x.example"]')!, 'click');
    act(() => { vi.advanceTimersByTime(100); });
    expect(value).toBe('kim@x.example, tom@x.example');
  });

  // Breaks: Tab adds the address and moves on, and a moment later the field complains that it is there already.
  it('finished with Tab, says nothing more about it', async () => {
    const { view, input, type, press } = open();
    act(() => { input.focus(); });
    tabOut.mockImplementation(() => input.blur());
    await type('tom@x.example');
    press('Tab');
    act(() => { vi.advanceTimersByTime(300); });
    expect(value).toBe('tom@x.example');
    expect(view.container.textContent).not.toContain('already added');
  });
});

describe('looking up a person', () => {
  // "Priya Rao" could not be typed: the space was swallowed and reported as an error.
  it('takes a space as part of the name', async () => {
    list.mockResolvedValue(answer(contact('priya@x.com', 'Priya Rao')));
    const { view, type, press } = open();
    await type('Priya');
    expect(press(' ')).toBe(false); // the browser types it
    await type('Priya Rao');
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ search: 'Priya Rao' }));
    expect(view.container.textContent).not.toContain('Invalid email');
    press('Enter');
    expect(value).toBe('Priya Rao <priya@x.com>');
  });

  // Breaks: "lukasz" and Enter picks an address that merely starts so, not Łukasz (audit CAL-D15).
  it('puts a name before an address, however its accents are typed', async () => {
    list.mockResolvedValue(answer(contact('lukasz-shop@x.example', 'Shop'), contact('lm@x.example', 'Łukasz Müller')));
    const { type, rows } = open();
    for (const typed of ['lukasz', 'ŁUKASZ', 'łukasz mull']) {
      await type(typed);
      expect(rows()[0]!.textContent).toContain('Łukasz Müller');
    }
  });

  // A space alone, or before the text, is nothing to add and nothing to look up.
  it('ignores a space in an empty box', async () => {
    const { press } = open();
    expect(press(' ')).toBe(true);
    expect(value).toBe('');
  });

  // Enter must not take the first person of the PREVIOUS text's list, nor call the name an error.
  it('waits for the list of the text on screen', async () => {
    list.mockResolvedValueOnce(answer(contact('johanna@x.com', 'Johanna')));
    list.mockResolvedValueOnce(answer(contact('john@x.com', 'John Smith')));
    const { view, type, press, highlighted } = open();
    await type('joh');
    await type('john sm', 50);
    press('ArrowDown'); // the old list does not answer this text
    expect(press('Enter')).toBe(true);
    expect(value).toBe('');
    expect(view.container.textContent).not.toContain('Invalid email');
    act(() => { vi.advanceTimersByTime(200); });
    await settle();
    expect(highlighted()).toBe(0);
    press('Enter');
    expect(value).toBe('John Smith <john@x.com>');
  });

  // THE regression: "neh", the list, then "a" and Tab at once left "neha" behind as
  // plain text, and the mail could not be sent until somebody looked at To again.
  it.each([
    ['Tab', 'neh', 'neha'], ['Enter', 'neh', 'neha'], ['Tab', 'sin', 'singh'], ['Tab', 'neha', 'neha s'], ['Tab', 'neha.s', 'neha.singh@bri'], ['Tab', 'jos', 'jose'],
  ])('a quick %s takes the person on screen while the name still fits (%s, %s)', async (key, first, then) => {
    list.mockResolvedValue(answer(first === 'jos' ? contact('jose@x.com', 'José Silva') : contact('neha.singh@bright.example', 'Neha Singh')));
    const { type, press } = open();
    await type(first);
    await type(then, 50);
    expect(press(key)).toBe(true);
    expect(value).toBe(first === 'jos' ? 'José Silva <jose@x.com>' : 'Neha Singh <neha.singh@bright.example>');
    expect(tabOut).not.toHaveBeenCalled();
  });

  // Breaks: a quick Tab adds somebody whose name does not fit any more, or moves on
  // and leaves the name behind. It waits for the list of that name, as Enter does.
  it('a quick Tab on a name that no longer fits stays, and takes the right person next', async () => {
    list.mockResolvedValueOnce(answer(contact('neha@x.com', 'Neha')));
    list.mockResolvedValueOnce(answer(contact('nexus@x.com', 'Nexus')));
    const { type, press, input } = open();
    await type('ne');
    await type('nex', 50);
    expect(press('Tab')).toBe(true);
    expect([value, input.value]).toEqual(['', 'nex']);
    expect(tabOut).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(200); });
    await settle();
    press('Tab');
    expect(value).toBe('Nexus <nexus@x.com>');
  });

  // Breaks: nobody has that name, and the cursor is stuck in To for good.
  it('says so when nobody is found after a quick Tab, and the next Tab moves on', async () => {
    list.mockResolvedValueOnce(answer(contact('neha@x.com', 'Neha')));
    const { view, type, press } = open();
    await type('ne');
    await type('nexx', 50);
    press('Tab');
    act(() => { vi.advanceTimersByTime(200); });
    await settle();
    expect(view.container.textContent).toContain('“nexx” is not an email address');
    press('Tab');
    expect(tabOut).toHaveBeenCalledOnce();
  });

  // THE regression (KEYS-R5): a name and Tab, quicker than the first list, left
  // the name behind as text and moved on, and the list then opened under To with
  // the cursor in the subject.
  it('a quick Tab waits for the first list too, and the next Tab takes the person', async () => {
    list.mockResolvedValueOnce(answer(contact('neha@x.com', 'Neha')));
    const { view, type, press, rows } = open();
    await type('neha', 50);
    expect(press('Tab')).toBe(true);
    expect(tabOut).not.toHaveBeenCalled();
    expect(view.container.textContent).not.toContain('is not an email address');
    act(() => { vi.advanceTimersByTime(200); });
    await settle();
    expect(rows()).toHaveLength(1);
    press('Tab');
    expect(value).toBe('Neha <neha@x.com>');
  });

  // Breaks: nobody has that name, or people cannot be looked up, and Tab does nothing for good.
  it.each<[string, () => Promise<unknown>]>([
    ['nobody is found', async () => answer()],
    ['the lookup fails', async () => { throw new Error('locked'); }],
  ])('a quick Tab before the first list is not the last word when %s', async (_what, lookup) => {
    list.mockImplementation(lookup);
    const { view, type, press } = open();
    await type('nexx', 50);
    press('Tab');
    act(() => { vi.advanceTimersByTime(200); });
    await settle();
    expect(view.container.textContent).toContain('“nexx” is not an email address');
    press('Tab');
    expect(tabOut).toHaveBeenCalledOnce();
  });

  // Breaks: an empty box, a letter alone or a whole address holds Tab back.
  it.each([['', ''], ['n', ''], ['tom@x.com', 'tom@x.com']])('Tab moves on at once with %j in the box', async (text, added) => {
    const { type, press } = open();
    if (text) await type(text, 0);
    press('Tab');
    expect(tabOut).toHaveBeenCalledOnce();
    expect(value).toBe(added);
  });

  // Breaks: the user clicked into the message, and a list opens over it. Back in
  // the box, the people found meanwhile are offered.
  it('a list found after the cursor left the box waits until it is back', async () => {
    list.mockResolvedValueOnce(answer(contact('neha@x.com', 'Neha')));
    const { input, type, rows } = open();
    act(() => { input.focus(); });
    await type('neha', 50);
    act(() => { input.blur(); vi.advanceTimersByTime(200); });
    await settle();
    expect(list).toHaveBeenCalledOnce();
    expect(rows()).toHaveLength(0);
    act(() => { input.focus(); });
    expect(rows()).toHaveLength(1);
  });

  // THE swap once more: a complete address typed fast must never become the longer one on screen.
  it('a quick Tab keeps a complete address as typed', async () => {
    list.mockResolvedValue(answer(contact('tom@nordwind.example', 'Tom')));
    const { type, press } = open();
    await type('tom@nordwind');
    await type('tom@nordwind.ex', 50);
    press('Tab');
    expect(value).toBe('tom@nordwind.ex');
    expect(tabOut).toHaveBeenCalledOnce();
  });

  // A late answer reopened the list over the emptied box; the next Tab added a stranger.
  it('drops an answer that arrives after the address was added', async () => {
    let late!: (value: unknown) => void;
    list.mockReturnValue(new Promise((resolve) => { late = resolve; }));
    const { type, press, rows } = open();
    await type('john@gmail.com');
    press('Enter');
    late(answer(contact('bigjohn@gmail.com')));
    await settle();
    expect(rows()).toHaveLength(0);
    press('Tab');
    expect(tabOut).toHaveBeenCalledTimes(1);
    expect(value).toBe('john@gmail.com');
  });

  // Answers can come back in the wrong order; the older one must not win.
  it('drops an older answer that arrives after a newer one', async () => {
    let first!: (value: unknown) => void;
    list.mockReturnValueOnce(new Promise((resolve) => { first = resolve; }));
    list.mockResolvedValueOnce(answer(contact('priya@x.com', 'Priya')));
    const { view, type } = open();
    await type('pr');
    await type('priya');
    first(answer(contact('prakash@x.com', 'Prakash')));
    await settle();
    expect(view.container.textContent).toContain('priya@x.com');
    expect(view.container.textContent).not.toContain('prakash@x.com');
  });

  // Contacts that cannot be read must not leave an old list open to pick from.
  it.each([
    ['fails', () => Promise.reject(new Error('locked'))],
    ['is refused', () => Promise.resolve({ success: false })],
  ])('closes the list when the lookup %s, and says so on Enter', async (_name, reply) => {
    list.mockResolvedValueOnce(answer(contact('johanna@x.com')));
    const { view, type, press, rows } = open();
    await type('joh');
    expect(rows()).toHaveLength(1);
    list.mockImplementation(reply);
    await type('john');
    expect(rows()).toHaveLength(0);
    press('Enter');
    expect(value).toBe('');
    expect(view.container.textContent).toContain('“john” is not an email address');
  });

  // Escape closes the list and leaves the text; Enter then speaks about the text.
  it('closes the list on Escape', async () => {
    list.mockResolvedValue(answer(contact('johanna@x.com')));
    const { type, press, rows, input } = open();
    await type('joh');
    press('Escape');
    expect(rows()).toHaveLength(0);
    expect(input.value).toBe('joh');
  });

  // Moving round the list with the arrows wraps at both ends.
  it('wraps the highlight at the ends of the list', async () => {
    list.mockResolvedValue(answer(contact('joa@x.com'), contact('job@x.com')));
    const { type, press, highlighted } = open();
    await type('jo');
    press('ArrowUp');
    expect(highlighted()).toBe(1);
    press('ArrowDown');
    expect(highlighted()).toBe(0);
  });
});

describe('pasting', () => {
  // "Jane Doe <jane@x.com>" became three words, two of them "invalid", and lost its name.
  it('adds a list with its names', () => {
    const { paste, input, view } = open();
    expect(paste('Jane Doe <jane@x.com>; Rao, Priya <priya@x.com>\nkim@x.com')).toBe(true);
    expect(value).toBe('Jane Doe <jane@x.com>, "Rao, Priya" <priya@x.com>, kim@x.com');
    expect(input.value).toBe('');
    expect(view.container.textContent).not.toContain('not an email address');
  });

  // A name to look up vanished, because the paste was cancelled before anything read it.
  it('leaves text without an address to the browser', () => {
    const { paste } = open();
    expect(paste('Priya Rao')).toBe(false);
    expect(value).toBe('');
  });

  // The unreadable part must stay where the user can see it, or a person is silently left out.
  it('keeps what it cannot read in the box and says so', () => {
    const { paste, view } = open();
    paste('raj@x.com, Kim Lee');
    expect(value).toBe('raj@x.com');
    expect(pending).toBe('Kim Lee');
    expect(view.container.textContent).toContain('Part of the pasted text is not an email address');
  });

  // Select all, paste the right address: the wrong one stayed in the box and was mailed too.
  it('replaces the selected text, and keeps the text around it', async () => {
    const { paste, type, input } = open();
    await type('rja@x.com');
    input.setSelectionRange(0, 9);
    paste('raj@x.com');
    expect(value).toBe('raj@x.com');
    expect(input.value).toBe('');
    await type('to  please');
    input.setSelectionRange(3, 3);
    paste('kim@x.com');
    expect(value).toBe('raj@x.com, kim@x.com');
    expect(input.value).toBe('to please');
  });

  // Pasting a list twice, or a person already added, must not double anyone.
  it('adds nobody twice', () => {
    const { paste } = open();
    paste('raj@x.com, RAJ@x.com');
    paste('Raj <raj@x.com>');
    expect(value).toBe('raj@x.com');
  });
});

describe('the list of people', () => {
  const EscapeBehind = ({ onEscape }: { onEscape: () => void }) => (
    <div onKeyDown={(event) => { if (event.key === 'Escape' && !event.defaultPrevented) onEscape(); }}><Field /></div>
  );

  // Breaks (W22): one Escape closes the list AND the message under it.
  it('takes the Escape that closes it, and only that one', async () => {
    list.mockResolvedValue(answer(contact('johanna@x.com')));
    const onEscape = vi.fn();
    const view = render(<EscapeBehind onEscape={onEscape} />);
    const input = view.find('input') as HTMLInputElement;
    typeInto(input, 'joh');
    act(() => { vi.advanceTimersByTime(200); });
    await settle();
    fire(input, 'keydown', { key: 'Escape' });
    await settle();
    expect(view.find('[role="listbox"]')).toBeNull();
    expect(onEscape).not.toHaveBeenCalled();
    fire(input, 'keydown', { key: 'Escape' });
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  // Breaks: Enter pressed before the look-up answered does nothing and says nothing.
  it('that comes back empty after Enter says that the text is no address', async () => {
    let come = (_: unknown) => { /* set below */ };
    list.mockReturnValue(new Promise((resolve) => { come = resolve; }));
    const { type, press, view } = open();
    await type('nobody');
    press('Enter');
    await act(async () => { come(answer()); });
    await settle();
    expect(view.container.textContent).toContain('“nobody” is not an email address');
    await type('nobody@x.com');
    expect(view.container.textContent).not.toContain('is not an email address');
  });

  // Breaks: a screen reader hears nothing of the people found, or of who is chosen.
  it('is announced as a list of choices', async () => {
    list.mockResolvedValue(answer(contact('joa@x.com'), contact('job@x.com')));
    const { type, press, view, input } = open();
    await type('jo');
    expect(input.getAttribute('role')).toBe('combobox');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    press('ArrowDown');
    const chosen = view.find('[role="option"][aria-selected="true"]');
    expect(chosen?.id).toBe(input.getAttribute('aria-activedescendant'));
  });
});
