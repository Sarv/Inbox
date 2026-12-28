/**
 * The REAL background AI pipeline end to end, for a test: the real pipeline service
 * and agent IPC handlers, two real account databases, and nothing else. The AI
 * provider's network, the operation queue's engine, SMTP and the notification popup
 * are recorders.
 *
 * A test file registers the mocks (vi.mock is hoisted per file, so it cannot live
 * here) and then uses `h` and the functions below:
 *
 *   vi.mock('electron', async () => (await import('../../../helpers/pipeline-harness')).mocks.electron());
 *   vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
 *   vi.mock('../../../../electron/shared', async () => (await import('../../../helpers/pipeline-harness')).mocks.shared());
 *   … one line per key of `mocks`.
 *
 * The state lives on globalThis: `launch` resets the module registry to start a "new
 * process", and a mock factory that runs after it must still see the same recorders.
 */
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import type { EmailRecord, FolderRecord } from '@sarvinbox/core';
import { SQLiteStorage } from '@sarvinbox/storage-node';
import { vi, type Mock } from 'vitest';

import * as fakeCoreDb from '../../electron/services/__testing__/fake-core-db';

/** What the model says about one email; everything unset is the harmless answer. */
export interface Verdict {
  categories?: string[];
  is_spam?: boolean;
  confidence?: number;
  should_auto_draft?: boolean;
}

export interface HarnessAccount {
  id: string;
  email: string;
  name: string;
  /** Its send-as addresses; null: they cannot be read. */
  sendAs?: string[] | null;
  storage: any;
  engine: any;
  /** Every server change this account's queue was asked for, as `op:folder:uid`. */
  serverOps: string[];
}

interface HarnessState {
  userData: string;
  handlers: Map<string, (...args: any[]) => any>;
  accounts: HarnessAccount[];
  /** The account the window shows. */
  active: string;
  /** Every request that reached the AI provider, with its full prompt text. */
  sent: string[];
  /** The model's verdict per email id. */
  verdicts: Map<string, Verdict>;
  /** The model's answer to a reply-drafting call (plan, draft). */
  replyAnswer: string;
  /** Answer the next requests with this HTTP status, or let them fail with this error, until cleared. */
  failWith: { status: number; body?: string } | Error | null;
  /** The computer is asleep (between a suspend and the next real wake). */
  suspended: boolean;
  /** The provider is used through a sign-in, whose token renewal fails with `fails`. */
  signIn: { fails: Error | null } | null;
  /** The provider has a fault on these emails only. */
  failFor: Set<string>;
  /** Runs inside each request, before it is answered. */
  onRequest: (() => void | Promise<void>) | null;
  /** The account list cannot be read. */
  registryUnreadable: boolean;
  provider: { type: string; apiKey: string; model: string; baseUrl: string } | null;
  window: Array<{ channel: string; payload: any }>;
  notify: Mock<(...args: any[]) => any>;
  saveDraft: Mock<(...args: any[]) => any>;
  sendMail: Mock<(...args: any[]) => any>;
  smtpConnected: boolean;
}

const holder = globalThis as unknown as { __pipelineHarness?: HarnessState };
process.env.SARV_LOG_LEVEL ??= 'warn';

export const h: HarnessState = holder.__pipelineHarness ??= {
  userData: '', handlers: new Map(), accounts: [], active: 'acct-a', sent: [], verdicts: new Map(), replyAnswer: '{}',
  failWith: null, suspended: false, signIn: null, failFor: new Set(), onRequest: null, registryUnreadable: false, provider: null, window: [], notify: vi.fn(), saveDraft: vi.fn(), sendMail: vi.fn(), smtpConnected: true,
};

/**
 * How Electron's `net.fetch`, which main's provider calls go through, fails offline: a
 * plain Error with Chromium's name for it and no `code`. Never undici's "fetch failed".
 */
export const netError = (name: string): Error => new Error(`net::${name}`);

const PROVIDER = { type: 'openai', apiKey: 'test-key', model: 'test-model', baseUrl: 'https://provider.test/v1' };
const account = (id: string | null | undefined) => h.accounts.find((a) => a.id === id);
const holds = (storage: any, emailId: string) => !!storage?.db?.prepare('SELECT 1 FROM emails WHERE id = ?').get(emailId);

async function answer(_url: string, init?: RequestInit): Promise<Response> {
  const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content: string }> };
  const prompt = (body.messages ?? []).map((m) => m.content).join('\n');
  h.sent.push(prompt);
  await h.onRequest?.();
  if ([...h.failFor].some((id) => prompt.includes(`Subject of ${id}`))) return new Response('{}', { status: 503 });
  if (h.failWith instanceof Error) throw h.failWith;
  if (h.failWith) return new Response(h.failWith.body ?? '{"error":{"message":"refused"}}', { status: h.failWith.status });
  const ids = [...prompt.matchAll(/\(ID: ([^)]+)\)/g)].map((m) => m[1]!);
  const content = ids.length === 0 ? h.replyAnswer : JSON.stringify(ids.map((emailId) => ({
    emailId, categories: [], is_spam: false, confidence: 0.9, reasoning: 'test', ...h.verdicts.get(emailId),
  })));
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

type MockName = 'electron' | 'shared' | 'netFetch' | 'aiConfigStore' | 'draftHandlers' | 'smtpHandlers' | 'accountsRegistry'
  | 'accountsRuntime' | 'backlogCap' | 'gmailLabels' | 'notifications' | 'oauth' | 'oauthStore';

/** The factory of each mock a test file registers. */
export const mocks: Record<MockName, () => Record<string, any>> = {
  electron: () => ({
    app: { getPath: () => h.userData, getName: () => 'Sarv Inbox Test', isPackaged: false },
    ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => { h.handlers.set(name, fn); }, on: () => {}, removeHandler: () => {} },
  }),
  shared: () => ({
    getStorage: () => account(h.active)?.storage ?? null,
    requireStorage: () => account(h.active)?.storage,
    getAllAccountRuntimes: () => new Map(h.accounts.map((a) => [a.id, { storage: a.storage, syncEngine: a.engine }])),
    getAccountRuntime: (id: string) => { const a = account(id); return a ? { storage: a.storage, syncEngine: a.engine } : undefined; },
    getStorageFor: (id: string) => account(id)?.storage ?? null,
    getCurrentAccountId: () => h.active,
    getSyncEngine: () => account(h.active)?.engine ?? null,
    getSyncEngineFor: (id: string) => account(id)?.engine ?? null,
    getSyncEngineForStorage: (storage: any) => h.accounts.find((a) => a.storage === storage)?.engine ?? null,
    getAccountIdForStorage: (storage: any) => h.accounts.find((a) => a.storage === storage)?.id ?? null,
    getMainWindow: () => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (channel: string, payload: any) => { h.window.push({ channel, payload }); } } }),
    getSmtpClient: () => ({ isConnected: () => h.smtpConnected }),
    getSmtpClientFor: () => ({ isConnected: () => h.smtpConnected }),
    getSystemSuspended: () => h.suspended,
    getAICategorizationService: () => null,
    findStorageForEmail: (emailId: string, hint?: string) => {
      if (hint && holds(account(hint)?.storage, emailId)) return account(hint)!.storage;
      return h.accounts.find((a) => holds(a.storage, emailId))?.storage ?? null;
    },
  }),
  netFetch: () => ({ chromiumFetch: (url: string, init?: RequestInit) => answer(url, init) }),
  aiConfigStore: () => ({
    savePipelineAIConfig: vi.fn(async (config: any) => { h.provider = config; }),
    loadPipelineAIConfigSync: () => h.provider,
    clearPipelineAIConfig: vi.fn(async () => { h.provider = null; }),
  }),
  draftHandlers: () => ({ newDraftMessageId: () => '<draft@example.test>', saveDraftToIMAP: (...args: any[]) => h.saveDraft(...args) }),
  smtpHandlers: () => ({ sendEmailFromMain: (...args: any[]) => h.sendMail(...args), appendSentCopy: vi.fn() }),
  accountsRegistry: () => {
    const identity = (storage: any) => {
      const own = h.accounts.find((a) => a.storage === storage) ?? account(h.active);
      return { email: own?.email ?? '', name: own?.name ?? '', aliases: h.accounts.flatMap((a) => [a.email, ...(a.sendAs ?? [])]), sendAs: own?.sendAs };
    };
    return {
      readRegistryAccounts: () => h.accounts.map(({ id, email, name }) => ({ id, email, name })),
      listRegistryAccounts: () => h.accounts.map(({ id, email, name }) => ({ id, email, name })),
      registryAccountEmail: (id: string) => account(id)?.email ?? null,
      resolveAccountEmail: (id?: string) => (account(id) ?? account(h.active))?.email ?? '',
      resolveAccountIdentity: identity,
      readOwnAddresses: () => {
        if (h.registryUnreadable) throw new Error('registry unreadable');
        return new Set(h.accounts.map((a) => a.email));
      },
      isRegisteredAccountId: (id: string) => !!account(id),
    };
  },
  accountsRuntime: () => ({ ensureAccountRuntime: vi.fn() }),
  backlogCap: () => ({ getAutoBacklogCap: () => 500 }),
  gmailLabels: () => ({ ensureGmailLabelColor: vi.fn(), renameGmailLabel: vi.fn(), deleteGmailLabelsUnder: vi.fn() }),
  notifications: () => ({ notifyNewMail: (...args: any[]) => h.notify(...args) }),
  oauth: () => ({
    attachOAuthBearer: (c: object) => (h.signIn
      ? { ...c, resolveBearer: async () => { if (h.signIn?.fails) throw h.signIn.fails; return 'test-token'; } }
      : c),
    getValidAccessToken: vi.fn(),
  }),
  oauthStore: () => ({ getAccount: vi.fn(async () => null), listAccounts: vi.fn(async () => []) }),
};

export type Service = typeof import('../../electron/services/unified-pipeline-service');
export type Core = typeof import('@sarvinbox/core');
export interface Session {
  svc: Service;
  core: Core;
  /** Invoke a main-process IPC handler the way the renderer does. */
  ipc: (channel: string, ...args: unknown[]) => Promise<any>;
}

const FOLDERS: Array<[string, string, string | null]> = [
  ['f-inbox', 'INBOX', '\\Inbox'], ['f-archive', 'Archive', '\\Archive'], ['f-trash', 'Trash', '\\Trash'],
  ['f-junk', 'Junk', '\\Junk'], ['f-sent', 'Sent', '\\Sent'], ['f-drafts', 'Drafts', '\\Drafts'],
];

function folders(): FolderRecord[] {
  const now = Math.floor(Date.now() / 1000);
  return FOLDERS.map(([id, path, specialUse]) => ({
    id, name: path, path, parentId: null, uidValidity: 1, lastSyncUid: null, lastSyncTime: null, totalCount: 0, unreadCount: 0,
    specialUse, subscribed: true, createdAt: now, updatedAt: now,
  } as FolderRecord));
}

let nextUid = 0;
/** One email as sync stores it, addressed to `to`. */
export function mail(id: string, to: string, over: Partial<EmailRecord> = {}): EmailRecord {
  const uid = ++nextUid;
  const now = Math.floor(Date.now() / 1000) + uid;
  return {
    id, messageId: `<${id}@example.test>`, threadId: `thread-${id}`, folderId: 'f-inbox', uid, tags: '|INBOX|',
    subject: `Subject of ${id}`, fromAddress: 'sender@example.test', fromName: 'Sender', toAddress: to, toNames: null,
    ccAddress: null, ccNames: null, bccAddress: null, bccNames: null, replyTo: null, date: now, receivedDate: now,
    cleanBody: `Private body text of ${id}`, rawBody: `<p>Private body text of ${id}</p>`, contentType: 'html',
    contentHash: `hash-${id}`, inReplyTo: null, references: null, priority: null, hasAttachments: false,
    attachmentCount: 0, attachmentNames: null, attachmentSizes: null, hasEmbedding: false,
    embeddingLastGenerated: null, createdAt: now, updatedAt: now, autoReply: false, ...over,
  } as EmailRecord;
}

const MIRROR_KEY = 'agent-config';
/** Main's own copy of the agent settings, as an earlier session left it. */
export function seedConfig(config: Record<string, unknown>): void {
  fakeCoreDb.state.blobs.set(MIRROR_KEY, Buffer.from(JSON.stringify({ backfillRequeuedAccounts: h.accounts.map((a) => a.id), ...config }), 'utf8'));
}

let running: Session | null = null;

/** Start the main process: fresh module state, the launch config built as main.ts builds it. */
export async function launch(): Promise<Session> {
  vi.resetModules();
  h.handlers.clear();
  const store = await import('../../electron/services/agent-config-store');
  const { bootPipelineConfig } = await import('../../electron/services/pipeline-init-config');
  const svc = await import('../../electron/services/unified-pipeline-service');
  const { registerAgentHandlers } = await import('../../electron/ipc/agent-handlers');
  const core = await import('@sarvinbox/core');
  svc.initializeUnifiedPipeline(bootPipelineConfig(store.loadAgentConfig(), account(h.active)!.email));
  registerAgentHandlers();
  running = {
    svc, core,
    ipc: async (channel, ...args) => {
      const handler = h.handlers.get(channel);
      if (!handler) throw new Error(`no IPC handler registered for ${channel}`);
      return handler({}, ...args);
    },
  };
  return running;
}

export function quit(): void {
  running?.svc.stopUnifiedPipeline();
  running = null;
}

export const storageOf = (accountId: string): any => account(accountId)!.storage;

/** New mail lands in an account, with its body, and the real-time trigger fires. */
export async function deliver(s: Session, accountId: string, id: string, over: Partial<EmailRecord> = {}): Promise<void> {
  const own = account(accountId)!;
  await own.storage.insertEmail(mail(id, own.email, over));
  announce(s, id);
}

/** The body-ready event for an email that is already stored. */
export function announce(s: Session, id: string): void {
  s.core.getEventBus().emit(s.core.createEvent.emailBodyReady(id));
}

export const pollTick = async (ms = 30_000): Promise<void> => { await vi.advanceTimersByTimeAsync(ms); };

/** Yield to the real event loop until `cond` holds (the pipeline's work is all promise-driven). */
export async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 3000; i++) {
    if (cond()) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

/** Let everything already in motion finish: for "and nothing more happens". */
export async function settle(turns = 60): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
}

export function row(accountId: string, id: string): any {
  return storageOf(accountId).db.prepare('SELECT * FROM emails WHERE id = ?').get(id);
}

/** The user handled mail of this category the same way before: `count` different emails, one action each. */
export async function seedHabit(accountId: string, category: string, action: string, count: number, over: Partial<EmailRecord> = {}): Promise<void> {
  const own = account(accountId)!;
  for (let i = 0; i < count; i++) {
    const past = mail(`past-${category}-${action}-${i}`, own.email, { folderId: 'f-archive', tags: `|Archive|${category}|`, ...over });
    await own.storage.insertEmailBatch([past]); // as sync does it: the sender becomes known too
    await own.storage.getRepositories().agent.logAction({
      id: `act-${past.id}`, emailId: past.id, threadId: null, actionType: action, actionValue: null, source: 'user',
      senderAddress: past.fromAddress, timestamp: past.date, createdAt: past.date,
    });
  }
}

/** A mail the user sent to `to`, as sync stores it from the Sent folder. */
export async function userWrote(accountId: string, to: string, over: Partial<EmailRecord> = {}): Promise<void> {
  const own = account(accountId)!;
  await own.storage.insertEmailBatch([mail(`sent-${nextUid}`, to, { folderId: 'f-sent', tags: '|Sent|sent|read|', fromAddress: own.email, ...over })]);
}

export const decided = (accountId: string, ...ids: string[]) => () => ids.every((id) => row(accountId, id)?.agent_status === 'done');
export const wasSent = (id: string): boolean => h.sent.some((prompt) => prompt.includes(`Subject of ${id}`));

export async function setUp(): Promise<void> {
  h.userData = mkdtempSync(join(tmpdir(), 'pipeline-harness-'));
  Object.assign(h, { active: 'acct-a', replyAnswer: '{}', failWith: null, suspended: false, signIn: null, onRequest: null, registryUnreadable: false, provider: { ...PROVIDER }, smtpConnected: true });
  h.failFor.clear();
  h.sent.length = 0;
  h.window.length = 0;
  h.verdicts.clear();
  h.notify.mockReset();
  h.saveDraft.mockReset().mockResolvedValue({ success: true });
  h.sendMail.mockReset().mockResolvedValue({ success: true, messageId: '<sent@example.test>' });
  fakeCoreDb.resetFakeCoreDb();
  for (const [id, email, name] of [['acct-a', 'asha@first.test', 'Asha'], ['acct-b', 'ben@second.test', 'Ben']] as const) {
    const storage = new SQLiteStorage({ dbPath: join(h.userData, `${id}.db`), sharedContactsPath: join(h.userData, 'contacts.db'), accountId: id });
    await storage.initialize();
    await storage.syncFolders(folders());
    const serverOps: string[] = [];
    const bulk = (name: string) => async (folder: string, uids: number[]) => { for (const uid of uids) serverOps.push(`${name}:${folder}:${uid}`); return 'queued'; };
    h.accounts.push({
      id, email, name, storage, serverOps,
      engine: {
        isConnected: () => false, fetchUidByMessageId: async () => null,
        bulkMarkAsRead: bulk('read'), bulkMarkAsUnread: bulk('unread'),
        move: async (folder: string, uid: number, to: string) => { serverOps.push(`move:${folder}:${uid}:${to}`); return 'queued'; },
      },
    });
  }
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => answer(url, init));
  // Only the pipeline's own timers are faked, so the 30s poll can be stepped;
  // setImmediate stays real for `until`.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
}

export async function tearDown(): Promise<void> {
  quit();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const a of h.accounts) await a.storage.close();
  h.accounts.length = 0;
  rmSync(h.userData, { recursive: true, force: true });
}

export const coreDb = fakeCoreDb;
