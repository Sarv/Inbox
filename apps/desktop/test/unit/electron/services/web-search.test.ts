import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { resetFakeCoreDb, state as db } from '../../../../electron/services/__testing__/fake-core-db';
import { setAiSecret } from '../../../../electron/services/ai-secret-store';
import { searchWeb, webSearchKey } from '../../../../electron/services/web-search';
import { WEB_SEARCH_KEY_ID, WEB_SEARCH_URL } from '../../../../src/config/web-search-key';

// The web search the reply drafter may ask for. What breaks if this file goes red: the
// user's Tavily key leaves for another address or into the log, a search that fails
// stops the reply, or web search silently stops for people whose key was moved.

const h = vi.hoisted(() => ({ userData: '', locked: false, fetch: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>() }));

vi.mock('electron', () => ({
  app: { getPath: () => h.userData, getName: () => 'Sarv Inbox Test', isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: () => !h.locked,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (s: string) => Buffer.from(`${process.platform === 'linux' ? 'v11' : ''}${s}`, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8').replace(/^v11/, ''),
  },
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/services/net-fetch', () => ({ chromiumFetch: (url: string, init?: RequestInit) => h.fetch(url, init) }));

let logs: CapturedLogs;
beforeEach(() => {
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
  resetFakeCoreDb();
  h.userData = mkdtempSync(join(tmpdir(), 'web-search-'));
  h.locked = false;
  h.fetch.mockReset();
});
afterEach(() => {
  logs.stop();
  // Breaks: the key, the words searched for or the provider's answer end up in app.log.
  expect(logs.lines.filter((line) => /tvly-|widget|secret-detail/.test(line))).toEqual([]);
  rmSync(h.userData, { recursive: true, force: true });
});

describe('webSearchKey', () => {
  // Breaks: the key the user saved is not used, or an old copy wins over the one they
  // replaced it with.
  it('is the saved one, before a key an older version left behind', async () => {
    await setAiSecret(WEB_SEARCH_KEY_ID, 'tvly-saved', WEB_SEARCH_URL);
    expect(await webSearchKey()).toBe('tvly-saved');
    expect(await webSearchKey('tvly-old')).toBe('tvly-saved');
  });

  // Breaks: on a Linux computer without a keyring web search stops with the update.
  it('falls back to the key that could not be moved', async () => {
    expect(await webSearchKey('tvly-old')).toBe('tvly-old');
    expect(await webSearchKey('')).toBeNull();
    expect(await webSearchKey()).toBeNull();
  });

  // Breaks: a keychain that is locked for a moment stops the reply, or is not in the log.
  it('is none while the saved keys cannot be read, and says so in the log', async () => {
    await setAiSecret(WEB_SEARCH_KEY_ID, 'tvly-saved', WEB_SEARCH_URL);
    db.fail.add('blob-read');
    expect(await webSearchKey()).toBeNull();
    expect(logs.containing('cannot be read right now')).toHaveLength(1);
  });
});

describe('searchWeb', () => {
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  // Breaks: the key goes to another address through a redirect, a search never ends, or
  // the drafter gets no facts although the search found some.
  it('asks Tavily only, with a time limit, and hands on up to five results', async () => {
    h.fetch.mockResolvedValue(answer({ results: [...Array.from({ length: 6 }, (_, i) => ({ title: `T${i}`, url: `https://site.test/${i}`, content: `C${i}` })), null] }));
    const results = await searchWeb('tvly-key', 'price of a widget');
    expect(results).toHaveLength(5);
    expect(results[0]).toEqual({ title: 'T0', url: 'https://site.test/0', snippet: 'C0' });
    const [url, init] = h.fetch.mock.calls[0]!;
    expect(url).toBe('https://api.tavily.com/search');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(init!.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(init!.body))).toEqual({ api_key: 'tvly-key', query: 'price of a widget', max_results: 3, search_depth: 'basic' });
  });

  // Breaks: an odd answer throws inside the drafter and no reply is written.
  it.each([[{}], [{ results: 'none' }], [{ results: [null, { title: 1 }] }]])('survives the answer %j', async (body) => {
    h.fetch.mockResolvedValue(answer(body));
    for (const result of await searchWeb('k', 'q')) expect(result).toEqual({ title: '', url: '', snippet: '' });
  });

  // Breaks: a wrong key, no network or an answer that is no JSON stops the reply.
  it.each<[string, () => Promise<Response>]>([
    ['a refused key', async () => answer({ detail: 'secret-detail' }, 401)],
    ['no network', async () => { throw new Error('net::ERR_INTERNET_DISCONNECTED tvly-key'); }],
    ['no JSON', async () => new Response('<html>')],
  ])('finds nothing on %s', async (_what, reply) => {
    h.fetch.mockImplementation(reply);
    expect(await searchWeb('tvly-key', 'widget')).toEqual([]);
    expect(logs.containing('[WebSearch]')).toHaveLength(1);
  });
});
