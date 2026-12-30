// @vitest-environment happy-dom
// "@name" in the text of a message. If these fail, nobody is offered, the wrong
// person is written to, or Enter and Escape do something else to the message.
import { mailTextPart } from '@sarvinbox/core/html-text';
import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core/logger';
import type { Editor } from '@tiptap/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/components/Avatar', () => ({ Avatar: () => null }));

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { findMention } from '../../../../src/components/composer-mention';
import { RichTextEditor } from '../../../../src/components/RichTextEditor';
import type { MentionPerson, Mentions } from '../../../../src/utils/mention-people';
import { savedDraftHtml } from '../../../../src/utils/saved-draft-content';
import { act, cleanup, fire, mouseOver, render, settle } from '../../../helpers/render';

const contact = (email: string, name: string | null = null) => ({ id: email, email, name, displayName: null, emailCount: 3 });
const ABHILASH = contact('abhilash@x.example', 'Abhilash Kurian');
const ABHINAV = contact('abhinav@x.example', 'Abhinav Rao');
const PEOPLE: MentionPerson[] = [
  { email: 'priya@x.example', name: null, displayName: 'Priya Rao', field: 'To' },
  { email: 'abhilash@x.example', name: null, displayName: 'Abhilash Kurian', field: 'Cc' },
];

const list = vi.fn();
const answer = (...contacts: unknown[]) => ({ success: true, data: { contacts } });
const onMention = vi.fn();
/** Whether the person was to get the message until then. */
const onMentionUndone = vi.fn<Mentions['onMentionUndone']>();
const everybody: Mentions = { people: PEOPLE, onMention, onMentionUndone };
/** The contacts as main finds them: every word somewhere in the name or the address. */
const directory = (...contacts: ReturnType<typeof contact>[]) => async ({ search }: { search: string }) =>
  answer(...contacts.filter(({ email, name }) => search.toLowerCase().split(' ').every((word) => `${email} ${name}`.toLowerCase().includes(word))));
const onChange = vi.fn();

const open = async (content = '<p></p>', mentions: Mentions | null = everybody) => {
  const view = render(<RichTextEditor content={content} onChange={onChange} mentions={mentions ?? undefined} />);
  await settle();
  const text = view.find('.ProseMirror')!;
  const { editor } = text as unknown as { editor: Editor };
  act(() => { editor.commands.focus('end'); });
  // The focus comes with the next frame.
  await act(async () => { await vi.advanceTimersByTimeAsync(20); });
  const press = (key: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    act(() => { text.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  const passes = async (ms: number) => {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await settle();
  };
  /** One key after another, as they are typed: the key, then its text. */
  const type = async (what: string, wait = 200) => {
    for (const char of what) {
      expect(press(char)).toBe(false);
      act(() => {
        const { view: page } = editor;
        const { from, to } = page.state.selection;
        const insert = () => page.state.tr.insertText(char);
        if (!page.someProp('handleTextInput', (handle) => handle(page, from, to, char, insert))) page.dispatch(insert());
      });
    }
    await passes(wait);
  };
  const cursorAt = (position: number) => act(() => { editor.commands.setTextSelection(position); });
  const rows = () => view.all('[role="option"]');
  const names = () => rows().map((row) => row.querySelector('.font-medium')!.textContent);
  const highlighted = () => rows().findIndex((row) => row.getAttribute('aria-selected') === 'true');
  const html = () => editor.getHTML().replace(/ (target|rel|class)="[^"]*"/g, '');
  return { view, text, editor, type, press, passes, cursorAt, rows, names, highlighted, html };
};

beforeEach(() => {
  vi.useFakeTimers();
  list.mockReset().mockResolvedValue(answer(ABHILASH, ABHINAV));
  onMention.mockReset();
  onMentionUndone.mockReset().mockReturnValue(true);
  onChange.mockReset();
  window.electronAPI = { contacts: { list } } as unknown as typeof window.electronAPI;
});
afterEach(() => {
  cleanup();
  vi.runOnlyPendingTimers(); // what a click in the list leaves on the document for a moment
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('typing "@" and a name', () => {
  // THE report: "@abhi" showed nobody, though Abhilash was in Cc.
  it('offers the contacts, and says who is on the message', async () => {
    const { type, rows, names, highlighted } = await open();
    await type('Hi @abhi');
    expect(names()).toEqual(['Abhilash Kurian', 'Abhinav Rao']);
    expect(rows()[0]!.textContent).toContain('Cc');
    expect(rows()[1]!.textContent).not.toMatch(/To|Cc/);
    expect(highlighted()).toBe(0);
    expect(list).toHaveBeenCalledTimes(1); // once the typing rests, not at every key
  });

  // Breaks: a bare "@" searches every contact, or shows nothing until two letters are there.
  it('starts with the people of the message', async () => {
    const { type, names } = await open();
    await type('@', 0);
    expect(names()).toEqual(['Priya Rao', 'Abhilash Kurian']);
    expect(list).not.toHaveBeenCalled();
  });

  // Breaks: typing an address or a web link brings up a list, and Enter puts a person into it.
  it.each(['mail priya@x.example', 'mail abhi2@x.example', 'mail a.@abhi', 'a_@abhi', 'a+@abhi', 'a-@abhi', 'site.test/@abhi', 'see me @ home at nine or ten'])('leaves "%s" alone', async (text) => {
    const { type, rows } = await open();
    await type(text);
    expect(rows()).toHaveLength(0);
  });

  // Breaks: a person is written into a piece of code.
  it.each([['<pre><code>x </code></pre>', 3], ['<p><code>x y</code></p>', 3]])('leaves code alone: %s', async (content, cursor) => {
    const { type, rows, cursorAt } = await open(content);
    cursorAt(cursor);
    await type('@abhi');
    expect(rows()).toHaveLength(0);
  });

  // Breaks: a text that no contact matches is searched for again with every further word.
  it('stops looking once nobody fits', async () => {
    list.mockResolvedValue(answer());
    const { type, rows } = await open('<p></p>', { ...everybody, people: [] });
    await type('@zz');
    await type('top it');
    expect(rows()).toHaveLength(0);
    expect(list).toHaveBeenCalledTimes(1);
    // The next "@" is a new question.
    await type(' or some more words @zz');
    expect(list).toHaveBeenCalledTimes(2);
  });

  // Breaks: one failed look-up (the mailbox not open yet) counts as "nobody", and the contacts never come.
  it('asks again after a look-up that failed', async () => {
    list.mockResolvedValueOnce({ success: false, error: 'x' });
    const { type, names } = await open('<p></p>', { ...everybody, people: [] });
    await type('@ab');
    expect(names()).toEqual([]);
    await type('hi');
    expect(names()).toEqual(['Abhilash Kurian', 'Abhinav Rao']);
  });

  // Breaks: after a typing mistake is corrected, nobody is offered for that "@" any more.
  it('finds them again once a mistake is corrected', async () => {
    list.mockImplementation(directory(ABHILASH, ABHINAV));
    const { type, editor, passes, names, press, html } = await open('<p></p>', { ...everybody, people: [] });
    await type('@abx');
    expect(names()).toEqual([]);
    act(() => { editor.commands.deleteRange({ from: 4, to: 5 }); });
    await passes(200);
    expect(names()).toEqual(['Abhilash Kurian', 'Abhinav Rao']);
    // With nobody on screen Enter is a new line.
    await type('x');
    press('Enter');
    expect(html()).toBe('<p>@abx</p><p></p>');
  });

  // THE report in an ordinary edit: a name put in front of words that are there already.
  it.each([
    ['<p>Hi , please check</p>', 4, 'Hi @Abhilash Kurian, please check'],
    ['<p>Please ask .</p>', 12, 'Please ask @Abhilash Kurian.'],
    ['<p>Send it (cc )</p>', 13, 'Send it (cc @Abhilash Kurian)'],
    ['<p>look at this</p>', 1, '@Abhilash Kurian look at this'],
    ['<p>Ask  now</p>', 5, 'Ask @Abhilash Kurian now'],
    ['<p>Ask <br>now</p>', 5, 'Ask @Abhilash Kurian \nnow'],
    ['<p>Call 9 am</p>', 6, 'Call @Abhilash Kurian 9 am'],
    ['<p>Ask @Neha too</p>', 5, 'Ask @Abhilash Kurian @Neha too'],
  ])('offers them in front of the text in %s, and leaves that text alone', async (content, cursor, expected) => {
    list.mockImplementation(directory(ABHILASH, ABHINAV));
    const { type, press, cursorAt, names, editor } = await open(content.replace('Ask  now', 'Ask now'));
    if (content.includes('Ask  now')) act(() => { editor.commands.insertContentAt(4, ' '); });
    cursorAt(cursor);
    await type('@abhi');
    expect(names()).toEqual(['Abhilash Kurian', 'Abhinav Rao']);
    press('Enter');
    expect(editor.getText()).toBe(expected);
    // The writing goes on behind the name, outside its link.
    await type('x');
    expect(editor.getHTML()).toMatch(/@Abhilash Kurian<\/a> ?x/);
  });

  // Breaks: chosen with the cursor put back into its middle, the name leaves its typed end behind.
  it('replaces the name as far as it was typed, wherever the cursor is in it', async () => {
    const { type, press, editor, cursorAt } = await open('<p>now</p>');
    cursorAt(1);
    await type('@abhilash kur');
    cursorAt(6);
    await type('');
    press('Enter');
    expect(editor.getText()).toBe('@Abhilash Kurian now');
    act(() => { editor.commands.setContent('<p>now</p>'); });
    cursorAt(1);
    await type('@abhilash is ');
    cursorAt(6);
    await type('');
    press('Enter');
    expect(editor.getText()).toBe('@Abhilash Kurian is now');
    act(() => { editor.commands.setContent('<p></p>'); });
    await type('Hi @abilash kur');
    cursorAt(7);
    await type('h');
    press('Enter');
    expect(editor.getText()).toBe('Hi @Abhilash Kurian ');
    act(() => { editor.commands.setContent('<p>now</p>'); });
    cursorAt(1);
    await type('@abhilash is');
    cursorAt(6);
    await type('');
    press('Enter');
    expect(editor.getText()).toBe('@Abhilash Kurian isnow');
  });

  // THE lost word again: the list had been closed, and with the next letter "I" counted as part of the name.
  it.each([
    ['a click elsewhere', (editor: Editor) => { editor.commands.blur(); }],
    ['the cursor at the end of the line and back', (editor: Editor) => { editor.commands.focus('end'); }],
    ['the line made a list', (editor: Editor) => { editor.commands.toggleBulletList(); }],
  ])('leaves the word behind it alone after %s', async (_what, away) => {
    list.mockResolvedValue(answer(contact('robin@x.example', 'Robin Iyer')));
    const { type, press, editor, passes } = await open('<p>in town</p>', { ...everybody, people: [] });
    act(() => { editor.commands.setTextSelection(1); });
    await type('@ro');
    const back = () => { let at = 0; editor.state.doc.descendants((node, pos) => { if (node.isText) at = pos + 3; }); return at; };
    act(() => away(editor));
    await passes(50);
    act(() => { editor.commands.focus(back()); });
    await passes(50);
    await type('b');
    press('Enter');
    expect(editor.getText().trim()).toBe('@Robin Iyer in town');
  });

  // THE lost word once more: chosen again after an Undo, the name took the user's "I" with it.
  it('leaves the word behind it alone when somebody is chosen again', async () => {
    list.mockResolvedValue(answer(contact('daniel@x.example', 'Daniel Novak'), contact('dani@x.example', 'Dani Weber')));
    const { type, press, editor, cursorAt } = await open('<p>I think so</p>', { ...everybody, people: [] });
    cursorAt(1);
    await type('@dan');
    press('Enter');
    act(() => { editor.commands.undo(); });
    await type('');
    press('ArrowDown');
    press('Enter');
    expect(editor.getText()).toBe('@Dani Weber I think so');
  });

  // The same with a second "@name" typed in between, further on or in front.
  it('leaves the word behind it alone when another name was typed elsewhere', async () => {
    list.mockImplementation(directory(contact('daniel@x.example', 'Daniel Novak'), contact('ravi@x.example', 'Ravi Kumar')));
    const { type, press, editor, cursorAt } = await open('<p>I think so</p>', { ...everybody, people: [] });
    cursorAt(1);
    await type('@dan');
    press('Enter');
    act(() => { editor.commands.focus('end'); });
    await type(' @dan');
    press('Enter');
    act(() => { for (let steps = 0; steps < 3; steps++) editor.commands.undo(); });
    expect(editor.getText()).toBe('@danI think so');
    cursorAt(5);
    await type('');
    press('Enter');
    expect(editor.getText()).toBe('@Daniel Novak I think so');
    act(() => { editor.commands.setContent('<p>I think so</p>'); editor.commands.focus('end'); });
    await type(' @dan');
    cursorAt(1);
    await type('@rav');
    press('Enter');
    expect(editor.getText()).toBe('@Ravi Kumar I think so @dan');
  });

  // Breaks: "Hi @Abhilash Kurian , please": the space put behind the name stands in front of the comma, or is there twice.
  it.each([[',', ', ok'], ['.', '. ok'], [' ', ' ok']])('"%s" typed behind it takes the place of its space', async (mark, expected) => {
    const { type, press, editor, html } = await open('<p><strong>Hi</strong></p>');
    await type(' @abhi');
    press('Enter');
    await type(mark);
    await type(mark === ' ' ? 'ok' : ' ok');
    expect(editor.getText()).toBe(`Hi @Abhilash Kurian${expected}`);
    expect(html()).toContain(`</a><strong>${expected}</strong>`);
  });

  // The same at the end of a line that another one follows in the same paragraph.
  it('gives its space to a comma in front of a line break, too', async () => {
    const { type, press, editor, html, cursorAt } = await open('<p>Hi <br>please look</p>');
    cursorAt(4);
    await type('@abhi');
    press('Enter');
    await type(',');
    expect(html()).toContain('@Abhilash Kurian</a>,<br>please look');
    expect(editor.state.selection.from).toBe(21);
  });

  // Breaks: it takes a space that stands in front of words, or one the user has typed.
  it('takes no other space', async () => {
    const { type, press, editor, cursorAt } = await open('<p>now</p>');
    cursorAt(1);
    await type('@abhi');
    press('Enter');
    await type(',');
    expect(editor.getText()).toBe('@Abhilash Kurian ,now');
    act(() => { editor.commands.clearContent(); });
    await type('@abhi');
    press('Enter');
    act(() => { editor.commands.deleteRange({ from: 17, to: 18 }); });
    await type(' ');
    await type('!');
    expect(editor.getText()).toBe('@Abhilash Kurian !');
  });

  // Breaks: a name corrected in its middle leaves its end behind ("@Abhilash Kurian Kurian"), or takes a word that is not part of it.
  it.each([
    ['Abhilash Kurian', '<p>@abh|lash Kurian, ok</p>', 'i', '@Abhilash Kurian, ok'],
    ['Abhilash Kurian', '<p>@abh|lash now</p>', 'i', '@Abhilash Kurian now'],
    ['Abhilash Kurian', '<p>@abh|lash K is here</p>', 'i', '@Abhilash Kurian K is here'],
    ['Anna-Maria Souza', '<p>@An|a-Maria</p>', 'n', '@Anna-Maria Souza '],
    ['Juan Alvarez', '<p>Habla con | a las 5</p>', '@juan', 'Habla con @Juan Alvarez a las 5'],
    ['अभिलाषा शर्मा', '<p>@अ|लाषा से पूछो</p>', 'भि', '@अभिलाषा शर्मा से पूछो'],
    [null, '<p>@abh|22 please</p>', 'i', '@Abhi22 please'],
    // A word of the user's own that the name happens to begin with, or to go on with.
    ['Abhilash Kurian', '<p>Ask |a question</p>', '@', 'Ask @Abhilash Kurian a question'],
    ['Abhilash Kurian', '<p>Ask |k question</p>', '@abhilash ', 'Ask @Abhilash Kurian k question'],
    ['Daniel Novak', '<p>|I think we should wait</p>', '@dan', '@Daniel Novak I think we should wait'],
    ['Ravi Kumar', '<p>|I think so</p>', '@rav', '@Ravi Kumar I think so'],
    ['Abhilash Kurian', '<p>Ask |a question</p>', '@abhil', 'Ask @Abhilash Kurian a question'],
    ['Abhilash Kurian', '<p>Ask @ab|normal people</p>', 'h', 'Ask @Abhilash Kurian normal people'],
    ['Abhilash Kurian', '<p>Ask |Kurian now</p>', '@abhilash ', 'Ask @Abhilash Kurian now'],
    ['Abhilash Kurian', '<p>Ask |Abhilash now</p>', '@', 'Ask @Abhilash Kurian now'],
  ])('replaces the rest of the name, and nothing else: %s in %s', async (name, content, typed, expected) => {
    list.mockResolvedValue(answer(contact('abhi22@x.example', name)));
    const { type, press, editor, cursorAt } = await open(content.replace('|', ''), { ...everybody, people: [{ email: 'abhi22@x.example', name, displayName: null }] });
    cursorAt(content.indexOf('|') - 2);
    await type(typed);
    press('Enter');
    expect(editor.getText()).toBe(expected);
  });

  // Breaks: somebody added to the message after the composer opened is not offered, and the choice is told to a composer of before.
  it('knows the people and the composer of now', async () => {
    const { view, type, names, press } = await open();
    const now = { people: [{ email: 'neha@x.example', name: null, displayName: 'Neha Singh', field: 'To' as const }], onMention: vi.fn(), onMentionUndone: vi.fn() };
    view.rerender(<RichTextEditor content="<p></p>" onChange={onChange} mentions={now} />);
    await type('@', 0);
    expect(names()).toEqual(['Neha Singh']);
    press('Enter');
    expect(now.onMention).toHaveBeenCalledTimes(1);
    expect(onMention).not.toHaveBeenCalled();
  });

  // Breaks: the list opens off the screen, or stays behind when the text goes on in the next line.
  it('stands under the "@", inside the window, and goes with it', async () => {
    vi.stubGlobal('innerHeight', 300);
    let at = { top: 100, bottom: 120, left: 400, right: 430 };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function rect(this: HTMLElement) {
      return (this.hasAttribute('data-decoration-id') ? at : { top: 0, bottom: 0, left: 0, right: 0 }) as DOMRect;
    });
    const { view, type } = await open();
    await type('@ab');
    const box = view.find('[role="listbox"]') as HTMLElement;
    expect(box.style).toMatchObject({ top: '124px', left: '400px', maxHeight: '172px' });
    at = { ...at, top: 110, bottom: 130, left: 20 };
    await type('h', 0);
    expect(box.style).toMatchObject({ top: '134px', left: '20px' });
  });

  // Breaks: in a language without spaces between words "@" never offers anybody.
  it.each(['確認を', 'メンバー', '请', 'ถาม', 'ລາວ', 'ខ្មែរ', 'မြန်မာ'])('offers them right after "%s"', async (word) => {
    const { type, names } = await open();
    await type(`${word}@abhi`);
    expect(names()).toHaveLength(2);
  });

  // Breaks: when the contacts cannot be read, the people on the message are lost too, or a name lands in the log.
  it('still offers the people of the message when the contacts fail', async () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    list.mockRejectedValue(new Error('SENTINEL abhi'));
    const { type, names } = await open();
    await type('@abhi');
    expect(names()).toEqual(['Abhilash Kurian']);
    expect(logs.lines.join('\n')).toContain('Contact suggestions failed');
    expect(logs.lines.join('\n')).not.toMatch(/SENTINEL|abhi/i);
    logs.stop();
  });

  // Breaks: an editor nobody gave people to shows a list of contacts.
  it('is only a character where nobody is told', async () => {
    const { type, rows } = await open('<p></p>', null);
    await type('@abhi');
    expect(rows()).toHaveLength(0);
    expect(list).not.toHaveBeenCalled();
  });
});

describe('choosing a person', () => {
  const MENTION = '<a href="mailto:abhilash@x.example">@Abhilash Kurian</a>';

  // Breaks: the message goes out with "@abhi" in it, or with a second line instead of the name.
  it.each(['Enter', 'Tab'])('%s writes the name, linked to the address, and tells the composer', async (key) => {
    const { type, press, html, rows, editor } = await open('<p>Hi</p>');
    await type(' @abhi');
    expect(press(key)).toBe(true);
    await settle();
    expect(html()).toBe(`<p>Hi ${MENTION} </p>`);
    expect(onMention).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ email: 'abhilash@x.example' }));
    expect(rows()).toHaveLength(0);
    // What follows is not part of the link, and does not open the list for the mention that is there.
    await type('please');
    expect(html()).toBe(`<p>Hi ${MENTION} please</p>`);
    expect(rows()).toHaveLength(0);
    expect(onChange.mock.lastCall![0]).toContain('mailto:abhilash@x.example');
    expect(editor.getText()).toBe('Hi @Abhilash Kurian please');
  });

  // Breaks: the arrow keys move the cursor in the text and never reach the second person.
  it('goes through the list with the arrow keys, round its ends', async () => {
    const { type, press, highlighted, html } = await open();
    await type('@abhi');
    expect(press('ArrowDown')).toBe(true);
    expect(highlighted()).toBe(1);
    press('ArrowDown');
    expect(highlighted()).toBe(0);
    press('ArrowUp');
    press('Enter');
    expect(html()).toContain('mailto:abhinav@x.example');
  });

  // Breaks: a click takes the cursor out of the text, or chooses nobody.
  it('takes a click, and the cursor stays in the text', async () => {
    const { type, rows, view, html } = await open();
    await type('@abhi');
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => { rows()[1]!.dispatchEvent(down); });
    expect(down.defaultPrevented).toBe(true);
    fire(rows()[1]!, 'click');
    expect(html()).toContain('mailto:abhinav@x.example');
    expect(view.all('[role="listbox"]')).toHaveLength(0);
  });

  // THE wrong person: the list opens at the cursor, under a pointer that rests there after the click into the text.
  it('is not decided by a pointer that only rests on a row', async () => {
    const { type, rows, highlighted } = await open();
    await type('@abhi');
    mouseOver(rows()[1]!, 0);
    expect(highlighted()).toBe(0);
    // Only the row Enter takes is coloured: two would look chosen.
    expect(rows().map((row) => /accent/.test(row.className))).toEqual([true, false]);
    mouseOver(rows()[1]!);
    expect(highlighted()).toBe(1);
  });

  // THE wrong person once more: a space typed behind the name, or a letter taken
  // back, searched again, and the answer moved the highlight to the first row just before Enter.
  it.each([['a space', ' ', 0], ['a letter taken back', 'x', 1]])('keeps the row the user has reached after %s', async (_what, more, back) => {
    const { type, press, passes, editor, view, highlighted } = await open();
    await type('@abh');
    await type(more, 0);
    if (back) act(() => { editor.commands.deleteRange({ from: 5, to: 6 }); });
    press('ArrowDown');
    const box = view.find('[role="listbox"]')!;
    box.scrollTop = 30;
    await passes(300);
    expect(highlighted()).toBe(1);
    expect(box.scrollTop).toBe(30);
    press('Enter');
    expect(onMention).toHaveBeenCalledWith(expect.objectContaining({ email: 'abhinav@x.example' }));
  });

  // Breaks: a pointer moving over the list brings the people of the answer before back, and the keys are dead.
  it('lets an answer that has just arrived stand when the pointer moves', async () => {
    let found = (_: unknown) => {};
    const { type, passes, rows, names, highlighted } = await open('<p></p>', { ...everybody, people: [] });
    await type('@ab');
    list.mockReturnValue(new Promise((resolve) => { found = resolve; }));
    await type('hin');
    const [, second] = rows();
    await act(async () => {
      found(answer(ABHINAV));
      await vi.advanceTimersByTimeAsync(0);
      const event = new MouseEvent('mousemove', { bubbles: true });
      Object.defineProperties(event, { movementX: { value: 3 }, movementY: { value: 0 } });
      second!.dispatchEvent(event);
    });
    await passes(50);
    expect(names()).toEqual(['Abhinav Rao']);
    expect(highlighted()).toBe(0);
  });

  // Breaks: a pointer moved straight down, or a row that comes under it with the wheel, is not followed.
  it('follows a pointer that moves within its row, and the wheel by the row alone', async () => {
    const { type, rows, highlighted } = await open();
    const point = (row: number, kind: string, movementY: number) => act(() => {
      const event = new MouseEvent(kind, { bubbles: true });
      Object.defineProperties(event, { movementX: { value: 0 }, movementY: { value: movementY } });
      rows()[row]!.dispatchEvent(event);
    });
    await type('@abhi');
    point(1, 'mouseover', 0);
    expect(highlighted()).toBe(0);
    point(1, 'mousemove', 2);
    expect(highlighted()).toBe(1);
    act(() => { rows()[1]!.dispatchEvent(new WheelEvent('wheel', { bubbles: true })); });
    point(0, 'mouseover', 0);
    expect(highlighted()).toBe(0);
  });

  // THE wrong person, too: after a scroll with the wheel, Enter took the row that had scrolled out of sight.
  it('follows the pointer when the wheel brings a row under it', async () => {
    const { type, rows, highlighted, passes } = await open();
    await type('@abhi');
    act(() => { rows()[0]!.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 })); });
    mouseOver(rows()[1]!, 0);
    expect(highlighted()).toBe(1);
    await passes(1000);
    mouseOver(rows()[0]!, 0);
    expect(highlighted()).toBe(1);
  });

  // Breaks: a row reached with the keys stays out of sight, or the first of a new answer is chosen unseen.
  it('keeps the highlighted row in sight', async () => {
    const { type, press, view, rows, highlighted } = await open();
    await type('@abh');
    const box = view.find('[role="listbox"]')!;
    Object.defineProperty(box, 'clientHeight', { value: 60 });
    rows().forEach((row, i) => Object.defineProperties(row, { offsetTop: { value: i * 50 }, offsetHeight: { value: 50 } }));
    press('ArrowDown');
    expect(box.scrollTop).toBe(40);
    await type('i');
    expect(highlighted()).toBe(0);
    expect(box.scrollTop).toBe(0);
  });

  // THE lost control: the second click of a double click pressed the Send button under the list.
  it('takes a double click for one', async () => {
    const { type, rows, passes } = await open();
    const under = document.body.appendChild(document.createElement('button'));
    const sent = vi.fn();
    under.addEventListener('click', sent);
    under.addEventListener('mousedown', sent);
    const send = (kind: string, detail: number) => {
      const event = new MouseEvent(kind, { bubbles: true, cancelable: true, detail });
      act(() => { under.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    const click = (detail: number) => send('click', detail);
    await type('@abhi');
    fire(rows()[0]!, 'click');
    // The second press would move the cursor or the focus.
    expect(send('mousedown', 2)).toBe(true);
    click(2);
    expect(sent).not.toHaveBeenCalled();
    click(1); // a click of its own
    expect(sent).toHaveBeenCalledTimes(1);
    await passes(1000);
    click(2);
    expect(sent).toHaveBeenCalledTimes(2);
    under.remove();
  });

  // Breaks: "@ab", the list, and a quick "hinav" with Enter write to Abhilash.
  it('never takes somebody from an earlier text who no longer fits', async () => {
    const { type, press, html } = await open();
    await type('@ab');
    await type('hinav', 0);
    expect(press('ArrowDown')).toBe(true); // the list on screen answers something else
    press('Enter');
    expect(onMention).not.toHaveBeenCalled();
    expect(html()).toContain('@abhinav');
  });

  // The other side: the highlighted person still fits what was typed since.
  it.each(['Enter', 'Tab'])('%s takes somebody who still fits', async (key) => {
    const { type, press } = await open();
    await type('@ab');
    await type('hil', 0);
    press(key);
    expect(onMention).toHaveBeenCalledWith(expect.objectContaining({ email: 'abhilash@x.example' }));
  });

  // Breaks: whoever chooses somebody and at once double-clicks a word to replace it selects nothing.
  it('leaves a double click somewhere else alone', async () => {
    const { type, rows, text } = await open();
    const heard = vi.fn();
    text.addEventListener('mousedown', heard);
    await type('@abhi');
    fire(rows()[0]!, 'click');
    for (const detail of [1, 2]) act(() => { text.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, detail })); });
    expect(heard).toHaveBeenCalledTimes(2);
  });

  // THE lost control again: Tab right after the name, before its people were
  // found, went on to the next button, and the space after it pressed Send.
  it('Tab waits for the people, and leaves the text once there is nobody', async () => {
    list.mockImplementation(directory(ABHILASH));
    const { type, press, passes, names } = await open('<p></p>', { ...everybody, people: [] });
    await type('@abhi', 0);
    expect(press('Tab')).toBe(true);
    expect(onMention).not.toHaveBeenCalled();
    await passes(200);
    expect(names()).toEqual(['Abhilash Kurian']);
    await type('zz');
    expect(press('Tab')).toBe(false);
    // Not a list of ours: Tab goes on, as in any text.
    await type(' done.');
    expect(press('Tab')).toBe(false);
  });

  // Breaks: Shift+Enter (a line break) or Cmd+Enter (send) picks a person instead, or half a Hindi word does.
  it.each([{ shiftKey: true }, { metaKey: true }, { ctrlKey: true }, { isComposing: true }])('leaves Enter with %j alone', async (init) => {
    const { type, press } = await open();
    await type('@abhi');
    press('Enter', init);
    expect(onMention).not.toHaveBeenCalled();
  });

  // Breaks: a mention in the middle of a bold sentence ends the bold, eats a space, or leaves half the typed word behind.
  it('fits into the text around it', async () => {
    const { type, press, editor, html, view } = await open('<p><strong>Ask now</strong></p>');
    act(() => { editor.commands.setTextSelection(4); });
    await type(' @abh');
    act(() => { editor.commands.setTextSelection(editor.state.selection.from - 1); });
    await type('');
    press('Enter');
    expect(html().replace(/<\/?strong>/g, '')).toBe(`<p>Ask ${MENTION} now</p>`);
    expect(view.find('a strong, strong a')!.textContent).toBe('@Abhilash Kurian');
    await type('and ');
    expect(html()).toContain('<strong> and now</strong>');
  });

  // Breaks: bold switched on (or off) while the name is typed is lost with the choice.
  it('takes the formatting switched on or off while the list is open', async () => {
    const { type, press, editor, html } = await open('<p>Ask</p>');
    await type(' @abhi');
    act(() => { editor.commands.toggleBold(); });
    press('Enter');
    await type('now');
    expect(html()).toContain('<strong> now</strong>');
    act(() => { editor.commands.setContent('<p><strong>Ask</strong></p>'); editor.commands.focus('end'); });
    await type(' @abhi');
    act(() => { editor.commands.toggleBold(); });
    press('Enter');
    await type('now');
    expect(html()).toMatch(/ now<\/p>$/);
  });

  // THE extra recipient: chosen as inline code the name had no link, and Undo left the person in To.
  it('is linked when inline code is switched on while the list is open', async () => {
    const { type, press, editor, html } = await open();
    await type('Ask @abhi');
    act(() => { editor.commands.toggleCode(); });
    press('Enter');
    expect(html()).toBe(`<p>Ask ${MENTION} </p>`);
    act(() => { editor.commands.undo(); });
    expect(onMentionUndone).toHaveBeenCalledTimes(1);
  });
});

describe('taking a choice back, and shortening it', () => {
  const undo = (editor: Editor) => act(() => { editor.commands.undo(); });
  const redo = (editor: Editor) => act(() => { editor.commands.redo(); });

  // THE wrong recipient: Undo took the name out of the text, and the person still got the mail.
  // And one Undo right after Enter took the whole sentence with it.
  it('Undo gives back exactly what was typed and tells the composer; Redo brings both back', async () => {
    const { type, press, editor, names, passes } = await open();
    await type('Please ask @abhi');
    press('Enter');
    undo(editor);
    await passes(200);
    expect(editor.getText()).toBe('Please ask @abhi');
    expect(onMentionUndone).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ email: 'abhilash@x.example' }));
    expect(names()).toHaveLength(2); // to choose again
    redo(editor);
    expect(editor.getText()).toBe('Please ask @Abhilash Kurian ');
    expect(onMention).toHaveBeenCalledTimes(2);
    await type('and'); // told once, not again with every letter
    expect(onMention).toHaveBeenCalledTimes(2);
    undo(editor);
    undo(editor);
    expect(onMentionUndone).toHaveBeenCalledTimes(2);
  });

  // THE extra recipient: the user had removed them from To by hand, and Redo of the text wrote to them after all.
  it('Redo brings nobody back who was not to get the message any more', async () => {
    const { type, press, editor } = await open();
    await type('As @abhi');
    press('Enter');
    onMentionUndone.mockReturnValue(false);
    undo(editor);
    redo(editor);
    await type('said');
    expect(editor.getText()).toBe('As @Abhilash Kurian said');
    expect(onMention).toHaveBeenCalledTimes(1);
  });

  // Breaks: a Polish that writes the name without its link, or a deleted sentence, silently takes a recipient away.
  it('only Undo does: not Polish, its Redo, or an Undo elsewhere in the text', async () => {
    const { type, press, editor } = await open();
    await type('@abhi');
    press('Enter');
    await type('and @abhi');
    press('Enter');
    undo(editor); // the second mention of the same person
    act(() => { editor.commands.setContent('<p>Dear Abhilash</p>', { emitUpdate: true }); });
    undo(editor);
    redo(editor);
    expect(editor.getText()).toBe('Dear Abhilash');
    expect(onMentionUndone).not.toHaveBeenCalled();
  });

  // Breaks: a mention deleted by hand keeps the person in To, and then an Undo of other words silently takes them out;
  // or the Undo of one mention writes to everybody else mentioned again.
  it('an Undo of something else, or of somebody else, says nothing about a person', async () => {
    list.mockImplementation(directory(ABHILASH, contact('neha@x.example', 'Neha Singh')));
    const { type, press, editor, passes } = await open();
    await type('@abhi');
    press('Enter');
    await type('@neha');
    press('Enter');
    onMention.mockClear();
    undo(editor);
    expect(onMentionUndone).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ email: 'neha@x.example' }));
    expect(onMention).not.toHaveBeenCalled();
    onMentionUndone.mockClear();
    act(() => { editor.commands.deleteRange({ from: 1, to: editor.state.doc.content.size - 1 }); });
    await passes(1000);
    await type('there');
    undo(editor);
    expect(editor.getText()).toBe('');
    expect(onMentionUndone).not.toHaveBeenCalled();
  });

  // THE wrong recipient, by a written address: it is a link too. Typing it brought
  // somebody back whom Undo had taken out; standing in the text, it kept them there.
  it('a written address is no mention', async () => {
    const LINKED = '<a href="mailto:abhi@acme.com">abhi@acme.com</a>';
    list.mockResolvedValue(answer(contact('abhi@acme.com', 'Abhi Kurian')));
    const { type, press, editor, html, passes } = await open();
    await type('Not abhi@acme.com but @abhi');
    expect(html()).toContain(LINKED);
    press('Enter');
    undo(editor);
    expect(html()).toContain(LINKED);
    expect(onMentionUndone).toHaveBeenCalledTimes(1);
    await passes(1000);
    await type(' or abhi@acme.com ');
    expect(html().split(LINKED)).toHaveLength(3);
    expect(onMention).toHaveBeenCalledTimes(1);
  });

  // Breaks: one Undo for the last words takes the mention and the person with it.
  it('what is typed after it is a step of its own', async () => {
    const { type, press, editor } = await open();
    await type('@abhi');
    press('Enter');
    await type('to send teh', 0);
    undo(editor);
    expect(editor.getText()).toBe('@Abhilash Kurian ');
    expect(onMentionUndone).not.toHaveBeenCalled();
  });

  // THE wrong link in the most common correction: the wrong name deleted, the
  // right one typed. It led to the person before, and nobody was offered.
  it.each([
    ['deleted whole', { from: 5, to: 21 }, '@neha', 'Ask @Neha Singh '],
    ['deleted down to its "@"', { from: 6, to: 21 }, 'neha', 'Ask @Neha Singh '],
  ])('the next name after one that was %s is its own', async (_how, range, typed, expected) => {
    list.mockImplementation(directory(ABHILASH, contact('neha@x.example', 'Neha Singh')));
    const { type, press, editor, names, html } = await open();
    await type('Ask @abhi');
    press('Enter');
    act(() => {
      // As the browser's Backspace does it: the marks of the deleted text are kept for the next.
      const { tr, doc } = editor.state;
      const marks = doc.resolve(range.from).marksAcross(doc.resolve(range.to + 1))!;
      editor.view.dispatch(tr.delete(range.from, range.to + 1).setStoredMarks(marks));
    });
    await type(typed);
    expect(names()).toEqual(['Neha Singh']);
    press('Enter');
    expect(editor.getText()).toBe(expected);
    expect(html()).not.toContain('abhilash');
  });

  // The same with ordinary words where the name was: they became a link to the person who had just been deleted.
  it('words written where a mention was deleted are not part of its link', async () => {
    const { type, editor, html } = await open('<p>Ask <a href="mailto:abhilash@x.example">@Abhilash Kurian</a></p>');
    act(() => {
      const { tr, doc } = editor.state;
      editor.view.dispatch(tr.delete(5, 21).setStoredMarks(doc.resolve(5).marksAcross(doc.resolve(21))));
    });
    await type('everybody');
    expect(html()).toBe('<p>Ask everybody</p>');
  });

  // The same with the wrong name selected and written over, and with an ordinary word.
  it.each([['@neha', 1], ['everybody', 0]])('"%s" written over a selected mention is not part of its link', async (typed, offered) => {
    list.mockImplementation(directory(ABHILASH, contact('neha@x.example', 'Neha Singh')));
    const { type, editor, html, rows } = await open('<p>Ask <a href="mailto:abhilash@x.example">@Abhilash Kurian</a> please</p>');
    act(() => { editor.commands.setTextSelection({ from: 5, to: 21 }); });
    await type(typed);
    expect(editor.getText()).toBe(`Ask ${typed} please`);
    expect(html()).not.toContain('<a');
    expect(rows()).toHaveLength(offered);
  });

  // THE wrong link in front: "Hi " typed before a mention that starts the line became part of it, and "@" offered nobody there.
  it('typed in front of a mention at the start of a line is not part of its link', async () => {
    const LINK = '<a href="mailto:abhilash@x.example">@Abhilash Kurian</a>';
    const { type, html, cursorAt, names } = await open(`<p>${LINK} please</p>`);
    cursorAt(1);
    await type('Hi ');
    expect(html()).toBe(`<p>Hi ${LINK} please</p>`);
    cursorAt(1);
    await type('@abhin');
    expect(names()).toContain('Abhinav Rao');
  });

  // THE wrong link for what is pasted: whole paragraphs led to the person beside whom they were put.
  it('plain text pasted beside a mention or over it is not part of its link, inside it is', async () => {
    const LINK = '<a href="mailto:abhilash@x.example">@Abhilash Kurian</a>';
    const { editor, html } = await open();
    const paste = (text: string, from: number, to = from) => {
      act(() => {
        editor.commands.setContent(`<p>${LINK}</p>`);
        editor.commands.setTextSelection({ from, to });
        editor.view.pasteText(text);
      });
      return html();
    };
    expect(paste(', please ask neha@y.example\nor me', 17)).toBe(`<p>${LINK}, please ask neha@y.example</p><p>or me</p>`);
    expect(paste('Dear team, ', 1)).toBe(`<p>Dear team, ${LINK}</p>`);
    expect(paste('Everybody', 1, 17)).toBe('<p>Everybody</p>');
    expect(paste(' Maria', 10)).toBe('<p><a href="mailto:abhilash@x.example">@Abhilash Maria Kurian</a></p>');
  });

  // The same in a draft begun in another program, whose links carry a class of their own.
  it('nor is it beside a mention from another program', async () => {
    const LINK = '<a class="gmail_plusreply" href="mailto:abhilash@x.example">@Abhilash Kurian</a>';
    const { editor, html } = await open(savedDraftHtml(`<p>Hi ${LINK}</p>`));
    act(() => { editor.view.pasteText(', he has the file\n\nThanks'); });
    expect(html()).toMatch(/@Abhilash Kurian<\/a>, he has the file<\/p><p>Thanks<\/p>$/);
  });

  // The same for text dragged in from another program: the place it is dropped at counts, not where the cursor is.
  it.each([
    ['in front of it', 'Dear team, ', 1, '<p>Dear team, LINK please</p><p>Thanks</p>', 30],
    ['behind it', ', he has the file', 17, '<p>LINK, he has the file please</p><p>Thanks</p>', 30],
    ['in its middle', ' Maria', 10, '<p><a href="mailto:abhilash@x.example">@Abhilash Maria Kurian</a> please</p><p>Thanks</p>', 17],
  ])('plain text dropped %s', async (_where, dropped, pos, expected, cursor) => {
    const LINK = '<a href="mailto:abhilash@x.example">@Abhilash Kurian</a>';
    const { editor, html, cursorAt } = await open(`<p>${LINK} please</p><p>Thanks</p>`);
    cursorAt(cursor);
    vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({ pos, inside: 0 });
    const event = new Event('drop', { bubbles: true, cancelable: true });
    Object.assign(event, { clientX: 0, clientY: 0, dataTransfer: { getData: (type: string) => (type === 'text/plain' ? dropped : ''), files: [] } });
    act(() => { editor.view.dom.dispatchEvent(event); });
    expect(html()).toBe(expected.replace('LINK', LINK));
  });

  // THE wrong person under the right name: an address pasted over a mention only became its link, and the old name stayed.
  it.each(['neha@y.example', 'https://y.example/x'])('"%s" pasted over a mention takes its place', async (pasted) => {
    const LINK = '<a href="mailto:abhilash@x.example">@Abhilash Kurian</a>';
    const { editor, html } = await open(`<p>Ask ${LINK} please</p>`);
    act(() => { editor.commands.setTextSelection({ from: 5, to: 21 }); editor.view.pasteText(pasted); });
    expect(editor.getText()).toBe(`Ask ${pasted} please`);
    act(() => { editor.commands.undo(); });
    expect(html()).toBe(`<p>Ask ${LINK} please</p>`);
    // Over an ordinary word it becomes the word's link, as before; a picture alone takes nothing out.
    act(() => { editor.commands.setTextSelection({ from: 1, to: 4 }); editor.view.pasteText('https://y.example/x'); });
    expect(html()).toBe(`<p><a href="https://y.example/x">Ask</a> ${LINK} please</p>`);
    act(() => { editor.commands.setTextSelection({ from: 5, to: 21 }); editor.view.pasteText(''); });
    expect(editor.getText()).toContain('@Abhilash Kurian');
  });

  // THE lost list: pasted over bullets that begin with a mention, the text went into the next paragraph, and one Undo did not bring them back.
  it('a paste over several paragraphs that begin with a mention replaces them, and one Undo brings them back', async () => {
    const { editor, html } = await open('<p>Hi all</p><ul><li><p><a href="mailto:abhilash@x.example">@Abhilash Kurian</a>: slides</p></li><li><p>Tom: numbers</p></li></ul><p>Thanks</p>');
    const before = html();
    const positions: number[] = [];
    editor.state.doc.descendants((node, pos) => { if (node.isText) positions.push(pos, pos + node.nodeSize); });
    const from = positions[2]!;
    const to = positions.at(-3)!;
    act(() => { editor.commands.setTextSelection({ from, to }); });
    expect(editor.state.doc.textBetween(from, to, '|')).toBe('@Abhilash Kurian: slides|Tom: numbers');
    act(() => { editor.view.pasteText('please see below'); });
    expect(html()).toBe('<p>Hi all</p><ul><li><p>please see below</p></li></ul><p>Thanks</p>');
    act(() => { editor.commands.undo(); });
    expect(html()).toBe(before);
  });

  // THE wrong link in Hindi or Japanese, or for a word with an accent: written over a selected mention it led to the person replaced.
  it('takes a selected mention out before an input method writes over it', async () => {
    const LINK = '<a href="mailto:abhilash@x.example">@Abhilash Kurian</a>';
    const { editor, html, text } = await open(`<p>Ask ${LINK} ok</p>`);
    const compose = (from: number, to: number) => act(() => {
      editor.commands.setTextSelection({ from, to });
      text.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      text.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    });
    compose(1, 4); // an ordinary word is the editor's own
    compose(8, 12); // and so is part of a name
    compose(21, 21);
    compose(1, 21); // and a selection that only reaches one
    expect(html()).toBe(`<p>Ask ${LINK} ok</p>`);
    compose(5, 21);
    expect(html()).toBe('<p>Ask  ok</p>');
    act(() => { editor.commands.undo(); });
    expect(html()).toBe(`<p>Ask ${LINK} ok</p>`);
    // Part of an address that is only written out is not a mention, though it begins with "@".
    act(() => { editor.commands.setContent('<p><a href="mailto:abhi@acme.com">abhi@acme.com</a></p>'); });
    compose(5, 14);
    expect(editor.getText()).toBe('abhi@acme.com');
  });

  // THE doubled text: a space written with an input method at the end of a name came twice.
  // The page must not be drawn again while it writes, and stored marks do that.
  it('leaves no marks to an input method that is still writing', async () => {
    const { editor, html } = await open('<p><a href="mailto:abhilash@x.example">@Abhilash Kurian</a></p>');
    act(() => { editor.view.dispatch(editor.state.tr.insertText('\u3000')); });
    expect(html()).toBe('<p><a href="mailto:abhilash@x.example">@Abhilash Kurian</a>\u3000</p>');
    expect(editor.state.storedMarks).toBeNull();
  });

  // Breaks: a mark written with an input method ("、", an accent) comes twice, or a
  // comma typed over selected words leaves them there.
  it('leaves what an input method writes, and text written over other words, to the editor', async () => {
    const { type, press, editor, html, cursorAt } = await open();
    await type('@abhi');
    press('Enter');
    cursorAt(17);
    const { view } = editor;
    vi.spyOn(view, 'composing', 'get').mockReturnValue(true);
    const insert = () => view.state.tr.insertText('、');
    expect(view.someProp('handleTextInput', (handle) => handle(view, 17, 17, '、', insert))).toBeFalsy();
    vi.restoreAllMocks();
    cursorAt(18);
    await type('now');
    act(() => { editor.commands.setTextSelection({ from: 17, to: 21 }); });
    await type(',');
    expect(html()).toBe('<p><a href="mailto:abhilash@x.example">@Abhilash Kurian</a>,</p>');
  });

  // Breaks: a letter or a mark inside a name cuts its link in two; a missing vowel sign falls out of it.
  it('what is typed inside a name, and a vowel sign at its end, stays in its link', async () => {
    const { type, press, html, cursorAt, editor } = await open();
    await type('@abhi');
    press('Enter');
    cursorAt(10);
    await type('.');
    expect(html()).toBe('<p><a href="mailto:abhilash@x.example">@Abhilash. Kurian</a> </p>');
    act(() => { editor.commands.setContent('<p><a href="mailto:a@x.example">@अभिलाष</a></p>'); editor.commands.focus('end'); });
    await type('ा');
    expect(html()).toContain('@अभिलाषा</a>');
  });

  // THE wrong link: "@Abhilash" and the next words, another "@name" too, became one link to Abhilash.
  it('shortened to the first name, the next words are not part of it', async () => {
    list.mockImplementation(directory(ABHILASH, contact('neha@x.example', 'Neha Singh')));
    const { type, press, editor, html, names } = await open();
    await type('@abhi');
    press('Enter');
    act(() => { editor.commands.deleteRange({ from: 11, to: 18 }); }); // "Kurian ", as a deleted word takes it
    expect(html()).toBe('<p><a href="mailto:abhilash@x.example">@Abhilash</a> </p>');
    await type('@neha');
    expect(names()).toEqual(['Neha Singh']);
    press('Enter');
    expect(html()).toBe('<p><a href="mailto:abhilash@x.example">@Abhilash</a> <a href="mailto:neha@x.example">@Neha Singh</a> </p>');
  });

  // Breaks: "@Abhilash Kurian," is a link with its comma; or a letter that was
  // missing from the name, or the end of an ordinary link, can no longer be typed into it.
  it('a comma after it is not part of it, a letter is', async () => {
    const { type, press, editor, html, cursorAt } = await open();
    await type('@abhi');
    press('Enter');
    act(() => { editor.commands.deleteRange({ from: 17, to: 18 }); }); // the space
    await type(', hello');
    expect(html()).toBe('<p><a href="mailto:abhilash@x.example">@Abhilash Kurian</a>, hello</p>');
    cursorAt(17);
    await type('s');
    expect(html()).toContain('>@Abhilash Kurians</a>');
    act(() => { editor.commands.setContent('<p><a href="https://site.test/">our site</a></p>'); editor.commands.focus('end'); });
    await type('s,');
    expect(html()).toBe('<p><a href="https://site.test/">our sites,</a></p>');
  });
});

describe('closing the list', () => {
  // THE lost message: Escape for the list asked whether to discard the mail.
  it('Escape closes the list, keeps the text, and nothing behind it hears the key', async () => {
    const { type, press, rows, html } = await open();
    const behind = vi.fn();
    await type('@abhi');
    document.addEventListener('keydown', behind, true);
    press('Escape');
    document.removeEventListener('keydown', behind, true);
    expect(behind).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(0);
    expect(html()).toBe('<p>@abhi</p>');
    // It stays closed for this "@", and Enter is a new line again.
    await type('lash s');
    expect(rows()).toHaveLength(0);
    press('Enter');
    expect(onMention).not.toHaveBeenCalled();
    // The next one opens.
    await type('@abhi');
    expect(rows()).toHaveLength(2);
  });

  // Breaks: after an "@" that is nobody, the cursor cannot leave the line with the arrow keys, and Escape does nothing.
  it('with nobody found the arrow keys and Escape belong to the text and the composer', async () => {
    list.mockResolvedValue(answer());
    const { type, press } = await open('<p></p>', { ...everybody, people: [] });
    await type('@zz');
    expect(press('ArrowDown')).toBe(false);
    expect(press('ArrowUp')).toBe(false);
    const behind = vi.fn();
    document.addEventListener('keydown', behind, true);
    press('Escape');
    document.removeEventListener('keydown', behind, true);
    expect(behind).toHaveBeenCalledTimes(1);
  });

  // Breaks: with no list on screen the composer no longer hears Escape.
  it('leaves Escape alone while no list is open', async () => {
    const { type, press } = await open();
    const behind = vi.fn();
    await type('hello');
    document.addEventListener('keydown', behind, true);
    press('Escape');
    document.removeEventListener('keydown', behind, true);
    expect(behind).toHaveBeenCalledTimes(1);
  });

  // Breaks: the list stays over the page when the cursor goes to another field, or closes because another program came to the front.
  it('closes when the cursor leaves the text, not when the window does', async () => {
    const { type, rows, editor } = await open();
    await type('@abhi');
    const inWindow = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    act(() => { editor.view.dom.dispatchEvent(new FocusEvent('blur')); });
    expect(rows()).toHaveLength(2);
    inWindow.mockReturnValue(true);
    act(() => { editor.view.dom.dispatchEvent(new FocusEvent('blur')); });
    expect(rows()).toHaveLength(0);
  });

  // THE report once more: a look at the To field in the middle of a name, and
  // back, and this "@" never offered anybody again.
  it('opens again when the writing goes on', async () => {
    const { type, rows, editor, passes } = await open();
    await type('@ab');
    act(() => { editor.commands.blur(); });
    await passes(50);
    expect(rows()).toHaveLength(0);
    act(() => { editor.commands.focus('end'); });
    await passes(50);
    expect(rows()).toHaveLength(0);
    await type('hi');
    expect(rows()).toHaveLength(2);
  });

  // Breaks: the list is left on the page of a composer that is gone.
  it('goes with its composer', async () => {
    const { type, view } = await open();
    await type('@abhi');
    view.unmount();
    expect(document.querySelector('[role="listbox"]')).toBeNull();
  });
});

describe('a message with a mention in it', () => {
  const mentioned = async () => {
    const { type, press, editor, view } = await open('<p>Hi</p>');
    await type(' @abhi');
    press('Enter');
    await type('please');
    const html = editor.getHTML();
    view.unmount();
    return html;
  };

  // Breaks: a draft that is saved and opened again has lost whom the name means, or opens the list by itself.
  it('is the same after it was saved and opened again', async () => {
    const html = await mentioned();
    const { editor, rows } = await open(savedDraftHtml(html));
    expect(editor.getHTML()).toBe(html);
    expect(rows()).toHaveLength(0);
  });

  // Breaks: somebody whose program shows plain text reads a name glued to code, or no name.
  it('reads well as plain text', async () => {
    expect(mailTextPart(await mentioned())).toBe('Hi @Abhilash Kurian [abhilash@x.example] please');
  });
});

describe('text the user did not type just now', () => {
  // Breaks: opening a draft that ends in "@abhi", or a Polish answer, brings up a list, and the next Enter takes from it.
  it('opens no list', async () => {
    const { view, rows, editor } = await open('<p>Ask @abhi</p>');
    expect(rows()).toHaveLength(0);
    act(() => { editor.commands.setTextSelection(3); editor.commands.focus('end'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(rows()).toHaveLength(0);
    act(() => { editor.commands.blur(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    view.rerender(<RichTextEditor content="<p>Now @abhi</p>" onChange={onChange} mentions={everybody} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(rows()).toHaveLength(0);
  });

  // Breaks: a reopened draft opens the list when another program comes to the front, and Enter afterwards writes to somebody.
  it('opens none for old text when the window loses the focus', async () => {
    const { rows, editor, passes } = await open('<p>Ask @abhi</p>');
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    act(() => { editor.view.dom.dispatchEvent(new FocusEvent('blur')); });
    await passes(300);
    expect(rows()).toHaveLength(0);
  });

  // The same extra recipient as below, for what the editor completes itself after a paste, and for a drop.
  it('opens none for a paste with a link or a list, nor for dropped text', async () => {
    const { rows, editor, passes } = await open();
    act(() => { editor.view.pasteText('see https://site.test ask @abhi'); });
    await passes(300);
    expect(rows()).toHaveLength(0);
    act(() => { editor.commands.clearContent(); editor.view.pasteHTML('<ul><li><p>ask @abhi</p></li></ul>'); });
    await passes(300);
    expect(rows()).toHaveLength(0);
    act(() => { editor.commands.clearContent(); editor.view.dispatch(editor.state.tr.insertText('ask @abhi').setMeta('uiEvent', 'drop')); });
    await passes(300);
    expect(rows()).toHaveLength(0);
  });

  // THE extra recipient: after a paste that ends in "@abhi", Enter for a new line wrote to Abhilash.
  it('opens none for a paste, but for what is typed behind it', async () => {
    const { editor, press, passes, rows, type } = await open();
    act(() => { editor.view.pasteText('Our handle is @abhi'); });
    await passes(300);
    expect(rows()).toHaveLength(0);
    await type('s');
    expect(rows()).toHaveLength(2);
    press('Escape');
    press('Enter');
    expect(onMention).not.toHaveBeenCalled();
  });

  // The same extra recipient, for a text that is only made a list, or comes back with Undo.
  it('opens none when old text is formatted, or comes back with Undo', async () => {
    const { editor, press, passes, rows, type } = await open();
    act(() => { editor.view.pasteText('Our handle is @abhi'); });
    act(() => { editor.commands.toggleBulletList(); });
    await passes(300);
    expect(rows()).toHaveLength(0);
    // Without the empty line the editor puts behind a list at the end.
    act(() => { editor.commands.toggleBulletList(); });
    act(() => { editor.commands.toggleBulletList(); });
    await passes(300);
    expect(editor.isActive('bulletList')).toBe(true);
    expect(rows()).toHaveLength(0);
    act(() => { editor.commands.clearContent(); });
    await type('Our handle is @abhi');
    press('Escape');
    await passes(1000);
    press('Enter');
    act(() => { editor.commands.undo(); });
    await passes(300);
    expect(editor.getText()).toBe('Our handle is @abhi');
    expect(rows()).toHaveLength(0);
    act(() => { editor.commands.deleteRange({ from: 16, to: 20 }); });
    await passes(1000);
    act(() => { editor.commands.undo(); });
    await passes(300);
    expect(editor.getText()).toBe('Our handle is @abhi');
    expect(rows()).toHaveLength(0);
  });

  // The same extra recipient, for old text the user only came back to with Backspace, or shortened.
  it('opens none when Backspace leads back to old text', async () => {
    const { editor, press, passes, rows, type } = await open();
    const lineBack = async () => {
      act(() => { editor.commands.splitBlock(); });
      act(() => { editor.commands.joinBackward(); });
      await passes(300);
    };
    act(() => { editor.view.pasteText('Our handle is @abhil'); });
    await lineBack();
    expect(editor.getText()).toBe('Our handle is @abhil');
    expect(rows()).toHaveLength(0);
    act(() => { editor.commands.deleteRange({ from: 20, to: 21 }); });
    await passes(300);
    expect(rows()).toHaveLength(0);
    act(() => { editor.commands.clearContent(); });
    await type('Our handle is @abhi');
    press('Escape');
    await lineBack();
    expect(rows()).toHaveLength(0);
  });

  // The same at the end of a bullet, a quote and a heading, where Backspace puts whole paragraphs back in.
  it.each(['<ul><li><p>@abhi</p></li></ul><p></p>', '<blockquote><p>@abhi</p></blockquote><p></p>', '<h2>@abhi</h2><p></p>', '<ul><li><p>@abhi</p></li><li><p></p></li></ul>'])('nor does it in %s', async (content) => {
    const { press, passes, rows, editor, type } = await open(content);
    const last = editor.state.doc.content.size;
    act(() => { editor.commands.focus(last); });
    const line = () => editor.state.selection.$from.parent.textContent;
    for (let presses = 0; line() !== '@abhi' && presses < 4; presses++) press('Backspace');
    await passes(300);
    expect(line()).toBe('@abhi');
    expect(rows()).toHaveLength(0);
    await type('l');
    expect(rows()).toHaveLength(2);
  });

  // The same while an "@" that fits nobody is still being followed: a paste, or a click into old text.
  it('opens none for another "@" than the one being typed', async () => {
    list.mockImplementation(directory(ABHILASH));
    const { editor, passes, rows, type, cursorAt } = await open('<p>Our handle is @abhi</p><p></p>', { ...everybody, people: [] });
    await type('Follow @acme, ');
    act(() => { editor.view.pasteText('ask @abhi'); });
    await passes(300);
    expect(rows()).toHaveLength(0);
    await type(' @acme');
    cursorAt(20);
    await passes(300);
    expect(rows()).toHaveLength(0);
    // Typed on, it is the one.
    await type('l');
    expect(rows()).toHaveLength(1);
  });

  // Breaks: the list closes when its line is made a list, or when words are put in front of it.
  it('stays open while the text around the "@" changes', async () => {
    const { editor, passes, rows, type } = await open('<p>Ask</p>');
    await type(' @abhi');
    expect(rows()).toHaveLength(2);
    act(() => { editor.commands.toggleBulletList(); });
    await passes(300);
    expect(rows()).toHaveLength(2);
    act(() => { editor.view.dispatch(editor.state.tr.insertText('Please ', 3)); });
    await passes(300);
    expect(rows()).toHaveLength(2);
  });
});

describe('for a screen reader', () => {
  // Breaks: the list opens and moves, and somebody who cannot see it hears nothing.
  it('the text names the highlighted row, only while the list is open', async () => {
    const { type, press, text, view } = await open();
    await type('@abhi');
    press('ArrowDown');
    expect(document.getElementById(text.getAttribute('aria-activedescendant')!)!.textContent).toContain('Abhinav');
    expect(view.find('[role="listbox"]')!.id).toBe(text.getAttribute('aria-controls'));
    press('Escape');
    expect(text.hasAttribute('aria-activedescendant')).toBe(false);
    expect(text.hasAttribute('aria-controls')).toBe(false);
  });
});

describe('findMention', () => {
  const at = async (content: string, position?: number) => {
    const { editor } = await open(content);
    return findMention(editor.state.doc.resolve(position ?? editor.state.doc.content.size - 1));
  };

  // Breaks: the wrong stretch of text is replaced by the name.
  it.each([
    ['<p>Hi @abhi</p>', 'abhi', 4, 9],
    ['<p>Hi @Anna Maria de Sou</p>', 'Anna Maria de Sou', 4, 22],
    ['<p>(@abhi</p>', 'abhi', 2, 7],
    ['<p>पूछो @अभि</p>', 'अभि', 6, 10],
    ['<p>one<br>@abhi</p>', 'abhi', 5, 10],
    ['<p>x</p><ul><li><p>@abhi</p></li></ul>', 'abhi', 6, 11],
    ['<p>@abhi@x.example</p>', 'abhi@x.example', 1, 16],
  ])('finds the name in %s', async (content, query, from, to) => {
    const { editor } = await open(content);
    let end = 0;
    editor.state.doc.descendants((node, pos) => { if (node.isText) end = pos + node.nodeSize; });
    expect(findMention(editor.state.doc.resolve(end))).toEqual({ query, text: `@${query}`, range: { from, to } });
  });

  // Breaks: a name typed in front of a word is looked up together with that word, and nobody has such a name.
  it('ends at the cursor', async () => {
    expect(await at('<p>@abhilash please</p>', 4)).toEqual({ query: 'ab', text: '@ab', range: { from: 1, to: 4 } });
  });

  // Breaks: a whole sentence is taken for a name.
  it.each([
    '<p>@ abhi</p>', '<p>@abhi &nbsp;and</p>', '<p>@one two three four five</p>', `<p>@${'a'.repeat(41)}</p>`,
    '<p>a@x.example</p>', '<p>नेहा@x.example</p>', '<p>@abhi<br>next</p>', '<p>no at all</p>',
  ])('finds none in %s', async (content) => {
    expect(await at(content)).toBeNull();
  });

  // Breaks: typing at the end of a very long paragraph gets slower with its length.
  it('reads only the end of a long paragraph', async () => {
    const { editor } = await open(`<p>${'word @x '.repeat(2_000)}@abhi</p>`);
    const $end = editor.state.doc.resolve(editor.state.doc.content.size - 1);
    const read = vi.spyOn($end.parent, 'textBetween');
    expect(findMention($end)).toMatchObject({ query: 'abhi' });
    expect(read.mock.calls.every(([from, to]) => to - from < 100)).toBe(true);
  });
});
