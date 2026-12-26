import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AICategorizationService, BULK_RUN_FAILED_MESSAGE, unusableAnswerMessage } from '../../../../electron/services/ai-categorization-service';
import { setPipelineSignals } from '../../../../electron/services/ai-pipeline-signals';
import { openTestAccount } from '../../../helpers/account-storage';

/**
 * How a "Process More" run ends when the provider fails or answers nonsense, on a real
 * account database. What breaks if this file fails: the button comes back without a word,
 * or mail the AI never judged counts as sorted and is never asked about again.
 */

const h = vi.hoisted(() => ({ storage: null as any, assist: true, fetch: vi.fn(), send: vi.fn() }));
vi.mock('../../../../electron/services/accounts-registry', () => ({ resolveAccountIdentity: () => ({ email: 'me@example.test', name: '', aliases: [] }) }));
vi.mock('../../../../electron/shared', () => ({
  getMainWindow: () => ({ isDestroyed: () => false, webContents: { send: h.send } }),
  requireStorage: () => h.storage,
}));
vi.mock('../../../../electron/services/agent-config-store', () => ({ isBackgroundAIAllowed: () => h.assist }));
vi.mock('../../../../electron/services/net-fetch', () => ({ chromiumFetch: (...args: unknown[]) => h.fetch(...args) }));

const provider = { providerId: 'p1', type: 'openai' as const, apiKey: 'k', model: 'm', baseUrl: 'https://provider.test/v1' };
const chat = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
const idIn = (init: RequestInit) => /\(ID: ([^)]+)\)/.exec(String(init.body))![1]!;
const verdict = (id: string) => chat(JSON.stringify([{ emailId: id, categories: ['important'], is_spam: false, confidence: 0.9 }]));
const SORTED = '|INBOX|important|';
const events = (name: string) => h.send.mock.calls.filter(([channel]) => channel === `ai-categorization:${name}`).map(([, payload]) => payload);

let dir: string;
let account: Awaited<ReturnType<typeof openTestAccount>>;
let service: AICategorizationService;
const row = (id: string) => (account.storage as any).db.prepare('SELECT tags, ai_processed_at, ai_parse_failure_count AS strikes FROM emails WHERE id = ?').get(id) as Record<string, unknown>;
/** One press of "Process More", with every retry and pause inside it, but no restart after it. */
async function processMore(): Promise<void> {
  const done = service.start(provider, 'bulk');
  await vi.advanceTimersByTimeAsync(14_500);
  await done;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'process-more-'));
  account = await openTestAccount(dir, 'a');
  h.storage = account.storage;
  for (const id of ['one', 'two']) await account.add(`t-${id}`, { id, subject: `Subject ${id}`, cleanBody: 'Prices attached.', rawBody: '<p>Prices attached.</p>' });
  h.assist = true;
  h.send.mockReset();
  h.fetch.mockReset();
  service = new AICategorizationService();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(async () => {
  service.stop();
  vi.useRealTimers();
  await account.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('"Process More" while the provider fails', () => {
  // Breaks: the button just comes back; once the Fix banner is dismissed nothing anywhere
  // says that the key is refused.
  it('raises the Fix banner for a refused key, and does not ask again on its own', async () => {
    h.fetch.mockImplementation(async () => new Response('{}', { status: 401 }));
    await processMore();
    expect(events('error')).toEqual([expect.objectContaining({ terminal: true, kind: 'auth' })]);
    // Beside the button too.
    expect(events('complete')).toEqual([expect.objectContaining({ ok: false, problem: expect.stringMatching(/^AI authentication failed/) })]);
    expect(row('one').ai_processed_at).toBeNull();
    h.fetch.mockClear();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(h.fetch).not.toHaveBeenCalled();
  });

  // Breaks: a short outage ends the run in silence, and nothing sorts the mail afterwards.
  it('says what is wrong in an outage and sorts the mail when it is over', async () => {
    h.fetch.mockImplementation(async () => new Response('busy', { status: 503 }));
    await processMore();
    expect(events('complete').at(-1).problem).toBe('The AI provider is temporarily unavailable (gateway error). Sorting is tried again on its own.');
    h.fetch.mockImplementation(async (_url, init) => verdict(idIn(init)));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(events('complete').at(-1)).toMatchObject({ ok: true, problem: null });
    expect([row('one').tags, row('two').tags]).toEqual([SORTED, SORTED]);
  });

  // Breaks: mail goes to the provider minutes after the user switched AI Assist off.
  it('does not start again on its own after AI Assist was switched off', async () => {
    h.fetch.mockImplementation(async () => new Response('busy', { status: 503 }));
    await processMore();
    h.assist = false;
    h.fetch.mockClear();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(h.fetch).not.toHaveBeenCalled();
  });

  // Breaks: one email that failed among others is left behind without a word.
  it('says so when only some of the mail could be sorted', async () => {
    h.fetch.mockImplementation(async (_url, init) => idIn(init) === 'one' ? verdict('one') : new Response('{}', { status: 400 }));
    await processMore();
    expect(events('error')).toEqual([]);
    expect(events('complete')).toEqual([expect.objectContaining({ ok: true, problem: 'Some emails could not be sorted. The AI provider rejected the request (HTTP 400). Check your provider settings.' })]);
    expect([row('one').tags, row('two').ai_processed_at]).toEqual([SORTED, null]);
  });

  // Breaks: a run that fails in our own code (here the read of the backlog) ends silently.
  it('says so when the run itself fails', async () => {
    vi.spyOn(account.storage, 'getEligibleEmailsForAI').mockImplementation(() => { throw new Error('SENTINEL disk'); });
    await processMore();
    expect(events('complete')).toEqual([expect.objectContaining({ problem: BULK_RUN_FAILED_MESSAGE })]);
    expect(JSON.stringify(h.send.mock.calls)).not.toContain('SENTINEL');
  });
});

describe('"Process More" and the background pipeline', () => {
  const signals = { providerAnswered: vi.fn(), sortWaitingMail: vi.fn() };
  const closed = (id: string) => (account.storage as any).db.prepare("UPDATE emails SET agent_status = 'done', ai_processed_at = 5 WHERE id = ?").run(id);
  const skipSender = (address: string) => (account.storage as any).db.prepare(
    "INSERT INTO filter_rules (id, name, enabled, conditions, actions, priority, created_at, updated_at) VALUES ('f', 'f', 1, ?, ?, 0, 1, 1)",
  ).run(JSON.stringify([{ field: 'from', operator: 'contains', value: address }]), JSON.stringify([{ type: 'skipAI' }]));
  beforeEach(() => {
    signals.providerAnswered.mockReset();
    signals.sortWaitingMail.mockReset();
    setPipelineSignals(signals);
  });
  afterEach(() => setPipelineSignals(null));

  // Breaks: the user has repaired the provider and presses "Process More", but the mail of the
  // outage waits up to ten more minutes, or an answer nobody gave ends the wait.
  it('says that the provider answers again only when it did', async () => {
    h.fetch.mockImplementation(async () => new Response('{}', { status: 401 }));
    await processMore();
    expect(signals.providerAnswered).not.toHaveBeenCalled();
    h.fetch.mockImplementation(async (_url, init) => verdict(idIn(init)));
    await processMore();
    expect(signals.providerAnswered.mock.calls).toEqual([[expect.objectContaining({ providerId: 'p1' })]]);
    expect(signals.sortWaitingMail).not.toHaveBeenCalled();
  });

  // Breaks: "Found 0 eligible emails" beside "31 pending": the press does nothing at all.
  it('asks for the mail that waits when it has none of its own to sort', async () => {
    for (const id of ['one', 'two']) (account.storage as any).db.prepare("UPDATE emails SET ai_processed_at = 5, ai_categories = '||' WHERE id = ?").run(id);
    await processMore();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(signals.sortWaitingMail).toHaveBeenCalledTimes(1);
    expect(events('complete')).toEqual([expect.objectContaining({ problem: null })]);
  });

  // Breaks: mail that came while AI Assist was off can never be sorted; or mail the user
  // keeps from the AI with a filter is sent to it by this button.
  it('takes along the mail that was closed while AI Assist was off, never what a filter skips', async () => {
    h.fetch.mockImplementation(async (_url, init) => verdict(idIn(init)));
    await account.add('t-quiet', { id: 'quiet', fromAddress: 'news@quiet.example', cleanBody: 'Prices.', rawBody: '<p>Prices.</p>' });
    skipSender('quiet.example');
    for (const id of ['one', 'quiet']) closed(id);
    await processMore();
    expect(h.fetch.mock.calls.map(([, init]) => idIn(init)).sort()).toEqual(['one', 'two']);
    expect([row('one').tags, row('quiet').ai_processed_at]).toEqual([SORTED, 5]);
  });

  // Breaks: one unreadable table stops the whole run, or opens mail a filter may keep away.
  it('sorts the rest when that mail cannot be looked up', async () => {
    h.fetch.mockImplementation(async (_url, init) => verdict(idIn(init)));
    closed('one');
    vi.spyOn(account.storage, 'getEnabledFilterRules').mockImplementation(() => { throw new Error('SENTINEL busy'); });
    vi.spyOn(account.storage.getRepositories().agent, 'listClosedUnasked').mockReturnValue(['one']);
    await processMore();
    expect(row('one').ai_processed_at).toBe(5);
  });
});

describe('"Process More" and an answer that is no verdict', () => {
  // Breaks: the mail counts as sorted, without a category, and is never asked about again;
  // or a model that never answers properly is asked for ever.
  it('leaves the mail waiting, says so, and gives up after three tries', async () => {
    h.fetch.mockImplementation(async () => chat('OK.'));
    await processMore();
    expect(row('one')).toEqual({ tags: '|INBOX|', ai_processed_at: null, strikes: 1 });
    expect(events('complete')).toEqual([expect.objectContaining({ ok: false, problem: unusableAnswerMessage(2) })]);
    expect(unusableAnswerMessage(1)).toContain('for 1 email.');

    await processMore();
    await processMore();
    expect(row('one')).toEqual({ tags: '|INBOX|', ai_processed_at: expect.any(Number), strikes: 3 });
    h.fetch.mockClear();
    await processMore();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  // Breaks: one bad answer costs the email its verdict although the next one is good.
  it('sorts the mail with the next good answer', async () => {
    h.fetch.mockImplementation(async () => chat('OK.'));
    await processMore();
    h.fetch.mockImplementation(async (_url, init) => verdict(idIn(init)));
    await processMore();
    expect(row('two')).toMatchObject({ tags: SORTED, strikes: 0 });
    expect(events('complete').at(-1).problem).toBeNull();
  });
});
