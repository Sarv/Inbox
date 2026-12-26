/**
 * Learning from the mail already stored: what the user did with it, and how they
 * write to each person (drafts copy their greeting, closing and tone).
 *
 * One run for everybody who wants it. It used to be started by the pipeline at
 * every launch and by the window after every sync, so after each sent mail too,
 * and each time it read the mailbox several times over without a pause: the whole
 * app stood still for seconds. Now each account is learned from once a day at
 * most, its mail is read once, in small pieces with pauses, and people the user
 * has not written to since are left as they are.
 *
 * It needs no AI provider and no connection, and sends nothing anywhere.
 */
import { accountLogLabel, createLogger, createPacer, errorDiagnostic, runSteps } from '@sarvinbox/core';

import { ACCOUNT_RUN_MARKS, DAY_MS, markRan, ranWithin } from './account-run-marks';
import { openAccountStorages } from './account-target';
import { contactClassificationIdentities } from './contact-classification-service';

const logger = createLogger('agent-learning');

/** Startup, and the first contact refresh, come first. */
const FIRST_RUN_DELAY_MS = 60_000;
/** How often to look whether an account is due; looking reads one stored date each. */
const RECHECK_MS = 10 * 60_000;
/** A new account's Sent folder comes after its Inbox. Not waited for longer than this. */
const SENT_WAIT_MS = 60 * 60_000;

type WrittenMail = Map<string, unknown[]>;
interface HistoryLearned { totalEmails: number; actionsCreated: number }
/** What a run needs of one account's agent repository. */
interface LearningStore {
  learningState(): 'waiting' | 'ready';
  historySteps(own: readonly string[], written: WrittenMail): Generator<void, HistoryLearned>;
  senderMemorySteps(written: WrittenMail): Generator<void, number>;
}

/** The address in the user's profile, for an install without a configured account. */
let profileEmail: string | undefined;
let timer: ReturnType<typeof setTimeout> | null = null;
let running: Promise<void> | null = null;
/** Accounts whose mail is not all here yet, and since when. */
const waiting = new Map<string, number>();
/** Raised by a stop, so a run in progress ends at its next pause. */
let stops = 0;

/** Learn soon, and look again from time to time. Every further call only passes on the address. */
export function startAgentLearning(userEmail?: string): void {
  if (userEmail) profileEmail = userEmail;
  if (timer) return;
  const check = (delay: number) => {
    timer = setTimeout(() => {
      void runAgentLearning().finally(() => { if (timer) check(RECHECK_MS); });
    }, delay);
    timer.unref?.();
  };
  check(FIRST_RUN_DELAY_MS);
}

export function stopAgentLearning(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  stops += 1;
  waiting.clear();
}

/** Learn from every open account that is due. One run at a time. */
export function runAgentLearning(): Promise<void> {
  running ??= learnFromDueAccounts().finally(() => { running = null; });
  return running;
}

async function learnFromDueAccounts(): Promise<void> {
  const startedAt = stops;
  const stopped = () => stops !== startedAt;
  // Nobody waits for this, so it rests three times as long as it works.
  const pacing = { pause: createPacer().rest, stopped };
  for (const { accountId, storage } of openAccountStorages()) {
    if (!accountId) continue; // the slot has no owner yet; it does at the next check
    if (stopped()) return;
    const label = accountLogLabel(accountId);
    try {
      const mark = ACCOUNT_RUN_MARKS.agentLearning + accountId;
      if (ranWithin(mark, DAY_MS)) continue;
      // Fixed for the whole run: the user may switch accounts meanwhile.
      const agent: LearningStore = (storage as any).getRepositories().agent;
      if (!isReady(accountId, agent)) continue;
      const written: WrittenMail = new Map();
      const history = await runSteps(agent.historySteps(contactClassificationIdentities(profileEmail), written), pacing);
      const styles = history && await runSteps(agent.senderMemorySteps(written), pacing);
      if (!history || styles === undefined) return; // stopped halfway: not marked, so it starts again
      markRan(mark);
      logger.info(`[Agent] Learned from stored mail (${label}): ${history.totalEmails} emails, +${history.actionsCreated} actions, ${styles} writing styles`);
    } catch (error) {
      logger.warn(`[Agent] Learning from stored mail (${label}) did not finish; it will run again:`, errorDiagnostic(error));
    }
  }
}

function isReady(accountId: string, agent: LearningStore): boolean {
  if (agent.learningState() === 'ready') return true;
  const since = waiting.get(accountId) ?? Date.now();
  waiting.set(accountId, since);
  return Date.now() - since >= SENT_WAIT_MS;
}
