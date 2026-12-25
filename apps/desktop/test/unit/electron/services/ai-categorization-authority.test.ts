import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AICategorizationService } from '../../../../electron/services/ai-categorization-service';
import { emailRecord } from '../../../helpers/email-fixtures';

const h = vi.hoisted(() => ({
  emails: new Map<string, Record<string, unknown>>(),
  otherEmails: new Map<string, Record<string, unknown>>(),
  owner: 'primary',
  onRead: undefined as undefined | ((owner: string) => void),
  history: vi.fn(),
  template: vi.fn(),
  count: vi.fn(async () => 1),
  otherSave: vi.fn((batch: unknown[]) => batch.length),
  fetch: vi.fn(),
  save: vi.fn((batch: unknown[]) => batch.length),
  /** The account's enabled filter rules (the bulk run asks before sending). */
  rules: vi.fn(async (_owner: string): Promise<unknown[]> => []),
  gaveUp: vi.fn(),
  opinion: vi.fn(),
  /** Who the account registry says the user is; nobody, so the start options count, unless a test sets it. */
  identity: { email: '', name: '', aliases: [] as string[] },
}));
vi.mock('../../../../electron/services/accounts-registry', () => ({ resolveAccountIdentity: () => h.identity }));
vi.mock('../../../../electron/shared', () => ({
  getMainWindow: () => null,
  requireStorage: () => {
    const owner = h.owner;
    const rows = owner === 'primary' ? h.emails : h.otherEmails;
    return {
    getEmail: async (id: string) => { const result = rows.get(id); h.onRead?.(owner); return result; },
    getEligibleEmailsForAI: () => [...rows.values()],
    getUnprocessedEmailCount: () => h.count(),
    getRepositories: () => ({ agent: { getUnreadReviewSenderContextBatch: (senders: string[]) => h.history(owner, senders), markAgentGaveUp: (id: string) => h.gaveUp(owner, id), recordAiCategories: h.opinion }, prompts: { getContent: () => h.template(owner) } }),
    getEnabledFilterRules: () => h.rules(owner),
    getFolders: async () => [{ path: '[Gmail]/Correo no deseado', specialUse: '\\Junk' }],
    getFolder: async (id: string) => id === 'junk' ? { path: '[Gmail]/Correo no deseado', specialUse: '\\Junk' } : { path: 'INBOX' },
    getEnabledCategoryDefinitions: () => [{ slug: 'important', name: 'Important', prompt: 'urgent' }, { slug: 'promotions', name: 'Promotions', prompt: 'marketing' }],
    getSenderContextBatch: () => ({}), getSenderRepetitionStats: () => ({ sameSubject: {}, totalEmails: 0 }), getThreadDepths: () => ({}),
    saveEmailCategoriesBatch: owner === 'primary' ? h.save : h.otherSave,
    };
  },
}));
// AI Assist is on: a run that starts again on its own asks for it.
vi.mock('../../../../electron/services/agent-config-store', () => ({ isBackgroundAIAllowed: () => true }));
vi.mock('../../../../electron/services/net-fetch', () => ({ chromiumFetch: (...args: unknown[]) => h.fetch(...args) }));

const config = { type: 'openai' as const, apiKey: 'test-key', model: 'test-model', baseUrl: 'https://provider.test/v1' };
const response = () => new Response(JSON.stringify({ choices: [{ message: { content: '[{"emailId":"plain","categories":["important"],"is_spam":false,"confidence":0.9}]' } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  h.owner = 'primary'; h.onRead = undefined; h.otherEmails.clear(); h.otherSave.mockClear();
  h.history.mockReset().mockReturnValue({}); h.template.mockReset().mockReturnValue(null); h.count.mockReset().mockResolvedValue(1);
  h.emails.clear(); h.save.mockClear(); h.fetch.mockReset();
  h.rules.mockReset().mockResolvedValue([]); h.gaveUp.mockReset();
  h.opinion.mockReset(); h.identity = { email: '', name: '', aliases: [] };
  h.fetch.mockResolvedValue(response());
});

describe('standalone categorization authority', () => {
  it('binds bodies, sender history, custom policy and writes to the starting mailbox across an account switch', async () => {
    h.emails.set('plain', emailRecord({ id: 'plain', fromAddress: 'primary-sender@example.com', rawBody: 'PRIMARY_BODY', tags: '|INBOX|' }) as unknown as Record<string, unknown>);
    h.otherEmails.set('plain', emailRecord({ id: 'plain', fromAddress: 'other-sender@example.com', rawBody: 'OTHER_PRIVATE_BODY', tags: '|INBOX|' }) as unknown as Record<string, unknown>);
    h.template.mockImplementation(owner => `${owner.toUpperCase()} CUSTOM POLICY`);
    h.onRead = owner => { expect(owner).toBe('primary'); h.owner = 'secondary'; h.onRead = undefined; };
    await new AICategorizationService().start(config, 'realtime', { emailIds: ['plain'], userEmail: 'primary@example.com' });
    expect(h.history).toHaveBeenCalledExactlyOnceWith('primary', ['primary-sender@example.com']);
    expect(h.template).toHaveBeenCalledExactlyOnceWith('primary');
    const messages = JSON.parse(h.fetch.mock.calls[0][1].body).messages as Array<{ content: string }>;
    expect(messages[0].content).toContain('PRIMARY CUSTOM POLICY');
    expect(messages[1].content).toContain('PRIMARY_BODY'); expect(messages[1].content).not.toContain('OTHER_PRIVATE_BODY');
    expect(h.save).toHaveBeenCalledOnce(); expect(h.otherSave).not.toHaveBeenCalled();
  });

  it('does not let a stopped late response save or clear a replacement job in another account', async () => {
    h.emails.set('plain', emailRecord({ id: 'plain', tags: '|INBOX|' }) as unknown as Record<string, unknown>);
    h.otherEmails.set('plain', emailRecord({ id: 'plain', tags: '|INBOX|' }) as unknown as Record<string, unknown>);
    let first!: (value: Response) => void; let second!: (value: Response) => void;
    h.fetch.mockImplementationOnce(() => new Promise<Response>(resolve => { first = resolve; }))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { second = resolve; }));
    const service = new AICategorizationService();
    const oldJob = service.start(config, 'realtime', { emailIds: ['plain'], userEmail: 'primary@example.com' });
    await vi.waitFor(() => expect(first).toBeTypeOf('function'));
    service.stop(); h.owner = 'secondary';
    const newJob = service.start({ ...config, baseUrl: 'https://other-provider.test/v1' }, 'realtime', { emailIds: ['plain'], userEmail: 'other@example.com' });
    await vi.waitFor(() => expect(second).toBeTypeOf('function'));
    first(response()); await oldJob;
    expect(service.getStatus().running).toBe(true);
    expect(h.save).not.toHaveBeenCalled(); expect(h.otherSave).not.toHaveBeenCalled();
    second(response()); await newJob;
    expect(h.otherSave).toHaveBeenCalledOnce(); expect(h.save).not.toHaveBeenCalled();
    expect(service.getStatus().running).toBe(false);
  });

  it('resumes a transiently interrupted bulk run on its original mailbox and provider', async () => {
    vi.useFakeTimers();
    const service = new AICategorizationService();
    try {
      for (let index = 0; index < 16; index++) {
        const id = `mail-${index}`;
        h.emails.set(id, emailRecord({ id, fromAddress: 'primary-sender@example.com', rawBody: 'PRIMARY_BODY', tags: '|INBOX|' }) as unknown as Record<string, unknown>);
        h.otherEmails.set(id, emailRecord({ id, fromAddress: 'other-sender@example.com', rawBody: 'OTHER_PRIVATE_BODY', tags: '|INBOX|' }) as unknown as Record<string, unknown>);
      }
      h.fetch.mockImplementation(async () => new Response('busy', { status: 503 }));
      const firstRun = service.start(config, 'bulk', { userEmail: 'primary@example.com' });
      // Three chunks exhaust their 2s/4s/8s request retries and trigger the
      // 15s restart backoff. The UI changes accounts while that timer waits.
      await vi.advanceTimersByTimeAsync(50_000);
      await firstRun;
      expect(service.getStatus().running).toBe(false);
      expect(h.save).not.toHaveBeenCalled();
      h.owner = 'secondary';
      h.fetch.mockClear();
      h.history.mockClear();
      h.template.mockClear();
      h.fetch.mockImplementation(async (_url, options) => {
        const messages = JSON.parse(options.body).messages as Array<{ content: string }>;
        const id = /\(ID: ([^)]+)\)/u.exec(messages[1].content)![1];
        expect(messages[1].content).toContain('PRIMARY_BODY');
        expect(messages[1].content).not.toContain('OTHER_PRIVATE_BODY');
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify([{
          emailId: id, categories: ['important'], is_spam: false, confidence: 0.9,
        }]) } }] }), { status: 200 });
      });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(h.save).toHaveBeenCalledTimes(4);
      expect(h.otherSave).not.toHaveBeenCalled();
      expect(h.history.mock.calls.every(([owner]) => owner === 'primary')).toBe(true);
      expect(h.template.mock.calls.every(([owner]) => owner === 'primary')).toBe(true);
      expect(h.fetch.mock.calls.every(([url]) => url === 'https://provider.test/v1/chat/completions')).toBe(true);
      expect(service.getStatus().running).toBe(false);
    } finally { service.stop(); vi.useRealTimers(); }
  });

  // Regression: provider/local Spam is excluded even through the direct realtime entrypoint.
  it.each([{ tags: '|spam|' }, { folderId: 'junk', tags: '||' }, { tags: '|INBOX|[Gmail]/Correo no deseado|spam|', spamUserVerdict: 'ham' as const }])('does not categorize protected Spam %j', async (overrides) => {
    h.emails.set('plain', emailRecord({ id: 'plain', ...overrides }) as unknown as Record<string, unknown>);
    await new AICategorizationService().start(config, 'realtime', { emailIds: ['plain'] });
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });

  // Regression: the native Important marker does not suppress AI for Gmail's remaining mail.
  it('categorizes Gmail Important independently', async () => {
    h.emails.set('plain', emailRecord({ id: 'plain', gmailImportant: true, tags: '|INBOX|important|' }) as unknown as Record<string, unknown>);
    await new AICategorizationService().start(config, 'realtime', { emailIds: ['plain'] });
    expect(h.fetch).toHaveBeenCalledOnce();
    expect(h.save).toHaveBeenCalledOnce();
  });

  // Regression: an in-flight verdict cannot relabel a message moved to Junk while waiting for AI.
  it('drops a late AI result after a provider Spam move', async () => {
    h.emails.set('plain', emailRecord({ id: 'plain', tags: '|INBOX|' }) as unknown as Record<string, unknown>);
    h.fetch.mockImplementationOnce(async () => { h.emails.get('plain')!.folderId = 'junk'; return response(); });
    await new AICategorizationService().start(config, 'realtime', { emailIds: ['plain'] });
    expect(h.fetch).toHaveBeenCalledOnce();
    expect(h.save).not.toHaveBeenCalled();
  });

  // Regression: the legacy realtime entrypoint must follow the same provider/user gate as the background pipeline.
  it('does not send existing provider or user classifications to AI', async () => {
    h.emails.set('gmail', emailRecord({ id: 'gmail', serverCategories: ['promotions'], tags: '|INBOX|promotions|' }) as unknown as Record<string, unknown>);
    h.emails.set('sarv', emailRecord({ id: 'sarv', serverCategories: ['important'], tags: '|INBOX|important|' }) as unknown as Record<string, unknown>);
    h.emails.set('manual', emailRecord({ id: 'manual', manualCategories: [] }) as unknown as Record<string, unknown>);
    h.emails.set('unknown', emailRecord({ id: 'unknown', gmailCategoriesPending: true }) as unknown as Record<string, unknown>);
    await new AICategorizationService().start(config, 'realtime', { emailIds: ['gmail', 'sarv', 'manual', 'unknown'] });
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });

  // Regression: ordinary mailbox flags remain eligible; classifying one account must not suppress unrelated plain mail.
  it('classifies an ordinary starred email in a mixed request', async () => {
    h.emails.set('plain', emailRecord({ id: 'plain', serverCategories: [], tags: '|INBOX|starred|' }) as unknown as Record<string, unknown>);
    h.emails.set('native', emailRecord({ id: 'native', serverCategories: ['promotions'] }) as unknown as Record<string, unknown>);
    await new AICategorizationService().start(config, 'realtime', { emailIds: ['native', 'plain'] });
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.save.mock.calls[0]?.[0]).toEqual(expect.arrayContaining([expect.objectContaining({ emailId: 'plain' })]));
  });

  // Regression: a provider refresh received during a request cannot be overwritten by that request's old classification.
  it('rechecks authority before writing an in-flight categorization', async () => {
    h.emails.set('plain', emailRecord({ id: 'plain', tags: '|INBOX|' }) as unknown as Record<string, unknown>);
    h.fetch.mockImplementationOnce(async () => {
      h.emails.get('plain')!.serverCategories = ['promotions'];
      return response();
    });
    await new AICategorizationService().start(config, 'realtime', { emailIds: ['plain'] });
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.save).not.toHaveBeenCalled();
  });
});

describe('a filter with "Skip AI checks" in a bulk run', () => {
  const skipRule = {
    id: 'r', name: 'Deals', enabled: true, priority: 0, matchType: 'all',
    conditions: [{ field: 'from', operator: 'contains', value: 'deals@shop.test' }],
    actions: [{ type: 'skipAI' }], stopProcessing: false, createdAt: 1, updatedAt: 1,
  };

  // Breaks: the bulk run sends filtered mail to the AI provider, or leaves it
  // pending so every later run selects it again.
  it('never sends matching mail, marks it handled, and still sends the rest', async () => {
    h.emails.set('deal', emailRecord({ id: 'deal', fromAddress: 'deals@shop.test', rawBody: 'DEAL_BODY', tags: '|INBOX|' }) as unknown as Record<string, unknown>);
    h.emails.set('plain', emailRecord({ id: 'plain', fromAddress: 'friend@example.com', rawBody: 'PLAIN_BODY', tags: '|INBOX|' }) as unknown as Record<string, unknown>);
    h.rules.mockResolvedValue([skipRule]);
    await new AICategorizationService().start(config, 'realtime', { emailIds: ['deal', 'plain'], userEmail: 'primary@example.com' });
    const prompt = JSON.parse(h.fetch.mock.calls[0][1].body).messages.map((m: { content: string }) => m.content).join('\n');
    expect(prompt).toContain('PLAIN_BODY');
    expect(prompt).not.toContain('DEAL_BODY');
    expect(h.gaveUp).toHaveBeenCalledExactlyOnceWith('primary', 'deal');
  });

  // Breaks: an unreadable rule table sends the mail anyway, or marks it
  // handled so it is never sorted once the rules read again.
  it('neither sends nor marks mail while the rules cannot be read', async () => {
    h.emails.set('deal', emailRecord({ id: 'deal', fromAddress: 'deals@shop.test', rawBody: 'DEAL_BODY', tags: '|INBOX|' }) as unknown as Record<string, unknown>);
    h.rules.mockRejectedValue(Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' }));
    await new AICategorizationService().start(config, 'realtime', { emailIds: ['deal'], userEmail: 'primary@example.com' });
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.gaveUp).not.toHaveBeenCalled();
  });
});

describe('a bulk run and the model\'s own opinions', () => {
  const answer = (over: Record<string, unknown>) => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify([{ emailId: 'plain', categories: [], is_spam: true, confidence: 0.9, ...over }]) } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const mailRow = (over: Record<string, unknown> = {}) => emailRecord({ id: 'plain', tags: '|INBOX|', toAddress: 'x@else.test', ccAddress: 'ben@second.test', ...over }) as unknown as Record<string, unknown>;

  // Breaks: "Sort my mail" tags Inbox mail as spam because the model said so, while the
  // user sees no reason; or the security filter's verdict is no longer filed.
  it.each([[null, false], [9, true]])('files mail as spam only by the security filter (score %s): %s', async (spamScore, tagged) => {
    h.emails.set('plain', mailRow({ spamScore }));
    h.fetch.mockResolvedValue(answer({}));
    const service = new AICategorizationService();
    await service.start(config, 'realtime', { emailIds: ['plain'], userEmail: 'primary@example.com' });
    expect(h.save.mock.calls[0]![0]).toEqual([expect.objectContaining({ emailId: 'plain', isSpam: tagged })]);
    expect(h.opinion.mock.calls).toEqual(tagged ? [] : [['plain', '|ai-spam-opinion|']]);
  });

  // Breaks: a manual run on the second account tells the model that mail to it is for
  // somebody else, because the window sent the profile address.
  it('judges the mail by the address and name of its own account, not the one it was sent', async () => {
    h.identity = { email: 'ben@second.test', name: 'Ben', aliases: [] };
    h.emails.set('plain', mailRow());
    await new AICategorizationService().start(config, 'realtime', { emailIds: ['plain'], userEmail: 'profile@elsewhere.test' });
    const messages = JSON.parse(h.fetch.mock.calls[0][1].body).messages as Array<{ content: string }>;
    const prompt = messages.map((message) => message.content).join('\n');
    expect(prompt).toContain('ben@second.test');
    expect(prompt).toContain('User-Role: CC');
    expect(prompt).not.toContain('profile@elsewhere.test');
  });
});
