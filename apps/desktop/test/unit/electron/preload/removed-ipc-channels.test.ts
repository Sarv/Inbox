import { readFileSync } from 'node:fs';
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
];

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
    expect(reached.has('agent:getActionsByEmail')).toBe(true);
    for (const channel of REMOVED) expect(reached.has(channel)).toBe(false);
    expect(h.api!.agent).not.toHaveProperty('logAction');
    expect(h.api!.agent).not.toHaveProperty('logActionBatch');
  });

  it('names no removed channel anywhere in the preload source', () => {
    const source = readFileSync(join(__dirname, '../../../../electron/preload.ts'), 'utf8');
    for (const channel of REMOVED) expect(source).not.toContain(`'${channel}'`);
  });
});
