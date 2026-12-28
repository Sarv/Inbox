import { getLogLevel, setLogLevel, setLogSink, sleep } from '@sarvinbox/core';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs, type CapturedLogs } from '../../../core/src/test-support/log-capture';
import { IMAGE_LINKS_CHECKED_KEY, LeftoverSweep, type LeftoverSweepTimings } from '../../src/leftover-sweep';
import { recordMissingImageLinks, unreferencedImages } from '../../src/repositories/inline-image-store';
import { newMigratedDb } from '../../src/test-support/test-db';

// What breaks if this file fails: pictures of deleted mail stay on the computer for
// as long as the account does, or, far worse, a picture some mail still shows is
// deleted. There is no second copy of it anywhere.

const FAST: Partial<LeftoverSweepTimings> = { startDelayMs: 0, graceMs: 0, everyMs: 60_000, dutyCycle: 1 };
const hash = (n: number) => n.toString(16).padStart(32, '0');

let db: Database.Database;
let logs: CapturedLogs;
const sweeps: LeftoverSweep[] = [];

function addMail(id: string, body: string, links: string[] = []): void {
  db.exec("INSERT OR IGNORE INTO folders (id, name, path) VALUES ('f1','INBOX','INBOX')");
  db.prepare(`INSERT OR IGNORE INTO threads (id, subject, first_message_id, last_message_id, last_message_date)
    VALUES (?, 's', '<m>', '<m>', 1)`).run(`t-${id}`);
  db.prepare(`INSERT INTO emails (id, message_id, thread_id, folder_id, tags, subject, from_address, date, clean_body, raw_body, content_type, content_hash)
    VALUES (?, ?, ?, 'f1', '|INBOX|', 's', 'a@b.example', 1, '', '', 'html', 'h')`).run(id, `<${id}>`, `t-${id}`);
  db.prepare("INSERT INTO email_bodies (email_id, clean_body, raw_body) VALUES (?, '', ?)").run(id, body);
  for (const link of links) db.prepare('INSERT INTO email_inline_images (email_id, hash) VALUES (?, ?)').run(id, link);
}
const addPicture = (key: string) => {
  db.prepare("INSERT INTO inline_images (hash, mime, bytes, byte_length, first_seen) VALUES (?, 'image/png', ?, 4, 1)").run(key, Buffer.from('data'));
};
const pictures = () => db.prepare('SELECT hash FROM inline_images ORDER BY hash').pluck().all() as string[];
const events = () => db.prepare('SELECT COUNT(*) FROM pipeline_event_log').pluck().get() as number;
const addEvents = (count: number) => {
  const insert = db.prepare("INSERT INTO pipeline_event_log (id, event_type, data, timestamp) VALUES (?, 'email:synced', ?, 1)");
  db.transaction(() => { for (let i = 0; i < count; i += 1) insert.run(`e${i}`, 'a copy of a mail'); })();
};
function sweep(timings: Partial<LeftoverSweepTimings> = {}, getDb: () => Database.Database | null = () => db): LeftoverSweep {
  const created = new LeftoverSweep(getDb, 'acct.db', { ...FAST, ...timings });
  sweeps.push(created);
  created.start();
  return created;
}
/** The first look is over: the pass now waits before the second. */
const firstLook = () => vi.waitFor(
  () => expect(db.prepare('SELECT value FROM email_body_metrics_state WHERE key = ?').pluck().get(IMAGE_LINKS_CHECKED_KEY)).toBe('*done*'),
  { interval: 5 },
);
/** Long enough for a pass with no delays in it to have gone wrong. */
const settle = () => sleep(60);

beforeEach(() => {
  db = newMigratedDb();
  db.pragma('foreign_keys = ON');
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => {
  for (const started of sweeps.splice(0)) started.stop();
  logs.stop();
  if (db.open) db.close();
});

describe('pictures no mail uses', () => {
  // Breaks: a deleted mail's screenshots stay in the database until the account goes.
  it('removes them once their mail is deleted, and keeps every one still in use', async () => {
    for (const n of [1, 2, 3]) addPicture(hash(n));
    addMail('gone', `<img src="sarv-inline:${hash(1)}"><img src="sarv-inline:${hash(2)}">`, [hash(1), hash(2)]);
    addMail('stays', `<img src="sarv-inline:${hash(2)}">`, [hash(2)]);
    db.prepare("DELETE FROM emails WHERE id = 'gone'").run();

    sweep();
    // 1 was only the deleted mail's; 3 never had a mail. 2 is shared, and stays.
    await vi.waitFor(() => expect(pictures()).toEqual([hash(2)]));
    expect(logs.containing('pictures, 2 removed')).toHaveLength(1);
  });

  // Breaks: a link an older version forgot to write now costs the picture for good.
  it('reads the stored bodies first and links a picture whose link was missing', async () => {
    addPicture(hash(1));
    addPicture(hash(2));
    addMail('unlinked', `<p><img src="sarv-inline:${hash(1)}"></p>`);

    sweep();
    await vi.waitFor(() => expect(pictures()).toEqual([hash(1)]));
    expect(db.prepare('SELECT email_id, hash FROM email_inline_images').all()).toEqual([{ email_id: 'unlinked', hash: hash(1) }]);
    expect(logs.containing('1 picture link(s) were missing')).toHaveLength(1);
  });

  // Breaks: a message being moved is deleted and stored again, and its picture goes in between.
  it('spares a picture that is used again before the second look', async () => {
    addPicture(hash(1));
    addPicture(hash(2));
    sweep({ graceMs: 400 });
    await firstLook();
    addMail('back', `<img src="sarv-inline:${hash(1)}">`, [hash(1)]);
    expect(pictures()).toEqual([hash(1), hash(2)]); // nothing goes at the first look
    await vi.waitFor(() => expect(pictures()).toEqual([hash(1)]));
  });

  // Breaks: the links cannot be read, so every picture looks unused, and all are deleted.
  it.each([
    ['the links', 'SELECT 1 FROM email_inline_images'],
    ['the stored bodies', 'SELECT raw_body FROM email_bodies'],
    ['how far the check got', 'SELECT value FROM email_body_metrics_state'],
    ['the pictures', 'SELECT hash FROM inline_images'],
  ])('deletes nothing when %s cannot be read', async (_what, failing) => {
    addPicture(hash(1));
    addMail('m', '<p>no picture</p>');
    const prepare = db.prepare.bind(db);
    const asked: string[] = [];
    vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      asked.push(sql);
      if (sql.trim().startsWith(failing)) throw Object.assign(new Error('Sentinel text'), { code: 'SQLITE_IOERR' });
      return prepare(sql);
    }) as never);

    sweep();
    await vi.waitFor(() => expect(logs.containing('pictures not finished')).toHaveLength(1));
    await settle();
    vi.restoreAllMocks();
    expect(pictures()).toEqual([hash(1)]);
    expect(asked.some((sql) => sql.includes('DELETE FROM inline_images'))).toBe(false);
    expect(logs.containing('Sentinel')).toEqual([]);
    expect(logs.containing('SQLITE_IOERR')).toHaveLength(1);
  });

  // Breaks: an app closed during the one-time check deletes before it is complete,
  // or reads the whole mailbox again at every start.
  it('goes on with the check where it stopped, and deletes only after it', async () => {
    for (let i = 0; i < 120; i += 1) addMail(`m${String(i).padStart(3, '0')}`, '<p>text</p>');
    addPicture(hash(1));
    let reads = 0;
    const first = sweep({}, () => (reads += 1) > 4 ? null : db);
    await settle();
    first.stop();
    const reached = db.prepare('SELECT value FROM email_body_metrics_state WHERE key = ?').pluck().get(IMAGE_LINKS_CHECKED_KEY) as string;
    expect(reached).toMatch(/^m\d{3}$/);
    expect(pictures()).toEqual([hash(1)]);

    sweep();
    await vi.waitFor(() => expect(pictures()).toEqual([]));
  });

  it('reads at least one body per step, however large, and ends', () => {
    addMail('a', 'x'.repeat(500));
    addMail('b', `<img src="sarv-inline:${hash(7)}">`);
    db.pragma('foreign_keys = OFF');
    db.prepare("INSERT INTO email_bodies (email_id, clean_body, raw_body) VALUES ('c-orphan', '', ?)").run(`sarv-inline:${hash(8)}`);
    db.pragma('foreign_keys = ON');
    expect(recordMissingImageLinks(db, '', { chars: 100 })).toEqual({ next: 'a', added: 0 });
    expect(recordMissingImageLinks(db, 'a', { rows: 1 })).toEqual({ next: 'b', added: 1 });
    // A body whose mail is gone links nothing, and does not stop the walk.
    expect(recordMissingImageLinks(db, 'b')).toEqual({ next: null, added: 0 });
  });

  it('walks a large store page by page', () => {
    for (let n = 1; n <= 5; n += 1) addPicture(hash(n));
    addMail('m', '', [hash(2)]);
    expect(unreferencedImages(db, '', 2)).toEqual({ hashes: [hash(1)], next: hash(2) });
    expect(unreferencedImages(db, hash(2), 2)).toEqual({ hashes: [hash(3), hash(4)], next: hash(4) });
    expect(unreferencedImages(db, hash(4), 2)).toEqual({ hashes: [hash(5)], next: null });
  });
});

describe('the event log older versions kept', () => {
  // Breaks: a second copy of parts of every synced mail stays in the database.
  it('empties it in small steps, and leaves the table for a later release to drop', async () => {
    addEvents(250);
    const steps: number[] = [];
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.startsWith('DELETE FROM pipeline_event_log')) steps.push(prepare('SELECT COUNT(*) FROM pipeline_event_log').pluck().get() as number);
      return prepare(sql);
    }) as never);
    sweep();
    await vi.waitFor(() => expect(events()).toBe(0));
    vi.restoreAllMocks();
    expect(steps).toEqual([250, 150, 50]);
    expect(logs.containing('event log, 250 removed')).toHaveLength(1);
  });

  // Breaks: after the later release drops the table, every start logs a failure.
  it('does nothing when the table is gone, and still looks at the pictures', async () => {
    db.exec('DROP TABLE pipeline_event_log');
    addPicture(hash(1));
    sweep();
    await vi.waitFor(() => expect(pictures()).toEqual([]));
    expect(logs.containing('not finished')).toEqual([]);
  });

  it('keeps going to the pictures when the log cannot be emptied', async () => {
    addEvents(1);
    addPicture(hash(1));
    db.exec("CREATE TRIGGER refuse BEFORE DELETE ON pipeline_event_log BEGIN SELECT RAISE(ABORT, 'Sentinel'); END");
    sweep();
    await vi.waitFor(() => expect(pictures()).toEqual([]));
    expect(events()).toBe(1);
    expect(logs.containing('event log not finished')).toHaveLength(1);
    expect(logs.containing('Sentinel')).toEqual([]);
  });
});

describe('start and stop', () => {
  // Breaks: work on a database that was closed (an account removed, a compaction).
  it('ends a pass that is waiting when it is stopped, and deletes nothing', async () => {
    addPicture(hash(1));
    const started = sweep({ graceMs: 200 });
    await firstLook();
    started.stop();
    started.start(); // once only: a stopped sweep does not come back
    await sleep(300);
    expect(pictures()).toEqual([hash(1)]);
  });

  it('does nothing before its delay, and nothing with the database closed', async () => {
    addEvents(1);
    sweep({ startDelayMs: 60_000 });
    sweep({}, () => null);
    await settle();
    expect(events()).toBe(1);
    db.close();
    sweep();
    await settle();
    expect(logs.containing('not finished')).toEqual([]);
  });

  // Breaks: an app left open for weeks collects what was deleted since the first pass only at the next start.
  it('looks again later', async () => {
    sweep({ everyMs: 20 });
    await settle();
    addPicture(hash(1));
    await vi.waitFor(() => expect(pictures()).toEqual([]));
  });

  // Several accounts: each has its own database, and one that fails is not another's.
  it('works on its own database only', async () => {
    const other = newMigratedDb();
    try {
      other.prepare("INSERT INTO inline_images (hash, mime, bytes, byte_length, first_seen) VALUES (?, 'image/png', x'00', 1, 1)").run(hash(9));
      addPicture(hash(1));
      sweep();
      await vi.waitFor(() => expect(pictures()).toEqual([]));
      expect(other.prepare('SELECT COUNT(*) FROM inline_images').pluck().get()).toBe(1);
    } finally {
      other.close();
    }
  });
});
