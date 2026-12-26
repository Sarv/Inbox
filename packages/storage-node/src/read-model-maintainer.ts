// Read-model maintainer — drains the `read_model_dirty` queue (populated by the
// emails triggers) by rebuilding each affected thread's rollup, and doubles as
// the one-time backfill: seeding the queue with every existing thread and
// draining it to empty IS the backfill (see docs/READ_MODEL_PLAN.md).
//
// Everything runs OFF the synchronous write path: work is chunked and yields the
// event loop between chunks (setImmediate) so the UI and IDLE sync interleave.
// The queue's persistence makes it crash-resumable — a dirty row is deleted only
// after its rebuild commits, so an interrupted drain simply resumes from what's
// left.

import { createLogger, errorDiagnostic } from '@sarvinbox/core';
import type Database from 'better-sqlite3';


import { buildRollupContext, rebuildThreads, withImmediateTxn } from './repositories/thread-rollup';
import { prepared } from './statement-cache';

const logger = createLogger('read-model-maintainer');

/** Bump when the rollup DERIVATION logic changes so existing DBs re-derive their
 *  whole read-model on next launch (a full re-seed of the dirty queue). History:
 *  1 = initial · 2 = |deleted| no longer suppresses flag state (parity fix)
 *  · 3 = thread_folders.has_unread is folder-local, so Trash/Junk/Spam badges
 *  are no longer structurally stuck at 0 · 4 = thread_folders' date and score,
 *  which order every list, are the conversation's and not the folder's · 5 = a
 *  snoozed copy lists nowhere, the account's own Trash and Spam count as such,
 *  a trashed reply does not date its conversation, and a conversation with no
 *  mail left has no row. */
const ROLLUP_VERSION = '5';
/**
 * The versions whose rows are good enough to read while they are corrected in
 * place, one conversation after the other ({@link ReadModelMaintainer.correctionStep}).
 * A full re-derive would send every list to the slow grouped queries for the
 * whole of it, and queueing every thread would put the mail that arrives
 * meanwhile behind the whole mailbox.
 */
const CORRECTABLE_VERSIONS: ReadonlySet<string | null> = new Set(['3', '4']);
/** How far the correction got: the last conversation id done. Kept, so a quit resumes it. */
const CORRECTION_CURSOR = 'corrected_to_v5';
/** Conversations claimed at a time by the correction; the budget decides how many of them a step rebuilds. */
const CORRECTION_CHUNK = 50;

/** Dirty rows CLAIMED per transaction — an upper bound on how many ids a single
 *  chunk may look at, not a promise about how many it rebuilds. */
const DRAIN_CHUNK = 100;
/**
 * How long one synchronous chunk may hold the event loop. This, not DRAIN_CHUNK,
 * is what actually bounds a stall: a chunk's cost is the SUM of its threads' costs
 * and those differ by orders of magnitude, so "100 threads" is 20ms on ordinary
 * mail and minutes on a folder full of nine-hundred-message threads. The loop
 * stops adding threads once the budget is spent and resumes on the next tick, so
 * the worst case is one thread's rebuild plus this budget — regardless of the mix.
 * 8ms keeps a chunk inside a single 60fps frame.
 */
const DRAIN_BUDGET_MS = 8;
/**
 * How long a list read may spend catching the read model up before it queries
 * it (see catchUp). The same one-frame bound as a drain chunk: after a normal
 * arrival the queue holds a thread or two and this costs well under a
 * millisecond; only a large backlog ever reaches the cap, and then the rest is
 * left to the async pump rather than stalling the read.
 */
const CATCH_UP_BUDGET_MS = 8;
/** Periodic safety pump — catches rows the triggers add without an explicit
 *  schedule() (e.g. an ad-hoc UPDATE from some code path). unref'd so it never
 *  keeps the process alive. */
const SAFETY_PUMP_MS = 5000;

type DbAccessor = () => Database.Database | null;

export class ReadModelMaintainer {
  private pumping = false;
  private scheduled = false;
  /** Set by start(): run the drained hook ONCE on launch even if the queue is
   *  empty (see notifyDrained). */
  private startupRefreshDue = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = true;
  /** Stored rows are still those of an older version ({@link correctionStep}). */
  private correcting = false;

  /**
   * @param getDb     the live database, or null while it is closed/reopening.
   * @param onDrained called once the queue has been drained EMPTY after doing
   *   real work — the structural hook for anything derived from the read model
   *   (today: the folders' unread badges). It belongs here, not at each write
   *   site, because the `emails` triggers dirty a thread on every tag write
   *   whether or not that write's author knew a derived value existed; draining
   *   is therefore the one point no read/unread change can get past. Drained-
   *   empty rather than per-chunk so it sees a CONSISTENT projection and costs
   *   once per burst instead of once per 100 threads.
   */
  constructor(private getDb: DbAccessor, private onDrained?: () => void) {}

  /** Begin maintaining: seed the backfill if needed, drain, and install a
   *  periodic safety pump. Non-blocking — the first seed/drain runs on the next
   *  tick so it never stalls DB initialization. Idempotent. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.startupRefreshDue = true;
    if (!this.timer) {
      this.timer = setInterval(() => this.schedule(), SAFETY_PUMP_MS);
      this.timer.unref?.();
    }
    setImmediate(() => {
      if (this.stopped) return;
      this.seedBackfillIfNeeded();
      this.pump();
      this.correctInSteps();
    });
  }

  /** Stop the periodic pump. The dirty queue persists, so a later start() resumes
   *  exactly where this left off. */
  stop(): void {
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  /** Schedule an async drain if one isn't already running/queued. Cheap and
   *  order-independent — callers may fire it after a mutation for snappiness, but
   *  correctness never depends on it (the triggers + safety pump guarantee
   *  eventual drain). */
  schedule(): void {
    if (this.scheduled || this.pumping || this.stopped) return;
    this.scheduled = true;
    setImmediate(() => { this.scheduled = false; this.pump(); });
  }

  /**
   * Read-your-writes: rebuild what is still queued, within `budgetMs`, so the
   * read that follows sees every write already committed.
   *
   * The drain is deliberately asynchronous, which left a window after every
   * write where the list read the PREVIOUS projection. A new mail was stored,
   * the sync-complete reload queried `thread_folders` before its thread had
   * been rebuilt, found "no visible change", and the mail stayed invisible —
   * while the badge, recounted after the drain, already said 1 — until the user
   * switched folders. Draining at the read closes that window from the reader's
   * side, so no write path has to remember to do it.
   *
   * Bounded: a large backlog (a backfill, a first sync) is left to the pump,
   * which is re-armed so the remainder still drains promptly. The drained hook
   * runs only when the queue actually reached EMPTY, preserving its promise of
   * a consistent projection. Never throws — a read must not fail because
   * derived state could not be refreshed; it just reads the stored projection.
   */
  catchUp(budgetMs: number = CATCH_UP_BUDGET_MS): void {
    const deadline = Date.now() + budgetMs;
    let drained = 0;
    try {
      for (;;) {
        const processed = this.drainChunk(DRAIN_CHUNK, Math.max(0, deadline - Date.now()));
        if (processed === 0) {
          if (drained > 0) this.notifyDrained(drained);
          return;
        }
        drained += processed;
        if (Date.now() >= deadline) {
          this.schedule();
          return;
        }
      }
    } catch (error) {
      logger.error('Read-model catch-up failed:', error);
    }
  }

  /** One-time backfill: enqueue every existing thread. The queue's persistence
   *  makes it resumable, so this only needs to run until the queue drains empty
   *  once (status -> 'complete'). No-op after that. */
  private seedBackfillIfNeeded(): void {
    const db = this.getDb();
    if (!db) return;
    try {
      // Re-seed when the derivation version changed (existing rows are stale) OR
      // the first backfill hasn't finished. A bumped ROLLUP_VERSION forces a full
      // re-derive even if a prior run marked status='complete'.
      const version = this.getState(db, 'rollup_version');
      const complete = this.getState(db, 'status') === 'complete';
      if (version === ROLLUP_VERSION && complete) return;
      if (CORRECTABLE_VERSIONS.has(version) && complete) {
        this.correcting = true;
        return;
      }
      withImmediateTxn(db, () => {
        db.prepare('INSERT OR IGNORE INTO read_model_dirty(thread_id) SELECT thread_id FROM emails UNION SELECT id FROM threads').run();
        const total = (db.prepare('SELECT COUNT(*) c FROM read_model_dirty').get() as { c: number }).c;
        this.setState(db, 'status', 'running');
        this.setState(db, 'threads_total', String(total));
        this.setState(db, 'rollup_version', ROLLUP_VERSION);
        this.setState(db, 'threads_done', '0');
      });
      logger.info(`Read-model backfill seeded (rollup v${ROLLUP_VERSION})`);
    } catch (error) {
      logger.error('Read-model backfill seed failed:', error);
    }
  }

  /** Correct the stored rows a frame at a time, yielding in between. A step
   *  that fails ends it for this run; the cursor resumes it at the next start. */
  private correctInSteps(): void {
    if (this.stopped || !this.correcting) return;
    try {
      if (!this.correctionStep(DRAIN_BUDGET_MS)) return;
    } catch (error) {
      logger.error('Read-model correction failed:', errorDiagnostic(error));
      return;
    }
    setImmediate(() => this.correctInSteps());
  }

  /**
   * Rebuild the next stored conversations of an older version, for at most
   * `budgetMs` (at least one). Walks `threads`, not the mail: a conversation
   * whose last mail is gone still has its row, and it has to go too. Returns
   * whether there is more to do; the version is only recorded once every
   * conversation was visited, and then the counts beside the folders are taken
   * again, because a rebuilt row may have left one of them.
   */
  private correctionStep(budgetMs: number): boolean {
    const db = this.getDb();
    if (!db) return false;
    const deadline = Date.now() + budgetMs;
    const next = prepared(db, 'SELECT id FROM threads WHERE id > ? ORDER BY id LIMIT ?');
    const ctx = buildRollupContext(db);
    do {
      const after = this.getState(db, CORRECTION_CURSOR) ?? '';
      const ids = (next.all(after, CORRECTION_CHUNK) as { id: string }[]).map((row) => row.id);
      if (ids.length === 0) {
        withImmediateTxn(db, () => {
          // 'reorder_after' is what an unfinished correction to version 4 left.
          db.prepare("DELETE FROM read_model_state WHERE key IN (?, 'reorder_after')").run(CORRECTION_CURSOR);
          this.setState(db, 'rollup_version', ROLLUP_VERSION);
        });
        this.correcting = false;
        this.notifyDrained(1);
        return false;
      }
      withImmediateTxn(db, () => {
        const done = rebuildThreads(db, ids, ctx, Math.max(0, deadline - Date.now()));
        this.setState(db, CORRECTION_CURSOR, ids[done - 1]);
      });
    } while (Date.now() < deadline);
    return true;
  }

  /** Drain the queue in chunks, yielding between chunks. Guarded against
   *  concurrent pumps. */
  private pump(): void {
    if (this.pumping || this.stopped) return;
    this.pumping = true;
    let drained = 0;
    const step = (): void => {
      if (this.stopped) { this.pumping = false; return; }
      let processed = 0;
      try {
        processed = this.drainChunk(DRAIN_CHUNK, DRAIN_BUDGET_MS);
      } catch (error) {
        // A derived-state failure must never wedge the app — log and back off;
        // the rows stay queued and the next pump/safety-tick retries them.
        logger.error('Read-model drain chunk failed:', error);
        this.pumping = false;
        return;
      }
      drained += processed;
      if (processed > 0) { setImmediate(step); return; }   // more to do — yield first
      this.pumping = false;
      this.notifyDrained(drained);
    };
    step();
  }

  /**
   * Rebuild dirty threads in ONE immediate transaction, deleting each from the
   * queue only after its rollup commits. Claims at most `limit` rows and rebuilds
   * as many of them as fit in `budgetMs`; the rest stay queued for the next
   * chunk. Returns rows processed (0 = queue empty). Public so shutdown/tests can
   * drive it directly — pass `Infinity` for an unpaced, run-to-completion drain.
   */
  drainChunk(limit = DRAIN_CHUNK, budgetMs: number = Number.POSITIVE_INFINITY): number {
    const db = this.getDb();
    if (!db) return 0;
    // Deduped here so `ids[i]` lines up with rebuildThreads' own deduped order —
    // the queue's PK already guarantees it, but the slice-by-count dequeue below
    // would silently drop rebuilds if that ever stopped being true.
    const ids = [...new Set(
      (prepared(db, 'SELECT thread_id FROM read_model_dirty LIMIT ?').all(limit) as { thread_id: string }[])
        .map((r) => r.thread_id),
    )];
    if (ids.length === 0) {
      this.markCompleteIfRunning(db);
      return 0;
    }
    const ctx = buildRollupContext(db);
    const del = prepared(db, 'DELETE FROM read_model_dirty WHERE thread_id = ?');
    let processed = 0;
    withImmediateTxn(db, () => {
      // rebuildThreads returns how many it got through before the budget ran out
      // (nested savepoint — we're already in a txn). Dequeue exactly those, in
      // order: a row deleted without its rollup committing would lose the rebuild
      // entirely, since nothing else re-dirties it.
      processed = rebuildThreads(db, ids, ctx, budgetMs);
      for (let i = 0; i < processed; i++) del.run(ids[i]);
      this.bumpDoneIfRunning(db, processed);
    });
    return processed;
  }

  /** Seed the backfill and drain the whole queue synchronously. Blocking — for
   *  tests or a caller that explicitly wants the read-model fully built now. */
  backfillNow(): void {
    this.seedBackfillIfNeeded();
    this.flushNow();
    if (this.correcting) this.correctionStep(Number.POSITIVE_INFINITY);
  }

  /** Drain the entire queue synchronously. For shutdown / tests. */
  flushNow(): void {
    let guard = 0;
    let drained = 0;
    let processed = 0;
    // Unpaced on purpose: the caller has asked for the queue to be EMPTY when this
    // returns, and there is no UI left to keep responsive at shutdown.
    while ((processed = this.drainChunk(DRAIN_CHUNK, Number.POSITIVE_INFINITY)) > 0 && guard++ < 1_000_000) {
      drained += processed;
    }
    this.notifyDrained(drained);
  }

  /**
   * Run the drained hook, if anything was actually rebuilt.
   *
   * Gated on `drained > 0` so the 5-second safety pump — which finds an empty
   * queue almost every time it fires — doesn't rewrite every folder's badge on a
   * timer forever. Failures are logged and swallowed: a derived value that can't
   * be refreshed must never take down the maintainer that keeps the read model
   * itself correct.
   */
  private notifyDrained(drained: number): void {
    // Once per start(), run even on an empty queue: derived state can be wrong at
    // LAUNCH through no fault of this process — a badge left drifted by an older
    // build, or by a write made while the hook wasn't wired. Nothing will dirty
    // those threads again (the mail is already read), so without this the repair
    // would wait on unrelated activity.
    const startup = this.startupRefreshDue;
    this.startupRefreshDue = false;
    if ((drained <= 0 && !startup) || !this.onDrained) return;
    try {
      this.onDrained();
    } catch (error) {
      logger.error('Read-model drained hook failed:', error);
    }
  }

  // --- read_model_state helpers -------------------------------------------

  private getState(db: Database.Database, key: string): string | null {
    const row = db.prepare('SELECT value FROM read_model_state WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  private setState(db: Database.Database, key: string, value: string): void {
    db.prepare('INSERT INTO read_model_state(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  private bumpDoneIfRunning(db: Database.Database, n: number): void {
    if (this.getState(db, 'status') !== 'running') return; // progress is only meaningful during backfill
    const cur = Number(this.getState(db, 'threads_done') ?? '0');
    this.setState(db, 'threads_done', String(cur + n));
  }

  private markCompleteIfRunning(db: Database.Database): void {
    if (this.getState(db, 'status') !== 'running') return;
    this.setState(db, 'status', 'complete');
    this.setState(db, 'updated_at', String(Math.floor(Date.now() / 1000)));
    try { db.exec('ANALYZE'); } catch { /* stats refresh is best-effort */ }
    logger.info('Read-model backfill complete');
  }
}
