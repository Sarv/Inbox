import { AI_ENDPOINT_REFUSALS, getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The standalone categorizer's start handlers hand a renderer config to
 * prepareAIProviderConfig, which refuses a plain-HTTP address on another
 * computer (CASA audit I-7). The refusal must come back as the handlers'
 * `{ success: false }` and reach the Fix banner — never start a run, never
 * leave an old auto-process sending to the provider the user moved away from.
 *
 * What breaks if this file fails: a manual "Categorize" run sends mail over
 * plain HTTP; the renderer's "processing" spinner waits forever for a run that
 * never started; a failure sends the window the key vault's or token store's
 * error text (CASA 6.2.1); or a channel nothing called comes back.
 */

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  service: null as any,
  send: vi.fn(),
  attachOAuthBearer: vi.fn((c: unknown) => c),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => { h.handlers.set(name, fn); } },
}));
vi.mock('../../../../electron/services/ai-categorization-service', () => ({
  AICategorizationService: class {
    start = vi.fn(async () => {});
    getStatus = () => ({ running: false, progress: null });
  },
}));
vi.mock('../../../../electron/services/ai-secret-store', () => ({
  resolveAiKey: vi.fn(async () => ({ status: 'found', key: 'sk-vault' })),
}));
vi.mock('../../../../electron/services/oauth-service', () => ({ attachOAuthBearer: h.attachOAuthBearer }));
vi.mock('../../../../electron/shared', () => ({
  getAICategorizationService: () => h.service,
  setAICategorizationService: (s: unknown) => { h.service = s; },
  getMainWindow: () => ({ webContents: { send: h.send } }),
}));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { AI_CATEGORIZATION_ALREADY_RUNNING_MESSAGE, registerAICategorizationHandlers } from '../../../../electron/ipc/ai-categorization-handlers';

const PLAIN_HTTP = { type: 'custom', apiKey: '', model: 'm', baseUrl: 'http://models.lan.example/v1' };
const HTTPS = { type: 'openai', apiKey: '', providerId: 'p1', model: 'm', baseUrl: 'https://api.openai.com/v1' };
const invoke = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!({}, ...args);
const bannerSends = () => h.send.mock.calls.filter(([channel, p]) => channel === 'ai-categorization:error' && p.terminal);
const SENTINEL = 'safeStorage refused: /Users/sentinel/Library/oauth-accounts.json';

let logs: CapturedLogs;
beforeEach(() => {
  h.handlers.clear();
  h.service = null;
  h.send.mockReset();
  h.attachOAuthBearer.mockReset().mockImplementation((c: unknown) => c);
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
  registerAICategorizationHandlers();
});
afterEach(() => logs.stop());

describe('ai-categorization:start', () => {
  // THE finding through a manual run. Breaks: the run starts and sends mail over plain HTTP.
  it('refuses a plain-HTTP provider on another computer without starting a run, and raises the Fix banner', async () => {
    const result = await invoke('ai-categorization:start', PLAIN_HTTP, 'bulk', {});
    expect(result).toEqual({ success: false, error: AI_ENDPOINT_REFUSALS.insecure });
    expect(h.service.start).not.toHaveBeenCalled();
    expect(bannerSends()).toHaveLength(1);
    // The handler's line names the reason, never the address.
    expect(logs.containing('start refused: insecure')).toHaveLength(1);
    expect(logs.containing('/v1')).toEqual([]);
  });

  // An address with a password in it is refused with the fixed sentence for
  // that reason. Breaks: the answer (or a log line) carries the password.
  it('refuses an address carrying credentials without echoing them', async () => {
    const withCredentials = { type: 'custom', apiKey: '', model: 'm', baseUrl: 'https://user:sentinel-pass@models.example/v1' };
    const result = await invoke('ai-categorization:start', withCredentials, 'bulk', {});
    expect(result).toEqual({ success: false, error: AI_ENDPOINT_REFUSALS.credentials });
    expect(JSON.stringify(result)).not.toContain('sentinel');
    expect(h.service.start).not.toHaveBeenCalled();
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // Breaks: a valid provider no longer starts, or starts without its saved key.
  it('starts a run with the prepared config for an HTTPS provider', async () => {
    await expect(invoke('ai-categorization:start', HTTPS, 'bulk', {})).resolves.toEqual({ success: true });
    expect(h.service.start).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'sk-vault' }), 'bulk', {});
    expect(bannerSends()).toEqual([]);
  });

  // An unexpected failure is not a refusal: still a { success: false }, but
  // no "insecure address" banner. Breaks: every failure is blamed on HTTPS.
  // Changed deliberately (CASA 6.2.1): this used to return the error's message
  // ('token store locked'); now the handler's fixed sentence, and the error is
  // one log line that does not quote it.
  it('reports any other failure with a fixed sentence, without the refusal banner', async () => {
    h.attachOAuthBearer.mockImplementation(() => { throw Object.assign(new Error(SENTINEL), { code: 'EACCES' }); });
    const answer = await invoke('ai-categorization:start', HTTPS, 'bulk', {});
    expect(answer).toEqual({ success: false, error: 'Could not start categorizing your emails.' });
    expect(JSON.stringify(answer)).not.toContain('sentinel');
    expect(bannerSends()).toEqual([]);
    expect(logs.containing('[IPC] ai-categorization:start failed')).toHaveLength(1);
    expect(logs.containing("code: 'EACCES'")).toHaveLength(1);
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // Breaks: a second manual run starts over the one already going; or (R1
  // review) the answer carries no ALREADY_IN_PROGRESS code, so a reloaded
  // window shows a red error and hides the live run instead of showing it.
  it('does not start a second run while one is running, and says so by code', async () => {
    await invoke('ai-categorization:start', HTTPS, 'bulk', {});
    h.service.getStatus = () => ({ running: true, progress: null });
    await expect(invoke('ai-categorization:start', HTTPS, 'bulk', {})).resolves.toEqual({
      success: false, error: AI_CATEGORIZATION_ALREADY_RUNNING_MESSAGE, code: 'ALREADY_IN_PROGRESS',
    });
    expect(h.service.start).toHaveBeenCalledTimes(1);
  });

  // The run itself goes on in the background. Breaks: its failure becomes an
  // unhandled rejection in main, or its text reaches app.log.
  it('logs a background run failure as one line without its text', async () => {
    h.service = {
      getStatus: () => ({ running: false, progress: null }),
      start: vi.fn(async () => { throw Object.assign(new Error(SENTINEL), { code: 'ECONNRESET' }); }),
    };
    await expect(invoke('ai-categorization:start', HTTPS, 'bulk', {})).resolves.toEqual({ success: true });
    await new Promise((resolve) => setImmediate(resolve));
    expect(logs.containing('Background processing error')).toHaveLength(1);
    expect(logs.containing("code: 'ECONNRESET'")).toHaveLength(1);
    expect(logs.containing('sentinel')).toEqual([]);
  });
});

describe('ai-categorization:stop', () => {
  // Breaks: Stop no longer stops the manual run.
  it('stops the running service', async () => {
    await invoke('ai-categorization:start', HTTPS, 'bulk', {});
    h.service.stop = vi.fn();
    await expect(invoke('ai-categorization:stop')).resolves.toEqual({ success: true });
    expect(h.service.stop).toHaveBeenCalledTimes(1);
  });

  // Breaks: a failing stop sends its error text to the window.
  it('answers a failure with a fixed sentence', async () => {
    h.service = { stop: () => { throw new Error(SENTINEL); } };
    const answer = await invoke('ai-categorization:stop');
    expect(answer).toEqual({ success: false, error: 'Could not stop categorizing your emails.' });
    expect(logs.containing('[IPC] ai-categorization:stop failed')).toHaveLength(1);
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // Nothing started yet: nothing to stop, and no failure.
  it('answers success when no run was ever started', async () => {
    await expect(invoke('ai-categorization:stop')).resolves.toEqual({ success: true });
  });
});

// CASA revalidation: nothing in the app called these (the unified pipeline is
// the one automatic categorizer). Changed deliberately: the startAuto block
// that was here tested a channel that is gone. Breaks: one of them is
// registered again, giving the window a second way to start sending mail.
describe('removed channels', () => {
  it('registers no auto-process or status channel', () => {
    for (const channel of ['ai-categorization:startAuto', 'ai-categorization:stopAuto', 'ai-categorization:status']) {
      expect(h.handlers.has(channel)).toBe(false);
    }
    expect([...h.handlers.keys()].sort()).toEqual(['ai-categorization:start', 'ai-categorization:stop']);
  });
});
