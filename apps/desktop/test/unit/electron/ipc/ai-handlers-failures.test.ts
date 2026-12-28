import { getLogLevel, setLogLevel, setLogSink, UserFacingError } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// CASA 6.2.1: the ai:* / aiSecrets:* / search:* handlers answer a failure with
// a fixed sentence per channel, never the caught error's message. Changed
// deliberately: they used to return `(error as Error).message` (or
// `String(error)`), which for a storage failure can quote a search's words or
// a category name, and for the key vault the keychain's refusal. What breaks
// if this file fails: that text reaches the window, a channel loses its
// sentence, or a failure leaves no (or two) lines in app.log.

const SENTINEL = 'SQLITE_ERROR: fts5: syntax error near "sentinel-search-words" in /Users/sentinel/sarvinbox-1.db';
const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: unknown[]) => unknown>(),
  fail: (): never => { throw Object.assign(new Error(h.sentinel), { code: 'SQLITE_ERROR' }); },
  sentinel: '',
}));
h.sentinel = SENTINEL;

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) },
}));
vi.mock('../../../../electron/shared', () => ({ requireStorage: () => h.fail() }));
vi.mock('../../../../electron/services/account-target', () => ({
  openAccountStorages: () => [],
  requireAccountStorage: async () => h.fail(),
  requireNamedOrActiveStorage: async () => h.fail(),
}));
vi.mock('../../../../electron/services/accounts-registry', () => ({ readRegistryAccounts: () => [] }));
vi.mock('../../../../electron/services/ai-backlog-cap', () => ({ getAutoBacklogCap: vi.fn(), setAutoBacklogCap: () => h.fail() }));
vi.mock('../../../../electron/services/ai-secret-store', () => ({
  listAiSecretIds: async () => h.fail(),
  setAiSecret: vi.fn(async () => h.fail()),
  deleteAiSecret: async () => h.fail(),
  revertAiSecret: async () => h.fail(),
  isSecureStorageAvailable: () => true,
}));
vi.mock('../../../../electron/services/conversation-extraction-scheduler', () => ({
  setAIProviderConfigured: vi.fn(),
  setBackgroundSplitEnabled: vi.fn(),
}));
vi.mock('../../../../electron/services/pipeline-ai-config-store', () => ({ clearPipelineAIConfig: vi.fn() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({ onCategoryDefinitionUpserted: vi.fn() }));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerAIHandlers } from '../../../../electron/ipc/ai-handlers';
import { setAiSecret } from '../../../../electron/services/ai-secret-store';

registerAIHandlers();
const invoke = (channel: string, ...args: unknown[]) =>
  h.handlers.get(channel)!({}, ...args) as Promise<{ success: boolean; error?: string; code?: string }>;

let logs: CapturedLogs;
beforeEach(() => { logs = captureLogs({ setLogSink, setLogLevel, getLogLevel }); });
afterEach(() => logs.stop());

describe('ai handlers — a failure answers a fixed sentence, never the error text', () => {
  it.each([
    ['aiSecrets:list', [], 'Could not read your saved API keys.'],
    ['aiSecrets:set', ['openai', 'sk-test', 'https://api.openai.com/v1'], 'Could not save the API key.'],
    ['aiSecrets:revert', ['openai', 1], 'Could not restore the saved API key.'],
    ['aiSecrets:delete', ['openai'], 'Could not remove the saved API key.'],
    ['ai:getByCategory', ['invoice'], 'Could not load the emails in this category.'],
    ['ai:getCategoryCounts', [], 'Could not count the emails in each category.'],
    ['ai:getCategoryDefinitions', [], 'Could not load your categories.'],
    ['ai:getEmailCategoriesBatch', [['e1'], 'acct-1'], 'Could not load the categories of these emails.'],
    ['ai:createCategoryDefinition', [{ name: 'sentinel-name', prompt: 'p' }], 'Could not add the category.'],
    ['ai:restoreCategoryDefinition', ['x'], 'Could not restore the category.'],
    ['ai:upsertCategoryDefinition', [{ slug: 'x', name: 'X' }], 'Could not save the category.'],
    ['ai:deleteCategoryDefinition', ['x'], 'Could not delete the category.'],
    ['ai:toggleCategoryDefinition', ['x', true], 'Could not save the category.'],
    ['ai:getThreadSummary', ['t1'], 'Could not load the conversation summary.'],
    ['ai:saveThreadSummary', [{ threadId: 't1' }], 'Could not save the conversation summary.'],
    ['ai:removeCategory', ['e1'], 'Could not remove the category from this email.'],
    ['ai:getUnprocessedEmailCount', [], 'Could not count the emails waiting for AI.'],
    ['ai:getProcessingBreakdown', [], 'Could not load the AI processing breakdown.'],
    ['ai:setBacklogCap', [500], 'Could not save the AI processing limit.'],
    ['ai:listPromptTemplates', [], 'Could not load the agent prompts.'],
    ['ai:updatePromptTemplate', ['agent_plan', 'text'], 'Could not save the prompt.'],
    ['ai:resetPromptTemplate', ['agent_plan'], 'Could not reset the prompt.'],
    ['ai:search', [{ textQuery: 'q' }], 'Could not search your mail.'],
    ['ai:searchCount', [{ textQuery: 'q' }], 'Could not count the search results.'],
    ['search:suggest', ['q'], 'Could not load search suggestions.'],
  ] as const)('%s answers its own sentence and logs one line without the message', async (channel, args, sentence) => {
    const answer = await invoke(channel, ...args);
    expect(answer).toEqual({ success: false, error: sentence });
    expect(JSON.stringify(answer)).not.toContain('sentinel');
    const failureLines = logs.lines.filter((line) => line.includes('[IPC]'));
    expect(failureLines).toHaveLength(1);
    expect(failureLines[0]).toContain(`[IPC] ${channel} failed`);
    expect(failureLines[0]).toContain("code: 'SQLITE_ERROR'");
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // A refusal the vault wrote for the user (a refused address, an unreadable
  // keychain) is shown as it is. Breaks: the user is told only "could not
  // save" when the reason is theirs to fix.
  it('aiSecrets:set shows a refusal written for the user', async () => {
    vi.mocked(setAiSecret).mockRejectedValueOnce(new UserFacingError('An AI provider address must use https.'));
    expect(await invoke('aiSecrets:set', 'openai', 'sk-test', 'http://ai.example')).toEqual({ success: false, error: 'An AI provider address must use https.' });
  });

  // Removed in 1.5.4 (no caller). Breaks: an unused channel the window could
  // still reach comes back.
  it.each(['ai:saveCategory', 'ai:getUnprocessedEmails', 'ai:saveCategoriesBatch', 'ai:getBacklogCap'])('no longer registers %s', (channel) => {
    expect(h.handlers.has(channel)).toBe(false);
  });
});
