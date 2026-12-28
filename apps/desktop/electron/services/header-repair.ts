/**
 * Header repair (main process), run by the header backfill loop.
 *
 * Until 1.5.5 the subject and the names of a message came from the server's
 * ENVELOPE. The Sarv server's keeps one byte of every character, so stored mail
 * has a control character where a curly apostrophe or a long dash was, "<" and
 * a broken byte for an emoji, and random letters for Hindi. Which row is
 * damaged cannot always be seen, so an affected account has ALL its mail from
 * before read again, headers only.
 *
 * That costs about a second per message on that server, once. So it is polite:
 *   - one step at a time, for one account, and only once the backfill itself
 *     has nothing left for that account,
 *   - after each step it rests at least as long as the step took,
 *   - it waits while the user works in the app, and backs off from a server
 *     that is slow or does not answer,
 *   - the position is stored with every step, so quitting costs one step.
 *
 * The end is stored too: `storage.isHeaderRepairDone()` is the mark other
 * repairs wait for before they take a name from this account's mail.
 */
import { accountLogLabel, createLogger, failureCause, isSarvHost, repairedHeader, type SyncEngine } from '@sarvinbox/core';
import { HEADER_REPAIR_START, type HeaderRepairState, type RepairedHeaderRow, type SQLiteStorage } from '@sarvinbox/storage-node';
import { BrowserWindow, powerMonitor } from 'electron';

import { getAccountIdForStorage, sendToWindow } from '../shared';
import { groupByFolder } from '../utils/group-by-folder';

import { readRegistryAccounts } from './accounts-registry';
import { readMeta, writeMeta } from './core-db';

const logger = createLogger('header-repair');

/** Messages per step: about 20 s on the Sarv server, on one pooled connection. */
export const REPAIR_BATCH = 20;
/** Messages asked for to tell a server in trouble from mail that is gone. */
const PROBE_ROWS = 5;
/** The shortest rest between two steps. */
export const REST_MS = 2_000;
/** How soon to look again whether the user is still working. */
export const USER_WORKING_MS = 30_000;
/** Working means: a window of the app has the focus, and a key or the mouse was used this recently. */
const USER_IDLE_SECONDS = 60;
/** Slower than this per message, the server has enough to do. */
const SLOW_MS_PER_MESSAGE = 3_000;
export const SLOW_REST_MS = 5 * 60_000;
/** Waits before rows the server did not answer for are asked for again; then they are passed over. */
export const TRY_AGAIN_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
/** This many damaged subjects among the newest make an account affected, whatever its server is called. */
const DAMAGED_SUBJECTS = 3;

/** When this version first ran on this profile (unix seconds): mail stored since then was read rightly. */
const SINCE_KEY = 'header-repair:since';

export interface RepairTarget {
  storage: Pick<SQLiteStorage, 'getHeaderRepairState' | 'getHeaderRepairEvidence' | 'getHeaderRepairRows' | 'saveHeaderRepair'>;
  engine: Pick<SyncEngine, 'fetchHeaderMessages'>;
}

let since = 0;
let restUntil = 0;
/** Accounts to leave alone until a time: slow, not answering, or failed. */
const resumeAt = new WeakMap<object, number>();
/** Folders of an account whose silence was waited out once: what is missing there now is gone. */
const passedOver = new WeakMap<object, Set<string>>();

/** THROWS when the store cannot be read or written: then nobody knows which mail is old. */
function repairSince(): number {
  if (since > 0) return since;
  const stored = Number(readMeta(SINCE_KEY));
  if (!(stored > 0)) writeMeta(SINCE_KEY, String(Math.floor(Date.now() / 1000)));
  since = stored > 0 ? stored : Math.floor(Date.now() / 1000);
  return since;
}

/** Note the first start of this version, before it stores any mail. A failure is met again, and logged, by the first step. */
export function noteHeaderRepairStart(): void {
  try { repairSince(); } catch { /* the step that needs it asks again */ }
}

const isUserWorking = (): boolean =>
  BrowserWindow.getFocusedWindow() !== null && powerMonitor.getSystemIdleTime() < USER_IDLE_SECONDS;

const accountIdOf = (target: RepairTarget): string | null => getAccountIdForStorage(target.storage as SQLiteStorage);

/** Whether this account's mail from before has to be read again. Throws when that cannot be told. */
function isAffected(target: RepairTarget): boolean {
  const { olderMail, damagedSubjects } = target.storage.getHeaderRepairEvidence(repairSince());
  if (!olderMail) return false;
  if (damagedSubjects >= DAMAGED_SUBJECTS) return true;
  const accountId = accountIdOf(target);
  const account = readRegistryAccounts().find((entry) => entry.id === accountId);
  if (!account) throw new Error('This mailbox has no account yet');
  return isSarvHost(typeof account.imapConfig?.host === 'string' ? account.imapConfig.host : '');
}

/** The stored state; for an account met for the first time, the one it starts with. */
function currentState(target: RepairTarget): HeaderRepairState {
  const stored = target.storage.getHeaderRepairState();
  if (stored) return stored;
  const state: HeaderRepairState = isAffected(target) ? HEADER_REPAIR_START : { done: true };
  target.storage.saveHeaderRepair([], state);
  if (!state.done) logger.info(`[HeaderRepair] ${accountLogLabel(accountIdOf(target))}: reading the headers of older mail again`);
  return state;
}

/** Does the server answer at all right now? Asked with the newest mail there is, which it still has. */
async function serverAnswers({ storage, engine }: RepairTarget): Promise<boolean> {
  const newest = storage.getHeaderRepairRows(HEADER_REPAIR_START, Number.MAX_SAFE_INTEGER, PROBE_ROWS).rows;
  for (const [folderPath, rows] of groupByFolder(newest)) {
    if ((await engine.fetchHeaderMessages(folderPath, rows.map((row) => row.uid))).size > 0) return true;
  }
  return false;
}

/**
 * Read the next rows again and store what they should say, with the position.
 * Returns how long to leave this account alone (0: go on after the usual rest).
 */
async function repairNextRows(target: RepairTarget, state: HeaderRepairState & { done: false }, isStopped: () => boolean): Promise<number> {
  const { storage, engine } = target;
  const { rows, next } = storage.getHeaderRepairRows(state, repairSince(), REPAIR_BATCH);
  const started = Date.now();
  const repaired: RepairedHeaderRow[] = [];
  const changedFolders = new Set<string>();
  const waitedOut = passedOver.get(storage) ?? new Set<string>();
  const unanswered: string[] = [];
  let answered = false;
  for (const [folderPath, wanted] of groupByFolder(rows)) {
    const fetched = await engine.fetchHeaderMessages(folderPath, wanted.map((row) => row.uid));
    // Quitting: the database may be closing. The position still stands before these rows.
    if (isStopped()) return 0;
    if (fetched.size > 0) {
      answered = true;
      waitedOut.delete(folderPath);
    } else if (!waitedOut.has(folderPath)) {
      unanswered.push(folderPath);
    }
    for (const row of wanted) {
      const message = fetched.get(row.uid);
      const header = message ? repairedHeader(row, message) : null;
      if (!header) continue; // gone from the server, another message, or right already
      repaired.push({ id: row.id, ...header });
      changedFolders.add(folderPath);
    }
  }

  // No answer at all for a folder: its mail is gone, or the server is in
  // trouble — nobody can tell which. So it is asked again, later and later, and
  // passed over only while this server does answer for other mail. (The engine
  // answers nothing, too, while the connection or its pool is down.)
  let wait = 0;
  let position = next;
  if (unanswered.length > 0) {
    const reachable = answered || await serverAnswers(target);
    if (isStopped()) return 0;
    if (!reachable) {
      position = state;
      wait = TRY_AGAIN_MS[1];
    } else if (state.tries < TRY_AGAIN_MS.length) {
      position = { ...state, tries: state.tries + 1 };
      wait = TRY_AGAIN_MS[state.tries];
    } else {
      passedOver.set(storage, new Set([...waitedOut, ...unanswered]));
    }
  } else if (rows.length > 0 && (Date.now() - started) / rows.length > SLOW_MS_PER_MESSAGE) {
    wait = SLOW_REST_MS;
  }

  storage.saveHeaderRepair(repaired, position);
  const accountId = accountIdOf(target);
  for (const folderPath of changedFolders) sendToWindow('folders:updated', { accountId: accountId ?? undefined, folderPath });
  if (position.done) logger.info(`[HeaderRepair] ${accountLogLabel(accountId)}: older mail read again; repair done`);
  return wait;
}

/**
 * One step of the repair, for the first of these accounts that needs one.
 * Returns in how many ms to call again, or null when every account is done.
 */
export async function runHeaderRepairStep(targets: readonly RepairTarget[], isStopped: () => boolean): Promise<number | null> {
  let callAgainIn: number | null = null;
  for (const target of targets) {
    const now = Date.now();
    let wait = (resumeAt.get(target.storage) ?? 0) - now;
    if (wait <= 0) {
      try {
        const state = currentState(target);
        if (state.done) continue;
        if (restUntil > now) return restUntil - now;
        if (isUserWorking()) return USER_WORKING_MS;
        const pause = await repairNextRows(target, state, isStopped);
        const rest = Math.max(REST_MS, Date.now() - now);
        restUntil = Date.now() + rest;
        if (pause > 0) resumeAt.set(target.storage, Date.now() + pause);
        return rest;
      } catch (error) {
        // One account's failure must never stop the others.
        logger.warn(`[HeaderRepair] ${accountLogLabel(accountIdOf(target))}: step failed, trying again later: ${failureCause(error)}`);
        wait = TRY_AGAIN_MS[1];
        resumeAt.set(target.storage, Date.now() + wait);
      }
    }
    callAgainIn = Math.min(callAgainIn ?? wait, wait);
  }
  return callAgainIn;
}
