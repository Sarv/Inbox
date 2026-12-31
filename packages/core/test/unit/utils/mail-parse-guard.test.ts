import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

// CASA re-validation, ingest DoS. What breaks if this fails: a new code path
// hands untrusted mail to a parser that reads HTML the quadratic way again.
// htmlparser2's stack of open elements makes a body that never closes its
// elements, or repeats end tags that close nothing, cost the square of its
// length, and any sender can send one. The linear readers are:
//   - parseMail (packages/core/src/utils/parse-mail.ts): the ONLY user of
//     mailparser. `simpleParser` converts HTML to text the quadratic way and
//     may not be called from product code at all.
//   - htmlToPlainText / stripHtmlTags (packages/core/src/utils/html-text.ts):
//     the ONLY user of html-to-text, which it feeds normalised HTML.
//   - cleanEmailHtmlForLLM (packages/core/src/parser/html-clean.ts): the ONLY
//     user of sanitize-html, whose own htmlparser2 12 it gives a stack of open
//     elements that costs the same at any depth (parser/linear-parser-stack.ts).
//   - `@sarv-in/mailguard/html` (BoundedParser, normalizeHtmlStructure) for
//     anything else that must parse HTML: nothing imports htmlparser2 itself,
//     except the attachment SVG-root check (a bounded 8,000-byte head; see
//     ATTACHMENT_CONTENT below) and asBrowserReads, which takes its tokenizer
//     alone (BROWSER_MARKUP below).
// A type-only import (`import type`) carries no code and is allowed anywhere.
// Comment lines are not code and are skipped.

const repo = join(__dirname, '../../../../..');
const ROOTS = [
  'packages/core/src',
  'packages/storage-node/src',
  'packages/extension-sdk/src',
  'apps/desktop/electron',
  'apps/desktop/src',
  'apps/desktop/vite',
];
const SKIP = new Set(['node_modules', 'dist', 'dist-electron', '__testing__', 'test-support']);
const PARSE_MAIL = 'packages/core/src/utils/parse-mail.ts';
const HTML_TEXT = 'packages/core/src/utils/html-text.ts';
/**
 * The attachment content check reads an SVG's root element with htmlparser2 in
 * XML mode (BoundedParser has no XML mode). Its input is bounded — the first
 * TEXT_SNIFF_BYTES (8,000) of the file — and it pauses at the first start
 * tag, so the stack never holds more than one element: no quadratic cost.
 */
const ATTACHMENT_CONTENT = 'packages/core/src/utils/attachment-content.ts';
const HTML_CLEAN = 'packages/core/src/parser/html-clean.ts';
/**
 * asBrowserReads and the AI cleaner need to know where a comment ends, which only
 * htmlparser2's tokenizer says. It has no stack of open elements, so it is linear
 * in any page.
 */
const BROWSER_MARKUP = 'packages/core/src/utils/browser-markup.ts';

/** Who may import each package's code. */
const ALLOWED_IMPORTERS: Record<string, readonly string[]> = {
  mailparser: [PARSE_MAIL],
  'html-to-text': [HTML_TEXT],
  'sanitize-html': [HTML_CLEAN],
  htmlparser2: [ATTACHMENT_CONTENT, BROWSER_MARKUP],
};
const PACKAGES = Object.keys(ALLOWED_IMPORTERS);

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

/** A file's code with its comment lines removed, by repo-relative path. */
function productCode(): Array<{ rel: string; code: string }> {
  const out: Array<{ rel: string; code: string }> = [];
  for (const root of ROOTS) {
    for (const file of sourceFiles(join(repo, root))) {
      const rel = relative(repo, file).split(sep).join('/');
      const code = readFileSync(file, 'utf8').split('\n').filter((line) => !isComment(line)).join('\n');
      out.push({ rel, code });
    }
  }
  return out;
}

/**
 * The packages a file loads code from: `import … from 'x'` (an `import type`
 * loads none), `export … from 'x'`, `import 'x'`, `import('x')`, `require('x')`.
 */
function codeImports(code: string): string[] {
  const found: string[] = [];
  const names = PACKAGES.map((name) => name.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')).join('|');
  const statement = new RegExp(`\\b(import|export)(\\s+type\\b)?[^;'"]*?\\bfrom\\s*['"](${names})['"]`, 'g');
  for (const match of code.matchAll(statement)) if (!match[2]) found.push(match[3] as string);
  const bare = new RegExp(`\\b(?:import\\s*\\(?|require\\s*\\()\\s*['"](${names})['"]`, 'g');
  for (const match of code.matchAll(bare)) found.push(match[1] as string);
  return found;
}

describe('untrusted HTML is parsed only by the linear readers', () => {
  const files = productCode();

  it('lets only parse-mail load mailparser, only html-text load html-to-text, and htmlparser2 only for the bounded SVG-root check and the tokenizer of asBrowserReads', () => {
    const offenders = files.flatMap(({ rel, code }) => codeImports(code)
      .filter((name) => !(ALLOWED_IMPORTERS[name] as readonly string[]).includes(rel))
      .map((name) => `${rel}: ${name}`));
    expect(offenders).toEqual([]);
  });

  // Breaks: someone calls mailparser's quadratic `simpleParser` again (it
  // can come in through a re-export or a namespace import too).
  it('never mentions simpleParser in product code', () => {
    const offenders = files.filter(({ code }) => /\bsimpleParser\b/.test(code)).map(({ rel }) => rel);
    expect(offenders).toEqual([]);
  });

  // Breaks: the guards above silently stop scanning (a moved folder) and pass
  // on nothing, or the patterns stop recognising the forms they forbid.
  it('actually scans the product files and recognises every forbidden form', () => {
    const byPath = new Map(files.map(({ rel, code }) => [rel, code]));
    expect(codeImports(byPath.get(PARSE_MAIL) ?? '')).toContain('mailparser');
    expect(codeImports(byPath.get(HTML_TEXT) ?? '')).toContain('html-to-text');
    expect(codeImports(byPath.get(HTML_CLEAN) ?? '')).toContain('sanitize-html');
    expect(files.some(({ rel }) => rel.startsWith('apps/desktop/electron/'))).toBe(true);
    expect(files.some(({ rel }) => rel.startsWith('apps/desktop/src/'))).toBe(true);
    for (const form of [
      "import { simpleParser } from 'mailparser';",
      "import {\n  MailParser,\n  type ParsedMail,\n} from \"mailparser\";",
      "import * as mp from 'mailparser';",
      "export { simpleParser } from 'mailparser';",
      "const { Parser } = require('htmlparser2');",
      "const h = await import('html-to-text');",
      "import 'htmlparser2';",
      "import { Parser, type Handler } from 'htmlparser2';",
    ]) {
      expect(codeImports(form), form).toHaveLength(1);
    }
    expect(codeImports("import type { ParsedMail } from 'mailparser';")).toEqual([]);
    expect(codeImports("import type {\n  Handler,\n} from 'htmlparser2';")).toEqual([]);
    expect(codeImports("import { BoundedParser } from '@sarv-in/mailguard/html';")).toEqual([]);
    expect(isComment(' * simpleParser in a comment')).toBe(true);
  });
});
