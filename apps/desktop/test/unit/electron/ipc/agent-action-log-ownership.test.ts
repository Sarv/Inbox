import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: the agent's learning log is written into the
// wrong account (marking Important in the unified view trains the active
// account on another account's mail), automated actions count as the user's,
// or a window gets a channel to write the log or draft through the AI again.
// Real account databases.
//
// Changed deliberately (CASA revalidation): this file was
// agent-draft-reply-context.test.ts. Its `agent:draftReply` block is gone with
// the channel (nothing in the app called it, and it sent a thread to the AI
// provider without the filters' "Skip AI checks" verdict). The shared thread
// builder it checked is covered by thread-context.test.ts, through the
// pipeline's drafter that still uses it.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  current: 'acct-a' as string | null,
  byId: new Map<string, unknown>(),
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
  getAllAccountRuntimes: () => [],
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn() }));
vi.mock('../../../../electron/services/accounts-registry', () => {
  const readRegistryAccounts = () => [{ id: 'acct-a' }, { id: 'acct-b' }];
  return {
    readRegistryAccounts,
    // The shared membership check, read through this mock's registry.
    isRegisteredAccountId: (id: string) => readRegistryAccounts().some((a) => a.id === id),
  };
});
vi.mock('../../../../electron/services/agent-config-store', () => ({ saveAgentConfig: vi.fn(), loadAgentConfig: vi.fn() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({
  getUnifiedPipeline: vi.fn(() => null),
  setPipelineUserProfile: vi.fn(),
}));

import { logUserAction, registerAgentHandlers } from '../../../../electron/ipc/agent-handlers';
import { openTestAccount, type TestAccount } from '../../../helpers/account-storage';

registerAgentHandlers();

const T0 = 1_780_000_000;

let dir = '';
let a: TestAccount;
let b: TestAccount;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'agent-draft-reply-'));
  a = await openTestAccount(dir, 'a');
  b = await openTestAccount(dir, 'b');
  // The same thread id in both accounts; the email being answered is B's.
  await a.add('t', { id: 'a-only', date: T0, subject: 'Other conversation' });
  await b.add('t', { id: 'b1', date: T0, fromAddress: 'boss@x.test', fromName: 'Boss', subject: 'Budget' });
  await b.add('t', { id: 'b-draft', date: T0 + 30, tags: '|INBOX.Drafts|draft|', folderId: 'f-drafts' });
  await b.add('t', { id: 'b2', date: T0 + 60, fromAddress: 'me@me.test', fromName: null, subject: 'Re: Budget' });
  await b.add('t', { id: 'b3', date: T0 + 120, fromAddress: 'boss@x.test', fromName: 'Boss', subject: 'Re: Budget' });
  h.current = 'acct-a';
  h.byId = new Map<string, unknown>([['acct-a', a.storage], ['acct-b', b.storage]]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await a.close();
  await b.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('importance action account ownership', () => {
  // Regression: marking Important from unified inbox must not train the active account on another account's mail.
  it('writes the action only into the explicitly resolved account database', async () => {
    await logUserAction('b3', 'important', { threadId: 't', senderAddress: 'boss@x.test' }, b.storage);
    expect(await a.storage.getRepositories().agent.getActionsByEmail('b3')).toEqual([]);
    expect(await b.storage.getRepositories().agent.getActionsByEmail('b3')).toEqual([
      expect.objectContaining({ emailId: 'b3', actionType: 'important', threadId: 't' }),
    ]);
  });

  // Regression: older callers without an explicit account still log into their active account.
  it('keeps active-account logging for an unscoped action', async () => {
    await logUserAction('a-only', 'unimportant');
    expect(await a.storage.getRepositories().agent.getActionsByEmail('a-only')).toHaveLength(1);
    expect(await b.storage.getRepositories().agent.getActionsByEmail('a-only')).toEqual([]);
  });

  it('keeps automated actions in the timeline without adding human sender-engagement counts', async () => {
    const update = vi.spyOn(a.storage, 'upsertSenderStats');
    await logUserAction('a-only', 'read', { source: 'agent_auto', senderAddress: 'offers@example.test' }, a.storage);
    expect(await a.storage.getRepositories().agent.getActionsByEmail('a-only')).toEqual([
      expect.objectContaining({ actionType: 'read', source: 'agent_auto', senderAddress: 'offers@example.test' }),
    ]);
    expect(update).not.toHaveBeenCalled();
  });

  it('updates the explicitly named sender aggregate once for a manual action and awaits it', async () => {
    const update = vi.spyOn(b.storage, 'upsertSenderStats');
    await logUserAction('b3', 'delete', { senderAddress: 'boss@x.test' }, b.storage);
    expect(update).toHaveBeenCalledExactlyOnceWith({ email: 'boss@x.test', deletedCount: 1 });
    expect((await b.storage.getSenderStats('boss@x.test'))?.deletedCount).toBe(1);
    expect(await a.storage.getRepositories().agent.getActionsByEmail('b3')).toEqual([]);
  });

  // Changed deliberately (CASA revalidation): this pinned the renderer's
  // `agent:logAction` channel to the mailbox it started in. The channel is gone
  // (nothing in the app called it; it wrote for any email id it was named and
  // answered success when the write failed), so what is pinned now is that no
  // window can write the learning log at all. Breaks: the channel, or its
  // batch twin, is registered again.
  it('registers no channel through which a window writes the learning log', () => {
    expect(h.handlers.has('agent:logAction')).toBe(false);
    expect(h.handlers.has('agent:logActionBatch')).toBe(false);
    // Never bound in the preload: a second way to change mail from a window.
    expect(h.handlers.has('agent:executeAction')).toBe(false);
    // Changed deliberately (CASA revalidation): this used to pin
    // `agent:getActionsByEmail` as "the read side the Activity view uses". The
    // Activity view reads `agent:getAgentActions`; getActionsByEmail had no
    // caller and is gone. Breaks: the Activity view's channel disappears.
    expect(h.handlers.has('agent:getActionsByEmail')).toBe(false);
    expect(h.handlers.has('agent:getAgentActions')).toBe(true);
  });

  // Breaks: a window can again send a thread to the AI provider through a
  // channel that skips the filters' "Skip AI checks" verdict.
  it('registers no reply-drafting channel', () => {
    expect(h.handlers.has('agent:draftReply')).toBe(false);
    expect(h.handlers.has('agent:generateReply')).toBe(false);
  });

  // CASA revalidation: the agent channels are exactly the ones the app calls
  // (26 bound but never called were removed). Breaks: a removed one comes
  // back, or one the Agent dashboard, Contacts, Settings or the composer
  // calls disappears (each fails only when someone clicks it).
  it('registers exactly the channels the app calls', () => {
    expect([...h.handlers.keys()].sort()).toEqual([
      'agent:addNote', 'agent:autoClassifyContacts', 'agent:deleteNote', 'agent:editNote', 'agent:getAccuracyMetrics',
      'agent:getActionStats', 'agent:getAgentActions', 'agent:getAiActionCounts', 'agent:getCategoryReadiness',
      'agent:getContactTypeCounts', 'agent:getDecisionHistory', 'agent:getLearningSummary', 'agent:getNotes',
      'agent:getPeakHours', 'agent:getPipelineStats', 'agent:getProposals', 'agent:getSenderTiers', 'agent:resolveProposal',
      'agent:setConfig', 'agent:setContactType', 'agent:setEnabled', 'agent:undoAction',
    ]);
  });
});
