import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails (CASA 5.2.1, outgoing): the send handlers or
// the file picker stop checking attachments in MAIN, so a window — or a
// compromised one — sends a program (named `.pdf` or not), or a file whose
// contents don't match its type, that the user never agreed to send; or the
// check refuses an ordinary send, or a mismatch the user said yes to.
//
// The handlers, the guard and the content checks are REAL; the outbox, the
// dialogs and the module's other edges are faked.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: unknown[]) => unknown>(),
  enqueueAndSend: vi.fn(async () => ({ status: 'success', messageId: '<m@x>' })),
  enqueueHeld: vi.fn(async () => ({ id: 41 })),
  scheduleSend: vi.fn(async () => ({ id: 42 })),
  showOpenDialog: vi.fn(async (): Promise<{ canceled: boolean; filePaths: string[] }> => ({ canceled: true, filePaths: [] })),
  showMessageBox: vi.fn(async (..._args: unknown[]) => ({ response: 0, checkboxChecked: false })),
  window: { id: 'main-window' },
  /** What each account's mail server said it takes (RFC 1870), null when it named no limit. */
  sizeLimit: null as number | null,
  otherLimit: null as number | null,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) },
  dialog: { showOpenDialog: h.showOpenDialog, showMessageBox: h.showMessageBox },
  app: { getPath: () => '/tmp', getName: () => 'Sarv Inbox Test', isPackaged: false },
  safeStorage: {},
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => [],
  registryAccountEmail: () => 'me@example.org',
}));
vi.mock('../../../../electron/shared', () => ({
  getStorage: vi.fn(() => null),
  getStorageFor: vi.fn(),
  getSyncEngine: vi.fn(() => null),
  getSyncEngineFor: vi.fn(),
  getSmtpClient: () => ({ getConfig: () => ({ username: 'me@example.org' }), maxMessageBytes: () => h.sizeLimit }),
  getSmtpClientFor: () => (h.otherLimit === null ? null : { getConfig: () => ({ username: 'other@example.org' }), maxMessageBytes: () => h.otherLimit }),
  setSmtpClient: vi.fn(),
  setSmtpClientFor: vi.fn(),
  getMainWindow: () => h.window,
  getCurrentAccountId: vi.fn(() => 'acct-1'),
}));
vi.mock('../../../../electron/services/oauth-service', () => ({ getValidAccessToken: vi.fn(async () => 'tok') }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({ getPipelineUserName: vi.fn(() => 'Me') }));
vi.mock('../../../../electron/services/outbox-service', () => {
  const queue = { enqueueAndSend: h.enqueueAndSend, enqueueHeld: h.enqueueHeld, scheduleSend: h.scheduleSend };
  return {
    getOutboxQueue: vi.fn(() => queue),
    drainOutbox: vi.fn(async () => {}),
    getOutboxQueueForAccount: vi.fn(() => queue),
    drainOutboxForAccount: vi.fn(async () => {}),
    notifyOutboxChanged: vi.fn(),
  };
});
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn(async () => {}) }));
// Every send is written to the outbox of the account main decides owns it
// (outbox-target, CASA 3.1.4); here that is always the active account.
vi.mock('../../../../electron/services/outbox-target', () => ({
  NO_SENDING_ACCOUNT_MESSAGE: 'No account is active to send from.',
  OUTBOX_ACCOUNT_UNAVAILABLE_MESSAGE: 'The account this message is sent from is not available right now.',
  outboxOwnerForSend: vi.fn(() => 'acct-1'),
  requireOutboxQueueFor: vi.fn(async () => ({
    queue: { enqueueAndSend: h.enqueueAndSend, enqueueHeld: h.enqueueHeld, scheduleSend: h.scheduleSend },
    accountId: 'acct-1',
  })),
}));
vi.mock('../../../../electron/services/pgp-service', () => ({ sendTransformFor: vi.fn(), getPgpKeyring: () => ({ signingKeyFor: vi.fn(async () => ({})) }) }));
vi.mock('../../../../electron/ipc/follow-up-handlers', () => ({ recordFollowUpForSend: vi.fn() }));

import * as sample from '../../../../../../packages/core/src/test-support/file-signatures';
import { registerSmtpHandlers } from '../../../../electron/ipc/smtp-handlers';

const base64 = (bytes: Buffer) => bytes.toString('base64');
const mail = (attachments: unknown[]) => ({ to: ['bob@example.org'], subject: 'Hi', body: 'hello', attachments });

let dir: string;
beforeEach(() => {
  vi.clearAllMocks();
  h.handlers.clear();
  h.sizeLimit = null;
  h.otherLimit = null;
  h.showMessageBox.mockResolvedValue({ response: 0, checkboxChecked: false });
  dir = mkdtempSync(join(tmpdir(), 'sarv-pick-'));
  registerSmtpHandlers();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('every send path checks its attachments in main', () => {
  const disguised = mail([{ filename: 'payslip.pdf', content: base64(sample.windowsExecutable()), encoding: 'base64' }]);

  // Changed (2026-12, the user's decision): a file that is not its type was
  // refused outright; now main asks first. Breaks: a program named .pdf is
  // queued by either send channel without main's question, or despite its
  // Cancel — or the question calls it anything but a program. (`smtp:send`,
  // the third channel this covered, is gone: nothing in the window called it.)
  it('asks about a program named as a document before anything is queued, and queues nothing on Cancel', async () => {
    for (const [channel, extra] of [['smtp:sendWithUndo', [5000]], ['smtp:scheduleSend', [1_800_000_000]]] as const) {
      const result = await h.handlers.get(channel)!(null, disguised, ...extra);
      expect(result).toEqual({ success: false, code: 'attachment', error: 'Not sent: you chose not to send "payslip.pdf", which can run programs.' });
    }
    expect(h.showMessageBox).toHaveBeenCalledTimes(2);
    for (const [parent, options] of h.showMessageBox.mock.calls as Array<[unknown, Record<string, unknown>]>) {
      expect(parent).toBe(h.window);
      expect(options).toMatchObject({ buttons: ['Cancel', 'Send anyway'], defaultId: 0, cancelId: 0, message: "This file can run programs on the recipient's computer." });
      expect(options.detail).toContain('"payslip.pdf" (a program, not a PDF)');
    }
    expect(h.enqueueAndSend).not.toHaveBeenCalled();
    expect(h.enqueueHeld).not.toHaveBeenCalled();
    expect(h.scheduleSend).not.toHaveBeenCalled();
  });

  // The user's case: a received report that is really HTML under an .xls
  // name, forwarded. Breaks if it is refused although the user said yes, sent
  // although they said Cancel, or the question does not say what it is.
  it('sends a forwarded file whose contents do not match its type only after a yes in main', async () => {
    const report = mail([{ filename: 'report.xls', content: base64(Buffer.from('<html><body><table><tr><td>Q3</td></tr></table></body></html>')), encoding: 'base64' }]);
    expect(await h.handlers.get('smtp:sendWithUndo')!(null, report, 5000)).toEqual({
      success: false,
      code: 'attachment',
      error: 'Not sent: you chose not to send "report.xls", whose contents don\'t match its file type.',
    });
    expect(h.enqueueHeld).not.toHaveBeenCalled();
    const [, options] = h.showMessageBox.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(options).toMatchObject({ message: "This file's contents don't match its file type.", buttons: ['Cancel', 'Send anyway'] });
    expect(options.detail).toContain('"report.xls" (it looks like HTML, not an Excel file)');

    h.showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: false });
    expect(await h.handlers.get('smtp:scheduleSend')!(null, report, 1_800_000_000)).toEqual({ success: true, id: 42, accountId: 'acct-1' });
    // The yes covers the same file on the next send.
    expect(await h.handlers.get('smtp:sendWithUndo')!(null, report, 5000)).toEqual({ success: true, id: 41, accountId: 'acct-1' });
    expect(h.showMessageBox).toHaveBeenCalledTimes(2);
  });

  // Breaks: a part that is not a file (nodemailer would read a path or fetch
  // a URL) is asked about, or sent, instead of refused.
  it('still refuses an attachment that is not file content, with no question', async () => {
    for (const part of [{ filename: 'x.pdf', path: '/etc/passwd' }, { filename: 'x.pdf', href: 'https://example.test/x' }]) {
      const result = (await h.handlers.get('smtp:sendWithUndo')!(null, mail([part]), 5000)) as { success: boolean };
      expect(result.success).toBe(false);
    }
    expect(h.showMessageBox).not.toHaveBeenCalled();
    expect(h.enqueueHeld).not.toHaveBeenCalled();
  });

  // Breaks: a forwarded program goes out without main asking, or despite Cancel.
  it("asks in main's dialog before sending a program nobody approved, and refuses on Cancel", async () => {
    const program = mail([{ filename: 'setup.exe', content: base64(sample.windowsExecutable()), encoding: 'base64' }]);
    expect(await h.handlers.get('smtp:sendWithUndo')!(null, program, 5000)).toMatchObject({ success: false, code: 'attachment' });
    expect(h.showMessageBox).toHaveBeenCalledOnce();
    expect(h.showMessageBox.mock.calls[0][0]).toBe(h.window);
    expect(h.enqueueHeld).not.toHaveBeenCalled();

    h.showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: false });
    expect(await h.handlers.get('smtp:sendWithUndo')!(null, program, 5000)).toEqual({ success: true, id: 41, accountId: 'acct-1' });
    expect(h.enqueueHeld).toHaveBeenCalledOnce();
  });

  // Breaks: the check gets in the way of ordinary mail.
  it('queues ordinary attachments, and mail without any, as before', async () => {
    const ordinary = mail([{ filename: 'report.pdf', content: base64(sample.pdf()), encoding: 'base64' }]);
    expect(await h.handlers.get('smtp:sendWithUndo')!(null, ordinary, 5000)).toEqual({ success: true, id: 41, accountId: 'acct-1' });
    expect(await h.handlers.get('smtp:scheduleSend')!(null, { to: ['b@example.org'], subject: 's', body: 'b' }, 1_800_000_000)).toEqual({ success: true, id: 42, accountId: 'acct-1' });
    expect(h.showMessageBox).not.toHaveBeenCalled();
  });
});

describe('dialog:pickFiles', () => {
  function pick(...files: Array<[name: string, bytes: Buffer]>) {
    const paths = files.map(([name, bytes]) => {
      const file = join(dir, name);
      writeFileSync(file, bytes);
      return file;
    });
    h.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: paths });
    return h.handlers.get('dialog:pickFiles')!();
  }

  // Changed (2026-12): a picked file that is not its type was left out and
  // named back (`rejected`); now main asks, and attaches it on yes. Breaks: it
  // reaches the composer with no question, or a Cancel attaches it anyway.
  it('asks about a file that is not its type: Cancel leaves it out, yes attaches it and covers the send', async () => {
    const report = Buffer.from('<html><body><table><tr><td>Q3</td></tr></table></body></html>');
    expect(await pick(['report.pdf', sample.pdf()], ['report.xls', report])).toEqual({
      success: true,
      data: [{ filename: 'report.pdf', content: base64(sample.pdf()), contentType: 'application/pdf', encoding: 'base64', size: sample.pdf().length }],
    });
    expect(h.showMessageBox.mock.calls[0][1]).toMatchObject({ buttons: ['Cancel', 'Attach anyway'], defaultId: 0, cancelId: 0, message: "This file's contents don't match its file type." });

    h.showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: false });
    const result = (await pick(['report.xls', report])) as { data: Array<{ filename: string; content: string; encoding: string }> };
    expect(result.data.map((file) => file.filename)).toEqual(['report.xls']);
    expect(await h.handlers.get('smtp:sendWithUndo')!(null, mail(result.data), 5000)).toEqual({ success: true, id: 41, accountId: 'acct-1' });
    expect(h.showMessageBox).toHaveBeenCalledTimes(2);
  });

  // Breaks: a pick of a program and a mismatch asks twice, or the one
  // question leaves one of them out.
  it('asks one question about a program and a mismatch picked together', async () => {
    await pick(['setup.exe', sample.windowsExecutable()], ['report.xls', Buffer.from('<html><body>Q3</body></html>')]);
    expect(h.showMessageBox).toHaveBeenCalledOnce();
    const [, options] = h.showMessageBox.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(options.detail).toContain('"setup.exe"\n"report.xls" (it looks like HTML, not an Excel file)');
  });

  // Breaks: a program is attached with no question, or the answer at attach time is asked again at send.
  it('attaches a program only after a yes in main, which then covers sending it', async () => {
    expect(await pick(['tool.exe', sample.windowsExecutable()])).toEqual({ success: true, data: [] });
    h.showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: false });
    const result = (await pick(['tool.exe', sample.windowsExecutable()])) as { data: Array<{ filename: string; content: string; encoding: string }> };
    expect(result.data.map((file) => file.filename)).toEqual(['tool.exe']);
    expect(h.showMessageBox).toHaveBeenCalledTimes(2);
    expect(h.showMessageBox.mock.calls[1][1]).toMatchObject({ buttons: ['Cancel', 'Attach anyway'], defaultId: 0, cancelId: 0 });

    expect(await h.handlers.get('smtp:sendWithUndo')!(null, mail(result.data), 5000)).toEqual({ success: true, id: 41, accountId: 'acct-1' });
    expect(h.showMessageBox).toHaveBeenCalledTimes(2);
  });

  it('returns nothing when the picker is cancelled', async () => {
    expect(await h.handlers.get('dialog:pickFiles')!()).toEqual({ success: true, data: [] });
  });

  // CASA 6.2.1. Changed deliberately: a file that could not be read answered
  // the read error's message, which quotes the file's full path (and so the
  // OS user's name). Breaks: that path reaches the composer again.
  it('answers a file it cannot read with a fixed sentence, never its path', async () => {
    const missing = join(dir, 'sentinel-user', 'gone.pdf');
    h.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [missing] });
    const result = await h.handlers.get('dialog:pickFiles')!();
    expect(result).toEqual({ success: false, error: 'Could not attach the files.' });
    expect(JSON.stringify(result)).not.toContain('sentinel-user');
  });
});

describe('a message larger than its mail server takes', () => {
  const MB = 1024 * 1024;
  const heavy = (over: object = {}) => ({ ...mail([{ filename: 'film.bin', content: 'A'.repeat(4 * MB), encoding: 'base64' }]), ...over });
  const refusal = { success: false, code: 'attachment', error: 'This message is larger than the 3 MB your mail server accepts. Remove or shrink some files and send it again.' };

  // Breaks (W16): the composer closes with "Sent", and hours later the Outbox
  // says that the message was never accepted.
  it('is refused before it is queued, naming the limit', async () => {
    h.sizeLimit = 3 * MB;
    for (const [channel, extra] of [['smtp:sendWithUndo', 5000], ['smtp:scheduleSend', 1_800_000_000]] as const) {
      expect(await h.handlers.get(channel)!(null, heavy(), extra)).toEqual(refusal);
    }
    expect(h.enqueueAndSend).not.toHaveBeenCalled();
    expect(h.enqueueHeld).not.toHaveBeenCalled();
    expect(h.scheduleSend).not.toHaveBeenCalled();
    expect(h.showMessageBox).not.toHaveBeenCalled();
  });

  // Breaks: a server that names no limit, or was not reached yet, stops every
  // send; or one account's limit is held against another's mail.
  it('goes out when its own server names no limit or a larger one', async () => {
    expect(await h.handlers.get('smtp:sendWithUndo')!(null, heavy(), 5000)).toMatchObject({ success: true });
    h.sizeLimit = 3 * MB;
    h.otherLimit = 40 * MB;
    expect(await h.handlers.get('smtp:sendWithUndo')!(null, heavy({ accountId: 'acct-2' }), 5000)).toMatchObject({ success: true });
    h.sizeLimit = 40 * MB;
    h.otherLimit = 3 * MB;
    expect(await h.handlers.get('smtp:sendWithUndo')!(null, heavy({ accountId: 'acct-2' }), 5000)).toEqual(refusal);
  });
});
