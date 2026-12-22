import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: the agent's learning data. Resolving a
// proposal writes an "actual action" the learning code reads back as its enum.
// The handler used to cast whatever the renderer sent (`as any`) straight into
// the row — an unknown action is a correction nothing understands. Now only
// the enum's own values are written; anything else is refused and the row is
// left as it was. Real account database, real repository.
//
// Changed deliberately (CASA revalidation): `agent:resolveDecision`, which also
// wrote a renderer-chosen status, was removed (nothing in the app called it),
// and with it its block here and the status allow-list. What is pinned now is
// that it stays unregistered.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  storage: null as unknown,
}));
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, fn: (...args: unknown[]) => Promise<unknown>) => h.handlers.set(name, fn) } }));
vi.mock('../../../../electron/shared', () => ({ requireStorage: () => h.storage, getSyncEngine: () => null }));
vi.mock('../../../../electron/services/account-target', () => ({
  openAccountStorages: () => [], requireNamedOrActiveStorage: vi.fn(), AccountUnavailableError: class extends Error {},
}));
vi.mock('../../../../electron/services/accounts-registry', () => ({ isRegisteredAccountId: vi.fn() }));
vi.mock('../../../../electron/services/agent-config-store', () => ({ saveAgentConfig: vi.fn(), loadAgentConfig: vi.fn() }));
vi.mock('../../../../electron/services/contact-classification-service', () => ({ refreshContactClassifications: vi.fn() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({
  getUnifiedPipeline: vi.fn(), setPipelineUserProfile: vi.fn(),
}));

import { registerAgentHandlers } from '../../../../electron/ipc/agent-handlers';
import { decisionActualAction } from '../../../../electron/services/agent-decision-values';
import { openTestAccount, type TestAccount } from '../../../helpers/account-storage';

registerAgentHandlers();

const call = async (channel: string, ...args: unknown[]) =>
  (await h.handlers.get(channel)!({} as never, ...args)) as { success: boolean; error?: string };

let dir = '';
let account: TestAccount;

const row = () => (account.storage as unknown as { db: { prepare: (sql: string) => { get: (...p: unknown[]) => unknown } } }).db
  .prepare('SELECT status, actual_action AS actualAction, user_feedback AS feedback, resolved_at AS resolvedAt FROM agent_decisions WHERE id = ?')
  .get('d1') as { status: string; actualAction: string | null; feedback: string | null; resolvedAt: number | null };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'agent-resolve-decision-'));
  account = await openTestAccount(dir, 'a');
  await account.add('t1', { id: 'e1' });
  await (account.storage.getRepositories() as any).agent.saveDecision({
    id: 'd1', emailId: 'e1', threadId: 't1', senderAddress: 's@x.test', proposedAction: 'reply', proposedValue: null,
    confidence: 0.9, reasoning: 'r', status: 'pending', actualAction: null, userFeedback: null, proposedAt: 1, resolvedAt: null, createdAt: 1,
  });
  h.storage = account.storage;
});

afterEach(async () => {
  await account.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('the allow-list (agent-decision-values)', () => {
  // Breaks: the Dismiss button (composer, agent dashboard) stops recording —
  // `dismissed` is not a mail action, but it is what they and the pipeline write.
  it('accepts every user action plus dismissed, and "none given"', () => {
    for (const action of ['read', 'archive', 'reply', 'reply_all', 'label_add', 'ignore', 'dismissed']) {
      expect(decisionActualAction(action)).toEqual({ ok: true, action });
    }
    expect(decisionActualAction(undefined)).toEqual({ ok: true, action: null });
    expect(decisionActualAction(null)).toEqual({ ok: true, action: null });
  });

  // Breaks: an inherited key or any other string becomes the recorded action.
  it('refuses anything else, inherited keys included', () => {
    for (const bad of ['delete_all', 'Reply', '', 'constructor', '__proto__', 'hasOwnProperty', 7, {}, ['reply']]) {
      expect(decisionActualAction(bad)).toEqual({ ok: false });
    }
  });
});

// Breaks: a window can again write a status of its choosing into the
// decision rows (the channel had no caller in the app).
describe('agent:resolveDecision', () => {
  it('is not registered', () => {
    expect(h.handlers.has('agent:resolveDecision')).toBe(false);
    expect(h.handlers.has('agent:resolveProposal')).toBe(true);
  });
});

describe('agent:resolveProposal', () => {
  // Breaks: approving a proposal from the composer stops recording the reply.
  it('records an approval with its action', async () => {
    expect(await call('agent:resolveProposal', 'd1', true, 'reply')).toEqual({ success: true });
    expect(row()).toMatchObject({ status: 'approved', actualAction: 'reply' });
  });

  // Breaks: the Dismiss buttons (InlineReply, AgentDashboard) send
  // `dismissed`, which is not a mail action — refusing it would break them.
  it('records a dismissal', async () => {
    expect(await call('agent:resolveProposal', 'd1', false, 'dismissed')).toEqual({ success: true });
    expect(row()).toMatchObject({ status: 'rejected', actualAction: 'dismissed' });
  });

  // Breaks: a resolution with no action given wipes or refuses.
  it('keeps the stored action when none is given', async () => {
    expect(await call('agent:resolveProposal', 'd1', false)).toEqual({ success: true });
    expect(row()).toMatchObject({ status: 'rejected', actualAction: null });
  });

  // Breaks (F6): an arbitrary renderer string became the recorded action.
  it.each(['nuke', '__proto__', 5])('refuses action %j and leaves the row untouched', async (action) => {
    expect(await call('agent:resolveProposal', 'd1', true, action)).toEqual({ success: false, error: 'Unknown action' });
    expect(row()).toMatchObject({ status: 'pending', actualAction: null, resolvedAt: null });
  });
});
