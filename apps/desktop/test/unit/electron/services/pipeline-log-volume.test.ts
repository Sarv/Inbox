import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { decided, deliver, h, launch, mail, pollTick, row, seedConfig, setUp, settle, storageOf, tearDown, until, type Session } from '../../../helpers/pipeline-harness';

// How much the background AI writes to app.log for ordinary mail. What breaks if this
// file goes red: a first sync with the AI off writes one warning per email, thousands of
// synchronous lines that slow the app down and bury the warnings that mean something.
// The real pipeline, agent handlers and account databases.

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

let logs: CapturedLogs;
beforeEach(setUp);
afterEach(async () => { logs?.stop(); vi.restoreAllMocks(); await tearDown(); });

const IDS = Array.from({ length: 12 }, (_, index) => `m${index}`);
const naming = (...ids: string[]) => logs.lines.filter((line) => ids.some((id) => new RegExp(`\\b${id}\\b`).test(line)));

async function start(config: Record<string, unknown>): Promise<Session> {
  seedConfig(config);
  const s = await launch();
  logs = captureLogs({ setLogSink: s.core.setLogSink, setLogLevel: s.core.setLogLevel, getLogLevel: s.core.getLogLevel }, { level: 'info' });
  return s;
}

describe('mail that gets no verdict', () => {
  // Breaks: "categorization ai-off for <id> … giving up" once per email, as a warning.
  it.each([
    ['AI Assist is off', { enabled: false }, false, 'finished, AI Assist is off: 12'],
    ['no provider is connected', { enabled: true }, true, 'finished, no AI provider is connected: 12'],
  ])('is counted in one line a minute when %s', async (_what, config, withoutProvider, summary) => {
    if (withoutProvider) h.provider = null;
    const s = await start(config);
    for (const id of IDS) await deliver(s, 'acct-a', id);
    await until(decided('acct-a', ...IDS), 'the mail to be finished');
    await settle();
    expect(naming(...IDS)).toEqual([]);
    await pollTick(60_000);
    const summaries = logs.containing('mail without an AI verdict');
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toContain(summary);
    expect(summaries[0]).toMatch(/INFO/i);
    // Nothing new, nothing written.
    await pollTick(120_000);
    expect(logs.containing('mail without an AI verdict')).toHaveLength(1);
  });

  // Breaks: what was counted in the last minute is lost when the app is closed.
  it('is counted at once when the work stops', async () => {
    const s = await start({ enabled: false });
    await deliver(s, 'acct-a', 'm0');
    await until(decided('acct-a', 'm0'), 'the mail to be finished');
    s.svc.stopUnifiedPipeline();
    expect(logs.containing('finished, AI Assist is off: 1')).toHaveLength(1);
  });

  // Breaks: a real failure of one email is no longer in the log at all.
  it('is still named when the AI answered and its answer for this email cannot be used', async () => {
    const s = await start({ enabled: true });
    h.onRequest = async () => { throw new Error('SENTINEL'); };
    await deliver(s, 'acct-a', 'm0');
    await until(() => logs.containing('leaving agent_status pending').length > 0, 'the warning');
    expect(naming('m0').some((line) => line.includes('call-failure') && /WARN/i.test(line))).toBe(true);
  });
});

describe('mail that stays stuck', () => {
  // Breaks: the same three rows are written every two minutes for a week.
  it('is named once, and again when another one is stuck', async () => {
    await start({ enabled: true });
    let ahead = 0;
    const now = Date.now;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + ahead);
    const minutes = async (count: number) => { for (let i = 0; i < count * 2; i++) { ahead += 30_000; await pollTick(); await settle(10); } };
    const stuck = async (id: string) => {
      await storageOf('acct-a').insertEmail(mail(id, 'acct-a@example.test', { cleanBody: '', rawBody: '' }));
      expect(row('acct-a', id).agent_status).toBe('pending');
    };
    const written = () => logs.containing('still stuck after heal');
    await stuck('m0');
    await minutes(7);
    expect(written()).toHaveLength(1);
    expect(written()[0]).toContain('m0(no-body)');
    await stuck('m1');
    await minutes(7);
    expect(written()).toHaveLength(2);
    expect(written()[1]).toContain('m1(no-body)');
  });
});
