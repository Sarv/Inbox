import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { coreDb, deliver, h, launch, seedConfig, setUp, tearDown, until, userWrote } from '../../../helpers/pipeline-harness';

// "Web search while drafting", from the switch to the reply. What breaks if this file
// goes red: the drafter searches the web although the user did not switch it on, or
// never does although they did and their key is saved in protected storage.

const web = vi.hoisted(() => ({ asked: [] as Array<Record<string, unknown>>, during: null as null | (() => unknown) }));

vi.mock('electron', async () => (await import('../../../helpers/pipeline-harness')).mocks.electron());
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/shared', async () => (await import('../../../helpers/pipeline-harness')).mocks.shared());
vi.mock('../../../../electron/services/net-fetch', async () => {
  const provider = (await import('../../../helpers/pipeline-harness')).mocks.netFetch();
  return {
    chromiumFetch: async (url: string, init?: RequestInit) => {
      if (!url.startsWith('https://api.tavily.com/')) return provider.chromiumFetch(url, init);
      web.asked.push(JSON.parse(String(init!.body)) as Record<string, unknown>);
      await web.during?.();
      return new Response(JSON.stringify({ results: [{ title: 'Widget prices', url: 'https://widgets.test', content: 'A widget costs 7 euro.' }] }));
    },
  };
});
vi.mock('../../../../electron/services/pipeline-ai-config-store', async () => (await import('../../../helpers/pipeline-harness')).mocks.aiConfigStore());
vi.mock('../../../../electron/ipc/draft-handlers', async () => (await import('../../../helpers/pipeline-harness')).mocks.draftHandlers());
vi.mock('../../../../electron/ipc/smtp-handlers', async () => (await import('../../../helpers/pipeline-harness')).mocks.smtpHandlers());
vi.mock('../../../../electron/services/accounts-registry', async () => (await import('../../../helpers/pipeline-harness')).mocks.accountsRegistry());
vi.mock('../../../../electron/services/accounts-runtime', async () => (await import('../../../helpers/pipeline-harness')).mocks.accountsRuntime());
vi.mock('../../../../electron/services/ai-backlog-cap', async () => (await import('../../../helpers/pipeline-harness')).mocks.backlogCap());
vi.mock('../../../../electron/services/gmail-label-api', async () => (await import('../../../helpers/pipeline-harness')).mocks.gmailLabels());
vi.mock('../../../../electron/services/notification-service', async () => (await import('../../../helpers/pipeline-harness')).mocks.notifications());
vi.mock('../../../../electron/services/oauth-service', async () => (await import('../../../helpers/pipeline-harness')).mocks.oauth());
vi.mock('../../../../electron/services/oauth-token-store', async () => (await import('../../../helpers/pipeline-harness')).mocks.oauthStore());

beforeEach(async () => {
  await setUp();
  web.asked.length = 0;
  web.during = null;
  h.replyAnswer = JSON.stringify({ needs_search: true, email_searches: [], web_searches: ['widget prices', 'widget reviews'], body: 'It costs 7 euro.', reasoning: 'direct ask' });
  h.verdicts.set('ask', { categories: ['needs_response'], confidence: 0.95, should_auto_draft: true });
});
afterEach(tearDown);

const saveKey = (key: string) => coreDb.state.blobs.set('ai-secrets', Buffer.from(`PLAIN1:${JSON.stringify({ 'web-search:tavily': { key, origin: 'https://api.tavily.com' } })}`));

async function draft(config: Record<string, unknown>) {
  seedConfig({ enabled: true, draftReplies: true, ...config });
  const s = await launch();
  await userWrote('acct-a', 'sender@example.test');
  await deliver(s, 'acct-a', 'ask');
  return s;
}

// Breaks: with the key moved to protected storage, web search stops without a word.
it('searches with the saved key and gives the model what it found', async () => {
  saveKey('tvly-saved');
  await draft({ searchWebEnabled: true });
  await until(() => h.saveDraft.mock.calls.length > 0, 'the draft');
  expect(web.asked.map((q) => [q.api_key, q.query])).toEqual([['tvly-saved', 'widget prices'], ['tvly-saved', 'widget reviews']]);
  expect(h.sent.at(-1)).toContain('A widget costs 7 euro.');
});

// Breaks: words from the user's mail go to a search service they never switched on.
it.each([['the switch is off', false, true], ['there is no key', true, false]])('searches nothing when %s', async (_what, searchWebEnabled, hasKey) => {
  if (hasKey) saveKey('tvly-saved');
  await draft({ searchWebEnabled });
  await until(() => h.saveDraft.mock.calls.length > 0, 'the draft');
  expect(web.asked).toEqual([]);
});

// Breaks: the second search still leaves after the user switched AI Assist off.
it('searches no further once AI Assist is switched off', async () => {
  saveKey('tvly-saved');
  seedConfig({ enabled: true, draftReplies: true, searchWebEnabled: true });
  const s = await launch();
  web.during = () => s.ipc('agent:setConfig', { enabled: false });
  await userWrote('acct-a', 'sender@example.test');
  await deliver(s, 'acct-a', 'ask');
  await until(() => web.asked.length > 0, 'the first search');
  for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r));
  expect(web.asked).toHaveLength(1);
  expect(h.saveDraft).not.toHaveBeenCalled();
});
