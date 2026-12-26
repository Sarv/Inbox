import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * smtp:connect: a change of an account's sending settings that does not work.
 *
 * What breaks if this file fails: trying another port or password in "Edit
 * sending" closes the connection that works before the new settings are known to,
 * so after a refusal mail stops leaving until the app is restarted or the old
 * settings are typed again. The incoming side had the same fault.
 */

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: unknown[]) => Promise<unknown>>(),
  current: 'acct-a' as string | null,
  /** Settles each `new SMTPClient().connect`. */
  dial: vi.fn(),
  /** Every account's sending client; '' is the legacy slot without an account. */
  slots: new Map<string, unknown>(),
  drainOutbox: vi.fn(async () => ({ sent: 0, queued: 0, failed: 0 })),
  drainOutboxForAccount: vi.fn(async () => {}),
  /** The sending settings on record for acct-a. */
  recorded: null as Record<string, unknown> | null,
  registryUnreadable: false,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => Promise<unknown>) => h.handlers.set(name, fn) },
  dialog: {},
  shell: { openExternal: async () => {} },
  app: { getPath: () => '/tmp', getName: () => 'Sarv Inbox Test', isPackaged: false },
  BrowserWindow: { fromWebContents: () => null },
  // Its text begins as the keyring of the platform marks it: on Linux only 'v11' counts as protected.
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (text: string) => Buffer.from(`v11${text}`),
    decryptString: (bytes: Buffer) => bytes.toString().slice(3),
  },
}));
vi.mock('@sarvinbox/core', async (orig) => ({
  ...(await orig<typeof import('@sarvinbox/core')>()),
  // As the real client: its settings are the last ones dialled, and it has a
  // connection only when the server took them.
  SMTPClient: class {
    config: unknown = null;
    up = false;
    connect = async (config: unknown) => { this.config = config; await h.dial(config); this.up = true; };
    disconnect = async () => { this.config = null; this.up = false; };
    isConnected = () => this.up;
    getConfig = () => this.config;
  },
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/shared', () => ({
  getStorage: vi.fn(() => null),
  getStorageFor: vi.fn(),
  getSyncEngine: vi.fn(() => null),
  getSyncEngineFor: vi.fn(),
  getSmtpClient: () => h.slots.get(h.current ?? '') ?? null,
  setSmtpClient: (client: unknown) => { h.slots.set(h.current ?? '', client); },
  getSmtpClientFor: (id: string) => h.slots.get(id) ?? null,
  setSmtpClientFor: (id: string, client: unknown) => { h.slots.set(id, client); },
  getMainWindow: vi.fn(() => null),
  getCurrentAccountId: () => h.current,
  getAccountIdForStorage: vi.fn(() => null),
  getSystemSuspended: () => false,
}));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => h.registryUnreadable ? (() => { throw new Error('locked'); })() : [
    { id: 'acct-a', email: 'a@x.com', smtpConfig: h.recorded, smtpConfigured: true, imapConfig: { host: 'imap.x.com', port: 993, username: 'a@x.com' } },
    { id: 'acct-g-gmail-com--imap-gmail-com', email: 'g@gmail.com', smtpConfig: null, smtpConfigured: false, imapConfig: { host: 'imap.gmail.com', port: 993, username: 'g@gmail.com', authMethod: 'oauth2', oauthProvider: 'gmail' } },
  ],
  registryAccountEmail: () => '',
  readSenderName: () => null,
}));
vi.mock('../../../../electron/services/certificate-trust', () => ({
  applyCertificatePin: async (config: unknown) => config,
  requestingWindow: () => null,
  withCertificateApproval: (attempt: () => unknown) => attempt(),
}));
vi.mock('../../../../electron/services/oauth-service', () => ({ getAccessTokenForMailHost: vi.fn(async () => 'tok') }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({ getPipelineUserName: vi.fn(() => 'Me') }));
vi.mock('../../../../electron/services/outbox-service', () => ({
  drainOutbox: h.drainOutbox,
  drainOutboxForAccount: h.drainOutboxForAccount,
  notifyOutboxChanged: vi.fn(),
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn(), loadPrimaryAccountId: () => null }));
vi.mock('../../../../electron/services/pgp-service', () => ({ sendTransformFor: vi.fn(), getPgpKeyring: vi.fn() }));
vi.mock('../../../../electron/ipc/follow-up-handlers', () => ({ recordFollowUpForSend: vi.fn() }));

import { registerSmtpHandlers } from '../../../../electron/ipc/smtp-handlers';
import { resetFakeCoreDb } from '../../../../electron/services/__testing__/fake-core-db';
import { setAccountSecrets } from '../../../../electron/services/secure-credential-store';

const WORKING = { host: 'smtp.x.com', port: 465, security: 'ssl', secure: true, username: 'a@x.com', password: 'right', authMethod: 'password' };
const refused = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
type Answer = { success: boolean; code?: string; settingsKept?: boolean };
type Client = { isConnected: () => boolean; getConfig: () => Record<string, unknown> | null };
const connect = (config: Record<string, unknown>) => h.handlers.get('smtp:connect')!({}, config, h.current ?? undefined) as Promise<Answer>;
const slot = (id = 'acct-a') => h.slots.get(id) as Client | undefined;

beforeEach(async () => {
  h.handlers.clear();
  h.slots.clear();
  h.current = 'acct-a';
  h.recorded = null;
  h.registryUnreadable = false;
  h.dial.mockReset().mockResolvedValue(undefined);
  h.drainOutbox.mockClear();
  h.drainOutboxForAccount.mockClear();
  registerSmtpHandlers();
  expect(await connect(WORKING)).toEqual({ success: true });
  h.drainOutbox.mockClear();
});

describe('smtp:connect with settings the user changed', () => {
  // THE bug: the wrong port took the working connection's place.
  it('leaves the connection that works in place when the new port is refused', async () => {
    const working = slot();
    h.dial.mockRejectedValueOnce(refused());

    expect(await connect({ ...WORKING, port: 10_199 })).toMatchObject({ success: false, code: 'CONNECTION_REFUSED', settingsKept: true });

    expect(slot()).toBe(working);
    expect(slot()!.isConnected()).toBe(true);
    expect(slot()!.getConfig()).toMatchObject({ port: 465, password: 'right' });
  });

  // Breaks: a mistyped new password stops mail from leaving with the old one.
  it('leaves it in place when a typed password is refused', async () => {
    h.dial.mockRejectedValueOnce(Object.assign(new Error('535'), { code: 'EAUTH', responseCode: 535 }));

    expect(await connect({ ...WORKING, password: 'mistyped' })).toMatchObject({ success: false, code: 'AUTH_REFUSED', settingsKept: true });

    expect(slot()!.isConnected()).toBe(true);
    expect(slot()!.getConfig()).toMatchObject({ password: 'right' });
  });

  // Breaks: a change that works is not used, and mail goes on with the old settings.
  it('takes the new settings once the server accepted them, and sends what waits', async () => {
    expect(await connect({ ...WORKING, port: 587, security: 'starttls', secure: false })).toEqual({ success: true });

    expect(slot()!.isConnected()).toBe(true);
    expect(slot()!.getConfig()).toMatchObject({ port: 587, security: 'starttls' });
    expect(h.drainOutbox).toHaveBeenCalledOnce();
  });

  // Breaks: a sign-in that ends after the user moved to another account fills
  // THAT account's slot, and its mail leaves as somebody else.
  it('fills the slot of the account it was made for, not of the one opened meanwhile', async () => {
    const working = slot();
    h.dial.mockImplementationOnce(async () => { h.current = 'acct-b'; });

    expect(await connect({ ...WORKING, port: 587 })).toEqual({ success: true });

    expect(slot('acct-b')).toBeUndefined();
    expect(slot('acct-a')).not.toBe(working);
    expect(slot('acct-a')!.getConfig()).toMatchObject({ port: 587 });
    expect(h.drainOutboxForAccount).toHaveBeenCalledExactlyOnceWith('acct-a');
    expect(h.drainOutbox).not.toHaveBeenCalled();
  });
});

describe('smtp:connect with nothing to go back to', () => {
  // Breaks: a server that is gone leaves a client that looks connected, and
  // every waiting message is tried and failed on it one by one.
  it('sets the connection aside when the same settings stop working', async () => {
    // The connect a start or a reconnect makes by itself: nothing typed, the saved settings.
    const saved = { host: 'smtp.gmail.com', port: 465, security: 'ssl', username: 'g@gmail.com', password: '', authMethod: 'oauth2', oauthProvider: 'gmail' };
    h.current = 'acct-g-gmail-com--imap-gmail-com';
    expect(await connect(saved)).toEqual({ success: true });
    const before = slot('acct-g-gmail-com--imap-gmail-com')!;
    h.dial.mockRejectedValueOnce(refused());

    const answer = await connect(saved);

    expect(answer).toMatchObject({ success: false, code: 'CONNECTION_REFUSED' });
    expect(answer.settingsKept).toBeUndefined();
    expect(before.isConnected()).toBe(false);
  });

  // THE bug: the server takes the password no more, "Check sending" sends the
  // one in use, and the account goes on saying "Connected" while no mail leaves.
  it('sets it aside when the password it works with is refused', async () => {
    const before = slot()!;
    h.dial.mockRejectedValueOnce(Object.assign(new Error('535'), { code: 'EAUTH', responseCode: 535 }));

    const answer = await connect(WORKING);

    expect(answer).toMatchObject({ success: false, code: 'AUTH_REFUSED' });
    expect(answer.settingsKept).toBeUndefined();
    expect(before.isConnected()).toBe(false);
  });

  // Breaks: the same with the saved password, which the window does not have.
  it('also when the window sends the settings without a password', async () => {
    resetFakeCoreDb();
    await setAccountSecrets('acct-a', { smtp: { password: 'right', host: 'smtp.x.com' } });
    h.recorded = WORKING;
    h.dial.mockRejectedValueOnce(Object.assign(new Error('535'), { code: 'EAUTH', responseCode: 535 }));

    const answer = await connect({ ...WORKING, password: '' });

    expect(answer).toMatchObject({ success: false, code: 'AUTH_REFUSED' });
    expect(answer.settingsKept).toBeUndefined();
    expect(slot()!.isConnected()).toBe(false);
  });

  // Breaks: a first setup that fails claims that older settings go on working.
  it('says nothing about kept settings when there were none', async () => {
    h.slots.clear();
    h.dial.mockRejectedValueOnce(refused());

    const answer = await connect(WORKING);

    expect(answer).toMatchObject({ success: false });
    expect(answer.settingsKept).toBeUndefined();
    expect(slot()).toBeUndefined();
  });

  // Breaks: sending of a set-up without an account in the list (an older build's) is never connected.
  it('fills the slot in use when no account is named', async () => {
    h.slots.clear();
    h.current = null;

    expect(await connect(WORKING)).toEqual({ success: true });

    expect(slot('')!.isConnected()).toBe(true);
  });
});

describe('smtp:connect: which setting to check', () => {
  const nameNotFound = () => Object.assign(new Error('getaddrinfo ENOTFOUND smtp.x.com'), { code: 'EDNS' });
  const { password: _saved, ...WITHOUT_PASSWORD } = WORKING;
  const FORM = 'No server has this name. Check the server name.';
  const OUTAGE = 'Sarv Inbox could not reach the server. Check your internet connection, then try again.';
  beforeEach(async () => {
    resetFakeCoreDb();
    await setAccountSecrets('acct-a', { smtp: { password: 'right', host: 'smtp.x.com' } });
  });
  const sentence = async (config: Record<string, unknown>) => {
    h.dial.mockRejectedValueOnce(nameNotFound());
    return (await connect(config) as Answer & { error?: string }).error;
  };

  // Breaks: a wrong server name in "Set up sending" reads "Check your internet
  // connection".
  it('names the setting for a password typed into the form', async () => {
    expect(await sentence({ ...WORKING, host: 'smtp.typo.com' })).toBe(FORM);
  });

  // Breaks: the same for a change that keeps the saved password (blank field).
  it('names it for settings other than the ones the account sends with', async () => {
    h.recorded = WITHOUT_PASSWORD;
    expect(await sentence({ ...WITHOUT_PASSWORD, port: 587 })).toBe(FORM);
  });

  // Breaks: an outage tells the user of a working account that its server name is wrong.
  it('says the server cannot be reached when the settings are the ones that work', async () => {
    h.recorded = WITHOUT_PASSWORD;
    expect(await sentence(WITHOUT_PASSWORD)).toBe(OUTAGE);
  });

  // Breaks: an account list that cannot be read turns the answer into a crash.
  it('answers all the same when the account list cannot be read', async () => {
    h.registryUnreadable = true;
    const answer = await connect(WITHOUT_PASSWORD) as Answer & { error?: string };
    expect(answer.success).toBe(false);
    expect(answer.error).toContain('could not read its list of accounts');
  });
});
