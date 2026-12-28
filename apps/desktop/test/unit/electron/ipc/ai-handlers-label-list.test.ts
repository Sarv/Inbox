import { beforeEach, describe, expect, it, vi } from 'vitest';

// A label's list is read by ai:getByCategory. What breaks if this fails: the
// list has no number above it (so its last page cannot be told from the first),
// or every category tab pays for a count of the whole mailbox it does not use.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: unknown[]) => unknown>(),
  storage: { getEmailsByDynamicCategory: vi.fn(), countEmailsByDynamicCategory: vi.fn() },
}));
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) } }));
vi.mock('../../../../electron/shared', () => ({ requireStorage: () => h.storage }));
vi.mock('../../../../electron/services/account-target', () => ({ openAccountStorages: () => [], requireAccountStorage: vi.fn(), requireNamedOrActiveStorage: vi.fn() }));
vi.mock('../../../../electron/services/accounts-registry', () => ({ readRegistryAccounts: () => [] }));
vi.mock('../../../../electron/services/ai-backlog-cap', () => ({ getAutoBacklogCap: vi.fn(), setAutoBacklogCap: vi.fn() }));
vi.mock('../../../../electron/services/ai-secret-store', () => ({ listAiSecretIds: vi.fn(), setAiSecret: vi.fn(), deleteAiSecret: vi.fn(), revertAiSecret: vi.fn(), isSecureStorageAvailable: () => true }));
vi.mock('../../../../electron/services/conversation-extraction-scheduler', () => ({ setAIProviderConfigured: vi.fn(), setBackgroundSplitEnabled: vi.fn() }));
vi.mock('../../../../electron/services/pipeline-ai-config-store', () => ({ clearPipelineAIConfig: vi.fn() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({ onCategoryDefinitionUpserted: vi.fn() }));

import { registerAIHandlers } from '../../../../electron/ipc/ai-handlers';

registerAIHandlers();
const list = (...args: unknown[]) => h.handlers.get('ai:getByCategory')!({}, ...args);

beforeEach(() => {
  h.storage.getEmailsByDynamicCategory.mockReset().mockResolvedValue([{ id: 'e1' }]);
  h.storage.countEmailsByDynamicCategory.mockReset().mockReturnValue(31);
});

describe('ai:getByCategory', () => {
  it('answers a label page with how many conversations carry the label', async () => {
    await expect(list('Bills', 25, 25, undefined, true)).resolves.toEqual({ success: true, data: [{ id: 'e1' }], total: 31 });
    expect(h.storage.getEmailsByDynamicCategory).toHaveBeenCalledWith('Bills', { limit: 25, offset: 25, folderId: undefined });
    expect(h.storage.countEmailsByDynamicCategory).toHaveBeenCalledWith('Bills');
  });

  it('counts nothing for a page that did not ask', async () => {
    await expect(list('invoice', 25, 0)).resolves.toEqual({ success: true, data: [{ id: 'e1' }] });
    expect(h.storage.countEmailsByDynamicCategory).not.toHaveBeenCalled();
  });

  // A list that could not be counted is not a list of none.
  it('fails as a whole when the count cannot be read', async () => {
    h.storage.countEmailsByDynamicCategory.mockImplementation(() => { throw new Error('disk'); });
    await expect(list('Bills', 25, 0, undefined, true)).resolves.toMatchObject({ success: false, error: 'Could not load the emails in this category.' });
  });
});
