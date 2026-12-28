import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { labelsDue, labelSettled, waitWithLabel } from '../../../../electron/services/label-mirror-retries';
import { h, launch, mail, pollTick, row, seedConfig, setUp, settle, storageOf, tearDown, until } from '../../../helpers/pipeline-harness';

// How often the app asks a mail server for a category label that did not go through. A
// released version asked for the same one every 30 seconds for more than five hours.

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

const MINUTE = 60_000;

describe('when a label is asked for again', () => {
  const rows = (...ids: string[]) => (limit: number) => ids.slice(0, limit).map((id) => ({ id }));
  const ids = (due: Array<{ id: string }>) => due.map((row) => row.id);

  // Breaks: a label that keeps failing is asked for all day, or never again after an hour offline.
  it('waits 1, 2, 4 ... minutes, never more than an hour, and starts over once it is settled', () => {
    const storage = {};
    let now = 0;
    for (const minutes of [1, 2, 4, 8, 16, 32, 60, 60]) {
      waitWithLabel(storage, 'a', now);
      expect(ids(labelsDue(storage, 5, rows('a'), now + minutes * MINUTE - 1))).toEqual([]);
      now += minutes * MINUTE;
      expect(ids(labelsDue(storage, 5, rows('a'), now))).toEqual(['a']);
    }
    labelSettled(storage, 'a');
    waitWithLabel(storage, 'a', now);
    expect(ids(labelsDue(storage, 5, rows('a'), now + MINUTE))).toEqual(['a']);
  });

  // Breaks: a few new messages that keep failing hide all older mail from the poll, or an account waits for another.
  it('passes over the waiting ones to older mail, for each account by itself', () => {
    const [first, second] = [{}, {}];
    waitWithLabel(first, 'a', 0);
    waitWithLabel(first, 'b', 0);
    expect(ids(labelsDue(first, 2, rows('a', 'b', 'c', 'd', 'e'), 1))).toEqual(['c', 'd']);
    expect(ids(labelsDue(second, 2, rows('a', 'b', 'c', 'd', 'e'), 1))).toEqual(['a', 'b']);
  });

  // Breaks: the waits of deleted mail pile up for as long as the app runs, and each poll reads that many rows more.
  it('forgets mail that is no longer waiting for a label', () => {
    const storage = {};
    waitWithLabel(storage, 'gone', 0);
    labelsDue(storage, 1, rows('other'), 1);
    const read = vi.fn(rows('other'));
    labelsDue(storage, 1, read, 2);
    expect(read).toHaveBeenCalledWith(1);
  });
});

describe('the poll that sets the labels still missing', () => {
  let now = 0;
  beforeEach(async () => {
    await setUp();
    now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(async () => { vi.restoreAllMocks(); await tearDown(); });

  /** An account whose server answers each label with `answer(uid)`; its mail is already sorted. */
  async function start(answer: (uid: number) => string | Error, accountId = 'acct-a') {
    seedConfig({ enabled: true });
    const s = await launch();
    s.svc.setCategoryLabelConfig({ enabled: true, folderMode: 'copy' });
    const asked: number[] = [];
    h.accounts.find((a) => a.id === accountId)!.engine = {
      isConnected: () => true, fetchUidByMessageId: async () => null,
      operationQueue: {
        isGmailCapable: () => false, migrateOldCategoryLabels: async () => undefined,
        applyCategoryLabels: async (_folder: string, uid: number) => {
          asked.push(uid);
          const result = answer(uid);
          if (result instanceof Error) throw result;
          return result;
        },
      },
    };
    const sorted = async (id: string): Promise<number> => {
      const email = mail(id, 'asha@first.test');
      await storageOf(accountId).insertEmail(email);
      storageOf(accountId).db.prepare("UPDATE emails SET extraction_status = 'done', agent_status = 'done', label_status = 'pending', ai_categories = '|invoice|' WHERE id = ?").run(id);
      return email.uid!;
    };
    const tick = async (): Promise<void> => { now += 30_000; await pollTick(); await settle(); };
    return { asked, sorted, tick, status: (id: string) => row(accountId, id).label_status };
  }
  const gone = () => Object.assign(new Error('The selected message no longer exists'), { code: 'MESSAGE_NOT_FOUND' });

  // Breaks: a message deleted on another device is asked for every 30 seconds until the app quits (589 times in one log).
  it('asks once for a message the server no longer has, and goes on with the others', async () => {
    const t = await start((uid) => (uid === missing ? gone() : 'success'));
    const [ok, missing] = [await t.sorted('kept'), await t.sorted('missing')];
    await t.tick();
    await until(() => t.status('kept') === 'done' && t.status('missing') === 'done', 'both to be settled');
    for (let i = 0; i < 10; i++) await t.tick();
    expect(t.asked.sort((a, b) => a - b)).toEqual([ok, missing]);
  });

  // Breaks: a server that refuses for a while is asked all day long, or the label never arrives once it accepts again.
  it.each([['a failure that may pass', () => new Error('server busy')], ['a label that is only queued', () => 'queued']])('asks less and less often after %s, and still sets the label', async (_what, first) => {
    let accepts = false;
    const t = await start(() => (accepts ? 'success' : first()));
    await t.sorted('later');
    for (let i = 0; i < 20; i++) await t.tick(); // ten minutes
    expect(t.asked.length).toBeGreaterThanOrEqual(3);
    expect(t.asked.length).toBeLessThanOrEqual(5);
    expect(t.status('later')).toBe('pending');
    accepts = true;
    for (let i = 0; i < 20 && t.status('later') !== 'done'; i++) await t.tick();
    expect(t.status('later')).toBe('done');
  });

  // Breaks: a dozen new messages that keep failing leave all older mail of that account without labels.
  it('reaches older mail behind a dozen that keep failing, on a second account as well', async () => {
    const t = await start((uid) => (uid === older ? 'success' : new Error('server busy')), 'acct-b');
    const older = await t.sorted('older');
    for (let i = 0; i < 12; i++) await t.sorted(`stuck-${i}`);
    await t.tick();
    await t.tick();
    expect(t.asked).toContain(older);
    expect(t.status('older')).toBe('done');
  });

  // Breaks: one deleted message stops "Apply to recent mail" for everything older than it.
  it('labels recent mail on request past a message that is gone', async () => {
    const t = await start((uid) => (uid === missing ? gone() : 'success'));
    const ok = await t.sorted('kept');
    const missing = await t.sorted('missing');
    storageOf('acct-a').db.prepare("UPDATE emails SET tags = '|INBOX|invoice|'").run();
    const { backfillCategoryLabels } = await import('../../../../electron/services/unified-pipeline-service');
    expect(await backfillCategoryLabels(50)).toMatchObject({ labeled: 1 });
    expect(t.asked).toEqual([missing, ok]);
  });
});
