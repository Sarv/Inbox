/**
 * What an extension's `context.storage` leaves on disk. This is the user's data: a write
 * must replace the store whole or not at all, never treat a store it could not read as
 * an empty one, and never leave it readable by other accounts on the computer.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ExtensionSettingsBackend, ExtensionStorageBackend } from '../../../src/extensions/extension-api';
import { ExtensionManager } from '../../../src/extensions/extension-manager';
import { captureLogs } from '../../../src/test-support/log-capture';
import { getLogLevel, setLogLevel, setLogSink } from '../../../src/utils/logger';

const posixOnly = process.platform === 'win32' ? it.skip : it;

let base: string;
let store: ExtensionStorageBackend;
const folder = () => join(base, 'extension-storage', 'ext');
const file = () => join(folder(), 'storage.json');

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'sarv-storage-file-'));
  const manager = new ExtensionManager({ extensionsBaseDir: base });
  store = (manager as unknown as { host: { storageBackend: ExtensionStorageBackend } }).host.storageBackend;
});

afterEach(() => {
  if (existsSync(file())) chmodSync(file(), 0o600);
  rmSync(base, { recursive: true, force: true });
});

describe('extension storage on disk', () => {
  // Breaks: a set, delete or clear leaves its temporary file beside the store.
  it('keeps one file, whatever is written to it', async () => {
    await store.set('ext', 'a', 1);
    await store.set('ext', 'b', 2);
    await store.delete('ext', 'a');

    expect(readdirSync(folder())).toEqual(['storage.json']);
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ b: 2 });

    await store.clear('ext');

    expect(readdirSync(folder())).toEqual(['storage.json']);
    expect(await store.keys('ext')).toEqual([]);
  });

  // Breaks: what an extension keeps is readable by every account on the computer.
  posixOnly('writes the store readable by this user only', async () => {
    await store.set('ext', 'token', 'private');

    expect(statSync(file()).mode & 0o777).toBe(0o600);
  });

  // Breaks: an extension that has stored nothing gets a store created by a read, a
  // delete or a clear, or reads an error.
  it('reads a store that does not exist as empty, and creates nothing for it', async () => {
    expect(await store.get('ext', 'k')).toBeUndefined();
    expect(await store.keys('ext')).toEqual([]);
    await store.delete('ext', 'k');
    await store.clear('ext');

    expect(existsSync(file())).toBe(false);
  });

  // Breaks: a store that cannot be read is taken for an empty one, and the next write
  // replaces everything in it with one key. Unreadable and empty are opposite facts.
  posixOnly('never overwrites a store it could not read', async () => {
    mkdirSync(folder(), { recursive: true });
    writeFileSync(file(), JSON.stringify({ kept: true }));
    chmodSync(file(), 0o000);

    await store.set('ext', 'new', 1);
    await store.delete('ext', 'kept');

    chmodSync(file(), 0o600);
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ kept: true });
  });

  // Breaks: a damaged store is overwritten by a set, losing whatever could be recovered.
  it('leaves a damaged store alone on set and delete, and empties it only on clear', async () => {
    mkdirSync(folder(), { recursive: true });
    writeFileSync(file(), '{ not json');

    await store.set('ext', 'k', 1);
    await store.delete('ext', 'k');
    expect(readFileSync(file(), 'utf8')).toBe('{ not json');
    expect(await store.get('ext', 'k')).toBeUndefined();

    await store.clear('ext');
    expect(readFileSync(file(), 'utf8')).toBe('{}');
  });

  // Breaks: a damaged store, settings or list of extensions puts the text it holds (mail an
  // extension kept, a key it was given) into the log a user attaches to a bug report: a JSON
  // error quotes it.
  it('never quotes what it could not read or write in the log', async () => {
    const damaged = '{"note": SENTINEL';
    mkdirSync(folder(), { recursive: true });
    writeFileSync(file(), damaged);
    writeFileSync(join(base, 'extension-settings.json'), damaged);
    writeFileSync(join(base, 'extensions-state.json'), damaged);
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const manager = new ExtensionManager({ extensionsBaseDir: base });
      await manager.initialize();
      await store.get('ext', 'k');
      await store.set('ext', 'k', 1);
      await store.delete('ext', 'k');
      await store.keys('ext');
      await manager.shutdown();
    } finally { logs.stop(); }

    for (const failed of ['storage get error', 'storage set error', 'storage delete error', 'storage keys error', 'load extension settings', 'load registry state']) {
      const [line] = logs.containing(failed);
      expect(line, failed).toContain("{ name: 'SyntaxError' }");
    }
    expect(logs.containing('SENTINEL')).toEqual([]);
  });

  // Breaks: a store, settings or list that cannot be written puts its path, and so the
  // user's own name in the home folder, into the log; or the failure is not logged at all.
  it('never names the path it could not write to in the log', async () => {
    // A folder stands where each file belongs, which nothing can read or write.
    for (const place of [file(), join(base, 'extension-settings.json'), join(base, 'extensions-state.json')]) mkdirSync(place, { recursive: true });
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const manager = new ExtensionManager({ extensionsBaseDir: base });
      const { settingsBackend } = (manager as unknown as { host: { settingsBackend: ExtensionSettingsBackend } }).host;
      await settingsBackend.update('ext', 'k', 1);
      await (manager.getRegistry() as unknown as { saveState(): Promise<void> }).saveState();
      await store.clear('ext');
    } finally { logs.stop(); }

    for (const failed of ['save extension settings', 'save registry state', 'storage clear error']) {
      expect(logs.containing(failed)[0], failed).toMatch(/\{ name: '\w+'/);
    }
    expect(logs.lines.filter((line) => line.includes(base))).toEqual([]);
  });
});
