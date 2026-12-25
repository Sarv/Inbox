// The scanner extension that comes with the app, on real folders: this repository's own copy of it
// is what a development build ships.
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ appPath: '' }));
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => h.appPath } }));
vi.mock('../../../../electron/services/antivirus-oauth-service', () => ({ SARV_SCANNER_EXTENSION_ID: 'clamav-scan' }));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { mendScannerExtension, shippedScannerExtension } from '../../../../electron/services/antivirus-extension-files';

const DESKTOP = resolve(__dirname, '../../../..');
let dir = '';
let copy = '';
let logs: CapturedLogs;

beforeEach(() => {
  h.appPath = DESKTOP;
  dir = mkdtempSync(join(tmpdir(), 'scanner-extension-'));
  copy = join(dir, 'clamav-scan');
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => {
  logs.stop();
  rmSync(dir, { recursive: true, force: true });
});
const shipped = (file: string) => readFileSync(join(shippedScannerExtension(), file), 'utf8');

describe('the scanner extension that comes with the app', () => {
  // Breaks: its card says "Install it again", and there is no place to do that: it is not in the library.
  it.each(['index.js', 'panel/index.html', 'sarvinbox-extension.json'])('gets a missing %s back', async (file) => {
    cpSync(shippedScannerExtension(), copy, { recursive: true });
    rmSync(join(copy, file));
    await mendScannerExtension(dir);
    expect(readFileSync(join(copy, file), 'utf8')).toBe(shipped(file));
    expect(logs.containing('Put back missing files')).toHaveLength(1);
  });

  // Breaks: a whole copy (one somebody works on, say) is written over at every start.
  it('leaves a whole copy alone', async () => {
    cpSync(shippedScannerExtension(), copy, { recursive: true });
    writeFileSync(join(copy, 'index.js'), '// another version');
    await mendScannerExtension(dir);
    expect(readFileSync(join(copy, 'index.js'), 'utf8')).toBe('// another version');
    expect(logs.lines).toEqual([]);
  });

  // Breaks: a scanner extension the user removed is back after the next start.
  it('does not bring back one that was removed', async () => {
    await mendScannerExtension(dir);
    expect(existsSync(copy)).toBe(false);
    expect(logs.lines).toEqual([]);
  });

  // Breaks: no extension starts at all because this one could not be mended.
  it('lets the app go on when the files cannot be put back', async () => {
    cpSync(shippedScannerExtension(), copy, { recursive: true });
    rmSync(join(copy, 'index.js'));
    h.appPath = join(dir, 'sentinel-home', 'apps', 'desktop');
    await expect(mendScannerExtension(dir)).resolves.toBeUndefined();
    expect(existsSync(join(copy, 'index.js'))).toBe(false);
    expect(logs.containing('could not be put back')).toHaveLength(1);
    expect(logs.containing('sentinel')).toEqual([]);
  });
});
