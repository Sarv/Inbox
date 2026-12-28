import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getLogLevel, setLogLevel, setLogSink, type AgentDecision } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: the auto-send gate's "drafter signaled
// fallback" line writes the drafter's reasoning to app.log (info, kept in a
// release). The reasoning is the model's account of the email being answered
// whenever it wrote it; the line now carries a fixed label. Or the gate stops
// holding a salvage body back from SMTP. Real account database, the real
// pipeline with auto-reply on; the LLM is a fake behind the provider's fetch,
// and the Drafts save and the SMTP send are observed, not performed.

const h = vi.hoisted(() => ({
  active: null as unknown,
  /** getStorage() answers from here first (one per call), then `active`. */
  storageQueue: [] as unknown[],
  ids: new Map<unknown, string>(),
  mainWindow: null as unknown,
  /** The core database: the journal of unsent messages is in it. */
  blobs: new Map<string, Buffer>(),
  llmCalls: 0,
  /** Runs inside each fake LLM call — the window in which the world can change. */
  onLlmCall: null as null | ((call: number) => void | Promise<void>),
  saves: [] as Array<{ draft: Record<string, unknown>; messageId: string | undefined }>,
  /** Runs inside the Drafts save, after the local row would exist. */
  onSave: null as null | ((messageId: string | undefined) => void | Promise<void>),
  saveResult: { success: true } as Record<string, unknown>,
  saveError: null as Error | null,
  nextDraftId: '<Agent-Draft-1@Host.Test>',
  /** The drafter's answer (the second LLM call of each draft). */
  draftAnswer: '',
  /** What getSmtpClient() answers: null (not connected) unless a test connects it. */
  smtp: null as unknown,
  /** The user's own addresses, as the account registry answers them. */
  aliases: ['me@me.test'],
  /** Since when answers go out by themselves; null: not known. */
  sendSince: 0 as number | null,
  /** The name the user gave the account. */
  ownName: 'Me',
  /** What the last LLM call was sent. */
  lastPrompt: '',
}));

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../../../../electron/shared', () => ({
  getStorage: () => (h.storageQueue.length > 0 ? h.storageQueue.shift() : h.active),
  getAllAccountRuntimes: () => [],
  getAccountRuntime: () => undefined,
  getSyncEngine: () => null,
  getSyncEngineForStorage: () => null,
  getAccountIdForStorage: (storage: unknown) => h.ids.get(storage) ?? null,
  getMainWindow: () => h.mainWindow,
  getSmtpClient: () => h.smtp,
  findStorageForEmail: () => null,
}));
vi.mock('../../../../electron/ipc/agent-handlers', () => ({ logUserAction: vi.fn() }));
// The Drafts save, observed: the caller's own Message-ID comes in through the
// options argument and goes back out on success, as the real one does.
vi.mock('../../../../electron/ipc/draft-handlers', () => ({
  newDraftMessageId: vi.fn(() => h.nextDraftId),
  saveDraftToIMAP: vi.fn(async (draft: Record<string, unknown>, options?: { messageId?: string }) => {
    h.saves.push({ draft, messageId: options?.messageId });
    if (h.onSave) await h.onSave(options?.messageId);
    if (h.saveError) throw h.saveError;
    return h.saveResult.success ? { ...h.saveResult, messageId: options?.messageId } : h.saveResult;
  }),
}));
vi.mock('../../../../electron/ipc/smtp-handlers', () => ({ sendEmailFromMain: vi.fn(), appendSentCopy: vi.fn() }));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  resolveAccountEmail: () => 'me@me.test',
  resolveAccountIdentity: () => ({ email: 'me@me.test', name: h.ownName, aliases: h.aliases }),
}));
vi.mock('../../../../electron/services/agent-config-store', () => ({ loadAgentConfig: vi.fn(async () => null), autoSendSince: () => h.sendSince }));
vi.mock('../../../../electron/services/ai-backlog-cap', () => ({ getAutoBacklogCap: () => 500 }));
// What the user is writing right now (compose-journal) is one of its blobs.
vi.mock('../../../../electron/services/core-db', () => ({
  getMeta: () => null, setMeta: vi.fn(),
  readBlob: (key: string) => h.blobs.get(key) ?? null,
  writeBlob: (key: string, data: Buffer) => { h.blobs.set(key, data); },
}));
vi.mock('../../../../electron/services/gmail-label-api', () => ({
  ensureGmailLabelColor: vi.fn(), renameGmailLabel: vi.fn(), deleteGmailLabelsUnder: vi.fn(),
}));
// The provider's fetch: every LLM call of the drafter lands here.
vi.mock('../../../../electron/services/net-fetch', () => ({
  chromiumFetch: vi.fn(async (_url: string, init?: { body?: unknown }) => {
    h.llmCalls += 1;
    h.lastPrompt = String(init?.body ?? '');
    if (h.onLlmCall) await h.onLlmCall(h.llmCalls);
    const content = h.llmCalls % 2 === 1
      ? JSON.stringify({ needs_search: false, email_searches: [], web_searches: [], ready_to_draft: true })
      : h.draftAnswer;
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
  }),
}));
vi.mock('../../../../electron/services/notification-service', () => ({ notifyNewMail: vi.fn() }));
vi.mock('../../../../electron/services/oauth-service', () => ({ attachOAuthBearer: vi.fn(), getValidAccessToken: vi.fn() }));
vi.mock('../../../../electron/services/oauth-token-store', () => ({ getAccount: vi.fn(), listAccounts: vi.fn(() => []) }));
vi.mock('../../../../electron/services/pipeline-ai-config-store', () => ({
  savePipelineAIConfig: vi.fn(), loadPipelineAIConfigSync: vi.fn(() => null), clearPipelineAIConfig: vi.fn(),
}));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { logUserAction } from '../../../../electron/ipc/agent-handlers';
import { appendSentCopy, sendEmailFromMain } from '../../../../electron/ipc/smtp-handlers';
import {
  autoDraftReply,
  drafterFallbackLabel,
  getUnifiedPipeline,
  initializeUnifiedPipeline,
  setPipelineUserProfile,
  stopUnifiedPipeline,
  updatePipelineAIConfig,
} from '../../../../electron/services/unified-pipeline-service';
import { openTestAccount, type TestAccount } from '../../../helpers/account-storage';

/** Now: Auto-send answers only mail of the last day (pipeline-truth.test.ts covers the older). */
const T0 = Math.floor(Date.now() / 1000);
const T = 'thread-budget';
const SENTINEL = 'SENTINEL-Acme-invoice-Q204';

updatePipelineAIConfig({ type: 'openai', apiKey: 'test-key', model: 'test-model', baseUrl: 'http://llm.test/v1' } as never);
setPipelineUserProfile({ userEmail: 'me@me.test', userName: 'Me' });

let dir = '';
let account: TestAccount;
let logs: CapturedLogs;

beforeEach(async () => {
  // The pipeline's poll and backfill intervals must not run against a closed
  // database after the test; they are faked and cleared on stop.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  dir = mkdtempSync(join(tmpdir(), 'auto-send-log-'));
  account = await openTestAccount(dir, 'active');
  h.active = account.storage;
  h.storageQueue = [];
  h.ids = new Map<unknown, string>([[account.storage, 'acct-active']]);
  h.llmCalls = 0;
  h.onLlmCall = null;
  h.saves = [];
  h.onSave = null;
  h.saveResult = { success: true };
  h.saveError = null;
  h.smtp = null;
  h.aliases = ['me@me.test'];
  h.sendSince = 0;
  h.blobs.clear();
  vi.mocked(sendEmailFromMain).mockReset();
  initializeUnifiedPipeline({ autoReply: true, autoActThreshold: 0.5, userEmail: 'me@me.test' } as never);
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});

afterEach(async () => {
  logs.stop();
  stopUnifiedPipeline();
  vi.clearAllTimers();
  vi.useRealTimers();
  await account.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A reply-worthy email (from a known sender unless `over` says otherwise), addressed to the user, with its pending reply decision. */
async function replyWorthy(
  id: string,
  over: { date?: number; autoReply?: boolean | null; tags?: string; fromAddress?: string; replyTo?: string; confidence?: number; proposedAction?: 'reply' | 'reply_all'; toAddress?: string; ccAddress?: string; stranger?: boolean } = {},
): Promise<void> {
  const fromAddress = over.fromAddress ?? 'boss@company.test';
  await account.add(T, {
    id, date: over.date ?? T0, subject: 'Budget', fromAddress, ...(over.tags ? { tags: over.tags } : {}), fromName: 'Boss', toAddress: over.toAddress ?? 'me@me.test',
    ...(over.ccAddress ? { ccAddress: over.ccAddress } : {}),
    ...(over.replyTo ? { replyTo: over.replyTo } : {}),
    rawBody: '<p>Me, can you approve the budget?</p>', cleanBody: 'Me, can you approve the budget?',
    // Its headers were read when it came, and say that a person wrote it.
    autoReply: over.autoReply === undefined ? false : over.autoReply,
  });
  // The user wrote to these people before: an answer goes out by itself only then.
  const people = over.stranger ? [] : [fromAddress, ...`${over.toAddress ?? ''},${over.ccAddress ?? ''}`.split(',').map((address) => address.trim()).filter(Boolean)];
  people.forEach((address, index) => {
    account.run(`INSERT OR IGNORE INTO sender_stats (id, email, domain, sent_to_count, first_seen, created_at, updated_at) VALUES (?, ?, 'known.example', 1, ?, ?, ?)`,
      `known-${id}-${index}`, address, T0, T0, T0);
  });
  await account.storage.getRepositories().agent.saveDecision({
    id: `dec-${id}`, emailId: id, threadId: T, senderAddress: fromAddress, proposedAction: over.proposedAction ?? 'reply',
    proposedValue: null, confidence: over.confidence ?? 0.9, reasoning: '', status: 'pending', actualAction: null,
    userFeedback: null, proposedAt: T0, resolvedAt: null, createdAt: T0,
  } as AgentDecision);
}

describe('tryAutoSendReply — the drafter-fallback gate, as logged', () => {
  // Breaks: 'drafter signaled fallback ("<reasoning>")' quotes the model's
  // reasoning; or a reply whose reasoning marks a skipped draft is SENT.
  it('holds a skipped draft back from SMTP and logs a fixed label', async () => {
    await replyWorthy('e1');
    h.draftAnswer = JSON.stringify({ subject: 'Re: Budget', body: 'Approved.', suggestedCc: [], reasoning: `Draft skipped: ${SENTINEL} needs a human` });

    await autoDraftReply('e1', account.storage);

    expect(sendEmailFromMain).not.toHaveBeenCalled();
    expect(h.saves).toHaveLength(1);
    expect(logs.containing(SENTINEL)).toEqual([]);
    expect(logs.containing('Auto-send skipped for e1 — drafter signaled fallback (skipped)')).toHaveLength(1);
  });

  // Breaks: an answer the drafter could not parse (its prose becomes the body)
  // is sent, or its fixed reasoning is replaced by the prose in the log.
  it('holds a parse-failed draft back and logs it as parse-failed', async () => {
    await replyWorthy('e2');
    h.draftAnswer = `Sure — about ${SENTINEL}, the budget is approved.`;

    await autoDraftReply('e2', account.storage);

    expect(sendEmailFromMain).not.toHaveBeenCalled();
    expect(h.saves).toHaveLength(1);
    expect(logs.containing(SENTINEL)).toEqual([]);
    expect(logs.containing('Auto-send skipped for e2 — drafter signaled fallback (parse-failed)')).toHaveLength(1);
  });
});

describe('tryAutoSendReply — an ordinary draft', () => {
  // Breaks: splitting the gate's regex into drafterFallbackLabel made an
  // ordinary reasoning read as a fallback, so no reply is auto-sent any more
  // (it parks in Drafts instead); or the send line quotes the reasoning.
  it('sends a draft whose reasoning is not a fallback, and logs no reasoning', async () => {
    await replyWorthy('e3');
    h.smtp = { isConnected: () => true };
    vi.mocked(sendEmailFromMain).mockResolvedValue({ success: true, messageId: '<sent-1@me.test>' } as never);
    h.draftAnswer = JSON.stringify({ subject: 'Re: Budget', body: 'Approved.', suggestedCc: [], reasoning: `Direct ask about ${SENTINEL}` });

    await autoDraftReply('e3', account.storage);

    expect(sendEmailFromMain).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendEmailFromMain).mock.calls[0]![0]).toMatchObject({ to: ['boss@company.test'], body: expect.stringContaining('Approved.') });
    expect(h.saves).toEqual([]);
    expect(logs.containing(SENTINEL)).toEqual([]);
    expect(logs.containing('drafter signaled fallback')).toEqual([]);
    expect(logs.containing('Auto-SENT reply for e3')).toHaveLength(1);
    // Breaks: the line names the user's mail domain, which the Message-ID ends in.
    expect(logs.containing('messageId=sent-1')).toHaveLength(1);
    expect(logs.containing('sent-1@')).toEqual([]);
  });
});

// What breaks if this block fails: the auto-draft and auto-send lines write
// the sender's address (or, for a malformed From, their display name, which the
// release log's address redaction cannot see) to app.log — info and warn, both
// kept in a release. Each line now carries the email id and what was decided;
// the mail itself is unchanged: skipped, held, sent or parked as before.
describe('tryAutoSendReply — since when is not known', () => {
  // Breaks: settings that cannot be read are taken for "always on", and mail that lay there for
  // days is answered in the user's name.
  it('saves only a draft', async () => {
    await replyWorthy('e4');
    h.sendSince = null;
    h.smtp = { isConnected: () => true };
    h.draftAnswer = JSON.stringify({ subject: 'Re: Budget', body: 'Approved.', suggestedCc: [], reasoning: 'Direct ask' });
    await autoDraftReply('e4', account.storage);
    expect(sendEmailFromMain).not.toHaveBeenCalled();
    expect(h.saves).toHaveLength(1);
  });
});

describe('auto-draft and auto-send — the sender stays out of the log', () => {
  /** Lowercase: the pipeline lowercases the address before it reaches a line. */
  const SENDER = 'sentinel-sender';
  const goodDraft = () => JSON.stringify({ subject: 'Re: Budget', body: 'Approved.', suggestedCc: [], reasoning: 'Direct ask' });

  // Breaks: 'malformed sender address "<display name>"' quotes the sender's name.
  it('skips a malformed sender by the shape of the address, not its text', async () => {
    await replyWorthy('m1', { fromAddress: `"${SENDER} Display Name` });

    await autoDraftReply('m1', account.storage);

    expect(h.llmCalls).toBe(0);
    expect(logs.containing(SENDER)).toEqual([]);
    expect(logs.containing('Skip auto-draft for m1 — malformed sender address (length 29, has @: false)')).toHaveLength(1);
  });

  // Breaks: 'no two-way history with automated-looking sender <address>'.
  it('skips an automated-looking cold sender without naming it', async () => {
    await replyWorthy('m2', { fromAddress: `noreply.${SENDER}@mailer.example`, stranger: true });

    await autoDraftReply('m2', account.storage);

    expect(h.llmCalls).toBe(0);
    expect(logs.containing(SENDER)).toEqual([]);
    expect(logs.containing('Skip auto-draft for m2 — no two-way history with an automated-looking sender')).toHaveLength(1);
  });

  // Breaks: 'cold sender (<address>) with only 0.6 confidence'.
  it('skips a cold sender at low confidence without naming it', async () => {
    await replyWorthy('m3', { fromAddress: `${SENDER}@company.example`, confidence: 0.6, stranger: true });

    await autoDraftReply('m3', account.storage);

    expect(h.llmCalls).toBe(0);
    expect(logs.containing(SENDER)).toEqual([]);
    expect(logs.containing('Skip auto-draft for m3 — cold sender (no reply or send history) with only 0.6 confidence')).toHaveLength(1);
  });

  // Breaks: 'sender <address> matches neverAutoReplyTo' — the address, and that
  // the user listed it.
  it('holds a sender on neverAutoReplyTo back without naming it or the entry', async () => {
    await replyWorthy('m4', { fromAddress: `${SENDER}@blocked.example` });
    getUnifiedPipeline()!.updateConfig({ neverAutoReplyTo: ['blocked.example'] });
    h.draftAnswer = goodDraft();

    await autoDraftReply('m4', account.storage);

    expect(sendEmailFromMain).not.toHaveBeenCalled();
    expect(h.saves).toHaveLength(1);
    expect(logs.containing(SENDER)).toEqual([]);
    expect(logs.containing('blocked.example')).toEqual([]);
    expect(logs.containing('Auto-send skipped for m4 — sender matches neverAutoReplyTo')).toHaveLength(1);
  });

  // Breaks: test mode's 'would send reply for … (to=<address>, …)'.
  it('logs what test mode would send without the recipient', async () => {
    await replyWorthy('m5', { fromAddress: `${SENDER}@company.example` });
    getUnifiedPipeline()!.updateConfig({ testMode: true });
    h.draftAnswer = goodDraft();

    await autoDraftReply('m5', account.storage);

    expect(sendEmailFromMain).not.toHaveBeenCalled();
    expect(logs.containing(SENDER)).toEqual([]);
    expect(logs.containing('[test mode] would send reply for m5 (confidence=0.9) — saving to Drafts instead')).toHaveLength(1);
  });

  // Breaks: 'Auto-send FAILED for … (<the SMTP error>)' — a 550 reply quoting
  // the recipient, or the invalid-recipient check listing it. The draft still
  // falls back to Drafts.
  it('logs a failed auto-send by its kind, not the server reply', async () => {
    await replyWorthy('m6', { fromAddress: `${SENDER}@company.example` });
    h.smtp = { isConnected: () => true };
    vi.mocked(sendEmailFromMain).mockResolvedValue({
      success: false, transient: false, failure: 'EENVELOPE',
      error: `Can't send mail - all recipients were rejected: 550 5.1.1 <${SENDER}@company.example>: Recipient address rejected`,
    } as never);
    h.draftAnswer = goodDraft();

    await autoDraftReply('m6', account.storage);

    expect(sendEmailFromMain).toHaveBeenCalledTimes(1);
    expect(h.saves).toHaveLength(1);
    expect(logs.containing(SENDER)).toEqual([]);
    expect(logs.containing('Auto-send FAILED for m6 (EENVELOPE, transient=false) — falling back to Drafts')).toHaveLength(1);
  });

  // Breaks: a failure result with no kind (an older send path) logs nothing
  // useful, or falls back to quoting its text.
  it('logs a failed auto-send with no kind as unknown', async () => {
    await replyWorthy('m7', { fromAddress: `${SENDER}@company.example` });
    h.smtp = { isConnected: () => true };
    vi.mocked(sendEmailFromMain).mockResolvedValue({ success: false, transient: true, error: `Invalid recipient address(es): ${SENDER}` } as never);
    h.draftAnswer = goodDraft();

    await autoDraftReply('m7', account.storage);

    expect(logs.containing(SENDER)).toEqual([]);
    expect(logs.containing('Auto-send FAILED for m7 (unknown, transient=true) — falling back to Drafts')).toHaveLength(1);
  });

  // Breaks: 'Auto-SENT reply for … to <address>'.
  it('logs a sent auto-reply by its recipient count, not the recipient', async () => {
    await replyWorthy('m8', { fromAddress: `${SENDER}@company.example` });
    h.smtp = { isConnected: () => true };
    vi.mocked(sendEmailFromMain).mockResolvedValue({ success: true, messageId: '<sent-8@me.test>' } as never);
    h.draftAnswer = goodDraft();

    await autoDraftReply('m8', account.storage);

    expect(vi.mocked(sendEmailFromMain).mock.calls[0]![0]).toMatchObject({ to: [`${SENDER}@company.example`] });
    expect(logs.containing(SENDER)).toEqual([]);
    expect(logs.containing('Auto-SENT reply for m8 (1 to) messageId=sent-8')).toHaveLength(1);
  });

  // Breaks: a reply written by the AI goes to everybody on the mail without the user having
  // seen it, or the reason for the draft names those people in the log.
  it('keeps a reply-all as a draft, and says so without any address', async () => {
    await replyWorthy('m9', {
      fromAddress: `${SENDER}@company.example`, proposedAction: 'reply_all',
      toAddress: `me@me.test, ${SENDER}-to@company.example`, ccAddress: `${SENDER}-cc@partner.example`,
    });
    h.smtp = { isConnected: () => true };
    h.draftAnswer = goodDraft();

    await autoDraftReply('m9', account.storage);

    expect(sendEmailFromMain).not.toHaveBeenCalled();
    expect(h.saves).toHaveLength(1);
    expect(logs.containing('Auto-send skipped for m9 — reply-all, saving draft instead')).toHaveLength(1);
    expect(logs.containing(SENDER)).toEqual([]);
    expect(logs.containing(SENDER.toLowerCase())).toEqual([]);
  });
});

// What breaks if this block fails: the AI's reply goes to the no-reply sender
// (and is lost), or by itself to an address the user never saw.
describe('autoDraftReply — a message with a Reply-To', () => {
  const goodDraft = () => JSON.stringify({ subject: 'Re: Budget', body: 'Approved.', suggestedCc: [], reasoning: 'Direct ask' });
  /** Run the draft for `id` with everything ready for an automatic send. */
  const draftReply = async (id: string) => {
    h.smtp = { isConnected: () => true };
    vi.mocked(sendEmailFromMain).mockResolvedValue({ success: true, messageId: `<sent-${id}@me.test>` } as never);
    h.draftAnswer = goodDraft();
    await autoDraftReply(id, account.storage);
  };

  // Breaks: the draft in the Drafts folder is addressed to the sender's no-reply box.
  it('addresses the saved draft to every Reply-To address but the user\'s own', async () => {
    await replyWorthy('r1', { fromAddress: 'boss@eu.company.test', replyTo: 'desk@company.test, me@me.test, team@company.test' });
    await draftReply('r1');
    expect(h.saves[0]!.draft.to).toBe('desk@company.test, team@company.test');
    // The model's reason is kept as it was; where the reply goes is shown by the reply box.
    const decision = (await account.storage.getRepositories().agent.getDecisionHistory()).find((d) => d.id === 'dec-r1')!;
    expect(decision.draftReasoning).toBe('Direct ask');
  });

  // Breaks: a mail "from" a known person collects the AI's answer at an address its
  // writer chose, and nobody looked. A free mail provider is one domain for all of
  // its users, and a mailing list has the domain of the people on it.
  it.each([
    ['another domain', 'boss@company.test', 'SENTINEL-desk@elsewhere.test'],
    ['another mailbox at the same mail provider', 'alice@gmail.com', 'SENTINEL-box@gmail.com'],
    ['a list on the sender\'s own domain', 'boss@company.test', 'SENTINEL-everyone@company.test'],
    ['the sender and somebody else', 'boss@company.test', 'boss@company.test, SENTINEL-desk@company.test'],
  ])('never answers %s by itself', async (_what, fromAddress, replyTo) => {
    await replyWorthy('r2', { fromAddress, replyTo });
    await draftReply('r2');
    expect(sendEmailFromMain).not.toHaveBeenCalled();
    expect(h.saves[0]!.draft.to).toBe(replyTo);
    expect(logs.containing('Auto-send skipped for r2 — reply-to-elsewhere, saving draft instead')).toHaveLength(1);
    expect(logs.containing('SENTINEL')).toEqual([]);
  });

  // Breaks: automatic replies stop for everybody whose mail program writes a
  // Reply-To, which only repeats the sender.
  it('still answers by itself when Reply-To is the sender\'s own address', async () => {
    await replyWorthy('r3', { fromAddress: 'boss@company.test', replyTo: 'Boss@Company.test' });
    await draftReply('r3');
    expect(vi.mocked(sendEmailFromMain).mock.calls[0]![0]).toMatchObject({ to: ['boss@company.test'] });
    expect(h.saves).toHaveLength(0);
  });

  // Breaks: mail sent through the user's own form or list gets the AI's answer in the
  // user's own inbox, because main does not know the send-as address as theirs.
  it('answers the sender when Reply-To is one of the user\'s send-as addresses', async () => {
    await replyWorthy('r4', { replyTo: 'sales@me.test' });
    h.aliases = ['me@me.test', 'sales@me.test'];
    await draftReply('r4');
    expect(vi.mocked(sendEmailFromMain).mock.calls[0]![0]).toMatchObject({ to: ['boss@company.test'] });
  });
});

describe('autoDraftReply — failures, as logged', () => {
  // Breaks: "IMAP draft save error for <id>:" logged the whole error, whose
  // message quotes the server's APPEND answer (the Drafts folder's name, the
  // draft text) — the error's kind is all that may reach app.log.
  it('logs a Drafts save that throws by its kind and code, never its text', async () => {
    await replyWorthy('e4');
    h.draftAnswer = JSON.stringify({ subject: 'Re: Budget', body: 'Approved.', suggestedCc: [], reasoning: 'Direct ask' });
    h.saveError = Object.assign(new Error(`APPEND "Clients/${SENTINEL}" refused: ${SENTINEL}`), { code: 'EAPPEND' });

    await autoDraftReply('e4', account.storage);

    expect(logs.containing(SENTINEL)).toEqual([]);
    const line = logs.containing('IMAP draft save error for e4:');
    expect(line).toHaveLength(1);
    expect(line[0]).toContain("code: 'EAPPEND'");
  });

  // Breaks: a failed save's returned error text (which can carry the
  // encryption library's message) is written after our own words.
  it('logs a refused Drafts save by the words before its detail only', async () => {
    await replyWorthy('e5');
    h.draftAnswer = JSON.stringify({ subject: 'Re: Budget', body: 'Approved.', suggestedCc: [], reasoning: 'Direct ask' });
    h.saveResult = { success: false, error: `The draft could not be encrypted, so it was not saved: key for ${SENTINEL} expired` };

    await autoDraftReply('e5', account.storage);

    expect(logs.containing(SENTINEL)).toEqual([]);
    expect(logs.containing('IMAP draft save failed for e5: The draft could not be encrypted, so it was not saved')).toHaveLength(1);
  });
});

describe('the name an answer is written in', () => {
  afterEach(() => {
    h.ownName = 'Me';
    setPipelineUserProfile({ userName: 'Me' });
  });

  // Breaks (LT-064): with no name in Settings, the user is called by the name of whoever
  // stands before them in To, because that one's name has a comma in it.
  it('is the one the mail gives the user, whatever the names beside it hold', async () => {
    h.ownName = '';
    setPipelineUserProfile({ userName: '' });
    await replyWorthy('e6', { toAddress: 'neha@acme.example, me@me.test' });
    account.run('UPDATE emails SET to_names = ? WHERE id = ?', '"Singh, Neha", Asha Kapoor', 'e6');
    h.draftAnswer = JSON.stringify({ subject: 'Re: Budget', body: 'Approved.', suggestedCc: [], reasoning: 'Direct ask' });

    await autoDraftReply('e6', account.storage);

    expect(h.lastPrompt).toContain('YOU ARE: Asha Kapoor <me@me.test>');
  });
});

describe('drafterFallbackLabel', () => {
  // Breaks: the gate stops recognising either fallback ReplyDrafter writes, or
  // starts flagging an ordinary reasoning as one.
  it('labels the two drafter fallbacks and nothing else', () => {
    expect(drafterFallbackLabel('Direct draft (JSON parse failed)')).toBe('parse-failed');
    expect(drafterFallbackLabel('Draft skipped — unparseable JSON-shaped response')).toBe('skipped');
    expect(drafterFallbackLabel('draft SKIPPED by the model')).toBe('skipped');
    expect(drafterFallbackLabel(`direct ask about ${SENTINEL}`)).toBeNull();
    expect(drafterFallbackLabel('')).toBeNull();
  });
});

/** Everything ready for an automatic answer to a mail. */
function readyToSend(answer: unknown = { success: true, messageId: '<sent@me.test>' }): void {
  h.smtp = { isConnected: () => true };
  h.draftAnswer = JSON.stringify({ subject: 'Re: Budget', body: 'Approved.', suggestedCc: [], reasoning: 'Direct ask' });
  vi.mocked(sendEmailFromMain).mockResolvedValue(answer as never);
}
const decision = (id: string) => account.storage.getRepositories().agent.getDecisionHistory()
  .then((all) => all.find((one) => one.id === `dec-${id}`)!);
const activity = () => account.storage.getRepositories().agent.getRecentActions(50);

// What breaks if this block fails: two programs write to each other for ever in the user's
// name (an out-of-office notice answered, that answer answered, and so on).
describe('tryAutoSendReply — mail a program may have sent', () => {
  // Breaks: a list, or a mail whose headers nobody could read, is answered by itself. The
  // draft is still there: it reaches nobody without the user.
  it.each([
    ['a mailing the headers call bulk', { autoReply: false, tags: '|INBOX|bulk|' }, 'automatic-mail'],
    ['a mail whose headers were not read', { autoReply: null }, 'automatic-mail-unknown'],
  ])('leaves %s to the user', async (_what, over, reason) => {
    await replyWorthy('p1', over);
    readyToSend();
    await autoDraftReply('p1', account.storage);
    expect(sendEmailFromMain).not.toHaveBeenCalled();
    expect(h.saves).toHaveLength(1);
    expect(logs.containing(`Auto-send skipped for p1 — ${reason}, saving draft instead`)).toHaveLength(1);
  });

  // Breaks: somebody the user only passed a mail on to, or whose mail they passed on to
  // somebody else, gets an answer in the user's name that nobody has looked at.
  it('leaves people to the user whom they only forwarded mail to', async () => {
    const sent = async (id: string, subject: string) => {
      await account.add('t-old', { id, date: T0 - 9_000, subject, fromAddress: 'Me@Me.test', toAddress: 'Boss <Boss@company.test>', tags: '|Sent|', folderId: 'f-sent' });
      account.run(`INSERT INTO sender_stats (id, email, domain, sent_to_count, first_seen, created_at, updated_at) VALUES ('s1', 'boss@company.test', 'company.test', 1, 1, 1, 1)
        ON CONFLICT(email) DO UPDATE SET sent_to_count = sent_to_count + 1`);
    };
    const held = () => logs.containing('Auto-send skipped for f1 — no-history, saving draft instead').length;
    await replyWorthy('f1', { stranger: true });
    // Up to 1.5.4 a forward was recorded as a reply to the sender of the mail.
    await account.storage.getRepositories().agent.logAction({
      id: 'log-f1', emailId: 'f1', threadId: T, actionType: 'reply', actionValue: '{}', source: 'user', senderAddress: 'boss@company.test', timestamp: T0 - 9_000, createdAt: T0 - 9_000,
    });
    readyToSend();
    await autoDraftReply('f1', account.storage);
    expect(held()).toBe(1);

    await sent('fwd-1', 'Fwd: Offer');
    await sent('fwd-2', 'FW: Offer 2');
    await replyWorthy('f2', { stranger: true });
    await autoDraftReply('f2', account.storage);
    expect(sendEmailFromMain).not.toHaveBeenCalled();

    // One mail of their own is enough, also an answer in a forwarded conversation.
    await sent('own-1', 'Re: Fwd: Offer');
    await replyWorthy('f3', { stranger: true });
    await autoDraftReply('f3', account.storage);
    expect(sendEmailFromMain).toHaveBeenCalledTimes(1);
  });

  // Breaks: the answer does not say that a program wrote it, and the other side's program
  // answers it in turn.
  it('says of its own answer that a program sent it', async () => {
    await replyWorthy('p2');
    readyToSend();
    await autoDraftReply('p2', account.storage);
    expect(vi.mocked(sendEmailFromMain).mock.calls[0]![0]).toMatchObject({ automatic: true });
  });

  /** One mail answered by itself, and as Activity has it: at T0. */
  const answeredOnce = async () => {
    await replyWorthy('p3');
    account.run('UPDATE sender_stats SET sent_to_count = 9'); // they know each other well
    await account.storage.getRepositories().agent.logAction({
      id: 'log-p3', emailId: 'p3', threadId: T, actionType: 'reply', actionValue: 'auto-sent', source: 'agent_auto',
      senderAddress: 'boss@company.test', timestamp: T0, createdAt: T0,
    });
  };

  // Breaks: a program that does not say what it is gets answer after answer.
  it('answers a conversation once, until the user writes in it', async () => {
    await answeredOnce();
    await replyWorthy('p4', { date: T0 + 700 });
    readyToSend();
    await autoDraftReply('p4', account.storage);
    expect(sendEmailFromMain).not.toHaveBeenCalled();
    expect(h.saves).toHaveLength(1);
    expect(logs.containing('Auto-send skipped for p4 — answered-automatically, saving draft instead')).toHaveLength(1);

    // The user answered on their phone: only the copy in Sent says so.
    await account.add(T, { id: 'own', date: T0 + 800, fromAddress: 'Me@Me.test', tags: '|Sent|', folderId: 'f-sent' });
    await replyWorthy('p5', { date: T0 + 900 });
    await autoDraftReply('p5', account.storage);
    expect(sendEmailFromMain).toHaveBeenCalledTimes(1);
  });

  // Breaks: the copy of the automatic answer itself (it is in Sent, from the user's
  // address, a few seconds later) counts as the user writing, and the second barrier is none.
  it('does not take its own answer in Sent for the user writing', async () => {
    await answeredOnce();
    await account.add(T, { id: 'its-copy', date: T0 + 5, fromAddress: 'me@me.test', tags: '|Sent|', folderId: 'f-sent' });
    await replyWorthy('p6', { date: T0 + 700 });
    readyToSend();
    await autoDraftReply('p6', account.storage);
    expect(sendEmailFromMain).not.toHaveBeenCalled();
  });
});

// What breaks if this block fails: a reply the AI sent by itself reaches the other side
// twice, or one that never left is lost.
describe('tryAutoSendReply — written down before it leaves', () => {
  // Breaks: the app ends while the server has the reply, and the next start offers or
  // sends it again: the proposal still waits.
  it('does not wait any more when the reply is handed over, and says so in Activity', async () => {
    await replyWorthy('w1');
    readyToSend();
    let during: unknown[] = [];
    vi.mocked(sendEmailFromMain).mockImplementation(async (options) => {
      const { status, userFeedback } = await decision('w1');
      during = [status, userFeedback, (await activity()).map((one) => one.actionValue)];
      expect(options.queued?.messageId).toMatch(/^<.+@me\.test>$/);
      return { success: true, messageId: options.queued!.messageId } as never;
    });
    await autoDraftReply('w1', account.storage);
    expect(during).toEqual(['auto', 'reply-handed-over', ['auto-maybe-sent']]);
    // Sent: what is written down is what it always was.
    expect(await decision('w1')).toMatchObject({ status: 'auto', userFeedback: 'reply-sent-by-agent' });
    expect(await activity()).toEqual([]); // the entry "sent" is logUserAction's, observed here
    expect(logUserAction).toHaveBeenCalledWith('w1', 'reply', expect.objectContaining({ actionValue: 'auto-sent' }), account.storage);
  });

  // Breaks: the connection dies after the server got the reply. It is offered as a draft,
  // the user sends it, and the other side has it twice.
  it.each([
    ['its answer never came', { success: false, maybeSent: true, transient: false, failure: 'ECONNRESET', error: `ECONNRESET ${SENTINEL}` }, null],
    ['the send ended in an error after it', null, Object.assign(new Error(`lost ${SENTINEL}`), { code: 'ECONNRESET' })],
  ])('is kept as "may have been sent" when %s', async (_what, answer, thrown) => {
    await replyWorthy('w2');
    readyToSend(answer);
    if (thrown) {
      vi.mocked(sendEmailFromMain).mockImplementation(async (_options, context) => { context!.onHandedOver!(); throw thrown; });
    }
    const sent = vi.fn();
    h.mainWindow = { webContents: { send: sent } };
    await autoDraftReply('w2', account.storage);
    h.mainWindow = null;
    expect(h.saves).toEqual([]);
    expect(await decision('w2')).toMatchObject({ status: 'auto', userFeedback: 'reply-handed-over' });
    expect((await activity()).map((one) => one.actionValue)).toEqual(['auto-maybe-sent']);
    expect(sent).toHaveBeenCalledWith('agent:draft-ready', expect.objectContaining({ emailId: 'w2', sent: true }));
    expect(logs.containing('Auto-send for w2 was handed over but not confirmed (ECONNRESET) — it may have been sent')).toHaveLength(1);
    expect(logs.containing(SENTINEL)).toEqual([]);

    // Nothing sends or offers it again by itself.
    await autoDraftReply('w2', account.storage);
    expect(sendEmailFromMain).toHaveBeenCalledTimes(1);
  });

  // Breaks: a reply that was sent is saved as a draft too (and sent again by the user),
  // because something after the send failed; or Activity loses it when the app ends there.
  it('is with them whatever fails after the send', async () => {
    await replyWorthy('w8');
    readyToSend({ success: true, messageId: '<sent-8@me.test>', needsSentAppend: true, rawMessage: Buffer.from('x') });
    let during: Array<string | null | undefined> = [];
    vi.mocked(appendSentCopy).mockImplementation(async () => { during = (await activity()).map((one) => one.actionValue); throw new Error('offline'); });
    vi.mocked(logUserAction).mockImplementationOnce(() => { throw new Error('disk full'); });
    await autoDraftReply('w8', account.storage);
    expect(during).toEqual(['auto-maybe-sent']);
    expect(h.saves).toEqual([]);
    expect(await decision('w8')).toMatchObject({ status: 'auto', userFeedback: 'reply-sent-by-agent' });
  });

  // Breaks: a reply that never reached the server is taken for sent: nobody gets an answer
  // and the user is not told.
  it.each([
    ['the server refused it', { success: false, transient: false, failure: 'EENVELOPE' }, null],
    ['the send ended in an error before it', null, new Error('no connection')],
  ])('waits as a draft when %s', async (_what, answer, thrown) => {
    await replyWorthy('w3');
    readyToSend(answer);
    if (thrown) vi.mocked(sendEmailFromMain).mockRejectedValue(thrown);
    h.saveResult = { success: false, error: 'offline' }; // so the proposal stays as the send left it
    await autoDraftReply('w3', account.storage);
    expect(h.saves).toHaveLength(1);
    expect(await decision('w3')).toMatchObject({ status: 'pending', userFeedback: null });
    expect(await activity()).toEqual([]);
  });

  // Breaks: a reply that could not be written down is sent, and after a crash sent again;
  // or one whose proposal the user dismissed meanwhile is sent.
  it.each([
    ['it cannot be written down', () => { throw new Error('disk full'); }],
    ['its proposal was settled meanwhile', () => false],
  ])('is not sent when %s', async (_what, mark) => {
    await replyWorthy('w4');
    readyToSend();
    const agent = account.storage.getRepositories().agent as unknown as { markReplyHandedOver: () => boolean };
    const real = agent.markReplyHandedOver;
    agent.markReplyHandedOver = mark;
    try {
      await autoDraftReply('w4', account.storage);
    } finally {
      agent.markReplyHandedOver = real;
    }
    expect(sendEmailFromMain).not.toHaveBeenCalled();
    expect(h.saves).toHaveLength(1);
  });

  // Breaks: a failed note after the send turns a sent reply into one that is offered again.
  it('stays "may have been sent" when what became of it cannot be noted', async () => {
    await replyWorthy('w5');
    readyToSend({ success: false, transient: false, failure: 'EENVELOPE' });
    const agent = account.storage.getRepositories().agent as unknown as { settleHandedOverReply: () => void };
    const real = agent.settleHandedOverReply;
    agent.settleHandedOverReply = () => { throw new Error('disk full'); };
    h.saveResult = { success: false, error: 'offline' };
    try {
      await autoDraftReply('w5', account.storage);
    } finally {
      agent.settleHandedOverReply = real;
    }
    expect(await decision('w5')).toMatchObject({ status: 'auto', userFeedback: 'reply-handed-over' });
  });

  // Breaks: the next mail of the conversation closes the entry as "dismissed", and
  // Activity no longer says what happened.
  it('is not touched by the next mail of the conversation', async () => {
    await replyWorthy('w6');
    readyToSend({ success: false, maybeSent: true, transient: false, failure: 'ECONNRESET' });
    await autoDraftReply('w6', account.storage);
    await replyWorthy('w7', { date: T0 + 700 });
    await autoDraftReply('w7', account.storage);
    expect(await decision('w6')).toMatchObject({ status: 'auto', userFeedback: 'reply-handed-over' });
    expect(h.saves).toHaveLength(1); // the next one is a draft: this conversation had its answer
  });
});
