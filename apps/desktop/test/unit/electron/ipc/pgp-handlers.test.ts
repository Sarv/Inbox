import { inspect } from 'node:util';

import { getLogLevel, setLogLevel, setLogSink, UserFacingError } from '@sarvinbox/core';
import { PGP_FAILURE_MESSAGE, PgpKeyError, PgpOpenError, readAllKeys } from '@sarvinbox/core/pgp';
import * as openpgp from 'openpgp';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (...a: unknown[]) => unknown) => h.channels.set(channel, fn) },
  dialog: { showSaveDialog: h.showSaveDialog },
  safeStorage: {},
}));
vi.mock('fs/promises', () => ({ writeFile: h.writeFile }));
vi.mock('../../../../electron/services/account-target', () => ({ resolveNamedOrActiveAccountTarget: h.resolve, requireTargetAccountId: h.requireTarget }));
vi.mock('../../../../electron/services/accounts-registry', async (original) => ({
  ...await original<object>(), readRegistryAccounts: () => h.accounts(),
}));
vi.mock('../../../../electron/services/pgp-service', () => ({
  getPgpKeyring: () => h.keyring,
  readPgpPrefsFromSettings: () => h.prefs(),
  onPgpKeysChanged: (listener: () => void) => { h.keysChanged = listener; },
}));
vi.mock('../../../../electron/shared', () => ({ getMainWindow: () => h.window, getExtensionManager: () => null }));

const h = vi.hoisted(() => ({
  resolve: vi.fn(),
  requireTarget: vi.fn((id?: string) => id ?? 'current-account'),
  channels: new Map<string, (...a: unknown[]) => unknown>(),
  showSaveDialog: vi.fn(),
  writeFile: vi.fn(async () => undefined),
  keyring: null as unknown,
  accounts: (): unknown[] => [],
  prefs: (): { autoEncrypt: boolean } => ({ autoEncrypt: true }),
  window: null as unknown,
  keysChanged: () => { /* set by registerPgpHandlers */ },
}));

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import {
  createPgpHandlers,
  getPgpReader,
  PGP_ATTACHMENT_SAVE_FAILED_MESSAGE,
  PGP_FILE_WRITE_FAILED_MESSAGE,
  registerPgpHandlers,
  safeDefaultName,
  storedSourceFor,
  type PgpHandlerDeps,
} from '../../../../electron/ipc/pgp-handlers';
import { AttachmentOperationProtection, setAttachmentOperationProtection } from '../../../../electron/services/attachment-download-protection';
import { PgpKeyringError, type PgpKeyring } from '../../../../electron/services/pgp-keyring';
import type { PgpReader } from '../../../../electron/services/pgp-reader';
import { SealError } from '../../../../electron/services/pgp-secret-seal';
import { ipcFailureAnswer } from '../../../../electron/utils/ipc-failure';

/**
 * What pgp:saveAttachment answers for a failure the SHARED attachment gate
 * (attachment-download-protection.ts, and the antivirus setup check behind
 * it) threw: the CASA 6.2.1 rule — its words when it is a UserFacingError,
 * otherwise the fixed save sentence. Changed deliberately (CASA 6.2.1): these
 * cases used to expect the gate's message verbatim ("Download cancelled.",
 * "Download blocked: …"). The gate is shared with the mail attachment
 * handlers and converts its own throws; until it throws UserFacingErrors its
 * plain Errors read as PGP_ATTACHMENT_SAVE_FAILED_MESSAGE — never their text.
 */
const gateAnswer = (thrown: unknown) => ipcFailureAnswer(thrown, PGP_ATTACHMENT_SAVE_FAILED_MESSAGE);

/**
 * OpenPGP IPC. What this protects: a private-key backup or a decrypted
 * attachment written somewhere the user did not choose; plaintext kept in
 * memory after the key that opened it is deleted; a prompt ("locked", "needs a
 * passphrase") reaching the renderer without its code; any OpenPGP failure
 * reaching it in words that vary with the cause, or the library's text
 * reaching the log (CASA 4.1.4); and compose offering to sign from an address
 * with no key.
 */
const FAILED = { success: false, error: PGP_FAILURE_MESSAGE } as const;
/** Log lines as app.log prints them: objects through util.inspect. */
const warnLines = (warn: { mock: { calls: unknown[][] } }) =>
  warn.mock.calls.map((call) => call.map((arg) => (typeof arg === 'string' ? arg : inspect(arg))).join(' '));
const keyringStub = (over: Partial<Record<keyof PgpKeyring, unknown>> = {}) =>
  ({
    keychainAvailable: vi.fn(() => true),
    listOwnKeys: vi.fn(async () => []),
    generateOwnKey: vi.fn(async (input: unknown) => ({ fingerprint: 'F'.repeat(40), input })),
    importOwnKey: vi.fn(async () => []),
    unlockOwnKey: vi.fn(async () => undefined),
    exportOwnKey: vi.fn(async () => 'SECRET-ARMOR'),
    exportOwnPublicKey: vi.fn(() => 'PUBLIC-ARMOR'),
    deleteOwnKey: vi.fn(() => true),
    setSignByDefault: vi.fn(() => true),
    listContactKeys: vi.fn(async () => []),
    importContactKeys: vi.fn(async () => []),
    deleteContactKey: vi.fn(() => true),
    confirmContactKey: vi.fn(() => true),
    resolveRecipients: vi.fn(async () => []),
    ownPublicKeyFor: vi.fn(async () => ({})),
    signsByDefault: vi.fn(async () => true),
    ...over,
  }) as unknown as PgpKeyring;

const setup = (options: { keyring?: PgpKeyring; savePath?: string | null; attachment?: unknown; scanRequired?: boolean;
  protectAttachmentSave?: PgpHandlerDeps['protectAttachmentSave']; writeProtectedAttachment?: PgpHandlerDeps['writeProtectedAttachment'] } = {}) => {
  const keyring = options.keyring ?? keyringStub();
  const reader = {
    open: vi.fn(async () => ({ ok: true })),
    openDraft: vi.fn(async () => ({ ok: true, attachments: [] })),
    attachment: vi.fn(() => options.attachment ?? null),
    forget: vi.fn(),
  } as unknown as PgpReader & {
    forget: ReturnType<typeof vi.fn>;
    open: ReturnType<typeof vi.fn>;
    openDraft: ReturnType<typeof vi.fn>;
  };
  const chooseSavePath = vi.fn(async () => (options.savePath === undefined ? '/chosen/file' : options.savePath));
  const writeFile = vi.fn(async () => undefined);
  const markDownloaded = vi.fn(async (_file: string) => undefined);
  const scanRequired = vi.fn(() => options.scanRequired ?? false);
  const handlers = createPgpHandlers({ keyring: () => keyring, reader, autoEncrypt: () => true, chooseSavePath, writeFile, attachmentScanRequired: scanRequired,
    protectAttachmentSave: options.protectAttachmentSave, writeProtectedAttachment: options.writeProtectedAttachment, markDownloaded });
  return { handlers, keyring, reader, chooseSavePath, writeFile, scanRequired, markDownloaded };
};

describe('key management', () => {
  // Breaks: the settings tab cannot tell a Linux box without a keyring (passphrase needed) from one with.
  it('reports keychain availability and lists keys', async () => {
    const { handlers } = setup();
    expect(await handlers['pgp:status']()).toEqual({ success: true, data: { keychainAvailable: true } });
    expect(await handlers['pgp:listOwnKeys']()).toEqual({ success: true, data: [] });
    expect(await handlers['pgp:listContactKeys']()).toEqual({ success: true, data: [] });
  });

  // Breaks: "It is the same" marks nothing, or a request without a key gets past the bridge.
  it('confirms one key of one address', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { handlers, keyring } = setup();
    expect(await handlers['pgp:confirmContactKey']('gee@example.org', 'F1')).toEqual({ success: true, data: true });
    expect(keyring.confirmContactKey).toHaveBeenCalledWith('gee@example.org', 'F1');
    expect(await handlers['pgp:confirmContactKey']('gee@example.org', undefined as never)).toEqual(FAILED);
    expect(keyring.confirmContactKey).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  // Breaks: a key generated for "" or with a whitespace-padded address that never matches From.
  it('generates a key for a trimmed address and refuses one with none', async () => {
    const { handlers, keyring } = setup();
    await handlers['pgp:generateKey']({ name: ' Rita ', email: ' rita@example.com ', passphrase: '' });
    expect(keyring.generateOwnKey).toHaveBeenCalledWith({ name: 'Rita', email: 'rita@example.com', passphrase: undefined });
    // Changed deliberately (CASA 4.1.4): a missing argument used to answer "An email address is required".
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await handlers['pgp:generateKey']({ email: '  ' })).toEqual(FAILED);
    expect(await handlers['pgp:generateKey'](undefined as never)).toEqual(FAILED);
    vi.restoreAllMocks();
  });

  // Changed deliberately (CASA 4.1.4): keyring and key refusals used to arrive in their own words,
  // with their codes ('bad-passphrase', 'bad-key', …) passed through.
  // Breaks: a prompt ('passphrase-required', 'locked') arrives without its
  // code, so the UI cannot ask for the passphrase or offer to unlock — or a
  // failure that is not a prompt ("wrong passphrase") is told apart.
  it('passes only the prompt codes through, every answer the one sentence', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const keyring = keyringStub({
      importOwnKey: vi.fn(async () => {
        throw new PgpKeyringError('passphrase-required');
      }),
      exportOwnKey: vi.fn(async () => {
        throw new PgpKeyringError('locked');
      }),
      unlockOwnKey: vi.fn(async () => {
        throw new PgpKeyError('bad-passphrase');
      }),
      listOwnKeys: vi.fn(async () => {
        throw new Error('db closed');
      }),
    });
    const { handlers } = setup({ keyring });
    expect(await handlers['pgp:importOwnKey']('ARMOR')).toEqual({ ...FAILED, code: 'passphrase-required' });
    expect(await handlers['pgp:exportOwnKey']('F'.repeat(40), 'backup passphrase')).toEqual({ ...FAILED, code: 'locked' });
    expect(await handlers['pgp:unlock']('FP', 'nope')).toEqual(FAILED);
    expect(await handlers['pgp:listOwnKeys']()).toEqual(FAILED);
    // Argument validation reads the same.
    expect(await handlers['pgp:unlock']('FP', '')).toEqual(FAILED);
    expect(await handlers['pgp:importOwnKey']('')).toEqual(FAILED);
    vi.restoreAllMocks();
  });

  // Breaks (CASA 4.1.4): a key operation's answer varies with the cause — the
  // checklist the assessor named: an unreadable key, a wrong passphrase, a
  // public key imported as private, a keychain that is missing or refuses, an
  // unknown envelope, a missing key, a decryption failure, a missing argument,
  // a non-Error throw. Every one must read the same, with no code.
  it.each([
    ['an unreadable key', () => new PgpKeyError('bad-key')],
    ['a wrong passphrase', () => new PgpKeyError('bad-passphrase')],
    ['a public key imported as private', () => new PgpKeyError('not-private')],
    ['no keychain', () => new SealError('keychain-unavailable')],
    ['an unknown envelope', () => new SealError('unknown-format')],
    ['a key that is not there', () => new PgpKeyringError('not-found')],
    ['a decryption failure', () => new PgpOpenError('bad-data')],
    ['no matching key', () => new PgpOpenError('no-key')],
    ['a plain Error', () => new Error('db closed')],
    ['a non-Error throw', () => 'boom'],
  ])('answers %s with the one sentence and no code', async (_name, failure) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = setup({
      keyring: keyringStub({
        importOwnKey: vi.fn(async () => { throw failure(); }),
        unlockOwnKey: vi.fn(async () => { throw failure(); }),
        exportOwnKey: vi.fn(async () => { throw failure(); }),
        generateOwnKey: vi.fn(async () => { throw failure(); }),
        deleteOwnKey: vi.fn(() => { throw failure(); }),
        importContactKeys: vi.fn(async () => { throw failure(); }),
      }),
    });
    expect(await f.handlers['pgp:importOwnKey']('ARMOR', 'pw')).toEqual(FAILED);
    expect(await f.handlers['pgp:unlock']('FP', 'pw')).toEqual(FAILED);
    expect(await f.handlers['pgp:exportOwnKey']('F'.repeat(40), 'backup passphrase')).toEqual(FAILED);
    expect(await f.handlers['pgp:generateKey']({ email: 'rita@example.com' })).toEqual(FAILED);
    expect(await f.handlers['pgp:deleteOwnKey']('FP')).toEqual(FAILED);
    expect(await f.handlers['pgp:importContactKeys']('ARMOR')).toEqual(FAILED);
    expect(f.writeFile).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  // Changed deliberately (CASA 4.1.4): an unreadable import used to answer its own sentence with code
  // 'bad-key', and the log carried the library's reason.
  // Breaks: importing a broken key file shows openpgp.js's own reason, which
  // varies with how the file is broken, or writes it to app.log.
  it('answers an unreadable key import with the one sentence and logs only class and code', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const keyring = keyringStub({ importContactKeys: vi.fn((armored: string) => readAllKeys(armored)) });
      const { handlers } = setup({ keyring });
      expect(await handlers['pgp:importContactKeys']('-----BEGIN PGP PUBLIC KEY BLOCK-----\njunk')).toEqual(FAILED);
      expect(warnLines(warn)).toEqual([expect.stringMatching(/OpenPGP request failed \{ name: 'PgpKeyError', code: 'bad-key' \}$/)]);
    } finally {
      warn.mockRestore();
    }
  });

  // Changed deliberately (CASA 4.1.4): the log used to carry openpgp.js's text.
  // Breaks: openpgp.js's own text — which differs with how a user-supplied
  // key, a generation or a backup re-protection failed — reaches the settings
  // dialog or app.log. The renderer reads one sentence; the log the class.
  it.each([
    ['pgp:importOwnKey', ['-----BEGIN PGP PRIVATE KEY BLOCK-----'], 'importOwnKey'],
    ['pgp:generateKey', [{ name: 'Rita', email: 'rita@example.com' }], 'generateOwnKey'],
    ['pgp:exportOwnKey', ['F'.repeat(40), 'backup passphrase'], 'exportOwnKey'],
  ] as const)('%s answers a library failure with one sentence and logs no library text', async (channel, args, method) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // A real openpgp.js error, as a broken key file produces it.
      const libraryError = await openpgp.readPrivateKey({ armoredKey: 'junk' }).catch((error: Error) => error);
      expect(libraryError).toBeInstanceOf(Error);
      const f = setup({ keyring: keyringStub({ [method]: vi.fn(async () => { throw libraryError; }) }) });

      expect(await (f.handlers[channel] as (...a: unknown[]) => Promise<unknown>)(...args)).toEqual(FAILED);
      expect(f.writeFile).not.toHaveBeenCalled();
      expect(warnLines(warn)).toEqual([expect.stringMatching(/OpenPGP request failed \{ name: 'Error' \}$/)]);
      expect(warnLines(warn).join('\n')).not.toContain((libraryError as Error).message);
    } finally {
      warn.mockRestore();
    }
  });

  // Breaks (CASA 4.1.4): a failure's message reaches app.log — a crafted
  // library message, an address in a keyring error (one used to say "The key
  // for <address> is locked"), a path in a write error. The sentinel never may.
  it('writes no failure message to the log', async () => {
    const SENTINEL = 'sentinel-handlers@example.org';
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const crafted = Object.assign(new Error(`Error decrypting private key: ${SENTINEL}`), { code: 'ERR_CRAFTED' });
      const withAddress = Object.assign(new PgpKeyringError('locked'), { message: `The key for ${SENTINEL} is locked` });
      const f = setup({
        attachment: { name: 'plan.pdf', content: Buffer.from('pdf') },
        keyring: keyringStub({
          importOwnKey: vi.fn(async () => { throw crafted; }),
          exportOwnKey: vi.fn(async () => { throw withAddress; }),
        }),
      });
      f.writeFile.mockRejectedValueOnce(Object.assign(new Error(`EACCES: permission denied, open '/Users/${SENTINEL}/plan.pdf'`), { code: 'EACCES' }));

      expect(await f.handlers['pgp:importOwnKey']('ARMOR')).toEqual(FAILED);
      expect(await f.handlers['pgp:exportOwnKey']('F'.repeat(40), 'backup passphrase')).toEqual({ ...FAILED, code: 'locked' });
      expect(await f.handlers['pgp:saveAttachment']('e1', 'acct', 0)).toMatchObject({ success: false });

      expect(logs.containing(SENTINEL)).toEqual([]);
      expect(logs.lines).toEqual([
        expect.stringContaining("OpenPGP request failed { name: 'Error', code: 'ERR_CRAFTED' }"),
        expect.stringContaining("OpenPGP request failed { name: 'PgpKeyringError', code: 'locked' }"),
        // Changed deliberately (CASA 6.2.1): the save's line is now the shared IPC failure line (still class and code only).
        expect.stringContaining("[IPC] pgp:saveAttachment failed { name: 'Error', code: 'EACCES' }"),
      ]);
    } finally {
      logs.stop();
    }
  });

  // Breaks: a backup to a folder the user cannot write to reads as an OpenPGP
  // failure (nothing they can act on), or the log line carries the chosen path.
  it('says a key file could not be saved, and logs only the error code', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const f = setup({ savePath: '/Volumes/Private Backup/me-secret.asc' });
      f.writeFile.mockRejectedValueOnce(Object.assign(new Error("EACCES: permission denied, open '/Volumes/Private Backup/me-secret.asc'"), { code: 'EACCES' }));
      expect(await f.handlers['pgp:exportOwnKey']('F'.repeat(40), 'backup passphrase')).toEqual({ success: false, error: PGP_FILE_WRITE_FAILED_MESSAGE });
      f.writeFile.mockRejectedValueOnce('not an Error');
      expect(await f.handlers['pgp:exportPublicKey']('F'.repeat(40))).toEqual({ success: false, error: PGP_FILE_WRITE_FAILED_MESSAGE });
      const lines = warn.mock.calls.map((call) => call.join(' '));
      expect(lines).toEqual([expect.stringContaining('(EACCES)'), expect.stringContaining('(error)')]);
      expect(lines.join('\n')).not.toContain('Private Backup');
    } finally {
      warn.mockRestore();
    }
  });

  // Breaks: a key, or the backup meant to save it, protected by one character, when the
  // form's own check is passed by. The answer is the one OpenPGP sentence; the log has the cause.
  it('refuses a new passphrase that is too short, and leaves the one a key already has alone', async () => {
    const { handlers, keyring } = setup();
    for (const short of ['a', 'eleven char', `a${' '.repeat(20)}`]) {
      expect(await handlers['pgp:generateKey']({ name: '', email: 'me@example.com', passphrase: short })).toEqual(FAILED);
      expect(await handlers['pgp:exportOwnKey']('F'.repeat(40), short)).toEqual(FAILED);
    }
    expect(keyring.generateOwnKey).not.toHaveBeenCalled();
    expect(keyring.exportOwnKey).not.toHaveBeenCalled();
    await handlers['pgp:generateKey']({ name: '', email: 'me@example.com', passphrase: 'twelve chars' });
    expect(keyring.generateOwnKey).toHaveBeenCalledWith({ name: '', email: 'me@example.com', passphrase: 'twelve chars' });
    // An old key may have a short one: it still opens and still imports.
    await handlers['pgp:unlock']('F'.repeat(40), 'pw');
    expect(keyring.unlockOwnKey).toHaveBeenCalledWith('F'.repeat(40), 'pw');
    await handlers['pgp:importOwnKey']('ARMOR', 'pw');
    expect(keyring.importOwnKey).toHaveBeenCalledWith('ARMOR', 'pw');
  });

  // Breaks: an empty passphrase sent from a blank field locks the import to "" instead of none.
  it('treats an empty import passphrase as none', async () => {
    const { handlers, keyring } = setup();
    await handlers['pgp:importOwnKey']('ARMOR', '');
    expect(keyring.importOwnKey).toHaveBeenCalledWith('ARMOR', undefined);
  });

  // Breaks: a private-key backup lands anywhere but the file the user chose, or is written when they cancel.
  it('writes a backup only to the chosen path', async () => {
    const fingerprint = 'A'.repeat(24) + 'B'.repeat(16);
    const saved = setup();
    expect(await saved.handlers['pgp:exportOwnKey'](fingerprint, 'backup passphrase')).toEqual({
      success: true,
      data: { saved: true, filePath: '/chosen/file' },
    });
    expect(saved.chooseSavePath).toHaveBeenCalledWith(`${'B'.repeat(16)}-secret.asc`, expect.any(Array));
    expect(saved.writeFile).toHaveBeenCalledWith('/chosen/file', 'SECRET-ARMOR');

    const cancelled = setup({ savePath: null });
    expect(await cancelled.handlers['pgp:exportPublicKey'](fingerprint)).toEqual({ success: true, data: { saved: false } });
    expect(cancelled.writeFile).not.toHaveBeenCalled();
  });

  // Breaks: exporting the public key writes the wrong armor.
  it('exports the public key', async () => {
    const { handlers, writeFile, chooseSavePath } = setup();
    await handlers['pgp:exportPublicKey']('C'.repeat(40));
    expect(chooseSavePath).toHaveBeenCalledWith(`${'C'.repeat(16)}-public.asc`, expect.any(Array));
    expect(writeFile).toHaveBeenCalledWith('/chosen/file', 'PUBLIC-ARMOR');
  });

  // Breaks: messages the deleted key opened stay readable from memory.
  it('forgets opened plaintext when a key is deleted', async () => {
    const { handlers, reader, keyring } = setup();
    expect(await handlers['pgp:deleteOwnKey']('FP')).toEqual({ success: true, data: true });
    expect(keyring.deleteOwnKey).toHaveBeenCalledWith('FP');
    expect(reader.forget).toHaveBeenCalled();
  });

  // Breaks: a truthy non-boolean from the renderer turns signing on.
  it('only a literal true turns sign-by-default on', async () => {
    const { handlers, keyring } = setup();
    await handlers['pgp:setSignByDefault']('FP', 'yes' as never);
    expect(keyring.setSignByDefault).toHaveBeenCalledWith('FP', false);
    await handlers['pgp:setSignByDefault']('FP', true);
    expect(keyring.setSignByDefault).toHaveBeenLastCalledWith('FP', true);
  });

  // Breaks: contact key import/delete reach the wrong key or accept nothing.
  it('imports and deletes contact keys', async () => {
    const { handlers, keyring } = setup();
    await handlers['pgp:importContactKeys']('ARMOR');
    expect(keyring.importContactKeys).toHaveBeenCalledWith('ARMOR');
    await handlers['pgp:deleteContactKey']('gee@example.org', 'FP');
    expect(keyring.deleteContactKey).toHaveBeenCalledWith('gee@example.org', 'FP');
    expect(await handlers['pgp:deleteContactKey']('', 'FP')).toMatchObject({ success: false });
  });
});

describe('compose', () => {
  // Breaks: the composer's unlock prompt closes because SOME key opened while
  // the one its From address needs is still locked (the send is refused again,
  // in a loop) — or stays up after that key was unlocked elsewhere. And (CASA
  // 4.1.4) only `locked` is answered: every other cause reads as not locked.
  it('says whether the key for the From address is still locked, and nothing else', async () => {
    const signingKeyFor = vi.fn(async (_email: string): Promise<unknown> => ({}));
    const { handlers } = setup({ keyring: keyringStub({ signingKeyFor }) });
    expect(await handlers['pgp:signingKeyLocked']('Me <me@example.org>')).toEqual({ success: true, data: false });
    expect(signingKeyFor).toHaveBeenLastCalledWith('me@example.org');
    signingKeyFor.mockRejectedValueOnce(new PgpKeyringError('locked'));
    expect(await handlers['pgp:signingKeyLocked']('me@example.org')).toEqual({ success: true, data: true });
    for (const cause of [new PgpKeyringError('not-found'), new SealError('keychain-unavailable'), new PgpKeyError('bad-key'), new Error('db closed')]) {
      signingKeyFor.mockRejectedValueOnce(cause);
      expect(await handlers['pgp:signingKeyLocked']('me@example.org')).toEqual({ success: true, data: false });
    }
    // Nothing to ask about without an address.
    signingKeyFor.mockClear();
    expect(await handlers['pgp:signingKeyLocked'](undefined as never)).toEqual({ success: true, data: false });
    expect(signingKeyFor).not.toHaveBeenCalled();
  });

  // Breaks: compose looks up nothing, or chokes on a non-address from the renderer.
  it('resolves only string recipients, discovering as the settings allow', async () => {
    const { handlers, keyring } = setup();
    await handlers['pgp:resolveRecipients'](['a@x.org', 7, null]);
    expect(keyring.resolveRecipients).toHaveBeenCalledWith(['a@x.org'], { discover: true });
    await handlers['pgp:resolveRecipients']('a@x.org');
    expect(keyring.resolveRecipients).toHaveBeenLastCalledWith([], { discover: true });
    // Only a real yes asks the network again about a lookup that failed.
    await handlers['pgp:resolveRecipients'](['a@x.org'], true);
    expect(keyring.resolveRecipients).toHaveBeenLastCalledWith(['a@x.org'], { discover: true, retryFailed: true });
    await handlers['pgp:resolveRecipients'](['a@x.org'], 'yes');
    expect(keyring.resolveRecipients).toHaveBeenLastCalledWith(['a@x.org'], { discover: true });
  });

  // Breaks: a recipient with a name beside the address reads as one without a
  // key, so a mail that would have been encrypted by itself goes out in plain text.
  it('looks the address up, not the name beside it', async () => {
    const { handlers, keyring } = setup();
    await handlers['pgp:resolveRecipients'](['jane doe <jane@x.org>', '"j. doe" <j@x.org>', 'j. doe <jd@x.org>', 'not an address']);
    // What is no address stays in the list: it has no key, so encryption stays off.
    expect(keyring.resolveRecipients).toHaveBeenCalledWith(['jane@x.org', 'j@x.org', 'jd@x.org', 'not an address'], { discover: true });
  });

  // Breaks: compose offers to sign from an address with no key, or ignores sign-by-default.
  it('derives the compose defaults from the From address', async () => {
    expect(await setup().handlers['pgp:composeDefaults']('rita@example.com')).toEqual({
      success: true,
      data: { hasOwnKey: true, signByDefault: true, autoEncrypt: true },
    });
    const noKey = setup({ keyring: keyringStub({ ownPublicKeyFor: vi.fn(async () => null) }) });
    expect(await noKey.handlers['pgp:composeDefaults']('x@example.com')).toMatchObject({
      data: { hasOwnKey: false, signByDefault: false },
    });
    const noFrom = setup();
    expect(await noFrom.handlers['pgp:composeDefaults']('')).toMatchObject({ data: { hasOwnKey: false } });
    expect(noFrom.keyring.ownPublicKeyFor).not.toHaveBeenCalled();
  });
});

describe('reading', () => {
  // Breaks: the reader asks with no id and the keyring is queried for nothing.
  it('opens through the reader and refuses a missing id', async () => {
    const { handlers, reader } = setup();
    expect(await handlers['pgp:open']('e1', 'acct')).toEqual({ ok: true });
    expect(reader.open).toHaveBeenCalledWith('e1', 'acct');
    // Changed deliberately (CASA 4.1.4): a missing id used to answer `unavailable` with "No message".
    expect(await handlers['pgp:open']('')).toEqual({ ok: false, code: 'failed', error: PGP_FAILURE_MESSAGE });
  });

  // Breaks: an encrypted draft cannot be reopened into the composer, or is asked for with no id.
  it('opens a draft through the reader and refuses a missing id', async () => {
    const { handlers, reader } = setup();
    expect(await handlers['pgp:openDraft']('d1', 'acct')).toEqual({ ok: true, attachments: [] });
    expect(reader.openDraft).toHaveBeenCalledWith('d1', 'acct');
    expect(await handlers['pgp:openDraft'](undefined as unknown as string)).toEqual({ ok: false, code: 'failed', error: PGP_FAILURE_MESSAGE });
    expect(reader.openDraft).toHaveBeenCalledTimes(1);
  });

  // Breaks: a decrypted attachment named "../../.ssh/x" proposes a path outside the save folder.
  it('saves an opened attachment under a safe default name', async () => {
    const { handlers, chooseSavePath, writeFile } = setup({
      attachment: { name: '..\\..\\evil/plan.pdf', content: Buffer.from('pdf') },
    });
    expect(await handlers['pgp:saveAttachment']('e1', 'acct', 0)).toMatchObject({ success: true, data: { saved: true } });
    expect(chooseSavePath).toHaveBeenCalledWith('plan.pdf');
    expect(writeFile).toHaveBeenCalledWith('/chosen/file', Buffer.from('pdf'));
  });

  // Breaks (CASA 5.2.1): a decrypted attachment saved through the plain-write
  // path opens with no "downloaded from the internet" warning — while the
  // user's OWN key backups, which are not mail, must not be marked.
  it('marks a saved attachment as downloaded, but never a key export', async () => {
    const f = setup({ attachment: { name: 'plan.pdf', content: Buffer.from('pdf') } });
    await f.handlers['pgp:saveAttachment']('e1', 'acct', 0);
    expect(f.markDownloaded).toHaveBeenCalledExactlyOnceWith('/chosen/file');
    expect(f.markDownloaded.mock.invocationCallOrder[0]).toBeGreaterThan(f.writeFile.mock.invocationCallOrder[0]);
    await f.handlers['pgp:exportOwnKey']('F'.repeat(40), 'a long passphrase');
    await f.handlers['pgp:exportPublicKey']('F'.repeat(40));
    expect(f.markDownloaded).toHaveBeenCalledOnce();
  });

  // Breaks: encrypted-message saves bypass AV or upload private plaintext without reviewed consent.
  it('blocks decrypted attachment saves when antivirus is enabled without sharing plaintext', async () => {
    const f = setup({ scanRequired: true, attachment: { name: 'private.pdf', content: Buffer.from('private plaintext') } });
    expect(await f.handlers['pgp:saveAttachment']('e1', 'acct', 0)).toEqual({
      success: false, error: 'Download blocked: encrypted OpenPGP attachments cannot be scanned.',
    });
    expect(f.reader.attachment).not.toHaveBeenCalled(); expect(f.chooseSavePath).not.toHaveBeenCalled();
    expect(f.writeFile).not.toHaveBeenCalled();
  });

  // Breaks: an open native save dialog bypasses protection enabled before the final write.
  it('blocks the decrypted save if antivirus becomes enabled while choosing a destination', async () => {
    const f = setup({ attachment: { name: 'private.pdf', content: Buffer.from('private plaintext') } });
    f.chooseSavePath.mockImplementation(async () => { f.scanRequired.mockReturnValue(true); return '/chosen/file'; });
    expect(await f.handlers['pgp:saveAttachment']('e1', 'acct', 0)).toMatchObject({
      success: false, error: 'Download blocked: encrypted OpenPGP attachments cannot be scanned.',
    });
    expect(f.writeFile).not.toHaveBeenCalled();
  });

  // Breaks: enabling attachment AV prevents users from backing up their own OpenPGP keys.
  it('allows key backups independently of attachment antivirus protection', async () => {
    const f = setup({ scanRequired: true });
    expect(await f.handlers['pgp:exportOwnKey']('F'.repeat(40), 'a long passphrase')).toMatchObject({ success: true, data: { saved: true } });
    expect(f.writeFile).toHaveBeenCalledWith('/chosen/file', 'SECRET-ARMOR');
  });

  // Breaks: saving from a message evicted from memory silently writes nothing.
  it('asks the user to reopen when the attachment is no longer held', async () => {
    expect(await setup().handlers['pgp:saveAttachment']('e1', undefined, 0)).toMatchObject({
      success: false,
      error: expect.stringContaining('Open the message again'),
    });
  });

  // Breaks: an empty or dot name becomes the default file name.
  it('falls back when the name has nothing usable', () => {
    expect(safeDefaultName('', 'attachment')).toBe('attachment');
    expect(safeDefaultName('..', 'attachment')).toBe('attachment');
    expect(safeDefaultName('/tmp/', 'attachment')).toBe('tmp');
    expect(safeDefaultName('report.txt', 'attachment')).toBe('report.txt');
  });

  // Breaks: a name too long for the file system is offered (and then saved)
  // cut at its end, `….bat.txt` as `….bat`; or keeps characters no file
  // system takes. It is cleaned as every file written from mail is.
  it('offers a long or unclean name cut in its stem and cleaned', () => {
    const name = safeDefaultName(`${'文'.repeat(83)}ab.bat.txt`, 'attachment');
    expect(name.endsWith('.txt')).toBe(true);
    expect(Buffer.byteLength(name, 'utf8')).toBeLessThanOrEqual(255);
    expect(safeDefaultName('re:port?.pdf', 'attachment')).toBe('report.pdf');
  });
});

describe('storedSourceFor', () => {
  const target = (email: unknown, folder: unknown = { path: 'INBOX' }, raw = 'RAW') => {
    const syncEngine = { getRawSource: vi.fn(async () => raw) };
    h.resolve.mockResolvedValue({
      storage: { getEmail: vi.fn(async () => email), getFolder: vi.fn(async () => folder) },
      syncEngine,
      accountId: 'acct',
    });
    return syncEngine;
  };

  // Breaks: an All-Inboxes message from another account is read from the wrong account's server.
  it("reads the source from the owning account's engine", async () => {
    const engine = target({ uid: 9, folderId: 'f', fromAddress: 'gee@example.org' });
    expect(await storedSourceFor('e1', 'acct')).toEqual({ raw: 'RAW', fromAddress: 'gee@example.org' });
    expect(h.resolve).toHaveBeenCalledWith('acct');
    expect(engine.getRawSource).toHaveBeenCalledWith('e1', 'INBOX', 9);
  });

  // Breaks: a missing message, folder, UID, engine or empty source throws instead of "unavailable".
  it('returns null whenever the source cannot be reached', async () => {
    target(null);
    expect(await storedSourceFor('e1')).toBeNull();
    target({ uid: 9, folderId: 'f' }, null);
    expect(await storedSourceFor('e1')).toBeNull();
    target({ uid: 9, folderId: 'f' }, { path: 'INBOX' }, '');
    expect(await storedSourceFor('e1')).toBeNull();
    h.resolve.mockResolvedValue({ storage: { getEmail: async () => ({ uid: 9 }) }, syncEngine: null });
    expect(await storedSourceFor('e1')).toBeNull();
    target({ uid: 9, folderId: 'f' });
    expect(await storedSourceFor('e1')).toEqual({ raw: 'RAW', fromAddress: null });
  });

  // Breaks: after the update every older signed mail stays "Signed, unverified", because its key was
  // learned before the app asked who vouched for it, and the mail that proves it is never asked.
  it('says which key the sender\'s domain vouched for, by the rule of the account\'s own server', async () => {
    const KEY = 'addr=gee@example.org; keydata=AAAA';
    const mail = (...above: string[]) => [...above, `Autocrypt: ${KEY}`, 'From: gee@example.org', '', 'body'].join('\r\n');
    const DELIVERED = 'Received: from a.example ([8.8.4.4]) by mx.example.com with ESMTPS id 1; Thu, 1 Jan 2026 00:00:01 +0000';
    const PASS = 'Authentication-Results: mx.example.com; dmarc=pass header.from=example.org';
    const GMAIL = PASS.replace('mx.example.com', 'mx.google.com');
    const read = async (raw: string, email: object = {}, folder: object = { path: 'INBOX' }) => {
      target({ uid: 9, folderId: 'f', fromAddress: 'gee@example.org', ...email }, folder, raw);
      return (await storedSourceFor('e1', 'acct'))?.vouchedAutocrypt;
    };
    h.accounts = () => [{ id: 'other', imapConfig: { host: 'imap.gmail.com' } }, { id: 'acct', imapConfig: { host: 'imap.example.com' } }];
    expect(await read(mail(PASS, DELIVERED))).toBe(KEY);
    // Typed by the sender; a Gmail result on an account that is not Gmail's; mail in Spam.
    expect(await read(mail(DELIVERED, PASS))).toBeUndefined();
    expect(await read(mail(DELIVERED, GMAIL))).toBeUndefined();
    expect(await read(mail(PASS, DELIVERED), {}, { path: 'Junk', specialUse: '\\Junk' })).toBeUndefined();
    expect(await read(mail(PASS, DELIVERED), { tags: '|INBOX|spam|' })).toBeUndefined();
    h.accounts = () => [{ id: 'acct', imapConfig: { host: 'imap.gmail.com' } }];
    expect(await read(mail(DELIVERED, GMAIL))).toBe(KEY);
    // The list of accounts cannot be read, or does not say: only the place of the result counts.
    h.accounts = () => { throw new Error('locked'); };
    expect(await read(mail(DELIVERED, GMAIL))).toBeUndefined();
    expect(await read(mail(PASS, DELIVERED))).toBe(KEY);
    h.accounts = () => [{ id: 'acct', imapConfig: { host: 7 } }];
    expect(await read(mail(DELIVERED, GMAIL))).toBeUndefined();
    h.accounts = () => [];
  });

  // Breaks: an encrypted draft saved offline (no UID yet) cannot be reopened — the
  // ciphertext on its own row is the only copy there is.
  it('opens an encrypted draft from its own row when the server has no copy', async () => {
    const draft = { uid: 0, folderId: 'f', fromAddress: 'me@x.org', pgpStatus: 'encrypted', rawBody: 'CIPHERTEXT' };
    const engine = target(draft);
    expect(await storedSourceFor('d1')).toEqual({ raw: 'CIPHERTEXT', fromAddress: 'me@x.org' });
    expect(engine.getRawSource).not.toHaveBeenCalled();

    // No engine for the account (offline start) — same.
    h.resolve.mockResolvedValue({ storage: { getEmail: async () => ({ ...draft, uid: 5 }) }, syncEngine: null });
    expect(await storedSourceFor('d1')).toEqual({ raw: 'CIPHERTEXT', fromAddress: 'me@x.org' });

    // Appended, but the server cannot hand the source back right now.
    target({ ...draft, uid: 5 }, { path: 'Drafts' }, '');
    expect(await storedSourceFor('d1')).toEqual({ raw: 'CIPHERTEXT', fromAddress: 'me@x.org' });
  });

  // Breaks: the placeholder of a synced row, or a plaintext draft's body, is fed to the decrypter as if it were ciphertext.
  it('never treats a placeholder or an unencrypted body as a local source', async () => {
    target({ uid: 0, folderId: 'f', pgpStatus: 'encrypted', rawBody: 'Encrypted message' });
    expect(await storedSourceFor('d1')).toBeNull();
    target({ uid: 0, folderId: 'f', pgpStatus: null, rawBody: '<p>plain</p>' });
    expect(await storedSourceFor('d1')).toBeNull();
    target({ uid: 0, folderId: 'f', pgpStatus: 'encrypted', rawBody: null });
    expect(await storedSourceFor('d1')).toBeNull();
  });
});

// Breaks: decrypted attachments are uploaded, treated as clean, or saved after one-action warning consent changes.
describe('optional setup for decrypted attachment saves', () => {
  const protectedSetup = (options: { missing?: boolean; choice?: 'continue' | 'setup' | 'cancel'; savePath?: string | null; atomic?: boolean } = {}) => {
    const current = vi.fn().mockResolvedValue(undefined);
    const confirm = vi.fn().mockResolvedValue(options.choice ?? 'continue');
    const scan = vi.fn().mockRejectedValue(new Error('Plaintext must not be uploaded'));
    const openSetup = vi.fn();
    const operations = new AttachmentOperationProtection({
      scanners: () => [{ id: 'clamav-scan', enabled: true, active: true, scanner: true, granted: true }],
      checkSetup: async () => options.missing === false ? undefined : { assertCurrent: current },
      confirmUnscanned: confirm, scan, openSetup, progress: vi.fn(),
    });
    const atomic = vi.fn(async (_file: string, _content: Buffer, _signal: AbortSignal, beforeCommit: () => Promise<void>) => { await beforeCommit(); });
    const f = setup({
      attachment: { name: 'private.pdf', content: Buffer.from('synthetic private plaintext') }, savePath: options.savePath,
      protectAttachmentSave: (target, consume) => operations.run(target.emailId, target.accountId ?? 'current-account', target.filename,
        consume, 'pgp-save-test', 'Download blocked: encrypted OpenPGP attachments cannot be scanned.', 'download')
        .catch((error: unknown) => { gate.thrown = error; throw error; }),
      writeProtectedAttachment: options.atomic === false ? undefined : atomic,
    });
    const gate: { thrown?: unknown } = {};
    return { ...f, current, confirm, scan, openSetup, atomic, operations, gate };
  };

  it('requires a warning for each plaintext save and uses the atomic guarded writer without uploading', async () => {
    const f = protectedSetup();
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await f.handlers['pgp:saveAttachment']('message-b', 'account-b', 0)).toEqual({ success: true,
        data: { saved: true, filePath: '/chosen/file', notScanned: true } });
    }
    expect(f.confirm).toHaveBeenCalledTimes(2);
    expect(f.confirm).toHaveBeenCalledWith({ messageId: 'message-b', accountId: 'account-b', filename: 'private.pdf', action: 'download' }, expect.any(AbortSignal), expect.any(Function));
    expect(f.atomic).toHaveBeenCalledWith('/chosen/file', Buffer.from('synthetic private plaintext'), expect.any(AbortSignal), expect.any(Function));
    expect(f.scan).not.toHaveBeenCalled(); expect(f.writeFile).not.toHaveBeenCalled();
  });

  it.each(['cancel', 'setup'] as const)('does not choose or write a plaintext file after %s', async choice => {
    const f = protectedSetup({ choice });
    const answer = await f.handlers['pgp:saveAttachment']('e1', 'account-b', 0);
    expect(f.gate.thrown).toMatchObject({ message: 'Download cancelled.' });
    expect(answer).toEqual(gateAnswer(f.gate.thrown));
    expect(f.openSetup).toHaveBeenCalledTimes(choice === 'setup' ? 1 : 0);
    expect(f.chooseSavePath).not.toHaveBeenCalled(); expect(f.atomic).not.toHaveBeenCalled(); expect(f.scan).not.toHaveBeenCalled();
  });

  it('blocks configured scanners without warning or plaintext upload', async () => {
    const f = protectedSetup({ missing: false });
    const answer = await f.handlers['pgp:saveAttachment']('e1', 'account-b', 0);
    expect(f.gate.thrown).toMatchObject({ message: 'Download blocked: encrypted OpenPGP attachments cannot be scanned.' });
    expect(answer).toEqual(gateAnswer(f.gate.thrown));
    expect(f.confirm).not.toHaveBeenCalled(); expect(f.chooseSavePath).not.toHaveBeenCalled(); expect(f.scan).not.toHaveBeenCalled();
  });

  it('cancels the destination without marking anything as scanned or saved', async () => {
    const f = protectedSetup({ savePath: null });
    expect(await f.handlers['pgp:saveAttachment']('e1', undefined, 0)).toEqual({ success: true, data: { saved: false } });
    expect(f.confirm).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'current-account', action: 'download' }), expect.any(AbortSignal), expect.any(Function));
    expect(f.atomic).not.toHaveBeenCalled();
  });

  it('fails closed when the warned save has no guarded atomic writer', async () => {
    const f = protectedSetup({ atomic: false });
    expect(await f.handlers['pgp:saveAttachment']('e1', 'account-b', 0)).toEqual({ success: false, error: 'Attachment protection is unavailable. Try again.' });
    expect(f.writeFile).not.toHaveBeenCalled();
  });

  it('blocks a setup change during the destination dialog before committing plaintext', async () => {
    const f = protectedSetup();
    f.chooseSavePath.mockImplementation(async () => { f.current.mockRejectedValue(new Error('Antivirus setup changed. Try again.')); return '/chosen/file'; });
    const answer = await f.handlers['pgp:saveAttachment']('e1', 'account-b', 0);
    expect(f.gate.thrown).toMatchObject({ message: 'Antivirus setup changed. Try again.' });
    expect(answer).toEqual(gateAnswer(f.gate.thrown));
    expect(f.atomic).not.toHaveBeenCalled(); expect(f.scan).not.toHaveBeenCalled();
  });

  it('cancels an open destination dialog immediately and ignores its late path', async () => {
    const f = protectedSetup(); let finish!: (path: string) => void;
    f.chooseSavePath.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const pending = f.handlers['pgp:saveAttachment']('e1', 'account-b', 0);
    await vi.waitFor(() => expect(f.chooseSavePath).toHaveBeenCalled());
    expect(f.operations.cancel('pgp-save-test')).toBe(true);
    const answer = await pending;
    expect(f.gate.thrown).toMatchObject({ message: 'Download cancelled.' });
    expect(answer).toEqual(gateAnswer(f.gate.thrown));
    finish('/late/path'); await Promise.resolve(); expect(f.atomic).not.toHaveBeenCalled();
  });

  // Breaks (CASA 6.2.1): the gate's guidance ("Download cancelled.") stops
  // reaching the reader once it is worded for the user, or loses its code.
  it('answers a user-facing refusal from the gate in its own words and code', async () => {
    const f = setup({ attachment: { name: 'private.pdf', content: Buffer.from('synthetic') },
      protectAttachmentSave: async () => { throw new UserFacingError('Download cancelled.', { code: 'CANCELLED' }); } });
    expect(await f.handlers['pgp:saveAttachment']('e1', 'account-b', 0)).toEqual({ success: false, error: 'Download cancelled.', code: 'CANCELLED' });
  });

  // Breaks (CASA 6.2.1): a write or gate error's text (it names the folder the
  // user chose, and so the user) reaches the reader or app.log.
  it('answers any other save failure with the fixed sentence and logs no message', async () => {
    const SENTINEL = 'SENTINEL ENOSPC: no space left on device, write /Users/sentinel/Desktop/private.pdf';
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const f = setup({ attachment: { name: 'private.pdf', content: Buffer.from('synthetic') },
        protectAttachmentSave: async () => { throw Object.assign(new Error(SENTINEL), { code: 'ENOSPC' }); } });
      expect(await f.handlers['pgp:saveAttachment']('e1', 'account-b', 0)).toEqual({ success: false, error: PGP_ATTACHMENT_SAVE_FAILED_MESSAGE });
      expect(logs.containing('SENTINEL')).toEqual([]);
      expect(logs.lines).toEqual([expect.stringContaining("[IPC] pgp:saveAttachment failed { name: 'Error', code: 'ENOSPC' }")]);
    } finally {
      logs.stop();
    }
  });

  it('uses the legacy writer only for a protected operation with no enabled scanner', async () => {
    const operations = new AttachmentOperationProtection({ scanners: () => [], scan: vi.fn(), openSetup: vi.fn(), progress: vi.fn() });
    const f = setup({ attachment: { name: 'private.pdf', content: Buffer.from('synthetic') },
      protectAttachmentSave: (target, consume) => operations.run(target.emailId, target.accountId ?? 'current-account', target.filename, consume) });
    expect(await f.handlers['pgp:saveAttachment']('e1', 'account-b', 0)).toEqual({ success: true, data: { saved: true, filePath: '/chosen/file' } });
    expect(f.writeFile).toHaveBeenCalledWith('/chosen/file', Buffer.from('synthetic'));
    // Breaks (CASA 5.2.1): the protected-operation fallback writer saves unmarked.
    expect(f.markDownloaded).toHaveBeenCalledExactlyOnceWith('/chosen/file');
  });
});

describe('registerPgpHandlers', () => {
  // Breaks: a channel the preload calls has no handler, so that button rejects with "No handler registered".
  it('registers every channel, wired to the real dialog, file write and settings', async () => {
    h.keyring = keyringStub({ ownPublicKeyFor: vi.fn(async () => null) });
    registerPgpHandlers();
    const invoke = (channel: string, ...args: unknown[]) => h.channels.get(channel)!(null, ...args);
    expect([...h.channels.keys()]).toEqual(expect.arrayContaining(['pgp:open', 'pgp:openDraft', 'pgp:saveAttachment', 'pgp:exportOwnKey', 'pgp:signingKeyLocked']));
    // One more than before: pgp:confirmContactKey, for a key that came with an unproven mail.
    expect(h.channels.size).toBe(19);

    // No window: the dialog is shown unparented. Cancelling writes nothing.
    h.showSaveDialog.mockResolvedValueOnce({ canceled: true });
    expect(await invoke('pgp:exportPublicKey', 'F'.repeat(40))).toEqual({ success: true, data: { saved: false } });
    expect(h.showSaveDialog).toHaveBeenLastCalledWith(expect.objectContaining({ defaultPath: `${'F'.repeat(16)}-public.asc` }));
    expect(h.writeFile).not.toHaveBeenCalled();

    // A window: the dialog is its sheet; the file is written owner-only.
    h.window = { id: 1 };
    h.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: '/picked.asc' });
    expect(await invoke('pgp:exportPublicKey', 'F'.repeat(40))).toMatchObject({ data: { saved: true, filePath: '/picked.asc' } });
    expect(h.showSaveDialog).toHaveBeenLastCalledWith(h.window, expect.any(Object));
    expect(h.writeFile).toHaveBeenCalledWith('/picked.asc', 'PUBLIC-ARMOR', { mode: 0o600 });

    // Unreadable settings: never auto-encrypt on a guess.
    expect(await invoke('pgp:composeDefaults', 'a@x.org')).toMatchObject({ data: { autoEncrypt: true } });
    h.prefs = () => {
      throw new Error('corrupt settings');
    };
    expect(await invoke('pgp:composeDefaults', 'a@x.org')).toMatchObject({ data: { autoEncrypt: false } });
  });

  // Breaks: a mail that waits for its key never hears that the key was unlocked in the composer or in
  // Settings, or the news names the key (CASA 4.1.4: nothing about which key opened what).
  it('tells the window that a key was unlocked, never which, and only when one was', async () => {
    const send = vi.fn();
    const unlockOwnKey = vi.fn(async () => undefined);
    h.keyring = keyringStub({ unlockOwnKey });
    registerPgpHandlers();
    const unlock = () => h.channels.get('pgp:unlock')!(null, 'F'.repeat(40), 'pass');
    h.window = { isDestroyed: () => false, webContents: { send } };
    expect(await unlock()).toEqual({ success: true, data: undefined });
    expect(send.mock.calls).toEqual([['pgp:unlocked']]);

    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    unlockOwnKey.mockRejectedValueOnce(new PgpKeyError('bad-passphrase'));
    expect(await unlock()).toEqual(FAILED);
    // The window is closing, or closed: the key is unlocked all the same.
    h.window = { isDestroyed: () => true, webContents: { send } };
    expect(await unlock()).toMatchObject({ success: true });
    h.window = null;
    expect(await unlock()).toMatchObject({ success: true });
    expect(send).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  // Breaks (LT-024, LT-135): the composer and Settings go on saying "no key" after one arrived;
  // or the news says whose key it was.
  it('tells the window that keys changed, and nothing about them', () => {
    const send = vi.fn();
    registerPgpHandlers();
    h.window = { isDestroyed: () => false, webContents: { send } };
    h.keysChanged();
    expect(send.mock.calls).toEqual([['pgp:keysChanged']]);
    h.window = null;
    expect(() => h.keysChanged()).not.toThrow();
  });

  // Breaks: key deletion clears a different reader's cache than the one that holds the plaintext.
  it('shares one reader across the process', () => {
    expect(getPgpReader()).toBe(getPgpReader());
  });

  // Breaks: another renderer frame launches a decrypted save or a stale shared host accepts it without protection.
  it('requires the trusted frame and routes plaintext saves through the configured shared host gate', async () => {
    h.window = { webContents: { mainFrame: {} } };
    const window = h.window as { webContents: { mainFrame: object } };
    const trusted = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
    registerPgpHandlers();
    const save = h.channels.get('pgp:saveAttachment')!;
    expect(await save({ ...trusted, senderFrame: {} }, 'e1', 'account-b', 0)).toMatchObject({ success: false, error: 'Attachment downloads must be requested from Sarv Inbox.' });
    h.window = null;
    expect(await save(trusted, 'e1', 'account-b', 0)).toMatchObject({ success: false });
    h.window = window;
    const readerSpy = vi.spyOn(getPgpReader(), 'attachment').mockReturnValue({ name: 'private.pdf', content: Buffer.from('synthetic'), contentType: 'application/pdf' } as never);
    expect(await save(trusted, 'e1', 'account-b', 0)).toEqual({ success: false, error: 'Attachment protection is unavailable. Try again.' });
    const operations = new AttachmentOperationProtection({
      scanners: () => [{ id: 'clamav-scan', enabled: true, active: true, scanner: true, granted: true }],
      checkSetup: async () => undefined, scan: vi.fn(), openSetup: vi.fn(), progress: vi.fn(),
    });
    setAttachmentOperationProtection(operations);
    const run = vi.spyOn(operations, 'run');
    const answer = await save(trusted, 'e1', 'account-b', 0);
    const thrown = await (run.mock.results.at(-1)!.value as Promise<unknown>).catch((error: unknown) => error);
    expect(thrown).toMatchObject({ message: 'Download blocked: encrypted OpenPGP attachments cannot be scanned.' });
    expect(answer).toEqual(gateAnswer(thrown));
    expect(h.requireTarget).toHaveBeenCalledWith('account-b');
    operations.dispose();
    expect(await save(trusted, 'e1', 'account-b', 0)).toMatchObject({ success: false });
    readerSpy.mockRestore();
  });
});
