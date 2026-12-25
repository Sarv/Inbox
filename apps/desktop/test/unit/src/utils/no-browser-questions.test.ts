import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Electron has no `window.prompt`: it throws, and "Add Link" did nothing for as
 * long as the app has had it. `alert` and `confirm` stop the whole window with a
 * dialog that names a file. The app has its own (ConfirmDialog, LinkDialog).
 */
const SRC = resolve(__dirname, '../../../../src');
const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
  .flatMap((entry) => (entry.isDirectory() ? sources(join(dir, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(dir, entry.name)] : []));
/** Called on the window, or bare where the file has none of its own by that name. */
const asksTheBrowser = (code: string) => {
  const own = (name: string) => new RegExp(`[{,(]\\s*${name}\\b[^()]*[,}):]|(?:const|let|function)\\s+${name}\\b`).test(code);
  return /\b(?:window|globalThis|self)\s*\.\s*(?:prompt|alert|confirm)\s*\(/.test(code)
    || ['prompt', 'alert', 'confirm'].some((name) => new RegExp(`(?<![\\w.$'"\`])${name}\\(`).test(code) && !own(name));
};
/** Code without its comments: they may name what is not to be used. */
const withoutComments = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');

describe('the browser\'s own questions', () => {
  it('are asked nowhere in the window', () => {
    const files = sources(SRC);
    expect(files.length).toBeGreaterThan(300);
    expect(files.filter((file) => asksTheBrowser(withoutComments(readFileSync(file, 'utf8')))).map((file) => relative(SRC, file))).toEqual([]);
  });

  // Breaks: the check above finds nothing whatever is written.
  it('would be found', () => {
    expect(["const a = window.prompt('x');", "if (confirm('x')) go();", 'alert(1);', 'globalThis . alert (1)'].map(asksTheBrowser)).toEqual([true, true, true, true]);
    expect(["const { confirm } = useConfirm(); await confirm({});", 'async function ask(id: string, confirm: Ask) { await confirm(x); }', "useConfirmStore.getState().confirm('x')"].map(asksTheBrowser)).toEqual([false, false, false]);
  });
});
