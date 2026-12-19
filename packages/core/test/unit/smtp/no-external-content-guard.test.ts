import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

// CASA 3.1.4. What breaks if this fails: someone builds a message, a MIME node
// or a transport with nodemailer WITHOUT its access switches. nodemailer then
// reads a `{ path }` part from disk and fetches an `{ href }` part, and mails
// what it got — the parts come from the window, so a compromised window could
// mail out any file the user can read (outgoing-mime.ts).
//
// In product code every `new MailComposer(`, `new MimeNode(` and
// `createTransport(` call passes NO_EXTERNAL_CONTENT, and MailComposer is
// imported in one file only (outgoing-mime.ts, whose composeMime is the way
// the app builds a message). Comment lines are not code and are skipped.

const repo = join(__dirname, '../../../../..');
const ROOTS = ['packages/core/src', 'packages/storage-node/src', 'apps/desktop/electron'];
const SKIP = new Set(['node_modules', 'dist', 'dist-electron', '__testing__', 'test-support']);
const BUILDER = 'packages/core/src/smtp/outgoing-mime.ts';

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(name)) out.push(path);
  }
  return out;
}

const isComment = (line: string): boolean => {
  const t = line.trim();
  return t.startsWith('*') || t.startsWith('//') || t.startsWith('/*');
};

/** Each product file's code, comment lines dropped, by repo-relative path. */
function productCode(): Array<{ rel: string; code: string }> {
  return ROOTS.flatMap((root) => sourceFiles(join(repo, root)).map((file) => ({
    rel: relative(repo, file).split(sep).join('/'),
    code: readFileSync(file, 'utf8').split('\n').filter((line) => !isComment(line)).join('\n'),
  })));
}

/** The argument text of the call that opens at `open` (the index of its `(`). */
function callArguments(code: string, open: number): string {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === '(') depth++;
    else if (code[i] === ')' && --depth === 0) return code.slice(open + 1, i);
  }
  return code.slice(open + 1);
}

const BUILDERS = /\bnew\s+(MailComposer|MimeNode)\s*\(|\bcreateTransport\s*\(/g;

describe('nodemailer never reads a file or a URL for a message part', () => {
  const files = productCode();

  it('finds the builders it guards (the scan itself works)', () => {
    const found = files.filter(({ code }) => BUILDERS.test(code)).map(({ rel }) => rel);
    BUILDERS.lastIndex = 0;
    expect(found).toEqual(expect.arrayContaining([
      BUILDER, 'packages/core/src/smtp/smtp-client.ts', 'packages/core/src/pgp/pgp-mime.ts',
    ]));
  });

  it('passes NO_EXTERNAL_CONTENT to every MailComposer, MimeNode and transport it creates', () => {
    const unguarded: string[] = [];
    for (const { rel, code } of files) {
      for (const match of code.matchAll(BUILDERS)) {
        const args = callArguments(code, match.index! + match[0].length - 1);
        if (!args.includes('NO_EXTERNAL_CONTENT')) unguarded.push(`${rel}: ${match[0]}`);
      }
    }
    expect(unguarded).toEqual([]);
  });

  it('imports MailComposer only where composeMime builds with it', () => {
    const importers = files.filter(({ code }) => /nodemailer\/lib\/mail-composer/.test(code)).map(({ rel }) => rel);
    expect(importers).toEqual([BUILDER]);
  });
});
