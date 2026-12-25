import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import * as core from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** emails:getRawSource and emails:saveMessage: what the window is told, and who may ask. */
const h = vi.hoisted(() => ({
  channels: new Map<string, (...a: unknown[]) => Promise<Record<string, unknown>>>(),
  showSaveDialog: vi.fn(),
  window: null as unknown,
  operations: undefined as unknown,
  resolve: vi.fn(),
  scan: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (...a: unknown[]) => Promise<Record<string, unknown>>) => h.channels.set(channel, fn) },
  dialog: { showSaveDialog: h.showSaveDialog },
}));
vi.mock('../../../../electron/shared', () => ({ getMainWindow: () => h.window }));
vi.mock('../../../../electron/services/mark-downloaded', () => ({ markDownloadedFromInternet: async () => {} }));
vi.mock('../../../../electron/services/body-prefetch-scheduler', () => ({ deferBodyPrefetch: vi.fn() }));
vi.mock('../../../../electron/services/antivirus-scan-service', () => ({ getAntivirusScanService: () => ({ scanAttachmentForDownload: h.scan }) }));
vi.mock('../../../../electron/services/account-target', () => ({
  requireTargetAccountId: (id?: string) => id ?? 'active',
  resolveNamedOrActiveAccountTarget: h.resolve,
}));
vi.mock('../../../../electron/services/attachment-download-protection', async (original) => ({
  ...(await original<object>()),
  getAttachmentOperationProtection: () => h.operations,
}));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { MESSAGE_SAVE_FAILED_MESSAGE, MESSAGE_SOURCE_FAILED_MESSAGE, registerMessageSourceHandlers } from '../../../../electron/ipc/message-source-handlers';
import { AttachmentOperationProtection, type DownloadScanner } from '../../../../electron/services/attachment-download-protection';
import { MESSAGE_SOURCE_OFFLINE_MESSAGE } from '../../../../electron/services/message-source-file';

const SECRET = 'SENTINEL-divorce-papers';
const RAW = `Subject: ${SECRET}\r\n\r\nCaf\xe9`;
const mainFrame = {};
const webContents = { mainFrame };
const fromApp = { sender: webContents, senderFrame: mainFrame };
let logs: CapturedLogs;
let directory: string;
let engine: { isConnected: () => boolean; getRawSource: ReturnType<typeof vi.fn> };

const call = (channel: string, ...args: unknown[]) => h.channels.get(channel)!(...args);
const protection = (scanners: DownloadScanner[] = []) => new AttachmentOperationProtection({
  scanners: () => scanners, scan: h.scan, openSetup: () => {}, progress: () => {},
});

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'inbox-source-'));
  engine = { isConnected: () => true, getRawSource: vi.fn(async () => RAW) };
  h.window = { webContents };
  h.operations = protection();
  h.scan.mockReset();
  h.showSaveDialog.mockReset().mockResolvedValue({ canceled: false, filePath: path.join(directory, 'saved.eml') });
  h.resolve.mockReset().mockImplementation(async () => ({
    storage: { getEmail: async () => ({ id: 'm1', uid: 7, folderId: 'f1', subject: SECRET }), getFolder: async () => ({ path: 'INBOX' }) },
    syncEngine: engine,
  }));
  h.channels.clear();
  registerMessageSourceHandlers();
  logs = captureLogs(core);
});
afterEach(async () => {
  logs.stop();
  await rm(directory, { recursive: true, force: true });
});

describe('emails:getRawSource', () => {
  // Breaks: "Show original" on another account's mail in All Inboxes blames the server (reader-18).
  it('reads the message from the account the window names', async () => {
    expect(await call('emails:getRawSource', fromApp, 'm1', 'second')).toEqual({ success: true, data: RAW });
    expect(h.resolve).toHaveBeenCalledWith('second');
  });

  // Breaks: offline, the window cannot say why there is no original.
  it('says it is offline', async () => {
    engine.isConnected = () => false;
    expect(await call('emails:getRawSource', fromApp, 'm1')).toEqual({ success: false, error: MESSAGE_SOURCE_OFFLINE_MESSAGE, code: 'NETWORK_UNREACHABLE' });
  });

  // THE regression (R-36): the server is gone before the app has noticed, and "Show original" says only
  // that it could not load the message.
  it('says it is offline when the connection was lost on the way', async () => {
    let connected = true;
    engine.isConnected = () => connected;
    engine.getRawSource.mockImplementation(async () => { connected = false; throw new Error(`Raw source unavailable: ${SECRET}`); });
    expect(await call('emails:getRawSource', fromApp, 'm1')).toEqual({ success: false, error: MESSAGE_SOURCE_OFFLINE_MESSAGE, code: 'NETWORK_UNREACHABLE' });
    expect(logs.containing(SECRET)).toEqual([]);
  });

  // Breaks: the server's words, or the mail's, reach the window and the log (CASA 6.2.1).
  it('answers an unknown failure in fixed words', async () => {
    engine.getRawSource.mockRejectedValue(new Error(`NO ${SECRET}`));
    expect(await call('emails:getRawSource', fromApp, 'm1')).toEqual({ success: false, error: MESSAGE_SOURCE_FAILED_MESSAGE });
    expect(logs.lines.length).toBeGreaterThan(0);
    expect(logs.containing(SECRET)).toEqual([]);
  });
});

describe('emails:saveMessage', () => {
  // Breaks: "Download message" saves nothing, damaged bytes, or logs the subject it is named after.
  it('writes the original where the user chose', async () => {
    const filePath = path.join(directory, 'saved.eml');
    expect(await call('emails:saveMessage', fromApp, 'm1', 'second')).toEqual({ success: true, filePath });
    expect((await readFile(filePath)).equals(Buffer.from(RAW, 'latin1'))).toBe(true);
    expect(h.showSaveDialog).toHaveBeenCalledWith(h.window, expect.objectContaining({ defaultPath: `${SECRET}.eml` }));
    expect(logs.containing(SECRET)).toEqual([]);
  });

  // Breaks: a dismissed dialog is reported to the user as a failure.
  it('answers a dismissed dialog as cancelled', async () => {
    h.showSaveDialog.mockResolvedValue({ canceled: true, filePath: '' });
    expect(await call('emails:saveMessage', fromApp, 'm1')).toMatchObject({ success: false, code: 'CANCELLED' });
  });

  // Breaks: something other than the app's own window can write mail to disk.
  it.each([
    ['another window', () => ({ sender: {}, senderFrame: mainFrame })],
    ['a frame inside the app (an email body)', () => ({ sender: webContents, senderFrame: {} })],
    ['no window at all', () => { h.window = null; return fromApp; }],
  ])('refuses %s', async (_case, event) => {
    expect(await call('emails:saveMessage', event(), 'm1')).toMatchObject({ success: false, error: 'Messages must be downloaded from Sarv Inbox.' });
    expect(h.resolve).not.toHaveBeenCalled();
    expect(h.showSaveDialog).not.toHaveBeenCalled();
  });

  // Breaks: before the attachment gate is ready, a message is saved without it.
  it('refuses while the attachment gate is not there', async () => {
    h.operations = undefined;
    expect(await call('emails:saveMessage', fromApp, 'm1')).toMatchObject({ success: false, error: 'Attachment protection is unavailable. Try again.' });
    expect(h.showSaveDialog).not.toHaveBeenCalled();
  });

  // Breaks: with a scanner on, the files inside a saved message are not scanned.
  it('sends the files inside to the scanner in use', async () => {
    engine.getRawSource.mockResolvedValue('Content-Type: application/pdf; name="a.pdf"\r\n\r\nPDF');
    h.operations = protection([{ id: 'scanner', enabled: true, active: true, scanner: true, granted: true }]);
    h.scan.mockRejectedValue(new core.UserFacingError('Download blocked: ClamAV detected a threat.'));
    expect(await call('emails:saveMessage', fromApp, 'm1', 'second')).toEqual({ success: false, error: 'Download blocked: ClamAV detected a threat.' });
    expect(h.scan).toHaveBeenCalledWith('scanner', 'm1', 'second', 'a.pdf', expect.objectContaining({ content: expect.any(Buffer) }));
    expect(h.showSaveDialog).not.toHaveBeenCalled();
  });

  // Breaks: a full disk shows the path, and so the user's name, or no reason to try again.
  it('answers a failed write in fixed words', async () => {
    h.showSaveDialog.mockResolvedValue({ canceled: false, filePath: path.join(directory, SECRET, 'gone', 'saved.eml') });
    expect(await call('emails:saveMessage', fromApp, 'm1')).toEqual({ success: false, error: MESSAGE_SAVE_FAILED_MESSAGE });
    expect(logs.containing(SECRET)).toEqual([]);
  });
});
