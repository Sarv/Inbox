import type { EmailRecord } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { decided, deliver, h, launch, mail, seedConfig, settle, setUp, storageOf, tearDown, until, userWrote } from '../../../helpers/pipeline-harness';

// The mail an AI draft looks up before it answers. What breaks if this file goes red: the
// AI writes without the mail it asked for (as it always did), or it is shown mail it must
// not see, or a reply that quotes other mail leaves without the user having read it.

vi.mock('electron', async () => (await import('../../../helpers/pipeline-harness')).mocks.electron());
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/shared', async () => (await import('../../../helpers/pipeline-harness')).mocks.shared());
vi.mock('../../../../electron/services/net-fetch', async () => (await import('../../../helpers/pipeline-harness')).mocks.netFetch());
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

const ASK = { categories: ['needs_response'], confidence: 0.95, should_auto_draft: true };
const answer = (searches: unknown[]) => JSON.stringify({ needs_search: true, email_searches: searches, web_searches: [], body: 'The budget is 40.', reasoning: 'direct ask' });

beforeEach(async () => {
  await setUp();
  h.replyAnswer = answer(['budget']);
  h.verdicts.set('ask', ASK);
});
afterEach(tearDown);

/** Mail that is already there, sorted, with the word the draft searches for. */
async function stored(accountId: string, id: string, over: Partial<EmailRecord> = {}): Promise<void> {
  await storageOf(accountId).insertEmailBatch([mail(id, `${accountId}@example.test`, { cleanBody: `budget figure of ${id}`, date: 1_700_000_000, ...over })]);
  storageOf(accountId).db.prepare("UPDATE emails SET agent_status = 'done' WHERE id = ?").run(id);
}

/** Asked for a reply: the request the reply was written from. */
async function draft(config: Record<string, unknown> = {}, over: Partial<EmailRecord> = {}): Promise<string> {
  seedConfig({ enabled: true, draftReplies: true, ...config });
  const s = await launch();
  await userWrote('acct-a', 'sender@example.test');
  await deliver(s, 'acct-a', 'ask', over);
  await until(() => h.saveDraft.mock.calls.length + h.sendMail.mock.calls.length > 0, 'the reply');
  return h.sent.at(-1)!;
}

describe('the mail a draft is written from', () => {
  // Breaks: the search answers nothing for ever, and the reply is written without the facts;
  // or the AI is shown deleted mail, junk, or another account's mail.
  it('is found in the account the email came to, without Trash and Spam', async () => {
    await stored('acct-a', 'agreed');
    // Trash is known by its role: servers name it in the user's own language.
    storageOf('acct-a').db.prepare("UPDATE folders SET name = 'Papierkorb', path = 'Papierkorb' WHERE id = 'f-trash'").run();
    await stored('acct-a', 'deleted', { folderId: 'f-trash', tags: '|Papierkorb|' });
    await stored('acct-a', 'junk', { folderId: 'f-junk', tags: '|Junk|spam|' });
    await stored('acct-b', 'elsewhere');
    const request = await draft();
    expect(request).toContain('Email search "budget":');
    expect(request).toContain('budget figure of agreed');
    for (const id of ['deleted', 'junk', 'elsewhere']) expect(request).not.toContain(`budget figure of ${id}`);
  });

  // Breaks: "Skip AI checks" on a filter keeps a bank's mail from the AI only until some
  // other mail asks about it.
  it('leaves out mail a filter keeps from the AI', async () => {
    await stored('acct-a', 'agreed');
    await stored('acct-a', 'private', { fromAddress: 'bank@example.test' });
    await storageOf('acct-a').createFilterRule({ name: 'Bank', enabled: true, conditions: [{ field: 'from', operator: 'contains', value: 'bank@example.test' }], actions: [{ type: 'skipAI' }] });
    const request = await draft();
    expect(request).toContain('budget figure of agreed');
    expect(request).not.toContain('budget figure of private');
  });

  // Breaks: every reply to this person ends with half a sentence of an older mail, learned
  // by an earlier version and kept until the user writes to them again.
  it('copies the sign-off the user writes, and never a sentence an older version cut', async () => {
    const learned = (greeting: string, closing: string) => storageOf('acct-a').db.prepare("INSERT INTO sender_stats (id, email, domain, first_seen, greeting, closing, tone) VALUES ('s1', 'sender@example.test', 'example.test', 1, ?, ?, 'casual') ON CONFLICT(email) DO UPDATE SET greeting = excluded.greeting, closing = excluded.closing").run(greeting, closing);
    learned('Hi Sam, thanks for sending the contract s', 'thanks, I will check and come ');
    const cut = await draft();
    expect(cut).toContain('- Sign-off: Best,');
    expect(cut).not.toContain('will check');
    expect(cut).not.toContain('sending the contract');
  });
  it('gives the AI the greeting and the sign-off it learned', async () => {
    storageOf('acct-a').db.prepare("INSERT INTO sender_stats (id, email, domain, first_seen, greeting, closing, tone) VALUES ('s1', 'sender@example.test', 'example.test', 1, 'Hey Sam,', 'Cheers, Ravi', 'casual') ON CONFLICT(email) DO UPDATE SET greeting = excluded.greeting, closing = excluded.closing").run();
    const request = await draft();
    expect(request).toContain('- Sign-off: Cheers, Ravi');
    expect(request).toContain('Hey Sam,');
  });

  // Breaks: a reply that may quote other mail goes to an outsider by itself; or Auto-send
  // stops for every reply that merely looked for something.
  it.each<[string, boolean, 'saveDraft' | 'sendMail']>([
    ['waits as a draft when other mail was used', true, 'saveDraft'],
    ['is still sent when only its own conversation was found', false, 'sendMail'],
  ])('with Auto-send on, the reply %s', async (_what, other, how) => {
    await stored('acct-a', 'earlier', { threadId: 'thread-ask' });
    if (other) await stored('acct-a', 'agreed');
    const request = await draft({ autoReply: true, autoActThreshold: 0.8 });
    expect(request.includes('Email search "budget":')).toBe(other);
    expect([h.saveDraft, h.sendMail].map((call) => call.mock.calls.length)).toEqual(how === 'saveDraft' ? [1, 0] : [0, 1]);
  });

  // Breaks: a search that fails costs the user the whole draft.
  it('is not needed for a draft: a failed search is left out', async () => {
    await stored('acct-a', 'agreed');
    vi.spyOn(storageOf('acct-a'), 'searchEmails').mockRejectedValue(new Error('database is locked'));
    expect(await draft()).not.toContain('Email search');
  });
});

describe('the draft', () => {
  // Breaks: a reply to "RE: Offer" is saved as "Re: RE: Offer".
  it.each([['RE: Offer', 'RE: Offer'], ['Offer', 'Re: Offer']])('keeps the subject of the mail it answers (%s)', async (subject, expected) => {
    h.replyAnswer = JSON.stringify({ body: 'Fine.', reasoning: 'direct ask' });
    await draft({}, { subject });
    expect(h.saveDraft.mock.calls[0]![0]).toMatchObject({ subject: expected });
  });

  // Breaks: "Suggestion confidence" does nothing below 50 %, its default included: the user
  // gets drafts the AI itself was unsure about.
  it('is written only from the "Suggestion confidence" the user set', async () => {
    seedConfig({ enabled: true, draftReplies: true, suggestThreshold: 0.5 });
    const s = await launch();
    await userWrote('acct-a', 'sender@example.test');
    h.verdicts.set('unsure', { ...ASK, confidence: 0.4 });
    await deliver(s, 'acct-a', 'unsure');
    await until(decided('acct-a', 'unsure'), 'the verdict');
    await settle();
    expect(h.saveDraft).not.toHaveBeenCalled();
    await s.ipc('agent:setConfig', { suggestThreshold: 0.3 });
    h.verdicts.set('unsure-too', { ...ASK, confidence: 0.4 });
    await deliver(s, 'acct-a', 'unsure-too');
    await until(() => h.saveDraft.mock.calls.length > 0, 'the draft');
  });
});
