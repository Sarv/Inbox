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

import type { UserActionType, ActionSource } from '@sarvinbox/core';
import { accountLogLabel, aiActionKindForLoggedAction, createLogger, errorDiagnostic, setEmailReadFlag } from '@sarvinbox/core';
import { ipcMain } from 'electron';

import { AccountUnavailableError, openAccountStorages, requireNamedOrActiveStorage } from '../services/account-target';
import { isRegisteredAccountId } from '../services/accounts-registry';
import { saveAgentConfig, loadAgentConfig } from '../services/agent-config-store';
import { decisionActualAction } from '../services/agent-decision-values';
import { forgetAiActions, recordAiActions } from '../services/ai-action-record';
import { refreshContactClassifications } from '../services/contact-classification-service';
import { getUnifiedPipeline, setPipelineUserProfile } from '../services/unified-pipeline-service';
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

// The agent's backfill + contact-classification + sender-memory build are heavy
// SYNCHRONOUS better-sqlite3 passes (seconds on a large mailbox). They must NOT
// run inline in the agent:setConfig IPC — that froze the main event loop at
// startup and stalled the connect/account IPC (the renderer then flashed "No
// account connected"). Debounce + defer: coalesce the burst of setConfig pushes
// the renderer fires on boot / AI reconfig into ONE run a few seconds later, once
// the UI and account are already up. Best-effort; the data is additive/idempotent.
let agentLearnTimer: NodeJS.Timeout | null = null;
let agentLearnEmail = '';
const AGENT_LEARN_DELAY_MS = 4000;

function scheduleAgentLearning(userEmail: string): void {
  agentLearnEmail = userEmail;
  if (agentLearnTimer) return; // a run is already pending — coalesce into it
  agentLearnTimer = setTimeout(() => {
    agentLearnTimer = null;
    const email = agentLearnEmail;
    if (!email) return;
    try {
      const agentRepo = getAgentRepo();
      const bf = agentRepo.backfillFromHistory();
      const cl = refreshContactClassifications(email, true);
      const m = agentRepo.buildAllSenderMemories(email);
      logger.info(`[Agent] Learning (deferred): +${bf.actionsCreated} actions, ${cl} contacts, ${m} sender memories`);
    } catch (e) {
      logger.warn('[Agent] deferred learning failed:', errorDiagnostic(e));
    }
  }, AGENT_LEARN_DELAY_MS);
  agentLearnTimer.unref?.();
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
 * Log a user action — called from the main process where the action happens
 * This is the central entry point for all behavior tracking.
 * It writes to user_action_log (timeline) AND updates sender_stats (aggregates)
 * via the existing upsertSenderStats — no duplicate data.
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
): Promise<void> {
  try {
    const storage = accountStorage ?? requireStorage();
    const agentRepo = getAgentRepo(storage);
    await agentRepo.logAction({
      id: generateId('act'),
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
  } catch (error) {
    // Don't let action logging errors break the main flow
    logger.error('[Agent] Failed to log action:', errorDiagnostic(error));
  }
}

/**
 * A named proposal account must still be configured: AccountUnavailableError
 * (fixed words, never the id) otherwise. A registry that cannot be read throws
 * its own error, which the handler logs and answers with its fallback.
 */
function requireProposalAccount(accountId: string): void {
  if (!isRegisteredAccountId(accountId)) throw new AccountUnavailableError();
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
      const stats = await agentRepo.getActionStats(since);
      return { success: true, data: stats };
    } catch (error) {
      return ipcFailure('agent:getActionStats', error, 'Could not load your activity statistics.');
    }
  });

  // ========== Agent Decisions ==========

  ipcMain.handle('agent:getDecisionHistory', async (_event, limit?: number, offset?: number) => {
    try {
      const agentRepo = getAgentRepo();
      const decisions = await agentRepo.getDecisionHistory(limit, offset);
      return { success: true, data: decisions };
    } catch (error) {
      return ipcFailure('agent:getDecisionHistory', error, "Could not load the AI's past suggestions.");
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
      const p = getUnifiedPipeline();
      if (p) p.updateConfig(config);
      // Mirror to disk so the settings (esp. the `enabled` master switch)
      // survive a restart instead of resetting to OFF each launch.
      if (config && typeof config === 'object') saveAgentConfig(config);

      // Backfill existing Inbox mail into the pipeline (per account, once each).
      if (config?.enabled === true) runBackfillForNewAccounts(500);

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

      // If userEmail arrives, (re)build the agent's history/contacts/sender
      // memory. This is a set of heavy SYNCHRONOUS better-sqlite3 passes, so it is
      // DEFERRED + DEBOUNCED off this handler (see scheduleAgentLearning) — running
      // it inline froze the main event loop for seconds at startup, stalling the
      // connect/account IPC behind it (the renderer then flashed "No account
      // connected"), and the renderer pushes setConfig repeatedly so it ran N times.
      if (config.userEmail) scheduleAgentLearning(config.userEmail);
      return { success: true };
    } catch (error) { return ipcFailure('agent:setConfig', error, 'Could not save the AI Assist settings.'); }
  });

  ipcMain.handle('agent:setEnabled', async (_event, enabled: boolean) => {
    try {
      const p = getUnifiedPipeline();
      if (p) p.updateConfig({ enabled });
      // Persist the master switch so it holds across restarts.
      saveAgentConfig({ enabled });
      // Same per-account backfill as setConfig.
      if (enabled) runBackfillForNewAccounts(500);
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
      const accuracy = await agentRepo.getDecisionAccuracy(since);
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

      const enriched = actions.map((action: any) => {
        const email = emailById.get(action.emailId);
        return {
          ...action,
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

      const email = await storage.getEmail(action.emailId);
      if (!email) return { success: false, error: 'Email not found' };

      const tags = email.tags || '||';

      // Reverse the action
      switch (action.actionType) {
        case 'read': {
          // Undo read -> mark unread. Through the shared helper so the sidebar
          // badge is incremented with the tag: an undo that only rewrites tags
          // leaves the folder counting one unread thread fewer than the list shows.
          await setEmailReadFlag(storage, action.emailId, false, 'agent undo read');
          break;
        }
        case 'star': {
          // Undo star → remove star
          const tagList = tags.split('|').filter((t: string) => t.length > 0 && t !== 'starred');
          await storage.updateEmail(action.emailId, { tags: tagList.length > 0 ? '|' + tagList.join('|') + '|' : '||' });
          break;
        }
        case 'archive': {
          // Undo archive → move back to inbox
          const folders = await storage.getFolders();
          const inbox = folders.find((f: any) => f.path === 'INBOX');
          if (inbox) {
            let newTags = tags;
            if (!newTags.includes('|INBOX|')) {
              const tl = newTags.split('|').filter((t: string) => t.length > 0);
              tl.push('INBOX');
              newTags = '|' + tl.join('|') + '|';
            }
            await storage.updateEmail(action.emailId, { folderId: inbox.id, tags: newTags });
          }
          break;
        }
        case 'important': {
          const tagList = tags.split('|').filter((t: string) => t.length > 0 && t !== 'important');
          await storage.updateEmail(action.emailId, { tags: tagList.length > 0 ? '|' + tagList.join('|') + '|' : '||' });
          break;
        }
        default:
          return { success: false, error: `Cannot undo action type: ${action.actionType}` };
      }

      // Log the undo as the INVERSE action — re-logging the same type with
      // source 'user' would teach the agent the opposite of what happened
      // (e.g. that the user archives this sender right after un-archiving).
      // UserActionType has no 'unarchive', so archive undos are not logged.
      const inverseAction: Partial<Record<string, UserActionType>> = {
        read: 'unread',
        star: 'unstar',
        important: 'unimportant',
      };
      const undoType = inverseAction[action.actionType];
      if (undoType) {
        await logUserAction(action.emailId, undoType, {
          threadId: action.threadId,
          senderAddress: action.senderAddress,
          source: 'user',
          actionValue: JSON.stringify({ undoOf: actionId }),
        }, storage);
      }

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
      const count = refreshContactClassifications(userEmail, true);
      return { success: true, data: { classified: count } };
    } catch (error) {
      return ipcFailure('agent:autoClassifyContacts', error, 'Could not classify your contacts.');
    }
  });

  ipcMain.handle('agent:getContactTypeCounts', async () => {
    try {
      refreshContactClassifications();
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
