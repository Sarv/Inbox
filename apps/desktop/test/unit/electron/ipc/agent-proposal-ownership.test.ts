import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: the AI drafts shown for a thread come from
// another account's decision rows (proposal ids and email ids collide across
// accounts), or a failure to load them sends the window a database's or the
// registry's error text (CASA 6.2.1) instead of a fixed sentence.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  activeId: 'active', registered: new Set<string>(), stores: new Map<string, unknown>(),
  active: { getRepositories: vi.fn(), getEmailsByIds: vi.fn() },
  cited: { getRepositories: vi.fn(), getEmailsByIds: vi.fn() },
  activeDecisions: vi.fn(), citedDecisions: vi.fn(),
  resolve: vi.fn(), requireActive: vi.fn(), registryUnreadable: false,
}));
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, callback: (...args: unknown[]) => Promise<unknown>) => h.handlers.set(name, callback) } }));
vi.mock('../../../../electron/shared', () => ({ requireStorage: h.requireActive, getSyncEngine: () => null }));
// The real AccountUnavailableError (a UserFacingError): its sentence is what the window gets.
vi.mock('../../../../electron/services/account-target', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../electron/services/account-target')>()),
  openAccountStorages: () => [], requireNamedOrActiveStorage: h.resolve,
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn() }));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  isRegisteredAccountId: (id: string) => {
    if (h.registryUnreadable) throw Object.assign(new Error(REGISTRY_SENTINEL), { code: 'SQLITE_NOTADB' });
    return h.registered.has(id);
  },
}));
vi.mock('../../../../electron/services/agent-config-store', () => ({ saveAgentConfig: vi.fn(), loadAgentConfig: vi.fn() }));
vi.mock('../../../../electron/services/contact-classification-service', () => ({ refreshContactClassifications: vi.fn() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({
  getUnifiedPipeline: vi.fn(), setPipelineUserProfile: vi.fn(),
}));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerAgentHandlers } from '../../../../electron/ipc/agent-handlers';
import { ACCOUNT_UNAVAILABLE_MESSAGE, AccountUnavailableError } from '../../../../electron/services/account-target';

const REGISTRY_SENTINEL = 'file is not a database: /Users/sentinel/Library/sarvinbox-core.db';
const STORAGE_SENTINEL = 'SQLITE_ERROR: no such table: sentinel_agent_decisions';
const UNAVAILABLE = { success: false, error: ACCOUNT_UNAVAILABLE_MESSAGE, code: 'ACCOUNT_UNAVAILABLE' };
const FALLBACK = { success: false, error: "Could not load the AI's suggestions." };
let logs: CapturedLogs;

beforeEach(() => {
  vi.resetAllMocks(); h.handlers.clear(); h.activeId = 'active'; h.registryUnreadable = false;
  h.registered = new Set(['active', 'cited']); h.stores = new Map([['active', h.active], ['cited', h.cited]]);
  h.requireActive.mockImplementation(() => h.stores.get(h.activeId));
  h.resolve.mockImplementation(async (id?: string) => {
    const storage = h.stores.get(id ?? h.activeId);
    if (!storage) throw new AccountUnavailableError();
    return storage;
  });
  h.active.getRepositories.mockReturnValue({ agent: { getPendingDecisions: h.activeDecisions } });
  h.cited.getRepositories.mockReturnValue({ agent: { getPendingDecisions: h.citedDecisions } });
  h.activeDecisions.mockResolvedValue([{ id: 'same-proposal', emailId: 'same-email', draftBody: 'Active account draft' }]);
  h.citedDecisions.mockResolvedValue([{ id: 'same-proposal', emailId: 'same-email', draftBody: 'Cited account draft' }]);
  h.active.getEmailsByIds.mockResolvedValue([{ id: 'same-email', subject: 'Active subject', fromAddress: 'active-sender@example.test' }]);
  h.cited.getEmailsByIds.mockResolvedValue([{ id: 'same-email', subject: 'Cited subject', fromAddress: 'cited-sender@example.test' }]);
  registerAgentHandlers();
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => logs.stop());

const load = (accountId?: unknown) => h.handlers.get('agent:getProposals')!({}, accountId);

describe('agent proposal account ownership', () => {
  it('loads decisions and email metadata from the cited account despite colliding IDs', async () => {
    expect(await load('cited')).toEqual({ success: true, data: [{ id: 'same-proposal', emailId: 'same-email', draftBody: 'Cited account draft',
      subject: 'Cited subject', fromName: '', fromAddress: 'cited-sender@example.test' }] });
    expect(h.citedDecisions).toHaveBeenCalledOnce();
    expect(h.cited.getEmailsByIds).toHaveBeenCalledExactlyOnceWith(['same-email']);
    expect(h.activeDecisions).not.toHaveBeenCalled();
    expect(h.active.getEmailsByIds).not.toHaveBeenCalled();
    expect(h.requireActive).not.toHaveBeenCalled();
  });

  it('keeps the legacy active-account lookup and captures its storage across an active-account switch', async () => {
    h.activeDecisions.mockImplementation(async () => { h.activeId = 'cited'; return [{ id: 'legacy', emailId: 'same-email' }]; });
    expect(await load()).toMatchObject({ success: true, data: [expect.objectContaining({ id: 'legacy', subject: 'Active subject' })] });
    expect(h.active.getEmailsByIds).toHaveBeenCalledExactlyOnceWith(['same-email']);
    expect(h.cited.getEmailsByIds).not.toHaveBeenCalled();
  });

  it.each(['removed', '', null, 10, 'x'.repeat(501)])('refuses invalid/unregistered named accounts without reading active proposals: %j', async accountId => {
    expect(await load(accountId)).toEqual(UNAVAILABLE);
    expect(h.activeDecisions).not.toHaveBeenCalled();
    expect(h.citedDecisions).not.toHaveBeenCalled();
  });

  // Changed deliberately (CASA 6.2.1): the refusal is AccountUnavailableError's
  // fixed sentence with its code. It used to be whatever the registry check
  // threw (here a stand-in; in the app the attachment-worded sentence).
  it('rejects an account removed while its proposals were being read', async () => {
    h.citedDecisions.mockImplementation(async () => { h.registered.delete('cited'); return [{ id: 'old', emailId: 'same-email' }]; });
    expect(await load('cited')).toEqual(UNAVAILABLE);
    expect(h.cited.getEmailsByIds).not.toHaveBeenCalled();
    expect(h.active.getEmailsByIds).not.toHaveBeenCalled();
  });

  it('rejects a replacement account runtime while email metadata was being read', async () => {
    h.cited.getEmailsByIds.mockImplementation(async () => { h.stores.set('cited', h.active); return [{ id: 'same-email', subject: 'Stale subject' }]; });
    // Changed deliberately (CASA 6.2.1): the same sentence, now with the code.
    expect(await load('cited')).toEqual({ success: false, error: 'The proposal account changed while loading.', code: 'ACCOUNT_UNAVAILABLE' });
    expect(h.active.getEmailsByIds).not.toHaveBeenCalled();
  });
});

describe('agent:getProposals failures (CASA 6.2.1)', () => {
  // Breaks: a database error's text (table names, file paths) reaches the window,
  // or the failure leaves no (or two) lines in app.log.
  it('answers a storage failure with its fixed sentence and logs one line without the text', async () => {
    h.citedDecisions.mockRejectedValue(Object.assign(new Error(STORAGE_SENTINEL), { code: 'SQLITE_ERROR' }));
    const answer = await load('cited');
    expect(answer).toEqual(FALLBACK);
    expect(JSON.stringify(answer)).not.toContain('sentinel');
    expect(logs.lines).toHaveLength(1);
    expect(logs.lines[0]).toContain('[IPC] agent:getProposals failed');
    expect(logs.lines[0]).toContain("code: 'SQLITE_ERROR'");
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // An unreadable registry is not "this account is gone": it is an unexpected
  // failure, logged as one, and nothing is read. Breaks: the registry's error
  // text (a file path) reaches the window, or proposals are read anyway.
  it('answers an unreadable registry with the fallback and reads nothing', async () => {
    h.registryUnreadable = true;
    const answer = await load('cited');
    expect(answer).toEqual(FALLBACK);
    expect(h.citedDecisions).not.toHaveBeenCalled();
    expect(h.activeDecisions).not.toHaveBeenCalled();
    expect(logs.lines).toHaveLength(1);
    expect(logs.lines[0]).toContain("code: 'SQLITE_NOTADB'");
    expect(logs.containing('sentinel')).toEqual([]);
  });
});
