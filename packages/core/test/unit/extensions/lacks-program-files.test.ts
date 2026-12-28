/**
 * Whether an installed extension that did not load needs its files back (LT-132). An answer
 * of "yes" offers "Install again"; a wrong one offers it for a healthy copy, or never.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { lacksProgramFiles } from '../../../src/extensions/extension-loader';

let dir: string;
const manifest = (over: Record<string, unknown> = {}) =>
  writeFileSync(join(dir, 'sarvinbox-extension.json'), JSON.stringify({ id: 'demo', name: 'Demo', version: '1.0.0', description: 'd', author: 'a', permissions: [], main: './dist/index.js', ...over }));

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'lacks-')); });
afterEach(() => { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); });

describe('lacksProgramFiles', () => {
  // Breaks: an extension whose folder or program is gone looks installed and up to date, and does nothing for ever.
  it('is true without the folder, the manifest, or the program it names', async () => {
    expect(await lacksProgramFiles(join(dir, 'gone'))).toBe(true);
    expect(await lacksProgramFiles(dir)).toBe(true);
    manifest();
    expect(await lacksProgramFiles(dir)).toBe(true);
  });

  // Breaks: a healthy copy, in any of the shapes the loader accepts, is offered to be installed again.
  it.each([['dist/index.js', './dist/index.js'], ['dist/index.js', './dist/index'], ['dist/index.js', 'dist'], ['index.js', undefined]])('is false with the program at %s for main %s', async (file, main) => {
    manifest({ main });
    mkdirSync(join(dir, 'dist'));
    writeFileSync(join(dir, file), '');
    expect(await lacksProgramFiles(dir)).toBe(false);
  });

  const PANEL = { contributes: { panels: [{ id: 'p', title: 'P', location: 'sidebar', entry: 'panel/index.html' }] } };
  const write = (file: string, content = '') => { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), content); };

  // Breaks: a scanner whose program is gone loads for its panel, shows a green check and scans nothing;
  // or a panel that stays empty is never offered to be put back.
  it('is true for an extension with a panel that lacks the program it names, or the page', async () => {
    write('panel/index.html');
    manifest(PANEL);
    expect(await lacksProgramFiles(dir)).toBe(true);
    write('dist/index.js');
    expect(await lacksProgramFiles(dir)).toBe(false);
    rmSync(join(dir, 'panel'), { recursive: true });
    expect(await lacksProgramFiles(dir)).toBe(true);
  });

  // Breaks: an extension that is only a panel has no program to miss, and is called damaged for ever.
  // In a package.json, `main` may be what npm wrote by itself.
  it('is false for a panel-only extension, and for a manifest that cannot be understood', async () => {
    write('panel/index.html');
    manifest({ main: undefined, ...PANEL });
    expect(await lacksProgramFiles(dir)).toBe(false);
    rmSync(join(dir, 'sarvinbox-extension.json'));
    const pkg = (extension: object) => write('package.json', JSON.stringify({ name: 'demo', version: '1.0.0', main: 'index.js', sarvinboxExtension: { id: 'demo', ...PANEL, ...extension } }));
    pkg({});
    expect(await lacksProgramFiles(dir)).toBe(false);
    pkg({ main: './dist/index.js' });
    expect(await lacksProgramFiles(dir)).toBe(true);
    writeFileSync(join(dir, 'sarvinbox-extension.json'), '{');
    expect(await lacksProgramFiles(dir)).toBe(false);
  });

  // Breaks: a folder that cannot be read for a moment reads as one that is empty.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('is false for a folder that cannot be read', async () => {
    manifest();
    chmodSync(dir, 0o000);
    expect(await lacksProgramFiles(dir)).toBe(false);
  });
});
