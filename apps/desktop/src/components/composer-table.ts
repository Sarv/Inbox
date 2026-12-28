import { Fragment, Slice, type Node as WrittenNode } from '@tiptap/pm/model';
import { mergeAttributes, Node } from '@tiptap/react';

/**
 * Tables in a message being written: pasted from a spreadsheet, or in a draft
 * begun in another mail app. The editor had no part for them, so it joined the
 * cells ("ItemPriceChair120") and the next save wrote that over the good draft.
 *
 * Small on purpose: a table is kept, its cells can be written in, and it goes
 * out as it stands in the message. Rows and columns cannot be added. TipTap's own
 * table extension is not used, because its table map builds a grid as wide as a
 * cell claims to be, and the cells of a quoted message are a stranger's.
 */

/** Attributes of old, which mail still uses: a plain size, number or word. */
const PLAIN_VALUE = /^[\w#%.-]{1,32}$/;
/** The widest a cell may say it is; mail never needs more. */
const MAX_SPAN = 100;

/** What of a cell's or a table's own style is kept. Nothing here can load anything or leave its place. */
const KEPT_STYLES = [
  'width', 'height', 'text-align', 'vertical-align', 'white-space', 'color', 'background-color',
  'font-weight', 'font-size', 'border-collapse', 'border-spacing',
];
const SIDES = ['top', 'right', 'bottom', 'left'];

function keptStyle(element: HTMLElement): string | null {
  const read = (names: string[]) => names.flatMap((name) => {
    const value = element.style.getPropertyValue(name);
    return value && !/url\(|expression|var\(/i.test(value) ? [`${name}: ${value}`] : [];
  });
  // One value for all four sides, or side by side. Chromium has no value to read for
  // `border: none`, only its style: dropped, a table made without lines would be taken for
  // one that says nothing about them.
  const sided = (name: string) => {
    const whole = read([name]);
    return whole.length > 0 ? whole : SIDES.map((side) => `${name}-${side}`).flatMap((part) =>
      (element.style.getPropertyValue(`${part}-style`) === 'none' ? [`${part}: none`] : read([part])));
  };
  const kept = [...read(KEPT_STYLES), ...sided('padding'), ...sided('border')];
  return kept.length > 0 ? kept.join('; ') : null;
}

const plain = (name: string) => ({
  default: null,
  parseHTML: (element: HTMLElement) => {
    const value = element.getAttribute(name);
    return value !== null && PLAIN_VALUE.test(value) ? value : null;
  },
});
const span = (name: string) => ({
  default: null,
  parseHTML: (element: HTMLElement) => {
    const value = Number.parseInt(element.getAttribute(name) ?? '', 10);
    return value > 1 ? Math.min(value, MAX_SPAN) : null;
  },
});
const attributes = (names: string[]) => () => ({
  ...Object.fromEntries(names.map((name) => [name, plain(name)])),
  style: { default: null, parseHTML: keptStyle },
});
const cellAttributes = () => ({ ...attributes(['align', 'valign', 'width', 'height', 'bgcolor'])(), colspan: span('colspan'), rowspan: span('rowspan') });

const Table = Node.create({
  name: 'table',
  group: 'block',
  content: 'tableRow+',
  isolating: true,
  addAttributes: attributes(['border', 'width', 'cellpadding', 'cellspacing', 'align', 'bgcolor']),
  parseHTML: () => [{ tag: 'table' }],
  renderHTML: ({ HTMLAttributes }) => ['table', mergeAttributes(HTMLAttributes), ['tbody', 0]],
});

const TableRow = Node.create({
  name: 'tableRow',
  content: '(tableCell | tableHeader)+',
  addAttributes: attributes(['align', 'valign', 'height', 'bgcolor']),
  parseHTML: () => [{ tag: 'tr' }],
  renderHTML: ({ HTMLAttributes }) => ['tr', mergeAttributes(HTMLAttributes), 0],
});

const cell = (name: string, tag: 'td' | 'th') => Node.create({
  name,
  content: 'block+',
  isolating: true,
  addAttributes: cellAttributes,
  parseHTML: () => [{ tag }],
  renderHTML: ({ HTMLAttributes }) => [tag, mergeAttributes(HTMLAttributes), 0],
});

export const composerTable = [Table, TableRow, cell('tableCell', 'td'), cell('tableHeader', 'th')];

/** `node` with another style, written as `keptStyle` reads it back from a saved draft. */
function restyled(node: WrittenNode, change: (style: CSSStyleDeclaration) => void, content: Fragment = node.content): WrittenNode {
  const element = document.createElement('td');
  element.style.cssText = node.attrs.style ?? '';
  change(element.style);
  return node.type.create({ ...node.attrs, style: keptStyle(element) }, content, node.marks);
}

/** Whether something inside `node` is what `test` asks for. */
function contains(node: WrittenNode, test: (inner: WrittenNode) => boolean): boolean {
  let found = false;
  node.descendants((inner) => { found ||= test(inner); return !found; });
  return found;
}

const isTable = (node: WrittenNode) => node.type.name === 'table';
/** A line, or the wish for none, in a style as `keptStyle` writes it. */
const namesLines = (node: WrittenNode) => /\bborder(?:-(?:top|right|bottom|left))?:/.test(node.attrs.style ?? '');

/**
 * Whether a table says itself which lines it has. `cellpadding="0"` says so too: that is
 * how mail programs write a table that only puts things beside each other, such as the
 * picture and the name of a signature.
 */
const bringsItsLook = (table: WrittenNode): boolean =>
  table.attrs.border !== null || /^0/.test(table.attrs.cellpadding ?? '') || namesLines(table) || contains(table, namesLines);

const mapped = (content: Fragment, change: (node: WrittenNode) => WrittenNode): Fragment => Fragment.from(content.content.map(change));

function withLines(node: WrittenNode): WrittenNode {
  if (!isTable(node)) return node.type.name !== 'blockquote' && contains(node, isTable) ? node.copy(mapped(node.content, withLines)) : node;
  if (contains(node, isTable) || bringsItsLook(node)) return node;
  const roomFor = node.attrs.cellpadding === null ? SIDES : [];
  const cells = (row: WrittenNode) => row.copy(mapped(row.content, (cellOfRow) => restyled(cellOfRow, (style) => {
    style.border = '1px solid #cccccc';
    for (const side of roomFor) if (!style.getPropertyValue(`padding-${side}`)) style.setProperty(`padding-${side}`, '7px');
  })));
  return restyled(node, (style) => { style.borderCollapse ||= 'collapse'; }, mapped(node.content, cells));
}

/**
 * What is pasted into a message, with thin lines and some room around the cells of a table
 * that says nothing about either: a price list from a web page went out as words close
 * together, "ItemPrice". They are part of the message from here on, so what the writer
 * sees is what is sent, and a table nobody pasted is never drawn on: the signature or the
 * forwarded message of a draft begun in another mail program goes out as it came. So does
 * one in a quoted message, and one that only arranges others.
 */
export const withTableLines = (pasted: Slice): Slice => new Slice(mapped(pasted.content, withLines), pasted.openStart, pasted.openEnd);
