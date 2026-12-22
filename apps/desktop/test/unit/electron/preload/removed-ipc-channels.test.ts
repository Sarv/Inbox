import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { ElectronAPI } from '../../../../electron/preload';

/**
 * CASA revalidation: IPC channels no window used were removed from main, and
 * the two the preload still bound with them. What breaks if this file fails:
 * the window can again write the agent's learning log for any email id
 * (`agent:logAction`, `agent:logActionBatch`, which also answered success when
 * the write failed), or a binding is added for a channel main no longer
 * registers, which fails only when someone clicks it.
 */

const REMOVED = [
  'agent:logAction',
  'agent:logActionBatch',
  'agent:executeAction',
  'pipeline:processBatch',
  'pipeline:status',
  // 1.5.4 (CASA revalidation): bound, but nothing in the app called them.
  // `agent:draftReply` also sent a thread to the AI provider without the
  // filters' "Skip AI checks" verdict.
  ...[
    'backfillHistory', 'draftReply', 'generateReply', 'getActionsByEmail', 'getBehaviorProfile', 'getConfig',
    'getContactsByType', 'getContactsNeedingResponse', 'getDecisionAccuracy', 'getEmailsByPriority', 'getNotesCount',
    'getPendingDecisions', 'getPipelineEvents', 'getRecentActions', 'getReplyStyleProfile', 'getSenderMetrics',
    'getSenderPattern', 'getTopSenders', 'getWaitingActions', 'isBackfilled', 'isReady', 'predictAction',
    'refreshNeedsResponse', 'resolveDecision', 'scoreEmail', 'scoreWaitingEmails',
  ].map((name) => `agent:${name}`),
  'ai-categorization:startAuto',
  'ai-categorization:stopAuto',
  'ai-categorization:status',
  'contact-enrichment:trigger-now',
  // The rest of the 65 channels the 1.5.3 inventory (CASA 3.1.4) found no caller
  // for, all removed in 1.5.4 (oauth:signOut, the 65th, is kept: Settings now
  // calls it), and secureCreds:has, which nothing called either.
  'ai:getBacklogCap', 'ai:getUnprocessedEmails', 'ai:saveCategoriesBatch', 'ai:saveCategory',
  'contacts:getEnrichmentHistory',
  'drafts:cleanup', 'drafts:get-folder',
  'extension:isAvailable',
  'extensions:capabilities', 'extensions:getRegistries', 'extensions:getWorkflows',
  'identity:getPolicy',
  'imap:isIdleActive', 'imap:refreshFlags', 'imap:status',
  'inboxAssistant:clearHistory', 'inboxAssistant:history',
  'opqueue:counts',
  'processor:processEmail', 'processor:processEmails',
  'secureCreds:available', 'secureCreds:has',
  'sender:listBlocked', 'sender:setBlocked', 'sender:setVip',
  'signatures:getBySelector',
  'smtp:isConnected', 'smtp:send',
  'snooze:checkDue', 'snooze:get', 'snooze:list',
  'spammers:count', 'spammers:isSpammer',
  'storage:stats',
  'threads:rebuild',
];

/** Every main-process source file: where a channel is registered. */
function mainSources(dir = join(__dirname, '../../../../electron')): Array<{ file: string; text: string }> {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return mainSources(path);
    return /\.(ts|mts|mjs|js)$/.test(entry.name) ? [{ file: path, text: readFileSync(path, 'utf8') }] : [];
  });
}

const h = vi.hoisted(() => ({ api: null as ElectronAPI | null, invoke: vi.fn(), send: vi.fn() }));
vi.mock('@sentry/electron/preload', () => ({}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (_name: string, api: ElectronAPI) => { h.api = api; } },
  ipcRenderer: { invoke: h.invoke, send: h.send, on: vi.fn(), once: vi.fn(), removeListener: vi.fn(), removeAllListeners: vi.fn() },
  webFrame: {},
}));
import '../../../../electron/preload';

/** Call every function the preload exposes, at any depth, and collect what it sent. */
async function everyChannelTheWindowCanReach(): Promise<Set<string>> {
  h.invoke.mockReset().mockResolvedValue({ success: true });
  h.send.mockReset();
  const seen = new Set<object>();
  const visit = async (value: unknown): Promise<void> => {
    if (!value || (typeof value !== 'object' && typeof value !== 'function') || seen.has(value as object)) return;
    seen.add(value as object);
    if (typeof value === 'function') {
      try { await Promise.resolve((value as (...a: unknown[]) => unknown)(() => {}, () => {})); } catch { /* arguments it did not expect */ }
      return;
    }
    for (const child of Object.values(value as Record<string, unknown>)) await visit(child);
  };
  await visit(h.api);
  return new Set([...h.invoke.mock.calls, ...h.send.mock.calls].map(([channel]) => String(channel)));
}

describe('removed IPC channels', () => {
  let reached: Set<string>;
  beforeAll(async () => { reached = await everyChannelTheWindowCanReach(); });

  it('exposes no binding for a removed channel', () => {
    // Sanity: the walk really calls bindings (a broken walk would pass vacuously).
    // Changed deliberately (1.5.4): this probed agent:getActionsByEmail, now removed.
    expect(reached.has('agent:getAgentActions')).toBe(true);
    for (const channel of REMOVED) expect(reached.has(channel)).toBe(false);
    expect(h.api!.agent).not.toHaveProperty('logAction');
    expect(h.api!.agent).not.toHaveProperty('logActionBatch');
  });

  // Breaks: a removed channel is registered again in main (a handler nothing
  // in the app calls is an unreviewed way in, CASA 3.1.4).
  it('names no removed channel as a string anywhere in the main process', () => {
    const sources = mainSources();
    expect(sources.length).toBeGreaterThan(50);
    for (const channel of REMOVED) {
      const where = sources.filter(({ text }) => text.includes(`'${channel}'`)).map(({ file }) => file);
      expect(where, channel).toEqual([]);
    }
  });

  it('names no removed channel anywhere in the preload source', () => {
    const source = readFileSync(join(__dirname, '../../../../electron/preload.ts'), 'utf8');
    for (const channel of REMOVED) expect(source).not.toContain(`'${channel}'`);
  });
});
