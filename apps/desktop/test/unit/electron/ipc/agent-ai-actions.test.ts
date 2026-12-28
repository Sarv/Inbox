import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What the background AI did, stamped on the email's own row through the one
// shared action logger (logUserAction), read back by the list's AI icon, taken
// off again by Undo, and counted for the AI section. Real account databases.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  current: 'acct-a' as string | null,
  byId: new Map<string, unknown>(),
  sent: [] as Array<{ channel: string; payload: unknown }>,
  /** The mailbox's operation queue; null while the account is not connected yet. */
  engine: null as Record<string, unknown> | null,
  queued: [] as string[],
  registryUnreadable: false,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) },
}));
vi.mock('../../../../electron/shared', () => ({
  getCurrentAccountId: () => h.current,
  requireStorage: () => {
    const active = h.current ? h.byId.get(h.current) : null;
    if (!active) throw new Error('Storage not initialized');
    return active;
  },
  getSyncEngine: () => null,
  getStorageFor: (id: string) => h.byId.get(id) ?? null,
  getSyncEngineFor: () => null,
  getSyncEngineForStorage: () => h.engine,
  getAllAccountRuntimes: () => [],
  getAccountIdForStorage: (storage: unknown) => [...h.byId].find(([, value]) => value === storage)?.[0] ?? null,
  getMainWindow: () => ({ isDestroyed: () => false, webContents: { send: (channel: string, payload: unknown) => h.sent.push({ channel, payload }) } }),
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn() }));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  resolveAccountIdentity: () => ({ email: 'me@me.test', name: 'Me', aliases: ['me@me.test'] }),
  readRegistryAccounts: () => [{ id: 'acct-a' }, { id: 'acct-b' }],
  readOwnAddresses: () => { if (h.registryUnreadable) throw new Error('registry unreadable'); return new Set(['me@me.test']); },
}));
vi.mock('../../../../electron/services/agent-config-store', () => ({ saveAgentConfig: vi.fn(), loadAgentConfig: vi.fn() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({
  getUnifiedPipeline: vi.fn(() => null),
  setPipelineUserProfile: vi.fn(),
  SYSTEM_DISMISSAL_FEEDBACK: ['superseded-by-newer-email'],
}));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { logActionUndone, logUserAction, registerAgentHandlers } from '../../../../electron/ipc/agent-handlers';
import { recordAiActions } from '../../../../electron/services/ai-action-record';
import { openTestAccount, type TestAccount } from '../../../helpers/account-storage';

registerAgentHandlers();

let dir = '';
let a: TestAccount;
let b: TestAccount;
const stamp = async (account: TestAccount, id: string) => (await account.storage.getEmail(id))?.aiActions;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'agent-ai-actions-'));
  a = await openTestAccount(dir, 'a');
  b = await openTestAccount(dir, 'b');
  await a.add('t1', { id: 'm1', subject: 'Weekly deals' });
  await a.add('t2', { id: 'm2', subject: 'Invoice' });
  await b.add('t1', { id: 'm1', subject: 'Same id, other account' });
  h.current = 'acct-a';
  h.byId = new Map<string, unknown>([['acct-a', a.storage], ['acct-b', b.storage]]);
  h.sent = [];
  h.queued = [];
  const queue = (name: string) => async (path: string, uids: number | number[]) => { h.queued.push(`${name}:${path}:${String(uids)}`); return 'queued'; };
  h.engine = {
    bulkMarkAsUnread: queue('unread'), bulkUnstar: queue('unstar'), assertManualCategorySync: () => {},
    markImportant: async (path: string, uid: number, on: boolean) => { h.queued.push(`important:${path}:${uid}:${on}`); return 'queued'; },
  };
});

afterEach(async () => {
  await a.close();
  await b.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Undo in the Activity log: the entry the user clicks, by its id. */
async function undoLast(emailId: string, actionType?: string): Promise<{ success: boolean; error?: string }> {
  const { data } = (await h.handlers.get('agent:getAgentActions')!({} as never, 10)) as { data: Array<{ id: string; emailId: string; actionType: string }> };
  return h.handlers.get('agent:undoAction')!({} as never, data.find(entry => entry.emailId === emailId && (!actionType || entry.actionType === actionType))!.id) as Promise<{ success: boolean; error?: string }>;
}

describe('the background AI stamps what it did on the email', () => {
  // Breaks: the pipeline's automatic read/archive/draft leaves no AI icon on the email.
  it('stamps an automatic action, in the account that owns the email', async () => {
    await logUserAction('m1', 'read', { source: 'agent_auto' }, a.storage);
    expect(await stamp(a, 'm1')).toEqual([expect.objectContaining({ kind: 'read', auto: true })]);
    expect(await stamp(b, 'm1')).toBeUndefined();
    expect(h.sent).toEqual([{ channel: 'emails:ai-actions-updated', payload: { emailId: 'm1', accountId: 'acct-a', aiActions: [expect.objectContaining({ kind: 'read' })] } }]);
  });

  // Breaks: a drafted reply shows as sent, or an automatically sent reply as only drafted.
  it('tells a drafted reply from a sent one', async () => {
    await logUserAction('m1', 'reply', { source: 'agent_auto' }, a.storage);
    await logUserAction('m2', 'reply', { source: 'agent_auto', actionValue: 'auto-sent' }, a.storage);
    expect((await stamp(a, 'm1'))?.map(action => action.kind)).toEqual(['draft']);
    expect((await stamp(a, 'm2'))?.map(action => action.kind)).toEqual(['sent']);
  });

  // Breaks: the user's own clicks, or an Inbox Agent change (recorded where
  // its change set applies, with the right approved/automatic flag), are
  // stamped a second time here as automatic AI actions.
  it.each(['user', 'agent_approved', 'rule', 'system'] as const)('leaves a %s action alone', async (source) => {
    await logUserAction('m1', 'read', { source }, a.storage);
    expect(await stamp(a, 'm1')).toBeUndefined();
    expect(h.sent).toEqual([]);
  });

  // Breaks: opening or ignoring an email counts as something the AI did to it.
  it('leaves an action that changes nothing alone', async () => {
    await logUserAction('m1', 'open', { source: 'agent_auto' }, a.storage);
    expect(await stamp(a, 'm1')).toBeUndefined();
  });

  // Breaks: undoing an automatic action from the Activity log leaves its AI icon behind.
  it('takes the stamp off when the action is undone', async () => {
    await logUserAction('m1', 'read', { source: 'agent_auto' }, a.storage);
    expect(await undoLast('m1')).toMatchObject({ success: true });
    expect(await stamp(a, 'm1')).toBeUndefined();
    expect(h.sent.at(-1)).toEqual({ channel: 'emails:ai-actions-updated', payload: { emailId: 'm1', accountId: 'acct-a', aiActions: [] } });
  });

  // Breaks: Undo of a star or of "important" stays on this computer, and the next sync
  // brings the star back.
  it.each<[string, string, string]>([
    ['star', '|INBOX|starred|', 'unstar:INBOX:41'],
    ['important', '|INBOX|important|', 'important:INBOX:41:false'],
  ])('takes "%s" back on the server too', async (action, tags, queued) => {
    await a.add('t3', { id: 'm3', subject: 'Contract', uid: 41, tags });
    await logUserAction('m3', action as 'star', { source: 'agent_approved' }, a.storage);
    expect(await undoLast('m3')).toMatchObject({ success: true });
    expect(h.queued).toEqual([queued]);
    expect((await a.storage.getEmail('m3'))?.tags).toBe('|INBOX|');
  });

  // Breaks: an Undo that did not happen is shown as done, and the AI icon and the log
  // then say the opposite of what the mailbox holds.
  it('says so and changes nothing while the account cannot take the Undo', async () => {
    await a.add('t3', { id: 'm3', subject: 'Contract', uid: 41, tags: '|INBOX|read|' });
    await logUserAction('m3', 'read', { source: 'agent_auto' }, a.storage);
    h.engine = null;
    expect(await undoLast('m3')).toEqual({ success: false, error: 'This cannot be undone yet. Try again once the account has synced.' });
    expect((await a.storage.getEmail('m3'))?.tags).toBe('|INBOX|read|');
    expect(await stamp(a, 'm3')).toHaveLength(1);
    expect((await a.storage.getRepositories().agent.getActionsByEmail('m3')).map(entry => entry.actionType)).toEqual(['read']);
    await logUserAction('m3', 'label_add', { source: 'agent_auto' }, a.storage);
    expect(await undoLast('m3', 'label_add')).toEqual({ success: false, error: 'Cannot undo action type: label_add' });
  });

  // Breaks: the Activity log offers Undo again after a visit to another page, and a second
  // Undo changes the email again whatever the user did with it since; or an undone
  // archive teaches the agent that the user archives this sender.
  it.each([['read', 'unread'], ['archive', 'undo']] as const)('remembers that "%s" was undone', async (action, logged) => {
    if (action === 'archive') h.engine = { ...h.engine, moveEmail: async () => 'queued', bulkMoveEmails: async () => 'queued' };
    await a.add('t3', { id: 'm3', subject: 'Contract', uid: 41, tags: '|INBOX|read|' });
    await logUserAction('m3', action, { source: 'agent_auto', actionValue: action === 'archive' ? 'test-mode' : null }, a.storage);
    const list = async () => ((await h.handlers.get('agent:getAgentActions')!({} as never, 10)) as { data: Array<{ id: string; actionType: string; undone: boolean }> }).data;
    expect((await list()).map(entry => [entry.actionType, entry.undone])).toEqual([[action, false]]);
    const { id } = (await list())[0]!;
    expect(await h.handlers.get('agent:undoAction')!({} as never, id)).toMatchObject({ success: true });
    expect((await list()).map(entry => [entry.actionType, entry.undone]).sort()).toEqual([[action, true], [logged, false]].sort());
    const before = (await a.storage.getEmail('m3'))?.tags;
    expect(await h.handlers.get('agent:undoAction')!({} as never, id)).toEqual({ success: false, error: 'This was already undone.' });
    expect((await a.storage.getEmail('m3'))?.tags).toBe(before);
  });

  // Breaks: a change taken back on its card in the chat stands as done in the Activity list,
  // whose own Undo then changes the email once more; or the note lands in another account.
  it('shows a change undone in the chat as undone, once', async () => {
    const star = (await logUserAction('m1', 'star', { source: 'agent_approved', senderAddress: 'shop@example.test' }, a.storage))!;
    const spam = (await logUserAction('m2', 'spam', { source: 'agent_approved' }, a.storage))!;
    for (let i = 0; i < 2; i++) await logActionUndone('m1', star, a.storage);
    await logActionUndone('m2', spam, a.storage);
    await logActionUndone('m2', 'act-unknown', a.storage);
    const { data } = (await h.handlers.get('agent:getAgentActions')!({} as never, 10)) as { data: Array<{ id: string; actionType: string; source: string; undone: boolean }> };
    expect(data.map(entry => [entry.actionType, entry.source, entry.undone]).sort()).toEqual([
      ['spam', 'agent_approved', true], ['star', 'agent_approved', true], ['undo', 'user', false], ['unstar', 'user', false],
    ]);
    expect(await h.handlers.get('agent:undoAction')!({} as never, star)).toEqual({ success: false, error: 'This was already undone.' });
    expect(await b.storage.getRepositories().agent.getActionsByEmail('m1')).toEqual([]);
  });

  // Breaks: the dashboard lists drafts without saying which email they answer, or counts
  // the app's own dismissals as the user's, or puts the user first among their senders.
  it('gives the dashboard drafts, reviews and senders that are true', async () => {
    const agent = a.storage.getRepositories().agent;
    const decision = { threadId: 't1', senderAddress: 'shop@shop.test', proposedAction: 'reply', proposedValue: null, confidence: 0.9, reasoning: '', actualAction: null, proposedAt: 10, resolvedAt: 10, createdAt: 10 } as const;
    await agent.saveDecision({ ...decision, id: 'd1', emailId: 'm1', status: 'auto', userFeedback: null, draftBody: 'Yes.' });
    await agent.saveDecision({ ...decision, id: 'd2', emailId: 'm2', status: 'rejected', userFeedback: 'superseded-by-newer-email' });
    await a.add('t1', { id: 'draft', messageId: '<draft-1@me.test>', subject: 'Re: Weekly deals', tags: '|draft|Drafts|' });
    agent.recordDecisionDraftMessageId('d1', '<draft-1@me.test>');
    await logUserAction('m1', 'open', { senderAddress: 'me@me.test' }, a.storage);
    await logUserAction('m1', 'open', { senderAddress: 'shop@shop.test' }, a.storage);
    const ask = (channel: string) => h.handlers.get(channel)!({} as never) as Promise<{ success: boolean; data: any }>;
    expect(await ask('agent:getWaitingDrafts')).toMatchObject({ success: true, data: { total: 1, drafts: [{ id: 'd1', emailId: 'm1', subject: 'Weekly deals', draftBody: 'Yes.' }] } });
    expect((await ask('agent:getAccuracyMetrics')).data).toMatchObject({ total: 0, rejected: 0 });
    expect((await ask('agent:getActionStats')).data.topSenders).toEqual([{ email: 'shop@shop.test', actionCount: 1 }]);
    h.registryUnreadable = true;
    expect(await ask('agent:getActionStats')).toMatchObject({ success: false });
    h.registryUnreadable = false;
  });

  // Breaks: the AI section's counts disagree with what the list shows.
  it('counts what it stamped for the AI section', async () => {
    await logUserAction('m1', 'read', { source: 'agent_auto' }, a.storage);
    await logUserAction('m2', 'read', { source: 'agent_auto' }, a.storage);
    await logUserAction('m2', 'archive', { source: 'agent_auto' }, a.storage);
    const counts = (await h.handlers.get('agent:getAiActionCounts')!({} as never)) as { success: boolean; data: { byKind: Record<string, number>; emails: number } };
    expect(counts.success).toBe(true);
    expect(counts.data.byKind).toMatchObject({ read: 2, archive: 1, draft: 0 });
    expect(counts.data.emails).toBe(2);
  });
});

describe('recording never breaks the change it describes', () => {
  let logs: CapturedLogs;
  beforeEach(() => { logs = captureLogs({ setLogSink, setLogLevel, getLogLevel }); });
  afterEach(() => { logs.stop(); });

  // Breaks: a database error while stamping throws into the mail action that
  // already happened, or its log line names the emails it was about.
  it('swallows a failing store and logs only the kind and a count', () => {
    const SENTINEL = 'SENTINEL-email-id-7f3a';
    const failing = { getRepositories: () => ({ agent: {
      recordAiActions: () => { throw Object.assign(new Error(`SQLITE_FULL while writing ${SENTINEL}`), { code: 'SQLITE_FULL' }); },
      forgetAiActions: () => [], getAiActionsRaw: () => null,
    } }) };
    expect(() => recordAiActions(failing, [SENTINEL], 'archive', { auto: true })).not.toThrow();
    const written = logs.lines.join('\n');
    expect(written).toContain('could not record an AI action');
    expect(written).toContain('SQLITE_FULL');
    expect(written).not.toContain(SENTINEL);
    expect(h.sent).toEqual([]);
  });
});
