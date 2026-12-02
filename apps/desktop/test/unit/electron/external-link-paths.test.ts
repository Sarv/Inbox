import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Every place the main process hands a URL to the OS (CASA 5.1.2) — a source
 * guard over electron/**, because "nothing else calls shell.openExternal" is a
 * property of the whole tree, not of one module.
 *
 * What breaks if this file fails: a new path opens an address the app did not
 * write (a link from a message, a header, an extension, a provider) straight
 * through `shell.openExternal`, skipping the external-link gate and its
 * warning. Route it through `openExternalUrl` (services/external-link-gate.ts)
 * instead. Adding a file to the list below needs the same justification as the
 * ones already there: the app builds the whole address itself.
 */

const ELECTRON = join(__dirname, '../../../electron');

/** The files allowed to call shell.openExternal, and why the address is the app's own. */
const ALLOWED: Record<string, string> = {
  'services/external-link-gate.ts': 'the gate itself',
  'services/oauth-service.ts': 'the mail sign-in authorization URL, built from the provider registry',
  'services/antivirus-onboarding.ts': 'the scanner sign-in authorization URL, built by antivirus-oauth-service',
  'services/default-app-service.ts': "the OS's own default-apps settings page (ms-settings:, x-apple.systempreferences:)",
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__testing__' ? [] : sourceFiles(path);
    return /\.(ts|mts|cts)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [path] : [];
  });
}

/** The file with comments removed, so prose about shell.openExternal cannot match. */
function code(file: string): string {
  return readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/(^|[^:])\/\/.*$/, '$1'))
    .join('\n');
}

const OPENS = /\bshell\s*\.\s*openExternal\b|\bopenExternal\s*[:=]\s*shell\b|\{\s*[^}]*\bopenExternal\b[^}]*\}\s*=\s*shell\b/;

describe('URLs leaving the main process', () => {
  // THE guard: no file outside the list hands a URL to the OS directly.
  it('reach shell.openExternal only through the gate or an address the app builds itself', () => {
    const offenders = sourceFiles(ELECTRON)
      .filter((file) => OPENS.test(code(file)))
      .map((file) => relative(ELECTRON, file).split(sep).join('/'));
    expect(offenders.sort()).toEqual(Object.keys(ALLOWED).sort());
  });

  // Breaks: the guard silently stops seeing the tree (a moved folder), and
  // passes because it read nothing.
  it('actually reads the main-process sources', () => {
    const files = sourceFiles(ELECTRON).map((file) => relative(ELECTRON, file).split(sep).join('/'));
    expect(files).toContain('main.ts');
    expect(files).toContain('ipc/app-handlers.ts');
    expect(files).toContain('ipc/unsubscribe-handlers.ts');
    expect(files.length).toBeGreaterThan(100);
  });

  // Breaks: an address the app did not build (from mail, the renderer, an
  // extension) is opened through the no-warning app-built path. Only the
  // Translate handler may call it, with the URL main builds from the text.
  it('opens an app-built address (no warning) only from the Translate handler', () => {
    const callers = sourceFiles(ELECTRON)
      .filter((file) => /\bopenAppBuiltUrl\(/.test(code(file)))
      .map((file) => relative(ELECTRON, file).split(sep).join('/'));
    expect(callers.sort()).toEqual(['ipc/app-handlers.ts', 'services/external-link-gate.ts']);
    const handlers = code(join(ELECTRON, 'ipc/app-handlers.ts'));
    expect(handlers.match(/\bopenAppBuiltUrl\(/g)).toHaveLength(1);
    expect(handlers).toContain('const url = translationUrl(text, targetLanguage);');
    expect(handlers).toContain('await openAppBuiltUrl(url)');
  });

  // Breaks: the renderer-facing paths stop going through the gate.
  it.each(['ipc/app-handlers.ts', 'ipc/unsubscribe-handlers.ts', 'main.ts'])('%s opens through openExternalUrl', (file) => {
    expect(code(join(ELECTRON, file))).toMatch(/\bopenExternalUrl\(/);
  });
});
