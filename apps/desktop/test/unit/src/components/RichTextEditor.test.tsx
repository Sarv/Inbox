// @vitest-environment happy-dom
import type { Editor } from '@tiptap/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { EMPTY_EDITOR_HTML, RichTextEditor } from '../../../../src/components/RichTextEditor';
import { notifyRemoteImageModeChanged } from '../../../../src/utils/remote-images';
import { act, fire, render, settle, typeInto } from '../../../helpers/render';

/**
 * The compose body's placeholder.
 *
 * What breaks if this file goes red: a new message opens on a blank, unlabeled
 * body with stray empty lines above the cursor. TipTap only draws the
 * placeholder while the whole document is empty, so any seed body with more
 * than one empty paragraph silently hides it.
 */

let mounted: ReturnType<typeof render> | null = null;

afterEach(() => {
  mounted?.unmount();
  mounted = null;
});

const mountEditor = async (content: string) => {
  mounted = render(
    <RichTextEditor content={content} onChange={() => {}} placeholder="Compose your message..." />,
  );
  await settle();
  return mounted;
};

describe('RichTextEditor placeholder', () => {
  // Regression: new-message seed was three empty paragraphs, which hid the placeholder.
  it('shows the placeholder for the empty seed body a new message opens with', async () => {
    const view = await mountEditor(EMPTY_EDITOR_HTML);
    const paragraphs = view.all('.ProseMirror p');
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0].classList.contains('is-editor-empty')).toBe(true);
    expect(paragraphs[0].getAttribute('data-placeholder')).toBe('Compose your message...');
  });

  // Guards the other direction: the placeholder must not overlay text the user wrote.
  it('hides the placeholder once the body has content', async () => {
    const view = await mountEditor('<p>Hello</p>');
    expect(view.find('.ProseMirror p.is-editor-empty')).toBeNull();
  });
});

describe('RichTextEditor opening a saved draft', () => {
  // Breaks (compose-4): a reopened draft loses its bold text, link, list or
  // alignment in the editor, or opening it counts as editing it.
  it('shows what it wrote, unchanged and without reporting an edit', async () => {
    const written = '<h2>Plan</h2><p>Hi <strong>all</strong>, <a target="_blank" rel="noopener noreferrer nofollow" class="text-primary underline" href="https://example.test/x">this</a></p><ul><li><p>one</p></li></ul><p style="text-align: center;">end</p>';
    const onChange = vi.fn();
    mounted = render(<RichTextEditor content={written} onChange={onChange} />);
    await settle();
    expect(mounted.find('.ProseMirror')!.innerHTML).toBe(written);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('RichTextEditor and the pictures of a quoted message', () => {
  const OWN = '<p>Look</p><img class="max-w-full h-auto" src="https://mine.test/photo.png">';
  const QUOTE = '<blockquote><p>Sale</p><img class="max-w-full h-auto" src="https://track.test/a.png?x=1&amp;y=2" alt="Shoes" width="600"><img class="max-w-full h-auto" src="//track.test/b.png"></blockquote><p>late</p><img class="max-w-full h-auto" src="http://track.test/c.png"><p>end</p>';
  /** Every address an <img> of the app's own document was given: each one is a request. */
  let loaded: string[];
  let change: Mock<(html: string, text: string) => void>;
  const editorOf = (view: ReturnType<typeof render>) => (view.find('.ProseMirror') as unknown as { editor: Editor }).editor;
  const open = async (content: string) => {
    change = vi.fn();
    mounted = render(<RichTextEditor content={content} onChange={change} />);
    await settle();
    return mounted;
  };
  const lastHtml = () => change.mock.lastCall![0];

  beforeEach(() => {
    loaded = [];
    const set = Element.prototype.setAttribute;
    vi.spyOn(Element.prototype, 'setAttribute').mockImplementation(function setAttribute(this: Element, name: string, value: string) {
      if (this.tagName === 'IMG' && name === 'src' && this.ownerDocument === document) loaded.push(value);
      set.call(this, name, value);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    notifyRemoteImageModeChanged();
  });

  // Breaks: opening a saved forward, or typing in it, tells the sender of the
  // forwarded newsletter that it was opened.
  it('loads none of them, and says so', async () => {
    const view = await open(OWN + QUOTE);
    expect(change).not.toHaveBeenCalled(); // opening it is not an edit
    act(() => { editorOf(view).commands.insertContentAt(1, 'Dear all, '); });
    expect(change).toHaveBeenCalled();
    expect(new Set(loaded)).toEqual(new Set(['https://mine.test/photo.png']));
    expect(view.find('.ProseMirror')!.textContent).toContain('Sale');
    expect(view.container.textContent).toContain('Pictures in the quoted message are not loaded here');
  });

  // Breaks (compose-4): the message goes out, and is saved, without the pictures
  // the user is passing on.
  it('hands every one of them back with its address', async () => {
    const view = await open(OWN + QUOTE);
    act(() => { editorOf(view).commands.insertContentAt(1, 'Dear all: '); });
    expect(lastHtml()).toBe((OWN + QUOTE).replace('<p>Look', '<p>Dear all: Look'));
    // The app hands the HTML back after every key: that is not new content.
    act(() => { editorOf(view).commands.setTextSelection(5); });
    view.rerender(<RichTextEditor content={lastHtml()} onChange={change} />);
    expect(change).toHaveBeenCalledTimes(1);
    expect(editorOf(view).state.selection.from).toBe(5); // the cursor stays where the user types
  });

  // Breaks: the pictures inside a forwarded message are gone from the reopened
  // draft at the first key, and nobody is told.
  it('keeps embedded ones, above the quote and in it', async () => {
    const embedded = '<img class="max-w-full h-auto" src="data:image/png;base64,AA==">';
    const written = `<p>Look</p>${embedded}<blockquote><p>Sale</p>${embedded}</blockquote><p>end</p>`;
    const view = await open(written);
    expect(change).not.toHaveBeenCalled();
    act(() => { editorOf(view).commands.insertContentAt(1, 'x'); });
    expect(lastHtml()).toBe(written.replace('Look', 'xLook'));
    expect(view.container.textContent).not.toContain('are not loaded here');
  });

  // Breaks: a picture pasted from a web page shows here and never reaches the
  // reader; or one moved within the message is lost.
  it('takes no embedded picture from a paste, except its own', async () => {
    const view = await open('<p>x</p>');
    const paste = (html: string) => act(() => { editorOf(view).view.pasteHTML(html); });
    paste('<p>From the web</p><img src="data:image/png;base64,BB=="><img src="https://web.test/a.png">');
    expect(lastHtml()).toContain('From the web');
    expect(lastHtml()).toContain('https://web.test/a.png');
    expect(lastHtml()).not.toContain('base64');
    paste('<img data-pm-slice="0 0 []" src="data:image/png;base64,CC==">');
    expect(lastHtml()).toContain('base64,CC==');
  });

  // Breaks: a quoted picture that is moved with cut and paste is loaded, or lost.
  it('holds a pasted copy as well', async () => {
    const view = await open(QUOTE);
    const copied = view.find('.ProseMirror img')!.outerHTML;
    view.rerender(<RichTextEditor content="<p>empty</p>" onChange={change} />);
    act(() => { editorOf(view).commands.insertContent(copied); });
    expect(lastHtml()).toContain('src="https://track.test/a.png?x=1&amp;y=2"');
    expect(loaded).toEqual([]);
  });

  // Breaks: text that looks like the app's own marking is changed in the message.
  it('leaves text that spells it out alone', async () => {
    const view = await open(QUOTE);
    const written = '<img class="max-w-full h-auto" data-remote-src="x">';
    act(() => { editorOf(view).commands.insertContentAt(1, { type: 'text', text: written }); });
    expect(lastHtml()).toContain('&lt;img class="max-w-full h-auto" data-remote-src="x"&gt;');
  });

  // Breaks: a user who always loads remote images sees none of them while writing.
  it('shows them to a user who always loads remote images', async () => {
    localStorage.setItem('sarvinbox-settings', JSON.stringify({ remoteImageMode: 'always' }));
    notifyRemoteImageModeChanged();
    const view = await open(QUOTE);
    expect(loaded.length).toBeGreaterThan(0);
    expect(view.container.textContent).not.toContain('are not loaded here');
  });

  // Breaks: a message without a quote says something about quoted pictures.
  it('says nothing when there are none', async () => {
    const view = await open(OWN);
    expect(view.container.textContent).not.toContain('are not loaded here');
    act(() => { editorOf(view).commands.insertContentAt(1, 'x'); });
    expect(view.container.textContent).not.toContain('are not loaded here');
  });
});

describe('RichTextEditor and the format bar over the text', () => {
  const editorOf = (view: ReturnType<typeof render>) => (view.find('.ProseMirror') as unknown as { editor: Editor }).editor;

  /** The editor in a scrolling area from 100 to 400, scrolled down by 200, with a bar of `bar.height` over its top. */
  const openScrolled = async (bar: { height: number }) => {
    const view = await mountEditor('<p>one</p><p>two</p>');
    const area = view.container;
    const place = (element: HTMLElement, top: number, height: number) => {
      vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, top, 500, height));
      for (const size of ['offsetHeight', 'clientHeight'] as const) vi.spyOn(element, size, 'get').mockReturnValue(height);
    };
    view.all('div, p').forEach((element) => place(element as HTMLElement, -100, 2000));
    place(area, 100, 300);
    vi.spyOn(view.find('.sticky') as HTMLElement, 'offsetHeight', 'get').mockImplementation(() => bar.height);
    area.scrollTop = 200;
    // The editor only follows a cursor that is in it.
    document.getSelection()!.collapse(view.find('.ProseMirror p')!.firstChild, 1);
    /** Where the cursor's line stands after the editor brought it into view. */
    const cursorAt = (top: number) => {
      const before = area.scrollTop;
      vi.spyOn(editorOf(view).view, 'coordsAtPos').mockReturnValue({ top, bottom: top + 18, left: 10, right: 10 });
      act(() => { editorOf(view).commands.scrollIntoView(); });
      return top - (area.scrollTop - before);
    };
    return cursorAt;
  };
  afterEach(() => { vi.restoreAllMocks(); });

  // Breaks (LT-049): the line one writes in, or moves to with the arrow keys, is under
  // the format bar and cannot be seen.
  it('keeps the line with the cursor clear of it', async () => {
    const cursorAt = await openScrolled({ height: 41 });
    expect(cursorAt(110)).toBeGreaterThanOrEqual(141);
    expect(cursorAt(138)).toBeGreaterThanOrEqual(141);
    // One that can be seen already stays where it is.
    expect(cursorAt(200)).toBe(200);
    expect(cursorAt(395)).toBeLessThanOrEqual(400 - 18);
  });

  // Breaks: the same in a narrow window, where the bar takes a second row while one writes.
  it('keeps it clear of a bar that became two rows high', async () => {
    const bar = { height: 41 };
    const cursorAt = await openScrolled(bar);
    bar.height = 73;
    expect(cursorAt(150)).toBeGreaterThanOrEqual(173);
  });

  // Breaks: on a screen scaled to 125 % the text passing under the bar flickers in a thin
  // line over it. Measured in the app; here only that the bar still lies over that edge.
  it('lies one pixel over the edge of the area', async () => {
    const bar = (await mountEditor('<p>one</p>')).find('.sticky')!;
    for (const name of ['-top-px', 'pt-px', 'bg-background']) expect(bar.classList.contains(name)).toBe(true);
  });
});

describe('RichTextEditor and Undo', () => {
  const undo = () => mounted!.find('button[aria-label^="Undo"]') as HTMLButtonElement;
  const text = () => mounted!.find('.ProseMirror')!.textContent;

  // Breaks (LT-069): Undo is offered in a reply nobody has written in, and does nothing.
  it.each([
    ['an empty reply', ''],
    ['a new message', EMPTY_EDITOR_HTML],
    ['a draft of another mail program', '<div>Hello <b>Neha</b></div>'],
  ])('has nothing to take back in %s', async (_name, content) => {
    await mountEditor(content);
    expect(undo().disabled).toBe(true);
  });

  // Breaks: whoever takes back everything they wrote cannot bring it back again, as the
  // empty text of the message is put in the place of the same empty text.
  it('keeps Redo when everything written was taken back', async () => {
    const view = await mountEditor('');
    const { editor } = view.find('.ProseMirror') as unknown as { editor: Editor };
    act(() => { editor.commands.insertContent('typed'); });
    view.rerender(<RichTextEditor content={editor.getHTML()} onChange={() => {}} />);
    act(() => { undo().click(); });
    view.rerender(<RichTextEditor content="" onChange={() => {}} />);
    act(() => { (view.find('button[aria-label^="Redo"]') as HTMLButtonElement).click(); });
    expect(text()).toBe('typed');
  });

  // Breaks: a text the user let Polish replace, or their last words, cannot be brought back.
  it.each(['', '<p>my own words</p>'])('takes back a text put in the place of "%s"', async (content) => {
    const view = await mountEditor(content);
    const before = text();
    view.rerender(<RichTextEditor content="<p>polished</p>" onChange={() => {}} />);
    expect(text()).toBe('polished');
    expect(undo().disabled).toBe(false);
    act(() => { undo().click(); });
    expect(text()).toBe(before);
  });
});

describe('RichTextEditor links', () => {
  const HREF = 'https://example.com/shop';
  const linked = (href: string, text: string) => `<a target="_blank" rel="noopener noreferrer nofollow" class="text-primary underline" href="${href}">${text}</a>`;
  let change: Mock<(html: string, text: string) => void>;
  const open = async (content: string, choose: (editor: Editor) => void = () => {}) => {
    change = vi.fn();
    mounted = render(<RichTextEditor content={content} onChange={change} />);
    await settle();
    act(() => choose((mounted!.find('.ProseMirror') as unknown as { editor: Editor }).editor));
    return mounted;
  };
  const body = () => mounted!.find('.ProseMirror')!.innerHTML;
  const field = () => mounted!.find('[role="dialog"] input') as HTMLInputElement;
  const press = async (name: string) => {
    fire(mounted!.byLabel(name) ?? mounted!.all('[role="dialog"] button').find((b) => b.textContent === name) ?? null, 'click');
    await settle();
  };

  // THE regression: the button asked with window.prompt, which Electron does not have. Nothing happened.
  it('puts one on the chosen words', async () => {
    await open('<p>See our shop now</p>', (editor) => editor.commands.setTextSelection({ from: 5, to: 13 }));
    await press('Add Link');
    expect(field().value).toBe('');
    typeInto(field(), 'example.com/shop');
    fire(field(), 'keydown', { key: 'Enter' });
    await settle();
    expect([body(), mounted!.find('[role="dialog"]')]).toEqual([`<p>See ${linked(HREF, 'our shop')} now</p>`, null]);
    expect(change.mock.lastCall![0]).toContain(`href="${HREF}"`);
  });

  // Breaks: with nothing chosen the dialog closes and the message is as it was.
  it('writes the address where nothing is chosen, and typing goes on without the link', async () => {
    await open('<p>Mail:</p>', (editor) => editor.commands.focus('end'));
    await press('Add Link');
    typeInto(field(), 'anna@example.com');
    await press('Add link');
    expect(body()).toBe(`<p>Mail:${linked('mailto:anna@example.com', 'anna@example.com')}</p>`);
    const { editor } = mounted!.find('.ProseMirror') as unknown as { editor: Editor };
    act(() => editor.view.dispatch(editor.state.tr.insertText(' today')));
    expect(body()).toBe(`<p>Mail:${linked('mailto:anna@example.com', 'anna@example.com')} today</p>`);
  });

  // Breaks: a wrong address cannot be put right, or a link taken off, from the button that made it.
  it('changes and removes the one the cursor is in, all of it', async () => {
    await open(`<p>Our <a href="${HREF}">shop</a></p>`, (editor) => editor.commands.setTextSelection(7));
    await press('Edit Link');
    expect([field().value, mounted!.find('[role="dialog"] h3')!.textContent]).toEqual([HREF, 'Edit link']);
    typeInto(field(), 'https://example.org');
    await press('Save');
    expect(body()).toBe(`<p>Our ${linked('https://example.org/', 'shop')}</p>`);
    await press('Edit Link');
    typeInto(field(), '');
    await press('Save');
    expect(body()).toBe('<p>Our shop</p>');
  });

  // Breaks: a script address is sent as a link; or Escape closes the message with the dialog, or Enter sends it.
  it('takes web and mail addresses only, and keeps its keys to itself', async () => {
    const under = vi.fn();
    document.addEventListener('keydown', under);
    await open('<p>word</p>', (editor) => editor.commands.selectAll());
    await press('Add Link');
    typeInto(field(), 'javascript:alert(1)');
    fire(field(), 'keydown', { key: 'Enter' });
    expect(mounted!.find('[role="dialog"] [role="alert"]')!.textContent).toBe('Enter a web address (http or https) or an email address.');
    expect(field().getAttribute('aria-invalid')).toBe('true');
    typeInto(field(), 'javascript');
    expect(mounted!.find('[role="dialog"] [role="alert"]')).toBeNull();
    fire(field(), 'keydown', { key: 'Escape' });
    await settle();
    document.removeEventListener('keydown', under);
    expect([body(), mounted!.find('[role="dialog"]'), change.mock.calls.length, under.mock.calls.length]).toEqual(['<p>word</p>', null, 0, 0]);
  });

  // Breaks: a slip of the mouse takes the address away.
  it('stays when one presses beside it with an address typed', async () => {
    await open('<p>word</p>');
    await press('Add Link');
    const beside = async () => { const back = mounted!.find('[role="dialog"]'); fire(back, 'mousedown'); fire(back, 'click'); await settle(); };
    typeInto(field(), 'example.com');
    await beside();
    expect(field().value).toBe('example.com');
    await press('Cancel');
    expect([mounted!.find('[role="dialog"]'), body()]).toEqual([null, '<p>word</p>']);
    await press('Add Link');
    await beside();
    expect(mounted!.find('[role="dialog"]')).toBeNull();
  });
});
