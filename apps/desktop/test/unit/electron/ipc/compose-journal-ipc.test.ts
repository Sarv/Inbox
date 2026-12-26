import { beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: a message leaves the journal of unsent ones
// although it is stored nowhere else, or stays in it after it was sent or saved
// and is offered again.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  enqueueHeld: vi.fn(), scheduleSend: vi.fn(), storageOf: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => h.handlers.set(name, fn) },
  dialog: {}, shell: {}, app: { getPath: () => '/tmp', getName: () => 'Test', isPackaged: false }, safeStorage: {},
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/services/accounts-registry', () => ({ readRegistryAccounts: () => [], registryAccountEmail: () => 'me@work.test', readOwnAddresses: () => [] }));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: vi.fn(), getStorage: vi.fn(() => null), getStorageFor: vi.fn(), getSyncEngine: vi.fn(() => null), getSyncEngineFor: vi.fn(),
  getSmtpClient: () => ({ getConfig: () => ({ username: 'me@work.test' }), maxMessageBytes: () => null }), getSmtpClientFor: () => null, setSmtpClient: vi.fn(), setSmtpClientFor: vi.fn(),
  getMainWindow: () => null, getCurrentAccountId: vi.fn(() => 'acct-1'), getAllAccountIds: () => ['acct-1'], sendToWindow: vi.fn(),
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn() }));
vi.mock('../../../../electron/services/account-target', () => ({ requireNamedOrActiveStorage: h.storageOf }));
vi.mock('../../../../electron/services/oauth-service', () => ({ getValidAccessToken: vi.fn() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({ getPipelineUserName: vi.fn(() => 'Me') }));
vi.mock('../../../../electron/services/outbox-service', () => ({
  getOutboxQueue: vi.fn(), drainOutbox: vi.fn(), getOutboxQueueForAccount: vi.fn(), drainOutboxForAccount: vi.fn(), notifyOutboxChanged: vi.fn(),
}));
vi.mock('../../../../electron/services/outbox-target', () => ({
  NO_SENDING_ACCOUNT_MESSAGE: 'none', OUTBOX_ACCOUNT_UNAVAILABLE_MESSAGE: 'unavailable', outboxOwnerForSend: vi.fn(() => 'acct-1'),
  requireOutboxQueueFor: vi.fn(async () => ({ queue: { enqueueHeld: h.enqueueHeld, scheduleSend: h.scheduleSend }, accountId: 'acct-1' })),
}));
vi.mock('../../../../electron/services/pgp-service', () => ({ sendTransformFor: vi.fn(), getPgpKeyring: () => ({}) }));
vi.mock('../../../../electron/ipc/follow-up-handlers', () => ({ recordFollowUpForSend: vi.fn() }));

const db = await import('../../../../electron/services/__testing__/fake-core-db');
const { registerDraftHandlers } = await import('../../../../electron/ipc/draft-handlers');
const { registerSmtpHandlers } = await import('../../../../electron/ipc/smtp-handlers');
const { listUnsentMessages } = await import('../../../../electron/services/compose-journal');

const call = (name: string, ...args: unknown[]) => h.handlers.get(name)!({}, ...args) as Promise<any>;
const message = (over: Record<string, unknown> = {}) => ({ composeId: 'c-1', rev: 1, mode: 'new', to: 'a@x.test', subject: 'S', htmlBody: '<p>x</p>', attachments: [], accountId: 'acct-1', ...over });
const mail = { to: ['a@x.test'], subject: 'S', body: 'x', composer: { id: 'c-1' } };
const left = () => listUnsentMessages().map((entry) => entry.composeId).sort();

beforeEach(async () => {
  vi.clearAllMocks();
  db.state.failBlobWrite = false;
  db.state.fail.clear();
  h.handlers.clear();
  h.enqueueHeld.mockResolvedValue({ id: 1 });
  h.scheduleSend.mockResolvedValue({ id: 2 });
  registerDraftHandlers();
  registerSmtpHandlers();
  for (const id of left()) await call('composeJournal:forget', id);
  await call('composeJournal:keep', message());
  await call('composeJournal:keep', message({ composeId: 'other' }));
});

describe('a message that is stored for sending', () => {
  // Breaks: a sent (or scheduled) message is offered again at the next start, and goes out twice.
  it.each([['smtp:sendWithUndo', 5000], ['smtp:scheduleSend', 1_900_000_000]])('leaves the journal (%s), the others stay', async (channel, when) => {
    expect(await call(channel, mail, when)).toMatchObject({ success: true });
    expect(left()).toEqual(['other']);
  });

  // Breaks: a send that was not stored takes the only copy of the text with it.
  it.each([['smtp:sendWithUndo', 5000], ['smtp:scheduleSend', 1_900_000_000]])('stays when the outbox refused it (%s)', async (channel, when) => {
    h.enqueueHeld.mockRejectedValue(new Error('disk full'));
    h.scheduleSend.mockRejectedValue(new Error('disk full'));
    expect(await call(channel, mail, when)).toMatchObject({ success: false });
    expect(left()).toEqual(['c-1', 'other']);
  });

  // Breaks: a journal that cannot be written reports a stored message as not sent, and it is sent again by hand.
  it('counts as stored when the journal cannot be written, and without a composer nothing is touched', async () => {
    db.state.failBlobWrite = true;
    expect(await call('smtp:sendWithUndo', mail, 5000)).toMatchObject({ success: true, id: 1 });
    expect(await call('smtp:sendWithUndo', { ...mail, composer: undefined }, 5000)).toMatchObject({ success: true });
    expect(left()).toEqual(['c-1', 'other']);
  });
});

describe('the journal over the bridge', () => {
  // Breaks: Restore cannot say which files the saved draft still has.
  it('opens a message with the saved draft its files are in, from its own mailbox', async () => {
    const getEmailByMessageId = vi.fn(async () => ({ id: 'd-row', hasAttachments: true, attachmentNames: '["a.pdf"]', attachmentSizes: '[1]', pgpStatus: null, subject: 'not needed' }));
    h.storageOf.mockResolvedValue({ getEmailByMessageId });
    await call('composeJournal:keep', message({ composeId: 'f', accountId: 'acct-2', draftMessageId: '<d@x>', attachments: [{ filename: 'a.pdf', size: 1 }] }));
    expect((await call('composeJournal:open', 'f')).data.savedDraft).toEqual({ id: 'd-row', hasAttachments: true, attachmentNames: '["a.pdf"]', attachmentSizes: '[1]', pgpStatus: null });
    expect(h.storageOf).toHaveBeenCalledExactlyOnceWith('acct-2');
    expect(getEmailByMessageId).toHaveBeenCalledWith('<d@x>');
    // No files, or no draft: nothing to look up.
    expect((await call('composeJournal:open', 'c-1')).data.savedDraft).toBeUndefined();
    expect(h.storageOf).toHaveBeenCalledOnce();
  });

  // Breaks: a mailbox that is gone, or a draft deleted elsewhere, keeps the text from opening.
  it.each([
    ['its mailbox is gone', () => h.storageOf.mockRejectedValue(new Error('no such account'))],
    ['its draft is gone', () => h.storageOf.mockResolvedValue({ getEmailByMessageId: async () => null })],
  ])('opens a message although %s', async (_why, arrange) => {
    arrange();
    await call('composeJournal:keep', message({ composeId: 'f', draftMessageId: '<d@x>', attachments: [{ filename: 'a.pdf', size: 1 }] }));
    expect(await call('composeJournal:open', 'f')).toMatchObject({ success: true, data: { subject: 'S', savedDraft: undefined } });
  });

  // Breaks: a failure reads as success, or shows the database's own words.
  it('answers a failure with a fixed sentence', async () => {
    db.state.failBlobWrite = true;
    expect(await call('composeJournal:keep', message())).toEqual({ success: false, error: 'Your message is not being kept on this computer while you write.' });
    expect(await call('composeJournal:forget', 'c-1')).toEqual({ success: false, error: 'Could not discard the unsent message.' });
    expect(await call('composeJournal:open', 'nope')).toEqual({ success: false, error: 'This message is no longer waiting here.' });
    vi.resetModules();
    h.handlers.clear();
    (await import('../../../../electron/ipc/draft-handlers')).registerDraftHandlers();
    db.state.fail.add('blob-read');
    expect(await call('composeJournal:list')).toEqual({ success: false, error: 'Could not read your unsent messages.' });
  });
});
