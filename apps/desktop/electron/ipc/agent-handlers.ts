/**
 * Agent IPC Handlers
 *
 * Handles: action logging, agent decisions, behavior queries, sender metrics.
 * These handlers power the Email Agent's learning and autonomous capabilities.
 *
 * A failure answers with a fixed sentence per channel (`ipcFailure`), never
 * the caught error's message (CASA 6.2.1): a storage error can name the
 * database's tables or the file it lives in.
 *
 * Channels nothing in the app called were removed (CASA revalidation), among
 * them `agent:draftReply`, which sent a thread to the AI provider without
 * asking whether a filter's "Skip AI checks" kept that mail away from the AI.
 * The pipeline drafts replies itself, after that check.
 */

import type { ActionSource, AgentDecision, UserActionLog, UserActionType } from '@sarvinbox/core';
import { accountLogLabel, aiActionKindForLoggedAction, createLogger, errorDiagnostic, failureCause } from '@sarvinbox/core';
import { ipcMain } from 'electron';

import { AccountUnavailableError, openAccountStorages, requireNamedOrActiveStorage } from '../services/account-target';
import { isRegisteredAccountId, readOwnAddresses } from '../services/accounts-registry';
import { isUndoableAgentAction, undoAgentAction } from '../services/agent-action-undo';
import { saveAgentConfig, loadAgentConfig } from '../services/agent-config-store';
import { decisionActualAction } from '../services/agent-decision-values';
import { startAgentLearning } from '../services/agent-learning-run';
import { forgetAiActions, recordAiActions } from '../services/ai-action-record';
import { getAutoBacklogCap } from '../services/ai-backlog-cap';
import { queueUnaskedMail } from '../services/ai-unasked-mail';
import { refreshContactClassifications } from '../services/contact-classification-service';
import { SYSTEM_DISMISSAL_FEEDBACK, getUnifiedPipeline, setPipelineUserProfile } from '../services/unified-pipeline-service';
import { requireStorage } from '../shared';
import { ipcFailure } from '../utils/ipc-failure';
// Static imports (NOT require()): the app bundles into a single dist-electron/
// main.js, so a runtime require('../services/...') has no file to resolve and
// throws "Cannot find module" — which silently broke every agent config/enable
// handler. esbuild bundles static imports correctly.
// Static import (not require()) so esbuild reliably bundles the CURRENT
// agent-config-store — a dynamic require here was picking up a stale copy.

const logger = createLogger('agent-handlers');

/**
 * Generate a unique ID for action log entries
 */
function generateId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
}

/**
 * Get the agent repository from storage
 */
function getAgentRepo(storage = requireStorage()) {
  const repos = (storage as any).getRepositories();
  return repos.agent;
}

/**
 * One-time (per account) backfill: when AI Assist is ON, the auto-pipeline only
 * processes agent_status='pending' mail — but a mailbox "processed" while AI was
 * OFF is all 'done' with no categories and would never auto-categorize. Re-queue
 * each account's recent Inbox window to 'pending' ONCE so the pipeline picks it
 * up. Tracked PER ACCOUNT (not a single global flag) so accounts that come
 * online later — e.g. a background account that finishes connecting after the
 * boot enable — still get backfilled on a subsequent setConfig.
 */
function runBackfillForNewAccounts(limit: number): void {
  const done: string[] = (() => {
    const v = loadAgentConfig().backfillRequeuedAccounts;
    return Array.isArray(v) ? (v as string[]) : [];
  })();
  // The pre-account default slot is recorded as 'default' (the persisted
  // backfillRequeuedAccounts entries depend on that label).
  const targets: Array<[string, any]> = openAccountStorages()
    .map(({ accountId, storage }) => [accountId ?? 'default', storage]);

  let changed = false;
  for (const [id, store] of targets) {
    if (done.includes(id)) continue;
    try {
      const n = (store as any).getRepositories().agent.requeueRecentInboxForAgent(limit);
      done.push(id);
      changed = true;
      logger.info(`[Agent] AI Assist on — re-queued ${n} existing Inbox emails for account ${accountLogLabel(id)}`);
    } catch (e) {
      logger.error(`[Agent] backfill re-queue failed for account ${accountLogLabel(id)}:`, errorDiagnostic(e));
    }
  }
  if (changed) saveAgentConfig({ backfillRequeuedAccounts: done });
}

/**
 * AI Assist was off and is on again: the recent Inbox mail that came meanwhile was closed
 * without asking the AI, so it is opened again, in every open mailbox. The catch-up above
 * runs only once per account.
 */
async function sortMailFromWhileOff(): Promise<void> {
  for (const { accountId, storage } of openAccountStorages()) {
    try {
      const queued = await queueUnaskedMail(storage, getAutoBacklogCap());
      if (queued > 0) logger.info(`[Agent] AI Assist on again — ${queued} email(s) from while it was off are queued for account ${accountLogLabel(accountId, 'default')}`);
    } catch (error) {
      // "Process More" asks for the same mail, so it is not lost.
      logger.warn(`[Agent] the mail from while AI Assist was off could not be queued for account ${accountLogLabel(accountId, 'default')}:`, failureCause(error));
    }
  }
}

/** The switch as it was saved before this change; a store that cannot be read says nothing about it. */
function wasSwitchedOff(): boolean {
  return loadAgentConfig().enabled === false;
}

/**
 * Log a user action — called from the main process where the action happens
 * This is the central entry point for all behavior tracking.
 * It writes to user_action_log (timeline) AND updates sender_stats (aggregates)
 * via the existing upsertSenderStats — no duplicate data.
 * Returns the id of the entry, or nothing when it could not be written.
 */
export async function logUserAction(
  emailId: string,
  actionType: UserActionType,
  options: {
    threadId?: string | null;
    actionValue?: string | null;
    source?: ActionSource;
    senderAddress?: string | null;
  } = {},
  accountStorage?: ReturnType<typeof requireStorage>,
): Promise<string | undefined> {
  try {
    const storage = accountStorage ?? requireStorage();
    const agentRepo = getAgentRepo(storage);
    const id = generateId('act');
    await agentRepo.logAction({
      id,
      emailId,
      threadId: options.threadId || null,
      actionType,
      actionValue: options.actionValue || null,
      source: options.source || 'user',
      senderAddress: options.senderAddress?.toLowerCase() || null,
      timestamp: Math.floor(Date.now() / 1000),
      createdAt: Math.floor(Date.now() / 1000),
    });

    // What the background AI did, on the email's own row for the list's AI
    // icon. Only 'agent_auto': the Inbox Agent records its own changes where
    // it applies them (it knows approved from automatic, and undoes them).
    if (options.source === 'agent_auto') {
      const kind = aiActionKindForLoggedAction(actionType, options.actionValue);
      if (kind) recordAiActions(storage, [emailId], kind, { auto: true });
    }

    // The timeline retains every source for activity/undo. Engagement must
    // describe the human's choices, not feed an agent's own decisions back
    // into categorization as if the user had read or discarded that mail.
    const sender = options.senderAddress;
    if (sender && (!options.source || options.source === 'user')) {
      const statsUpdate: Record<string, number> = {};
      if (actionType === 'read') statsUpdate.readCount = 1;
      else if (actionType === 'delete') statsUpdate.deletedCount = 1;
      else if (actionType === 'reply' || actionType === 'reply_all') statsUpdate.repliedCount = 1;

      if (Object.keys(statsUpdate).length > 0) {
        await (storage as any).upsertSenderStats({ email: sender, ...statsUpdate });
      }
    }
    return id;
  } catch (error) {
    // Don't let action logging errors break the main flow
    logger.error('[Agent] Failed to log action:', errorDiagnostic(error));
    return undefined;
  }
}

/**
 * Log every undo: the activity list reads back from here that the action was undone.
 * As the INVERSE action — re-logging the same type with source 'user' would teach the
 * agent the opposite of what happened (e.g. that the user archives this sender right
 * after un-archiving). Archiving has no inverse, so its undo is a plain 'undo', which
 * no habit is learned from.
 */
async function logUndoOf(action: Pick<UserActionLog, 'id' | 'emailId' | 'threadId' | 'actionType' | 'senderAddress'>, storage: ReturnType<typeof requireStorage>): Promise<void> {
  const inverseAction: Partial<Record<string, UserActionType>> = {
    read: 'unread',
    star: 'unstar',
    important: 'unimportant',
  };
  await logUserAction(action.emailId, inverseAction[action.actionType] ?? 'undo', {
    threadId: action.threadId,
    senderAddress: action.senderAddress,
    source: 'user',
    actionValue: JSON.stringify({ undoOf: action.id }),
  }, storage);
}

/** An action the user took back elsewhere (an Inbox Agent card): the activity list shows it as undone. */
export async function logActionUndone(emailId: string, actionId: string, storage: ReturnType<typeof requireStorage>): Promise<void> {
  const actions: UserActionLog[] = await getAgentRepo(storage).getActionsByEmail(emailId);
  const action = actions.find((entry) => entry.id === actionId);
  if (action && !undoneActionIds(actions).has(actionId)) await logUndoOf(action, storage);
}

/**
 * A named proposal account must still be configured: AccountUnavailableError
 * (fixed words, never the id) otherwise. A registry that cannot be read throws
 * its own error, which the handler logs and answers with its fallback.
 */
function requireProposalAccount(accountId: string): void {
  if (!isRegisteredAccountId(accountId)) throw new AccountUnavailableError();
}

/** The ids of the actions the user took back, from the undo entries among `actions`. */
function undoneActionIds(actions: ReadonlyArray<{ actionValue?: string | null }>): Set<string> {
  const undone = new Set<string>();
  for (const { actionValue } of actions) {
    if (!actionValue?.includes('"undoOf"')) continue;
    try {
      const { undoOf } = JSON.parse(actionValue) as { undoOf?: unknown };
      if (typeof undoOf === 'string') undone.add(undoOf);
    } catch { /* not one of ours */ }
  }
  return undone;
}

export function registerAgentHandlers(): void {
  // No renderer channel writes the learning log (`agent:logAction` /
  // `agent:logActionBatch` were removed, CASA revalidation): nothing in the
  // app called them, and they wrote for any email id the caller named and
  // answered success when the write failed. Actions are logged by main, where
  // they happen (`logUserAction`).

  // ========== Action Counts ==========

  // The AI section's counts of what the AI did (emails.ai_actions).
  ipcMain.handle('agent:getAiActionCounts', async () => {
    try {
      return { success: true, data: getAgentRepo().getAiActionCounts() };
    } catch (error) {
      return ipcFailure('agent:getAiActionCounts', error, 'Could not count what the AI did.');
    }
  });

  ipcMain.handle('agent:getActionStats', async (_event, since?: number) => {
    try {
      const agentRepo = getAgentRepo();
      // An unreadable account list throws: the user would head their own "most interaction" list.
      const stats = await agentRepo.getActionStats(since, readOwnAddresses());
      return { success: true, data: stats };
    } catch (error) {
      return ipcFailure('agent:getActionStats', error, 'Could not load your activity statistics.');
    }
  });

  // ========== Agent Decisions ==========

  /** The AI's replies that wait in Drafts, with the email each one answers: `total` of them, the newest listed. */
  ipcMain.handle('agent:getWaitingDrafts', async () => {
    try {
      const storage = requireStorage();
      const { total, drafts } = getAgentRepo(storage).getWaitingDrafts(8) as { total: number; drafts: AgentDecision[] };
      const answered = new Map((await storage.getEmailsByIds(drafts.map((draft) => draft.emailId))).map((email) => [email.id, email]));
      return {
        success: true,
        data: { total, drafts: drafts.map((draft) => ({ ...draft, subject: answered.get(draft.emailId)?.subject || '', fromName: answered.get(draft.emailId)?.fromName || '' })) },
      };
    } catch (error) {
      return ipcFailure('agent:getWaitingDrafts', error, "Could not load the AI's drafts.");
    }
  });

  // ========== Sender Behaviour ==========

  ipcMain.handle('agent:getSenderTiers', async () => {
    try {
      const agentRepo = getAgentRepo();
      const tiers = agentRepo.getSenderTiers();
      return { success: true, data: tiers };
    } catch (error) {
      return ipcFailure('agent:getSenderTiers', error, 'Could not load your sender groups.');
    }
  });

  ipcMain.handle('agent:getPeakHours', async () => {
    try {
      const agentRepo = getAgentRepo();
      const hours = agentRepo.getPeakActivityHours();
      return { success: true, data: hours };
    } catch (error) {
      return ipcFailure('agent:getPeakHours', error, 'Could not load your busiest hours.');
    }
  });

  // ========== Agent Service ==========

  ipcMain.handle('agent:setConfig', async (_event, config: any) => {
    try {
      const comesBackOn = config?.enabled === true && wasSwitchedOff();
      const p = getUnifiedPipeline();
      if (p) p.updateConfig(config);
      // Mirror to disk so the settings (esp. the `enabled` master switch)
      // survive a restart instead of resetting to OFF each launch.
      if (config && typeof config === 'object') saveAgentConfig(config);

      // Backfill existing Inbox mail into the pipeline (per account, once each).
      if (config?.enabled === true) runBackfillForNewAccounts(500);
      if (comesBackOn) void sortMailFromWhileOff();

      // Profile fields (pushed from Settings → Profile Information). These
      // don't belong in UnifiedPipelineConfig — they're only used by the
      // reply drafter to personalise the LLM prompt and to stamp auto-drafts
      // with a valid From header.
      if (config && (
        'userName' in config ||
        'profileTitle' in config ||
        'profileCompany' in config ||
        'userEmail' in config
      )) {
        setPipelineUserProfile({
          userName: config.userName,
          profileTitle: config.profileTitle,
          profileCompany: config.profileCompany,
          userEmail: config.userEmail,
        });
      }

      // The window sends this after every sync, so after each sent mail too: it
      // passes on the address, and learning itself still happens once a day.
      if (config.userEmail) startAgentLearning(config.userEmail);
      return { success: true };
    } catch (error) { return ipcFailure('agent:setConfig', error, 'Could not save the AI Assist settings.'); }
  });

  ipcMain.handle('agent:setEnabled', async (_event, enabled: boolean) => {
    try {
      const comesBackOn = enabled && wasSwitchedOff();
      const p = getUnifiedPipeline();
      if (p) p.updateConfig({ enabled });
      // Persist the master switch so it holds across restarts.
      saveAgentConfig({ enabled });
      // Same per-account backfill as setConfig.
      if (enabled) runBackfillForNewAccounts(500);
      if (comesBackOn) void sortMailFromWhileOff();
      return { success: true };
    } catch (error) { return ipcFailure('agent:setEnabled', error, 'Could not save the AI Assist settings.'); }
  });

  ipcMain.handle('agent:getProposals', async (_event, accountId?: string) => {
    try {
      if (accountId !== undefined && (typeof accountId !== 'string' || !accountId || accountId.length > 500)) {
        throw new AccountUnavailableError();
      }
      if (accountId !== undefined) requireProposalAccount(accountId);
      const storage = await requireNamedOrActiveStorage(accountId);
      const assertCurrent = async () => {
        if (accountId === undefined) return;
        requireProposalAccount(accountId);
        if (await requireNamedOrActiveStorage(accountId) !== storage) {
          throw new AccountUnavailableError('The proposal account changed while loading.');
        }
      };
      await assertCurrent();
      const agentRepo = getAgentRepo(storage);
      const decisions = await agentRepo.getPendingDecisions();
      await assertCurrent();

      // Enrich with email subject + sender info. Fetch every referenced email
      // in ONE batched query and index by id — avoids an N+1 sequential
      // getEmail per pending decision.
      const emailIds = [...new Set(decisions.map((d: any) => d.emailId).filter(Boolean))];
      const emails = await storage.getEmailsByIds(emailIds as string[]);
      await assertCurrent();
      const emailById = new Map(emails.map((e) => [e.id, e]));

      const enriched = decisions.map((d: any) => {
        const email = emailById.get(d.emailId);
        return {
          ...d,
          subject: email?.subject || '',
          fromName: email?.fromName || '',
          fromAddress: email?.fromAddress || d.senderAddress || '',
        };
      });
      return { success: true, data: enriched };
    } catch (error) { return ipcFailure('agent:getProposals', error, "Could not load the AI's suggestions."); }
  });

  ipcMain.handle('agent:resolveProposal', async (_event, proposalId: string, approved: boolean, actualAction?: unknown, feedback?: string) => {
    try {
      const action = decisionActualAction(actualAction);
      if (!action.ok) return { success: false, error: 'Unknown action' };
      const agentRepo = getAgentRepo();
      await agentRepo.updateDecisionStatus(proposalId, approved ? 'approved' : 'rejected', action.action ?? undefined, feedback);
      return { success: true };
    } catch (error) { return ipcFailure('agent:resolveProposal', error, "Could not save your answer to the AI's suggestion."); }
  });

  ipcMain.handle('agent:getAccuracyMetrics', async (_event, days?: number) => {
    try {
      const agentRepo = getAgentRepo();
      const since = days ? Math.floor(Date.now() / 1000) - (days * 86400) : undefined;
      const accuracy = await agentRepo.getDecisionAccuracy(since, SYSTEM_DISMISSAL_FEEDBACK);
      return { success: true, data: accuracy };
    } catch (error) { return ipcFailure('agent:getAccuracyMetrics', error, 'Could not load how often the AI was right.'); }
  });

  // ========== Agent Activity Log + Undo ==========

  ipcMain.handle('agent:getAgentActions', async (_event, limit?: number) => {
    try {
      const agentRepo = getAgentRepo();
      const storage = requireStorage();
      const actions = await agentRepo.getRecentActions(limit || 100);

      // Enrich with email subject + fromName. One batched lookup indexed by id
      // instead of up to `limit` sequential getEmail calls (N+1).
      const emailIds = [...new Set(actions.map((a: any) => a.emailId).filter(Boolean))];
      const emails = await storage.getEmailsByIds(emailIds as string[]);
      const emailById = new Map(emails.map((e) => [e.id, e]));

      const undone = undoneActionIds(actions);
      const enriched = actions.map((action: any) => {
        const email = emailById.get(action.emailId);
        return {
          ...action,
          undone: undone.has(action.id),
          subject: email?.subject || '',
          fromName: email?.fromName || '',
        };
      });

      return { success: true, data: enriched };
    } catch (error) { return ipcFailure('agent:getAgentActions', error, 'Could not load the AI activity.'); }
  });

  ipcMain.handle('agent:undoAction', async (_event, actionId: string) => {
    try {
      const agentRepo = getAgentRepo();
      const storage = requireStorage();

      // Find the action
      const allActions = await agentRepo.getRecentActions(500);
      const action = allActions.find((a: any) => a.id === actionId);
      if (!action) return { success: false, error: 'Action not found' };
      // A second Undo would change the email again, whatever the user did with it since.
      if (undoneActionIds(allActions).has(actionId)) return { success: false, error: 'This was already undone.' };

      const email = await storage.getEmail(action.emailId);
      if (!email) return { success: false, error: 'Email not found' };

      if (!isUndoableAgentAction(action.actionType)) {
        return { success: false, error: `Cannot undo action type: ${action.actionType}` };
      }
      await undoAgentAction(storage, email, action);

      await logUndoOf(action, storage);

      // The undone action no longer describes the email.
      if (action.source === 'agent_auto' || action.source === 'agent_approved') {
        const kind = aiActionKindForLoggedAction(action.actionType, action.actionValue);
        if (kind) forgetAiActions(storage, [action.emailId], kind);
      }

      logger.info(`[Agent] Undo: reversed ${action.actionType} on ${action.emailId}`);
      return { success: true, data: { undone: action.actionType, emailId: action.emailId } };
    } catch (error) { return ipcFailure('agent:undoAction', error, 'Could not undo that action.'); }
  });

  // ========== Contact Notes ==========

  ipcMain.handle('agent:getNotes', async (_event, email: string, limit?: number) => {
    try {
      const agentRepo = getAgentRepo();
      const notes = agentRepo.getNotes(email, limit);
      return { success: true, data: notes };
    } catch (error) { return ipcFailure('agent:getNotes', error, 'Could not load the notes for this contact.'); }
  });

  ipcMain.handle('agent:addNote', async (_event, email: string, note: string, category: string) => {
    try {
      const agentRepo = getAgentRepo();
      const id = agentRepo.addNote(email, note, category);
      return { success: true, data: { id } };
    } catch (error) { return ipcFailure('agent:addNote', error, 'Could not save the note.'); }
  });

  ipcMain.handle('agent:editNote', async (_event, id: number, note: string) => {
    try {
      const agentRepo = getAgentRepo();
      agentRepo.updateNote(id, note);
      return { success: true };
    } catch (error) { return ipcFailure('agent:editNote', error, 'Could not save the note.'); }
  });

  ipcMain.handle('agent:deleteNote', async (_event, id: number) => {
    try {
      const agentRepo = getAgentRepo();
      agentRepo.deactivateNote(id);
      return { success: true };
    } catch (error) { return ipcFailure('agent:deleteNote', error, 'Could not delete the note.'); }
  });

  // ========== Pipeline Stats + Learning ==========

  ipcMain.handle('agent:getPipelineStats', async () => {
    try {
      const agentRepo = getAgentRepo();
      const stats = agentRepo.getPipelineStats();
      return { success: true, data: stats };
    } catch (error) {
      return ipcFailure('agent:getPipelineStats', error, 'Could not load the AI progress.');
    }
  });

  ipcMain.handle('agent:getCategoryReadiness', async () => {
    try {
      const agentRepo = getAgentRepo();
      const data = agentRepo.getCategoryReadiness();
      return { success: true, data };
    } catch (error) {
      return ipcFailure('agent:getCategoryReadiness', error, 'Could not load which categories the AI is ready to act on.');
    }
  });

  ipcMain.handle('agent:getLearningSummary', async () => {
    try {
      const agentRepo = getAgentRepo();
      const summary = agentRepo.getLearningSummary();
      return { success: true, data: summary };
    } catch (error) {
      return ipcFailure('agent:getLearningSummary', error, 'Could not load what the AI has learned.');
    }
  });

  // ========== Contact Classification ==========

  ipcMain.handle('agent:setContactType', async (_event, email: string, contactType: string, source?: string) => {
    // This renderer operation is an explicit user edit. Automated pipelines
    // use the repository directly and may never masquerade as a user here.
    if (source && source !== 'user') return { success: false, error: 'Contact edits must use the user source' };
    try {
      for (const { storage } of openAccountStorages()) {
        getAgentRepo(storage).setContactType(email, contactType as any, 1.0, 'user');
      }
      return { success: true };
    } catch (error) {
      return ipcFailure('agent:setContactType', error, 'Could not save the contact category.');
    }
  });

  ipcMain.handle('agent:autoClassifyContacts', async (_event, userEmail?: string) => {
    try {
      const count = await refreshContactClassifications(userEmail, { rejects: true });
      return { success: true, data: { classified: count } };
    } catch (error) {
      return ipcFailure('agent:autoClassifyContacts', error, 'Could not classify your contacts.');
    }
  });

  ipcMain.handle('agent:getContactTypeCounts', async () => {
    try {
      const agentRepo = getAgentRepo();
      const counts = agentRepo.getContactTypeCounts();
      return { success: true, data: counts };
    } catch (error) {
      return ipcFailure('agent:getContactTypeCounts', error, 'Could not count your contacts by category.');
    }
  });

  // `agent:executeAction` was removed (CASA revalidation): never bound in the
  // preload, so no window could call it. The pipeline acts on mail through
  // `executeAgentAction` in unified-pipeline-service.

  logger.info('[IPC] Agent handlers registered');
}
