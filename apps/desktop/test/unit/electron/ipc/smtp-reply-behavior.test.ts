import type { SendEmailOptions } from '@sarvinbox/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const mailbox = () => ({
    getEmailsByMessageIds: vi.fn(),
    actions: [] as Array<{ emailId: string; actionType: string; source: string; actionValue: string }>,
    repo: { getActionsByEmail: vi.fn(), getPendingDecisions: vi.fn() },
    getRepositories() { return { agent: this.repo }; },
  });
  return {
    a: mailbox(), b: mailbox(), active: 'acct-a', logUserAction: vi.fn(),
    engine: { markAnswered: vi.fn(async () => 'success'), isConnected: () => false },
    client: { config: { from: 'me@example.test', host: 'smtp.example.test' }, isConnected: () => true, getConfig: () => ({}), sendEmail: vi.fn() },
  };
});

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() }, dialog: {}, app: { getPath: () => '/tmp' } }));
vi.mock('../../../../electron/shared', () => ({
  getStorage: () => h.active === 'acct-a' ? h.a : h.b,
  getStorageFor: (id: string) => id === 'acct-b' ? h.b : id === 'acct-a' ? h.a : null,
  getCurrentAccountId: () => h.active,
  getSmtpClient: () => h.client, getSmtpClientFor: () => h.client,
  setSmtpClient: vi.fn(), setSmtpClientFor: vi.fn(), getMainWindow: () => null,
  getSyncEngine: () => null, getSyncEngineFor: (id: string) => id === 'acct-b' ? h.engine : null,
  getAccountIdForStorage: (storage: unknown) => storage === h.a ? 'acct-a' : 'acct-b',
}));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({ getPipelineUserName: () => 'Me' }));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn() }));
vi.mock('../../../../electron/services/accounts-registry', () => ({ registryAccountEmail: () => 'me@example.test' }));
vi.mock('../../../../electron/services/oauth-service', () => ({ getAccessTokenForMailHost: vi.fn() }));
vi.mock('../../../../electron/services/pgp-service', () => ({ sendTransformFor: vi.fn() }));
vi.mock('../../../../electron/services/outbox-service', () => ({
  getOutboxQueue: vi.fn(), drainOutbox: vi.fn(), getOutboxQueueForAccount: vi.fn(),
  drainOutboxForAccount: vi.fn(), notifyOutboxChanged: vi.fn(),
}));
vi.mock('../../../../electron/ipc/agent-handlers', () => ({ logUserAction: h.logUserAction }));
vi.mock('../../../../electron/ipc/draft-handlers', () => ({ deleteDraftsForThread: vi.fn(), deleteDraft: vi.fn(async () => ({ success: true })) }));
vi.mock('../../../../electron/ipc/follow-up-handlers', () => ({ recordFollowUpForSend: vi.fn() }));
vi.mock('../../../../electron/services/local-calendar-invitations', () => ({
  getLocalCalendarInvitationService: () => ({ assertResponseDelivery: vi.fn() }),
  CalendarInvitationValidationError: class extends Error {},
}));

import { deleteDraft, deleteDraftsForThread } from '../../../../electron/ipc/draft-handlers';
import { recordFollowUpForSend } from '../../../../electron/ipc/follow-up-handlers';
import { sendEmailFromMain, sentDraftsRemoved } from '../../../../electron/ipc/smtp-handlers';

const options: SendEmailOptions = {
  to: ['client@example.test'], subject: 'Re: Proposal', body: 'The updated quote is attached.', inReplyTo: '<original@example.test>',
};

beforeEach(() => {
  h.active = 'acct-a';
  h.client.sendEmail.mockReset().mockResolvedValue({ success: true, messageId: '<sent@example.test>' });
  for (const storage of [h.a, h.b]) {
    storage.actions = [];
    storage.getEmailsByMessageIds.mockReset().mockResolvedValue([{ id: 'original', messageId: '<original@example.test>', fromAddress: 'client@example.test', threadId: 'thread-1' }]);
    storage.repo.getPendingDecisions.mockReset().mockResolvedValue([]);
    storage.repo.getActionsByEmail.mockReset().mockImplementation(async (id: string) => storage.actions.filter(action => action.emailId === id));
  }
  h.logUserAction.mockReset().mockImplementation(async (emailId: string, actionType: string, actionOptions: { source: string; actionValue: string }, storage: typeof h.a) => {
    storage.actions.push({ emailId, actionType, ...actionOptions });
  });
});

describe('successful manual replies provide mailbox-local engagement evidence', () => {
  it('records a reply only after SMTP accepts it and identifies the original sender in the sending mailbox', async () => {
    expect(await sendEmailFromMain(options)).toMatchObject({ success: true });
    expect(h.logUserAction).toHaveBeenCalledExactlyOnceWith('original', 'reply', {
      source: 'user', threadId: 'thread-1', senderAddress: 'client@example.test', actionValue: JSON.stringify({ sentMessageId: 'sent@example.test' }),
    }, h.a);
    expect(h.client.sendEmail.mock.invocationCallOrder[0]).toBeLessThan(h.logUserAction.mock.invocationCallOrder[0]);
  });

  it('retains the explicitly named account when the active mailbox changes during SMTP submission', async () => {
    let accept!: (result: unknown) => void;
    h.client.sendEmail.mockReturnValueOnce(new Promise(resolve => { accept = resolve; }));
    const pending = sendEmailFromMain({ ...options, accountId: 'acct-b' });
    h.active = 'acct-b';
    accept({ success: true, messageId: '<sent@example.test>' });
    await pending;
    expect(h.logUserAction).toHaveBeenCalledExactlyOnceWith('original', 'reply', expect.objectContaining({ source: 'user' }), h.b);
    expect(h.a.actions).toEqual([]);
  });

  it('keeps an unscoped send in its original mailbox if the active account changes while sending', async () => {
    let accept!: (result: unknown) => void;
    h.client.sendEmail.mockReturnValueOnce(new Promise(resolve => { accept = resolve; }));
    const pending = sendEmailFromMain(options);
    h.active = 'acct-b';
    accept({ success: true, messageId: '<sent@example.test>' });
    await pending;
    expect(h.logUserAction).toHaveBeenCalledExactlyOnceWith('original', 'reply', expect.objectContaining({ source: 'user' }), h.a);
  });

  it('records reply-all without treating CC recipients as separate inbound senders', async () => {
    await sendEmailFromMain({ ...options, cc: ['team@example.test'] });
    expect(h.logUserAction).toHaveBeenCalledExactlyOnceWith('original', 'reply_all', expect.objectContaining({ senderAddress: 'client@example.test' }), h.a);
  });

  it('does not teach from a failed/queued attempt but records a later successful outbox retry once', async () => {
    h.client.sendEmail.mockResolvedValueOnce({ success: false, transient: true, error: 'offline' });
    expect(await sendEmailFromMain(options)).toMatchObject({ success: false, transient: true });
    expect(h.logUserAction).not.toHaveBeenCalled();
    await sendEmailFromMain(options);
    await sendEmailFromMain(options);
    expect(h.logUserAction).toHaveBeenCalledOnce();
  });

  it('does not mistake an autonomous agent send for the user replying', async () => {
    expect(await sendEmailFromMain(options, { source: 'agent_auto' })).toMatchObject({ success: true });
    expect(h.logUserAction).not.toHaveBeenCalled();
  });

  it('does not trust a provenance flag supplied inside the mail payload', async () => {
    await sendEmailFromMain({ ...options, source: 'agent_auto' } as SendEmailOptions);
    expect(h.logUserAction).toHaveBeenCalledExactlyOnceWith('original', 'reply', expect.objectContaining({ source: 'user' }), h.a);
  });

  it.each(['fresh message', 'missing parent', 'wrong parent', 'failed history lookup'])('does not fabricate a reply event for %s', async condition => {
    if (condition === 'missing parent') h.a.getEmailsByMessageIds.mockResolvedValue([]);
    if (condition === 'wrong parent') h.a.getEmailsByMessageIds.mockResolvedValue([{ id: 'wrong', messageId: '<different@example.test>', fromAddress: 'other@example.test' }]);
    if (condition === 'failed history lookup') h.a.repo.getActionsByEmail.mockRejectedValue(new Error('database unavailable'));
    const result = await sendEmailFromMain(condition === 'fresh message' ? { ...options, inReplyTo: undefined } : options);
    expect(result.success).toBe(true);
    expect(h.logUserAction).not.toHaveBeenCalled();
  });

  it('serializes concurrent completion of the same SMTP Message-ID to avoid duplicate engagement', async () => {
    await Promise.all([sendEmailFromMain(options), sendEmailFromMain(options)]);
    expect(h.logUserAction).toHaveBeenCalledOnce();
  });
});

describe('a forward answers nobody', () => {
  const decision = { id: 'decision-1', emailId: 'original', proposedAction: 'reply' };
  const withPendingReply = () => {
    const updateDecisionStatus = vi.fn();
    h.a.repo.getPendingDecisions.mockResolvedValue([decision]);
    Object.assign(h.a.repo, { updateDecisionStatus });
    Object.assign(h.a, { getEmailsByIds: vi.fn(async () => [{ id: 'original', threadId: 'thread-1' }]) });
    return updateDecisionStatus;
  };
  beforeEach(() => { vi.mocked(deleteDraftsForThread).mockClear(); });

  // Breaks (compose-3): forwarding a mail to a colleague deletes the half-written
  // reply waiting in that conversation, and marks the mail as answered.
  it('leaves the conversation, its unsent reply and its proposals alone', async () => {
    const updateDecisionStatus = withPendingReply();
    expect(await sendEmailFromMain({ ...options, subject: 'Fwd: Proposal', kind: 'forward' })).toMatchObject({ success: true });
    expect(deleteDraftsForThread).not.toHaveBeenCalled();
    expect(updateDecisionStatus).not.toHaveBeenCalled();
    expect(h.logUserAction).not.toHaveBeenCalled();
  });

  // Breaks: an answered conversation keeps its old draft, which opens again as
  // if nothing had been sent. A row an older build queued has no kind.
  it.each([['a reply', 'reply' as const], ['an Outbox row with no kind', undefined]])('still clears the drafts after %s', async (_name, kind) => {
    const updateDecisionStatus = withPendingReply();
    await sendEmailFromMain({ ...options, kind });
    expect(deleteDraftsForThread).toHaveBeenCalledExactlyOnceWith('acct-a', 'thread-1');
    expect(updateDecisionStatus).toHaveBeenCalledOnce();
    expect(h.logUserAction).toHaveBeenCalledOnce();
  });
});

describe('a late copy for the people the server refused', () => {
  // Breaks (W1): "Retry" in the Outbox, days later, deletes the reply the user
  // has begun in that conversation since, writes a deleted Sent row back, and
  // starts the reminder again: all that belongs to the first delivery.
  it('goes out, and touches nothing else', async () => {
    const prepare = vi.fn();
    const updateDecisionStatus = vi.fn();
    h.b.repo.getPendingDecisions.mockResolvedValue([{ id: 'decision-1', emailId: 'original', proposedAction: 'reply' }]);
    Object.assign(h.b.repo, { updateDecisionStatus });
    Object.assign(h.b, { getEmailsByIds: vi.fn(async () => [{ id: 'original', threadId: 'thread-1' }]), db: { prepare } });
    for (const mock of [deleteDraft, deleteDraftsForThread, recordFollowUpForSend]) vi.mocked(mock).mockClear();
    h.engine.markAnswered.mockClear();

    const late = { ...options, accountId: 'acct-b', composer: { id: 'c-1' }, queued: { messageId: '<sent@example.test>', at: 1, onlyTo: ['client@example.test'] } };
    expect(await sendEmailFromMain(late)).toMatchObject({ success: true });
    await new Promise((resolve) => { setTimeout(resolve, 0); });

    expect(h.client.sendEmail).toHaveBeenCalledOnce();
    for (const mock of [deleteDraft, deleteDraftsForThread, recordFollowUpForSend, updateDecisionStatus, h.logUserAction, h.engine.markAnswered, prepare]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });
});

describe('the message that was answered, on its server', () => {
  const settled = () => new Promise((resolve) => { setTimeout(resolve, 0); });
  beforeEach(() => {
    h.engine.markAnswered.mockReset().mockResolvedValue('success');
    h.b.getEmailsByMessageIds.mockResolvedValue([
      { id: 'original', uid: 7, folderId: 'inbox', messageId: '<original@example.test>', fromAddress: 'client@example.test', threadId: 'thread-1' },
      { id: 'copy', uid: 3, folderId: 'work', messageId: '<original@example.test>', fromAddress: 'client@example.test', threadId: 'thread-1' },
      // Moved a moment ago: it has no number on the server yet. And a folder that is gone.
      { id: 'moving', uid: -5, folderId: 'inbox', messageId: '<original@example.test>', threadId: 'thread-1' },
      { id: 'lost', uid: 9, folderId: 'gone', messageId: '<original@example.test>', threadId: 'thread-1' },
    ]);
    Object.assign(h.b, { getFolder: vi.fn(async (id: string) => ({ inbox: { path: 'INBOX' }, work: { path: 'Work' } } as Record<string, unknown>)[id] ?? null) });
  });

  // Breaks (W27): the webmail and the phone show a mail answered here as never answered.
  it.each([['reply', 'replied'], [undefined, 'replied'], ['forward', 'forwarded']] as const)('is marked in every folder of the sending account (%s)', async (kind, how) => {
    await sendEmailFromMain({ ...options, kind, accountId: 'acct-b' });
    await settled();
    expect(h.engine.markAnswered.mock.calls).toEqual([['INBOX', 7, how], ['Work', 3, how]]);
  });

  // Breaks: a mail is marked as answered though the answer never went out, or a new mail marks one.
  it('is left alone when nothing answered it', async () => {
    h.client.sendEmail.mockResolvedValueOnce({ success: false, transient: true, error: 'offline' });
    await sendEmailFromMain({ ...options, accountId: 'acct-b' });
    await sendEmailFromMain({ ...options, inReplyTo: undefined, accountId: 'acct-b' });
    await settled();
    expect(h.engine.markAnswered).not.toHaveBeenCalled();
  });

  // Breaks: a send that went out is reported as failed, and is sent again.
  it('does not decide whether the send worked', async () => {
    h.engine.markAnswered.mockRejectedValue(new Error('locked'));
    expect(await sendEmailFromMain({ ...options, accountId: 'acct-b' })).toMatchObject({ success: true });
    await settled();
    expect(h.engine.markAnswered).toHaveBeenCalledOnce();
  });
});

describe('the draft a sent message was saved as', () => {
  const composer = { id: 'c-1', draftMessageId: '<draft@example.test>' };
  beforeEach(() => { vi.mocked(deleteDraft).mockClear(); });

  // Breaks (compose-10): a message that goes out after its window closed (held
  // for Undo, scheduled, retried) stays in Drafts as if it was never sent.
  it.each(['forward', 'reply', undefined] as const)('is removed by main, in the sending account (%s)', async (kind) => {
    await sendEmailFromMain({ ...options, kind, composer, accountId: 'acct-b' });
    expect(deleteDraft).toHaveBeenCalledExactlyOnceWith({ composeId: 'c-1', messageId: '<draft@example.test>', accountId: 'acct-b' });
  });

  // Breaks: the only copy the user can still edit is gone though nothing was sent.
  it('is kept when the send failed', async () => {
    h.client.sendEmail.mockResolvedValueOnce({ success: false, transient: true, error: 'offline' });
    await sendEmailFromMain({ ...options, composer });
    expect(deleteDraft).not.toHaveBeenCalled();
  });

  // Breaks: a send that went out is reported as failed, and is sent again.
  it('does not decide whether the send worked', async () => {
    vi.mocked(deleteDraft).mockRejectedValueOnce(new Error('locked'));
    expect(await sendEmailFromMain({ ...options, composer })).toMatchObject({ success: true });
    await sendEmailFromMain(options);
    expect(deleteDraft).toHaveBeenCalledOnce();
  });

  // Breaks (lifecycle-10): the Outbox marks a send as done only when this
  // returns. Waiting for the mail server to delete drafts first, a quit in
  // between sends the message a second time at the next start.
  it('is not waited for by the send, only by the quit', async () => {
    const removed: Array<() => void> = [];
    const slowly = () => new Promise<never>((resolve) => { removed.push(resolve as () => void); });
    vi.mocked(deleteDraft).mockImplementationOnce(slowly);
    vi.mocked(deleteDraftsForThread).mockImplementationOnce(slowly);
    h.a.repo.getPendingDecisions.mockResolvedValue([{ id: 'decision-1', emailId: 'original', proposedAction: 'reply' }]);
    Object.assign(h.a.repo, { updateDecisionStatus: vi.fn() });
    Object.assign(h.a, { getEmailsByIds: vi.fn(async () => [{ id: 'original', threadId: 'thread-1' }]) });

    expect(await sendEmailFromMain({ ...options, composer })).toMatchObject({ success: true });
    expect(removed).toHaveLength(2);

    let gone = false;
    const quit = sentDraftsRemoved().then(() => { gone = true; });
    removed[0]!();
    await new Promise((resolve) => setImmediate(resolve));
    expect(gone).toBe(false);
    removed[1]!();
    await quit;
    // Nothing is left to wait for after that.
    await sentDraftsRemoved();
  });
});
