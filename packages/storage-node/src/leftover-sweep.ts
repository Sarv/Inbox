// Leftover sweep — takes out of a mailbox database what nothing reads any more:
// the pictures of mail that was deleted, and the event log older versions kept.
//
// ## Pictures
//
// Deleting a mail drops its links to its inline pictures and never the bytes, which
// other mail may share. Nothing ever collected the ones left with no link, so a
// deleted mail's screenshots stayed in the database for as long as the account did.
//
// A picture deleted by mistake is gone: the message source it came from is not kept.
// So it goes only when all of these hold, and a failure to read any of them deletes
// nothing:
//   - every stored body was read once, and what it references is linked
//     (`recordMissingImageLinks`, done once per database);
//   - no mail was linked to it at two looks, GRACE_MS apart: a message being moved is
//     deleted and stored again, and its picture must not go in between;
//   - no mail is linked to it in the very statement that deletes it.
//
// ## The event log
//
// `pipeline_event_log` held a copy of every synced mail and nothing in the app read
// it. Nothing writes it any more; what older versions wrote is emptied here. The
// table itself is dropped by a later release's migration: dropping a full one is a
// single step that holds the main thread for as long as the table is large.
//
// Both walk in small steps with rests in between (see the pacing notes in
// inline-image-backfill.ts, which measured what happens without them).

import { createLogger, createPacer, errorDiagnostic, sleep } from '@sarvinbox/core';
import type Database from 'better-sqlite3';

import { BODY_METRICS_STATE_TABLE } from './repositories/body-storage';
import { deleteImageIfUnreferenced, recordMissingImageLinks, unreferencedImages } from './repositories/inline-image-store';

export interface LeftoverSweepTimings {
  /** Before the first pass, well after a launch's own work is done. */
  startDelayMs: number;
  /** Between the two looks at a picture nothing is linked to. */
  graceMs: number;
  /** Between passes while the app stays open. */
  everyMs: number;
  /** Share of the main thread a pass may take. */
  dutyCycle: number;
}

const TIMINGS: LeftoverSweepTimings = {
  startDelayMs: 5 * 60_000,
  graceMs: 10 * 60_000,
  everyMs: 24 * 60 * 60_000,
  dutyCycle: 0.1,
};

/** Rows of the event log per step. One can carry some 64 KB, and has three indexes. */
const EVENT_ROWS = 100;

/** Pictures one pass deletes at most, so the list it holds stays small. */
const MAX_IMAGES_PER_PASS = 20_000;

/** Where the one-time reading of the stored bodies is: an email id, or DONE. */
export const IMAGE_LINKS_CHECKED_KEY = 'inline_image_links_checked';
const DONE = '*done*';

type DbAccessor = () => Database.Database | null;

export class LeftoverSweep {
  private started = false;
  private stopped = true;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Wakes a pass that is resting, so a stopped one ends now and not after its grace. */
  private wake: (() => void) | null = null;
  private readonly timings: LeftoverSweepTimings;
  private readonly logger: ReturnType<typeof createLogger>;

  /** `label` names the account database in the log lines, as in InlineImageBackfill. */
  constructor(private getDb: DbAccessor, label?: string, timings: Partial<LeftoverSweepTimings> = {}) {
    this.timings = { ...TIMINGS, ...timings };
    this.logger = createLogger(label ? `leftover-sweep:${label}` : 'leftover-sweep');
  }

  /** Begin, after a delay. Once: a database that is opened again gets a sweep of its own. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    this.schedule(this.timings.startDelayMs);
  }

  /** Stop for good. Every step stands on its own, so the next sweep just goes on. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.wake?.();
  }

  private schedule(delayMs: number): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.pass();
    }, delayMs);
    this.timer.unref?.();
  }

  private async pass(): Promise<void> {
    // Each part on its own: a log that cannot be emptied must not keep pictures.
    for (const [name, part] of [
      ['event log', () => this.emptyEventLog()],
      ['pictures', () => this.removePictures()],
    ] as const) {
      if (this.stopped) return;
      try {
        const removed = await part();
        if (removed > 0) this.logger.info(`Leftover sweep: ${name}, ${removed} removed`);
      } catch (error) {
        // Nothing more is deleted on this pass. The next one looks again.
        this.logger.warn(`Leftover sweep: ${name} not finished`, errorDiagnostic(error));
      }
    }
    if (!this.stopped) this.schedule(this.timings.everyMs);
  }

  /** The database to go on with, or null when the sweep was stopped or it was closed. */
  private open(): Database.Database | null {
    const db = this.stopped ? null : this.getDb();
    return db?.open ? db : null;
  }

  private rest(ms: number): Promise<void> {
    return Promise.race([sleep(ms), new Promise<void>((resolve) => { this.wake = resolve; })]);
  }

  private async emptyEventLog(): Promise<number> {
    const pace = createPacer({ dutyCycle: this.timings.dutyCycle });
    let removed = 0;
    for (let db = this.open(); db; db = this.open()) {
      const kept = db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'pipeline_event_log'").get();
      if (!kept) break;
      const { changes } = db.prepare(
        'DELETE FROM pipeline_event_log WHERE rowid IN (SELECT rowid FROM pipeline_event_log LIMIT ?)',
      ).run(EVENT_ROWS);
      removed += changes;
      if (changes < EVENT_ROWS) break;
      await pace.rest();
    }
    return removed;
  }

  private async removePictures(): Promise<number> {
    const pace = createPacer({ dutyCycle: this.timings.dutyCycle });
    if ((await this.findUnused(pace)).length === 0) return 0;
    if (!(await this.linkStoredBodies(pace))) return 0;
    const unused = await this.findUnused(pace);
    if (unused.length === 0) return 0;

    await this.rest(this.timings.graceMs);
    let removed = 0;
    for (const hash of unused) {
      const db = this.open();
      if (!db) break;
      // One picture, one step: freeing it walks every page it fills.
      if (deleteImageIfUnreferenced(db, hash)) removed += 1;
      await pace.rest();
    }
    return removed;
  }

  private async findUnused(pace: { rest: () => Promise<number> }): Promise<string[]> {
    const unused: string[] = [];
    let after: string | null = '';
    while (after !== null && unused.length < MAX_IMAGES_PER_PASS) {
      const db = this.open();
      if (!db) return [];
      const page = unreferencedImages(db, after);
      unused.push(...page.hashes);
      after = page.next;
      await pace.rest();
    }
    return unused;
  }

  /** Read every stored body once. False when it was interrupted: then nothing may be deleted. */
  private async linkStoredBodies(pace: { rest: () => Promise<number> }): Promise<boolean> {
    let added = 0;
    for (;;) {
      const db = this.open();
      if (!db) return false;
      const after = (db.prepare(`SELECT value FROM ${BODY_METRICS_STATE_TABLE} WHERE key = ?`)
        .get(IMAGE_LINKS_CHECKED_KEY) as { value: string } | undefined)?.value ?? '';
      if (after === DONE) {
        if (added > 0) this.logger.warn(`Leftover sweep: ${added} picture link(s) were missing and are recorded now`);
        return true;
      }
      db.transaction(() => {
        const page = recordMissingImageLinks(db, after);
        added += page.added;
        db.prepare(`INSERT INTO ${BODY_METRICS_STATE_TABLE}(key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(IMAGE_LINKS_CHECKED_KEY, page.next ?? DONE);
      })();
      await pace.rest();
    }
  }
}
