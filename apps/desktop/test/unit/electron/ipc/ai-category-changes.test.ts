import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerAIHandlers } from '../../../../electron/ipc/ai-handlers';
import { openTestAccount, type TestAccount } from '../../../helpers/account-storage';

// Adding, changing and restoring a category through main, on a real database. What
// breaks if this goes red: a new category replaces another one without a word, or the
// labels mirrored to the server do not follow the names.

const h = vi.hoisted(() => ({ handlers: new Map<string, (...a: unknown[]) => unknown>(), storage: null as unknown, mirrored: vi.fn() }));
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) } }));
vi.mock('../../../../electron/shared', () => ({ requireStorage: () => h.storage }));
vi.mock('../../../../electron/services/account-target', () => ({ openAccountStorages: vi.fn(), requireAccountStorage: vi.fn(), requireNamedOrActiveStorage: vi.fn() }));
vi.mock('../../../../electron/services/accounts-registry', () => ({ readRegistryAccounts: () => [] }));
vi.mock('../../../../electron/services/ai-backlog-cap', () => ({ getAutoBacklogCap: vi.fn(), setAutoBacklogCap: vi.fn() }));
vi.mock('../../../../electron/services/ai-secret-store', () => ({ listAiSecretIds: vi.fn(), setAiSecret: vi.fn(), deleteAiSecret: vi.fn(), revertAiSecret: vi.fn(), isSecureStorageAvailable: vi.fn() }));
vi.mock('../../../../electron/services/conversation-extraction-scheduler', () => ({ setAIProviderConfigured: vi.fn(), setBackgroundSplitEnabled: vi.fn() }));
vi.mock('../../../../electron/services/pipeline-ai-config-store', () => ({ clearPipelineAIConfig: vi.fn() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({ onCategoryDefinitionUpserted: h.mirrored }));

type Answer = { success: boolean; data?: Record<string, unknown>; error?: string };
const invoke = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!({}, ...args) as Promise<Answer>;
const defs = () => account.storage.getCategoryDefinitions();
const named = (name: string) => defs().filter((d) => d.name === name);

let dir: string;
let account: TestAccount;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ai-categories-'));
  account = await openTestAccount(dir, 'acct');
  h.storage = account.storage;
  registerAIHandlers();
});
afterAll(async () => { await account.close(); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { h.mirrored.mockClear(); });

describe('ai:createCategoryDefinition', () => {
  // Breaks: "Important" typed as a new name silently replaces the built-in category.
  it('refuses a name that is taken, in words the user can act on, and changes nothing', async () => {
    const before = defs();
    expect(await invoke('ai:createCategoryDefinition', { name: 'important', prompt: 'mine', slug: 'important', isSystem: true }))
      .toEqual({ success: false, error: 'This name is already used by the category "Important". Choose another name.' });
    expect(defs()).toEqual(before);
    expect(h.mirrored).not.toHaveBeenCalled();
  });

  // Breaks: the window decides the tag or marks its category as built in.
  it('adds one of the user\'s own, and provisions its label', async () => {
    const { success, data } = await invoke('ai:createCategoryDefinition', { name: 'Trips', prompt: 'p', slug: 'read', isSystem: true, icon: 7, description: '' });
    expect({ success, ...data }).toMatchObject({ success: true, slug: 'trips', name: 'Trips', isSystem: false, icon: 'Tag', description: null });
    expect(h.mirrored).toHaveBeenCalledExactlyOnceWith(undefined, 'Trips');
  });

  it.each([[undefined], [{}], [{ name: ' ', prompt: 'p' }], [{ name: 'X', prompt: '' }], [{ name: ['X'], prompt: 'p' }]])('refuses %j', async (def) => {
    expect(await invoke('ai:createCategoryDefinition', def)).toEqual({ success: false, error: 'A category needs a name and instructions for the AI.' });
  });
});

// Breaks: a stale edit of a category deleted meanwhile brings it back, or a create slips
// in through the edit and overwrites another category.
it('ai:upsertCategoryDefinition changes a category that exists, and nothing else', async () => {
  const count = defs().length;
  expect(await invoke('ai:upsertCategoryDefinition', { slug: 'gone', name: 'Gone', prompt: 'p' })).toEqual({ success: false, error: 'This category no longer exists.' });
  expect(defs()).toHaveLength(count);
  const meeting = () => defs().find((d) => d.slug === 'meeting')!;
  expect(await invoke('ai:upsertCategoryDefinition', { ...meeting(), prompt: 'mine' })).toEqual({ success: true });
  expect(meeting().prompt).toBe('mine');
});

// Breaks: a built-in category an older version overwrote cannot be had back, or its
// mirrored label keeps the wrong name.
it('ai:restoreCategoryDefinition puts a built-in one back', async () => {
  const original = named('Important')[0]!;
  account.storage.upsertCategoryDefinition({ ...original, name: 'Mine', prompt: 'mine', icon: 'Tag' });
  expect(await invoke('ai:restoreCategoryDefinition', 'important')).toMatchObject({ success: true, data: { name: 'Important', prompt: original.prompt, icon: 'Star' } });
  expect(h.mirrored).toHaveBeenCalledExactlyOnceWith('Mine', 'Important');
  expect(await invoke('ai:restoreCategoryDefinition', 'trips')).toEqual({ success: false, error: 'Only a built-in category can be restored.' });
});

// Breaks: mail keeps a deleted category, and an open list still counts it.
it('ai:deleteCategoryDefinition takes the category off the mail', async () => {
  await account.add('t1', { id: 'e1', tags: '|INBOX|trips|' });
  expect(await invoke('ai:deleteCategoryDefinition', 'trips')).toEqual({ success: true, data: { deleted: true } });
  expect((await account.storage.getEmail('e1'))!.tags).toBe('|INBOX|');
});
