import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadModelMaintainer } from '../../src/read-model-maintainer';
import { insertReadModelEmail, openReadModelTestDb } from '../../src/test-support/read-model-test-db';

// A DB with the read-model tables + the emails dirty triggers (the same DDL the
// v64/v65 migrations install), so we exercise trigger -> queue -> drain end to
// end. The fixture is shared with the folder-badge suite so the two can never
// test different schemas.
const newDb = (): Database.Database => openReadModelTestDb();
const insertEmail = insertReadModelEmail;

const dirtyCount = (db: Database.Database) => (db.prepare('SELECT COUNT(*) c FROM read_model_dirty').get() as any).c;
const tfCount = (db: Database.Database) => (db.prepare('SELECT COUNT(*) c FROM thread_folders').get() as any).c;
const state = (db: Database.Database, k: string) => (db.prepare('SELECT value v FROM read_model_state WHERE key=?').get(k) as any)?.v ?? null;

// start() and schedule() drain on later ticks: every step is a setImmediate, and
// a step that did work queues the next one. A fixed sleep bets those steps beat
// its timer; under load they lose, stop() cancels them, and the hook reads as
// "never ran". So the async tests fake ONLY setImmediate and run every deferred
// step to completion with vi.runAllTimers(). setInterval stays real: faked, the
// 5s safety pump re-arms forever and runAllTimers() aborts at its loop limit.
const fakeDeferredSteps = () => vi.useFakeTimers({ toFake: ['setImmediate', 'clearImmediate'] });
afterEach(() => { vi.useRealTimers(); });

describe('ReadModelMaintainer', () => {
  let db: Database.Database;
  let m: ReadModelMaintainer;
  beforeEach(() => { db = newDb(); m = new ReadModelMaintainer(() => db); });

  it('triggers enqueue changed threads on insert', () => {
    insertEmail(db, 't1', 'INBOX');
    insertEmail(db, 't1', 'INBOX|read');
    insertEmail(db, 't2', 'INBOX');
    expect(dirtyCount(db)).toBe(2); // deduped to two distinct threads
  });

  it('drains the queue into thread_folders and clears it', () => {
    insertEmail(db, 't1', 'INBOX|important');
    insertEmail(db, 't2', 'INBOX|read');
    const done = m.drainChunk();
    expect(done).toBe(2);
    expect(dirtyCount(db)).toBe(0);
    expect(tfCount(db)).toBe(2);
    const t1 = db.prepare('SELECT * FROM threads WHERE id=?').get('t1') as any;
    expect(t1.has_important_unread).toBe(1);
  });

  it('backfillNow seeds all threads and marks status complete', () => {
    insertEmail(db, 't1', 'INBOX');
    insertEmail(db, 't2', 'INBOX|reminders');
    db.prepare('DELETE FROM read_model_dirty').run(); // simulate a pre-trigger existing DB
    expect(dirtyCount(db)).toBe(0);

    m.backfillNow();
    expect(state(db, 'status')).toBe('complete');
    expect(state(db, 'threads_total')).toBe('2');
    expect(tfCount(db)).toBe(2);
    expect((db.prepare('SELECT COUNT(*) c FROM thread_categories').get() as any).c).toBe(1); // t2/reminders
  });

  it('is resumable — a partial drain leaves the rest queued, a later drain finishes', () => {
    for (let i = 0; i < 5; i++) insertEmail(db, `t${i}`, 'INBOX');
    m.backfillNow();               // seed sets status=running/total, then drains all
    expect(state(db, 'status')).toBe('complete');
    expect(Number(state(db, 'threads_done'))).toBe(5);
  });

  it('keeps the read-model current on tag change and delete after backfill', () => {
    insertEmail(db, 't1', 'INBOX', { id: 'x1' });
    m.backfillNow();
    expect((db.prepare('SELECT has_unread FROM thread_folders WHERE thread_id=?').get('t1') as any).has_unread).toBe(1);

    // Tag change via ad-hoc UPDATE (a path that does NOT go through repo methods) —
    // the trigger still captures it.
    db.prepare('UPDATE emails SET tags = ? WHERE id = ?').run('|INBOX|read|', 'x1');
    expect(dirtyCount(db)).toBe(1);
    m.flushNow();
    expect((db.prepare('SELECT has_unread FROM thread_folders WHERE thread_id=?').get('t1') as any).has_unread).toBe(0);

    // Delete the last email -> thread's read-model rows are cleared.
    db.prepare('DELETE FROM emails WHERE id = ?').run('x1');
    m.flushNow();
    expect(tfCount(db)).toBe(0);
  });

  it('flips has_category off when a category is undefined and the thread re-dirtied', () => {
    insertEmail(db, 't1', 'INBOX|reminders|read', { id: 'c1' });
    m.backfillNow();
    expect((db.prepare('SELECT has_category FROM threads WHERE id=?').get('t1') as any).has_category).toBe(1);

    // Category deleted from definitions (the |reminders| tag is left stale on the
    // email) + the affected thread re-enqueued — what dirtyThreadsForCategorySlug does.
    db.prepare("DELETE FROM ai_category_definitions WHERE slug='reminders'").run();
    db.prepare("INSERT OR IGNORE INTO read_model_dirty(thread_id) SELECT DISTINCT thread_id FROM emails WHERE instr(tags,'|reminders|')>0").run();
    m.flushNow();

    expect((db.prepare('SELECT has_category FROM threads WHERE id=?').get('t1') as any).has_category).toBe(0);
    expect((db.prepare('SELECT has_category FROM thread_folders WHERE thread_id=?').get('t1') as any).has_category).toBe(0);
  });

  // --- chunk pacing ------------------------------------------------------
  //
  // The drain's stall bound used to be a ROW COUNT (100 threads per synchronous
  // transaction), which bounds nothing: a chunk's cost is the sum of its threads'
  // costs and those differ by orders of magnitude. These pin the time budget that
  // replaced it — if they fail, one chunk can hold the main thread for as long as
  // its heaviest 100 threads take, and the UI freezes for exactly that long.

  it('stops a chunk once the time budget is spent and leaves the rest queued', () => {
    for (let i = 0; i < 12; i++) insertEmail(db, `tb${i}`, 'INBOX');
    expect(dirtyCount(db)).toBe(12);

    // A zero budget: the deadline is already past when the first thread finishes,
    // so exactly one thread is rebuilt and the other eleven stay queued.
    const processed = m.drainChunk(100, 0);
    expect(processed).toBe(1);
    expect(dirtyCount(db)).toBe(11);
    expect(tfCount(db)).toBe(1);
  });

  it('makes progress on every chunk even with a zero budget (no livelock)', () => {
    // The deadline is checked AFTER a thread is written, never before. Checking it
    // first would make a zero/elapsed budget return 0 forever: pump() reads 0 as
    // "queue empty", stops, and the read model never rebuilds at all.
    for (let i = 0; i < 5; i++) insertEmail(db, `tz${i}`, 'INBOX');
    let guard = 0;
    while (m.drainChunk(100, 0) > 0 && guard++ < 50) { /* drain one at a time */ }
    expect(dirtyCount(db)).toBe(0);
    expect(tfCount(db)).toBe(5);
    expect(guard).toBe(5); // one thread per chunk, five chunks — not an early stop
  });

  it('dequeues only the threads it actually rebuilt', () => {
    // The dangerous half of an early stop: a dirty row deleted without its rollup
    // committing is a rebuild lost for good, because nothing re-dirties it. The
    // thread would serve stale counts/flags forever.
    for (let i = 0; i < 4; i++) insertEmail(db, `tq${i}`, 'INBOX|important');
    m.drainChunk(100, 0);

    const remaining = (db.prepare('SELECT thread_id FROM read_model_dirty ORDER BY thread_id').all() as any[])
      .map((r) => r.thread_id);
    const built = (db.prepare('SELECT id FROM threads ORDER BY id').all() as any[]).map((r) => r.id);
    expect(built).toHaveLength(1);
    expect(remaining).toHaveLength(3);
    expect(remaining).not.toContain(built[0]); // the one built is the one dequeued

    m.flushNow();
    expect(dirtyCount(db)).toBe(0);
    expect(tfCount(db)).toBe(4);
  });

  it('flushNow drains to empty in one pass, unpaced', () => {
    // Shutdown and tests ask for an EMPTY queue on return; pacing it would either
    // leave rows behind or turn the flush into a long loop of tiny transactions.
    for (let i = 0; i < 40; i++) insertEmail(db, `tf${i}`, 'INBOX');
    m.flushNow();
    expect(dirtyCount(db)).toBe(0);
    expect(tfCount(db)).toBe(40);
  });

  it('drainChunk is unpaced by default', () => {
    // Every existing caller (and the public API) keeps run-to-completion semantics;
    // only the background pump opts into a budget.
    for (let i = 0; i < 7; i++) insertEmail(db, `td${i}`, 'INBOX');
    expect(m.drainChunk()).toBe(7);
    expect(dirtyCount(db)).toBe(0);
  });

  it('seeding is idempotent (no duplicate thread_folders rows)', () => {
    insertEmail(db, 't1', 'INBOX|Sarv Inbox/Reminders|read');
    db.prepare("INSERT INTO folders (id, path) VALUES ('f-rem','Sarv Inbox/Reminders')").run();
    m.backfillNow();
    m.backfillNow();
    expect(tfCount(db)).toBe(2); // INBOX + the label, once each
  });
});

// The drained hook is how DERIVED state (today: the folders' unread badges) is
// kept honest without every write site remembering to update it. The triggers
// dirty a thread on any tag write, so the drain is the one choke point every
// read/unread change must pass through — these pin that contract.
describe('ReadModelMaintainer — drained hook', () => {
  let db: Database.Database;

  beforeEach(() => { db = newDb(); });

  it('fires once after a drain that did work, with the queue already empty', () => {
    // If it fired mid-drain the hook would read a HALF-rebuilt projection and
    // store a badge that was never true.
    const seen: number[] = [];
    const m = new ReadModelMaintainer(() => db, () => seen.push(dirtyCount(db)));
    insertEmail(db, 't1', 'INBOX');
    insertEmail(db, 't2', 'INBOX');
    m.flushNow();
    expect(seen).toEqual([0]);
  });

  it('does NOT fire when the queue was already empty', () => {
    // The safety pump ticks every 5s forever; firing on it would rewrite every
    // folder's badge on a timer for the life of the process.
    let calls = 0;
    const m = new ReadModelMaintainer(() => db, () => { calls += 1; });
    m.flushNow();
    expect(calls).toBe(0);
  });

  it('fires from the async pump too, not just the synchronous flush', () => {
    // start() is the path the app actually uses; a hook wired only into flushNow
    // would never run outside shutdown and tests.
    fakeDeferredSteps();
    let calls = 0;
    const m = new ReadModelMaintainer(() => db, () => { calls += 1; });
    insertEmail(db, 't1', 'INBOX');
    m.start();
    vi.runAllTimers();   // every step start() deferred, and every step those queued
    m.stop();
    expect(calls).toBeGreaterThan(0);
    expect(dirtyCount(db)).toBe(0);
  });

  it('a throwing hook does not wedge the maintainer or lose the rebuild', () => {
    // A derived-value failure is not a reason to stop maintaining the read model
    // itself — the rows are already committed when the hook runs.
    const m = new ReadModelMaintainer(() => db, () => { throw new Error('badge refresh exploded'); });
    insertEmail(db, 't1', 'INBOX');
    expect(() => m.flushNow()).not.toThrow();
    expect(dirtyCount(db)).toBe(0);
    expect(tfCount(db)).toBe(1);

    // And the next drain still works (the failure left no latch behind).
    insertEmail(db, 't2', 'INBOX');
    expect(() => m.flushNow()).not.toThrow();
    expect(tfCount(db)).toBe(2);
  });

  it('is optional — a maintainer built without a hook drains normally', () => {
    // Production wires one; tests and any future caller may not.
    const m = new ReadModelMaintainer(() => db);
    insertEmail(db, 't1', 'INBOX');
    expect(() => m.flushNow()).not.toThrow();
    expect(tfCount(db)).toBe(1);
  });
});

// Read-your-writes catch-up, run by the storage facade before every list read
// that queries the projection. Without it a reload issued right after a write
// read the PREVIOUS projection: new mail was stored, the badge (recounted after
// the async drain) said 1, and the list stayed without it until a folder switch.
describe('ReadModelMaintainer — catchUp', () => {
  let db: Database.Database;
  beforeEach(() => { db = newDb(); });

  // THE REGRESSION: the projection must be current when catchUp returns — no
  // tick, no pump — or the read right after it misses the new thread.
  // The clock is frozen because catchUp's 8 ms budget is wall time: two thread
  // rebuilds on a loaded CI runner can outlast it, leaving one queued and
  // failing a test about draining, not speed (PR #65's CI). Frozen, the budget
  // never runs out, so this checks that a queue which fits is drained before
  // catchUp returns; running out is "stops at its budget" below.
  it('rebuilds a small queue synchronously, before returning', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const m = new ReadModelMaintainer(() => db);
    insertEmail(db, 't1', 'INBOX');
    insertEmail(db, 't2', 'INBOX|read');
    m.catchUp();
    expect(dirtyCount(db)).toBe(0);
    expect(tfCount(db)).toBe(2);
  });

  // Breaks if a catch-up that did the drain skips the hook: the pump then finds
  // an empty queue, never fires it either, and the sidebar badge goes stale.
  it('fires the drained hook once, with the queue already empty', () => {
    const seen: number[] = [];
    const m = new ReadModelMaintainer(() => db, () => seen.push(dirtyCount(db)));
    insertEmail(db, 't1', 'INBOX');
    m.catchUp();
    expect(seen).toEqual([0]);
  });

  // Breaks if every list read on an idle queue rewrites the folder badges.
  it('is a silent no-op on an empty queue', () => {
    let calls = 0;
    const m = new ReadModelMaintainer(() => db, () => { calls += 1; });
    m.catchUp();
    expect(calls).toBe(0);
  });

  // Breaks if a large backlog (backfill, first sync) stalls a list read past its
  // budget, or if the remainder is stranded until the 5s safety pump.
  it('stops at its budget, skips the hook, and re-arms the pump for the rest', () => {
    fakeDeferredSteps();
    let calls = 0;
    const m = new ReadModelMaintainer(() => db, () => { calls += 1; });
    m.start();
    vi.runAllTimers();          // settle start()'s own startup drain first
    calls = 0;

    for (let i = 0; i < 12; i++) insertEmail(db, `tc${i}`, 'INBOX');
    m.catchUp(0);               // zero budget: exactly one thread, then stop
    expect(dirtyCount(db)).toBe(11);
    expect(calls).toBe(0);      // not drained EMPTY -> projection not consistent yet

    vi.runAllTimers();          // only the re-armed pump is pending now
    m.stop();
    expect(dirtyCount(db)).toBe(0);
    expect(calls).toBe(1);
  });

  // Breaks if a failing rebuild makes the list read itself throw — the read must
  // fall back to the stored projection, and the rows must stay queued for retry.
  it('never throws, and leaves the queue intact when the drain fails', () => {
    insertEmail(db, 't1', 'INBOX');
    const broken = new ReadModelMaintainer(() => ({
      prepare: () => { throw new Error('database is locked'); },
    }) as unknown as Database.Database);
    expect(() => broken.catchUp()).not.toThrow();
    expect(dirtyCount(db)).toBe(1);
  });

  // Breaks if a catch-up during close (no database) throws into the read.
  it('does nothing while the database is closed', () => {
    const m = new ReadModelMaintainer(() => null);
    expect(() => m.catchUp()).not.toThrow();
  });
});

// Launch-time repair. A badge can be wrong before this process even starts —
// left drifted by an older build, or by a write made while no hook was wired.
// Nothing will ever re-dirty those threads (the mail is already read), so the
// drain alone would wait forever on unrelated activity.
describe('ReadModelMaintainer — startup refresh', () => {
  beforeEach(() => { fakeDeferredSteps(); });

  it('runs the hook once on start() even with an empty queue', () => {
    // If this fails, a badge that was already wrong at launch stays wrong:
    // nothing re-dirties mail that is already read.
    const db = newDb();
    insertEmail(db, 't1', 'INBOX');
    // backfillNow, not flushNow: flushNow leaves the backfill un-run, so start()
    // re-seeds it and the drain's own call would cover for a missing refresh.
    new ReadModelMaintainer(() => db).backfillNow();
    expect(dirtyCount(db)).toBe(0);
    expect(state(db, 'status')).toBe('complete');   // start() has nothing to seed or drain

    let calls = 0;
    const m = new ReadModelMaintainer(() => db, () => { calls += 1; });
    m.start();
    vi.runAllTimers();
    m.stop();
    expect(calls).toBe(1);
  });

  it('runs it once, not twice, when start() also has a backfill to drain', () => {
    // If this fails, a first launch (or one after a ROLLUP_VERSION bump) rewrites
    // every folder's badge twice: once for the drain, once for the refresh.
    const db = newDb();
    insertEmail(db, 't1', 'INBOX');
    new ReadModelMaintainer(() => db).flushNow();   // built, but never backfilled
    expect(dirtyCount(db)).toBe(0);
    expect(state(db, 'status')).toBeNull();         // so start() re-seeds and drains t1

    let calls = 0;
    const m = new ReadModelMaintainer(() => db, () => { calls += 1; });
    m.start();
    vi.runAllTimers();
    m.stop();
    expect(calls).toBe(1);
  });

  it('does not repeat it — later empty safety pumps stay silent', () => {
    // Otherwise every 5s tick would rewrite every folder's badge forever.
    const db = newDb();
    let calls = 0;
    const m = new ReadModelMaintainer(() => db, () => { calls += 1; });
    m.start();
    vi.runAllTimers();
    expect(calls).toBe(1);   // the launch refresh, done before any later pump
    m.schedule();            // one safety tick, run to completion...
    vi.runAllTimers();
    m.schedule();            // ...and a second
    vi.runAllTimers();
    m.stop();
    expect(calls).toBe(1);
  });
});

// A new version of the read model stores something else per conversation: the
// order by the newest message in ANY folder (4), snoozed mail, the account's own
// Trash and conversations without mail (5). An existing mailbox has to get there
// without its lists going slow or its new mail waiting behind the whole mailbox.
describe.each(['3', '4'])('correcting the stored rows of an existing mailbox (v%s -> v5)', (from) => {
  let db: Database.Database;
  let m: ReadModelMaintainer;
  const THREADS = 120;

  /** A mailbox an older build left: complete, its INBOX rows ordered folder-locally. */
  beforeEach(() => {
    db = openReadModelTestDb([{ id: 'f-inbox', path: 'INBOX' }, { id: 'f-sent', path: 'Sent' }]);
    m = new ReadModelMaintainer(() => db);
    db.transaction(() => {
      for (let i = 0; i < THREADS; i++) {
        const thread = `t${String(i).padStart(3, '0')}`;
        insertEmail(db, thread, 'INBOX', { date: 100 + i, pri: 10 });
        insertEmail(db, thread, 'Sent|read', { date: 9000 + i, pri: 60 });
      }
    })();
    m.backfillNow();
    db.exec(`UPDATE thread_folders SET last_message_date = last_message_date - 8900, max_priority_score = 10 WHERE folder_id = 'f-inbox';
             UPDATE read_model_state SET value = '${from}' WHERE key = 'rollup_version';`);
  });
  afterEach(() => { m.stop(); db.close(); });

  type Steps = { correctionStep(budgetMs: number): boolean };
  const stale = (): number =>
    (db.prepare("SELECT COUNT(*) c FROM thread_folders WHERE last_message_date < 9000 OR max_priority_score <> 60").get() as { c: number }).c;

  // Breaks: after the update every list falls back to the slow grouped queries,
  // or new mail stays out of the list until the whole mailbox was rebuilt.
  it('keeps the lists on the read model and the queue empty while it corrects them', () => {
    fakeDeferredSteps();
    expect(stale()).toBe(THREADS);
    m.start();
    let steps = 0;
    while (state(db, 'rollup_version') !== '5' && steps++ < 1000) {
      expect(state(db, 'status')).toBe('complete');
      expect(dirtyCount(db)).toBe(0);
      vi.advanceTimersToNextTimer();
    }
    expect(stale()).toBe(0);
    expect(state(db, 'corrected_to_v5')).toBeNull();
    // Nothing to do at the next start.
    m.stop();
    const writes = db.prepare('SELECT total_changes() c').get();
    const again = new ReadModelMaintainer(() => db);
    again.start();
    vi.runAllTimers();
    again.stop();
    expect(db.prepare('SELECT total_changes() c').get()).toEqual(writes);
  });

  // Breaks: a quit during the correction starts it over, or leaves half the
  // mailbox in the old order for good.
  it('resumes where a quit left it', () => {
    db.prepare("INSERT INTO read_model_state (key, value) VALUES ('corrected_to_v5', 't059')").run();
    new ReadModelMaintainer(() => db).backfillNow();
    // Only the ones after the cursor were still to do.
    expect(stale()).toBe(60);
    expect(state(db, 'rollup_version')).toBe('5');
  });

  // Breaks: an update that comes in the middle of the correction to version 4
  // leaves the conversations that one had already passed with the old rules.
  it('starts from the first conversation when an older correction was under way', () => {
    db.prepare("INSERT INTO read_model_state (key, value) VALUES ('reorder_after', 't059')").run();
    new ReadModelMaintainer(() => db).backfillNow();
    expect(stale()).toBe(0);
    expect(state(db, 'reorder_after')).toBeNull();
  });

  // Breaks: a conversation whose mail was all deleted before this version stays
  // an empty line in All Email for good.
  it('removes the rows of conversations that have no mail', () => {
    db.exec(`INSERT INTO threads (id, subject, first_message_id, last_message_id, last_message_date) VALUES ('t0595', 'gone', 'x', 'x', 5)`);
    new ReadModelMaintainer(() => db).backfillNow();
    expect(db.prepare("SELECT COUNT(*) c FROM threads WHERE id = 't0595'").get()).toEqual({ c: 0 });
    expect(db.prepare('SELECT COUNT(*) c FROM threads').get()).toEqual({ c: THREADS });
  });

  // Breaks: one long synchronous pass over a big mailbox freezes the window.
  it('stops a step when its time is up and goes on in the next one', () => {
    const step = (m as unknown as Steps).correctionStep.bind(m);
    expect(step(0)).toBe(true);
    expect(stale()).toBe(THREADS - 1);
    expect(state(db, 'rollup_version')).toBe(from);
    let steps = 1;
    while (step(0) && steps < 1000) steps++;
    expect(steps).toBe(THREADS);
    expect(stale()).toBe(0);
  });

  // Breaks: a database that is busy or closed for a moment is recorded as
  // corrected, or takes the maintainer down.
  it('tries again at the next start when a step fails or the database is closed', () => {
    fakeDeferredSteps();
    let open = false;
    const flaky = new ReadModelMaintainer(() => (open ? db : null));
    expect((flaky as unknown as Steps).correctionStep(0)).toBe(false);
    open = true;
    db.exec("CREATE TRIGGER refuse BEFORE INSERT ON thread_folders BEGIN SELECT RAISE(ABORT, 'busy'); END;");
    flaky.start();
    vi.runAllTimers();
    expect(state(db, 'rollup_version')).toBe(from);
    expect(stale()).toBe(THREADS);
    flaky.stop();
    db.exec('DROP TRIGGER refuse');
    flaky.start();
    vi.runAllTimers();
    flaky.stop();
    expect(stale()).toBe(0);
    expect(state(db, 'rollup_version')).toBe('5');
  });
});
