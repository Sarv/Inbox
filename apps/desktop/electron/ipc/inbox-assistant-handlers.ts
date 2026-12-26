import { createHmac, randomBytes } from 'node:crypto';

import { effectiveAIBaseUrl, hasTag, parseAttachmentNames, UserFacingError, type UserActionType } from '@sarvinbox/core';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';

import type { InboxAssistantActivity, InboxAssistantAIUsage } from '../../src/types/inbox-assistant';
import { requireAccountStorage, resolveNamedOrActiveAccountTarget } from '../services/account-target';
import { readOwnAddresses, readRegistryAccounts, resolveAccountIdentity, savedImapServer } from '../services/accounts-registry';
import { forgetAiActions, recordAiActions } from '../services/ai-action-record';
import { readAssistantAttachment } from '../services/assistant-attachment-reader';
import { assistantCalendarEvents } from '../services/assistant-calendar-events';
import { changeAssistantReadFlags, changeAssistantStarFlags, type AssistantReadReceipt } from '../services/assistant-mail-actions';
import { changeAssistantMailLocation } from '../services/assistant-mail-moves';
import { fetchAssistantMessageBody } from '../services/assistant-mailbox-download';
import { searchAssistantServer } from '../services/assistant-server-search';
import { changeEmailCategory } from '../services/classification-actions';
import { readBlob, setBlob } from '../services/core-db';
import { agentSpamVerdicts, createAgentLabel, dropAgentLabel, labelAgentEmails, revertAgentSpamVerdicts, snoozeAgentEmails } from '../services/inbox-agent-mail-actions';
import { createAgentSettingActions } from '../services/inbox-agent-setting-host';
import { createInboxAgentChangeJournal } from '../services/inbox-assistant-change-journal';
import { buildInboxAssistantDashboard } from '../services/inbox-assistant-dashboard';
import { inboxAgentFailureMessage } from '../services/inbox-assistant-failure';
import { inboxAssistantHistory } from '../services/inbox-assistant-history';
import { InboxAssistantService } from '../services/inbox-assistant-service';
import { callInboxAssistantAI, callInboxAssistantChat, INBOX_ASSISTANT_SYSTEM_PROMPT } from '../services/inbox-assistant-usage';
import { getLocalCalendarInvitationService } from '../services/local-calendar-invitations';
import { getLocalCalendarService } from '../services/local-calendar-service';
import { getPipelineAIConfig } from '../services/unified-pipeline-service';
import { getMainWindow, sendToWindow } from '../shared';
import { logIpcFailure } from '../utils/ipc-failure';

import { logActionUndone, logUserAction } from './agent-handlers';
import { restoreEmailsFromTrash } from './email-handlers';
import { verdictDepsOf } from './spam-handlers';

/** The core-DB blob that holds the Inbox Agent's open change cards. */
const CHANGE_JOURNAL_KEY = 'inbox-agent-change-journal';

/**
 * Keys the provider identity below. Per process and never stored: what it
 * guards (how the agent last managed to call the provider) is memory-only, so
 * the identity only has to stay stable for this run.
 */
const PROVIDER_IDENTITY_KEY = randomBytes(32);

/**
 * The named account's storage and queue for a mail action, checked again
 * before every write: a removed or replaced account must not receive a change
 * prepared for the one it replaced.
 */
async function namedAccountTarget(accountId: string) {
  const assertRegistered = () => {
    if (!readRegistryAccounts().some(account => account.id === accountId)) throw new UserFacingError('The account is no longer connected.');
  };
  assertRegistered();
  const storage = await requireAccountStorage(accountId);
  const target = await resolveNamedOrActiveAccountTarget(accountId);
  if (target.storage !== storage) throw new UserFacingError('The account changed.');
  return {
    storage, engine: target.syncEngine,
    assertCurrent: async () => {
      assertRegistered();
      if (await requireAccountStorage(accountId) !== storage) throw new UserFacingError('The account changed.');
    },
  };
}

type AccountStorage = Awaited<ReturnType<typeof requireAccountStorage>>;

/** Records what one change did in the learning history, and keeps each email's entry for an Undo to name. */
function approvedLog(storage: AccountStorage) {
  const logged: Record<string, string> = {};
  const note = async (emailId: string, action: UserActionType, email: { threadId?: string; fromAddress?: string } | null, actionValue?: string) => {
    const id = await logUserAction(emailId, action, { source: 'agent_approved', threadId: email?.threadId, senderAddress: email?.fromAddress, actionValue }, storage);
    if (id) logged[emailId] = id;
  };
  return { note, receipt: (receipt: AssistantReadReceipt): AssistantReadReceipt => (Object.keys(logged).length > 0 ? { ...receipt, logged } : receipt) };
}

/** Record a flag change the user approved on an agent card in the learning history, as the mail view does. */
function flagLogger(storage: AccountStorage, { note }: ReturnType<typeof approvedLog>, [onAction, offAction]: ['read', 'unread'] | ['star', 'unstar']) {
  return async (emailId: string, on: boolean) => note(emailId, on ? onAction : offAction, await storage.getEmail(emailId));
}

function moveLogger(storage: AccountStorage, { note }: ReturnType<typeof approvedLog>) {
  return async (emailId: string, action: 'archive' | 'trash' | 'move', destination: string) =>
    note(emailId, action === 'trash' ? 'delete' : action, await storage.getEmail(emailId), JSON.stringify({ destination }));
}

const service = new InboxAssistantService({
  accounts: () => readRegistryAccounts().map(({ id, email, name }) => ({ id, email, name })),
  history: inboxAssistantHistory,
  calendar: {
    preferences: () => getLocalCalendarService().getPreferences(),
    availability: request => getLocalCalendarService().availability(request),
  },
  providerIdentity: () => {
    const config = getPipelineAIConfig();
    const identity = config as (typeof config & { providerId?: string; authMethod?: string; oauthProvider?: string; oauthEmail?: string });
    // The host retains only this opaque digest. Changing provider credentials,
    // model or endpoint makes the agent learn again how to call it, without exposing a key.
    // A change detector, not password storage: it is compared, never verified
    // against a guess, so a slow KDF would only slow every request. Keyed, so
    // the digest cannot confirm a guessed API key (a short custom-endpoint key
    // could otherwise be brute-forced from it) should it ever leave memory.
    return createHmac('sha256', PROVIDER_IDENTITY_KEY).update(JSON.stringify(config ? {
      type: config.type, model: config.model, baseUrl: effectiveAIBaseUrl(config), apiKey: config.apiKey,
      providerId: identity?.providerId, authMethod: identity?.authMethod,
      oauthProvider: identity?.oauthProvider, oauthEmail: identity?.oauthEmail,
    } : null)).digest('hex');
  },
  callAI: async (prompt, signal, onUsage?: (usage: InboxAssistantAIUsage) => void, options?: { maxOutputTokens?: number }) => {
    signal.throwIfAborted();
    const config = getPipelineAIConfig();
    if (!config) throw new UserFacingError('Choose an AI provider in AI → Providers before asking the Inbox Agent.');
    const callConfig = options?.maxOutputTokens === undefined ? config : { ...config, maxOutputTokens: options.maxOutputTokens };
    return callInboxAssistantAI(callConfig, INBOX_ASSISTANT_SYSTEM_PROMPT, prompt, signal, onUsage);
  },
  callAIChat: async (request, signal, onUsage) => {
    signal.throwIfAborted();
    const config = getPipelineAIConfig();
    if (!config) throw new UserFacingError('Choose an AI provider in AI → Providers before asking the Inbox Agent.');
    return callInboxAssistantChat(config, request, signal, onUsage);
  },
  openMailbox: async accountId => {
    const storage = await requireAccountStorage(accountId);
    return {
      storage, aliases: resolveAccountIdentity(storage).aliases,
      fetchBody: async (email, _folder, options) => {
        // Retrieval has checked completeness; bypass a legacy clean preview
        // rather than letting the download helper treat it as the full body.
        const downloaded = await fetchAssistantMessageBody(accountId, email.id, options?.signal, { force: true });
        if (await requireAccountStorage(accountId) !== storage) throw new UserFacingError('The source account changed during download.');
        return downloaded;
      },
    };
  },
  searchServer: searchAssistantServer,
  calendarEvents: range => assistantCalendarEvents({
    snapshot: value => getLocalCalendarService().snapshot(value),
    eventSources: () => getLocalCalendarInvitationService().eventSources(),
  }, range),
  readAttachment: readAssistantAttachment,
  // Open cards survive a restart: one blob in the encrypted core database. A
  // read that fails throws (readBlob), so the journal is then left alone.
  changeJournal: createInboxAgentChangeJournal({
    read: () => readBlob(CHANGE_JOURNAL_KEY)?.toString('utf8') ?? null,
    write: value => setBlob(CHANGE_JOURNAL_KEY, Buffer.from(value, 'utf8')),
  }),
  // The agent's approved setting changes (inbox-assistant-setting-changes.ts):
  // the Filters page's records and the spam filter's own sender lists.
  settingActions: createAgentSettingActions(namedAccountTarget, readOwnAddresses),
  // The agent's approved change sets (inbox-assistant-change-sets.ts), through
  // the durable, receipt-returning mail-action paths.
  mailActions: {
    setRead: async (accountId, emailIds, read, undoing) => {
      const target = await namedAccountTarget(accountId);
      const log = approvedLog(target.storage);
      const receipt = await changeAssistantReadFlags({ ...target, ...(undoing ? {} : { onChanged: flagLogger(target.storage, log, ['read', 'unread']) }) }, emailIds, read);
      return log.receipt(receipt);
    },
    setStarred: async (accountId, emailIds, starred, undoing) => {
      const target = await namedAccountTarget(accountId);
      const log = approvedLog(target.storage);
      const receipt = await changeAssistantStarFlags({ ...target, ...(undoing ? {} : { onChanged: flagLogger(target.storage, log, ['star', 'unstar']) }) }, emailIds, starred);
      return log.receipt(receipt);
    },
    move: async (accountId, emailIds, to, undoing) => {
      const target = await namedAccountTarget(accountId);
      const log = approvedLog(target.storage);
      const receipt = await changeAssistantMailLocation({ ...target, ...(undoing ? {} : { onChanged: moveLogger(target.storage, log) }) }, emailIds, to);
      return log.receipt(receipt);
    },
    noteUndone: async (accountId, undone) => {
      const { storage } = await namedAccountTarget(accountId);
      for (const { emailId, actionId } of undone) await logActionUndone(emailId, actionId, storage);
    },
    restore: async (accountId, emailIds) => {
      const target = await namedAccountTarget(accountId);
      await target.assertCurrent();
      const { restoredIds, failedIds } = await restoreEmailsFromTrash(target.storage, target.engine, emailIds);
      return { appliedIds: restoredIds, queuedIds: [], failedIds };
    },
    setCategory: async (accountId, emailIds, slug, on, undoing) => {
      const target = await namedAccountTarget(accountId);
      const log = approvedLog(target.storage);
      const receipt = { appliedIds: [] as string[], queuedIds: [] as string[], failedIds: [] as string[] };
      for (const emailId of emailIds) {
        try {
          await target.assertCurrent();
          const before = await target.storage.getEmail(emailId);
          if (!before) { receipt.failedIds.push(emailId); continue; }
          // Already as asked: in no list, as the other receipts report it.
          if (hasTag(before.tags || '||', slug) === on) continue;
          const result = await changeEmailCategory(target.storage, target.engine, emailId, slug, on, savedImapServer(accountId));
          (result.syncStatus === 'queued' ? receipt.queuedIds : receipt.appliedIds).push(emailId);
          if (slug === 'important' && !undoing) {
            try { await log.note(emailId, on ? 'important' : 'unimportant', before); } catch { /* Learning only. */ }
          }
          const after = await target.storage.getEmail(emailId);
          if (after) getMainWindow()?.webContents.send('emails:tags-updated', { emailId, tags: after.tags, accountId });
        } catch { receipt.failedIds.push(emailId); }
      }
      return log.receipt(receipt);
    },
    setLabel: async (accountId, emailIds, name, on) => labelAgentEmails(await agentTarget(accountId), emailIds, name, on),
    createLabel: async (accountId, name) => createAgentLabel(await agentTarget(accountId), name),
    dropLabel: async (accountId, name) => dropAgentLabel(await agentTarget(accountId), name),
    setSnooze: async (accountId, emailIds, until) => snoozeAgentEmails(await agentTarget(accountId), emailIds, until),
    spamVerdict: async (accountId, emailIds, verdict) => {
      const target = await agentTarget(accountId);
      const log = approvedLog(target.storage);
      const receipt = await agentSpamVerdicts(target, verdictDepsOf(target.storage, target.engine), emailIds, verdict, async email => {
        if (verdict === 'spam') await log.note(email.id, 'spam', email);
      });
      return log.receipt(receipt);
    },
    revertSpamVerdict: async (accountId, rows) => {
      const target = await agentTarget(accountId);
      return revertAgentSpamVerdicts(target, verdictDepsOf(target.storage, target.engine), rows);
    },
    // The list's AI icon (emails.ai_actions): approved or automatic, and gone again on Undo.
    recordAiActions: async (accountId, emailIds, kind, auto) => {
      recordAiActions((await namedAccountTarget(accountId)).storage, emailIds, kind, { auto, accountId });
    },
    forgetAiActions: async (accountId, emailIds, kind) => {
      forgetAiActions((await namedAccountTarget(accountId)).storage, emailIds, kind, { accountId });
    },
  },
});

/** The named account as an agent mail target: checked before every write, and the mail list told of each change. */
async function agentTarget(accountId: string) {
  const target = await namedAccountTarget(accountId);
  return { ...target,
    onWritten: (emailId: string, tags: string) => { sendToWindow('emails:tags-updated', { emailId, tags, accountId }); },
    onLabelsChanged: () => { sendToWindow('labels:changed', { accountId }); } };
}

export function registerInboxAssistantHandlers(): void {
  const register = (channel: string, run: (value: unknown, event: IpcMainInvokeEvent) => unknown) => {
    ipcMain.handle(channel, async (event, value: unknown) => {
      const window = getMainWindow();
      if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
        return { success: false, error: 'Inbox Agent requests must come from the main app window.' };
      }
      try { return { success: true, data: await run(value, event) }; }
      catch (error) {
        // One line, class and code only; the window gets a sentence of ours
        // (or the AI classifier's), never the caught error's text (CASA 6.2.1).
        logIpcFailure(channel, error);
        return { success: false, error: inboxAgentFailureMessage(error) };
      }
    });
  };
  // A run's activity goes to the requesting app frame only; never broadcast mailbox details.
  const forward = (event: IpcMainInvokeEvent) => (activity: InboxAssistantActivity) => {
    if (getMainWindow()?.webContents === event.sender && !event.sender.isDestroyed()
      && event.senderFrame === event.sender.mainFrame) {
      try { event.sender.send('inboxAssistant:activity', activity); } catch { /* Window closed during the request. */ }
    }
  };
  register('inboxAssistant:accounts', () => service.accounts());
  register('inboxAssistant:dashboard', value => buildInboxAssistantDashboard(value, {
    accounts: () => service.accounts(), storage: requireAccountStorage,
    calendar: { preferences: () => getLocalCalendarService().getPreferences(), snapshot: range => getLocalCalendarService().snapshot(range) },
  }));
  register('inboxAssistant:chats', () => service.chats());
  register('inboxAssistant:chat', value => service.chat(value));
  register('inboxAssistant:createChat', () => service.createChat());
  register('inboxAssistant:renameChat', value => service.renameChat(value));
  register('inboxAssistant:updateChat', value => service.updateChat(value));
  register('inboxAssistant:deleteChat', value => service.deleteChat(value));
  register('inboxAssistant:rewindChat', value => service.rewindChat(value));
  register('inboxAssistant:restoreRewindChat', value => service.restoreRewindChat(value));
  register('inboxAssistant:draftEmail', (value, event) => service.draftEmail(value, forward(event)));
  register('inboxAssistant:changeSet', (value, event) => service.decideChangeSet(value, forward(event)));
  register('inboxAssistant:ask', (value, event) => service.ask(value, forward(event)));
  register('inboxAssistant:cancel', value => service.cancel(value));
  // `inboxAssistant:history` and `inboxAssistant:clearHistory` were removed in
  // 1.5.4: nothing in the app called them (chats are read and cleared one at a
  // time), and an unused channel is surface the window could still reach.
  register('inboxAssistant:source', async value => {
    const ref = value as { accountId?: unknown; emailId?: unknown; filename?: unknown } | null;
    if (!ref || typeof ref.accountId !== 'string' || !ref.accountId || ref.accountId.length > 500
      || typeof ref.emailId !== 'string' || !ref.emailId || ref.emailId.length > 500
      || (ref.filename !== undefined && (typeof ref.filename !== 'string' || !ref.filename || ref.filename.length > 1024))) {
      throw new UserFacingError('Invalid source reference.');
    }
    if (!readRegistryAccounts().some(account => account.id === ref.accountId)) throw new UserFacingError('The source account is no longer connected.');
    const storage = await requireAccountStorage(ref.accountId);
    const email = await storage.getEmail(ref.emailId);
    if (!email) throw new UserFacingError('This source is no longer available in its original account.');
    if (ref.filename) {
      const names = parseAttachmentNames(email.attachmentNames);
      const attachments = await storage.getAttachments(email.id);
      if (!names.includes(ref.filename) && !attachments.some(item => item.filename === ref.filename)) {
        throw new UserFacingError('This attachment is no longer available on the source message.');
      }
    }
    if (!readRegistryAccounts().some(account => account.id === ref.accountId) || await requireAccountStorage(ref.accountId) !== storage) {
      throw new UserFacingError('The source account is no longer connected.');
    }
    return { emailId: email.id, threadId: email.threadId || email.id, filename: ref.filename };
  });
}
