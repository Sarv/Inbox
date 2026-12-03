import { transportOptInsOf } from '@sarvinbox/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  registered: true,
  suspended: false,
  storage: {} as { getEmail: ReturnType<typeof vi.fn>; getFolder: ReturnType<typeof vi.fn> },
  engine: {} as {
    isConnected: ReturnType<typeof vi.fn>; isConnectedWith: ReturnType<typeof vi.fn>; hasConnectionConfig: ReturnType<typeof vi.fn>; isConnecting: ReturnType<typeof vi.fn>;
    ensureConnection: ReturnType<typeof vi.fn>; connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; fetchBody: ReturnType<typeof vi.fn>;
  },
  secrets: vi.fn(),
  narrowTransport: vi.fn(),
  token: vi.fn(),
  account: { id: 'work', email: 'rc@example.test', imapConfig: { host: 'imap.example.test', port: 993, secure: true, username: 'rc@example.test' } as Record<string, unknown> },
}));

vi.mock('../../../../electron/shared', () => ({ getIsQuitting: () => false, getSystemSuspended: () => state.suspended }));
vi.mock('../../../../electron/services/account-target', () => ({
  requireTargetAccountId: (id: string) => { if (!state.registered || id !== 'work') throw new Error('unknown account'); return id; },
  requireAccountStorage: async (id: string) => { if (!state.registered || id !== 'work') throw new Error('unknown account'); return state.storage; },
  resolveNamedOrActiveAccountTarget: async () => ({ storage: state.storage, syncEngine: state.engine }),
}));
vi.mock('../../../../electron/services/accounts-registry', () => ({ readRegistryAccounts: () => state.registered ? [state.account] : [] }));
vi.mock('../../../../electron/services/secure-credential-store', () => ({
  getAccountSecrets: state.secrets,
  bindAccountSecretHost: vi.fn(), bindAccountSecretTransport: vi.fn(),
  narrowAccountSecretTransport: state.narrowTransport,
}));
vi.mock('../../../../electron/services/oauth-service', () => ({ attachImapBearer: (config: unknown) => config, getAccessTokenForMailHost: state.token }));

import { ensureAssistantMailboxConnection, fetchAssistantMessageBody } from '../../../../electron/services/assistant-mailbox-download';
import { captureRegistryForLegacyBinding } from '../../../../electron/services/vault-credentials';

beforeEach(() => {
  state.registered = true; state.suspended = false;
  let connected = false;
  let configured = false;
  state.account.imapConfig = { host: 'imap.example.test', port: 993, secure: true, username: 'rc@example.test' };
  state.secrets.mockReset().mockResolvedValue({ imap: {
    password: 'synthetic-secret', host: 'imap.example.test', allowInsecureTLS: false, allowPlaintext: false,
  } });
  state.narrowTransport.mockReset().mockResolvedValue(undefined);
  state.token.mockReset().mockResolvedValue('synthetic-token');
  state.storage = {
    getEmail: vi.fn(async () => ({ id: 'quote', folderId: 'sent-folder', uid: 0, cleanBody: null, rawBody: null, attachmentNames: null })),
    getFolder: vi.fn(async () => ({ path: 'Sent' })),
  };
  state.engine = {
    isConnected: vi.fn(() => connected), hasConnectionConfig: vi.fn(() => configured), isConnecting: vi.fn(() => false),
    ensureConnection: vi.fn(async () => { connected = true; return true; }),
    connect: vi.fn(async () => { connected = true; configured = true; }),
    isConnectedWith: vi.fn((config: unknown) => state.engine.connect.mock.calls.some(([value]) => value === config)),
    disconnect: vi.fn(async () => { connected = false; }),
    fetchBody: vi.fn(async (_emailId, _folder, _uid, options) => {
      options?.onStart?.();
      state.storage.getEmail.mockResolvedValue({ id: 'quote', folderId: 'sent-folder', uid: 82, cleanBody: 'TCS quotation attached', rawBody: '<p>TCS quotation attached</p>', attachmentNames: '["TCS.pdf"]' });
      return { rawBody: '<p>TCS quotation attached</p>', cleanBody: 'TCS quotation attached', contentType: 'text/html', source: 'synthetic' };
    }),
  };
});

describe('automatic account-safe assistant downloads', () => {
  // Changed deliberately (certificate pinning, CASA 4.1.2): the dialled config
  // used to carry `allowInsecureTLS: false`; the retired switch is now absent,
  // and so is any pin when the account approved none.
  it('connects a fresh non-active account with its own vault credentials and preserves TLS validation', async () => {
    await ensureAssistantMailboxConnection('work');
    expect(state.engine.connect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      host: 'imap.example.test', username: 'rc@example.test', password: 'synthetic-secret',
    }));
    const dialled = state.engine.connect.mock.calls[0][0];
    expect(transportOptInsOf(dialled)).toEqual({ allowPlaintext: false });
    expect(dialled).not.toHaveProperty('tlsOptions');
    expect(dialled).not.toHaveProperty('allowInsecureTLS');
    expect(dialled).not.toHaveProperty('certificatePin');
    expect(state.engine.ensureConnection).not.toHaveBeenCalled();
  });

  it('reuses the existing reconnect ladder without retrying known-rejected credentials', async () => {
    state.engine.hasConnectionConfig.mockReturnValue(true);
    state.engine.ensureConnection.mockResolvedValue(false);
    await expect(ensureAssistantMailboxConnection('work')).rejects.toThrow('could not reconnect');
    await expect(ensureAssistantMailboxConnection('work')).rejects.toThrow('try again shortly');
    expect(state.engine.ensureConnection).toHaveBeenCalledOnce();
    expect(state.engine.connect).not.toHaveBeenCalled();
    expect(state.secrets).not.toHaveBeenCalled();
    expect(state.engine.disconnect).not.toHaveBeenCalled();
  });

  it('refreshes OAuth credentials for the account being downloaded', async () => {
    state.account.imapConfig = { ...state.account.imapConfig, host: 'imap.gmail.com', authMethod: 'oauth2', oauthProvider: 'gmail' };
    await ensureAssistantMailboxConnection('work');
    expect(state.token).toHaveBeenCalledWith('gmail', 'rc@example.test', 'imap', 'imap.gmail.com');
    expect(state.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ accessToken: 'synthetic-token' }));
    expect(state.secrets).not.toHaveBeenCalled();
  });

  it('does not dial when the host-bound OAuth guard refuses the registry host', async () => {
    state.account.imapConfig = { ...state.account.imapConfig, host: 'imap.foreign.test', authMethod: 'oauth2', oauthProvider: 'gmail' };
    state.token.mockRejectedValue(new Error('A gmail sign-in can only be used with gmail mail servers'));
    await expect(ensureAssistantMailboxConnection('work')).rejects.toThrow('only be used');
    expect(state.token).toHaveBeenCalledExactlyOnceWith('gmail', 'rc@example.test', 'imap', 'imap.foreign.test');
    expect(state.engine.connect).not.toHaveBeenCalled();
    expect(state.secrets).not.toHaveBeenCalled();
  });

  it('requires an OAuth provider instead of silently trying a saved password', async () => {
    state.account.imapConfig = { ...state.account.imapConfig, authMethod: 'oauth2' };
    await expect(ensureAssistantMailboxConnection('work')).rejects.toThrow('OAuth provider');
    expect(state.engine.connect).not.toHaveBeenCalled();
    expect(state.secrets).not.toHaveBeenCalled();
  });

  it('uses the real foreground vault host binding rather than a legacy alias password alone', async () => {
    state.account.imapConfig = { ...state.account.imapConfig, host: 'imap.foreign.test' };
    await expect(ensureAssistantMailboxConnection('work')).rejects.toThrow('Re-enter your password');
    expect(state.engine.connect).not.toHaveBeenCalled();
  });

  // Breaks the user being told what to do: "needs its password or sign-in refreshed"
  // would do, but the assistant must not dial, and must say the same thing connect does.
  it('asks for the password when nothing says which server a saved one is for', async () => {
    state.registered = false;
    captureRegistryForLegacyBinding();
    state.registered = true;
    state.secrets.mockResolvedValue({ imap: { password: 'synthetic-secret' } });
    await expect(ensureAssistantMailboxConnection('work')).rejects.toThrow('has no record of which server');
    expect(state.engine.connect).not.toHaveBeenCalled();
  });

  // Changed deliberately (certificate pinning, CASA 4.1.2): the "without
  // checking" row (allowInsecureTLS) is gone — the switch is retired and
  // relaxes nothing, so it is not refused either (next test).
  it.each([
    { security: 'none', secure: false, port: 143, message: 'without encryption' },
  ])('refuses to send a saved password over a newly relaxed transport ($message)', async ({ message, ...patch }) => {
    state.account.imapConfig = { ...state.account.imapConfig, ...patch };
    await expect(ensureAssistantMailboxConnection('work')).rejects.toThrow(message);
    expect(state.engine.connect).not.toHaveBeenCalled();
  });

  // Replaces 'preserves an explicitly saved self-signed opt-in' (certificate
  // pinning): a registry config or saved password carrying the retired switch
  // connects verified, without it. Breaks: an agent download becomes the one
  // path that still dials an old self-signed account without checks.
  it('ignores the retired self-signed switch on the registry config and the saved password', async () => {
    state.account.imapConfig = { ...state.account.imapConfig, allowInsecureTLS: true };
    state.secrets.mockResolvedValue({ imap: { password: 'synthetic-secret', host: 'imap.example.test', allowInsecureTLS: true, allowPlaintext: false } });
    await ensureAssistantMailboxConnection('work');
    expect(state.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ password: 'synthetic-secret' }));
    expect(state.engine.connect.mock.calls[0][0]).not.toHaveProperty('allowInsecureTLS');
    expect(state.narrowTransport).not.toHaveBeenCalled();
  });

  // CASA 4.1.2. Breaks: an agent download dials an approved self-signed server
  // without its pin (fails), or with a pin a registry write supplied.
  it('dials with the certificate approved for this server, never one from the registry config', async () => {
    const approved = { host: 'imap.example.test', port: 993, sha256: Array(32).fill('AB').join(':'), pem: 'APPROVED-PEM', approvedAt: 1, subject: 's', issuer: 'i', validFrom: 'f', validTo: 't' };
    state.account.imapConfig = { ...state.account.imapConfig, certificatePin: { sha256: 'CD', pem: 'REGISTRY-PEM' } };
    state.secrets.mockResolvedValue({ imap: { password: 'synthetic-secret', host: 'imap.example.test', allowPlaintext: false }, certificates: { imap: approved } });
    await ensureAssistantMailboxConnection('work');
    expect(state.engine.connect.mock.calls[0][0].certificatePin).toEqual({ sha256: approved.sha256, pem: 'APPROVED-PEM' });
  });

  it('narrows unused saved transport relaxations only after this exact configuration connected', async () => {
    state.secrets.mockResolvedValue({ imap: { password: 'synthetic-secret', host: 'imap.example.test', allowPlaintext: true } });
    await ensureAssistantMailboxConnection('work');
    expect(state.narrowTransport).toHaveBeenCalledExactlyOnceWith('work', 'imap', 'synthetic-secret', ['allowPlaintext']);
    expect(state.engine.isConnectedWith).toHaveBeenCalledWith(state.engine.connect.mock.calls[0][0]);
  });

  it('does not narrow transport for a concurrent connection that used another configuration', async () => {
    state.secrets.mockResolvedValue({ imap: { password: 'synthetic-secret', host: 'imap.example.test', allowPlaintext: true } });
    state.engine.isConnectedWith.mockReturnValue(false);
    await ensureAssistantMailboxConnection('work');
    expect(state.narrowTransport).not.toHaveBeenCalled();
  });

  it('downloads zero-UID messages through the normal queue and returns newly discovered attachments', async () => {
    const result = await fetchAssistantMessageBody('work', 'quote');
    expect(state.engine.fetchBody).toHaveBeenCalledWith('quote', 'Sent', 0, expect.objectContaining({ onStart: expect.any(Function) }));
    expect(result).toMatchObject({ uid: 82, cleanBody: 'TCS quotation attached', attachmentNames: '["TCS.pdf"]' });
  });

  it('does not connect if body content is already cached', async () => {
    state.storage.getEmail.mockResolvedValue({ cleanBody: 'Stored quotation', rawBody: null });
    expect(await fetchAssistantMessageBody('work', 'quote')).toMatchObject({ cleanBody: 'Stored quotation' });
    expect(state.engine.connect).not.toHaveBeenCalled();
    expect(state.secrets).not.toHaveBeenCalled();
  });

  it('rejects removed accounts before connecting or exposing downloaded content', async () => {
    state.secrets.mockImplementation(async () => { state.registered = false; return { imap: {
      password: 'synthetic-secret', host: 'imap.example.test', allowInsecureTLS: false, allowPlaintext: false,
    } }; });
    await expect(ensureAssistantMailboxConnection('work')).rejects.toThrow('unknown account');
    expect(state.engine.connect).not.toHaveBeenCalled();
    expect(state.engine.fetchBody).not.toHaveBeenCalled();
  });

  it('stops the consumer on cancellation without closing another caller’s existing socket', async () => {
    const controller = new AbortController();
    let finish: ((value: boolean) => void) | undefined;
    state.engine.hasConnectionConfig.mockReturnValue(true);
    state.engine.ensureConnection.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const result = ensureAssistantMailboxConnection('work', controller.signal);
    await vi.waitFor(() => expect(state.engine.ensureConnection).toHaveBeenCalledOnce());
    controller.abort(new Error('Search cancelled'));
    await expect(result).rejects.toThrow('Search cancelled');
    state.engine.isConnected.mockReturnValue(true);
    finish?.(true);
    expect(state.engine.disconnect).not.toHaveBeenCalled();
  });
});
