import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDeferredFetchError, EMPTY_BODY, type BodyStructure, type EmailRecord, type IMAPMessage } from '@sarvinbox/core';
import { INLINE_FILES_KEY, readRecheckState, SOURCE_BODIES_KEY, SQLiteStorage, writeRecheckState } from '@sarvinbox/storage-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import {
  DEFERRED_TICKS,
  recheckStoredBodies,
  REFETCH_LIMIT,
  REREAD_TRIES,
  SOURCE_ROWS,
  STRUCTURE_BATCHES,
  STRUCTURE_ROWS,
  TICK_BUDGET_MS,
  UNANSWERED_TICKS,
  type RecheckEngine,
  type RecheckStorage,
} from '../../../../electron/services/stored-body-recheck';

/**
 * The one-time second look at mail an older version downloaded, on a real
 * database with a scripted server. It clears bodies and spends the server's
 * time, so what it must NOT do matters as much as what it does.
 */
const T0 = 1_760_000_000;
const SOURCE = 'Received: from a by b;\r\n\tTue\r\nFrom: a@example.org\r\nTo: b@example.org\r\nSubject: Scan\r\nMIME-Version: 1.0\r\nContent-Type: application/pdf\r\n\r\nJVBERi0=\r\n';

const inlinePdf: BodyStructure = {
  type: 'multipart', subtype: 'mixed',
  parts: [
    { type: 'text', subtype: 'plain' },
    { type: 'application', subtype: 'pdf', disposition: { type: 'inline', params: { filename: 'invoice.pdf' } } },
  ],
} as unknown as BodyStructure;
const plainText = { type: 'text', subtype: 'plain' } as unknown as BodyStructure;

let dir: string;
let storage: SQLiteStorage;

const store = () => storage as unknown as RecheckStorage;
const add = (id: string, over: Partial<EmailRecord> = {}) => storage.insertEmail({
  id, messageId: `<${id}@example.org>`, threadId: `t-${id}`, folderId: 'f-inbox', uid: 1, tags: '|INBOX|', subject: 'S',
  fromAddress: 'a@example.org', fromName: null, toAddress: 'b@example.org', toNames: null, ccAddress: null, ccNames: null,
  bccAddress: null, bccNames: null, replyTo: null, date: T0, receivedDate: T0, cleanBody: 'Hello', rawBody: 'Hello',
  contentType: 'text', contentHash: `h-${id}`, inReplyTo: null, references: null, priority: null, hasAttachments: false,
  attachmentCount: 0, attachmentNames: null, attachmentSizes: null, hasEmbedding: false, embeddingLastGenerated: null,
  createdAt: T0, updatedAt: T0, ...over,
} as EmailRecord);

/** Many rows at once: one transaction, or each insert waits for the disk on its own. */
const addMany = async (count: number, row: (i: number) => [string, Partial<EmailRecord>]) => {
  const { db } = store();
  db.exec('BEGIN');
  for (let i = 0; i < count; i += 1) await add(...row(i));
  db.exec('COMMIT');
};

/** A server that answers with these structures by uid and lists the file once a message is read again. */
const server = (structures: Record<number, BodyStructure>, over: Partial<RecheckEngine> = {}) => {
  const fakes = {
    isConnected: vi.fn(() => true),
    fetchHeaderMessages: vi.fn(async (_folder: string, uids: number[]) =>
      new Map(uids.filter((uid) => uid in structures).map((uid) => [uid, { uid, bodyStructure: structures[uid] } as unknown as IMAPMessage]))),
    fetchBody: vi.fn(async (id: string) => { await storage.updateEmail(id, { hasAttachments: true, attachmentCount: 1 }); }),
  };
  return Object.assign(fakes, over) as typeof fakes & RecheckEngine;
};
/** One tick on a stopped clock, so that a slow machine never uses the tick's time budget up. */
const run = async (engine: RecheckEngine, stopped = () => false) => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(T0 * 1000);
  try {
    return await recheckStoredBodies(store(), engine, stopped);
  } finally {
    clock.mockRestore();
  }
};
const pending = (key: typeof INLINE_FILES_KEY | typeof SOURCE_BODIES_KEY) => readRecheckState(store().db, key);
/** What migration v109 leaves in a mailbox that already had mail. */
const markUpgraded = (key: typeof INLINE_FILES_KEY | typeof SOURCE_BODIES_KEY) =>
  store().db.prepare("INSERT INTO email_body_metrics_state(key, value) VALUES (?, '') ON CONFLICT(key) DO UPDATE SET value = ''").run(key);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sarv-recheck-'));
  storage = new SQLiteStorage({ dbPath: join(dir, 'mail.db') });
  await storage.initialize();
  await storage.syncFolders(['INBOX', 'Work'].map((path) => ({
    id: path === 'INBOX' ? 'f-inbox' : 'f-work', name: path, path, parentId: null, uidValidity: 1, lastSyncUid: null, lastSyncTime: null,
    totalCount: 0, unreadCount: 0, specialUse: null, subscribed: true, createdAt: T0, updatedAt: T0,
  })));
});

afterEach(async () => {
  vi.useRealTimers();
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  await storage.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('stored message sources', () => {
  beforeEach(() => markUpgraded(SOURCE_BODIES_KEY));

  // Breaks: a scan opened years ago keeps showing its headers and base64.
  it('clears them so the message is downloaded again, and nothing else', async () => {
    await add('scan', { rawBody: SOURCE, cleanBody: SOURCE });
    await add('letter', { rawBody: 'From: is a word.\n\nHi', cleanBody: 'From: is a word.\n\nHi' });
    await add('page', { rawBody: '<p>Received: yesterday</p>', cleanBody: 'Received: yesterday', contentType: 'html' });
    await add('quoted', { rawBody: `Look:\n${SOURCE}`, cleanBody: `Look:\n${SOURCE}` });
    await add('empty', { rawBody: EMPTY_BODY, cleanBody: '', bodyEmpty: true });

    expect(await run(server({}))).toMatchObject({ cleared: 1 });

    expect(storage.getEmailIdsWithoutBody()).toEqual(['scan']);
    expect((await storage.getEmail('scan'))?.contentHash).not.toBe('h-scan');
    expect((await storage.getEmail('letter'))?.rawBody).toContain('From: is a word.');
    expect((await storage.getEmail('empty'))?.bodyEmpty).toBe(true);
  });

  // Breaks: a message the server never numbered (a local Sent or Drafts copy)
  // loses its only copy, because nothing can download it again.
  it.each([null, 0])('keeps the source of a message with the server number %s', async (uid) => {
    await add('local', { uid: uid as number, rawBody: SOURCE, cleanBody: SOURCE });
    expect(await run(server({}))).toMatchObject({ cleared: 0 });
    expect((await storage.getEmail('local'))?.rawBody).toBe(SOURCE);
    expect(pending(SOURCE_BODIES_KEY).pending).toBe(false);
  });

  // Breaks: a message whose source cannot be parsed is cleared and downloaded
  // again on every launch, for ever.
  it('looks once per mailbox', async () => {
    await add('scan', { rawBody: SOURCE, cleanBody: SOURCE });
    await run(server({}));
    await storage.updateEmail('scan', { rawBody: SOURCE, cleanBody: SOURCE });

    expect(await run(server({}))).toMatchObject({ cleared: 0 });
    expect((await storage.getEmail('scan'))?.rawBody).toBe(SOURCE);
  });

  // Breaks: a quit in the middle marks the rest of the mailbox as looked at.
  it('goes on where a stopped walk stood, newest first', async () => {
    await addMany(SOURCE_ROWS + 1, (i) => [`m${String(i).padStart(3, '0')}`, { uid: i + 1, date: T0 + i, rawBody: SOURCE, cleanBody: SOURCE }]);
    let checks = 0;
    const once = () => (checks += 1) > 1;

    expect(await run(server({}), once)).toMatchObject({ cleared: SOURCE_ROWS });
    expect((await storage.getEmail('m000'))?.rawBody).toBe(SOURCE); // the oldest waits
    expect(pending(SOURCE_BODIES_KEY).pending).toBe(true);
    expect(await run(server({}))).toMatchObject({ cleared: 1 });
    expect(pending(SOURCE_BODIES_KEY).pending).toBe(false);
  }, heavyTestTimeout(1_000));
});

describe('files inside the text that were never listed', () => {
  beforeEach(() => markUpgraded(INLINE_FILES_KEY));

  // Breaks: PDFs a colleague dropped into an Apple Mail message last year stay
  // invisible, or the whole mailbox is downloaded again to find them.
  it('downloads only the messages whose structure has one the row does not list', async () => {
    await add('missing', { uid: 1 });
    await add('listed', { uid: 2, hasAttachments: true, attachmentCount: 1 });
    await add('text', { uid: 3 });
    await add('never-downloaded', { uid: 4, rawBody: '', cleanBody: '' });
    await add('no-uid', { uid: null as unknown as number });
    await add('elsewhere', { uid: 1, folderId: 'f-work', tags: '|Work|' });
    const engine = server({ 1: inlinePdf, 2: inlinePdf, 3: plainText, 4: inlinePdf });

    const report = await run(engine);

    expect(engine.fetchBody.mock.calls.map((call) => call.slice(0, 3)).sort()).toEqual([['elsewhere', 'Work', 1], ['missing', 'INBOX', 1]]);
    expect(report).toMatchObject({ reread: 2, failed: 0, threadIds: expect.arrayContaining(['t-missing', 't-elsewhere']) });
    expect(engine.fetchHeaderMessages).toHaveBeenCalledWith('INBOX', expect.not.arrayContaining([0, 4]), { bodyStructure: true, throwOnFailure: true });
    expect(pending(INLINE_FILES_KEY).pending).toBe(false);
    engine.fetchHeaderMessages.mockClear();
    await run(engine);
    expect(engine.fetchHeaderMessages).not.toHaveBeenCalled(); // once per mailbox
  });

  // Breaks: a server that leaves names out of the structure hides the file for good.
  it('reads a message again when the server does not name its inline file', async () => {
    await add('unnamed', { uid: 1 });
    const nameless = structuredClone(inlinePdf) as unknown as { parts: Array<{ disposition?: { params?: unknown } }> };
    delete nameless.parts[1]!.disposition!.params;
    expect(await run(server({ 1: nameless as unknown as BodyStructure }))).toMatchObject({ reread: 1 });
  });

  // Breaks: a newly added account asks the server about every message it has just read.
  it('asks nothing in a mailbox that never held old mail', async () => {
    store().db.prepare('DELETE FROM email_body_metrics_state WHERE key = ?').run(INLINE_FILES_KEY);
    await add('new', { uid: 1 });
    const engine = server({ 1: inlinePdf });
    await run(engine);
    expect(engine.fetchHeaderMessages).not.toHaveBeenCalled();
  });

  // Breaks: one tick downloads hundreds of messages and holds up the user's own,
  // or a restart skips the ones that were still waiting.
  it('spreads the downloads over ticks and records a batch only when all of it is done', async () => {
    for (let i = 0; i < REFETCH_LIMIT + 2; i += 1) await add(`m${String(i).padStart(2, '0')}`, { uid: i + 1, date: T0 + i });
    const structures = Object.fromEntries(Array.from({ length: REFETCH_LIMIT + 2 }, (_, i) => [i + 1, inlinePdf]));
    const engine = server(structures);

    expect(await run(engine)).toMatchObject({ reread: REFETCH_LIMIT });
    expect(engine.fetchBody.mock.calls[0]![0]).toBe(`m${REFETCH_LIMIT + 1}`); // the newest first
    expect(pending(INLINE_FILES_KEY)).toEqual({ pending: true, cursor: null });
    expect(await run(engine)).toMatchObject({ reread: 2 });
    expect(engine.fetchHeaderMessages).toHaveBeenCalledTimes(1);
    expect(pending(INLINE_FILES_KEY).pending).toBe(false);
  });

  // Breaks: a cooling-down folder or a hiccup in the middle loses the message's
  // file for good, or one message that can never be read ends the walk.
  it('tries a message again on later ticks, reads the others meanwhile, and passes over one that never comes', async () => {
    await add('a', { uid: 1, date: T0 + 2 });
    await add('b', { uid: 2, date: T0 + 1 });
    const fetchBody = vi.fn(async (id: string) => {
      if (id === 'b') return undefined;
      if (fetchBody.mock.calls.length === 1) throw createDeferredFetchError('later');
      throw new Error('Command failed');
    });
    const engine = server({ 1: inlinePdf, 2: inlinePdf }, { fetchBody });

    expect(await run(engine)).toMatchObject({ reread: 1, failed: 0, threadIds: ['t-b'] });
    for (let failure = 1; failure < REREAD_TRIES; failure += 1) {
      expect(await run(engine)).toMatchObject({ reread: 0, failed: 0 });
      expect(pending(INLINE_FILES_KEY)).toEqual({ pending: true, cursor: null });
    }
    expect(await run(engine)).toMatchObject({ reread: 0, failed: 1 });
    expect(pending(INLINE_FILES_KEY).pending).toBe(false);
    expect(fetchBody.mock.calls.filter(([id]) => id === 'b')).toHaveLength(1);
  });

  // Breaks: one huge message that times out every time keeps all older mail waiting for ever.
  it('passes over a message that is put off for an hour', async () => {
    await add('a', { uid: 1 });
    const engine = server({ 1: inlinePdf }, { fetchBody: vi.fn(async () => { throw createDeferredFetchError('timeouts'); }) });
    for (let tick = 1; tick < DEFERRED_TICKS; tick += 1) expect(await run(engine)).toMatchObject({ failed: 0 });
    expect(await run(engine)).toMatchObject({ failed: 1 });
    expect(pending(INLINE_FILES_KEY).pending).toBe(false);
  });

  // Breaks: while the user has yet to sign in again, message after message is given up.
  it('waits for the sign-in, and takes "no such message" for an answer', async () => {
    await add('a', { uid: 1 });
    let refused = true;
    const engine = server({ 1: inlinePdf }, { fetchBody: vi.fn(async () => { if (refused) throw new Error('IMAP authentication failed'); return null; }) });
    for (let tick = 0; tick <= REREAD_TRIES; tick += 1) expect(await run(engine)).toMatchObject({ failed: 0 });
    refused = false;
    expect(await run(engine)).toMatchObject({ reread: 0, failed: 1, threadIds: [] });
    expect(pending(INLINE_FILES_KEY).pending).toBe(false);
  });

  // Breaks: a dropped connection counts as "this message cannot be read".
  it('keeps the message when the connection dropped while it was read', async () => {
    await add('a', { uid: 1 });
    let up = true;
    const engine = server({ 1: inlinePdf }, {
      isConnected: vi.fn(() => up),
      fetchBody: vi.fn(async () => { up = false; throw new Error('socket closed'); }),
    });
    expect(await run(engine)).toMatchObject({ failed: 0 });
    up = true;
    engine.fetchBody = vi.fn(async () => undefined);
    expect(await run(engine)).toMatchObject({ reread: 1 });
  });

  // Breaks: one folder that is gone from the server costs every other folder in
  // the batch its files, for good; or it stops the walk for ever.
  it.each([
    ['has none of its messages', () => new Map()],
    ['is refused', () => { throw Object.assign(new Error('Command failed'), { responseStatus: 'NO' }); }],
  ])('judges a folder on its own when it %s', async (_how, answer) => {
    await add('here', { uid: 1, date: T0 + 2 });
    await add('gone', { uid: 7, date: T0 + 3, folderId: 'f-work', tags: '|Work|' }); // the newest: asked about first
    await add('here-too', { uid: 2, date: T0 });
    const engine = server({});
    engine.fetchHeaderMessages.mockImplementation(async (folder, uids) =>
      folder === 'Work' ? answer() : new Map(uids.map((uid) => [uid, { uid, bodyStructure: inlinePdf } as unknown as IMAPMessage])));

    expect(await run(engine)).toMatchObject({ reread: 2 });
    for (let tick = 2; tick < UNANSWERED_TICKS; tick += 1) await run(engine);
    expect(pending(INLINE_FILES_KEY)).toEqual({ pending: true, cursor: null });
    await run(engine);
    expect(pending(INLINE_FILES_KEY).pending).toBe(false);
    expect(engine.fetchBody.mock.calls.map(([id]) => id)).toEqual(['here', 'here-too']);
    expect(engine.fetchHeaderMessages.mock.calls.filter(([folder]) => folder === 'INBOX')).toHaveLength(1);
  });

  // Breaks: passing one folder over also gives up the messages of another that
  // are still waiting to be downloaded.
  it('keeps the messages still waiting when it passes a folder over', async () => {
    await add('gone', { uid: 7, date: T0 + 3, folderId: 'f-work', tags: '|Work|' });
    await add('here', { uid: 1 });
    let busy = true;
    const engine = server({ 1: inlinePdf }, { fetchBody: vi.fn(async () => { if (busy) throw createDeferredFetchError('later'); }) });
    for (let tick = 0; tick <= UNANSWERED_TICKS; tick += 1) await run(engine);
    expect(engine.fetchHeaderMessages.mock.calls.filter(([folder]) => folder === 'Work')).toHaveLength(UNANSWERED_TICKS);
    expect(pending(INLINE_FILES_KEY)).toEqual({ pending: true, cursor: null });
    busy = false;
    expect(await run(engine)).toMatchObject({ reread: 1 });
    expect(pending(INLINE_FILES_KEY).pending).toBe(false);
  });

  // Breaks: ten minutes of bad network, or a pool that is not open yet, are taken
  // for "this folder is gone", and its mail keeps hiding its files.
  it('counts nothing while the server could not be asked, however long that lasts', async () => {
    await add('a', { uid: 1 });
    const engine = server({ 1: inlinePdf });
    const answer = engine.fetchHeaderMessages.getMockImplementation()!;
    engine.fetchHeaderMessages.mockImplementation(async () => { throw createDeferredFetchError('timeout'); });
    for (let tick = 0; tick < UNANSWERED_TICKS * 3; tick += 1) await run(engine);
    expect(pending(INLINE_FILES_KEY)).toEqual({ pending: true, cursor: null });

    engine.fetchHeaderMessages.mockImplementation(answer);
    expect(await run(engine)).toMatchObject({ reread: 1 });
    expect(pending(INLINE_FILES_KEY).pending).toBe(false);
  });

  // Breaks: one account's silent folder is counted against another account's.
  it('keeps the mailboxes of two accounts apart', async () => {
    const other = new SQLiteStorage({ dbPath: join(dir, 'other.db') });
    await other.initialize();
    const first = storage;
    try {
      await add('a', { uid: 1 });
      const silent = server({});
      for (let tick = 1; tick < UNANSWERED_TICKS; tick += 1) await run(silent);
      storage = other;
      await storage.syncFolders([{ id: 'f-inbox', name: 'INBOX', path: 'INBOX', parentId: null, uidValidity: 1, lastSyncUid: null, lastSyncTime: null, totalCount: 0, unreadCount: 0, specialUse: null, subscribed: true, createdAt: T0, updatedAt: T0 }]);
      await add('a', { uid: 1 });
      markUpgraded(INLINE_FILES_KEY);
      await run(silent);
      expect(pending(INLINE_FILES_KEY).pending).toBe(true);
    } finally {
      storage = first;
      await other.close();
    }
  });

  it('does not count silence while the connection is down', async () => {
    await add('a', { uid: 1 });
    let up = true;
    const engine = server({}, { isConnected: vi.fn(() => up), fetchHeaderMessages: vi.fn(async () => { up = false; return new Map(); }) });
    for (let tick = 0; tick < UNANSWERED_TICKS + 2; tick += 1) { up = true; await run(engine); }
    expect(pending(INLINE_FILES_KEY).pending).toBe(true);
  });

  // Breaks: the first tick after an update asks about a whole 50,000-message mailbox at once.
  it('asks about a bounded number of messages per tick', async () => {
    const many = STRUCTURE_ROWS * STRUCTURE_BATCHES + 1;
    await addMany(many, (i) => [`m${i}`, { uid: i + 1, date: T0 + i }]);
    const engine = server({ 1: plainText }, {
      fetchHeaderMessages: vi.fn(async (_folder: string, uids: number[]) => new Map(uids.map((uid) => [uid, { uid, bodyStructure: plainText } as unknown as IMAPMessage]))),
    });
    await run(engine);
    expect(engine.fetchHeaderMessages).toHaveBeenCalledTimes(STRUCTURE_BATCHES);
    expect(pending(INLINE_FILES_KEY).cursor).toMatchObject({ id: 'm1' });
  }, heavyTestTimeout(2_000));

  // Breaks: a slow server holds the tick, and quitting waits for it.
  it('starts nothing new when stopped or out of time', async () => {
    await add('a', { uid: 1 });
    const engine = server({ 1: inlinePdf });
    await run(engine, () => true);
    expect(engine.fetchHeaderMessages).not.toHaveBeenCalled();

    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(start).mockReturnValue(start + TICK_BUDGET_MS);
    await recheckStoredBodies(store(), engine, () => false);
    clock.mockRestore();
    expect(engine.fetchHeaderMessages).not.toHaveBeenCalled();
  });
});

describe('readRecheckState', () => {
  // Breaks: a database that cannot be read starts (or ends) the walk.
  it('throws when the state cannot be read, and survives an odd cursor', () => {
    writeRecheckState(store().db, INLINE_FILES_KEY, { date: 5, id: 'id with space' });
    expect(pending(INLINE_FILES_KEY)).toEqual({ pending: true, cursor: { date: 5, id: 'id with space' } });
    store().db.prepare('UPDATE email_body_metrics_state SET value = ? WHERE key = ?').run('garbage', INLINE_FILES_KEY);
    expect(pending(INLINE_FILES_KEY)).toEqual({ pending: true, cursor: null });
    store().db.exec('DROP TABLE email_body_metrics_state');
    expect(() => pending(INLINE_FILES_KEY)).toThrow();
  });
});
