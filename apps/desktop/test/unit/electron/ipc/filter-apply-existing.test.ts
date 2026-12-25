// "Also apply to matching existing emails", end to end in main: the real
// handlers, a real account database, the real durable queue and a fake server.
// Every test says what the user loses when it fails.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getLogLevel, setLogLevel, setLogSink, type FilterAction, type FilterCondition } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  account: null as any,
  withoutEngine: false,
}));
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => h.handlers.set(name, fn) } }));
vi.mock('../../../../electron/shared', () => ({
  getCurrentAccountId: () => null,
  requireStorage: () => h.account.storage,
  getSyncEngine: () => (h.withoutEngine ? null : h.account.engine()),
}));

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerFilterHandlers, SOME_NOT_FILTERED_MESSAGE } from '../../../../electron/ipc/filter-handlers';
import { openMailActionAccount, type MailActionAccount } from '../../../helpers/mail-action-harness';

// Room for a slow CI runner, never a bound on the work: see heavy-test-timeout.ts.
vi.setConfig({ testTimeout: heavyTestTimeout(900) });

const call = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!({}, ...args);
const from = (value: string): FilterCondition => ({ field: 'from', operator: 'contains', value });

let dir: string;
let a: MailActionAccount;
let logs: CapturedLogs;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'filter-existing-'));
  a = await openMailActionAccount(dir, 'a', [['Spam', '\\Junk'], ['Archive', '\\Archive'], ['Work', null]]);
  h.account = a;
  h.withoutEngine = false;
  logs = captureLogs({ getLogLevel, setLogLevel, setLogSink });
  registerFilterHandlers();
});
afterEach(async () => {
  vi.restoreAllMocks();
  logs.stop();
  await a.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Save a filter and apply it to existing mail; what main answers. */
const apply = async (conditions: FilterCondition[], actions: FilterAction[], over: { matchType?: 'all' | 'any'; enabled?: boolean } = {}) => {
  const rule = await a.storage.createFilterRule({ name: 'r', matchType: 'all', conditions, actions, ...over } as never);
  if (over.enabled === false) await a.storage.updateFilterRule(rule.id, { enabled: false });
  return call('filters:applyToExisting', rule.id);
};
const count = async (conditions: FilterCondition[], matchType: 'all' | 'any' = 'all') => (await call('filters:countMatches', { matchType, conditions })).data.count;
const tagsOf = async (id: string) => (await a.storage.getEmail(id))!.tags;

describe('which mail it touches', () => {
  // THE regression of workflow-tools-7: "From contains sarv, move to Work" moved
  // the user's own sent mail out of Sent, and brought deleted mail and spam back.
  it('is received mail: Sent, Drafts, Trash and Spam stay as they are, and are not counted', async () => {
    const boss = { fromAddress: 'boss@sarv.test' };
    const inbox = await a.receive('INBOX', boss);
    const archived = await a.receive('Archive', boss);
    const kept = Object.fromEntries(await Promise.all(['Sent', 'INBOX.Drafts', 'Trash', 'Spam'].map(async (folder) => [folder, await a.receive(folder, boss)])));
    expect(await count([from('sarv')])).toBe(2);
    expect(await apply([from('sarv')], [{ type: 'moveToFolder', value: 'Work' }])).toEqual({ success: true, data: { count: 2, failed: 0 } });
    expect(await a.folderOf(inbox)).toBe('Work');
    expect(await a.folderOf(archived)).toBe('Work');
    for (const [folder, id] of Object.entries(kept)) expect(await a.folderOf(id as string)).toBe(folder);
    await a.connect();
    expect(a.onServer('Work')).toHaveLength(2);
    for (const folder of Object.keys(kept)) expect(a.onServer(folder)).toHaveLength(1);
  });

  // Breaks: mail moved a moment ago is moved on by the filter on this computer only: its number is not known yet, and
  // without its Message-ID the server could not be told. It came back where the first move put it.
  it('is also mail whose own move still waits, and the server is told', async () => {
    const id = await a.receive('INBOX', { fromAddress: 'boss@sarv.test' });
    const { uid } = (await a.storage.getEmail(id))!;
    await a.engine().bulkMove('INBOX', [uid], 'Archive', [id]);
    await a.storage.updateEmail(id, { folderId: 'f-archive', tags: '|Archive|', uid: null } as never);
    expect(await apply([from('sarv')], [{ type: 'moveToFolder', value: 'Work' }])).toMatchObject({ data: { count: 1, failed: 0 } });
    await a.connect();
    expect([await a.folderOf(id), a.onServer('Work').length, a.onServer('Archive').length]).toEqual(['Work', 1, 0]);
  });
  // Breaks: mail without a Message-ID is moved a second time on this computer only, while the first move still waits, and counted as done.
  it('is not mail that is still being moved and could not be found afterwards', async () => {
    const boss = { fromAddress: 'boss@sarv.test' };
    const id = await a.receive('INBOX', { ...boss, messageId: '<missing-0123456789abcdef0123456789abcdef@sarvinbox.local>' });
    const other = await a.receive('INBOX', boss);
    const { uid } = (await a.storage.getEmail(id))!;
    await a.engine().bulkMove('INBOX', [uid], 'Archive', [id]);
    await a.storage.updateEmail(id, { folderId: 'f-archive', tags: '|Archive|', uid: null } as never);
    expect(await apply([from('sarv')], [{ type: 'moveToFolder', value: 'Work' }])).toMatchObject({ data: { count: 1, failed: 1 } });
    expect([await a.folderOf(id), await a.folderOf(other)]).toEqual(['Archive', 'Work']);
  });

  // Breaks: every pause in typing a Body condition starts another scan of the
  // whole mailbox beside those still running, and the app stutters until all of
  // them are done.
  it('is counted by one scan at a time: a newer count stops the older one', async () => {
    const { db } = a.storage as any;
    const id = await a.receive('INBOX', { fromAddress: 'news@shop.test' });
    const row = db.prepare('SELECT * FROM emails WHERE id = ?').get(id) as Record<string, unknown>;
    const add = db.prepare(`INSERT INTO emails (${Object.keys(row).map((key) => `"${key}"`).join(', ')}) VALUES (${Object.keys(row).map((key) => `@${key}`).join(', ')})`);
    db.transaction(() => { for (let i = 0; i < 399; i++) add.run({ ...row, id: `bulk-${i}`, message_id: `<bulk-${i}@x>`, uid: null, date: 1000 + i }); })();
    const pages: string[] = [];
    let scans = 0;
    let newer: Promise<unknown> | null = null;
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation((...args: unknown[]) => {
      const statement = prepare(args[0]);
      if (!/WHERE \(date, id\) </.test(args[0] as string)) return statement;
      const scan = String.fromCharCode(97 + scans++);
      return {
        all: (params: object) => {
          pages.push(scan);
          if (pages.length === 2) newer = ask('offer'); // typed on while the first count is under way
          return statement.all(params);
        },
      };
    });
    const body = (value: string): FilterCondition => ({ field: 'body', operator: 'contains', value });
    const ask = (value: string) => call('filters:countMatches', { matchType: 'any', conditions: [body(value), from('news@shop')] });
    expect(await ask('off')).toMatchObject({ success: false, code: 'CANCELLED' });
    expect(await newer).toEqual({ success: true, data: { count: 400 } });
    // The first one read nothing more, and the second went through the text in
    // small steps (eight full pages, and one to see that there is no more).
    expect(pages.join('')).toBe('aabbbbbbbbb');
  });

  // THE regression of workflow-tools-13: only the newest 5,000 emails were read,
  // and the page said "N matching" without saying so.
  it('is all of it, however old', async () => {
    const { db } = a.storage as any;
    const first = await a.receive('INBOX', { fromAddress: 'news@shop.test', date: 10 });
    const row = db.prepare('SELECT * FROM emails WHERE id = ?').get(first) as Record<string, unknown>;
    const columns = Object.keys(row);
    const add = db.prepare(`INSERT INTO emails (${columns.map((c) => `"${c}"`).join(',')}) VALUES (${columns.map((c) => `@${c}`).join(',')})`);
    db.transaction(() => {
      // Many share one date: a page boundary inside them must lose nobody.
      for (let i = 0; i < 5200; i++) add.run({ ...row, id: `bulk-${i}`, message_id: `<bulk-${i}@x>`, uid: null, date: 1000 + Math.floor(i / 1500) });
    })();
    expect(await count([from('news@shop')])).toBe(5201);
    expect(await apply([from('news@shop')], [{ type: 'applyLabel', value: 'Shops' }])).toEqual({ success: true, data: { count: 5201, failed: 0 } });
    expect(await tagsOf(first)).toContain('|Shops|');
    expect(db.prepare("SELECT COUNT(*) AS n FROM emails WHERE instr(tags, '|Shops|')").get()).toEqual({ n: 5201 });
  });

  // Breaks: "Body does not contain X" takes every email whose text has not been
  // downloaded, and archives or deletes it.
  it('is not mail whose text is needed and not downloaded yet', async () => {
    const withText = await a.receive('INBOX', { cleanBody: 'see you at lunch' });
    const without = await a.receive('INBOX', { cleanBody: '', rawBody: '' });
    const conditions: FilterCondition[] = [{ field: 'body', operator: 'notContains', value: 'unsubscribe' }];
    expect(await count(conditions)).toBe(1);
    expect(await apply(conditions, [{ type: 'archive' }])).toMatchObject({ success: true, data: { count: 1 } });
    expect(await a.folderOf(withText)).toBe('Archive');
    expect(await a.folderOf(without)).toBe('INBOX');
  });

  // Breaks: a scan sent without a word looks like mail not downloaded yet, so a
  // filter with a Body condition skips it for ever and never says so.
  it('is also mail that was read and has no text', async () => {
    const scan = await a.receive('INBOX', { cleanBody: '', rawBody: '\n', bodyEmpty: true });
    const conditions: FilterCondition[] = [{ field: 'body', operator: 'notContains', value: 'unsubscribe' }];
    expect(await count(conditions)).toBe(1);
    expect(await apply(conditions, [{ type: 'archive' }])).toMatchObject({ success: true, data: { count: 1 } });
    expect(await a.folderOf(scan)).toBe('Archive');
  });

  // Breaks: the page says "(1 matching)" and then "applied to 0" for a filter
  // that is switched off for new mail.
  it('is the counted mail also when the filter is switched off', async () => {
    const id = await a.receive('INBOX', { fromAddress: 'news@shop.test' });
    expect(await apply([from('news')], [{ type: 'archive' }], { enabled: false })).toMatchObject({ success: true, data: { count: 1 } });
    expect(await a.folderOf(id)).toBe('Archive');
  });
});

describe('the server hears of it', () => {
  // THE regression of workflow-tools-13: applied offline, nothing was queued, and
  // the next sync brought every email back to the Inbox.
  it('also when it was applied offline and the app was closed after', async () => {
    const ids = await Promise.all([1, 2].map((n) => a.receive('INBOX', { fromAddress: `news${n}@shop.test` })));
    expect(await apply([from('shop')], [{ type: 'markRead' }, { type: 'star' }, { type: 'archive' }])).toEqual({ success: true, data: { count: 2, failed: 0 } });
    for (const id of ids) expect((await tagsOf(id)).split('|').filter(Boolean).sort()).toEqual(['Archive', 'read', 'starred']);
    expect(a.onServer('INBOX')).toHaveLength(2);
    a.restart();
    await a.connect();
    expect(a.onServer('INBOX')).toHaveLength(0);
    expect(a.onServer('Archive')).toHaveLength(2);
    for (const uid of [1, 2]) expect(a.server.flagsOf('Archive', uid).sort()).toEqual(['\\Flagged', '\\Seen']);
  });

  // Breaks: "move to Work" with "delete" sends two moves of one message, and
  // which one wins depends on the server.
  it('of the one move an email ends up making', async () => {
    const id = await a.receive('INBOX', { fromAddress: 'news@shop.test' });
    await a.connect();
    const engine = a.engine();
    const moves = (['bulkMove', 'bulkMoveToTrash', 'bulkArchive', 'bulkMoveToSpam'] as const).map((method) => vi.spyOn(engine, method));
    h.account = { ...a, engine: () => engine };
    expect(await apply([from('news')], [{ type: 'archive' }, { type: 'moveToFolder', value: 'Work' }, { type: 'delete' }])).toMatchObject({ success: true });
    expect(moves.map((spy) => spy.mock.calls.length)).toEqual([0, 1, 0, 0]);
    expect(await a.folderOf(id)).toBe('Trash');
    expect(a.onServer('Trash')).toHaveLength(1);
  });

  it.each<[FilterAction, string]>([
    [{ type: 'moveToSpam' }, 'Spam'], [{ type: 'delete' }, 'Trash'], [{ type: 'archive' }, 'Archive'], [{ type: 'moveToFolder', value: 'Work' }, 'Work'],
  ])('and moves it to the folder it is in here: %o', async (action, folder) => {
    const id = await a.receive('INBOX', { fromAddress: 'news@shop.test' });
    await a.connect();
    await apply([from('news')], [action]);
    expect(await a.folderOf(id)).toBe(folder);
    expect(a.onServer(folder)).toHaveLength(1);
    expect(a.onServer('INBOX')).toHaveLength(0);
  });

  // Breaks: applying it twice (or after half a run) moves or flags again.
  it('once: a second run has nothing to do', async () => {
    await a.receive('INBOX', { fromAddress: 'news@shop.test' });
    await a.connect();
    await apply([from('news')], [{ type: 'markRead' }, { type: 'archive' }]);
    const persist = vi.spyOn(a.storage, 'updateEmail');
    expect(await apply([from('news')], [{ type: 'markRead' }, { type: 'archive' }])).toEqual({ success: true, data: { count: 1, failed: 0 } });
    expect(persist).not.toHaveBeenCalled();
  });
});

describe('a failure is said', () => {
  // THE regression: every failure was swallowed and the page said "applied to N".
  it('with what was done and what was not, and the emails are as they were', async () => {
    const inInbox = await a.receive('INBOX', { fromAddress: 'news@shop.test', tags: '|INBOX|' });
    const inWork = await a.receive('Work', { fromAddress: 'news@shop.test' });
    const engine = a.engine();
    vi.spyOn(engine, 'bulkArchive').mockImplementation(async (path) => { if (path === 'INBOX') throw new Error('disk full /Users/sentinel'); return 'queued'; });
    h.account = { ...a, engine: () => engine };
    expect(await apply([from('news')], [{ type: 'archive' }])).toEqual({ success: false, error: SOME_NOT_FILTERED_MESSAGE, data: { count: 1, failed: 1 } });
    expect(await a.storage.getEmail(inInbox)).toMatchObject({ tags: '|INBOX|', folderId: 'f-inbox' });
    expect((await a.storage.getEmail(inInbox))!.uid).toBeGreaterThan(0);
    expect(await a.folderOf(inWork)).toBe('Archive');
    expect(logs.containing('sentinel')).toEqual([]);
  });

  it.each([['throws', async () => { throw new Error('x'); }], ['is refused', async () => 'failed' as const]])('when a flag %s', async (_how, flag) => {
    const id = await a.receive('INBOX', { fromAddress: 'news@shop.test', tags: '|INBOX|' });
    const engine = a.engine();
    vi.spyOn(engine, 'bulkMarkAsRead').mockImplementation(flag);
    h.account = { ...a, engine: () => engine };
    expect(await apply([from('news')], [{ type: 'markRead' }, { type: 'archive' }])).toMatchObject({ success: false, data: { count: 0, failed: 1 } });
    expect(await tagsOf(id)).toBe('|INBOX|');
  });

  // Breaks: an account with no queue yet is changed here only; the next sync undoes it.
  it('when there is nowhere to queue the change, while a label, which is kept here, still goes on', async () => {
    const id = await a.receive('INBOX', { fromAddress: 'news@shop.test', tags: '|INBOX|' });
    h.withoutEngine = true;
    expect(await apply([from('news')], [{ type: 'archive' }])).toMatchObject({ success: false, data: { count: 0, failed: 1 } });
    expect(await a.folderOf(id)).toBe('INBOX');
    expect(await apply([from('news')], [{ type: 'applyLabel', value: 'Shops' }])).toMatchObject({ success: true, data: { count: 1 } });
    expect(await tagsOf(id)).toBe('|INBOX|Shops|');
  });

  // Breaks: the database fails on page two and the user is told nothing was applied.
  it('as partly done when the reading breaks off', async () => {
    for (let i = 0; i < 3; i++) await a.receive('INBOX', { fromAddress: 'news@shop.test', cleanBody: 'news', date: 100 + i });
    const conditions: FilterCondition[] = [{ field: 'body', operator: 'contains', value: 'news' }];
    const db = (a.storage as any).db;
    const prepare = db.prepare.bind(db);
    // Pages of one, so there is a second page to fail on.
    let pages = 0;
    vi.spyOn(db, 'prepare').mockImplementation((sql: any) => {
      if (!/LIMIT 200/.test(sql)) return prepare(sql);
      const statement = prepare(sql);
      return { all: (params: object) => { pages += 1; if (pages > 1) throw new Error('locked /Users/sentinel'); return Array.from({ length: 200 }, () => statement.all(params)[0]); } };
    });
    expect(await apply(conditions, [{ type: 'applyLabel', value: 'X' }])).toMatchObject({ success: false, error: SOME_NOT_FILTERED_MESSAGE, data: { count: 200, failed: 0 } });
    expect(logs.containing('sentinel')).toEqual([]);
  });

  it('as not applied when nothing could be read', async () => {
    vi.spyOn(a.storage, 'getFolders').mockRejectedValue(new Error('locked'));
    expect(await apply([from('news')], [{ type: 'archive' }])).toEqual({ success: false, error: 'Could not apply the filter to existing emails.' });
    expect(await call('filters:countMatches', { matchType: 'all', conditions: [from('x')] })).toMatchObject({ success: false });
  });
});
