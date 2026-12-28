import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { parseExtensionsConfig } from '@sarvinbox/core';
import { c as createTar, x as extractTar } from 'tar';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isAllowedArchiveEntry, isSeedableId, missingPanelPages, seedPaths } from '../../../scripts/extension-seed.mjs';

/**
 * What the build may write when it seeds the default extensions into
 * build/default-extensions/ — the folder electron-builder copies into every
 * shipped app. The archive's bytes are already checked against the registry's
 * pinned SHA-256 before anything is written; these are the other two locks:
 * where a seed lands, and what an archive may put there.
 */

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'extension-seed-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('isSeedableId', () => {
  // Breaks: the build seeds (or refuses) an id the app itself would treat
  // differently, so a default either ships under a folder the app never looks
  // in, or a malformed id reaches the filesystem.
  it.each(['otp-code', 'vip-scoring', 'a', '0-x', 'a'.repeat(63), 'a'.repeat(64), '../x', 'a/b', 'A', '-x', '', ' otp', '..', '.'])(
    'agrees with the app on %j',
    (id) => {
      const app = parseExtensionsConfig({ systemExtensions: [id] }).systemExtensions.includes(id);
      expect(isSeedableId(id)).toBe(app);
    },
  );

  // Breaks: a non-string id from a malformed config is coerced into a folder name.
  it('refuses anything that is not a string', () => {
    for (const id of [undefined, null, 7, ['otp-code'], { id: 'otp-code' }]) expect(isSeedableId(id)).toBe(false);
  });
});

describe('seedPaths', () => {
  // Breaks: a registry or config id is no longer checked before it is joined
  // onto the output folder, and the build writes (and first deletes, with
  // rm -rf) a folder outside it.
  it.each(['../escape', '../../etc', 'a/../../b', '/abs', 'C:\\abs', 'a\\b', '..', ''])('refuses %j', (id) => {
    expect(() => seedPaths(dir, id)).toThrow(/not a valid extension id/);
  });

  // Breaks: real defaults stop being seeded at all.
  it('places a valid id directly inside the output folder', () => {
    const { target, archivePath } = seedPaths(dir, 'otp-code');
    expect(target).toBe(join(dir, 'otp-code'));
    expect(archivePath).toBe(join(dir, 'otp-code.tgz'));
    expect(resolve(target, '..')).toBe(resolve(dir));
  });
});

describe('isAllowedArchiveEntry', () => {
  const unpack = async (archive: string) => {
    const out = join(dir, 'out');
    mkdirSync(out);
    await extractTar({ file: archive, cwd: out, filter: isAllowedArchiveEntry });
    return out;
  };

  // Breaks: the seed stops unpacking the files the app loads.
  it('unpacks the allowlisted files of a well-formed archive and nothing else', async () => {
    const src = join(dir, 'src');
    mkdirSync(join(src, 'dist'), { recursive: true });
    writeFileSync(join(src, 'sarvinbox-extension.json'), '{"id":"otp-code"}');
    writeFileSync(join(src, 'dist', 'main.js'), 'export {}');
    writeFileSync(join(src, 'secrets.env'), 'TOKEN=1');
    const archive = join(dir, 'a.tgz');
    await createTar({ gzip: true, file: archive, cwd: src }, ['.']);

    const out = await unpack(archive);

    expect(readFileSync(join(out, 'sarvinbox-extension.json'), 'utf8')).toBe('{"id":"otp-code"}');
    expect(readFileSync(join(out, 'dist', 'main.js'), 'utf8')).toBe('export {}');
    expect(existsSync(join(out, 'secrets.env'))).toBe(false);
  });

  // Breaks: an archive carrying a symbolic or hard link under an allowed name
  // ships a pointer to another file of the build machine (a CI credential, a
  // signing config) inside the app's default-extensions folder.
  it.skipIf(process.platform === 'win32')('refuses symbolic and hard links even under allowed names', async () => {
    const outside = join(dir, 'outside.txt');
    writeFileSync(outside, 'build machine secret');
    const src = join(dir, 'src');
    mkdirSync(join(src, 'dist'), { recursive: true });
    writeFileSync(join(src, 'sarvinbox-extension.json'), '{"id":"otp-code"}');
    symlinkSync(outside, join(src, 'dist', 'main.js'));
    symlinkSync(outside, join(src, 'README.md'));
    // tar stores the first name of a hard-linked file as a File and every
    // later name as a Link entry pointing at it.
    writeFileSync(join(src, 'dist', 'a.js'), 'export {}');
    linkSync(join(src, 'dist', 'a.js'), join(src, 'dist', 'z.js'));
    const archive = join(dir, 'links.tgz');
    await createTar({ gzip: true, file: archive, cwd: src }, ['.']);

    const out = await unpack(archive);

    expect(readFileSync(join(out, 'sarvinbox-extension.json'), 'utf8')).toBe('{"id":"otp-code"}');
    expect(readFileSync(join(out, 'dist', 'a.js'), 'utf8')).toBe('export {}');
    for (const name of ['dist/main.js', 'README.md', 'dist/z.js']) {
      expect(() => lstatSync(join(out, name)), name).toThrow();
    }
  });

  // Breaks: the archive root, or a Windows-separated path, is judged by name
  // alone, or an entry with no type at all is unpacked.
  it('accepts the archive root only as a folder', () => {
    expect(isAllowedArchiveEntry('./', { type: 'Directory' })).toBe(true);
    expect(isAllowedArchiveEntry('.', { type: 'SymbolicLink' })).toBe(false);
    expect(isAllowedArchiveEntry('dist\\main.js', { type: 'File' })).toBe(true);
    expect(isAllowedArchiveEntry('dist/main.js', null)).toBe(false);
  });
});

describe('panel folder rules', () => {
  // Breaks: a panel's files are dropped from the archive, or something that is not part of
  // a page (or sits deeper than the layout allows) is unpacked with them.
  it('takes the files a panel page is made of, and nothing else in that folder', () => {
    const file = { type: 'File' };
    for (const name of ['index.html', 'panel.css', 'panel.js', 'logo.svg', 'shot.png']) {
      expect(isAllowedArchiveEntry(`panel/${name}`, file), name).toBe(true);
      expect(isAllowedArchiveEntry(`./panel/${name}`, file), name).toBe(true);
    }
    for (const name of ['run.sh', 'x.node', 'deep/index.html', '../dist/x.html', '.html/..', 'index.html/']) {
      expect(isAllowedArchiveEntry(`panel/${name}`, file), name).toBe(false);
    }
  });

  // Breaks: a link named like a panel page is unpacked and points wherever its author chose.
  it('takes the folder only as a folder and its pages only as files', () => {
    expect(isAllowedArchiveEntry('./panel/', { type: 'Directory' })).toBe(true);
    expect(isAllowedArchiveEntry('panel/', { type: 'SymbolicLink' })).toBe(false);
    expect(isAllowedArchiveEntry('panel/index.html', { type: 'SymbolicLink' })).toBe(false);
    expect(isAllowedArchiveEntry('panel/index.html', { type: 'Link' })).toBe(false);
  });

  // Breaks: a manifest whose panel page was not unpacked goes unnoticed, or a manifest of an
  // odd shape (a stranger wrote it) ends the check with an exception.
  it('names the panel pages that are not there', () => {
    const manifest = { contributes: { panels: [{ entry: 'panel/a.html' }, { entry: 'panel/b.html' }] } };
    expect(missingPanelPages(manifest, (page) => page === 'panel/a.html')).toEqual(['panel/b.html']);
    expect(missingPanelPages(manifest, () => true)).toEqual([]);
    for (const odd of [null, undefined, 'x', {}, { contributes: null }, { contributes: { panels: 'x' } }, { contributes: { panels: [null, {}, { entry: 7 }, { entry: '' }] } }]) {
      expect(missingPanelPages(odd, () => false)).toEqual([]);
    }
  });
});

describe('the icon of a bundled extension', () => {
  // Breaks: the antivirus icon is black on the dark theme's near-black, so it is not there. It
  // is shown as an image, where `currentColor` is black and no style of ours can reach it.
  it('names its own colour', () => {
    const icon = readFileSync(resolve(import.meta.dirname, '../../../../../extensions/clamav-scan/icon.svg'), 'utf8');
    expect(icon).not.toContain('currentColor');
    expect(icon).toMatch(/stroke="#[0-9a-f]{6}"/i);
  });
});
