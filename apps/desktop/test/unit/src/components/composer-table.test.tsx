// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { mailTextPart } from '@sarvinbox/core/html-text';
import type { Editor } from '@tiptap/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RichTextEditor } from '../../../../src/components/RichTextEditor';
import { convertToEmailHtml } from '../../../../src/utils/email-html';
import { act, render, settle } from '../../../helpers/render';

/**
 * Tables in a message being written. What breaks if this file goes red (W7): a
 * pasted price list becomes "ItemPriceChair120", and a draft with a table that
 * was begun on a phone is saved back like that, on every device.
 */

// As Google Sheets, Excel and a phone's mail app write them.
const SHEETS = '<google-sheets-html-origin><style>td {border: 1px solid #cccccc;}</style><table xmlns="http://www.w3.org/1999/xhtml" cellspacing="0" cellpadding="0" dir="ltr" border="1" style="table-layout:fixed;font-size:10pt;width:0px;border-collapse:collapse;border:none"><colgroup><col width="100"/><col width="100"/></colgroup><tbody><tr style="height:21px;"><td style="overflow:hidden;padding:2px 3px;vertical-align:bottom;">Item</td><td style="background-color:#ffff00;text-align:right;">Price</td></tr><tr><td>Chair</td><td>120</td></tr></tbody></table>';
const EXCEL = "<table border=0 cellpadding=0 cellspacing=0 width=128 style='border-collapse:collapse;width:96pt'><col width=64 span=2 style='width:48pt'><tr height=20><td height=20 class=xl65 width=64>Item</td><td width=64>Price</td></tr><tr><td>Chair</td><td align=right>120</td></tr></table>";
const PHONE = '<p>Plan:</p><table><tr><th>Mon</th><th>Tue</th></tr><tr><td>1</td><td>2</td></tr></table><p>Bye</p>';

// Chromium's older name for it, which ProseMirror reads the style sheet of a paste by.
Object.defineProperty(CSSStyleSheet.prototype, 'rules', { configurable: true, get(this: CSSStyleSheet) { return this.cssRules; } });

let mounted: ReturnType<typeof render> | null = null;
afterEach(() => { mounted?.unmount(); mounted = null; });

const change = vi.fn<(html: string, text: string) => void>();
async function open(content: string): Promise<Editor> {
  change.mockClear();
  mounted = render(<RichTextEditor content={content} onChange={change} />);
  await settle();
  return (mounted.find('.ProseMirror') as unknown as { editor: Editor }).editor;
}
const rows = (html: string) => [...new DOMParser().parseFromString(html, 'text/html').querySelectorAll('tr')]
  .map((row) => [...row.querySelectorAll('td, th')].map((cell) => cell.textContent));

describe('a table in the message', () => {
  // Breaks: the cells run together, without a word.
  it.each([['Google Sheets', SHEETS], ['Excel', EXCEL]])('pasted from %s keeps its rows and columns, up to the mail sent', async (_from, html) => {
    const editor = await open('<p></p>');
    act(() => { editor.view.pasteHTML(html); });
    const written = change.mock.lastCall![0];
    expect(rows(written)).toEqual([['Item', 'Price'], ['Chair', '120']]);
    const sent = convertToEmailHtml(written);
    expect(rows(sent)).toEqual([['Item', 'Price'], ['Chair', '120']]);
    expect(mailTextPart(sent)).toMatch(/Item\s+Price\s*\n\s*Chair\s+120/);
    expect(sent).toContain('<table');
  });

  // Breaks: a draft with a table is flattened by being opened and saved.
  it('of a draft from another device is shown whole, and still there after an edit', async () => {
    const editor = await open(PHONE);
    expect(rows(mounted!.find('.ProseMirror')!.innerHTML)).toEqual([['Mon', 'Tue'], ['1', '2']]);
    act(() => { editor.commands.insertContentAt(1, 'New '); });
    const written = change.mock.lastCall![0];
    expect(written).toMatch(/^<p>New Plan:<\/p><table><tbody><tr><th><p>Mon<\/p><\/th>/);
    expect(rows(written)).toEqual([['Mon', 'Tue'], ['1', '2']]);
    expect(written).toContain('<p>Bye</p>');
  });

  // Breaks: the lines, the widths or the colours of a table are gone at its recipient.
  it('keeps how it looks', async () => {
    const editor = await open('<table border="1" cellpadding="4" width="100%" bgcolor="#eeeeee" style="border-collapse: collapse"><tr><td colspan="2" align="right" valign="top" width="50%" style="border-bottom: 2px solid red; padding: 3px">a</td></tr></table>');
    const { body } = new DOMParser().parseFromString(editor.getHTML(), 'text/html');
    const attributes = (selector: string) => Object.fromEntries([...body.querySelector(selector)!.attributes].map(({ name, value }) => [name, value]));
    expect(attributes('table')).toMatchObject({ border: '1', cellpadding: '4', width: '100%', bgcolor: '#eeeeee', style: expect.stringContaining('border-collapse: collapse') });
    expect(attributes('td')).toMatchObject({ colspan: '2', align: 'right', valign: 'top', width: '50%' });
    expect(attributes('td').style).toContain('padding: 3px');
    const line = body.querySelector<HTMLElement>('td')!.style;
    expect([line.borderBottomWidth, line.borderBottomStyle, line.borderBottomColor]).toEqual(['2px', 'solid', 'red']);
  });

  // Breaks: the cells of a stranger's message load a picture as the draft opens
  // (their sender learns of it), cover the composer, or hang it with an endless span.
  it('takes nothing from a cell that loads, leaves its place or never ends', async () => {
    const editor = await open('<table onclick="x()" width="expression(1)"><tr><td colspan="99999999" rowspan="-3" style="background: url(https://track.test/a.png); position: fixed; top: 0; color: red" background="https://track.test/b.png">a</td></tr></table>');
    const html = editor.getHTML();
    expect(html).not.toMatch(/track\.test|position|onclick|expression|rowspan/);
    expect(html).toContain('colspan="100"');
    expect(html).toContain('color: red');
  });

  // Breaks: a table inside a table (a newsletter being forwarded) loses its inner one, or a caption its words.
  it('keeps a table within a table, and a caption', async () => {
    const editor = await open('<table><caption>Prices</caption><tr><td><table><tr><td>in</td><td>ner</td></tr></table></td><td>outer</td></tr></table>');
    expect(editor.getHTML()).toMatch(/<td><table><tbody><tr><td><p>in<\/p><\/td><td><p>ner<\/p><\/td><\/tr><\/tbody><\/table><\/td>/);
    expect(editor.getText()).toContain('Prices');
    expect(editor.getText()).toContain('outer');
  });

  // Breaks: every row of a sent table stands a paragraph's space apart from the next.
  it('is sent with its rows close together, and text outside it as before', () => {
    const sent = convertToEmailHtml('<p>Hi</p><table><tbody><tr><td><p style="text-align: center">a</p></td></tr></tbody></table>');
    const { body } = new DOMParser().parseFromString(sent, 'text/html');
    expect(body.querySelector<HTMLElement>('td p')!.style.margin).toMatch(/^0(px)?$/);
    expect(body.querySelector<HTMLElement>('td p')!.style.textAlign).toBe('center');
    expect(sent).toContain('<p style="margin: 0 0 10px 0;">Hi</p>');
  });

  // Breaks (LT-067): a price list from a web page has lines in the composer and arrives
  // without any, its words close together ("ItemPrice").
  describe('pasted', () => {
    const SIDES = ['top', 'right', 'bottom', 'left'];
    const looks = (html: string) => [...new DOMParser().parseFromString(html, 'text/html').querySelectorAll<HTMLElement>('td, th')].map(({ style }) => ({
      lines: SIDES.map((side) => ['width', 'style', 'color'].map((part) => style.getPropertyValue(`border-${side}-${part}`)).join(' ').trim()),
      room: SIDES.map((side) => style.getPropertyValue(`padding-${side}`)),
    }));
    const table = (attributes: string, ...styles: string[]) => `<table${attributes}><tbody><tr>${styles.map((style) => `<td${style && ` style="${style}"`}><p>a</p></td>`).join('')}</tr></tbody></table>`;
    /** The message after `html` was pasted into an empty one. */
    const pasted = async (html: string) => {
      const editor = await open('<p></p>');
      act(() => { editor.view.pasteHTML(html); });
      const written = change.mock.lastCall![0];
      mounted!.unmount();
      return written;
    };
    const ours = (line: string) => /^1px solid (?:#cccccc|rgb\(204, 204, 204\))$/.test(line);

    it('without lines of its own, it gets some, and room around its words: in the message, its draft and the mail', async () => {
      const written = await pasted('<h1>Prices</h1><ul><li><p>x</p><table><tr><td>in a list</td></tr></table></li></ul><table><tr><th>Item</th><th>Price</th></tr><tr><td>Chair</td><td>120</td></tr></table>');
      expect(looks(written)).toHaveLength(5);
      for (const { lines, room } of looks(written)) {
        expect(lines.every(ours), lines.join()).toBe(true);
        expect(room).toEqual(['7px', '7px', '7px', '7px']);
      }
      expect(written).toContain('<table style="border-collapse: collapse;">');
      expect(looks(convertToEmailHtml(written))).toEqual(looks(written));
      // Reopened from Drafts, and pasted once more, it is the same table.
      expect((await open(written)).getHTML()).toBe(written);
      mounted!.unmount();
      expect(await pasted(written)).toBe(written);
    });

    it('it keeps the room and the colours it brings', async () => {
      expect(looks(await pasted(table('', 'padding-left: 3px', '')))[0]!.room).toEqual(['7px', '7px', '7px', '3px']);
      const [cell] = looks(await pasted(table(' cellpadding="4"', '')));
      expect(cell!.lines.every(ours)).toBe(true);
      expect(cell!.room).toEqual(['', '', '', '']);
      expect(await pasted(table(' style="border-collapse: separate; color: red" bgcolor="#eeeeee"', ''))).toMatch(/<table bgcolor="#eeeeee" style="color: red; border-collapse: separate;">/);
    });

    // Breaks: a signature, a newsletter or a sheet is drawn over with a grid it was made without.
    it.each([
      ['no border', table(' border="0" cellpadding="0"', '')],
      ['no border, and room', table(' border="0" cellpadding="5"', '')],
      ['no room, as tables that only arrange do', table(' cellpadding="0" cellspacing="0"', '', '')],
      ['a border', table(' border="1"', '')],
      ['no border in its style', table(' style="border: none"', '')],
      ['no border in a cell', table('', 'border: none', '')],
      // How Chromium holds `border: none`: nothing to read as a whole or side by side.
      ['no border in a cell, in parts', table('', 'border-style: none', '')],
      ['a line under its header', table('', 'border-bottom: 2px solid red', '')],
      ['a quoted message around it', `<blockquote>${table('', '')}</blockquote>`],
      ['other tables in it', `<table><tbody><tr><td>${table('', '')}</td><td><p>b</p></td></tr></tbody></table>`],
    ])('it stays as it came with %s', async (_what, html) => {
      const editor = await open(html);
      const asItCame = editor.getHTML();
      mounted!.unmount();
      expect(looks(asItCame).length).toBeGreaterThan(0);
      expect(await pasted(html)).toContain(asItCame);
    });

    // Breaks: a draft begun in Gmail or on a phone goes out with grey lines drawn into its
    // signature, or into the message it forwards (Gmail marks that with words only).
    it.each([
      ['a signature', `<p>Hi</p>${table(' border="0" cellpadding="0" cellspacing="0"', '', '')}`],
      ['a forward', `<div dir="ltr">See below<br><div class="gmail_quote"><div class="gmail_attr">---------- Forwarded message ---------<br>From: Tina</div>${table('', '', '')}</div></div>`],
    ])('it is not taken for one that %s of another mail program has', async (_what, draft) => {
      const editor = await open(draft);
      act(() => { editor.commands.insertContentAt(1, 'New '); });
      const sent = convertToEmailHtml(change.mock.lastCall![0]);
      expect(looks(sent)).toHaveLength(2);
      for (const cell of looks(sent)) expect(cell).toEqual({ lines: ['', '', '', ''], room: ['', '', '', ''] });
    });

    // Breaks: the composer shows lines the mail does not have (LT-067), or does not show where the cells are.
    it.each([
      ['dashed', table(' border="0"', '')],
      ['dashed', table('', '')],
      ['solid', table(' border="1"', '')],
      ['dashed', `<table border="1"><tbody><tr><td><p>x</p>${table('', 'color: red')}</td></tr></tbody></table>`],
      ['solid', table('', 'border: 1px solid #cccccc')],
    ])('in the composer its lines are %s: %s', async (line, html) => {
      const css = readFileSync(resolve(__dirname, '../../../../src/index.css'), 'utf8');
      const style = document.head.appendChild(document.createElement('style'));
      style.textContent = css.slice(css.indexOf('/* A table being written'), css.indexOf('/* In the window\'s bottom left')).split('hsl(var(--border))').join('gray');
      await open(html);
      const cell = [...mounted!.all('.tiptap td')].at(-1)!;
      expect(getComputedStyle(cell).borderTopStyle).toBe(line);
      style.remove();
    });
  });
});
