import { readdirSync, readFileSync } from 'fs';
import { relative, resolve } from 'path';

import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';

/**
 * Every "page → tab" the app shows, in the window's text and in main's
 * messages, against the pages and tabs there are.
 *
 * What breaks if this file fails: a message sends the user to a page that does
 * not exist. "Enter it again in Settings → AI" did: AI is a page of its own, and
 * Settings has no tab of that name.
 */

const REPO = resolve(__dirname, '../../../../../..');
const SOURCES = ['apps/desktop/src', 'apps/desktop/electron', 'packages/core/src'];

/** The tab names in the first list of `{ id, label }` entries of a page. */
const tabsOf = (page: string, list: RegExp): string[] => {
  const text = readFileSync(resolve(REPO, 'apps/desktop/src/components', page), 'utf8');
  const labels = [...(text.match(list)?.[0] ?? '').matchAll(/label: '([^']+)'/g)].map((match) => match[1]!);
  expect(labels.length).toBeGreaterThan(3);
  return labels;
};
const PAGES: Record<string, string[]> = {
  Settings: tabsOf('settings/Settings.tsx', /tabs\b[^\n]*= \[[\s\S]*?\n\];/i),
  AI: tabsOf('settings/ai/AISettings.tsx', /tabs\b[^\n]*= \[[\s\S]*?\n\];/i),
  Security: [...tabsOf('security/Security.tsx', /tabs\b[^\n]*= \[[\s\S]*?\n\];/i), 'Antivirus'],
};

function* filesIn(folder: string): Generator<string> {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = resolve(folder, entry.name);
    if (entry.isDirectory()) yield* filesIn(path);
    else if (/\.tsx?$/.test(entry.name)) yield path;
  }
}

/** The text a file can show: its strings, templates and JSX text, without the comments. */
function shownText(path: string, source: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) found.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false, path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
  return found;
}

describe('the pages and tabs a message names', () => {
  it('exist', () => {
    const named = SOURCES.flatMap((folder) => [...filesIn(resolve(REPO, folder))]).flatMap((path) => {
      const source = readFileSync(path, 'utf8');
      if (!source.includes('→')) return [];
      return shownText(path, source).flatMap((text) =>
        [...text.matchAll(/\b(Settings|AI|Security) → ([^.,;]*)/g)].map(([whole, page, rest]) => ({ in: relative(REPO, path), whole, page: page!, rest: rest! })));
    });
    expect(named.length).toBeGreaterThan(20);
    expect(named.filter(({ page, rest }) => !PAGES[page]!.some((tab) => rest.startsWith(tab)))).toEqual([]);
  }, heavyTestTimeout(500));
});
