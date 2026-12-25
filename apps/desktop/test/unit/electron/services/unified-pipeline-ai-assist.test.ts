import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import type { EmailRecord, FolderRecord } from '@sarvinbox/core';
import { SQLiteStorage } from '@sarvinbox/storage-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import * as fakeCoreDb from '../../../../electron/services/__testing__/fake-core-db';

// Room for a slow CI runner, never a bound on the work: see heavy-test-timeout.ts.
vi.setConfig({ testTimeout: heavyTestTimeout(800) });

/**
 * AI Assist (Settings → AI → Email Agent) is the ONE switch that lets the
 * main-process pipeline send new mail (sender, recipients, subject and the start
 * of the body) to the user's AI provider for sorting. The privacy policy tells
 * users that turning it off stops that, and Google's OAuth review checks the app
 * against the policy.
 *
 * These tests run the REAL pipeline service and the REAL agent IPC handlers
 * against two real account databases. Only the AI provider's network is
 * replaced, by a recorder, and AI Assist is toggled through the same IPC calls
 * the settings UI makes.
 *
 * What breaks if this file fails: mail keeps going to the AI provider after the
 * user turned AI Assist off (in any account, after a restart, or because the
 * stored switch could not be read), or sorting never comes back when they turn
 * it on again. Neither shows up as an error anywhere.
 */

const h = vi.hoisted(() => {
  // The storage migrations log every step at info; keep the run readable.
  process.env.SARV_LOG_LEVEL = 'warn';
  return {
    userData: '',
    handlers: new Map<string, (...args: any[]) => any>(),
    accounts: [] as Array<{ id: string; storage: any; engine?: any }>,
    /** Every request that reached the AI provider, with its full prompt text. */
    sent: [] as Array<{ url: string; prompt: string }>,
    /** A stand-in provider: records the request, answers "no categories" for each email in it. */
    provider: async (url: string, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content: string }> };
      const prompt = (body.messages ?? []).map((m) => m.content).join('\n');
      h.sent.push({ url, prompt });
      const ids = [...prompt.matchAll(/\(ID: ([^)]+)\)/g)].map((m) => m[1]);
      const content = JSON.stringify(ids.map((emailId) => ({ emailId, categories: [], is_spam: false, confidence: 0.9, reasoning: 'test' })));
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  };
});

vi.mock('electron', () => ({
  app: { getPath: () => h.userData, getName: () => 'Sarv Inbox Test', isPackaged: false },
  ipcMain: {
    handle: (name: string, fn: (...args: any[]) => any) => { h.handlers.set(name, fn); },
    on: () => {},
    removeHandler: () => {},
  },
}));

vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));

vi.mock('../../../../electron/shared', () => {
  const byId = (id: string) => h.accounts.find((a) => a.id === id)?.storage ?? null;
  const holds = (storage: any, emailId: string) => !!storage?.db?.prepare('SELECT 1 FROM emails WHERE id = ?').get(emailId);
  return {
    getStorage: () => h.accounts[0]?.storage ?? null,
    requireStorage: () => h.accounts[0]?.storage,
    getAllAccountRuntimes: () => new Map(h.accounts.map((a) => [a.id, { storage: a.storage, syncEngine: a.engine }])),
    getAccountRuntime: (id: string) => (byId(id) ? { storage: byId(id) } : undefined),
    getStorageFor: (id: string) => byId(id),
    getCurrentAccountId: () => h.accounts[0]?.id ?? null,
    getSyncEngine: () => null,
    getSyncEngineFor: () => null,
    getSyncEngineForStorage: (storage: any) => h.accounts.find((account) => account.storage === storage)?.engine ?? null,
    getAccountIdForStorage: (s: any) => h.accounts.find((a) => a.storage === s)?.id ?? null,
    getMainWindow: () => null,
    getSmtpClient: () => null,
    getSystemSuspended: () => false,
    findStorageForEmail: (emailId: string, hint?: string) => {
      if (hint && holds(byId(hint), emailId)) return byId(hint);
      return h.accounts.find((a) => holds(a.storage, emailId))?.storage ?? null;
    },
  };
});

// The provider is reached through chromiumFetch when the renderer hands main a
// config, and through global fetch when main restores the config from disk at
// launch. Both lead to the same recorder.
vi.mock('../../../../electron/services/net-fetch', () => ({
  chromiumFetch: (url: string, init?: RequestInit) => h.provider(url, init),
}));

// A provider IS connected in every test (main restores it from its own store at
// launch), so the only thing that can keep mail from being sent is AI Assist.
const PROVIDER = { type: 'openai', apiKey: 'test-key', model: 'test-model', baseUrl: 'https://provider.test/v1' };
vi.mock('../../../../electron/services/pipeline-ai-config-store', () => ({
  savePipelineAIConfig: vi.fn(async () => {}),
  loadPipelineAIConfigSync: () => PROVIDER,
  clearPipelineAIConfig: vi.fn(async () => {}),
}));

vi.mock('../../../../electron/ipc/draft-handlers', () => ({
  newDraftMessageId: vi.fn(() => '<draft@example.test>'),
  saveDraftToIMAP: vi.fn(),
}));
vi.mock('../../../../electron/ipc/smtp-handlers', () => ({ sendEmailFromMain: vi.fn(), appendSentCopy: vi.fn() }));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => [],
  // The deterministic contact refresh shares the pipeline lifecycle. Give it
  // the same isolated account identities instead of reaching the real registry.
  listRegistryAccounts: () => h.accounts.map(({ id }) => ({ id, email: 'me@example.test' })),
  registryAccountEmail: () => 'me@example.test',
  resolveAccountEmail: () => 'me@example.test',
  resolveAccountIdentity: () => ({ email: 'me@example.test', name: 'Me' }),
  // Another domain than the senders here: a colleague's mail is never changed by itself.
  readOwnAddresses: () => new Set(['me@own.test']),
}));
// account-target loads for real (the agent handlers' per-account backfill goes
// through openAccountStorages, which reads the faked shared runtimes); only its
// runtime-opening dependency is stubbed.
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn() }));
vi.mock('../../../../electron/services/ai-backlog-cap', () => ({ getAutoBacklogCap: () => 500 }));
vi.mock('../../../../electron/services/conversation-extraction-scheduler', () => ({ isAIProviderConfigured: () => false }));
vi.mock('../../../../electron/services/gmail-label-api', () => ({
  ensureGmailLabelColor: vi.fn(),
  renameGmailLabel: vi.fn(),
  deleteGmailLabelsUnder: vi.fn(),
}));
vi.mock('../../../../electron/services/notification-service', () => ({ notifyNewMail: vi.fn() }));
vi.mock('../../../../electron/services/oauth-service', () => ({
  attachOAuthBearer: (c: unknown) => c,
  getValidAccessToken: vi.fn(),
}));
vi.mock('../../../../electron/services/oauth-token-store', () => ({
  getAccount: vi.fn(async () => null),
  listAccounts: vi.fn(async () => []),
}));

const ME = 'me@example.test';
const MIRROR_KEY = 'agent-config';
const POLL_MS = 30_000;

type Service = typeof import('../../../../electron/services/unified-pipeline-service');
type Core = typeof import('@sarvinbox/core');

interface Session {
  svc: Service;
  core: Core;
  /** Invoke a main-process IPC handler the way the renderer does. */
  ipc: (channel: string, ...args: unknown[]) => Promise<unknown>;
}

let running: Session | null = null;
let dir = '';

function folder(now: number): FolderRecord {
  return {
    id: 'f-inbox', name: 'INBOX', path: 'INBOX', parentId: null, uidValidity: 1, lastSyncUid: null,
    lastSyncTime: null, totalCount: 0, unreadCount: 0, specialUse: '\\Inbox', subscribed: true,
    createdAt: now, updatedAt: now,
  } as FolderRecord;
}

let uid = 0;
function mail(id: string, subject: string): EmailRecord {
  const now = Math.floor(Date.now() / 1000) + uid;
  return {
    id, messageId: `<${id}@example.test>`, threadId: `thread-${id}`, folderId: 'f-inbox', uid: ++uid, tags: '|INBOX|',
    subject, fromAddress: 'sender@example.test', fromName: 'Sender', toAddress: ME, toNames: null,
    ccAddress: null, ccNames: null, bccAddress: null, bccNames: null, replyTo: null, date: now, receivedDate: now,
    cleanBody: `Private body text of ${subject}`, rawBody: `<p>Private body text of ${subject}</p>`, contentType: 'html',
    contentHash: `hash-${id}`, inReplyTo: null, references: null, priority: null, hasAttachments: false,
    attachmentCount: 0, attachmentNames: null, attachmentSizes: null, hasEmbedding: false,
    embeddingLastGenerated: null, createdAt: now, updatedAt: now,
  } as EmailRecord;
}

/** Write the main-side AI Assist mirror (what a previous session persisted). */
function seedMirror(text: string): void {
  fakeCoreDb.state.blobs.set(MIRROR_KEY, Buffer.from(text, 'utf8'));
}

/** An install that has run with AI Assist before: its one-time inbox backfill is done. */
const established = (enabled: unknown) =>
  JSON.stringify({ enabled, backfillRequeuedAccounts: h.accounts.map((a) => a.id) });

function mirror(): Record<string, unknown> {
  return JSON.parse(fakeCoreDb.state.blobs.get(MIRROR_KEY)!.toString('utf8'));
}

/**
 * Start the main process: fresh module state (a new process), the launch config
 * built exactly as main.ts builds it, and the real agent IPC handlers.
 */
async function launch(beforeInit?: (core: Core) => void): Promise<Session> {
  vi.resetModules();
  h.handlers.clear();
  const store = await import('../../../../electron/services/agent-config-store');
  const { bootPipelineConfig } = await import('../../../../electron/services/pipeline-init-config');
  const svc = await import('../../../../electron/services/unified-pipeline-service');
  const { registerAgentHandlers } = await import('../../../../electron/ipc/agent-handlers');
  const core = await import('@sarvinbox/core');
  // A test that captures this process's log attaches here, before the startup line.
  beforeInit?.(core);
  svc.initializeUnifiedPipeline(bootPipelineConfig(store.loadAgentConfig(), ME));
  registerAgentHandlers();
  running = {
    svc,
    core,
    ipc: async (channel, ...args) => {
      const handler = h.handlers.get(channel);
      if (!handler) throw new Error(`no IPC handler registered for ${channel}`);
      return handler({}, ...args);
    },
  };
  return running;
}

function quit(): void {
  running?.svc.stopUnifiedPipeline();
  running = null;
}

/** New mail lands in an account. `event`: the body arrives and the real-time trigger fires. `poll`: only the 30s poll will find it. */
async function deliver(s: Session, accountId: string, id: string, via: 'event' | 'poll'): Promise<string> {
  const storage = h.accounts.find((a) => a.id === accountId)!.storage;
  const subject = `Subject of ${id}`;
  await storage.insertEmail(mail(id, subject));
  if (via === 'event') {
    const email = await storage.getEmail(id);
    s.core.getEventBus().emit(s.core.createEvent.emailSynced(email, 'INBOX', true));
    s.core.getEventBus().emit(s.core.createEvent.emailBodyReady(id));
  }
  return subject;
}

async function pollTick(): Promise<void> {
  await vi.advanceTimersByTimeAsync(POLL_MS);
}

/** Yield to the real event loop until `cond` holds (the pipeline's work is all promise-driven). */
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (cond()) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

function row(accountId: string, id: string): { agent_status: string; ai_categories: string | null } {
  const storage = h.accounts.find((a) => a.id === accountId)!.storage;
  return storage.db.prepare('SELECT agent_status, ai_categories FROM emails WHERE id = ?').get(id);
}

/** The pipeline has made its decision about every one of these emails. */
const decided = (mails: Array<[string, string]>) => () => mails.every(([acct, id]) => row(acct, id)?.agent_status === 'done');

const sentSubjects = () => h.sent.map((r) => r.prompt);
const wasSent = (subject: string) => sentSubjects().some((p) => p.includes(subject));

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'pipeline-ai-assist-'));
  h.userData = dir;
  h.sent.length = 0;
  fakeCoreDb.resetFakeCoreDb();
  for (const id of ['acct-a', 'acct-b']) {
    const storage = new SQLiteStorage({ dbPath: join(dir, `${id}.db`), sharedContactsPath: join(dir, 'contacts.db'), accountId: id });
    await storage.initialize();
    await storage.syncFolders([folder(Math.floor(Date.now() / 1000))]);
    h.accounts.push({ id, storage });
  }
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => h.provider(url, init));
  // Only the pipeline's own timers are faked, so the 30s poll can be stepped;
  // setImmediate stays real for `until`.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});

afterEach(async () => {
  quit();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const a of h.accounts) await a.storage.close();
  h.accounts.length = 0;
  rmSync(dir, { recursive: true, force: true });
});

describe('AI Assist off: new mail is not sent to the AI provider', () => {
  // The settings UI sends both: agent:setConfig carries every AI Assist setting
  // (at launch and on each change), agent:setEnabled the switch alone.
  it.each([
    ['agent:setConfig', { enabled: false }],
    ['agent:setEnabled', false],
  ])('switching it off with %s stops new mail in EVERY account, by event and by poll', async (channel, arg) => {
    seedMirror(established(true));
    const s = await launch();
    await s.ipc(channel, arg);

    const mails: Array<[string, string]> = [['acct-a', 'a-event'], ['acct-b', 'b-event'], ['acct-a', 'a-poll'], ['acct-b', 'b-poll']];
    for (const [acct, id] of mails) await deliver(s, acct, id, id.endsWith('event') ? 'event' : 'poll');
    await pollTick();
    await until(decided(mails), 'the pipeline to finish with all four emails');

    // Breaks: the switch is ignored and mail content reaches the provider.
    expect(h.sent).toEqual([]);
    // Breaks: the emails are left pending, to be sent later without the user
    // turning AI Assist on (they are finalized with the local score only).
    for (const [acct, id] of mails) expect(row(acct, id).ai_categories).toBeNull();
    // Breaks: "off" is not written through, so the next launch forgets it.
    expect(mirror().enabled).toBe(false);
  });
});

describe('closing the mail no sorting will ever pick up', () => {
  // Breaks (LT-072): the first check of a large mailbox closes tens of thousands of rows in
  // one statement, and every click that needs the main process waits half a second for it.
  it('lets the rest of the app run in between', async () => {
    seedMirror(established(true));
    await launch();
    const { storage } = h.accounts[0];
    await storage.insertEmail({ ...mail('read', 'Read already'), tags: '|INBOX|read|' });
    const columns = (storage.db.prepare('PRAGMA table_info(emails)').all() as Array<{ name: string }>).map(({ name }) => `"${name}"`);
    const copies = columns.map((name) => (name === '"id"' || name === '"message_id"' ? `${name} || '-' || n` : name));
    storage.db.exec(`WITH RECURSIVE copy(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM copy WHERE n < 1100)
      INSERT INTO emails (${columns.join(', ')}) SELECT ${copies.join(', ')} FROM emails, copy WHERE id = 'read'`);
    const left = () => storage.db.prepare("SELECT COUNT(*) FROM emails WHERE agent_status = 'pending'").pluck().get() as number;
    expect(left()).toBe(1101);
    const seen: number[] = [];
    let watching = true;
    const watch = () => { if (!watching) return; seen.push(left()); setImmediate(watch); };
    setImmediate(watch);
    await pollTick();
    await until(() => left() === 0, 'every read mail to be closed');
    watching = false;
    expect(seen).toEqual(expect.arrayContaining([601, 101]));
    expect(h.sent).toEqual([]);
  });
});

describe('provider and manual classification avoids redundant AI', () => {
  // Regression: realtime events must honor provider Spam even when the polling SQL already excludes it.
  it('keeps provider Spam out of event categorization and still checks the next ordinary email', async () => {
    seedMirror(established(true));
    const s = await launch();
    const storage = h.accounts[0].storage;
    const spam = mail('provider-spam', 'Provider junk subject');
    spam.tags = '|INBOX|spam|';
    await storage.insertEmail(spam);
    s.core.getEventBus().emit(s.core.createEvent.emailSynced(spam, 'INBOX', true));
    s.core.getEventBus().emit(s.core.createEvent.emailBodyReady(spam.id));
    await deliver(s, 'acct-a', 'ordinary-after-spam', 'event');
    await until(() => wasSent('Subject of ordinary-after-spam'), 'ordinary email to be categorized');
    expect(wasSent(spam.subject || '')).toBe(false);
    expect((await storage.getEmail(spam.id)).tags).toContain('|spam|');
    expect(row('acct-a', spam.id).ai_categories).toBeNull();
  });

  // Regression: the model's own Spam verdict must finalize the email without filing it. The
  // tag hid Inbox mail as spam on this device only; the opinion is now shown above the email.
  it('keeps ordinary mail the current AI call thinks is Spam where it is, with the opinion recorded', async () => {
    seedMirror(established(true));
    const s = await launch();
    const storage = h.accounts[0].storage;
    const done = vi.spyOn(storage.getRepositories().agent, 'markAgentDone');
    const originalProvider = h.provider;
    const provider = vi.spyOn(h, 'provider').mockImplementationOnce(async (url, init) => {
      const response = await originalProvider(url, init);
      const payload = await response.json();
      const verdict = JSON.parse(payload.choices[0].message.content);
      for (const result of verdict) result.is_spam = true;
      payload.choices[0].message.content = JSON.stringify(verdict);
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    try {
      await deliver(s, 'acct-a', 'new-ai-spam', 'event');
      await until(() => done.mock.calls.some(([id]) => id === 'new-ai-spam'), 'the current Spam verdict to finalize');
      expect(wasSent('Subject of new-ai-spam')).toBe(true);
      expect(storage.db.prepare('SELECT tags, ai_categories FROM emails WHERE id = ?').get('new-ai-spam'))
        .toEqual({ tags: '|INBOX|', ai_categories: '|ai-spam-opinion|' });
    } finally { provider.mockRestore(); done.mockRestore(); }
  });

  // Regression: a message moved to Spam or deleted during AI must not receive the stale verdict's finalization.
  it.each(['spam', 'missing'])('drops a late desktop verdict after an in-flight %s change', async (state) => {
    seedMirror(established(true));
    const s = await launch();
    const storage = h.accounts[0].storage;
    const done = vi.spyOn(storage.getRepositories().agent, 'markAgentDone');
    const originalProvider = h.provider;
    const provider = vi.spyOn(h, 'provider').mockImplementationOnce(async (url, init) => {
      if (state === 'spam') await storage.updateEmail('late-verdict', { tags: '|INBOX|spam|' });
      else await storage.deleteEmail('late-verdict');
      return originalProvider(url, init);
    });
    try {
      await deliver(s, 'acct-a', 'late-verdict', 'event');
      await until(() => wasSent('Subject of late-verdict'), 'the original AI request to return');
      await pollTick();
      expect(done.mock.calls.some(([id]) => id === 'late-verdict')).toBe(false);
      const current = await storage.getEmail('late-verdict');
      if (state === 'spam') {
        expect(current.tags).toContain('|spam|');
        expect(row('acct-a', 'late-verdict').ai_categories).toBeNull();
      } else expect(current).toBeNull();
    } finally { provider.mockRestore(); done.mockRestore(); }
  });

  // Regression: native Gmail Important retains its marker while the remaining email goes through AI.
  it('categorizes a Gmail Important message without stripping its native flag', async () => {
    seedMirror(established(true));
    const s = await launch();
    const storage = h.accounts[0].storage;
    const email = mail('gmail-important', 'Native important subject');
    email.gmailImportant = true; email.tags = '|INBOX|important|';
    await storage.insertEmail(email);
    s.core.getEventBus().emit(s.core.createEvent.emailSynced(email, 'INBOX', true));
    await until(decided([['acct-a', email.id]]), 'Gmail Important categorization');
    expect(wasSent(email.subject || '')).toBe(true);
    expect((await storage.getEmail(email.id)).tags).toContain('|important|');
  });

  async function put(s: Session, accountId: string, id: string, serverCategories?: string[], manualCategories?: string[], messageId?: string, gmailCategoriesPending?: boolean): Promise<void> {
    const storage = h.accounts.find((a) => a.id === accountId)!.storage;
    const email = mail(id, `Subject of ${id}`);
    email.serverCategories = serverCategories;
    email.manualCategories = manualCategories;
    email.gmailCategoriesPending = gmailCategoriesPending;
    if (messageId) email.messageId = messageId;
    email.tags = `|INBOX|starred|${(manualCategories ?? serverCategories ?? []).join('|')}${(manualCategories ?? serverCategories ?? []).length ? '|' : ''}`;
    await storage.insertEmail(email);
    s.core.getEventBus().emit(s.core.createEvent.emailSynced(email, 'INBOX', true));
  }

  // Regression: native Promotions/Important must stay categorized locally in every account without classification cost, even after restart.
  it('retains Gmail Promotions, Sarv Important and explicit unlabelled choices across restart', async () => {
    seedMirror(established(true));
    const s = await launch();
    const { notifyNewMail } = await import('../../../../electron/services/notification-service');
    vi.mocked(notifyNewMail).mockClear();
    await put(s, 'acct-a', 'gmail-native', ['promotions']);
    await put(s, 'acct-b', 'sarv-native', ['important']);
    await put(s, 'acct-b', 'user-empty', ['promotions'], []);
    await until(decided([['acct-a', 'gmail-native'], ['acct-b', 'sarv-native'], ['acct-b', 'user-empty']]), 'classified mail to finalize');
    expect(h.sent).toEqual([]);
    expect(notifyNewMail).toHaveBeenCalledWith(expect.objectContaining({ emailId: 'sarv-native', categories: ['important'] }));
    for (const [acct, id] of [['acct-a', 'gmail-native'], ['acct-b', 'sarv-native'], ['acct-b', 'user-empty']]) expect(row(acct, id).ai_categories).toBeNull();
    quit();
    // The restart: a fresh main process over the same mirror and mailbox DBs.
    // Its first poll must find nothing to send, since every row is decided.
    await launch();
    await pollTick();
    expect(h.sent).toEqual([]);
    expect((await h.accounts[0].storage.getEmail('gmail-native')).serverCategories).toEqual(['promotions']);
    expect((await h.accounts[1].storage.getEmail('user-empty')).manualCategories).toEqual([]);
  });

  // Regression: INBOX/Seen/Starred and removed server classifications cannot silently suppress useful AI categorization.
  it('classifies ordinary mail and resumes after the server removes its category', async () => {
    seedMirror(established(true));
    const s = await launch();
    await put(s, 'acct-a', 'star-only', []);
    await put(s, 'acct-b', 'later-removal', ['promotions']);
    await until(decided([['acct-a', 'star-only'], ['acct-b', 'later-removal']]), 'initial processing');
    expect(wasSent('Subject of star-only')).toBe(true);
    expect(wasSent('Subject of later-removal')).toBe(false);
    h.accounts[1].storage.setServerCategories('later-removal', []);
    await pollTick();
    await until(() => wasSent('Subject of later-removal'), 'removed classification to reach AI');
    await until(decided([['acct-b', 'later-removal']]), 'removed classification to finalize');
    expect((await h.accounts[1].storage.getEmail('later-removal')).tags).not.toContain('|promotions|');
  });

  // Regression: server refresh received during an outstanding AI call must win rather than becoming a stale mirrored AI result.
  it('rechecks provider authority before saving an in-flight result', async () => {
    seedMirror(established(true));
    const s = await launch();
    const originalProvider = h.provider;
    const spy = vi.spyOn(h, 'provider').mockImplementationOnce(async (url, init) => {
      h.accounts[0].storage.setServerCategories('race', ['promotions']);
      return originalProvider(url, init);
    });
    try {
      await put(s, 'acct-a', 'race');
      await until(decided([['acct-a', 'race']]), 'in-flight classification to finalize');
      expect(row('acct-a', 'race').ai_categories).toBeNull();
      expect((await h.accounts[0].storage.getEmail('race')).tags).toContain('|promotions|');
    } finally { spy.mockRestore(); }
  });

  // Regression: linked-account AI propagation must not overwrite a provider's classification with a different account's guess.
  it('does not spread a sibling AI verdict onto provider-classified mail', async () => {
    seedMirror(established(true));
    const s = await launch();
    const messageId = '<same-message@test>';
    const source = mail('linked-source', 'AI source');
    source.messageId = messageId;
    source.tags = '|INBOX|important|';
    await h.accounts[0].storage.insertEmail(source);
    h.accounts[0].storage.db.prepare("UPDATE emails SET extraction_status = 'done', agent_status = 'done', ai_categories = '|important|' WHERE id = ?").run(source.id);
    await put(s, 'acct-b', 'linked-target', ['promotions'], undefined, messageId);
    await until(decided([['acct-b', 'linked-target']]), 'provider target to finalize');
    await pollTick();
    expect((await h.accounts[1].storage.getEmail('linked-target')).tags).toContain('|promotions|');
    expect(row('acct-b', 'linked-target').ai_categories).toBeNull();
    expect(h.sent).toEqual([]);
  });

  // Regression: unknown native categories must remain pending across restart and recover after sync, without AI failure strikes or calls during the outage.
  it('defers unknown Gmail categories across restart and resumes once discovery succeeds', async () => {
    seedMirror(established(true));
    const first = await launch();
    await put(first, 'acct-a', 'unknown-gmail', [], undefined, undefined, true);
    await until(() => h.accounts[0].storage.db.prepare('SELECT extraction_status FROM emails WHERE id = ?').get('unknown-gmail').extraction_status === 'done', 'unknown email local extraction');
    await pollTick();
    expect(row('acct-a', 'unknown-gmail').agent_status).toBe('pending');
    expect(h.sent).toEqual([]);
    quit();
    await launch();
    await pollTick();
    expect(h.sent).toEqual([]);
    await h.accounts[0].storage.updateEmail('unknown-gmail', { gmailCategoriesPending: false });
    await pollTick();
    await until(decided([['acct-a', 'unknown-gmail']]), 'successful discovery to resume classification');
    expect(wasSent('Subject of unknown-gmail')).toBe(true);
  });

  // Regression: server metadata can arrive while another account holds the shared AI request queue; queued mail must recheck before spending tokens.
  it.each(['provider', 'pending discovery'])('rechecks %s received while waiting behind another account', async (state) => {
    seedMirror(established(true));
    const s = await launch();
    const originalProvider = h.provider;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let started = false;
    const provider = vi.spyOn(h, 'provider').mockImplementationOnce(async (url, init) => {
      started = true;
      await held;
      return originalProvider(url, init);
    });
    try {
      await put(s, 'acct-a', 'queue-blocker');
      await until(() => started, 'the first account to hold the provider request');
      const target: SQLiteStorage = h.accounts[1].storage;
      const getEmail = target.getEmail.bind(target);
      let targetRead = 0;
      const reads = vi.spyOn(target, 'getEmail').mockImplementation(async (id: string) => {
        const email = await getEmail(id);
        if (id === 'queued-target') targetRead += 1;
        return email;
      });
      await put(s, 'acct-b', 'queued-target');
      await until(() => targetRead >= 2, 'the second account to enter processing');
      await new Promise((resolve) => setImmediate(resolve));
      if (state === 'provider') target.setServerCategories('queued-target', ['promotions']);
      else await target.updateEmail('queued-target', { gmailCategoriesPending: true });
      release();
      await until(decided([['acct-a', 'queue-blocker']]), 'the first request to complete');
      if (state === 'provider') await until(decided([['acct-b', 'queued-target']]), 'the provider-classified queued mail to finalize');
      else await pollTick();
      expect(wasSent('Subject of queued-target')).toBe(false);
      expect(row('acct-b', 'queued-target').ai_categories).toBeNull();
      if (state === 'pending discovery') expect(row('acct-b', 'queued-target').agent_status).toBe('pending');
      reads.mockRestore();
    } finally { release(); provider.mockRestore(); }
  });

  // Regression: manual choices already have a native operation; AI label retries must not compete with it or mirror provider guesses/unknown state.
  it('drains AI labels while retiring manual/provider mirrors and waiting for unknown native state', async () => {
    seedMirror(established(true));
    const s = await launch();
    s.svc.setCategoryLabelConfig({ enabled: true, folderMode: 'copy' }); // off until the window says so
    const storage = h.accounts[0].storage;
    const apply = vi.fn(async (_path: string, _uid: number, _data: { categories: Array<{ slug: string }> }) => 'success');
    h.accounts[0].engine = { isConnected: () => true, operationQueue: {
      applyCategoryLabels: apply, migrateOldCategoryLabels: vi.fn(async () => undefined), isGmailCapable: () => false,
    } };
    for (const id of ['manual-label', 'manual-important', 'provider-label', 'unknown-label', 'ai-label']) {
      await storage.insertEmail(mail(id, id));
      storage.db.prepare("UPDATE emails SET extraction_status = 'done', agent_status = 'done', label_status = 'pending' WHERE id = ?").run(id);
    }
    storage.setEmailManualCategories('manual-label', ['finance']);
    storage.setEmailManualCategories('manual-important', ['important']);
    storage.setEmailManualCategories('manual-important', []);
    storage.setServerCategories('provider-label', ['promotions']);
    // Simulate a stale mirror left pending before the native toggle superseded it.
    storage.db.prepare("UPDATE emails SET agent_status = 'done', label_status = 'pending' WHERE id IN ('manual-label', 'manual-important', 'provider-label')").run();
    storage.db.prepare("UPDATE emails SET ai_categories = '|important|' WHERE id = 'manual-important'").run();
    await storage.updateEmail('unknown-label', { gmailCategoriesPending: true });
    storage.db.prepare("UPDATE emails SET ai_categories = '|invoice|' WHERE id IN ('unknown-label', 'ai-label')").run();
    const unknown = await storage.getEmail('unknown-label');
    await s.svc.mirrorCategoryLabels(storage, unknown, ['invoice']);
    expect(apply).not.toHaveBeenCalled();
    await pollTick();
    const labels = (id: string) => storage.db.prepare('SELECT label_status FROM emails WHERE id = ?').get(id).label_status;
    await until(() => labels('manual-label') === 'done' && labels('ai-label') === 'done', 'eligible label retries to complete');
    expect(labels('provider-label')).toBe('done');
    expect(labels('manual-important')).toBe('done');
    expect((await storage.getEmail('manual-important')).tags).not.toContain('|important|');
    expect(labels('unknown-label')).toBe('pending');
    expect(apply.mock.calls.map(([, , data]) => data.categories.map((category: { slug: string }) => category.slug))).toEqual([['invoice']]);
    expect(h.sent).toEqual([]);
  });

  // Regression: a real AI verdict may propagate across accounts only when the other copy has no provider/user authority or unknown Gmail state.
  it.each(['provider', 'pending discovery', 'spam', 'linked spam', 'unclassified'])('protects an existing %s sibling during AI propagation', async (state) => {
    seedMirror(established(true));
    const s = await launch();
    const target = h.accounts[1].storage;
    const messageId = '<propagated-message@test>';
    const sibling = mail('propagation-target', 'Target copy');
    sibling.messageId = messageId;
    sibling.serverCategories = state === 'provider' ? ['promotions'] : null;
    sibling.gmailCategoriesPending = state === 'pending discovery';
    sibling.tags = state === 'provider' ? '|INBOX|promotions|' : state === 'spam' ? '|INBOX|spam|' : '|INBOX|';
    if (state === 'linked spam') {
      await target.syncFolders([folder(Math.floor(Date.now() / 1000)), { ...folder(Math.floor(Date.now() / 1000)), id: 'linked-junk', name: 'Correo no deseado', path: '[Gmail]/Correo no deseado', specialUse: '\\Junk' }]);
      sibling.tags = '|INBOX|[Gmail]/Correo no deseado|spam|'; sibling.spamUserVerdict = 'ham';
    }
    await target.insertEmail(sibling);
    target.db.prepare("UPDATE emails SET extraction_status = 'done', agent_status = 'done' WHERE id = ?").run(sibling.id);
    const originalProvider = h.provider;
    const provider = vi.spyOn(h, 'provider').mockImplementationOnce(async (url, init) => {
      const response = await originalProvider(url, init);
      const payload = await response.json();
      const verdict = JSON.parse(payload.choices[0].message.content);
      for (const result of verdict) result.categories = ['invoice'];
      payload.choices[0].message.content = JSON.stringify(verdict);
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    try {
      await put(s, 'acct-a', 'propagation-source', undefined, undefined, messageId);
      await until(decided([['acct-a', 'propagation-source']]), 'the source AI verdict to save');
      expect(h.sent).toHaveLength(1);
      expect(row('acct-a', 'propagation-source').ai_categories).toBe('|invoice|');
      const current = await target.getEmail(sibling.id);
      if (state === 'unclassified') {
        expect(current.tags).toContain('|invoice|');
        expect(row('acct-b', sibling.id).ai_categories).toBe('|invoice|');
      } else {
        expect(current.tags).toBe(sibling.tags);
        expect(row('acct-b', sibling.id).ai_categories).toBeNull();
      }
    } finally { provider.mockRestore(); }
  });
});

describe('AI Assist on again: sorting resumes', () => {
  // Breaks: turning AI Assist back on does not bring sorting back, in one
  // account or in all of them.
  it('sends new mail from every account once it is switched back on', async () => {
    seedMirror(established(false));
    const s = await launch();
    await deliver(s, 'acct-a', 'a-while-off', 'event');
    await until(decided([['acct-a', 'a-while-off']]), 'the email that arrived while off');
    expect(h.sent).toEqual([]);

    await s.ipc('agent:setEnabled', true);
    const aEvent = await deliver(s, 'acct-a', 'a-after', 'event');
    const bEvent = await deliver(s, 'acct-b', 'b-after', 'event');
    const bPoll = await deliver(s, 'acct-b', 'b-after-poll', 'poll');
    await pollTick();
    await until(() => [aEvent, bEvent, bPoll].every(wasSent), 'each new email to reach the provider');
    await until(decided([['acct-a', 'a-after'], ['acct-b', 'b-after'], ['acct-b', 'b-after-poll']]), 'the pipeline to finish');

    // What is sent is what the policy lists: sender, recipient, subject, body.
    const prompt = sentSubjects().find((p) => p.includes(aEvent))!;
    expect(prompt).toContain('sender@example.test');
    expect(prompt).toContain(ME);
    expect(prompt).toContain(`Private body text of ${aEvent}`);
    expect(mirror().enabled).toBe(true);
  });
});

describe('AI Assist across a restart', () => {
  // Breaks: a restart forgets "off" and the pipeline sends new mail at launch,
  // before the renderer has re-sent the user's settings.
  it('stays off after a restart', async () => {
    seedMirror(established(true));
    const first = await launch();
    await first.ipc('agent:setEnabled', false);
    quit();

    const s = await launch();
    const mails: Array<[string, string]> = [['acct-a', 'a-event'], ['acct-b', 'b-poll']];
    await deliver(s, 'acct-a', 'a-event', 'event');
    await deliver(s, 'acct-b', 'b-poll', 'poll');
    await pollTick();
    await until(decided(mails), 'the pipeline to finish with both emails');
    expect(h.sent).toEqual([]);
  });

  // Breaks: a restart forgets "on" — the control that proves the test above
  // could have seen a request.
  it('stays on after a restart', async () => {
    seedMirror(established(false));
    const first = await launch();
    await first.ipc('agent:setEnabled', true);
    quit();

    const s = await launch();
    const subject = await deliver(s, 'acct-b', 'b-event', 'event');
    await until(() => wasSent(subject), 'the new email to reach the provider');
    await until(decided([['acct-b', 'b-event']]), 'the pipeline to finish');
  });
});

describe('an unreadable stored AI Assist switch fails closed', () => {
  // Each one is a mirror that did not survive storage intact. Reading any of
  // them as "on" sends the user's mail on a switch nobody can see the state of.
  it.each([
    ['broken JSON', '{"enabled":tru'],
    ['null', 'null'],
    ['an array', '[true]'],
    ['enabled as the string "true"', '{"enabled":"true"}'],
    ['enabled as the string "false"', '{"enabled":"false"}'],
    ['enabled as a number', '{"enabled":1}'],
  ])('%s: nothing is sent at launch', async (_label, text) => {
    seedMirror(text);
    const s = await launch();
    const mails: Array<[string, string]> = [['acct-a', 'a-event'], ['acct-b', 'b-poll']];
    await deliver(s, 'acct-a', 'a-event', 'event');
    await deliver(s, 'acct-b', 'b-poll', 'poll');
    await pollTick();
    await until(decided(mails), 'the pipeline to finish with both emails');
    expect(h.sent).toEqual([]);
  });
});

describe('the poll’s per-email line (CASA L-7)', () => {
  /** Run one poll-delivered email through AI sorting at `level`, collecting every console line. */
  async function pollOneAt(level: 'info' | 'trace'): Promise<string[]> {
    seedMirror(established(true));
    const s = await launch();
    const lines: string[] = [];
    const record = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
    const spies = (['log', 'debug', 'info', 'warn'] as const).map((m) => vi.spyOn(console, m).mockImplementation(record));
    s.core.setLogLevel(level);
    try {
      const subject = await deliver(s, 'acct-a', 'a-poll', 'poll');
      // Extraction already done (e.g. before a restart), so the poll reaches
      // it in phase 2 — the per-email agent pass this line belongs to.
      h.accounts[0].storage.getRepositories().agent.markExtractionDone('a-poll');
      await pollTick();
      await until(() => wasSent(subject), 'the polled email to reach the provider');
      await until(decided([['acct-a', 'a-poll']]), 'the pipeline to finish');
    } finally {
      s.core.setLogLevel('warn');
      for (const spy of spies) spy.mockRestore();
    }
    return lines.filter((l) => l.includes('P2 start'));
  }

  // Breaks if the 30s poll goes back to an INFO line per email naming its
  // sender: a hot-path per-item log (one per email on every catch-up) that
  // wrote each correspondent's address into a release app.log.
  it('writes no per-email sender line at INFO', async () => {
    expect(await pollOneAt('info')).toEqual([]);
  });

  // Breaks if the line is lost entirely rather than moved to TRACE — and
  // proves the INFO test above really exercised the poll's phase-2 path.
  // Changed deliberately (log privacy): the TRACE line named the sender
  // (`from=sender@example.test`); it now names the email's id only, since a
  // user can switch TRACE on and then attach the log to a bug report.
  it('still writes it at TRACE, for debugging, without the sender', async () => {
    const lines = await pollOneAt('trace');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('[TRACE]');
    expect(lines[0]).toContain('P2 start: a-poll');
    expect(lines[0]).not.toContain('sender@example.test');
  });
});

// CLAUDE.md, Logging: the owner's address is not log text. Breaks: the startup
// line (`userEmail="<address>"`) or the line of the daily learning run (which
// replaced the post-sync backfill) writes it to app.log again, at INFO.
describe('the pipeline does not log the user\'s address', () => {
  it('says only whether it is known, at startup and when it learns from stored mail', async () => {
    seedMirror(established(true));
    let logs: ReturnType<typeof captureLogs> | null = null;
    try {
      await launch((core) => { logs = captureLogs(core, { level: 'trace' }); });
      const s = running!;
      await deliver(s, 'acct-a', 'a-learn', 'poll');
      // The learning run starts a minute after the pipeline, and rests in between.
      await vi.advanceTimersByTimeAsync(70_000);
      await until(() => logs!.containing('Learned from stored mail').length > 0, 'the learning run');
      const captured = logs!;
      expect(captured.containing('[Pipeline] Initialized')).toEqual([expect.stringContaining('userEmail=known')]);
      expect(captured.containing(ME)).toEqual([]);
      expect(captured.containing('@example.test')).toEqual([]);
    } finally {
      (logs as ReturnType<typeof captureLogs> | null)?.stop();
    }
  });
});

// Breaks: an account that was added after the settings were read has no address
// in the pipeline, so its drafts have no From until it reconnects.
describe('the address the pipeline drafts as', () => {
  it('is looked up when the settings did not have it, and otherwise kept', async () => {
    seedMirror(established(false));
    const { svc } = await launch();
    svc.initializeUnifiedPipeline({ userEmail: 'other@example.test' });
    expect(svc.getPipelineUserEmail()).toBe('other@example.test');
    svc.initializeUnifiedPipeline({ userEmail: '' });
    expect(svc.getPipelineUserEmail()).toBe(ME);
  });
});

describe('the per-email P2 lines name no category', () => {
  // Breaks: '[Pipeline:P2] ✓ <id> … cats=[<slugs>]' and the linked-account
  // reuse line ('… no AI call: [<slugs>]') go back to writing category slugs
  // at INFO for every categorized email. A custom category's slug is made from
  // the name the user typed ("Sentinel Payslip Jane" -> sentinel_payslip_jane),
  // so it reached a release app.log on every message sorted into it. The
  // capture runs at DEBUG, the release default (TRACE is the opt-in level).
  it('logs how many categories an email got, for an AI verdict and a linked-account reuse', async () => {
    const SLUG = 'sentinel_payslip_jane';
    for (const a of h.accounts) {
      a.storage.upsertCategoryDefinition({ slug: SLUG, name: 'Sentinel Payslip Jane', prompt: 'payslips', isSystem: false, isEnabled: true });
    }
    seedMirror(established(true));
    const s = await launch();
    const originalProvider = h.provider;
    const provider = vi.spyOn(h, 'provider').mockImplementation(async (url, init) => {
      const response = await originalProvider(url, init);
      const payload = await response.json();
      const verdict = JSON.parse(payload.choices[0].message.content);
      for (const result of verdict) result.categories = [SLUG];
      payload.choices[0].message.content = JSON.stringify(verdict);
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const logs = captureLogs({ setLogSink: s.core.setLogSink, setLogLevel: s.core.setLogLevel, getLogLevel: s.core.getLogLevel }, { level: 'debug' });
    /** The same message delivered to one account (dual delivery shares the Message-ID). */
    const arrive = async (accountId: string, id: string) => {
      const email = mail(id, `Subject of ${id}`);
      email.messageId = '<dual-delivered@example.test>';
      await h.accounts.find((a) => a.id === accountId)!.storage.insertEmail(email);
      s.core.getEventBus().emit(s.core.createEvent.emailSynced(email, 'INBOX', true));
    };
    try {
      await arrive('acct-a', 'custom-a');
      await until(decided([['acct-a', 'custom-a']]), 'the AI verdict to save');
      await arrive('acct-b', 'custom-b');
      await until(decided([['acct-b', 'custom-b']]), 'the linked copy to reuse it');
    } finally {
      logs.stop();
      provider.mockRestore();
    }

    // The custom slug really was the verdict, and the second copy reused it
    // without a second AI call: the lines below are about that slug.
    expect(row('acct-a', 'custom-a').ai_categories).toBe(`|${SLUG}|`);
    expect(h.sent).toHaveLength(1);
    expect(logs.lines.filter((line) => line.toLowerCase().includes('sentinel'))).toEqual([]);
    expect(logs.containing('[Pipeline:P2] ✓ custom-a ')).toEqual([expect.stringMatching(/ cats=1 action=/)]);
    expect(logs.containing('custom-b reusing categories from a linked account')).toEqual([
      expect.stringMatching(/\(same Message-ID\) — no AI call: cats=1$/),
    ]);
    expect(logs.containing('[Pipeline:P2] ✓ custom-b ')).toEqual([expect.stringMatching(/ cats=1 action=/)]);
  });
});

describe('a filter with "Skip AI checks" keeps matching mail from the AI', () => {
  const SENDER = 'noreply@deals.example.test';
  /** New mail from SENDER (the harness's default sender is someone else). */
  async function deliverFrom(s: Session, accountId: string, id: string, via: 'event' | 'poll'): Promise<string> {
    const storage = h.accounts.find((a) => a.id === accountId)!.storage;
    const email = mail(id, `Subject of ${id}`);
    email.fromAddress = SENDER;
    await storage.insertEmail(email);
    if (via === 'event') {
      s.core.getEventBus().emit(s.core.createEvent.emailSynced(email, 'INBOX', true));
      s.core.getEventBus().emit(s.core.createEvent.emailBodyReady(id));
    }
    return email.subject!;
  }
  const skipFilter = (accountId: string, extra: Partial<{ enabled: boolean; actions: Array<{ type: string; value?: string }> }> = {}) =>
    h.accounts.find((a) => a.id === accountId)!.storage.createFilterRule({
      name: 'Deals', matchType: 'all', conditions: [{ field: 'from', operator: 'contains', value: SENDER }],
      actions: [{ type: 'skipAI' }], ...extra,
    });

  // Breaks: matching mail still reaches the AI provider (by the real-time
  // trigger or the poll), or is left pending and sent on a later pass; or mail
  // the filter does not match stops being sorted.
  it('never sends matching mail, marks it handled, and still sorts the rest', async () => {
    seedMirror(established(true));
    await skipFilter('acct-a');
    const s = await launch();
    const event = await deliverFrom(s, 'acct-a', 'deal-event', 'event');
    const polled = await deliverFrom(s, 'acct-a', 'deal-poll', 'poll');
    const other = await deliver(s, 'acct-a', 'ordinary', 'event');
    await pollTick();
    await until(decided([['acct-a', 'deal-event'], ['acct-a', 'deal-poll'], ['acct-a', 'ordinary']]), 'all three to be decided');
    await until(() => wasSent(other), 'the unfiltered email to be sorted');
    await pollTick();
    expect(wasSent(event)).toBe(false);
    expect(wasSent(polled)).toBe(false);
    expect(row('acct-a', 'deal-event').ai_categories).toBeNull();
    expect(row('acct-a', 'deal-poll').ai_categories).toBeNull();
  });

  // Breaks: one account's filter keeps another account's mail from the AI.
  it('applies only in the account that has the filter', async () => {
    seedMirror(established(true));
    await skipFilter('acct-a');
    const s = await launch();
    const inB = await deliverFrom(s, 'acct-b', 'deal-in-b', 'event');
    await until(() => wasSent(inB), 'the other account\'s mail to be sorted');
  });

  // Breaks: a turned-off filter, or a filter without the option, still keeps
  // mail from the AI.
  it.each([
    ['turned off', { enabled: false }],
    ['without the option', { actions: [{ type: 'applyLabel', value: 'Deals' }] }],
  ] as const)('does nothing when the filter is %s', async (_name, extra) => {
    seedMirror(established(true));
    await skipFilter('acct-a', extra as never);
    const s = await launch();
    const subject = await deliverFrom(s, 'acct-a', 'deal', 'event');
    await until(() => wasSent(subject), 'the email to be sorted');
  });

  // Breaks: an unreadable filter table is read as "no filters" and the mail is
  // sent, or as "skip" and the mail is marked handled for good.
  it('leaves mail pending while the filters cannot be read, and decides once they can', async () => {
    seedMirror(established(true));
    const storage = h.accounts[0].storage;
    const read = vi.spyOn(storage, 'getEnabledFilterRules').mockRejectedValue(Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' }));
    const s = await launch();
    const subject = await deliverFrom(s, 'acct-a', 'deal', 'event');
    await until(() => read.mock.calls.length > 0, 'the filters to be asked');
    await pollTick();
    expect(wasSent(subject)).toBe(false);
    expect(row('acct-a', 'deal').agent_status).toBe('pending');
    read.mockRestore();
    await pollTick();
    await until(() => wasSent(subject), 'the email to be sorted once the filters read');
  });

  // Breaks: the AI's verdict on a copy in another account (the same message
  // delivered twice) is copied onto this account's filtered copy.
  it('keeps a linked account\'s AI verdict off the filtered copy', async () => {
    seedMirror(established(true));
    await skipFilter('acct-b');
    const s = await launch();
    const dual = async (accountId: string, id: string) => {
      const email = mail(id, `Subject of ${id}`);
      email.fromAddress = SENDER;
      email.messageId = '<dual-deal@example.test>';
      await h.accounts.find((a) => a.id === accountId)!.storage.insertEmail(email);
      return email;
    };
    const copyB = await dual('acct-b', 'dual-b');
    const copyA = await dual('acct-a', 'dual-a');
    const provider = vi.spyOn(h, 'provider').mockImplementation(async (_url: string, init?: RequestInit) => {
      const prompt = (JSON.parse(String(init?.body ?? '{}')).messages ?? []).map((m: { content: string }) => m.content).join('\n');
      h.sent.push({ url: _url, prompt });
      const content = JSON.stringify([{ emailId: copyA.id, categories: ['promotions'], is_spam: false, confidence: 0.9, reasoning: 'test' }]);
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    try {
      s.core.getEventBus().emit(s.core.createEvent.emailSynced(copyA, 'INBOX', true));
      await until(decided([['acct-a', copyA.id]]), 'the first copy to be sorted');
      await until(() => row('acct-a', copyA.id).ai_categories !== null, 'its verdict to be saved');
      s.core.getEventBus().emit(s.core.createEvent.emailSynced(copyB, 'INBOX', true));
      await until(decided([['acct-b', copyB.id]]), 'the filtered copy to be decided');
    } finally {
      provider.mockRestore();
    }
    expect(row('acct-b', copyB.id).ai_categories).toBeNull();
    expect((await h.accounts[1].storage.getEmail(copyB.id)).tags).not.toContain('promotions');
  });
});

describe('sorting one email does not read the whole mailbox', () => {
  // Breaks: the 1.5.4 freeze is back. After every AI verdict the main process
  // re-read the whole mailbox (twice per category) to learn the user's habits, and
  // every window stood still for up to a second. Counts statements, not time.
  it('learns the habit for the verdict\'s category from the index, and still acts on it', async () => {
    // The change itself (server queue, protections) is pipeline-truth.test.ts; here only what it was learned from.
    seedMirror(JSON.stringify({ enabled: true, autoRead: true, autoReadChosen: true, testMode: true, backfillRequeuedAccounts: h.accounts.map((a) => a.id) }));
    const storage = h.accounts[0].storage;
    // The user always archives promotions unopened, and always replies to social mail.
    for (const [category, action] of [['promotions', 'archive'], ['social', 'reply']]) {
      for (let i = 0; i < 6; i++) {
        const past = mail(`past-${category}-${i}`, `Past ${category} ${i}`);
        past.tags = `|INBOX|${category}|`;
        await storage.insertEmailBatch([past]);
        await storage.getRepositories().agent.logAction({
          id: `act-${category}-${i}`, emailId: past.id, threadId: null, actionType: action, actionValue: null, source: 'user',
          senderAddress: past.fromAddress, timestamp: past.date, createdAt: past.date,
        });
      }
    }
    const provider = vi.spyOn(h, 'provider').mockImplementation(async () => new Response(JSON.stringify({ choices: [{ message: {
      content: JSON.stringify([{ emailId: 'fresh', categories: ['promotions'], is_spam: false, confidence: 0.9, reasoning: 'test' }]),
    } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const s = await launch();
    const prepare = vi.spyOn(storage.db, 'prepare');
    let statements: string[];
    try {
      await deliver(s, 'acct-a', 'fresh', 'event');
      await until(() => row('acct-a', 'fresh').ai_categories !== null, 'the verdict to be saved');
    } finally {
      statements = prepare.mock.calls.map(([sql]) => String(sql));
      prepare.mockRestore();
      provider.mockRestore();
    }

    // Learning reads the action log by category: through the tag index, or (up to
    // 1.5.4) by matching the tag string of every email.
    const habits = statements.filter((sql) => /\buser_action_log\b/.test(sql) && (/\bemail_tags\b/.test(sql) || sql.includes("'|' || ? || '|'")));
    expect(habits).toHaveLength(1);
    expect(habits[0]).not.toMatch(/\bemails\b/);
    // The habit still drives the automatic action, for this category and not the other.
    expect((await storage.getEmail('fresh')).tags).toBe('|INBOX|promotions|read|');
  });
});

// The window's switch for labels on the mail server, over the calls Settings makes.
describe('labels on the mail server, as Settings switches them', () => {
  // Breaks if every push of the settings (one per start, one per change of any AI
  // setting) sets the label pass off again or writes to the log, or if "Remove
  // labels" comes back as a bare error.
  it('looks at the existing labels once when turned on, and says what a removal did', async () => {
    const migrate = vi.fn(async () => {});
    const engine = {
      isConnected: () => true,
      operationQueue: {
        isGmailCapable: () => false,
        migrateOldCategoryLabels: migrate,
        removeSarvInboxLabels: async () => ({ kind: 'keyword', removed: 0, movedToInbox: 0, kept: [] }),
      },
    };
    h.accounts[0].engine = engine;
    const s = await launch();
    const logs = captureLogs({ setLogSink: s.core.setLogSink, setLogLevel: s.core.setLogLevel, getLogLevel: s.core.getLogLevel });
    await s.ipc('pipeline:setCategoryLabels', { enabled: false, folderMode: 'copy' });
    await s.ipc('pipeline:setCategoryLabels', { enabled: true, folderMode: 'copy' });
    await until(() => migrate.mock.calls.length > 0, 'the label pass');
    await s.ipc('pipeline:setCategoryLabels', { enabled: true, folderMode: 'copy' });
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(migrate).toHaveBeenCalledTimes(1);
    await s.ipc('pipeline:setCategoryLabels', { enabled: true, folderMode: 'move' });
    expect(migrate).toHaveBeenCalledTimes(1);
    logs.stop();
    expect(logs.containing('category-label mirroring').map((line) => line.split('mirroring: ')[1]))
      .toEqual(['on (folders=copy)', 'on (folders=move)']);

    await expect(s.ipc('pipeline:removeCategoryLabels')).resolves.toMatchObject({ success: true, data: { accounts: 1, removed: 0, kept: [] } });
    // A window that sends nothing means "off", never "on".
    await expect(s.ipc('pipeline:setCategoryLabels', undefined)).resolves.toEqual({ success: true });
    await expect(s.ipc('pipeline:syncCategoryLabels', 5)).resolves.toMatchObject({ success: true });
    expect(migrate).toHaveBeenCalledTimes(2); // the sync the user asked for by hand
  });
});
