import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { announce, coreDb, decided, deliver, h, launch, mail, netError, pollTick, quit, row, seedConfig, seedHabit, setUp, settle, storageOf, tearDown, until, userWrote, wasSent, type Session } from '../../../helpers/pipeline-harness';

// The background AI end to end: the real pipeline service, agent handlers and account
// databases (see test/helpers/pipeline-harness.ts). What breaks if this file goes red is
// said on each test: mail that reaches the AI although it is off, mail that is never
// sorted, or an automatic action the user did not allow, on the wrong mailbox.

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

/** What the provider answers instead of a verdict (see the harness). */
type HarnessFailure = NonNullable<typeof h.failWith>;

beforeEach(setUp);
afterEach(tearDown);

describe('AI Assist off, and the features the user starts', () => {
  // Breaks: after a restart with AI Assist off the Inbox Agent says "no AI provider",
  // because the provider was forgotten together with the switch.
  it('restores the provider at launch while AI Assist is off, and sends no new mail to it', async () => {
    seedConfig({ enabled: true });
    const first = await launch();
    await first.ipc('agent:setConfig', { enabled: false });
    quit();

    const s = await launch();
    await until(() => s.svc.getPipelineAIConfig() !== null, 'the Inbox Agent to have its provider');
    await deliver(s, 'acct-a', 'while-off');
    await pollTick();
    await until(decided('acct-a', 'while-off'), 'the email to be closed with its local score');
    expect(h.sent).toEqual([]);
  });

  // Breaks: a settings database that is locked at launch reads as "AI Assist on".
  it('sends nothing while the stored switch cannot be read', async () => {
    seedConfig({ enabled: true });
    coreDb.state.fail.add('blob-read');
    const s = await launch();
    await deliver(s, 'acct-a', 'unreadable');
    await pollTick();
    await settle();
    expect(h.sent).toEqual([]);
  });
});

describe('the window is starting or reconnecting', () => {
  // Breaks: mail that arrives in those seconds is closed as "AI is off" and is never
  // sorted, although the user never switched anything off.
  it('sends nothing and closes nothing, then sorts the mail once the window is ready', async () => {
    seedConfig({ enabled: true });
    const s = await launch();
    await s.ipc('agent:setConfig', { assistReady: false });
    await deliver(s, 'acct-a', 'early');
    await deliver(s, 'acct-b', 'early-b');
    await pollTick();
    await settle();
    expect(h.sent).toEqual([]);
    expect(row('acct-a', 'early').agent_status).toBe('pending');
    expect(row('acct-b', 'early-b').agent_status).toBe('pending');

    await s.ipc('agent:setConfig', { enabled: true, assistReady: true });
    await pollTick();
    await until(() => decided('acct-a', 'early')() && decided('acct-b', 'early-b')(), 'both emails to be sorted');
    expect(wasSent('early')).toBe(true);
    expect(wasSent('early-b')).toBe(true);
  });
});

describe('automatic actions', () => {
  const serverOps = (id: string) => h.accounts.find((a) => a.id === id)!.serverOps;
  const aiActions = (accountId: string, id: string) => JSON.parse(row(accountId, id).ai_actions ?? '[]') as Array<{ kind: string; auto?: boolean }>;
  const inbox = { folderId: 'f-inbox', tags: '|INBOX|promotions|' };

  // Breaks: a change by the background AI stays on this computer (the phone still shows
  // the mail as unread), or lands in the mailbox of the account on screen.
  it('changes the mail on its own account and through the server queue', async () => {
    seedConfig({ enabled: true, autoRead: true, autoReadChosen: true });
    await seedHabit('acct-b', 'promotions', 'archive', 6);
    h.verdicts.set('sale', { categories: ['promotions'] });
    const s = await launch();
    await deliver(s, 'acct-b', 'sale');
    await until(decided('acct-b', 'sale'), 'the email to be sorted');
    const { uid, tags } = row('acct-b', 'sale');
    expect(tags).toBe('|INBOX|promotions|read|');
    expect(serverOps('acct-b')).toEqual([`read:INBOX:${uid}`]);
    expect(serverOps('acct-a')).toEqual([]);
    expect(aiActions('acct-b', 'sale')).toEqual([expect.objectContaining({ kind: 'read', auto: true })]);
    const decisions = storageOf('acct-b').db.prepare('SELECT proposed_action AS action, status FROM agent_decisions').all();
    expect(decisions).toEqual([{ action: 'read', status: 'auto' }]);
  });

  // Breaks: "Auto-mark as read" wears itself out: at the next launch the mail it marked is
  // taken for mail the user read, and after a few marks it stops.
  it('still marks the next mail after the user archived one it had marked and the app restarted', async () => {
    seedConfig({ enabled: true, autoRead: true, autoReadChosen: true });
    await seedHabit('acct-a', 'promotions', 'archive', 5);
    h.verdicts.set('sale', { categories: ['promotions'] }).set('next', { categories: ['promotions'] });
    await deliver(await launch(), 'acct-a', 'sale');
    await until(decided('acct-a', 'sale'), 'the email to be sorted');
    expect(row('acct-a', 'sale').tags).toBe('|INBOX|promotions|read|');
    const { agent } = storageOf('acct-a').getRepositories();
    await storageOf('acct-a').updateEmail('sale', { folderId: 'f-archive', tags: '|Archive|promotions|read|' });
    await agent.logAction({ id: 'by-user', emailId: 'sale', threadId: null, actionType: 'archive', actionValue: null, source: 'user', senderAddress: 'sender@example.test', timestamp: 1, createdAt: 1 });
    quit();

    const s = await launch();
    agent.backfillFromHistory(); // what every launch learns from the stored mail
    await deliver(s, 'acct-a', 'next');
    await until(decided('acct-a', 'next'), 'the next email to be sorted');
    expect(row('acct-a', 'next').tags).toBe('|INBOX|promotions|read|');
  });

  // Breaks: archiving moves the row only locally and the mail is back in the Inbox after the next sync.
  it('archives through the server queue', async () => {
    seedConfig({ enabled: true, autoTriage: true });
    await seedHabit('acct-a', 'promotions', 'archive', 6);
    h.verdicts.set('sale', { categories: ['promotions'] });
    const s = await launch();
    await deliver(s, 'acct-a', 'sale');
    await until(decided('acct-a', 'sale'), 'the email to be sorted');
    expect(row('acct-a', 'sale').folder_id).toBe('f-archive');
    expect(serverOps('acct-a')).toEqual([expect.stringMatching(/^move:INBOX:\d+:Archive$/)]);
  });

  // Breaks: test mode, which promises to change nothing on the server, does; or shows
  // nothing at all.
  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['read', { autoRead: true, autoReadChosen: true }, { tags: '|INBOX|promotions|read|', folder_id: 'f-inbox' }],
    ['archive', { autoTriage: true }, { folder_id: 'f-archive' }],
  ])('in test mode does "%s" on this computer only', async (_action, allowed, after) => {
    seedConfig({ enabled: true, testMode: true, ...allowed });
    await seedHabit('acct-a', 'promotions', 'archive', 6);
    h.verdicts.set('sale', { categories: ['promotions'] });
    const s = await launch();
    await deliver(s, 'acct-a', 'sale');
    await until(decided('acct-a', 'sale'), 'the email to be sorted');
    expect(row('acct-a', 'sale')).toMatchObject(after);
    // Its Undo stays on this computer as well: the server never heard of the action.
    expect(await undo(s, 'acct-a', 'sale')).toMatchObject({ success: true });
    expect(row('acct-a', 'sale')).toMatchObject({ folder_id: 'f-inbox', tags: '|INBOX|promotions|' });
    expect(serverOps('acct-a')).toEqual([]);
  });

  // Breaks: while the account list cannot be read, a colleague (or the user's other
  // account) is taken for a stranger and their mail is hidden.
  it('changes nothing while it cannot tell who the user is', async () => {
    seedConfig({ enabled: true, autoRead: true, autoReadChosen: true });
    await seedHabit('acct-a', 'promotions', 'archive', 6);
    h.verdicts.set('sale', { categories: ['promotions'] });
    const s = await launch();
    h.registryUnreadable = true;
    await deliver(s, 'acct-a', 'sale');
    await until(decided('acct-a', 'sale'), 'the email to be sorted');
    expect(row('acct-a', 'sale').tags).toBe('|INBOX|promotions|');
    expect(serverOps('acct-a')).toEqual([]);
  });

  // Breaks: the first emails the user archives teach the app to hide the next one, or
  // reading a newsletter every day teaches it to mark newsletters read.
  it.each<[string, string, number, Record<string, unknown>?, boolean?]>([
    ['fewer than five different emails', 'archive', 4],
    ['mail the user only reads', 'read', 9, inbox],
    ['mail the user read on the phone and archived here', 'archive', 9, { tags: '|Archive|read|promotions|' }, false],
  ])('changes nothing because of %s', async (_what, action, count, over = {}, autoTriage = true) => {
    seedConfig({ enabled: true, autoRead: true, autoReadChosen: true, autoTriage });
    await seedHabit('acct-a', 'promotions', action, count, over);
    h.verdicts.set('sale', { categories: ['promotions'] });
    const s = await launch();
    await deliver(s, 'acct-a', 'sale');
    await until(decided('acct-a', 'sale'), 'the email to be sorted');
    expect(row('acct-a', 'sale').tags).toBe('|INBOX|promotions|');
    expect(serverOps('acct-a')).toEqual([]);
    expect(aiActions('acct-a', 'sale')).toEqual([]);
  });

  // Breaks: the mail the Inbox Agent may not touch without a tick (starred, a
  // conversation, attachments nobody opened) is hidden by the background AI instead,
  // or a change that never happened is shown as done.
  it.each<[string, Record<string, unknown>, boolean]>([
    ['a starred email', { tags: '|INBOX|starred|' }, false],
    ['an email with an attachment', { hasAttachments: true, attachmentCount: 1, attachmentNames: '["contract.pdf"]' }, false],
    ['an email from a colleague', { fromAddress: 'carol@first.test' }, false],
    ['an account whose changes cannot be queued', {}, true],
  ])('leaves %s alone and records nothing', async (_what, over, refuse) => {
    seedConfig({ enabled: true, autoRead: true, autoReadChosen: true });
    await seedHabit('acct-a', 'promotions', 'archive', 6);
    if (over.fromAddress) await storageOf('acct-a').insertEmail({ ...(await storageOf('acct-a').getEmail('past-promotions-archive-0')), id: 'known', messageId: '<known@x>', uid: 9001, threadId: 'other', fromAddress: over.fromAddress });
    if (refuse) h.accounts[0]!.engine.bulkMarkAsRead = async () => 'failed';
    h.verdicts.set('sale', { categories: ['promotions'] });
    const s = await launch();
    await deliver(s, 'acct-a', 'sale', over);
    await until(decided('acct-a', 'sale'), 'the email to be sorted');
    expect(row('acct-a', 'sale').tags).not.toContain('|read|');
    expect(serverOps('acct-a')).toEqual([]);
    expect(aiActions('acct-a', 'sale')).toEqual([]);
    expect(storageOf('acct-a').db.prepare('SELECT COUNT(*) AS n FROM agent_decisions').get()).toEqual({ n: 0 });
  });

  // Breaks: Undo in the AI Activity log changes the mail on this computer only: the phone
  // and the next sync still have it archived (or read), after the app said it was undone.
  const undo = async (s: Awaited<ReturnType<typeof launch>>, accountId: string, emailId: string) => {
    h.active = accountId;
    const { data } = await s.ipc('agent:getAgentActions', 50);
    return s.ipc('agent:undoAction', data.find((entry: { emailId: string; source: string }) => entry.emailId === emailId && entry.source === 'agent_auto').id);
  };
  it.each<[string, Record<string, unknown>, string[]]>([
    ['read', { autoRead: true, autoReadChosen: true }, ['read:INBOX:7', 'unread:INBOX:7']],
    ['archive', { autoTriage: true }, ['move:INBOX:7:Archive', 'move:Archive:70:INBOX']],
  ])('takes back an automatic "%s" on the server too', async (action, allowed, ops) => {
    seedConfig({ enabled: true, ...allowed });
    await seedHabit('acct-b', 'promotions', 'archive', 6);
    h.verdicts.set('sale', { categories: ['promotions'] });
    const s = await launch();
    await deliver(s, 'acct-b', 'sale', { uid: 7 });
    await until(decided('acct-b', 'sale'), 'the email to be sorted');
    if (action === 'archive') {
      // The server has not confirmed the move: the email has no number there yet.
      expect(await undo(s, 'acct-b', 'sale')).toEqual({ success: false, error: 'This cannot be undone yet. Try again once the account has synced.' });
      expect([row('acct-b', 'sale').folder_id, aiActions('acct-b', 'sale').length]).toEqual(['f-archive', 1]);
      await storageOf('acct-b').updateEmail('sale', { uid: 70 });
    }
    expect(await undo(s, 'acct-b', 'sale')).toMatchObject({ success: true });
    expect(serverOps('acct-b')).toEqual(ops);
    expect(row('acct-b', 'sale')).toMatchObject({ folder_id: 'f-inbox', tags: expect.stringContaining('|INBOX|') });
    expect(row('acct-b', 'sale').tags).not.toContain('|read|');
    expect(aiActions('acct-b', 'sale')).toEqual([]);
  });

  // Breaks: the user cannot find the mail the AI took out of their unread mail, or the
  // list shows mail they marked read themselves, already marked unread, or deleted.
  it('lists the mail the AI marked as read, newest first, for the account on screen', async () => {
    const s = await launch();
    const storage = storageOf('acct-a');
    const add = async (id: string, at: number, over: Record<string, unknown> = {}, action: Record<string, unknown> = {}) => {
      await deliver(s, 'acct-a', id, { tags: '|INBOX|read|', ...over });
      storage.db.prepare('UPDATE emails SET ai_actions = ? WHERE id = ?').run(JSON.stringify([{ kind: 'read', at, auto: true, ...action }]), id);
    };
    await add('older', 100);
    await add('newer', 200);
    await add('approved', 300, {}, { auto: undefined });
    await add('archived', 300, {}, { kind: 'archive' });
    await add('unread-again', 300, { tags: '|INBOX|' });
    await add('gone', 300, { tags: '|Trash|read|' });
    await add('junk', 300, { tags: '|Junk|read|' });
    storage.db.prepare("UPDATE emails SET ai_actions = 'not json' WHERE id = 'junk'").run();

    const answer = await s.ipc('pipeline:listAiMarkedRead');
    expect(answer).toMatchObject({ success: true, data: { total: 2 } });
    expect(answer.data.emails.map((email: { id: string }) => email.id)).toEqual(['newer', 'older']);
    expect(answer.data.emails[0]).toEqual({ id: 'newer', subject: 'Subject of newer', fromName: 'Sender', fromAddress: 'sender@example.test', markedAt: 200 });
    const { aiMarkedReadMail } = await import('../../../../electron/services/ai-marked-read');
    expect(aiMarkedReadMail(storage, 1)).toMatchObject({ total: 2, emails: [{ id: 'newer' }] });

    // Unreadable is not "none": the user must not be told that nothing was marked.
    h.active = 'gone-account';
    expect(await s.ipc('pipeline:listAiMarkedRead')).toEqual({ success: false, error: 'Could not load the emails the AI marked as read.' });
  });

  // Breaks: mail in a Trash or Spam of another name, and mail the user snoozed, is
  // listed and counted as waiting to be checked.
  it('leaves out mail that is out of sight, whatever its folder is called', async () => {
    const s = await launch();
    const { db } = storageOf('acct-a');
    const place = db.prepare("INSERT INTO folders (id, name, path, special_use) VALUES (?, ?, ?, ?)");
    place.run('f-bin', 'Papierkorb', 'Papierkorb', '\\Trash');
    place.run('f-bulk', 'Unerwünscht', 'Unerwünscht', '\\Junk');
    const add = async (id: string, tags: string, snoozedUntil: number | null = null) => {
      await deliver(s, 'acct-a', id, { tags });
      db.prepare('UPDATE emails SET ai_actions = ?, snooze_until = ? WHERE id = ?').run('[{"kind":"read","auto":true,"at":5}]', snoozedUntil, id);
    };
    await add('here', '|INBOX|read|');
    await add('came-back', '|INBOX|read|', 100); // its snooze is over
    await add('to-myself', '|INBOX|Sent|read|');
    await add('bin', '|Papierkorb|read|');
    await add('bulk', '|Unerwünscht|read|');
    await add('snoozed', '|INBOX|read|snoozed|', 4_000_000_000);
    const { data } = await s.ipc('pipeline:listAiMarkedRead');
    expect(data.emails.map((email: { id: string }) => email.id).sort()).toEqual(['came-back', 'here', 'to-myself']);
    expect(data.total).toBe(3);
    // Which folder is the Trash is not known: no list, instead of one that may be wrong.
    db.exec('ALTER TABLE folders RENAME COLUMN path TO gone');
    expect(await s.ipc('pipeline:listAiMarkedRead')).toEqual({ success: false, error: 'Could not load the emails the AI marked as read.' });
  });
});

describe('answers that go out by themselves', () => {
  const PERSON = 'sender@example.test';
  const ask = { categories: ['needs_response'], confidence: 0.95, should_auto_draft: true };
  const settled = () => h.sendMail.mock.calls.length + h.saveDraft.mock.calls.length > 0;

  async function autoSend(over: Record<string, unknown> = {}): Promise<Awaited<ReturnType<typeof launch>>> {
    seedConfig({ enabled: true, draftReplies: true, autoReply: true, autoActThreshold: 0.8, ...over });
    h.replyAnswer = JSON.stringify({ needs_search: false, email_searches: [], web_searches: [], subject: 'Re: hi', body: 'Yes, that works.', suggestedCc: [], reasoning: 'direct ask' });
    return launch();
  }

  // Breaks: Auto-send stops working for the people it is meant for.
  it('answers somebody the user wrote to before', async () => {
    const s = await autoSend();
    await userWrote('acct-a', PERSON);
    h.verdicts.set('ask', ask);
    await deliver(s, 'acct-a', 'ask');
    await until(settled, 'the reply');
    expect(h.sendMail).toHaveBeenCalledTimes(1);
    expect(h.sendMail.mock.calls[0]![0]).toMatchObject({ to: [PERSON] });
    expect(h.saveDraft).not.toHaveBeenCalled();
  });

  // Breaks: switching Auto-send on answers mail of the past weeks in the user's name, seconds
  // later and with nobody asked: the switch also has that mail sorted.
  it('saves only a draft for mail that came before it was switched on', async () => {
    const s = await autoSend();
    await userWrote('acct-a', PERSON);
    h.verdicts.set('old', ask).set('new', ask);
    await s.ipc('agent:setConfig', { autoReply: false });
    const before = Math.floor(Date.now() / 1000) - 60;
    await deliver(s, 'acct-a', 'old', { date: before });
    await s.ipc('agent:setConfig', { autoReply: true });
    await until(() => h.saveDraft.mock.calls.length > 0, 'the draft');
    expect(h.sendMail).not.toHaveBeenCalled();
    await deliver(s, 'acct-a', 'new');
    await until(() => h.sendMail.mock.calls.length > 0, 'the reply to the new mail');
    expect(h.sendMail.mock.calls[0]![0]).toMatchObject({ inReplyTo: '<new@example.test>' });
    expect(h.saveDraft).toHaveBeenCalledTimes(1);
  });

  // Breaks: after days with the app closed (or with a date only the sender vouches for), a
  // mail nobody expects an answer to any more gets one.
  it.each<[string, { date: number; stored: number | null }, boolean]>([
    ['over a day old', { date: -90_000, stored: 0 }, false],
    ['stored days ago with a date ahead', { date: 90_000, stored: -90_000 }, false],
    ['of this morning', { date: -20_000, stored: 0 }, true],
    ['of this morning, stored nobody knows when', { date: -20_000, stored: null }, true],
  ])('mail %s, with Auto-send on for a week', async (_what, { date, stored }, sent) => {
    const now = Math.floor(Date.now() / 1000);
    const s = await autoSend({ autoSendSince: now - 7 * 86_400 });
    await userWrote('acct-a', PERSON);
    h.verdicts.set('ask', ask);
    await storageOf('acct-a').insertEmail(mail('ask', 'asha@first.test', { date: now + date }));
    storageOf('acct-a').db.prepare('UPDATE emails SET created_at = ? WHERE id = ?').run(stored === null ? 0 : now + stored, 'ask');
    announce(s, 'ask');
    await until(settled, 'the reply or draft');
    expect([h.sendMail.mock.calls.length, h.saveDraft.mock.calls.length]).toEqual(sent ? [1, 0] : [0, 1]);
  });

  // Breaks: a stranger's mail makes the app write to them (or to an address they chose)
  // in the user's name, with nobody having read it.
  it.each<[string, Record<string, unknown>, boolean]>([
    ['a person the user never wrote to', {}, false],
    ['a Reply-To on another domain', { replyTo: 'collect@elsewhere.test' }, true],
    // A list of the sender's own company, or a stranger at the same mail provider.
    ['a Reply-To on the domain of the sender', { replyTo: 'Team <team@mail.example.test>' }, true],
    ['a Reply-To that is no address', { replyTo: 'nobody' }, true],
    ['mail that failed sender authentication', { authStatus: JSON.stringify({ spf: 'fail', dkim: 'fail', dmarc: 'fail', overall: 'fail' }) }, true],
  ])('saves only a draft for %s', async (_what, over, known) => {
    const s = await autoSend();
    if (known) await userWrote('acct-a', PERSON);
    h.verdicts.set('ask', ask);
    await deliver(s, 'acct-a', 'ask', over);
    await until(settled, 'the draft');
    expect(h.sendMail).not.toHaveBeenCalled();
    expect(h.saveDraft).toHaveBeenCalledTimes(1);
  });

  // Breaks: an answer nobody has read goes to everybody on the mail, to people who were
  // only put in Cc too. It waits as a draft, also when the user knows them all.
  it('leaves an answer to everybody to the user, whoever is in copy', async () => {
    seedConfig({ enabled: true, draftReplies: true, autoReply: true, autoActThreshold: 0.8 });
    h.replyAnswer = JSON.stringify({ needs_search: false, email_searches: [], web_searches: [], subject: 'Re: hi', body: 'Yes, that works.', suggestedCc: [], reasoning: 'direct ask' });
    const s = await launch();
    for (const address of [PERSON, 'carol@other.test']) await userWrote('acct-a', address);
    await seedHabit('acct-a', 'promotions', 'reply_all', 6);
    h.verdicts.set('ask', { categories: ['promotions'] });
    await deliver(s, 'acct-a', 'ask', { ccAddress: 'Carol <carol@other.test>' });
    await until(settled, 'the draft');
    expect(h.sendMail).not.toHaveBeenCalled();
    expect(h.saveDraft).toHaveBeenCalledTimes(1);
  });

  // Breaks: a Reply-To that only repeats the sender, as many mail programs write it, turns Auto-send off.
  it('still answers when Reply-To is the sender', async () => {
    const s = await autoSend();
    await userWrote('acct-a', PERSON);
    h.verdicts.set('ask', ask);
    await deliver(s, 'acct-a', 'ask', { replyTo: `Somebody <${PERSON.toUpperCase()}>` });
    await until(settled, 'the reply');
    expect(h.sendMail).toHaveBeenCalledTimes(1);
  });

  // Breaks: one automatic answer counts as "the user writes with them", for the person
  // answered and for everybody in copy, and allows every later one.
  it('does not count its own answers as the user writing to somebody', async () => {
    const s = await autoSend();
    const storage = storageOf('acct-a');
    await deliver(s, 'acct-a', 'first', { ccAddress: 'copied@other.test' });
    await until(decided('acct-a', 'first'), 'the first email');
    await storage.getRepositories().agent.logAction({
      id: 'auto', emailId: 'first', threadId: null, actionType: 'reply_all', actionValue: 'auto-sent', source: 'agent_auto',
      senderAddress: PERSON, timestamp: 1, createdAt: 1,
    });
    await userWrote('acct-a', PERSON); // the Sent copies of that automatic answer
    await userWrote('acct-a', 'copied@other.test');
    h.verdicts.set('ask', ask).set('ask-copied', ask);
    await deliver(s, 'acct-a', 'ask');
    await deliver(s, 'acct-a', 'ask-copied', { fromAddress: 'copied@other.test' });
    await until(() => h.saveDraft.mock.calls.length === 2, 'both drafts');
    expect(h.sendMail).not.toHaveBeenCalled();
  });

  // Breaks: the user opens another mailbox while an answer goes out, the answer is noted in
  // that mailbox, and here it later counts as the user's own mail to this person.
  it('notes its answer in the mailbox it was sent from', async () => {
    const s = await autoSend();
    await userWrote('acct-a', PERSON);
    h.sendMail.mockImplementation(async () => { h.active = 'acct-b'; return { success: true, messageId: '<sent@example.test>' }; });
    h.verdicts.set('ask', ask);
    await deliver(s, 'acct-a', 'ask');
    await until(settled, 'the reply');
    await settle();
    const noted = (id: string) => storageOf(id).db.prepare("SELECT email_id AS id FROM user_action_log WHERE action_value = 'auto-sent'").all();
    expect([noted('acct-a'), noted('acct-b')]).toEqual([[{ id: 'ask' }], []]);
  });

  // Breaks: a history that cannot be read is taken for "they know each other".
  it('saves only a draft while the history cannot be read', async () => {
    const s = await autoSend();
    await userWrote('acct-a', PERSON);
    storageOf('acct-a').db.exec('ALTER TABLE sender_stats RENAME COLUMN sent_to_count TO moved_away');
    h.verdicts.set('ask', ask);
    await deliver(s, 'acct-a', 'ask');
    await until(settled, 'the draft');
    expect(h.sendMail).not.toHaveBeenCalled();
    expect(h.saveDraft).toHaveBeenCalledTimes(1);
  });

  // Breaks: a person at mail.com is taken for a machine and gets no draft, or a no-reply
  // mailbox gets an answer nobody reads because the user once wrote to it.
  it.each<[string, string, boolean, boolean]>([
    ['anna@mail.com', 'a person at a mail provider', false, true],
    ['info@studio.test', 'a small firm the user writes with', true, true],
    ['info@studio.test', 'the same mailbox without history', false, false],
    ['noreply@studio.test', 'a no-reply mailbox the user once wrote to', true, false],
  ])('%s (%s): only people are answered, and shown as waiting for an answer', async (fromAddress, _what, known, kept) => {
    const s = await autoSend();
    if (known) await userWrote('acct-a', fromAddress);
    h.verdicts.set('ask', ask);
    await deliver(s, 'acct-a', 'ask', { fromAddress });
    await until(decided('acct-a', 'ask'), 'the email to be sorted');
    expect(row('acct-a', 'ask').tags.includes('|needs_response|')).toBe(kept);
    if (kept) await until(settled, 'the reply or draft');
    else await settle();
    expect(settled()).toBe(kept);
  });
});

describe('replies proposed while another account was on screen', () => {
  const ask = { categories: ['needs_response'], confidence: 0.95, should_auto_draft: true };
  const PERSON = 'sender@example.test';
  const waiting = (accountId: string) => storageOf(accountId).db.prepare("SELECT email_id AS id FROM agent_decisions WHERE status = 'pending' ORDER BY email_id").all().map((d: { id: string }) => d.id);

  /** `early…` need an answer and arrive in the second account while the first is on screen. */
  async function proposed(ids: string[], over: (id: string) => Record<string, unknown> = () => ({}), config: Record<string, unknown> = {}) {
    seedConfig({ enabled: true, draftReplies: true, ...config });
    h.replyAnswer = JSON.stringify({ needs_search: false, email_searches: [], web_searches: [], subject: 'Re: hi', body: 'Yes, that works.', suggestedCc: [], reasoning: 'direct ask' });
    const s = await launch();
    for (const id of ids) {
      h.verdicts.set(id, ask);
      await deliver(s, 'acct-b', id, over(id));
    }
    await until(decided('acct-b', ...ids), 'the emails to be sorted');
    await settle();
    expect(waiting('acct-b')).toEqual([...ids].sort());
    expect(h.saveDraft).not.toHaveBeenCalled();
    return s;
  }

  // Breaks: a reply proposed for the other account says it is being prepared for ever, and
  // more of them pile up under "Needs your review". Or it goes out by itself, hours late.
  it('are drafted, never sent, once the user opens that account', async () => {
    await proposed(['early'], () => ({}), { autoReply: true, autoActThreshold: 0.8 });
    await userWrote('acct-b', PERSON);
    await pollTick();
    await settle();
    expect(h.saveDraft).not.toHaveBeenCalled(); // the first account is still the one on screen
    h.active = 'acct-b';
    await pollTick();
    await until(() => h.saveDraft.mock.calls.length > 0, 'the draft');
    await settle();
    expect(h.saveDraft).toHaveBeenCalledTimes(1);
    expect(h.sendMail).not.toHaveBeenCalled();
    expect(waiting('acct-b')).toEqual([]);
  });

  // Breaks: the user looks at another account while the first reply is written, and the
  // other replies of the account they left are never drafted.
  it('wait for the user to come back when they switch accounts meanwhile', async () => {
    await proposed(['one', 'two', 'three']);
    h.active = 'acct-b';
    h.onRequest = () => { h.onRequest = null; h.active = 'acct-a'; };
    const before = h.sent.length;
    await pollTick();
    await until(() => h.sent.length > before, 'the first attempt');
    await settle(200);
    expect(h.saveDraft).not.toHaveBeenCalled(); // and nothing is written into the wrong account
    h.active = 'acct-b';
    await pollTick();
    await until(() => h.saveDraft.mock.calls.length === 2, 'the other drafts');
  });

  // Breaks: a reply the AI cannot write is asked for, and paid for, every 30 seconds.
  it('are tried once, however often the user waits', async () => {
    await proposed(['early']);
    h.active = 'acct-b';
    h.failWith = { status: 400 };
    const before = h.sent.length;
    await pollTick();
    await until(() => h.sent.length > before, 'the attempt');
    await settle(200);
    const after = h.sent.length;
    for (let i = 0; i < 3; i++) { await pollTick(); await settle(200); }
    expect(h.sent.length).toBe(after);
    expect(waiting('acct-b')).toEqual(['early']); // and stays with the user to answer
  });

  // Breaks: the 30-second check takes up a reply that is just being written, and the user
  // finds two drafts (and pays for two).
  it('are not drafted twice while a reply for the account on screen is being written', async () => {
    seedConfig({ enabled: true, draftReplies: true });
    h.replyAnswer = JSON.stringify({ needs_search: false, email_searches: [], web_searches: [], subject: 'Re: hi', body: 'Yes, that works.', suggestedCc: [], reasoning: 'direct ask' });
    const s = await launch();
    h.verdicts.set('now', ask);
    // The check runs while the provider is still thinking about the reply.
    h.onRequest = async () => { if (h.sent.length > 1) { h.onRequest = null; await pollTick(); await settle(); } };
    await deliver(s, 'acct-a', 'now');
    await until(() => h.saveDraft.mock.calls.length > 0, 'the draft');
    await settle(200);
    expect(h.saveDraft).toHaveBeenCalledTimes(1);
    expect(h.sent).toHaveLength(3); // the sorting, and one plan and one reply
  });

  // Breaks: with AI Assist off, no answer from the provider or drafting switched off, mail
  // still goes to the AI; or it writes to mail the user archived, answered or let go.
  it.each<[string, (s: Awaited<ReturnType<typeof launch>>) => Promise<unknown>, string[]]>([
    ['AI Assist is off', (s) => s.ipc('agent:setEnabled', false), ['early']],
    ['drafting is off', (s) => s.ipc('agent:setConfig', { draftReplies: false }), ['early']],
    ['the settings are not known yet', (s) => s.ipc('agent:setConfig', { assistReady: false }), ['early']],
    ['the computer sleeps', async () => { h.suspended = true; }, ['early']],
    ['a filter now keeps the AI away from it', () => storageOf('acct-b').createFilterRule({ name: 'Private', matchType: 'all', conditions: [{ field: 'from', operator: 'contains', value: 'sender@' }], actions: [{ type: 'skipAI' }], stopProcessing: false, isEnabled: true, priority: 0 }), ['early']],
    ['the filters cannot be read', async () => { storageOf('acct-b').getEnabledFilterRules = async () => { throw new Error('unreadable'); }; }, ['early']],
    ['the email was archived', () => storageOf('acct-b').updateEmail('early', { folderId: 'f-archive', tags: '|Archive|' }), ['early']],
    ['the proposal is old', async () => storageOf('acct-b').db.prepare('UPDATE agent_decisions SET proposed_at = 1000').run(), ['early']],
    ['a text was written for it already', async () => storageOf('acct-b').db.prepare("UPDATE agent_decisions SET draft_body = 'Yes.'").run(), ['early']],
    ['the proposal is not a reply', async () => storageOf('acct-b').db.prepare("UPDATE agent_decisions SET proposed_action = 'star'").run(), ['early']],
    ['the conversation moved on', () => userWrote('acct-b', PERSON, { threadId: 'thread-early', date: Math.floor(Date.now() / 1000) + 9999 }), []],
  ])('are left alone when %s', async (_what, change, left) => {
    const s = await proposed(['early']);
    await change(s);
    h.active = 'acct-b';
    const before = h.sent.length;
    await pollTick();
    await settle(200);
    expect(h.sent.length).toBe(before);
    expect(h.saveDraft).not.toHaveBeenCalled();
    expect(waiting('acct-b')).toEqual(left);
  });
});

describe('each account by its own address and name', () => {
  const ask = { categories: ['needs_response'], confidence: 0.95 };

  // Breaks: all mail of the second account loses "Needs response", because it is not
  // addressed to the first account (or to the profile address from Settings).
  it('judges mail to the second account against that account', async () => {
    seedConfig({ enabled: true });
    const s = await launch();
    await s.ipc('agent:setConfig', { userEmail: 'profile@elsewhere.test', userName: 'Asha' });
    for (const id of ['to-ben', 'to-tag', 'to-list', 'by-name', 'by-address', 'other-name']) h.verdicts.set(id, ask);
    await deliver(s, 'acct-b', 'to-ben');
    await deliver(s, 'acct-b', 'to-tag', { toAddress: 'ben+shop@second.test' });
    await deliver(s, 'acct-b', 'to-list', { toAddress: 'team@second.test' });
    // Not addressed to the user, but written to them: by the name and address of this account.
    await deliver(s, 'acct-b', 'by-name', { toAddress: 'team@second.test', cleanBody: 'Hi Ben, can you look at this?' });
    await deliver(s, 'acct-b', 'by-address', { toAddress: 'team@second.test', cleanBody: 'For ben@second.test: please confirm.' });
    await deliver(s, 'acct-b', 'other-name', { toAddress: 'team@second.test', cleanBody: 'Hi Carol, can you look at this?' });
    await until(decided('acct-b', 'to-ben', 'to-tag', 'to-list', 'by-name', 'by-address', 'other-name'), 'the mail to be sorted');
    expect(row('acct-b', 'to-ben').tags).toContain('|needs_response|');
    expect(row('acct-b', 'to-tag').tags).toContain('|needs_response|');
    expect(['by-name', 'by-address'].map((id) => row('acct-b', id).tags.includes('|needs_response|'))).toEqual([true, true]);
    expect(['to-list', 'other-name'].map((id) => row('acct-b', id).tags.includes('|needs_response|'))).toEqual([false, false]);
    const prompt = h.sent.find((text) => text.includes('Subject of to-ben'))!;
    expect(prompt).toContain('ben@second.test');
    expect(prompt).toContain('Ben');
    expect(prompt).not.toContain('asha@first.test');
    expect(prompt).not.toContain('profile@elsewhere.test');
  });

  // Breaks: a draft in the second account's Drafts folder is From the address in the
  // user's profile, and the user sends it as somebody else.
  it('writes a reply from the address of the account it is for, not the one in the profile', async () => {
    h.active = 'acct-b';
    seedConfig({ enabled: true, draftReplies: true });
    h.replyAnswer = JSON.stringify({ needs_search: false, email_searches: [], web_searches: [], subject: 'Re: hi', body: 'Yes, that works.', suggestedCc: [], reasoning: 'direct ask' });
    const s = await launch();
    await s.ipc('agent:setConfig', { userEmail: 'profile@elsewhere.test' });
    h.verdicts.set('ask', { ...ask, should_auto_draft: true });
    await deliver(s, 'acct-b', 'ask');
    await until(() => h.saveDraft.mock.calls.length > 0, 'the draft');
    expect(h.saveDraft.mock.calls[0]![0]).toMatchObject({ accountEmail: 'ben@second.test', accountId: 'acct-b' });
  });

  // Breaks: mail to a send-as address (sales@) of the account loses "Needs response"
  // and never gets a drafted reply, as if it were written to somebody else.
  it('counts mail to a send-as address of the account, not of another account', async () => {
    h.accounts[0]!.sendAs = ['asha.sales@first.test'];
    h.accounts[1]!.sendAs = ['Sales@second.test'];
    seedConfig({ enabled: true });
    const s = await launch();
    const to = { alias: 'sales@second.test', theirs: 'asha.sales@first.test' };
    for (const [id, toAddress] of Object.entries(to)) {
      h.verdicts.set(id, ask);
      await deliver(s, 'acct-b', id, { toAddress });
    }
    await until(decided('acct-b', ...Object.keys(to)), 'the mail to be sorted');
    expect(row('acct-b', 'alias').tags).toContain('|needs_response|');
    expect(row('acct-b', 'theirs').tags).not.toContain('|needs_response|');

    // Not readable for a moment: nothing is known, so the answer of the model stands.
    h.accounts[1]!.sendAs = null;
    h.verdicts.set('later', ask);
    await deliver(s, 'acct-b', 'later', { toAddress: 'sales@second.test' });
    await until(decided('acct-b', 'later'), 'the later email to be sorted');
    expect(row('acct-b', 'later').tags).toContain('|needs_response|');
  });

  // Breaks: while an account's address is not known, every "Needs response" is dropped.
  it('keeps the answer of the model when the address is unknown', async () => {
    h.accounts[1]!.email = '';
    seedConfig({ enabled: true });
    const s = await launch();
    h.verdicts.set('ask', ask);
    await deliver(s, 'acct-b', 'ask', { toAddress: 'somebody@else.test' });
    await until(decided('acct-b', 'ask'), 'the email to be sorted');
    expect(row('acct-b', 'ask').tags).toContain('|needs_response|');
  });
});

describe('the provider fails', () => {
  const key = { type: 'openai', apiKey: 'valid-now', model: 'test-model', baseUrl: 'https://provider.test/v1' };
  const banner = () => h.window.filter((m) => m.channel === 'ai-categorization:error');
  const strikes = (id: string) => row('acct-a', id).ai_agent_failure_count;
  const pass = async (minutes: number) => {
    vi.setSystemTime(Date.now() + minutes * 60_000);
    await pollTick();
    await settle();
  };

  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });

  // Breaks: an expired key or an empty balance for an hour, and all mail of that hour is
  // never sorted, with nothing saying why.
  it.each<[string, HarnessFailure, string]>([
    ['an invalid key', { status: 401 }, 'a new key'],
    ['no credit', { status: 402 }, 'a top-up at the provider, with nothing changed here'],
  ])('%s: no email is given up, the reason is shown once, and all are sorted after %3$s', async (_what, failure, repair) => {
    seedConfig({ enabled: true });
    const s = await launch();
    h.failWith = failure;
    for (const id of ['one', 'two', 'three']) await deliver(s, 'acct-a', id);
    await settle();
    for (let i = 0; i < 6; i++) await pass(10);
    expect(['one', 'two', 'three'].map((id) => row('acct-a', id).agent_status)).toEqual(['pending', 'pending', 'pending']);
    expect(['one', 'two', 'three'].map(strikes)).toEqual([0, 0, 0]);
    expect(banner()).toHaveLength(1);
    // One question per pause, not one per email and tick.
    expect(h.sent.length).toBeLessThanOrEqual(6);

    h.failWith = null;
    h.window.length = 0;
    if (repair === 'a new key') await s.ipc('pipeline:setAIConfig', key);
    for (let i = 0; i < 3; i++) await pass(repair === 'a new key' ? 1 : 10);
    await until(decided('acct-a', 'one', 'two', 'three'), 'the waiting mail to be sorted');
    expect(banner()).toEqual([]);
  });

  // Breaks: the window cannot tell mail the AI sorted from mail closed without it, so its
  // "AI is inactive" banner stays up beside a working provider, or goes without one.
  it('tells the window for which email the provider answered', async () => {
    seedConfig({ enabled: true });
    const s = await launch();
    const answered = (id: string) => h.window.find((m) => m.channel === 'pipeline:email-processed' && m.payload.emailId === id)?.payload.aiAnswered;
    await deliver(s, 'acct-a', 'sorted');
    await until(decided('acct-a', 'sorted'), 'the answer');
    await until(() => answered('sorted') !== undefined, 'the event');
    expect(answered('sorted')).toBe(true);
    await s.ipc('agent:setConfig', { enabled: false });
    await deliver(s, 'acct-a', 'closed');
    await until(() => answered('closed') !== undefined, 'the event');
    expect(answered('closed')).toBe(false);
  });

  // Breaks: an outage of the provider or the network costs each email its three tries,
  // or the provider is asked again for every email every 30 seconds.
  it.each<[string, HarnessFailure]>([
    // As Electron reports it (net.fetch), not as Node's own fetch does.
    ['the network is down', netError('ERR_INTERNET_DISCONNECTED')],
    ['the provider name cannot be looked up', netError('ERR_NAME_NOT_RESOLVED')],
    ['a Wi-Fi sign-in page answers instead', netError('ERR_CERT_AUTHORITY_INVALID')],
    ['the provider has a fault', { status: 503 }],
    ['the provider limits the rate', { status: 429 }],
  ])('%s: mail waits, and the banner goes away with the first answer', async (_what, failure) => {
    seedConfig({ enabled: true });
    const s = await launch();
    h.failWith = failure;
    for (const id of ['one', 'two', 'three', 'four']) await deliver(s, 'acct-a', id);
    for (let i = 0; i < 12; i++) await pass(5);
    expect(['one', 'two', 'three', 'four'].map(strikes)).toEqual([0, 0, 0, 0]);
    expect(row('acct-a', 'one').agent_status).toBe('pending');
    expect(banner()).toHaveLength(1);
    // Asked less and less often: every email at every pass would be 52 or more.
    expect(h.sent.length).toBeLessThan(40);

    h.failWith = null;
    h.window.length = 0;
    for (let i = 0; i < 3; i++) await pass(11);
    await until(decided('acct-a', 'one', 'two', 'three', 'four'), 'the waiting mail to be sorted');
    expect(h.window.filter((m) => m.channel === 'ai:pipeline-status')).toEqual([{ channel: 'ai:pipeline-status', payload: { available: true, reason: '' } }]);
  });

  // Breaks: the sign-in of the AI provider cannot be renewed for a while (offline, or the
  // renewal was cut short), and all mail of that time is given up unsorted.
  it.each(['TOKEN_REFRESH_NETWORK_ERROR', 'TOKEN_REFRESH_ABORTED', 'TOKEN_REFRESH_TIMEOUT'])('a sign-in that cannot be renewed (%s) costs no try, and the mail is sorted afterwards', async (code) => {
    seedConfig({ enabled: true });
    h.signIn = { fails: Object.assign(new Error('the token could not be renewed'), { code }) };
    const s = await launch();
    for (const id of ['one', 'two']) await deliver(s, 'acct-a', id);
    for (let i = 0; i < 14; i++) await pass(5);
    expect(h.sent).toEqual([]);
    expect(['one', 'two'].map((id) => [row('acct-a', id).agent_status, strikes(id)])).toEqual([['pending', 0], ['pending', 0]]);
    expect(banner()).toHaveLength(1);

    h.signIn.fails = null;
    for (let i = 0; i < 2; i++) await pass(11);
    await until(decided('acct-a', 'one', 'two'), 'the waiting mail to be sorted');
  });

  // Breaks: a Mac that wakes for seconds at night uses up the tries of the evening's
  // mail, or greets the user with "AI is inactive" although nothing is wrong.
  it('asks nothing while the computer sleeps, and a request the sleep cut off costs nothing', async () => {
    seedConfig({ enabled: true });
    const s = await launch();
    h.onRequest = () => { h.suspended = true; throw new Error('the request froze'); };
    await deliver(s, 'acct-a', 'cut-off');
    await until(() => wasSent('cut-off'), 'the request');
    h.onRequest = null;
    await deliver(s, 'acct-a', 'at-night');
    for (let i = 0; i < 12; i++) await pass(16);
    expect(h.sent).toHaveLength(1);
    expect(['cut-off', 'at-night'].map((id) => [row('acct-a', id).agent_status, strikes(id)])).toEqual([['pending', 0], ['pending', 0]]);
    expect(banner()).toEqual([]);

    h.suspended = false;
    await pass(1);
    await until(decided('acct-a', 'cut-off', 'at-night'), 'the mail to be sorted after the wake');
  });

  // Breaks: one email the provider always fails on is sent again for ever, and (when it
  // is the newest) keeps all other mail waiting.
  it('gives up on one email that fails while other mail gets through', async () => {
    seedConfig({ enabled: true });
    const s = await launch();
    h.failFor.add('poison');
    await deliver(s, 'acct-a', 'poison');
    for (let i = 0; i < 12; i++) {
      await deliver(s, 'acct-a', `fine-${i}`);
      await pass(2);
    }
    await until(decided('acct-a', 'fine-0', 'fine-11', 'poison'), 'the other mail to be sorted and the bad one closed');
    expect(strikes('poison')).toBe(s.core.MAX_AGENT_FAILURES);
    expect(row('acct-a', 'poison').ai_categories).toBeNull();
  });

  // Breaks: a wrong model name costs all new mail its verdict for good: the mail stays
  // unsorted after the user corrects the setup.
  it('queues the mail it gave up on again when the user corrects the setup, in every account', async () => {
    seedConfig({ enabled: true });
    const s = await launch();
    h.failWith = { status: 404 };
    await deliver(s, 'acct-a', 'one');
    await deliver(s, 'acct-b', 'two');
    for (let i = 0; i < 11; i++) await pass(1);
    await until(() => decided('acct-a', 'one')() && decided('acct-b', 'two')(), 'both to be given up');

    h.failWith = null;
    await s.ipc('pipeline:setAIConfig', key);
    await pass(1);
    await until(() => row('acct-a', 'one').ai_categories !== null && row('acct-b', 'two').ai_categories !== null, 'both to be sorted');
  });

  // Breaks: the provider works again and the user has just seen it answer, but the mail of
  // the outage waits up to ten more minutes, in the account on screen and in the others.
  it('sorts the waiting mail at once when its provider answers anywhere in the app', async () => {
    h.provider = { ...h.provider!, providerId: 'p1' } as typeof h.provider;
    seedConfig({ enabled: true });
    const s = await launch();
    const { tellProviderAnswered, askForWaitingMail } = await import('../../../../electron/services/ai-pipeline-signals');
    h.failWith = { status: 402 };
    await deliver(s, 'acct-a', 'one');
    await deliver(s, 'acct-b', 'two');
    for (let i = 0; i < 6; i++) await pass(10);
    expect(banner()).toHaveLength(1);
    const asked = h.sent.length;

    // An answer of another provider says nothing about this one.
    h.failWith = null;
    for (const other of [{ providerId: 'p2' }, {}, { oauthProvider: 'sarv', oauthEmail: 'asha@first.test' }]) tellProviderAnswered(other);
    await settle();
    expect(h.sent).toHaveLength(asked);

    h.window.length = 0;
    tellProviderAnswered({ providerId: 'p1' });
    await until(() => decided('acct-a', 'one')() && decided('acct-b', 'two')(), 'the waiting mail to be sorted without a wait');
    expect(h.window.filter((m) => m.channel === 'ai:pipeline-status')).toEqual([{ channel: 'ai:pipeline-status', payload: { available: true, reason: '' } }]);

    // Nothing waits any more: neither signal sends a thing.
    const done = h.sent.length;
    tellProviderAnswered({ providerId: 'p1' });
    askForWaitingMail();
    await settle();
    expect(h.sent).toHaveLength(done);
  });

  // Breaks: one account whose mailbox cannot be read keeps the waiting mail of all others
  // unsorted; or a second press sends the same email to the provider twice.
  it('goes on with the other accounts when one cannot be read, and asks about each email once', async () => {
    seedConfig({ enabled: true });
    const s = await launch();
    const { askForWaitingMail } = await import('../../../../electron/services/ai-pipeline-signals');
    h.failWith = { status: 402 };
    await deliver(s, 'acct-a', 'one');
    await deliver(s, 'acct-b', 'two');
    for (let i = 0; i < 6; i++) await pass(10);
    const asked = h.sent.length;
    h.failWith = null;
    const broken = vi.spyOn(storageOf('acct-a').getRepositories().agent, 'getEmailsPendingExtraction').mockImplementation(() => { throw new Error('SENTINEL disk'); });
    const logs = captureLogs(s.core);
    for (let i = 0; i < 2; i++) askForWaitingMail();
    await until(decided('acct-b', 'two'), 'the mail of the account that can be read');
    logs.stop();
    expect(h.sent).toHaveLength(asked + 1);
    expect(logs.containing("could not start on an account's waiting mail")).toHaveLength(2);
    expect(logs.containing('SENTINEL')).toEqual([]);
    expect(row('acct-a', 'one').agent_status).not.toBe('done');
    broken.mockRestore();
    askForWaitingMail();
    await until(decided('acct-a', 'one'), 'the other mail, once its mailbox can be read again');
  });

  // Breaks: "Process More" says nothing while mail waits, or shows no reason because the
  // banner was dismissed once; or it keeps asking a provider that is down.
  it('asks the provider once when the user wants the waiting mail sorted, and says again what is wrong', async () => {
    seedConfig({ enabled: true });
    const s = await launch();
    const { askForWaitingMail } = await import('../../../../electron/services/ai-pipeline-signals');
    h.failWith = { status: 401 };
    await deliver(s, 'acct-a', 'one');
    for (let i = 0; i < 4; i++) await pass(10);
    expect(banner()).toHaveLength(1);
    const asked = h.sent.length;
    askForWaitingMail();
    await until(() => banner().length === 2, 'the reason to be shown again');
    await settle();
    expect(h.sent).toHaveLength(asked + 1);
    expect(strikes('one')).toBe(0);

    h.failWith = null;
    askForWaitingMail();
    await until(decided('acct-a', 'one'), 'the mail to be sorted');
    // Once the pipeline has stopped, nobody is asked.
    s.svc.stopUnifiedPipeline();
    askForWaitingMail();
    await settle();
    expect(h.sent).toHaveLength(asked + 2);
  });

  // Breaks: mail an earlier version gave up on during an outage stays unsorted after the
  // update; or mail closed because AI was off, or already sorted, is sent again.
  it('queues what an earlier run gave up on with the first answer, and nothing else', async () => {
    seedConfig({ enabled: true });
    const s = await launch();
    const db = storageOf('acct-a').db;
    for (const id of ['given-up', 'closed-while-off', 'sorted']) await storageOf('acct-a').insertEmail(mail(id, 'asha@first.test'));
    db.prepare("UPDATE emails SET agent_status = 'done', extraction_status = 'done'").run();
    db.prepare("UPDATE emails SET ai_agent_failure_count = 3 WHERE id != 'closed-while-off'").run();
    db.prepare("UPDATE emails SET ai_categories = '||' WHERE id = 'sorted'").run();
    await deliver(s, 'acct-a', 'new');
    await until(decided('acct-a', 'new'), 'the new email');
    for (let i = 0; i < 3; i++) await pass(1);
    expect(wasSent('given-up')).toBe(true);
    expect(wasSent('closed-while-off')).toBe(false);
    expect(wasSent('sorted')).toBe(false);
  });

  // Breaks: the mail of an evening with AI Assist off is never sorted, although it is on
  // again; or mail the user keeps from the AI is sent, or an old reply goes out by itself.
  it.each([
    ['the settings', (s: Session, on: boolean) => s.ipc('agent:setConfig', { enabled: on, draftReplies: true, autoReply: true })],
    ['the switch alone', (s: Session, on: boolean) => s.ipc('agent:setEnabled', on)],
  ])('sorts the mail that came while AI Assist was off once it is on again (%s), in every account', async (_how, turn) => {
    seedConfig({ enabled: true, draftReplies: true, autoReply: true });
    const s = await launch();
    storageOf('acct-a').db.prepare("INSERT INTO filter_rules (id, name, conditions, actions) VALUES ('f', 'f', ?, ?)").run(
      JSON.stringify([{ field: 'from', operator: 'contains', value: 'quiet.test' }]), JSON.stringify([{ type: 'skipAI' }]),
    );
    await turn(s, false);
    await deliver(s, 'acct-a', 'one');
    await deliver(s, 'acct-a', 'quiet', { fromAddress: 'news@quiet.test' });
    await deliver(s, 'acct-b', 'two');
    await until(() => decided('acct-a', 'one', 'quiet')() && decided('acct-b', 'two')(), 'all to be closed');
    expect(h.sent).toEqual([]);

    await turn(s, true);
    await pass(1);
    await until(() => row('acct-a', 'one').ai_categories !== null && row('acct-b', 'two').ai_categories !== null, 'both to be sorted');
    expect(wasSent('quiet')).toBe(false);
    // Saving the settings again while it is on opens nothing a second time.
    const asked = h.sent.length;
    storageOf('acct-a').db.prepare("UPDATE emails SET ai_categories = NULL, ai_reasoning = NULL WHERE id = 'one'").run();
    await turn(s, true);
    await pass(2);
    expect(h.sent).toHaveLength(asked);
  });

  // Breaks: one account whose filters cannot be read keeps the mail of all accounts unsorted.
  it('sorts the other accounts when the filters of one cannot be read', async () => {
    seedConfig({ enabled: true });
    const s = await launch();
    await s.ipc('agent:setEnabled', false);
    await deliver(s, 'acct-a', 'one');
    await deliver(s, 'acct-b', 'two');
    await until(() => decided('acct-a', 'one')() && decided('acct-b', 'two')(), 'both to be closed');
    vi.spyOn(storageOf('acct-a'), 'getEnabledFilterRules').mockImplementation(() => { throw new Error('busy'); });
    await s.ipc('agent:setEnabled', true);
    await pass(1);
    await until(() => row('acct-b', 'two').ai_categories !== null, 'the other account to be sorted');
    expect(row('acct-a', 'one')).toMatchObject({ agent_status: 'done', ai_categories: null });
    expect(wasSent('one')).toBe(false);
  });

  // Breaks: mail that came while no provider was connected ("paused", the banner says)
  // stays unsorted for good, also after a restart in between; or its closing makes the
  // dashboard count it as done. A provider that is there from the start asks for nothing twice.
  it.each(['in the same run', 'after a restart'])('sorts the mail that came without a provider once there is one, %s, in every account', async (when) => {
    seedConfig({ enabled: true });
    let s = await launch();
    await s.ipc('pipeline:clearAIConfig');
    await deliver(s, 'acct-a', 'one');
    await deliver(s, 'acct-b', 'two');
    await until(() => decided('acct-a', 'one')() && decided('acct-b', 'two')(), 'both to be closed');
    expect(row('acct-a', 'one')).toMatchObject({ ai_processed_at: null, ai_categories: null });
    expect(h.sent).toEqual([]);

    if (when === 'after a restart') {
      await quit();
      s = await launch();
      await s.ipc('pipeline:clearAIConfig'); // the window says so at every launch without one
    }
    await s.ipc('pipeline:setAIConfig', key);
    await pass(1);
    await until(() => row('acct-a', 'one').ai_categories !== null && row('acct-b', 'two').ai_categories !== null, 'both to be sorted');
    const asked = h.sent.length;
    await s.ipc('pipeline:setAIConfig', key);
    await pass(2);
    expect(h.sent).toHaveLength(asked);
  });

  // Breaks: the same mail waits for the next email to arrive before it is sorted, when the
  // window had not said yet that no provider is connected.
  it('sorts it at once also when the window had said nothing about the provider', async () => {
    seedConfig({ enabled: true });
    const s = await launch();
    // The provider answered before, so nothing is queued again just because it answers.
    await deliver(s, 'acct-a', 'first');
    await until(decided('acct-a', 'first'), 'the first to be sorted');
    await s.ipc('pipeline:setAIConfig', { ...key, baseUrl: 'http://models.lan.example/v1' }); // refused: main is left with none
    await deliver(s, 'acct-a', 'one');
    await until(decided('acct-a', 'one'), 'it to be closed');
    expect(wasSent('one')).toBe(false);
    await s.ipc('pipeline:setAIConfig', key);
    await pass(1);
    await until(() => row('acct-a', 'one').ai_categories !== null, 'it to be sorted');
  });

  // Breaks: closing the app during a request costs that email a try.
  it('costs nothing when the app closes during the request', async () => {
    seedConfig({ enabled: true });
    const s = await launch();
    h.onRequest = () => { quit(); throw new Error('aborted'); };
    await deliver(s, 'acct-a', 'interrupted');
    await until(() => wasSent('interrupted'), 'the request');
    await settle();
    expect(strikes('interrupted')).toBe(0);
    expect(row('acct-a', 'interrupted').agent_status).toBe('pending');
  });

  // Breaks: closing the app costs a try for every email that was still waiting its turn.
  it('costs nothing for the mail queued behind that request either', async () => {
    seedConfig({ enabled: true });
    const s = await launch();
    let queuedAtQuit = 0;
    h.onRequest = () => {
      h.onRequest = null;
      queuedAtQuit = h.sent.length;
      quit();
      throw new Error('aborted');
    };
    await deliver(s, 'acct-a', 'interrupted');
    await deliver(s, 'acct-a', 'behind');
    await until(() => queuedAtQuit > 0, 'the request');
    await settle();
    expect(h.sent).toHaveLength(1);
    expect(['interrupted', 'behind'].map((id) => [row('acct-a', id).agent_status, strikes(id)])).toEqual([['pending', 0], ['pending', 0]]);
  });

  // Breaks: a provider's error, which can quote the prompt and so the mail, is written to
  // app.log, the file the user attaches to a bug report.
  it('writes neither the answer of the provider nor the mail to the log', async () => {
    seedConfig({ enabled: true });
    const s = await launch();
    const logs = captureLogs({ setLogSink: s.core.setLogSink, setLogLevel: s.core.setLogLevel, getLogLevel: s.core.getLogLevel });
    try {
      h.failWith = { status: 400, body: JSON.stringify({ error: { message: 'SENTINEL-prompt-echo cannot be processed' } }) };
      await deliver(s, 'acct-a', 'quoted', { subject: 'SENTINEL-subject' });
      for (let i = 0; i < 11; i++) await pass(1);
      await until(decided('acct-a', 'quoted'), 'the email to be given up');
      expect(logs.containing('Categorize failed for quoted').length).toBeGreaterThan(0);
      expect(logs.containing('SENTINEL')).toEqual([]);
      expect(logs.containing('sender@example.test')).toEqual([]);
    } finally { logs.stop(); }
  });
});

describe('new mail that gets no verdict', () => {
  const told = () => h.notify.mock.calls.map(([notice]) => notice as { emailId: string; accountId: string; noVerdict?: boolean; categories?: string[] });

  // Breaks: with "Important only" (the default) and no AI set up, no mail ever notifies.
  it.each<[string, () => void]>([
    ['AI Assist is off', () => seedConfig({ enabled: false })],
    ['no provider is set up', () => { seedConfig({ enabled: true }); h.provider = null; }],
  ])('announces it for its own account when %s', async (_what, arrange) => {
    arrange();
    const s = await launch();
    await deliver(s, 'acct-b', 'new');
    await deliver(s, 'acct-b', 'no-body-yet', { cleanBody: '', rawBody: '' });
    await until(() => told().length === 2, 'the notices');
    expect(told()).toEqual(expect.arrayContaining(['new', 'no-body-yet'].map((emailId) =>
      expect.objectContaining({ emailId, accountId: 'acct-b', noVerdict: true, categories: undefined }))));
  });

  // Breaks: mail a filter keeps away from the AI, mail the AI gave up on, or all mail
  // while the provider refuses the key, arrives in silence.
  it('announces mail skipped by a filter, given up, or waiting for the user to repair the provider', async () => {
    seedConfig({ enabled: true });
    await storageOf('acct-a').createFilterRule({
      name: 'Private', matchType: 'all', conditions: [{ field: 'from', operator: 'contains', value: 'private@' }], actions: [{ type: 'skipAI' }],
    });
    const s = await launch();
    await deliver(s, 'acct-a', 'skipped', { fromAddress: 'private@example.test' });
    await until(() => told().length === 1, 'the notice for the skipped email');
    expect(wasSent('skipped')).toBe(false);
    h.failWith = { status: 401 };
    await deliver(s, 'acct-a', 'refused');
    await until(() => told().length === 2, 'the notice while the key is refused');
    expect(told().map((notice) => [notice.emailId, notice.noVerdict])).toEqual([['skipped', true], ['refused', true]]);
  });

  // Breaks: the notice says "no verdict" while the window is only starting, and every
  // unimportant email of those seconds pings; or a sorted email is announced as unsorted.
  it('stays quiet while a verdict is still coming, and passes the verdict on', async () => {
    seedConfig({ enabled: true });
    const s = await launch();
    await s.ipc('agent:setConfig', { assistReady: false });
    await deliver(s, 'acct-a', 'early');
    await settle();
    expect(told()).toEqual([]);
    h.verdicts.set('early', { categories: ['important'] });
    await s.ipc('agent:setConfig', { enabled: true, assistReady: true });
    await pollTick();
    await until(() => told().length === 1, 'the notice');
    expect(told()[0]).toMatchObject({ emailId: 'early', accountId: 'acct-a', categories: ['important'], noVerdict: false });
  });
});

describe('new mail while the window is starting', () => {
  // Breaks: at every launch and reconnect, mail whose body is not here yet pings as "no
  // verdict" before the window has said whether AI is on.
  it('is not announced as unsorted before the window has spoken', async () => {
    seedConfig({ enabled: false });
    const s = await launch();
    await s.ipc('agent:setConfig', { assistReady: false });
    await deliver(s, 'acct-a', 'no-body-yet', { cleanBody: '', rawBody: '' });
    await settle();
    expect(h.notify).not.toHaveBeenCalled();
  });
});

describe('mail the AI thinks is spam', () => {
  const ALREADY = { success: true, data: false };

  // Breaks: Inbox mail disappears into Spam on this device only, because the model said so,
  // or the user is never told what the model thought.
  it('stays in the Inbox, unannounced, with the opinion for the open email until the user decides', async () => {
    seedConfig({ enabled: true });
    const s = await launch();
    h.verdicts.set('odd', { is_spam: true, categories: ['important'] });
    await deliver(s, 'acct-b', 'odd');
    await deliver(s, 'acct-b', 'plain');
    await until(decided('acct-b', 'odd', 'plain'), 'the mail to be sorted');
    expect(row('acct-b', 'odd')).toMatchObject({ tags: '|INBOX|', folder_id: 'f-inbox', ai_categories: '|ai-spam-opinion|' });
    expect(h.notify.mock.calls.map(([n]) => n)).toContainEqual(expect.objectContaining({ emailId: 'odd', categories: [] }));

    expect(await s.ipc('pipeline:aiSpamOpinion', 'odd', 'acct-b')).toEqual({ success: true, data: true });
    expect(await s.ipc('pipeline:aiSpamOpinion', 'plain', 'acct-b')).toEqual(ALREADY);
    expect(await s.ipc('pipeline:aiSpamOpinion', 'missing', 'acct-b')).toEqual(ALREADY);

    storageOf('acct-b').db.prepare("UPDATE emails SET spam_user_verdict = 'ham' WHERE id = 'odd'").run();
    expect(await s.ipc('pipeline:aiSpamOpinion', 'odd', 'acct-b')).toEqual(ALREADY);
    // An account that is not there is an error, never another account's answer.
    expect(await s.ipc('pipeline:aiSpamOpinion', 'odd', 'acct-gone')).toMatchObject({ success: false });
  });

  // Breaks: mail the security filter calls spam is announced, or is sorted again and again.
  it('is still filed, unannounced and closed, when the security filter says so', async () => {
    seedConfig({ enabled: true });
    const s = await launch();
    await deliver(s, 'acct-a', 'scam', { spamScore: 9 });
    await until(decided('acct-a', 'scam'), 'the email to be closed');
    expect(row('acct-a', 'scam').tags).toContain('|spam|');
    expect(h.notify).not.toHaveBeenCalled();
    expect(await s.ipc('pipeline:aiSpamOpinion', 'scam', 'acct-a')).toEqual(ALREADY);
  });
});
