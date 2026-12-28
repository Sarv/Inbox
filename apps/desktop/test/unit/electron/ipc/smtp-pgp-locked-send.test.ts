import { PGP_FAILURE_MESSAGE } from '@sarvinbox/core/pgp';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: a send that must be signed with a key still
// locked this session is queued anyway, and fails only after the undo window,
// when the composer that could ask for the passphrase is gone. Or (CASA 4.1.4)
// the composer is handed a code for a cause other than a locked key.
//
// The handlers and the locked-key check (pgp-failure) are REAL; the keyring,
// the outbox and the module's other edges are faked.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: unknown[]) => unknown>(),
  signingKeyFor: vi.fn(async (_email: string): Promise<unknown> => ({})),
  enqueueHeld: vi.fn(async () => ({ id: 41 })),
  scheduleSend: vi.fn(async () => ({ id: 42 })),
  smtpClient: null as unknown,
  smtpClientFor: null as unknown,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) },
  dialog: {},
  app: { getPath: () => '/tmp', getName: () => 'Sarv Inbox Test', isPackaged: false },
  safeStorage: {},
}));
vi.mock('@sarvinbox/core', async (orig) => ({
  ...(await orig<typeof import('@sarvinbox/core')>()),
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => [],
  registryAccountEmail: (id: string | null | undefined) => ({ 'acct-1': 'me@example.org', 'acct-2': 'sales@example.org' })[id ?? ''] ?? '',
}));
vi.mock('../../../../electron/shared', () => ({
  getStorage: vi.fn(() => null),
  getStorageFor: vi.fn(),
  getSyncEngine: vi.fn(() => null),
  getSyncEngineFor: vi.fn(),
  getSmtpClient: () => h.smtpClient,
  getSmtpClientFor: () => h.smtpClientFor,
  setSmtpClient: vi.fn(),
  setSmtpClientFor: vi.fn(),
  getMainWindow: vi.fn(),
  getCurrentAccountId: vi.fn(() => 'acct-1'),
}));
vi.mock('../../../../electron/services/oauth-service', () => ({ getValidAccessToken: vi.fn(async () => 'tok') }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({ getPipelineUserName: vi.fn(() => 'Me') }));
vi.mock('../../../../electron/services/outbox-service', () => {
  const queue = { enqueueHeld: h.enqueueHeld, scheduleSend: h.scheduleSend, isInitialized: () => true };
  return {
    getOutboxQueue: vi.fn(() => queue),
    drainOutbox: vi.fn(async () => {}),
    getOutboxQueueForAccount: vi.fn(() => queue),
    drainOutboxForAccount: vi.fn(async () => {}),
    notifyOutboxChanged: vi.fn(),
  };
});
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn(async () => {}) }));
// The send's outbox is resolved strictly (outbox-target.ts); both accounts are open.
vi.mock('../../../../electron/services/account-target', () => ({ requireAccountStorage: vi.fn(async () => ({})) }));
vi.mock('../../../../electron/services/pgp-service', () => ({ sendTransformFor: vi.fn(), getPgpKeyring: () => ({ signingKeyFor: h.signingKeyFor }) }));
vi.mock('../../../../electron/ipc/follow-up-handlers', () => ({ recordFollowUpForSend: vi.fn() }));

import { registerSmtpHandlers } from '../../../../electron/ipc/smtp-handlers';
import { PgpKeyringError } from '../../../../electron/services/pgp-keyring';

const SIGNED = { to: ['bob@example.org'], subject: 'Hi', body: 'hello', pgp: { encrypt: true, sign: true } };
const LOCKED = { success: false, error: PGP_FAILURE_MESSAGE, code: 'locked' };

beforeEach(() => {
  vi.clearAllMocks();
  h.handlers.clear();
  h.signingKeyFor.mockResolvedValue({});
  h.smtpClient = { getConfig: () => ({ username: 'me@example.org', from: 'Me <me@example.org>' }), maxMessageBytes: () => null };
  h.smtpClientFor = { getConfig: () => ({ username: 'sales@example.org' }), maxMessageBytes: () => null };
  registerSmtpHandlers();
});

describe('a send that must be signed with a locked key', () => {
  // Breaks: the send is queued and fails after the undo window instead of the composer asking for the passphrase.
  it('is refused with the locked code before anything is queued, by undo-send and by send-later', async () => {
    h.signingKeyFor.mockRejectedValue(new PgpKeyringError('locked'));
    expect(await h.handlers.get('smtp:sendWithUndo')!(null, SIGNED, 5000)).toEqual(LOCKED);
    expect(await h.handlers.get('smtp:scheduleSend')!(null, SIGNED, 1_800_000_000)).toEqual(LOCKED);
    expect(h.enqueueHeld).not.toHaveBeenCalled();
    expect(h.scheduleSend).not.toHaveBeenCalled();
  });

  // Breaks: the check asks about another address than the one the send will
  // write — the alias, then the account's SMTP identity — or, before that
  // client is connected (no config yet, a failed verify, a swallowed connect
  // error), asks about nothing and lets the locked send be queued.
  it('asks about the From address the send will write, falling back to the account\'s', async () => {
    await h.handlers.get('smtp:sendWithUndo')!(null, { ...SIGNED, from: 'Alias <alias@example.org>' }, 5000);
    await h.handlers.get('smtp:sendWithUndo')!(null, SIGNED, 5000);
    await h.handlers.get('smtp:scheduleSend')!(null, { ...SIGNED, accountId: 'acct-2' }, 1_800_000_000);
    h.smtpClient = null;
    h.smtpClientFor = { getConfig: () => null, maxMessageBytes: () => null };
    await h.handlers.get('smtp:sendWithUndo')!(null, SIGNED, 5000);
    await h.handlers.get('smtp:sendWithUndo')!(null, { ...SIGNED, accountId: 'acct-2' }, 5000);
    expect(h.signingKeyFor.mock.calls).toEqual([
      ['alias@example.org'],
      ['me@example.org'],
      ['sales@example.org'],
      ['me@example.org'],
      ['sales@example.org'],
    ]);
  });

  // Breaks: with no SMTP config yet, a locked send is queued (and dead-lettered later) instead of refused.
  it('refuses a locked send before the SMTP client has a config', async () => {
    h.smtpClient = { getConfig: () => null, maxMessageBytes: () => null };
    h.signingKeyFor.mockRejectedValue(new PgpKeyringError('locked'));
    expect(await h.handlers.get('smtp:sendWithUndo')!(null, SIGNED, 5000)).toEqual(LOCKED);
    expect(h.enqueueHeld).not.toHaveBeenCalled();
  });

  // Breaks (CASA 4.1.4): an unlocked (or unsigned) send is held back, or a
  // cause other than a locked key reaches the composer as a code.
  it('queues every other send as before, with no code', async () => {
    h.signingKeyFor.mockRejectedValueOnce(new PgpKeyringError('not-found'));
    // `accountId`: whose outbox holds the row (the active account here).
    expect(await h.handlers.get('smtp:sendWithUndo')!(null, SIGNED, 5000)).toEqual({ success: true, id: 41, accountId: 'acct-1' });
    h.enqueueHeld.mockClear();
    expect(await h.handlers.get('smtp:sendWithUndo')!(null, SIGNED, 5000)).toEqual({ success: true, id: 41, accountId: 'acct-1' });
    expect(await h.handlers.get('smtp:scheduleSend')!(null, SIGNED, 1_800_000_000)).toEqual({ success: true, id: 42, accountId: 'acct-1' });
    expect(h.enqueueHeld).toHaveBeenCalledOnce();
    expect(h.scheduleSend).toHaveBeenCalledOnce();
  });
});
