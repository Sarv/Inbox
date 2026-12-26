import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { decided, deliver, h, launch, pollTick, quit, row, seedConfig, setUp, settle, storageOf, tearDown, until, userWrote, type Session } from '../../../helpers/pipeline-harness';

// The user switches AI Assist (or "Draft replies") off while the background AI is in the
// middle of a mail. What breaks if this file goes red: more of the mail goes to the AI
// after the switch, a draft appears that nobody wants, or a reply is SENT in the user's
// name after they said no. The real pipeline, agent handlers and account databases.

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

beforeEach(setUp);
afterEach(tearDown);

const PERSON = 'sender@example.test';
const ASK = { categories: ['needs_response'], confidence: 0.95, should_auto_draft: true };
const PLAN_AND_REPLY = JSON.stringify({ needs_search: false, email_searches: [], web_searches: [], subject: 'Re: hi', body: 'Yes, that works.', suggestedCc: [], reasoning: 'direct ask' });
const SORTING = 1;
const PLANNING = 2;
const WRITING = 3;

const decision = () => storageOf('acct-a').db.prepare("SELECT status, COALESCE(draft_body, '') AS body FROM agent_decisions WHERE email_id = 'ask'").get() as { status: string; body: string };

/** Run `change` inside the given request to the provider: it was sent, its answer is still to come. */
function during(request: number, change: () => unknown): void {
  h.onRequest = async () => { if (h.sent.length === request) await change(); };
}

/** A known person asks something; Draft replies and Auto-send are on. */
async function start(): Promise<Session> {
  seedConfig({ enabled: true, draftReplies: true, autoReply: true, autoActThreshold: 0.8 });
  h.replyAnswer = PLAN_AND_REPLY;
  h.verdicts.set('ask', ASK);
  const s = await launch();
  await userWrote('acct-a', PERSON);
  return s;
}

const OFF: Array<[string, (s: Session) => Promise<unknown>]> = [
  ['AI Assist', (s) => s.ipc('agent:setConfig', { enabled: false })],
  ['Draft replies', (s) => s.ipc('agent:setConfig', { draftReplies: false })],
  // Remove, in Settings: the window tells main on this channel, and AI Assist stays on.
  ['the provider', (s) => s.ipc('pipeline:clearAIConfig')],
];

describe('a reply is being written when the user switches it off', () => {
  // Breaks: the mail goes to the AI once or twice more after the switch, a draft appears,
  // or with Auto-send on the reply leaves in the user's name.
  it.each(OFF.flatMap(([what, off]) => [
    [what, 'planned', PLANNING, off] as const,
    [what, 'written', WRITING, off] as const,
  ]))('%s off while it is %s: no further request, no draft, nothing sent', async (_what, _stage, request, off) => {
    const s = await start();
    during(request, () => off(s));
    await deliver(s, 'acct-a', 'ask');
    await until(() => h.sent.length === request, 'the request the user interrupts');
    await settle(200);
    expect(h.sent).toHaveLength(request);
    expect(h.sendMail).not.toHaveBeenCalled();
    expect(h.saveDraft).not.toHaveBeenCalled();
    // Nor is the text the AI wrote kept for later: the proposal simply waits.
    expect(decision()).toEqual({ status: 'pending', body: '' });
  });

  // Breaks: a proposal whose mail was just sorted starts a reply although AI Assist went
  // off with the sorting request still open.
  it('starts no reply when AI Assist went off while the mail was sorted', async () => {
    const s = await start();
    during(SORTING, () => s.ipc('agent:setEnabled', false));
    await deliver(s, 'acct-a', 'ask');
    await until(decided('acct-a', 'ask'), 'the email to be sorted');
    await settle(200);
    expect(h.sent).toHaveLength(SORTING);
    expect(h.sendMail).not.toHaveBeenCalled();
    expect(h.saveDraft).not.toHaveBeenCalled();
  });

  // Breaks: an SMTP server that refuses the reply leads to the Drafts copy, which used to
  // be written although the user switched AI Assist off during those seconds.
  it('writes no draft when the switch goes off while a send is failing', async () => {
    const s = await start();
    h.sendMail.mockImplementation(async () => { await s.ipc('agent:setConfig', { enabled: false }); return { success: false, transient: true }; });
    await deliver(s, 'acct-a', 'ask');
    await until(() => h.sendMail.mock.calls.length > 0, 'the send that fails');
    await settle(200);
    expect(h.saveDraft).not.toHaveBeenCalled();
  });

  // Breaks: the request is repeated on its own after a fault of the provider, with the
  // whole mail in it, minutes after AI Assist went off.
  it('does not repeat a failed request once the switch is off', async () => {
    const s = await start();
    during(PLANNING, async () => { h.failWith = { status: 503 }; await s.ipc('agent:setConfig', { enabled: false }); });
    await deliver(s, 'acct-a', 'ask');
    await until(() => h.sent.length === PLANNING, 'the request that fails');
    for (let i = 0; i < 4; i++) { await pollTick(); await settle(); }
    expect(h.sent).toHaveLength(PLANNING);
  });

  // Breaks: switching off and on again loses the reply for good, or sends it by itself
  // long after the mail came.
  it('drafts it, and does not send it, once the switch is on again', async () => {
    const s = await start();
    during(PLANNING, () => s.ipc('agent:setConfig', { enabled: false }));
    await deliver(s, 'acct-a', 'ask');
    await until(() => h.sent.length === PLANNING, 'the request the user interrupts');
    await settle(200);
    h.onRequest = null;
    await s.ipc('agent:setConfig', { enabled: true });
    await pollTick();
    await until(() => h.saveDraft.mock.calls.length > 0, 'the draft');
    await settle();
    expect(h.saveDraft).toHaveBeenCalledTimes(1);
    expect(h.sendMail).not.toHaveBeenCalled();
    expect(decision().status).toBe('auto');
  });

  // Breaks: closing the app during a reply writes the draft, or reports a fault of the
  // provider, from an app that is no longer there.
  it('is dropped when the app closes', async () => {
    const s = await start();
    during(WRITING, () => quit());
    await deliver(s, 'acct-a', 'ask');
    await until(() => h.sent.length === WRITING, 'the request the quit interrupts');
    await settle(200);
    expect(h.sendMail).not.toHaveBeenCalled();
    expect(h.saveDraft).not.toHaveBeenCalled();
  });

  // Breaks: the fix stops replies that nobody switched off.
  it('is sent as before when nothing was switched', async () => {
    const s = await start();
    await deliver(s, 'acct-a', 'ask');
    await until(() => h.sendMail.mock.calls.length > 0, 'the reply');
    expect(h.sent).toHaveLength(WRITING);
  });
});

describe('mail waits to be sorted when the user switches AI Assist off', () => {
  // Breaks: mail that arrived together is queued one behind the other, and all of it still
  // goes to the AI after the switch, in every account.
  it('sends none of the mail still in the queue, and closes it as "AI is off"', async () => {
    seedConfig({ enabled: true });
    const s = await launch();
    during(SORTING, () => s.ipc('agent:setConfig', { enabled: false }));
    await deliver(s, 'acct-a', 'one');
    await deliver(s, 'acct-a', 'two');
    await deliver(s, 'acct-b', 'three');
    await until(() => h.sent.length === SORTING, 'the first request');
    await settle(200);
    await pollTick();
    await until(() => decided('acct-a', 'one', 'two')() && decided('acct-b', 'three')(), 'all mail to be closed');
    expect(h.sent).toHaveLength(SORTING);
    expect(row('acct-a', 'two').ai_agent_failure_count).toBe(0);
  });

  // Breaks: a request the provider failed is repeated with the mail in it although AI
  // Assist is off by then, or the mail is taken for one the provider cannot sort.
  it('does not repeat a failed request, and holds nothing against the mail', async () => {
    seedConfig({ enabled: true });
    const s = await launch();
    during(SORTING, async () => { h.failWith = { status: 503 }; await s.ipc('agent:setConfig', { enabled: false }); });
    await deliver(s, 'acct-a', 'one');
    await until(() => h.sent.length === SORTING, 'the request that fails');
    for (let i = 0; i < 3; i++) { await pollTick(); await settle(); }
    await until(decided('acct-a', 'one'), 'the mail to be closed');
    expect(h.sent).toHaveLength(SORTING);
    expect(row('acct-a', 'one').ai_agent_failure_count).toBe(0);
    expect(h.window.filter((m) => m.channel === 'ai-categorization:error')).toEqual([]);
  });
});
