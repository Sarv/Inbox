import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// CASA 6.2.1: the agent:* handlers answer a failure with a fixed sentence per
// channel, never the caught error's message. Changed deliberately: they used
// to return `(error as Error).message`, which for a storage failure can name
// the database's tables or the file it lives in. What breaks if this file
// fails: that text reaches the Agent dashboard, Contacts or Settings again
// (Contacts prints the answer for a category change or an auto-classify), a
// channel loses its sentence, or the failure leaves no (or two) lines in
// app.log.

const SENTINEL = 'SQLITE_ERROR: no such table: sentinel_user_action_log in /Users/sentinel/Library/sarvinbox-1.db';
const broken = () => { throw Object.assign(new Error(SENTINEL), { code: 'SQLITE_ERROR' }); };

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  storage: null as unknown,
  pipelineBroken: true,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) },
}));
vi.mock('../../../../electron/shared', () => ({ requireStorage: () => h.storage, getSyncEngine: () => null }));
vi.mock('../../../../electron/services/account-target', () => ({
  openAccountStorages: () => [{ accountId: 'acct-a', storage: h.storage }],
  requireNamedOrActiveStorage: async () => h.storage,
  AccountUnavailableError: class extends Error {},
}));
vi.mock('../../../../electron/services/accounts-registry', () => ({ isRegisteredAccountId: () => true, readOwnAddresses: () => new Set() }));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/services/agent-config-store', () => ({ saveAgentConfig: vi.fn(), loadAgentConfig: () => ({}) }));
vi.mock('../../../../electron/services/contact-classification-service', () => ({ refreshContactClassifications: () => broken() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({
  getUnifiedPipeline: () => { if (h.pipelineBroken) broken(); return null; },
  setPipelineUserProfile: vi.fn(),
  SYSTEM_DISMISSAL_FEEDBACK: [],
}));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { logUserAction, registerAgentHandlers } from '../../../../electron/ipc/agent-handlers';
import { stopAgentLearning } from '../../../../electron/services/agent-learning-run';

/** A storage whose every agent-repository method (and email lookup) fails like a broken database. */
const brokenStorage = {
  getRepositories: () => ({ agent: new Proxy({}, { get: () => broken }) }),
  getEmailsByIds: broken,
  getEmail: broken,
};

const invoke = (channel: string, ...args: unknown[]) =>
  h.handlers.get(channel)!({}, ...args) as Promise<{ success: boolean; error?: string; code?: string }>;

let logs: CapturedLogs;
beforeEach(() => {
  h.handlers.clear();
  h.storage = brokenStorage;
  h.pipelineBroken = true;
  registerAgentHandlers();
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => logs.stop());

describe('agent:* — a failure answers a fixed sentence, never the error text', () => {
  it.each([
    ['agent:getAiActionCounts', [], 'Could not count what the AI did.'],
    ['agent:getActionStats', [], 'Could not load your activity statistics.'],
    ['agent:getWaitingDrafts', [], "Could not load the AI's drafts."],
    ['agent:getSenderTiers', [], 'Could not load your sender groups.'],
    ['agent:getPeakHours', [], 'Could not load your busiest hours.'],
    ['agent:setConfig', [{ enabled: false }], 'Could not save the AI Assist settings.'],
    ['agent:setEnabled', [false], 'Could not save the AI Assist settings.'],
    ['agent:getProposals', [], "Could not load the AI's suggestions."],
    ['agent:resolveProposal', ['d1', true, 'reply'], "Could not save your answer to the AI's suggestion."],
    ['agent:getAccuracyMetrics', [30], 'Could not load how often the AI was right.'],
    ['agent:getAgentActions', [150], 'Could not load the AI activity.'],
    ['agent:undoAction', ['act-1'], 'Could not undo that action.'],
    ['agent:getNotes', ['someone@example.test', 100], 'Could not load the notes for this contact.'],
    ['agent:addNote', ['someone@example.test', 'note', 'user'], 'Could not save the note.'],
    ['agent:editNote', [1, 'note'], 'Could not save the note.'],
    ['agent:deleteNote', [1], 'Could not delete the note.'],
    ['agent:getPipelineStats', [], 'Could not load the AI progress.'],
    ['agent:getCategoryReadiness', [], 'Could not load which categories the AI is ready to act on.'],
    ['agent:getLearningSummary', [], 'Could not load what the AI has learned.'],
    ['agent:setContactType', ['someone@example.test', 'colleague', 'user'], 'Could not save the contact category.'],
    ['agent:autoClassifyContacts', [], 'Could not classify your contacts.'],
    ['agent:getContactTypeCounts', [], 'Could not count your contacts by category.'],
  ] as const)('%s answers its own sentence and logs one line without the message', async (channel, args, sentence) => {
    const answer = await invoke(channel, ...args);
    expect(answer).toEqual({ success: false, error: sentence });
    expect(JSON.stringify(answer)).not.toContain('sentinel');
    expect(logs.lines).toHaveLength(1);
    expect(logs.lines[0]).toContain(`[IPC] ${channel} failed`);
    expect(logs.lines[0]).toContain("code: 'SQLITE_ERROR'");
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // Every channel the file registers is in the table above. Breaks: a channel
  // added later without a failure sentence goes unnoticed here.
  it('covers every registered channel', () => {
    expect(h.handlers.size).toBe(22);
  });

  // The answers our own code wrote are not caught errors: unchanged, and not
  // logged as failures.
  it('keeps its own fixed answers as they were', async () => {
    expect(await invoke('agent:setContactType', 'someone@example.test', 'colleague', 'pipeline'))
      .toEqual({ success: false, error: 'Contact edits must use the user source' });
    expect(await invoke('agent:resolveProposal', 'd1', true, 'format_disk')).toEqual({ success: false, error: 'Unknown action' });
    h.storage = { ...brokenStorage, getRepositories: () => ({ agent: { getRecentActions: async () => [] } }) };
    expect(await invoke('agent:undoAction', 'act-gone')).toEqual({ success: false, error: 'Action not found' });
    expect(logs.lines).toEqual([]);
  });

  // The deferred learning pass and the backfill log their failures without the
  // text. Breaks: a raw error object (its message, the path) lands in app.log.
  it('logs a failed AI Assist backfill without the error text', async () => {
    h.pipelineBroken = false;
    expect(await invoke('agent:setEnabled', true)).toEqual({ success: true });
    expect(logs.containing('backfill re-queue failed')).toHaveLength(1);
    expect(logs.containing("code: 'SQLITE_ERROR'")).toHaveLength(1);
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // The learning run is a service of its own now (agent-learning-run.ts); the
  // settings call still starts it, and it still names no error text.
  it('logs a failed deferred learning pass without the error text', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      h.pipelineBroken = false;
      expect(await invoke('agent:setConfig', { userEmail: 'me@example.test' })).toEqual({ success: true });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(logs.containing('did not finish; it will run again')).toHaveLength(1);
      expect(logs.containing("code: 'SQLITE_ERROR'")).toHaveLength(1);
      expect(logs.containing('sentinel')).toEqual([]);
    } finally {
      stopAgentLearning();
      vi.useRealTimers();
    }
  });

  // Breaks: a failed write to the learning log throws into the mail action
  // that logged it, or writes the database's error text to app.log.
  it('swallows a failed action log write and logs it without the text', async () => {
    await expect(logUserAction('e1', 'read', { senderAddress: 'someone@example.test' })).resolves.toBeUndefined();
    expect(logs.containing('Failed to log action')).toHaveLength(1);
    expect(logs.containing("code: 'SQLITE_ERROR'")).toHaveLength(1);
    expect(logs.containing('sentinel')).toEqual([]);
  });
});
