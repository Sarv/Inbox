// Electron preload script - exposes safe IPC methods to renderer

// Sets up the internal IPC bridge the renderer-process Sentry SDK uses to send
// events to the main process. Required because the renderer runs with
// contextIsolation enabled; must be imported for its side effects in every
// preload script. Safe/no-op when Sentry has no DSN configured.
import '@sentry/electron/preload';

import type { AiAction, AiActionKind, AntivirusSetupStatus, IMAPConfig, SyncEngineOptions, SyncStatus, RealtimeEvent, SMTPConfig, SendEmailOptions, FilterRule, FilterRuleInput, FilterCondition, Label, LabelInput, EmailRecord, SearchRange, ViewFilter , SpamUserVerdict, AvailablePanel, PanelResponse, AccountFollowUp, FirstSplitClearAllResult, FirstSplitGetResult, FirstSplitSaveRequest, FirstSplitSaveResult, SarvCatalogResult } from '@sarvinbox/core';
import { contextBridge, ipcRenderer, webFrame } from 'electron';

import type { DefaultAppsAPI } from '../src/types/default-apps';
import type { InboxAssistantAPI, InboxAssistantActionMode, InboxAssistantActivity, InboxAssistantDashboardRequest, InboxAssistantDraftRequest, InboxAssistantRequest, InboxAssistantSource } from '../src/types/inbox-assistant';
import type { InboxAgentChangeSetRequest } from '../src/types/inbox-assistant-changes';
import type { LocalCalendarAPI, LocalCalendarAvailability, LocalCalendarOpenEvent } from '../src/types/local-calendar';
import type { LocalDataAPI } from '../src/types/local-data';
import type { SecureStorageAccessResult, SecureStorageStatus } from '../src/types/secure-storage';
import type { OpenedUnsentMessage, UnsentMessage, UnsentMessageSummary } from '../src/types/unsent-message';
import type { AttachmentScannerSummary, ScannerConnectionTest } from '../src/utils/attachment-scan-failures';
import { clockFromArguments, type SystemClock } from '../src/utils/clock';


import type { PgpComposeDefaults, PgpIpcResult } from './ipc/pgp-handlers';
import type { AccountRemovalImpact } from './services/account-removal-impact';
import type { AccountRevocation } from './services/account-revocation';
import type { AiProviderFetchRequest, AiProviderFetchResult } from './services/ai-provider-proxy';
import type { DomainIdentityRow } from './services/domain-identity-store';
import type { ContactKeySummary, OwnKeySummary, RecipientKeyStatus } from './services/pgp-keyring';
import type { PgpDraftResult, PgpViewResult } from './services/pgp-reader';
import type { SarvCatalogIpcRequest } from './services/sarv-catalog-service';
import type { SenderIdentity, SenderIdentityPolicy } from './services/sender-identity-service';
import type { SpamReputationState } from './services/spam-reputation-service';
import type { UpdateState } from './services/update-policy';

/**
 * A toast mirrored into the renderer when native OS notifications can't be
 * shown (dev, or a platform with no notification daemon). Mirrors the payload
 * built by notification-service's sendInApp().
 */
interface InAppToast {
  id: string;
  title: string;
  body: string;
  subtitle?: string;
  accountId?: string;
  emailId?: string;
  /** Set when the mail may not be in the list on screen (a sent message). */
  threadId?: string;
  calendarEvent?: LocalCalendarOpenEvent;
}

/** Per-account secrets kept in the main-process vault (never renderer disk). */
/** Write-only: secrets go INTO the vault with the host they're for; nothing
 *  here reads one back out (main injects them when it connects). */
interface SecureAccountSecrets {
  imap?: { password?: string; accessToken?: string; refreshToken?: string; host?: string };
  smtp?: { password?: string; accessToken?: string; refreshToken?: string; host?: string };
}

/** An approved mail-server certificate as the account settings show it (CASA 4.1.2). */
interface ApprovedCertificate {
  host: string;
  port: number;
  /** SHA-256 fingerprint, Node's colon-separated form. */
  sha256: string;
  approvedAt: number;
  subject: string;
  issuer: string;
  validTo: string;
}

/** Why a connect was refused before any credential was sent. */
type SecurityRefusalCode = 'STARTTLS_UNAVAILABLE' | 'CERTIFICATE_UNTRUSTED' | 'PLAINTEXT_NOT_ALLOWED';

interface AntivirusConfigureRequest {
  challenge: string;
  allowedAccountIds: string[];
  allowBody: boolean;
  attachmentConsent: boolean;
  bodyConsent: boolean;
}

/** Host-owned missing-setup warning. The ID alone binds the answer to its original attachment. */
export interface UnscannedWarningRequest {
  id: string;
  filename: string;
  accountId: string;
  action: 'view' | 'open' | 'download' | 'calendar';
}

export interface UnscannedWarningResponse {
  id: string;
  choice: 'continue' | 'setup' | 'cancel';
  dontShowAgain: boolean;
}

/** Progress for a trusted, host-owned attachment save or preview. Contains no file bytes. */
export type AttachmentDownloadPhase = 'downloading' | 'uploading' | 'scanning' | 'saving';
export interface AttachmentDownloadProgress {
  requestId: string;
  phase: AttachmentDownloadPhase;
  transferredBytes?: number;
  totalBytes?: number;
}

/** Local rows have changed while the bulk action is still awaiting its server result. */
export interface BulkActionProgress {
  requestId: string;
  action: string;
  accountId?: string;
  emailIds: string[];
}

interface AntivirusProbeResult {
  challenge: string;
  setup: AntivirusSetupStatus;
}

/**
 * The persisted (non-secret) account shape exchanged with the durable accounts
 * registry. Mirrors the renderer's `StoredAccount`; secrets are always stripped
 * before crossing this boundary (main strips again defensively).
 */
interface RegistryAccountDTO {
  id: string;
  email: string;
  name?: string;
  imapConfig: Record<string, any> | null;
  smtpConfig: Record<string, any> | null;
  smtpConfigured: boolean;
  color?: string;
  includeInUnified?: boolean;
  backgroundSync?: boolean;
  notify?: boolean;
  /** Send-as addresses. Absent from `accounts:list` when they could not be read. */
  identities?: string[];
}

// Main asks before the window or the app closes (shutdown-order.ts). Listened to
// here, so a page with no composer code loaded answers at once too.
let keepOpenMessages: () => Promise<boolean> = async () => true;
/** Whether a form in Settings holds typed text that goes with the window ('typed' in the answer). */
let holdsUnsavedText: () => boolean = () => false;
ipcRenderer.on('composeJournal:keepNow', (_event, requestId: string) => {
  void keepOpenMessages().catch(() => false)
    .then((kept) => ipcRenderer.invoke('composeJournal:keptNow', requestId, kept && holdsUnsavedText() ? 'typed' : kept));
});

// Expose protected methods that allow the renderer process to use ipcRenderer
contextBridge.exposeInMainWorld('electronAPI', {
  /** How this computer writes the time of day (src/utils/clock.ts). */
  clock: clockFromArguments(process.argv),
  localData: {
    getProfiles: () => ipcRenderer.invoke('localData:getProfiles'),
    erase: (request: Parameters<LocalDataAPI['erase']>[0]) => ipcRenderer.invoke('localData:erase', request),
  },
  defaultApps: {
    getStatus: () => ipcRenderer.invoke('defaultApps:getStatus'),
    requestDefault: (target: Parameters<DefaultAppsAPI['requestDefault']>[0]) => ipcRenderer.invoke('defaultApps:requestDefault', target),
    openSettings: (target?: Parameters<DefaultAppsAPI['openSettings']>[0]) => ipcRenderer.invoke('defaultApps:openSettings', target),
    setPromptSuppressed: (value: boolean) => ipcRenderer.invoke('defaultApps:setPromptSuppressed', value),
    getPendingOpen: () => ipcRenderer.invoke('defaultApps:getPendingOpen'),
    acknowledgeOpen: (id: string) => ipcRenderer.invoke('defaultApps:acknowledgeOpen', id),
    onPendingOpen: (listener: () => void) => {
      const handler = () => listener();
      ipcRenderer.on('defaultApps:pendingOpen', handler);
      return () => ipcRenderer.removeListener('defaultApps:pendingOpen', handler);
    },
  },
  calendar: {
    invitation: (value: Parameters<LocalCalendarAPI['invitation']>[0]) => ipcRenderer.invoke('calendar:invitation', value),
    respondToInvitation: (value: Parameters<LocalCalendarAPI['respondToInvitation']>[0]) => ipcRenderer.invoke('calendar:respondToInvitation', value),
    snapshot: (range: Parameters<LocalCalendarAPI['snapshot']>[0]) => ipcRenderer.invoke('calendar:snapshot', range),
    saveCalendar: (value: Parameters<LocalCalendarAPI['saveCalendar']>[0]) => ipcRenderer.invoke('calendar:saveCalendar', value),
    deleteCalendar: (id: string) => ipcRenderer.invoke('calendar:deleteCalendar', id),
    saveEvent: (value: Parameters<LocalCalendarAPI['saveEvent']>[0]) => ipcRenderer.invoke('calendar:saveEvent', value),
    deleteEvent: (value: Parameters<LocalCalendarAPI['deleteEvent']>[0]) => ipcRenderer.invoke('calendar:deleteEvent', value),
    savePreferences: (value: Parameters<LocalCalendarAPI['savePreferences']>[0]) => ipcRenderer.invoke('calendar:savePreferences', value),
    availability: (value: Parameters<LocalCalendarAPI['availability']>[0]) => ipcRenderer.invoke('calendar:availability', value),
    importIcs: (value: Parameters<LocalCalendarAPI['importIcs']>[0]) => ipcRenderer.invoke('calendar:importIcs', value),
    importFileIcs: (value: Parameters<LocalCalendarAPI['importFileIcs']>[0]) => ipcRenderer.invoke('calendar:importFileIcs', value),
    snoozeReminder: (value: Parameters<LocalCalendarAPI['snoozeReminder']>[0]) => ipcRenderer.invoke('calendar:snoozeReminder', value),
    exportIcs: (value: Parameters<LocalCalendarAPI['exportIcs']>[0]) => ipcRenderer.invoke('calendar:exportIcs', value),
    onChanged: (listener: () => void) => {
      const handler = () => listener();
      ipcRenderer.on('calendar:changed', handler);
      return () => ipcRenderer.removeListener('calendar:changed', handler);
    },
    onOpenEvent: (listener: (event: LocalCalendarOpenEvent) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, event: LocalCalendarOpenEvent) => listener(event);
      ipcRenderer.on('calendar:openEvent', handler);
      return () => ipcRenderer.removeListener('calendar:openEvent', handler);
    },
  },
  inboxAssistant: {
    accounts: () => ipcRenderer.invoke('inboxAssistant:accounts'),
    dashboard: (request: InboxAssistantDashboardRequest) => ipcRenderer.invoke('inboxAssistant:dashboard', request),
    chats: () => ipcRenderer.invoke('inboxAssistant:chats'),
    chat: (chatId: string) => ipcRenderer.invoke('inboxAssistant:chat', chatId),
    createChat: () => ipcRenderer.invoke('inboxAssistant:createChat'),
    renameChat: (request: { chatId: string; title: string }) => ipcRenderer.invoke('inboxAssistant:renameChat', request),
    updateChat: (request: { chatId: string; pinned?: boolean; actionMode?: InboxAssistantActionMode }) => ipcRenderer.invoke('inboxAssistant:updateChat', request),
    deleteChat: (chatId: string) => ipcRenderer.invoke('inboxAssistant:deleteChat', chatId),
    rewindChat: (request: { chatId: string; exchangeId: string }) => ipcRenderer.invoke('inboxAssistant:rewindChat', request),
    restoreRewindChat: (request: { chatId: string }) => ipcRenderer.invoke('inboxAssistant:restoreRewindChat', request),
    draftEmail: (request: InboxAssistantDraftRequest) => ipcRenderer.invoke('inboxAssistant:draftEmail', request),
    ask: (request: InboxAssistantRequest) => ipcRenderer.invoke('inboxAssistant:ask', request),
    changeSet: (request: InboxAgentChangeSetRequest) => ipcRenderer.invoke('inboxAssistant:changeSet', request),
    cancel: (requestId: string) => ipcRenderer.invoke('inboxAssistant:cancel', requestId),
    onActivity: (listener: (activity: InboxAssistantActivity) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, activity: InboxAssistantActivity) => listener(activity);
      ipcRenderer.on('inboxAssistant:activity', handler);
      return () => ipcRenderer.removeListener('inboxAssistant:activity', handler);
    },
    source: (request: Pick<InboxAssistantSource, 'accountId' | 'emailId' | 'filename'>) => ipcRenderer.invoke('inboxAssistant:source', request),
  } satisfies InboxAssistantAPI,
  // App info
  app: {
    getVersion: () => ipcRenderer.invoke('app:version'),
    openExternal: (url: string) => ipcRenderer.invoke('app:openExternal', url),
    // The Translate menu item: the text and target language only — main builds the address.
    openTranslation: (text: string, targetLanguage: string) =>
      ipcRenderer.invoke('app:openTranslation', text, targetLanguage),
  },
  // New Message and Settings… in the application menu (menu/app-commands.ts).
  appMenu: {
    takeCommand: () => ipcRenderer.invoke('app:takeMenuCommand'),
    onCommand: (listener: () => void) => {
      const handler = () => listener();
      ipcRenderer.on('app:menuCommand', handler);
      return () => { ipcRenderer.removeListener('app:menuCommand', handler); };
    },
  },

  // Appearance. The renderer owns the setting (it lives in localStorage, mirrored
  // to the core DB); this block is only the two things it cannot do itself.
  //
  // `webFrame` is one of the few Electron modules a SANDBOXED preload may use
  // (alongside ipcRenderer/contextBridge) — see the sandbox note in main.ts.
  // Setting the zoom here rather than over IPC keeps it synchronous, so the
  // saved zoom is in effect on the first painted frame instead of one round
  // trip later.
  appearance: {
    setZoomFactor: (factor: number) => webFrame.setZoomFactor(factor),
    getZoomFactor: () => webFrame.getZoomFactor(),
    // The View menu's Zoom In/Out/Actual Size. They deliberately do NOT change
    // the zoom themselves: they report the intent here so Cmd +/- edits the one
    // persisted setting the Appearance tab shows, instead of a second, parallel
    // zoom that is forgotten on restart.
    onZoomCommand: (callback: (command: 'in' | 'out' | 'reset') => void) => {
      const handler = (_event: unknown, command: 'in' | 'out' | 'reset') => callback(command);
      ipcRenderer.on('appearance:zoom-command', handler);
      return () => ipcRenderer.removeListener('appearance:zoom-command', handler);
    },
  },

  // Auto-update. The main process owns all update state and pushes it here;
  // the renderer only renders what it is given and reports button presses back.
  updater: {
    getState: () => ipcRenderer.invoke('updater:state'),
    check: () => ipcRenderer.invoke('updater:check'),
    download: () => ipcRenderer.invoke('updater:download'),
    setAutoUpdate: (enabled: boolean) => ipcRenderer.invoke('updater:setAutoUpdate', enabled),
    install: () => ipcRenderer.invoke('updater:install'),
    skip: () => ipcRenderer.invoke('updater:skip'),
    remindLater: (untilEpochSeconds?: number) => ipcRenderer.invoke('updater:remindLater', untilEpochSeconds),
    dismiss: () => ipcRenderer.invoke('updater:dismiss'),
    // Returns its own disposer: React effects must be able to detach this
    // listener on unmount, or a remount stacks a second one and every state
    // push is handled twice.
    onState: (callback: (state: UpdateState) => void) => {
      const handler = (_event: unknown, state: UpdateState) => callback(state);
      ipcRenderer.on('updater:state', handler);
      return () => ipcRenderer.removeListener('updater:state', handler);
    },
  },

  // System power-state events from Electron's powerMonitor.
  // Used by the renderer to gate IMAP reconnects: after a resume or
  // unlock, network reattach (DHCP + DNS) takes 1-3 seconds, so the
  // renderer waits before triggering a reconnect to avoid burning
  // through the connection manager's retry cap on ENOTFOUND errors.
  system: {
    onSuspend: (callback: () => void) => {
      ipcRenderer.on('system:suspend', () => callback());
    },
    onResume: (callback: () => void) => {
      ipcRenderer.on('system:resume', () => callback());
    },
    onLock: (callback: () => void) => {
      ipcRenderer.on('system:lock', () => callback());
    },
    onUnlock: (callback: () => void) => {
      ipcRenderer.on('system:unlock', () => callback());
    },
    // The log file could not be written for lack of space (true), or can be
    // again (false). Repeated every minute while it lasts.
    onDiskFull: (callback: (full: boolean) => void) => {
      const handler = (_e: unknown, full: boolean) => callback(full);
      ipcRenderer.on('system:disk-full', handler);
      return () => { ipcRenderer.removeListener('system:disk-full', handler); };
    },
    removeAllListeners: () => {
      ipcRenderer.removeAllListeners('system:suspend');
      ipcRenderer.removeAllListeners('system:resume');
      ipcRenderer.removeAllListeners('system:lock');
      ipcRenderer.removeAllListeners('system:unlock');
    },
  },

  // IMAP operations
  imap: {
    connect: (config: IMAPConfig, accountId?: string, options?: { automatic?: boolean }) => ipcRenderer.invoke('imap:connect', config, accountId, options),
    probeCredentials: (config: IMAPConfig, accountId?: string) => ipcRenderer.invoke('imap:probeCredentials', config, accountId),
    disconnect: () => ipcRenderer.invoke('imap:disconnect'),
    getSavedConfig: () => ipcRenderer.invoke('imap:getSavedConfig'),
    clearSavedConfig: () => ipcRenderer.invoke('imap:clearSavedConfig'),
    sync: (options?: SyncEngineOptions) => ipcRenderer.invoke('imap:sync', options),
    backfillChunk: (folderPath: string) => ipcRenderer.invoke('imap:backfillChunk', folderPath),
    stopSync: () => ipcRenderer.invoke('imap:stopSync'),
    isConnected: () => ipcRenderer.invoke('imap:isConnected'),
    ensureConnection: () => ipcRenderer.invoke('imap:ensureConnection'),
    resetAndReconnect: (options?: { networkChanged?: boolean; manual?: boolean }) => ipcRenderer.invoke('imap:resetAndReconnect', options),
    onSyncProgress: (callback: (status: Omit<SyncStatus, 'lastError'>) => void) => {
      ipcRenderer.on('sync:progress', (_event, status) => callback(status));
    },
    removeSyncProgressListener: () => {
      ipcRenderer.removeAllListeners('sync:progress');
    },
    // IDLE (real-time updates)
    startIdle: (folderPath: string) => ipcRenderer.invoke('imap:startIdle', folderPath),
    stopIdle: () => ipcRenderer.invoke('imap:stopIdle'),
    onRealtimeEvent: (callback: (event: RealtimeEvent) => void) => {
      ipcRenderer.on('idle:event', (_event, idleEvent) => callback(idleEvent));
    },
    removeRealtimeEventListener: () => {
      ipcRenderer.removeAllListeners('idle:event');
    },
    // Coalesced "folder counts changed" signal from the main-process background
    // schedulers (backfill / gap-drain), which insert mail WITHOUT per-email IDLE
    // events. Lets the sidebar unread badge update live during a download instead
    // of only on the next user-driven folders reload.
    // `folderPath`, when present, means main reconciled THAT folder's flags
    // against the server (the non-INBOX sweep — IDLE watches INBOX only), so the
    // renderer must re-run its list query too, not just reload the badges.
    // `countedFolders`: folders whose badge main corrected by itself.
    onFoldersUpdated: (callback: (info: { accountId?: string; folderPath?: string; countedFolders?: string[] }) => void) => {
      const handler = (_event: unknown, info: { accountId?: string; folderPath?: string; countedFolders?: string[] }) => callback(info);
      ipcRenderer.on('folders:updated', handler);
      return () => ipcRenderer.removeListener('folders:updated', handler);
    },
    removeFoldersUpdatedListener: () => {
      ipcRenderer.removeAllListeners('folders:updated');
    },
    onDisconnected: (callback: () => void) => {
      ipcRenderer.on('imap:disconnected', () => callback());
    },
    removeDisconnectedListener: () => {
      ipcRenderer.removeAllListeners('imap:disconnected');
    },
    onReconnected: (callback: () => void) => {
      ipcRenderer.on('imap:reconnected', () => callback());
    },
    removeReconnectedListener: () => {
      ipcRenderer.removeAllListeners('imap:reconnected');
    },
    onReconnecting: (callback: () => void) => {
      ipcRenderer.on('imap:reconnecting', () => callback());
    },
    removeReconnectingListener: () => {
      ipcRenderer.removeAllListeners('imap:reconnecting');
    },
    onAuthError: (callback: () => void) => {
      ipcRenderer.on('imap:auth-error', () => callback());
    },
    removeAuthErrorListener: () => {
      ipcRenderer.removeAllListeners('imap:auth-error');
    },
    /** Reconnects stopped before sending anything: a STARTTLS account's server
     *  stopped encrypting (CASA M-5), or its certificate is not trusted (4.1.2). */
    onSecurityError: (callback: (message: string, code: SecurityRefusalCode) => void) => {
      ipcRenderer.on('imap:security-error', (_e, message: string, code?: SecurityRefusalCode) => callback(message, code ?? 'STARTTLS_UNAVAILABLE'));
    },
    removeSecurityErrorListener: () => {
      ipcRenderer.removeAllListeners('imap:security-error');
    },
  },

  // Folder operations
  folders: {
    list: (accountId?: string) => ipcRenderer.invoke('folders:list', accountId),
    setSyncPolicy: (folderId: string, policy: { syncEnabled?: boolean; syncMode?: 'full' | 'headers' | null }) =>
      ipcRenderer.invoke('folders:setSyncPolicy', folderId, policy),
  },

  // Email operations
  emails: {
    list: (folderId: string, limit?: number, offset?: number) =>
      ipcRenderer.invoke('emails:list', folderId, limit, offset),
    get: (emailId: string, accountId?: string) => ipcRenderer.invoke('emails:get', emailId, accountId),
    getThread: (threadId: string, accountId?: string, openFolderPath?: string) =>
      ipcRenderer.invoke('emails:thread', threadId, accountId, openFolderPath),
    repairThreading: (options?: { dryRun?: boolean }) => ipcRenderer.invoke('threads:repair', options || {}),
    search: (query: string) => ipcRenderer.invoke('emails:search', query),
    // Server-side search escalation — pulls the newest server matches the local
    // index is missing into the DB, then the caller re-runs its local search.
    searchServer: (params: { query: any; folderId?: string; accountId?: string; maxFetch?: number }) =>
      ipcRenderer.invoke('emails:searchServer', params),
    getAll: (limit?: number, offset?: number) =>
      ipcRenderer.invoke('emails:getAll', limit, offset),
    // Unified Virtual Folder Methods (Single Source of Truth)
    getImportant: (limit?: number, offset?: number, priorityFirst?: boolean) =>
      ipcRenderer.invoke('emails:getImportant', limit, offset, priorityFirst),
    getStarred: (limit?: number, offset?: number) =>
      ipcRenderer.invoke('emails:getStarred', limit, offset),
    getVirtualFolderCounts: (keys?: Array<'all' | 'starred' | 'important' | 'snoozed'>) =>
      ipcRenderer.invoke('emails:getVirtualFolderCounts', keys),
    getRecent: (options?: { minutes?: number; limit?: number }) =>
      ipcRenderer.invoke('emails:getRecent', options),
    listBySection: (filter: string, limit: number, offset: number, folderPath?: string, viewFilter?: any) =>
      ipcRenderer.invoke('emails:listBySection', filter, limit, offset, folderPath, viewFilter),
    sectionCounts: (filters: string[], folderPath?: string, viewFilter?: any) =>
      ipcRenderer.invoke('emails:sectionCounts', filters, folderPath, viewFilter),
    folderThreadCount: (folderPath?: string, viewFilter?: any) =>
      ipcRenderer.invoke('emails:folderThreadCount', folderPath, viewFilter),
    // On-demand body loading
    fetchBody: (emailId: string, accountId?: string) =>
      ipcRenderer.invoke('emails:fetchBody', emailId, accountId),
    startBodyDownload: (target: number) =>
      ipcRenderer.invoke('emails:startBodyDownload', target),
    stopBodyDownload: () => ipcRenderer.invoke('emails:stopBodyDownload'),
    getBodyDownloadState: () => ipcRenderer.invoke('emails:getBodyDownloadState'),
    onBodyDownloadProgress: (cb: (state: BodyDownloadState) => void) => {
      const listener = (_e: unknown, state: BodyDownloadState) => cb(state);
      ipcRenderer.on('body-download:progress', listener);
      return () => ipcRenderer.removeListener('body-download:progress', listener);
    },
    getRawSource: (emailId: string, accountId?: string) =>
      ipcRenderer.invoke('emails:getRawSource', emailId, accountId),
    saveMessage: (emailId: string, accountId?: string) =>
      ipcRenderer.invoke('emails:saveMessage', emailId, accountId),
    fetchBodiesBatch: (emailIds: string[], accountId?: string) =>
      ipcRenderer.invoke('emails:fetchBodiesBatch', emailIds, accountId),
    downloadBodies: (limit?: number) =>
      ipcRenderer.invoke('emails:downloadBodies', limit),
    onBodyFetched: (callback: (email: any) => void) => {
      // Per-listener unsubscribe (same pattern as contactEnrichment.onRunBatch)
      // so overlapping batch fetches don't kill each other's listener.
      const handler = (_event: unknown, email: any) => callback(email);
      ipcRenderer.on('body:fetched', handler);
      return () => ipcRenderer.removeListener('body:fetched', handler);
    },
    removeBodyFetchedListener: () => {
      ipcRenderer.removeAllListeners('body:fetched');
    },
    downloadAttachment: (emailId: string, filename: string, accountId?: string, requestId?: string) =>
      ipcRenderer.invoke('emails:downloadAttachment', emailId, filename, accountId, requestId),
    downloadAttachmentToDownloads: (emailId: string, filename: string, accountId?: string, requestId?: string) =>
      ipcRenderer.invoke('emails:downloadAttachmentToDownloads', emailId, filename, accountId, requestId),
    openSavedAttachment: (savedFileId: string) => ipcRenderer.invoke('emails:openSavedAttachment', savedFileId),
    revealSavedAttachment: (savedFileId: string) => ipcRenderer.invoke('emails:revealSavedAttachment', savedFileId),
    onAttachmentDownloadProgress: (callback: (progress: AttachmentDownloadProgress) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, progress: AttachmentDownloadProgress) => callback(progress);
      ipcRenderer.on('emails:attachmentDownloadProgress', listener);
      return () => ipcRenderer.removeListener('emails:attachmentDownloadProgress', listener);
    },
    cancelAttachmentDownload: (requestId: string) =>
      ipcRenderer.invoke('emails:cancelAttachmentDownload', requestId),
    getAttachmentBase64: (emailId: string, filename: string, accountId?: string) =>
      ipcRenderer.invoke('emails:getAttachmentBase64', emailId, filename, accountId),
    prepareAttachmentPreview: (emailId: string, filename: string, accountId?: string, requestId?: string) =>
      ipcRenderer.invoke('emails:prepareAttachmentPreview', emailId, filename, accountId, requestId),
    releaseAttachmentPreview: (url: string) => ipcRenderer.invoke('emails:releaseAttachmentPreview', url),
    previewAttachment: (emailId: string, filename: string, accountId?: string, requestId?: string) =>
      ipcRenderer.invoke('emails:previewAttachment', emailId, filename, accountId, requestId),
    getCalendarInvite: (emailId: string, accountId?: string) =>
      ipcRenderer.invoke('emails:getCalendarInvite', emailId, accountId),
    openCalendarInvite: (emailId: string, accountId?: string) =>
      ipcRenderer.invoke('emails:openCalendarInvite', emailId, accountId),
    setCalendarAdded: (emailId: string, added: boolean, accountId?: string) =>
      ipcRenderer.invoke('emails:setCalendarAdded', emailId, added, accountId),
    markRead: (emailId: string, read: boolean, accountId?: string) =>
      ipcRenderer.invoke('emails:markRead', emailId, read, accountId),
    // A tag change that STARTED in main — an extension acting on a card the
    // reader clicked. Every other tag write begins in the renderer, which
    // already flipped its own row before persisting; this is the one direction
    // that had no way back, so the change landed in the database and the list
    // kept rendering the old state.
    onTagsUpdated: (
      callback: (update: { emailId: string; accountId: string | null; tags: string }) => void
    ) => {
      const handler = (
        _event: unknown,
        update: { emailId: string; accountId: string | null; tags: string }
      ) => callback(update);
      ipcRenderer.on('emails:tags-updated', handler);
      return () => ipcRenderer.removeListener('emails:tags-updated', handler);
    },
    // What the AI did to an email changed (emails.ai_actions): redraw its row's AI icon.
    onAiActionsUpdated: (
      callback: (update: { emailId: string; accountId: string | null; aiActions: AiAction[] }) => void
    ) => {
      const handler = (
        _event: unknown,
        update: { emailId: string; accountId: string | null; aiActions: AiAction[] }
      ) => callback(update);
      ipcRenderer.on('emails:ai-actions-updated', handler);
      return () => ipcRenderer.removeListener('emails:ai-actions-updated', handler);
    },
    markStarred: (emailId: string, starred: boolean, accountId?: string) =>
      ipcRenderer.invoke('emails:markStarred', emailId, starred, accountId),
    markImportant: (emailId: string, important: boolean, accountId?: string) =>
      ipcRenderer.invoke('emails:markImportant', emailId, important, accountId),
    moveToFolder: (emailId: string, folderId: string, accountId?: string) =>
      ipcRenderer.invoke('emails:moveToFolder', emailId, folderId, accountId),
    restoreFromTrash: (emailIds: string[], accountId?: string) =>
      ipcRenderer.invoke('emails:restoreFromTrash', emailIds, accountId),
    copyToFolder: (emailId: string, folderId: string, accountId?: string) =>
      ipcRenderer.invoke('emails:copyToFolder', emailId, folderId, accountId),
    bulkMoveToFolder: (emailIds: string[], folderId: string, accountId?: string, requestId?: string) =>
      ipcRenderer.invoke('emails:bulkMoveToFolder', emailIds, folderId, accountId, requestId),
    bulkCopyToFolder: (emailIds: string[], folderId: string, accountId?: string, requestId?: string) =>
      ipcRenderer.invoke('emails:bulkCopyToFolder', emailIds, folderId, accountId, requestId),
    getQuota: (accountId?: string) =>
      ipcRenderer.invoke('account:getQuota', accountId),
    moveToTrash: (emailId: string, accountId?: string) =>
      ipcRenderer.invoke('emails:moveToTrash', emailId, accountId),
    moveToSpam: (emailId: string, accountId?: string, wholeConversation?: boolean) =>
      ipcRenderer.invoke('emails:moveToSpam', emailId, accountId, wholeConversation),
    moveFromSpam: (emailId: string, accountId?: string) =>
      ipcRenderer.invoke('emails:moveFromSpam', emailId, accountId),
    archive: (emailId: string, accountId?: string) =>
      ipcRenderer.invoke('emails:archive', emailId, accountId),
    // `allowPermanent`: the user confirmed "delete forever". Main refuses
    // without it; a row whose own folder is not Trash is moved to Trash
    // instead, answered `{ success: true, movedToTrash: true }`.
    delete: (emailId: string, accountId?: string, allowPermanent?: boolean) =>
      ipcRenderer.invoke('emails:delete', emailId, accountId, allowPermanent),
    undoDelete: (undoId: string) => ipcRenderer.invoke('emails:undoDelete', undoId),
    bulkAction: (emailIds: string[], action: string, accountId?: string, allowPermanent?: boolean, requestId?: string) =>
      ipcRenderer.invoke('emails:bulkAction', emailIds, action, accountId, allowPermanent, requestId),
    onBulkActionProgress: (callback: (progress: BulkActionProgress) => void) => {
      const handler = (_event: unknown, progress: BulkActionProgress) => callback(progress);
      ipcRenderer.on('emails:bulkActionProgress', handler);
      return () => ipcRenderer.removeListener('emails:bulkActionProgress', handler);
    },
    // Remote-image trust sources, per account: the explicit allowlist and the
    // people this account has emailed. No accountId = the active account.
    allowImagesForSender: (address: string, accountId?: string) => ipcRenderer.invoke('images:allowSender', address, accountId),
    getImageAllowedSenders: (accountId?: string) => ipcRenderer.invoke('images:getAllowedSenders', accountId),
    disallowImagesForSender: (address: string, accountId?: string) => ipcRenderer.invoke('images:disallowSender', address, accountId),
    getEmailedAddresses: (accountId?: string) => ipcRenderer.invoke('images:getEmailedAddresses', accountId),
  },

  // Security: the user's link trust/block rules (see Security page).
  security: {
    listLinkRules: () => ipcRenderer.invoke('security:listLinkRules'),
    addLinkRule: (rule: { senderDomain: string; shownDomain: string; actualDomain: string; verdict: 'trust' | 'block' }) =>
      ipcRenderer.invoke('security:addLinkRule', rule),
    removeLinkRule: (id: number) => ipcRenderer.invoke('security:removeLinkRule', id),
    getHeaderBackfillState: () => ipcRenderer.invoke('security:getHeaderBackfillState'),
    kickHeaderBackfill: () => ipcRenderer.invoke('security:kickHeaderBackfill'),
    // The sites the user chose "Don't ask again" for on the link warning: a
    // count and "Forget all". The hosts never cross this bridge.
    getRememberedLinkSites: () => ipcRenderer.invoke('security:getRememberedLinkSites'),
    forgetRememberedLinkSites: () => ipcRenderer.invoke('security:forgetRememberedLinkSites'),
    onHeaderBackfillProgress: (cb: (state: HeaderBackfillState) => void) => {
      const listener = (_e: unknown, state: HeaderBackfillState) => cb(state);
      ipcRenderer.on('header-backfill:progress', listener);
      return () => ipcRenderer.removeListener('header-backfill:progress', listener);
    },
  },

  // Trusted scanner setup. This namespace is never exposed to extension frames.
  antivirus: {
    getOnboardingSetup: () => ipcRenderer.invoke('antivirus:getOnboardingSetup'),
    connectSarvOAuth: (accountId: string) => ipcRenderer.invoke('antivirus:connectSarvOAuth', accountId),
    completeSarvOAuth: (input: { challenge: string; accountId: string; attachmentConsent: boolean }) =>
      ipcRenderer.invoke('antivirus:completeSarvOAuth', input),
    cancelSarvOAuth: () => ipcRenderer.invoke('antivirus:cancelSarvOAuth'),
    getSetup: (extensionId: string) => ipcRenderer.invoke('antivirus:getSetup', extensionId),
    probe: (extensionId: string, endpoint: string, credential?: string) =>
      ipcRenderer.invoke('antivirus:probe', extensionId, endpoint, credential),
    configure: (extensionId: string, config: AntivirusConfigureRequest) =>
      ipcRenderer.invoke('antivirus:configure', extensionId, config),
    disable: (extensionId: string) => ipcRenderer.invoke('antivirus:disable', extensionId),
    listScanners: () => ipcRenderer.invoke('antivirus:listScanners'),
    testConnection: (extensionId: string) => ipcRenderer.invoke('antivirus:testConnection', extensionId),
    getPendingUnscannedWarning: () => ipcRenderer.invoke('antivirus:getPendingUnscannedWarning'),
    respondUnscannedWarning: (response: UnscannedWarningResponse) => ipcRenderer.invoke('antivirus:respondUnscannedWarning', response),
    getUnscannedWarningPreferences: () => ipcRenderer.invoke('antivirus:getUnscannedWarningPreferences'),
    resetUnscannedWarningPreference: (accountId: string) => ipcRenderer.invoke('antivirus:resetUnscannedWarningPreference', accountId),
    onUnscannedWarning: (callback: (payload: UnscannedWarningRequest) => void) => {
      const listener = (_event: unknown, payload: UnscannedWarningRequest) => callback(payload);
      ipcRenderer.on('antivirus:unscannedWarning', listener);
      return () => ipcRenderer.removeListener('antivirus:unscannedWarning', listener);
    },
    onUnscannedWarningClosed: (callback: (id: string) => void) => {
      const listener = (_event: unknown, id: string) => callback(id);
      ipcRenderer.on('antivirus:unscannedWarningClosed', listener);
      return () => ipcRenderer.removeListener('antivirus:unscannedWarningClosed', listener);
    },
    onOpenSetup: (callback: (payload: { extensionId: string }) => void) => {
      const listener = (_event: unknown, payload: { extensionId: string }) => callback(payload);
      ipcRenderer.on('antivirus:openSetup', listener);
      return () => ipcRenderer.removeListener('antivirus:openSetup', listener);
    },
  },

  // Crash/error reporting consent (the first-launch dialog and Settings →
  // General → Send crash reports). Main owns the answer.
  diagnostics: {
    getCrashReports: () => ipcRenderer.invoke('diagnostics:getCrashReports'),
    setCrashReports: (enabled: boolean) => ipcRenderer.invoke('diagnostics:setCrashReports', enabled),
  },

  // Sender identity: the domain's BIMI logo / verified mark, its favicon, and the
  // contact's confirmed photo — cached in main, never fetched by the renderer.
  identity: {
    getSender: (address: string) => ipcRenderer.invoke('identity:getSender', address),
    setPolicy: (policy: SenderIdentityPolicy) => ipcRenderer.invoke('identity:setPolicy', policy),
    list: (limit?: number) => ipcRenderer.invoke('identity:list', limit),
    refresh: (domain: string) => ipcRenderer.invoke('identity:refresh', domain),
    forget: (domain: string) => ipcRenderer.invoke('identity:forget', domain),
    onUpdated: (cb: (event: { domain: string }) => void) => {
      const listener = (_e: unknown, payload: { domain: string }) => cb(payload);
      ipcRenderer.on('identity:updated', listener);
      return () => ipcRenderer.removeListener('identity:updated', listener);
    },
  },

  // Spam filter, reputation stage: the background pass's progress, the Spam
  // tab, and the user's verdicts. What is asked lives in the settings blob.
  spam: {
    getReputationState: () => ipcRenderer.invoke('spam:getReputationState'),
    kickReputation: () => ipcRenderer.invoke('spam:kickReputation'),
    listJudged: (limit?: number, accountId?: string) => ipcRenderer.invoke('spam:listJudged', limit, accountId),
    setUserVerdict: (emailId: string, verdict: SpamUserVerdict, accountId?: string) =>
      ipcRenderer.invoke('spam:setUserVerdict', emailId, verdict, accountId),
    trustSender: (address: string, accountId?: string) =>
      ipcRenderer.invoke('spam:trustSender', address, accountId),
    listTrustedSenders: (accountId?: string) =>
      ipcRenderer.invoke('spam:listTrustedSenders', accountId),
    untrustSender: (address: string, accountId?: string) =>
      ipcRenderer.invoke('spam:untrustSender', address, accountId),
    onReputationProgress: (cb: (state: SpamReputationState) => void) => {
      const listener = (_e: unknown, state: SpamReputationState) => cb(state);
      ipcRenderer.on('spam:reputation-progress', listener);
      return () => ipcRenderer.removeListener('spam:reputation-progress', listener);
    },
  },

  // Storage operations
  storage: {
    // Per-account file size and reclaimable (freelist) space.
    getUsage: () => ipcRenderer.invoke('storage:usage'),
    // Runs VACUUM. Minutes on a large account, and mail sync is paused for it.
    compact: (accountId?: string) => ipcRenderer.invoke('storage:compact', accountId),
  },

  // Contacts operations
  contacts: {
    list: (options: { limit: number; offset: number; search?: string; sortBy?: string; sortOrder?: 'asc' | 'desc'; contactType?: string }) =>
      ipcRenderer.invoke('contacts:list', options),
    get: (id: string, accountId?: string) => ipcRenderer.invoke('contacts:get', id, accountId),
    update: (id: string, updates: any) => ipcRenderer.invoke('contacts:update', id, updates),
    delete: (id: string) => ipcRenderer.invoke('contacts:delete', id),
    scan: () => ipcRenderer.invoke('contacts:scan'),
    findNumbers: (contactId: string) => ipcRenderer.invoke('contacts:findNumbers', contactId),
    // v39 enrichment (accountId optional — targets a specific account's DB when
    // enriching a background account; omitted = active account, legacy behavior)
    recentInbound: (contactId: string, limit?: number, accountId?: string, background?: boolean) =>
      ipcRenderer.invoke('contacts:recentInbound', contactId, limit, accountId, background),
    applyEnrichment: (input: any) => ipcRenderer.invoke('contacts:applyEnrichment', input),
    recordEnrichmentWatermark: (contactId: string, throughEmailAt: number, accountId?: string, review?: { version: number; signatureFingerprint?: string }) =>
      ipcRenderer.invoke('contacts:recordEnrichmentWatermark', contactId, throughEmailAt, accountId, review),
    // Confirm-gated avatars: approve / decline a discovered candidate photo.
    confirmAvatar: (contactId: string, accountId?: string) =>
      ipcRenderer.invoke('contacts:confirmAvatar', contactId, accountId),
    rejectAvatar: (contactId: string, accountId?: string) =>
      ipcRenderer.invoke('contacts:rejectAvatar', contactId, accountId),
    // Fired by the background avatar discovery when new candidate photos land,
    // so the Contacts view can refresh and surface the "use this photo?" prompt.
    onAvatarsUpdated: (cb: () => void) => {
      const handler = () => cb();
      ipcRenderer.on('contacts:avatars-updated', handler);
      return () => ipcRenderer.removeListener('contacts:avatars-updated', handler);
    },
    // Relationship labels can change in the background without a Contacts read.
    onUpdated: (cb: () => void) => {
      const handler = () => cb();
      ipcRenderer.on('contacts:updated', handler);
      return () => ipcRenderer.removeListener('contacts:updated', handler);
    },
    getRelatedByPerson: (contactId: string) =>
      ipcRenderer.invoke('contacts:getRelatedByPerson', contactId),
  },

  // Contact enrichment scheduler bridge — main drives the queue, renderer
  // does the LLM calls one-at-a-time.
  contactEnrichment: {
    onRunBatch: (callback: (payload: { contactIds: string[]; accountId?: string; batchId?: string }) => void) => {
      const handler = (_e: unknown, payload: { contactIds: string[]; accountId?: string; batchId?: string }) => callback(payload);
      ipcRenderer.on('contact-enrichment:run-batch', handler);
      return () => ipcRenderer.removeListener('contact-enrichment:run-batch', handler);
    },
    reportProgress: (payload: { contactId: string; ok: boolean; reason?: string | null; batchId?: string }) =>
      ipcRenderer.invoke('contact-enrichment:report-progress', payload),
    reportBatchDone: (payload?: { batchId?: string; continue?: boolean }) => ipcRenderer.invoke('contact-enrichment:report-batch-done', payload),
    setReady: (ready: boolean, sessionId?: string, providerRevision?: string) => ipcRenderer.invoke('contact-enrichment:set-ready', ready, sessionId, providerRevision),
  },

  // SMTP operations (sending emails)
  smtp: {
    connect: (config: SMTPConfig, accountId?: string) => ipcRenderer.invoke('smtp:connect', config, accountId),
    // Connect a specific account's SMTP on demand (send-as another account).
    connectFor: (accountId: string, config: SMTPConfig) => ipcRenderer.invoke('smtp:connectFor', accountId, config),
    disconnect: () => ipcRenderer.invoke('smtp:disconnect'),
    // Main connected an account's sending by itself, because mail was due.
    onConnected: (callback: (event: { accountId: string }) => void) => {
      const handler = (_e: unknown, event: { accountId: string }) => callback(event);
      ipcRenderer.on('smtp:connected', handler);
      return () => { ipcRenderer.removeListener('smtp:connected', handler); };
    },
    // Persist-first undo-send: enqueue held (durable) → commit when the undo
    // window elapses, or cancel on Undo. See smtp-handlers for the crash-safety.
    sendWithUndo: (options: SendEmailOptions, undoDelayMs: number) => ipcRenderer.invoke('smtp:sendWithUndo', options, undoDelayMs),
    commitSend: (id: number, accountId: string | null) => ipcRenderer.invoke('smtp:commitSend', id, accountId),
    cancelSend: (id: number, accountId: string | null) => ipcRenderer.invoke('smtp:cancelSend', id, accountId),
    // Send later. sendAt is a UTC epoch in SECONDS (the renderer converts from
    // the reader's local pick); reschedule/cancel go through the same outbox.
    scheduleSend: (options: SendEmailOptions, sendAt: number) => ipcRenderer.invoke('smtp:scheduleSend', options, sendAt),
    rescheduleSend: (id: number, sendAt: number, accountId: string | null) =>
      ipcRenderer.invoke('smtp:rescheduleSend', id, sendAt, accountId),
  },

  // Leaving a mailing list. The renderer names the ROUTE, never a URL — main
  // re-reads the message's own List-Unsubscribe headers and resolves it there,
  // so a crafted message cannot name the address this app posts to.
  unsubscribe: {
    run: (emailId: string, route: 'one-click' | 'page' | 'mailto', accountId?: string) =>
      ipcRenderer.invoke('unsubscribe:run', emailId, route, accountId),
  },

  // OpenPGP. Private keys never cross this bridge: a backup is written from
  // main straight into a file the user picked. A decrypted message crosses as
  // its body and attachment METADATA; saving one writes it from main too.
  pgp: {
    status: () => ipcRenderer.invoke('pgp:status'),
    listOwnKeys: () => ipcRenderer.invoke('pgp:listOwnKeys'),
    generateKey: (input: { name: string; email: string; passphrase?: string }) => ipcRenderer.invoke('pgp:generateKey', input),
    importOwnKey: (armored: string, passphrase?: string) => ipcRenderer.invoke('pgp:importOwnKey', armored, passphrase),
    unlock: (fingerprint: string, passphrase: string) => ipcRenderer.invoke('pgp:unlock', fingerprint, passphrase),
    exportOwnKey: (fingerprint: string, passphrase: string) => ipcRenderer.invoke('pgp:exportOwnKey', fingerprint, passphrase),
    exportPublicKey: (fingerprint: string) => ipcRenderer.invoke('pgp:exportPublicKey', fingerprint),
    deleteOwnKey: (fingerprint: string) => ipcRenderer.invoke('pgp:deleteOwnKey', fingerprint),
    setSignByDefault: (fingerprint: string, on: boolean) => ipcRenderer.invoke('pgp:setSignByDefault', fingerprint, on),
    listContactKeys: () => ipcRenderer.invoke('pgp:listContactKeys'),
    importContactKeys: (armored: string) => ipcRenderer.invoke('pgp:importContactKeys', armored),
    deleteContactKey: (email: string, fingerprint: string) => ipcRenderer.invoke('pgp:deleteContactKey', email, fingerprint),
    confirmContactKey: (email: string, fingerprint: string) => ipcRenderer.invoke('pgp:confirmContactKey', email, fingerprint),
    resolveRecipients: (emails: string[], retryFailed?: boolean) => ipcRenderer.invoke('pgp:resolveRecipients', emails, retryFailed),
    composeDefaults: (fromEmail: string) => ipcRenderer.invoke('pgp:composeDefaults', fromEmail),
    signingKeyLocked: (fromEmail: string) => ipcRenderer.invoke('pgp:signingKeyLocked', fromEmail),
    open: (emailId: string, accountId?: string) => ipcRenderer.invoke('pgp:open', emailId, accountId),
    openDraft: (emailId: string, accountId?: string) => ipcRenderer.invoke('pgp:openDraft', emailId, accountId),
    saveAttachment: (emailId: string, accountId: string | undefined, index: number) =>
      ipcRenderer.invoke('pgp:saveAttachment', emailId, accountId, index),
    onUnlocked: (listener: () => void) => {
      const handler = () => listener();
      ipcRenderer.on('pgp:unlocked', handler);
      return () => { ipcRenderer.removeListener('pgp:unlocked', handler); };
    },
    onKeysChanged: (listener: () => void) => {
      const handler = () => listener();
      ipcRenderer.on('pgp:keysChanged', handler);
      return () => { ipcRenderer.removeListener('pgp:keysChanged', handler); };
    },
  },

  // Dialog operations
  dialog: {
    pickFiles: () => ipcRenderer.invoke('dialog:pickFiles'),
  },

  // Signature patterns (cached signatures for AI detection - stores HTML selectors)
  signatures: {
    list: (options?: { limit?: number; offset?: number }) =>
      ipcRenderer.invoke('signatures:list', options),
    getByEmail: (email: string) => ipcRenderer.invoke('signatures:getByEmail', email),
    save: (pattern: { email: string; htmlSelector: string; sampleHtml?: string; emailId?: string; confidence: 'high' | 'medium' | 'low' }) =>
      ipcRenderer.invoke('signatures:save', pattern),
    delete: (id: string) => ipcRenderer.invoke('signatures:delete', id),
    clear: () => ipcRenderer.invoke('signatures:clear'),
  },

  // Sender statistics and management
  sender: {
    getStats: (email: string) => ipcRenderer.invoke('sender:getStats', email),
    listVip: () => ipcRenderer.invoke('sender:listVip'),
  },

  // Snooze operations
  snooze: {
    set: (emailId: string, snoozeUntil: number, accountId?: string) =>
      ipcRenderer.invoke('snooze:set', emailId, snoozeUntil, accountId),
    remove: (emailId: string, accountId?: string) => ipcRenderer.invoke('snooze:remove', emailId, accountId),
    opened: (emailId: string, accountId?: string) => ipcRenderer.invoke('snooze:opened', emailId, accountId),
    listEmails: (options?: { limit?: number; offset?: number; accountIds?: string[] }) =>
      ipcRenderer.invoke('snooze:listEmails', options),
    count: (accountIds?: string[]) => ipcRenderer.invoke('snooze:count', accountIds),
    onWakeup: (callback: (data: { count: number; emailIds: string[] }) => void) => {
      ipcRenderer.on('snooze:wakeup', (_event, data) => callback(data));
    },
    removeWakeupListener: () => {
      ipcRenderer.removeAllListeners('snooze:wakeup');
    },
  },

  // Follow-up reminders ("remind me if nobody replies"). Set on send via
  // SendEmailOptions.followUp; these read and end them. onChanged fires when
  // one is made, and when the checker marks one due or sees a reply.
  followUps: {
    list: () => ipcRenderer.invoke('followUps:list'),
    dismiss: (id: string, accountId?: string) => ipcRenderer.invoke('followUps:dismiss', id, accountId),
    onChanged: (cb: (data: { due: number; replied: number }) => void) => {
      const handler = (_e: unknown, data: { due: number; replied: number }) => cb(data);
      ipcRenderer.on('follow-ups:changed', handler);
      return () => ipcRenderer.removeListener('follow-ups:changed', handler);
    },
  },

  // AI Box operations
  ai: {
    getByCategory: (category: string, limit?: number, offset?: number, folderId?: string, withTotal?: boolean) =>
      ipcRenderer.invoke('ai:getByCategory', category, limit, offset, folderId, withTotal),
    getCategoryCounts: (folderId?: string, mode?: 'unread' | 'total') => ipcRenderer.invoke('ai:getCategoryCounts', folderId, mode),
    getCategoryDefinitions: (accountId?: string) => ipcRenderer.invoke('ai:getCategoryDefinitions', accountId),
    setEmailCategory: (emailId: string, slug: string, on: boolean, accountId?: string) =>
      ipcRenderer.invoke('emails:setCategory', emailId, slug, on, accountId),
    getEmailCategoriesBatch: (emailIds: string[], accountId?: string) => ipcRenderer.invoke('ai:getEmailCategoriesBatch', emailIds, accountId),
    createCategoryDefinition: (def: { name: string; prompt: string; description?: string; icon?: string; color?: string }) => ipcRenderer.invoke('ai:createCategoryDefinition', def),
    restoreCategoryDefinition: (slug: string) => ipcRenderer.invoke('ai:restoreCategoryDefinition', slug),
    upsertCategoryDefinition: (def: any) => ipcRenderer.invoke('ai:upsertCategoryDefinition', def),
    deleteCategoryDefinition: (slug: string) => ipcRenderer.invoke('ai:deleteCategoryDefinition', slug),
    toggleCategoryDefinition: (slug: string, enabled: boolean) => ipcRenderer.invoke('ai:toggleCategoryDefinition', slug, enabled),
    getThreadSummary: (threadId: string, accountId?: string) =>
      ipcRenderer.invoke('ai:getThreadSummary', threadId, accountId),
    saveThreadSummary: (summary: any, accountId?: string) =>
      ipcRenderer.invoke('ai:saveThreadSummary', summary, accountId),
    // First-email split cache — every call names its account (never the active one by default).
    getFirstSplit: (accountId: string, threadId: string, options?: { withSource?: boolean }) =>
      ipcRenderer.invoke('ai:firstSplit:get', accountId, threadId, options),
    saveFirstSplit: (accountId: string, request: FirstSplitSaveRequest) =>
      ipcRenderer.invoke('ai:firstSplit:save', accountId, request),
    clearAllFirstSplits: () =>
      ipcRenderer.invoke('ai:firstSplit:clearAll'),
    removeCategory: (emailId: string) =>
      ipcRenderer.invoke('ai:removeCategory', emailId),
    getUnprocessedEmailCount: (limit?: number, skipRead?: boolean) =>
      ipcRenderer.invoke('ai:getUnprocessedEmailCount', limit, skipRead ?? true),
    getProcessingBreakdown: () => ipcRenderer.invoke('ai:getProcessingBreakdown'),
    setBacklogCap: (cap: number) => ipcRenderer.invoke('ai:setBacklogCap', cap),
    search: (searchQuery: SearchQuery) =>
      ipcRenderer.invoke('ai:search', searchQuery),
    searchCount: (searchQuery: SearchQuery) =>
      ipcRenderer.invoke('ai:searchCount', searchQuery),
    searchSuggest: (partial: string) =>
      ipcRenderer.invoke('search:suggest', partial),
    setProviderConfigured: (configured: boolean) =>
      ipcRenderer.invoke('ai:setProviderConfigured', configured),
    setBackgroundSplitEnabled: (enabled: boolean) =>
      ipcRenderer.invoke('ai:setBackgroundSplitEnabled', enabled),
    listPromptTemplates: () => ipcRenderer.invoke('ai:listPromptTemplates'),
    updatePromptTemplate: (id: string, content: string) =>
      ipcRenderer.invoke('ai:updatePromptTemplate', id, content),
    resetPromptTemplate: (id: string) =>
      ipcRenderer.invoke('ai:resetPromptTemplate', id),
    // Main's first-split scheduler nominating threads (per account) for the
    // renderer's background split job.
    onFirstSplitCandidates: (callback: (data: { refs: { accountId: string; threadId: string }[] }) => void) => {
      ipcRenderer.on('conversation:first-split-candidates', (_event, data) => callback(data));
    },
    removeFirstSplitCandidatesListener: () => {
      ipcRenderer.removeAllListeners('conversation:first-split-candidates');
    },
  },

  // Spammer management operations
  spammers: {
    add: (spammer: { email: string; name?: string; reason?: string }) =>
      ipcRenderer.invoke('spammers:add', spammer),
    remove: (email: string) => ipcRenderer.invoke('spammers:remove', email),
    list: (options?: { limit?: number; offset?: number; search?: string }) =>
      ipcRenderer.invoke('spammers:list', options),
  },

  // Outbox (SMTP send retry queue) + IMAP operation dead-letter queue
  outbox: {
    list: () => ipcRenderer.invoke('outbox:list'),
    get: (id: number, accountId: string | null) => ipcRenderer.invoke('outbox:get', id, accountId),
    counts: () => ipcRenderer.invoke('outbox:counts'),
    retry: (id: number, accountId: string | null) => ipcRenderer.invoke('outbox:retry', id, accountId),
    retryAll: () => ipcRenderer.invoke('outbox:retryAll'),
    delete: (id: number, accountId: string | null) => ipcRenderer.invoke('outbox:delete', id, accountId),
    discardAll: () => ipcRenderer.invoke('outbox:discardAll'),
    // Live signal that the outbox changed (enqueue/sent/failed/drained/deleted).
    onChanged: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on('outbox:changed', handler);
      return () => { ipcRenderer.removeListener('outbox:changed', handler); };
    },
  },
  opQueue: {
    failed: () => ipcRenderer.invoke('opqueue:failed'),
    retry: () => ipcRenderer.invoke('opqueue:retry'),
    retryOne: (id: number, accountId: string | null) => ipcRenderer.invoke('opqueue:retryOne', id, accountId),
    delete: (id: number, accountId: string | null) => ipcRenderer.invoke('opqueue:delete', id, accountId),
    discardAll: () => ipcRenderer.invoke('opqueue:discardAll'),
  },

  // Multi-account: flip the active account (main resolves storage/sync/SMTP to it)
  accounts: {
    setActive: (accountId: string, options?: { adding?: boolean }) => ipcRenderer.invoke('accounts:setActive', accountId, options),
    rekey: (oldId: string, newId: string) => ipcRenderer.invoke('accounts:rekey', oldId, newId),
    remove: (accountId: string) => ipcRenderer.invoke('accounts:remove', accountId),
    // What a removal deletes, counted for the dialog that confirms it.
    removalImpact: (accountId: string) => ipcRenderer.invoke('accounts:removalImpact', accountId),
    // Durable DB-backed registry (source of truth). list → hydrate on startup;
    // save → mirror the renderer's snapshot (upsert-only); get/setActivePointer
    // → the persisted active-account id.
    list: () => ipcRenderer.invoke('accounts:list'),
    save: (accounts: any[]) => ipcRenderer.invoke('accounts:save', accounts),
    getActive: () => ipcRenderer.invoke('accounts:getActive'),
    setActivePointer: (accountId: string | null) => ipcRenderer.invoke('accounts:setActivePointer', accountId),
    // The sections of All Inboxes: emails.listBySection / sectionCounts over the
    // INBOX of several accounts, rows tagged accountId.
    unifiedSection: (opts: { accountIds: string[]; filter: string; limit: number; offset: number; viewFilter?: ViewFilter }) =>
      ipcRenderer.invoke('accounts:unifiedSection', opts),
    unifiedSectionCounts: (opts: { accountIds: string[]; filters: string[]; viewFilter?: ViewFilter }) =>
      ipcRenderer.invoke('accounts:unifiedSectionCounts', opts),
    // One AI category across the accounts' INBOXes, rows tagged accountId.
    unifiedInbox: (opts: { accountIds: string[]; limit?: number; offset?: number; filter?: ViewFilter; aiCategory?: string }) =>
      ipcRenderer.invoke('accounts:unifiedInbox', opts),
    // Merged AI-category counts across accounts for the All-Inboxes category tabs.
    unifiedCategoryCounts: (accountIds: string[], mode?: 'unread' | 'total') => ipcRenderer.invoke('accounts:unifiedCategoryCounts', accountIds, mode),
    // Full-text search across every opted-in account's INBOX (All-Inboxes search).
    unifiedSearch: (opts: { accountIds: string[]; searchQuery: any; limit?: number; offset?: number }) => ipcRenderer.invoke('accounts:unifiedSearch', opts),
    // Per-account INBOX unread counts for the sidebar badges.
    unreadSummary: (accountIds: string[]) => ipcRenderer.invoke('accounts:unreadSummary', accountIds),
    // Tier B: sync one inactive account's INBOX in the background (renderer-driven).
    backgroundSync: (opts: { accountId: string; config: any }) =>
      ipcRenderer.invoke('accounts:backgroundSync', opts),
    // An account NOT on screen was refused by its mail server (code), or its
    // connection came back (code null). The one on screen has its imap:* events.
    onConnectionRefused: (callback: (event: { accountId: string; code: string | null }) => void) => {
      const handler = (_e: unknown, event: { accountId: string; code: string | null }) => callback(event);
      ipcRenderer.on('accounts:connectionRefused', handler);
      return () => { ipcRenderer.removeListener('accounts:connectionRefused', handler); };
    },
  },

  // Durable global app settings (mirror of localStorage in the core DB).
  // getAllSync is SYNCHRONOUS (sendSync) so the renderer can restore settings
  // into localStorage during its earliest bootstrap, before anything reads them.
  appSettings: {
    getAllSync: (): Record<string, string> => {
      try { return ipcRenderer.sendSync('appSettings:getAllSync') || {}; }
      catch { return {}; }
    },
    set: (key: string, value: string) => ipcRenderer.invoke('appSettings:set', key, value),
    delete: (key: string) => ipcRenderer.invoke('appSettings:delete', key),
  },

  // Secure per-account credential vault (safeStorage, main process). Renderer
  // uses this instead of persisting IMAP/SMTP passwords in plaintext localStorage.
  secureCreds: {
    set: (accountId: string, secrets: SecureAccountSecrets) => ipcRenderer.invoke('secureCreds:set', accountId, secrets),
    delete: (accountId: string) => ipcRenderer.invoke('secureCreds:delete', accountId),
    hasPassword: (accountId: string, kind?: 'imap' | 'smtp') => ipcRenderer.invoke('secureCreds:hasPassword', accountId, kind),
    reveal: (accountId: string, kind?: 'imap' | 'smtp') => ipcRenderer.invoke('secureCreds:reveal', accountId, kind),
    status: () => ipcRenderer.invoke('secureCreds:status'),
    requestAccess: () => ipcRenderer.invoke('secureCreds:requestAccess'),
  },

  // Approved mail-server certificates (CASA 4.1.2). Read and remove only:
  // approving one happens in main's own dialog, during a connect the user
  // started from a form (which the form announces with `review`).
  certificates: {
    list: (accountId: string) => ipcRenderer.invoke('certificates:list', accountId),
    remove: (accountId: string, kind: 'imap' | 'smtp') => ipcRenderer.invoke('certificates:remove', accountId, kind),
    review: (accountId: string, kind: 'imap' | 'smtp') => ipcRenderer.invoke('certificates:review', accountId, kind),
  },

  // New-mail OS notifications. The renderer pushes the live config (mode, sound,
  // per-account notify flags, current view); the main process owns the firing.
  // onOpenEmail wires a notification CLICK back to open that mail.
  notifications: {
    setConfig: (config: unknown) => ipcRenderer.invoke('notifications:setConfig', config),
    test: () => ipcRenderer.invoke('notifications:test'),
    onOpenEmail: (cb: (data: { accountId: string; emailId: string; threadId?: string }) => void) => {
      const handler = (_e: unknown, data: { accountId: string; emailId: string; threadId?: string }) => cb(data);
      ipcRenderer.on('notifications:open-email', handler);
      return () => ipcRenderer.removeListener('notifications:open-email', handler);
    },
    // In-app toast mirror — fired when native OS toasts can't be shown (dev, or a
    // platform with no notification daemon) so notifications are still visible.
    onInApp: (cb: (data: InAppToast) => void) => {
      const handler = (_e: unknown, data: InAppToast) => cb(data);
      ipcRenderer.on('notifications:in-app', handler);
      void ipcRenderer.invoke('notifications:inAppListening', true);
      return () => { ipcRenderer.removeListener('notifications:in-app', handler); void ipcRenderer.invoke('notifications:inAppListening', false); };
    },
    // An OAuth account's token could not be refreshed (revoked/expired refresh
    // token, or persistent failures) — the user must sign in again. Fired by the
    // refresh scheduler the moment it gives up, so the in-app banner appears
    // even if the OS notification never does. Does NOT navigate on its own.
    onReauthRequired: (cb: (data: { provider: string; email: string; reason: string }) => void) => {
      const handler = (_e: unknown, data: { provider: string; email: string; reason: string }) => cb(data);
      ipcRenderer.on('oauth:reauth-required', handler);
      return () => ipcRenderer.removeListener('oauth:reauth-required', handler);
    },
    // The account works again (a refresh succeeded, the user signed back in, or
    // the account was removed) — take the banner down without a reload.
    onReauthResolved: (cb: (data: { provider: string; email: string }) => void) => {
      const handler = (_e: unknown, data: { provider: string; email: string }) => cb(data);
      ipcRenderer.on('oauth:reauth-resolved', handler);
      return () => ipcRenderer.removeListener('oauth:reauth-resolved', handler);
    },
    // The user CLICKED the "Sign in again" OS notification — an explicit
    // request to be taken to Settings -> Accounts. Separate from the event
    // above precisely so the failure itself never navigates.
    onReauthOpenSettings: (cb: (data: { provider: string; email: string }) => void) => {
      const handler = (_e: unknown, data: { provider: string; email: string }) => cb(data);
      ipcRenderer.on('oauth:reauth-open-settings', handler);
      return () => ipcRenderer.removeListener('oauth:reauth-open-settings', handler);
    },
  },

  // AI-provider API keys kept in the main-process safeStorage vault (never in
  // renderer localStorage). Write-only for the renderer: it learns which
  // providers have a key, and main attaches keys to requests itself.
  aiSecrets: {
    list: () => ipcRenderer.invoke('aiSecrets:list'),
    set: (providerId: string, apiKey: string, baseUrl?: string) => ipcRenderer.invoke('aiSecrets:set', providerId, apiKey, baseUrl),
    delete: (providerId: string) => ipcRenderer.invoke('aiSecrets:delete', providerId),
    revert: (providerId: string, writeId: number) => ipcRenderer.invoke('aiSecrets:revert', providerId, writeId),
  },

  // AI provider requests that need a saved key or a Sarv sign-in — main adds
  // the credential (a saved key for the endpoint it was saved for only, a Sarv
  // token for Sarv AI endpoints only) and makes the request.
  aiProxy: {
    fetch: (request: AiProviderFetchRequest) => ipcRenderer.invoke('ai:providerFetch', request),
    abort: (requestId: string) => ipcRenderer.invoke('ai:providerFetchAbort', requestId),
  },

  // User-defined inbox filter rules
  filters: {
    list: (accountId?: string) => ipcRenderer.invoke('filters:list', accountId),
    create: (input: FilterRuleInput, accountId?: string) => ipcRenderer.invoke('filters:create', input, accountId),
    update: (id: string, updates: Partial<FilterRuleInput>, accountId?: string) => ipcRenderer.invoke('filters:update', id, updates, accountId),
    delete: (id: string, accountId?: string) => ipcRenderer.invoke('filters:delete', id, accountId),
    reorder: (orderedIds: string[], accountId?: string) => ipcRenderer.invoke('filters:reorder', orderedIds, accountId),
    applyToExisting: (id: string, accountId?: string) => ipcRenderer.invoke('filters:applyToExisting', id, accountId),
    countMatches: (rule: { matchType: 'all' | 'any'; conditions: FilterCondition[] }, accountId?: string) =>
      ipcRenderer.invoke('filters:countMatches', rule, accountId),
  },

  // User-defined labels
  labels: {
    list: (accountId?: string) => ipcRenderer.invoke('labels:list', accountId),
    create: (input: LabelInput, accountId?: string) => ipcRenderer.invoke('labels:create', input, accountId),
    update: (id: string, updates: Partial<LabelInput>) => ipcRenderer.invoke('labels:update', id, updates),
    delete: (id: string) => ipcRenderer.invoke('labels:delete', id),
    setOnEmail: (emailId: string, label: string, on: boolean, accountId?: string) =>
      ipcRenderer.invoke('emails:setLabel', emailId, label, on, accountId),
    // A label came or went in main, not by this window: the Inbox Agent made it, or took it back.
    onChanged: (callback: (event: { accountId: string }) => void) => {
      const handler = (_e: unknown, event: { accountId: string }) => callback(event);
      ipcRenderer.on('labels:changed', handler);
      return () => { ipcRenderer.removeListener('labels:changed', handler); };
    },
  },

  // AI Categorization (main process service)
  aiCategorization: {
    start: (config: any, mode: string, options?: any) =>
      ipcRenderer.invoke('ai-categorization:start', config, mode, options),
    stop: () => ipcRenderer.invoke('ai-categorization:stop'),
    onProgress: (callback: (data: any) => void) => {
      ipcRenderer.on('ai-categorization:progress', (_event, data) => callback(data));
    },
    onComplete: (callback: (data: any) => void) => {
      ipcRenderer.on('ai-categorization:complete', (_event, data) => callback(data));
    },
    onError: (callback: (data: any) => void) => {
      ipcRenderer.on('ai-categorization:error', (_event, data) => callback(data));
    },
    onLog: (callback: (data: { level: 'info' | 'warn' | 'error'; message: string; ts: number }) => void) => {
      ipcRenderer.on('ai-categorization:log', (_event, data) => callback(data));
    },
    removeListeners: () => {
      ipcRenderer.removeAllListeners('ai-categorization:progress');
      ipcRenderer.removeAllListeners('ai-categorization:complete');
      ipcRenderer.removeAllListeners('ai-categorization:error');
      ipcRenderer.removeAllListeners('ai-categorization:log');
    },
  },

  // Draft operations (auto-save to IMAP Drafts)
  drafts: {
    save: (draft: { to?: string; cc?: string; bcc?: string; subject?: string; body?: string; htmlBody?: string; inReplyTo?: string; threadId?: string; accountId?: string; from?: string; attachments?: { filename: string; content: string; contentType?: string }[]; pgp?: { encrypt?: boolean }; calendarAvailability?: LocalCalendarAvailability; composeId?: string; journalRev?: number }) =>
      ipcRenderer.invoke('drafts:save', draft),
    getCalendarAvailability: (messageId: string, accountId?: string) => ipcRenderer.invoke('drafts:get-calendar-availability', messageId, accountId),
    delete: (options: { messageId?: string; replacedBy?: string; composeId?: string; subject?: string; to?: string; threadId?: string; accountId?: string; savedAt?: number }) =>
      ipcRenderer.invoke('drafts:delete', options),
    findForThread: (messageIds: string[], accountId?: string) =>
      ipcRenderer.invoke('drafts:find-for-thread', messageIds, accountId),
    debug: (event: string, data?: Record<string, unknown>) => ipcRenderer.invoke('drafts:debug', event, data),
    // Main deleted draft(s) (e.g. the thread's lingering draft after a reply was
    // sent) — drop them from any open view.
    onRemoved: (callback: (data: { threadId: string; messageIds: string[] }) => void) => {
      const handler = (_e: unknown, data: { threadId: string; messageIds: string[] }) => callback(data);
      ipcRenderer.on('drafts:removed', handler);
      return () => ipcRenderer.removeListener('drafts:removed', handler);
    },
    onSaved: (callback: (data: { messageId: string; threadId?: string; composeId?: string }) => void) => {
      const handler = (_e: unknown, data: { messageId: string; threadId?: string; composeId?: string }) => callback(data);
      ipcRenderer.on('drafts:saved', handler);
      return () => ipcRenderer.removeListener('drafts:saved', handler);
    },
  },

  // Messages being written, kept until they are sent, saved or discarded
  composeJournal: {
    keep: (message: UnsentMessage) => ipcRenderer.invoke('composeJournal:keep', message),
    forget: (composeId: string) => ipcRenderer.invoke('composeJournal:forget', composeId),
    list: () => ipcRenderer.invoke('composeJournal:list'),
    open: (composeId: string) => ipcRenderer.invoke('composeJournal:open', composeId),
    onKeepNow: (keepNow: () => Promise<boolean>) => { keepOpenMessages = keepNow; },
    onAskUnsavedText: (holds: () => boolean) => { holdsUnsavedText = holds; },
  },

  // Email Agent operations (behavior tracking, decisions, learning)
  agent: {
    getActionStats: (since?: number) =>
      ipcRenderer.invoke('agent:getActionStats', since),
    getAiActionCounts: () =>
      ipcRenderer.invoke('agent:getAiActionCounts'),
    listAiMarkedRead: () =>
      ipcRenderer.invoke('pipeline:listAiMarkedRead'),
    getAiSpamOpinion: (emailId: string, accountId?: string) =>
      ipcRenderer.invoke('pipeline:aiSpamOpinion', emailId, accountId),
    // Agent decisions
    getWaitingDrafts: () =>
      ipcRenderer.invoke('agent:getWaitingDrafts'),
    // Behavior analysis
    getSenderTiers: () => ipcRenderer.invoke('agent:getSenderTiers'),
    getPeakHours: () => ipcRenderer.invoke('agent:getPeakHours'),
    getLearningSummary: () => ipcRenderer.invoke('agent:getLearningSummary'),
    // Contact classification
    setContactType: (email: string, contactType: string, source?: string) =>
      ipcRenderer.invoke('agent:setContactType', email, contactType, source),
    autoClassifyContacts: (userEmail: string) =>
      ipcRenderer.invoke('agent:autoClassifyContacts', userEmail),
    getContactTypeCounts: () => ipcRenderer.invoke('agent:getContactTypeCounts'),
    // Agent activity + undo
    getAgentActions: (limit?: number) =>
      ipcRenderer.invoke('agent:getAgentActions', limit),
    undoAction: (actionId: string) =>
      ipcRenderer.invoke('agent:undoAction', actionId),
    // Contact notes (knowledge base)
    getNotes: (email: string, limit?: number) =>
      ipcRenderer.invoke('agent:getNotes', email, limit),
    addNote: (email: string, note: string, category: string) =>
      ipcRenderer.invoke('agent:addNote', email, note, category),
    editNote: (id: number, note: string) =>
      ipcRenderer.invoke('agent:editNote', id, note),
    deleteNote: (id: number) =>
      ipcRenderer.invoke('agent:deleteNote', id),
    // Pipeline control
    setAIConfig: (config: { type: string; apiKey: string; providerId?: string; model: string; baseUrl?: string; authMethod?: 'apiKey' | 'oauth'; oauthProvider?: 'sarv'; oauthEmail?: string }) =>
      ipcRenderer.invoke('pipeline:setAIConfig', config),
    // The last AI provider is gone: main stops using its copies now.
    clearAIConfig: () => ipcRenderer.invoke('pipeline:clearAIConfig'),
    setCategoryLabels: (cfg: { enabled: boolean; folderMode: 'copy' | 'move' }) =>
      ipcRenderer.invoke('pipeline:setCategoryLabels', cfg),
    syncCategoryLabels: (limit?: number) => ipcRenderer.invoke('pipeline:syncCategoryLabels', limit),
    removeCategoryLabels: () => ipcRenderer.invoke('pipeline:removeCategoryLabels'),
    // Live per-email categorization result from the unified pipeline (any
    // account). Lets the UI show category badges/counts without a refresh.
    onEmailProcessed: (callback: (data: { emailId: string; categories?: string[] }) => void) => {
      const handler = (_e: unknown, data: { emailId: string; categories?: string[] }) => callback(data);
      ipcRenderer.on('pipeline:email-processed', handler);
      return () => { ipcRenderer.removeListener('pipeline:email-processed', handler); };
    },
    // Whether the BACKGROUND pipeline currently has a usable AI provider. Lets
    // the renderer surface an "AI paused" banner (and attempt a self-heal
    // re-push) instead of the pipeline silently skipping every mail.
    onPipelineAIStatus: (callback: (data: { available: boolean; reason: string }) => void) => {
      const handler = (_e: unknown, data: { available: boolean; reason: string }) => callback(data);
      ipcRenderer.on('ai:pipeline-status', handler);
      return () => { ipcRenderer.removeListener('ai:pipeline-status', handler); };
    },
    // Pipeline stats
    getPipelineStats: () => ipcRenderer.invoke('agent:getPipelineStats'),
    getCategoryReadiness: () => ipcRenderer.invoke('agent:getCategoryReadiness'),
    // Agent service (autonomous agent)
    setConfig: (config: any) => ipcRenderer.invoke('agent:setConfig', config),
    setEnabled: (enabled: boolean) => ipcRenderer.invoke('agent:setEnabled', enabled),
    getProposals: (accountId?: string) => accountId === undefined
      ? ipcRenderer.invoke('agent:getProposals') : ipcRenderer.invoke('agent:getProposals', accountId),
    resolveProposal: (proposalId: string, approved: boolean, actualAction?: string, feedback?: string) =>
      ipcRenderer.invoke('agent:resolveProposal', proposalId, approved, actualAction, feedback),
    getAccuracyMetrics: (days?: number) => ipcRenderer.invoke('agent:getAccuracyMetrics', days),
    // Agent event listeners
    onNewProposal: (callback: (proposal: any) => void) => {
      ipcRenderer.on('agent:new-proposal', (_event, proposal) => callback(proposal));
    },
    onExecuteAction: (callback: (data: { emailId: string; action: string; value?: string }) => void) => {
      ipcRenderer.on('agent:execute-action', (_event, data) => callback(data));
    },
    onDraftReady: (callback: (data: { emailId: string; decisionId: string; draftBody: string; sent?: boolean }) => void) => {
      const handler = (_event: any, data: any) => callback(data);
      ipcRenderer.on('agent:draft-ready', handler);
      return () => ipcRenderer.removeListener('agent:draft-ready', handler);
    },
    // Live pipeline backlog counters (extraction/agent pending) every tick.
    onPipelineStats: (callback: (data: { extractionPending?: number; agentPending?: number }) => void) => {
      const handler = (_event: any, data: any) => callback(data);
      ipcRenderer.on('pipeline:stats', handler);
      return () => ipcRenderer.removeListener('pipeline:stats', handler);
    },
    removeAgentListeners: () => {
      ipcRenderer.removeAllListeners('agent:new-proposal');
      ipcRenderer.removeAllListeners('agent:execute-action');
      ipcRenderer.removeAllListeners('agent:draft-ready');
    },
  },

  // OAuth (Google/Microsoft/Yahoo/Sarv) sign-in flow
  oauth: {
    listProviders: () => ipcRenderer.invoke('oauth:listProviders'),
    startFlow: (providerId: 'gmail' | 'microsoft' | 'yahoo' | 'sarv') =>
      ipcRenderer.invoke('oauth:startFlow', providerId),
    cancel: () => ipcRenderer.invoke('oauth:cancel'),
    listAccounts: () => ipcRenderer.invoke('oauth:listAccounts'),
    // Accounts already known to need re-authentication. Pulled on mount so a
    // window that opened after the failure still shows the banner.
    listReauthRequired: () => ipcRenderer.invoke('oauth:listReauthRequired'),
    signOut: (providerId: 'gmail' | 'microsoft' | 'yahoo' | 'sarv', email: string) =>
      ipcRenderer.invoke('oauth:signOut', providerId, email),
    // One Sarv CAI catalog list for the AI pickers, fetched by main with the
    // account's token. No access token ever crosses to the renderer (CASA I-2).
    sarvCatalog: (request: SarvCatalogIpcRequest) => ipcRenderer.invoke('oauth:sarvCatalog', request),
  },

  // Extension management operations
  extensions: {
    list: () => ipcRenderer.invoke('extensions:list'),
    getInfo: (extensionId: string) => ipcRenderer.invoke('extensions:getInfo', extensionId),
    enable: (extensionId: string) => ipcRenderer.invoke('extensions:enable', extensionId),
    disable: (extensionId: string) => ipcRenderer.invoke('extensions:disable', extensionId),
    uninstall: (extensionId: string) => ipcRenderer.invoke('extensions:uninstall', extensionId),
    selectAndInstall: () => ipcRenderer.invoke('extensions:selectAndInstall'),
    browse: (options?: { force?: boolean }) => ipcRenderer.invoke('extensions:browse', options),
    registryDetail: (extensionId: string) =>
      ipcRenderer.invoke('extensions:registryDetail', extensionId),
    installFromRegistry: (extensionId: string, permissions: string[]) =>
      ipcRenderer.invoke('extensions:installFromRegistry', extensionId, permissions),
    // Panels. `listPanels` is re-read whenever extensions change: a disabled
    // extension's panel has to disappear straight away.
    listPanels: () => ipcRenderer.invoke('extensions:listPanels'),
    takeHeldProblems: () => ipcRenderer.invoke('extensions:takeHeldProblems'),
    getHeldBack: () => ipcRenderer.invoke('extensions:getHeldBack'),
    startHeldBack: () => ipcRenderer.invoke('extensions:startHeldBack'),
    // One request from a panel iframe, relayed verbatim. The renderer must not
    // interpret it — main re-validates and permission-checks every field.
    panelRequest: (
      extensionId: string,
      payload: unknown,
      context?: { currentMessageId?: string; currentAccountId?: string },
    ) => ipcRenderer.invoke('extensions:panelRequest', extensionId, payload, context),
    // Cards an extension asked to show. The payload is already sanitised in the
    // main process (capped strings, namespaced id, malformed fields dropped) —
    // the renderer never sees what an extension literally passed.
    onNotify: (callback: (card: ExtensionNotificationCard) => void) => {
      const listener = (_event: unknown, card: ExtensionNotificationCard) => callback(card);
      ipcRenderer.on('extensions:notify', listener);
      return () => ipcRenderer.removeListener('extensions:notify', listener);
    },
    onDismiss: (callback: (payload: { id: string; extensionId: string }) => void) => {
      const listener = (_event: unknown, payload: { id: string; extensionId: string }) =>
        callback(payload);
      ipcRenderer.on('extensions:dismiss', listener);
      return () => ipcRenderer.removeListener('extensions:dismiss', listener);
    },
    // An extension asked for one of its own panels to be shown. The renderer
    // still decides whether it can honour it right now.
    onOpenPanel: (callback: (payload: { extensionId: string; panelId: string }) => void) => {
      const listener = (_event: unknown, payload: { extensionId: string; panelId: string }) =>
        callback(payload);
      ipcRenderer.on('extensions:openPanel', listener);
      return () => ipcRenderer.removeListener('extensions:openPanel', listener);
    },
    // A panel page this window could not load: its frame stays empty.
    onPanelFailed: (callback: (payload: { extensionId: string }) => void) => {
      const listener = (_event: unknown, payload: { extensionId: string }) => callback(payload);
      ipcRenderer.on('extensions:panelFailed', listener);
      return () => ipcRenderer.removeListener('extensions:panelFailed', listener);
    },
    onOpenMessage: (
      callback: (payload: { extensionId: string; emailId: string; accountId?: string }) => void,
    ) => {
      const listener = (
        _event: unknown,
        payload: { extensionId: string; emailId: string; accountId?: string },
      ) => callback(payload);
      ipcRenderer.on('extensions:openMessage', listener);
      return () => ipcRenderer.removeListener('extensions:openMessage', listener);
    },
    // A reader acted on a card. Reporting is fire-and-await: whether an
    // extension is listening is the main process's business, not the UI's.
    cardAction: (
      notificationId: string,
      action: {
        action: 'copy' | 'dismiss' | 'expire' | 'open';
        fieldIndex?: number;
        fieldLabel?: string;
        emailId?: string;
        accountId?: string;
        activeAccountId?: string;
      },
    ) => ipcRenderer.invoke('extensions:cardAction', notificationId, action),
    // Capabilities. The app asks for a JOB by name and takes whichever
    // extension serves it; nothing in the renderer names an extension.
    invoke: (capability: string, ...args: unknown[]) =>
      ipcRenderer.invoke('extensions:invoke', capability, args),
    // Listen for AI complete requests from main process (for extension AI backend)
    onAICompleteRequest: (callback: (request: { requestId: string; systemPrompt: string; userPrompt: string; maxTokens?: number }) => void) => {
      ipcRenderer.on('ai:complete-request', (_event, request) => callback(request));
    },
    sendAICompleteResponse: (response: { requestId: string; success: boolean; result?: string; error?: string }) => {
      ipcRenderer.send('ai:complete-response', response);
    },
    removeAICompleteListener: () => {
      ipcRenderer.removeAllListeners('ai:complete-request');
    },
  },
  // Renderer → main log forwarding, so renderer log lines land in the same
  // app.log as the main process. Fire-and-forget (send, not invoke) so logging
  // never blocks on an IPC round-trip; redaction happens in the main process.
  log: {
    forward: (record: { level: string; name: string; text: string }) =>
      ipcRenderer.send('log:forward', record),
  },
});

// Type definitions for the exposed API
/** A row of the Security page's Spam tab: what the filter had an opinion on. */
export interface SpamJudgedRow {
  id: string;
  subject: string | null;
  fromAddress: string;
  fromName: string | null;
  date: number;
  folderPath: string;
  tags: string;
  spamScore: number | null;
  spamReasons: string | null;
  spamUserVerdict: SpamUserVerdict | null;
  /** Where it is: the `spam` tag stays on mail that was deleted or archived, and does not say. */
  place: 'spam' | 'inbox' | 'elsewhere';
}

/** Progress of the header backfill over older mail (see header-backfill.ts). */
export interface HeaderBackfillState {
  /** Messages still missing an authentication verdict or a spam score. */
  remaining: number;
  /** Verdicts written since the app started. */
  done: number;
  /** A tick is currently fetching. */
  running: boolean;
  /** Nothing left to fetch. */
  drained: boolean;
}

/** Progress of a manual body download (see `emails:startBodyDownload`). */
export interface BodyDownloadState {
  active: boolean;
  target: number;
  downloaded: number;
  remaining: number;
}

export interface ElectronAPI {
  /** How this computer writes the time of day, or null when main did not say. */
  clock: SystemClock | null;
  localData: LocalDataAPI;
  defaultApps: DefaultAppsAPI;
  calendar: LocalCalendarAPI;
  inboxAssistant: InboxAssistantAPI;
  app: {
    getVersion: () => Promise<{ success: boolean; data?: string; error?: string }>;
    /**
     * Open a URL in the browser through main's external-link gate, which warns
     * before an untrusted host. `cancelled`: the user chose Cancel.
     */
    openExternal: (url: string) => Promise<{ success: boolean; cancelled?: boolean; error?: string }>;
    /**
     * Translate a message's text in Google Translate. Main builds the address
     * from the text (at most TRANSLATE_MAX_CHARS) and the target language.
     */
    openTranslation: (text: string, targetLanguage: string) => Promise<{ success: boolean; error?: string }>;
  };
  appMenu: {
    /** The menu command that waits, if any. It is given out once. */
    takeCommand: () => Promise<'new-message' | 'settings' | null>;
    /** Called when one waits. Returns its own disposer. */
    onCommand: (listener: () => void) => () => void;
  };
  appearance: {
    setZoomFactor: (factor: number) => void;
    getZoomFactor: () => number;
    /** Returns its own disposer so a React effect can detach on unmount. */
    onZoomCommand: (callback: (command: 'in' | 'out' | 'reset') => void) => () => void;
  };
  updater: {
    getState: () => Promise<{ success: boolean; data?: UpdateState; error?: string }>;
    /** Manual check. Always resolves with a state worth showing the user. */
    check: () => Promise<{ success: boolean; data?: UpdateState; error?: string }>;
    /** Start fetching an available update. Fails if none is waiting. */
    download: () => Promise<{ success: boolean; data?: UpdateState; error?: string }>;
    /** Toggle background downloading. Returns the state the toggle should render. */
    setAutoUpdate: (
      enabled: boolean,
    ) => Promise<{ success: boolean; data?: UpdateState; error?: string }>;
    /** Quit, install the staged update and relaunch. Fails if none is staged, or (code CANCELLED) if the user chose to go on writing. */
    install: () => Promise<{ success: boolean; error?: string; code?: string }>;
    skip: () => Promise<{ success: boolean; data?: UpdateState; error?: string }>;
    /** Snooze prompts until a UTC epoch-SECONDS moment, or for six hours when omitted. */
    remindLater: (
      untilEpochSeconds?: number,
    ) => Promise<{ success: boolean; data?: UpdateState; error?: string }>;
    dismiss: () => Promise<{ success: boolean; data?: UpdateState; error?: string }>;
    /** Subscribe to pushed state. Call the returned disposer to unsubscribe. */
    onState: (callback: (state: UpdateState) => void) => () => void;
  };
  system: {
    onSuspend: (callback: () => void) => void;
    onResume: (callback: () => void) => void;
    onLock: (callback: () => void) => void;
    onUnlock: (callback: () => void) => void;
    /** Whether the disk is full, as main found it. Answers an unsubscribe. */
    onDiskFull: (callback: (full: boolean) => void) => () => void;
    removeAllListeners: () => void;
  };
  imap: {
    /** `healedAuthMethod` is set when main repaired an account that was marked
     *  oauth2 but whose server rejected the token; persist it to make it stick. */
    /** `code` 'STARTTLS_UNAVAILABLE': a STARTTLS account's server would not
     *  encrypt; 'CERTIFICATE_UNTRUSTED': its certificate is not approved (main
     *  asked only if the connect was armed with certificates.review). `error`
     *  says what the user can do. */
    /** `automatic`: the app started it, not the user; a sign-in the server refused is then held back. */
    /** `settingsKept`: settings the user changed did not work; the account keeps the ones it had, and its connection. */
    connect: (config: IMAPConfig, accountId?: string, options?: { automatic?: boolean }) => Promise<{ success: boolean; error?: string; healedAuthMethod?: 'password'; code?: string; settingsKept?: boolean }>;
    /** Verify credentials against the server without touching the active
     *  connection or any stored account. Used to gate account overwrites.
     *  `accountId` is the account these settings are for (or will be), whose
     *  approved certificate the probe uses. */
    probeCredentials: (config: IMAPConfig, accountId?: string) => Promise<{ success: boolean; error?: string; code?: SecurityRefusalCode }>;
    disconnect: () => Promise<{ success: boolean; error?: string }>;
    getSavedConfig: () => Promise<{ success: boolean; data?: any; error?: string }>;
    clearSavedConfig: () => Promise<{ success: boolean; error?: string }>;
    /** `code` 'ALREADY_IN_PROGRESS' (with `alreadyRunning`): another sync is running and this
     *  request was a no-op, not a failure. `error` is a sentence safe to show, never the error's text. */
    sync: (options?: SyncEngineOptions) => Promise<{ success: boolean; error?: string; code?: string; alreadyRunning?: boolean; timedOut?: boolean; incomplete?: boolean }>;
    /** Pull one bounded chunk of older mail for a folder via the background
     *  backfill (used by scroll-to-bottom instead of a growing full sync).
     *  `data` is null when it couldn't run (disconnected / a sync is in flight). */
    backfillChunk: (folderPath: string) => Promise<{ success: boolean; data?: { fetched: number; inserted: number; done: boolean } | null; error?: string }>;
    stopSync: () => Promise<{ success: boolean; error?: string }>;
    isConnected: () => Promise<{ success: boolean; data?: boolean; error?: string }>;
    ensureConnection: () => Promise<{ success: boolean; data?: { connected: boolean; reconnected: boolean }; error?: string }>;
    /** `reconnecting`: not connected, and main's own next try is seconds away. */
    resetAndReconnect: (options?: { networkChanged?: boolean; manual?: boolean }) => Promise<{ success: boolean; data?: { connected: boolean; reconnecting?: boolean }; error?: string; code?: string }>;
    onSyncProgress: (callback: (status: Omit<SyncStatus, 'lastError'>) => void) => void;
    removeSyncProgressListener: () => void;
    // IDLE (real-time updates)
    startIdle: (folderPath: string) => Promise<{ success: boolean; data?: boolean; error?: string }>;
    stopIdle: () => Promise<{ success: boolean; error?: string }>;
    onRealtimeEvent: (callback: (event: RealtimeEvent) => void) => void;
    removeRealtimeEventListener: () => void;
    onFoldersUpdated: (callback: (info: { accountId?: string; folderPath?: string; countedFolders?: string[] }) => void) => () => void;
    removeFoldersUpdatedListener: () => void;
    onDisconnected: (callback: () => void) => void;
    removeDisconnectedListener: () => void;
    onReconnected: (callback: () => void) => void;
    removeReconnectedListener: () => void;
    onReconnecting: (callback: () => void) => void;
    removeReconnectingListener: () => void;
    onAuthError: (callback: () => void) => void;
    removeAuthErrorListener: () => void;
    onSecurityError: (callback: (message: string, code: SecurityRefusalCode) => void) => void;
    removeSecurityErrorListener: () => void;
  };
  folders: {
    /** One account's folders; without an id, the active account's. */
    list: (accountId?: string) => Promise<{ success: boolean; data?: any[]; error?: string }>;
    setSyncPolicy: (folderId: string, policy: { syncEnabled?: boolean; syncMode?: 'full' | 'headers' | null }) => Promise<{ success: boolean; error?: string }>;
  };
  emails: {
    /** One page of a folder's conversations; `total` counts all of them. */
    list: (
      folderId: string,
      limit?: number,
      offset?: number
    ) => Promise<{ success: boolean; data?: any[]; total?: number; error?: string }>;
    /** `accountId`: whose mail it is; none means the active account's. */
    get: (emailId: string, accountId?: string) => Promise<{ success: boolean; data?: any; error?: string }>;
    /** `openFolderPath`: the account's Trash or Spam, when the thread is opened from there. */
    getThread: (
      threadId: string,
      accountId?: string,
      openFolderPath?: string
    ) => Promise<{ success: boolean; data?: any[]; error?: string }>;
    repairThreading: (options?: { dryRun?: boolean }) => Promise<{
      success: boolean;
      data?: {
        totalEmails: number;
        iterations: number;
        emailsRetargeted: number;
        threadsBefore: number;
        threadsAfter: number;
        sample: Array<{ id: string; from: string; subject: string | null; oldThread: string; newThread: string; via: string }>;
      };
      error?: string;
    }>;
    search: (query: string) => Promise<{ success: boolean; data?: any[]; error?: string }>;
    searchServer: (params: { query: any; folderId?: string; accountId?: string; maxFetch?: number }) => Promise<{
      success: boolean;
      /** `emailIds`: matches to send back as `serverMatchIds`. `more`: the server has older matches this search did not look at. */
      data?: { skipped: boolean; matched: number; alreadyLocal: number; inserted: number; folderPath: string; emailIds: string[]; more: boolean };
      error?: string;
    }>;
    getAll: (limit?: number, offset?: number) => Promise<{ success: boolean; data?: any[]; error?: string }>;
    /** Newest first, or by AI score with `priorityFirst`. */
    getImportant: (limit?: number, offset?: number, priorityFirst?: boolean) => Promise<{ success: boolean; data?: any[]; error?: string }>;
    getStarred: (limit?: number, offset?: number) => Promise<{ success: boolean; data?: any[]; error?: string }>;
    getVirtualFolderCounts: (keys?: Array<'all' | 'starred' | 'important' | 'snoozed'>) => Promise<{ success: boolean; data?: Partial<Record<'important' | 'starred' | 'all' | 'snoozed', number>>; error?: string }>;
    getRecent: (options?: { minutes?: number; limit?: number }) => Promise<{ success: boolean; data?: any[]; error?: string }>;
    listBySection: (filter: string, limit: number, offset: number, folderPath?: string, viewFilter?: any) => Promise<{ success: boolean; data?: any[]; error?: string }>;
    sectionCounts: (filters: string[], folderPath?: string, viewFilter?: any) => Promise<{ success: boolean; data?: Record<string, number>; error?: string }>;
    folderThreadCount: (folderPath?: string, viewFilter?: any) => Promise<{ success: boolean; data?: number | null; error?: string }>;
    /**
     * A failure carries a fixed sentence and two flags main chose from the
     * error (body-fetch-answer.ts): `retryable` (no answer yet: ask again) and
     * `maybeGone` (may have left this folder: reconcile). Decide from those,
     * never the words.
     */
    fetchBody: (emailId: string, accountId?: string) => Promise<{ success: boolean; data?: any; error?: string; code?: string; retryable?: boolean; maybeGone?: boolean }>;
    startBodyDownload: (target: number) =>
      Promise<{ success: boolean; data?: BodyDownloadState; error?: string }>;
    stopBodyDownload: () =>
      Promise<{ success: boolean; data?: BodyDownloadState; error?: string }>;
    getBodyDownloadState: () =>
      Promise<{ success: boolean; data?: BodyDownloadState; error?: string }>;
    /** Subscribe to manual body-download progress. Returns an unsubscribe fn. */
    onBodyDownloadProgress: (cb: (state: BodyDownloadState) => void) => () => void;
    /** The message's source as the mail server holds it, one character per byte. */
    getRawSource: (emailId: string, accountId?: string) => Promise<{ success: boolean; data?: string; error?: string; code?: string }>;
    /** Save the message as an .eml file. Main asks where, scans what is inside and writes it. `CANCELLED` when the user changed their mind. */
    saveMessage: (emailId: string, accountId?: string) => Promise<{ success: boolean; filePath?: string; notScanned?: boolean; error?: string; code?: string }>;
    fetchBodiesBatch: (emailIds: string[], accountId?: string) => Promise<{ success: boolean; data?: any[]; error?: string }>;
    downloadBodies: (limit?: number) => Promise<{ success: boolean; data?: { downloaded: number }; error?: string }>;
    onBodyFetched: (callback: (email: any) => void) => () => void;
    removeBodyFetchedListener: () => void;
    downloadAttachment: (emailId: string, filename: string, accountId?: string, requestId?: string) => Promise<{ success: boolean; filePath?: string; savedFileId?: string; canOpenSavedFile?: boolean; notScanned?: boolean; error?: string; code?: string }>;
    downloadAttachmentToDownloads: (emailId: string, filename: string, accountId?: string, requestId?: string) => Promise<{ success: boolean; filePath?: string; savedFileId?: string; canOpenSavedFile?: boolean; notScanned?: boolean; error?: string; code?: string }>;
    openSavedAttachment: (savedFileId: string) => Promise<{ success: boolean; error?: string; code?: string }>;
    revealSavedAttachment: (savedFileId: string) => Promise<{ success: boolean; error?: string; code?: string }>;
    onAttachmentDownloadProgress: (callback: (progress: AttachmentDownloadProgress) => void) => () => void;
    cancelAttachmentDownload: (requestId: string) => Promise<{ success: boolean; error?: string; code?: string }>;
    getAttachmentBase64: (emailId: string, filename: string, accountId?: string) => Promise<{ success: boolean; base64?: string; error?: string; code?: string }>;
    prepareAttachmentPreview: (emailId: string, filename: string, accountId?: string, requestId?: string) => Promise<{ success: boolean; url?: string; notScanned?: boolean; error?: string; code?: string }>;
    releaseAttachmentPreview: (url: string) => Promise<{ success: boolean; error?: string }>;
    previewAttachment: (emailId: string, filename: string, accountId?: string, requestId?: string) => Promise<{ success: boolean; notScanned?: boolean; error?: string; code?: string }>;
    getCalendarInvite: (emailId: string, accountId?: string) => Promise<{ success: boolean; ics?: string | null; error?: string }>;
    openCalendarInvite: (emailId: string, accountId?: string) => Promise<{ success: boolean; noHandler?: boolean; notScanned?: boolean; error?: string; code?: string }>;
    setCalendarAdded: (emailId: string, added: boolean, accountId?: string) => Promise<{ success: boolean; error?: string }>;
    markRead: (emailId: string, read: boolean, accountId?: string) => Promise<{ success: boolean; error?: string }>;
    onTagsUpdated: (
      callback: (update: { emailId: string; accountId: string | null; tags: string }) => void
    ) => () => void;
    onAiActionsUpdated: (
      callback: (update: { emailId: string; accountId: string | null; aiActions: AiAction[] }) => void
    ) => () => void;
    markStarred: (emailId: string, starred: boolean, accountId?: string) => Promise<{ success: boolean; error?: string }>;
    markImportant: (emailId: string, important: boolean, accountId?: string) => Promise<{ success: boolean; error?: string }>;
    moveToFolder: (emailId: string, folderId: string, accountId?: string) => Promise<{ success: boolean; error?: string }>;
    restoreFromTrash: (emailIds: string[], accountId?: string) => Promise<{ success: boolean; data?: { restoredIds: string[]; failedIds: string[] }; error?: string }>;
    copyToFolder: (emailId: string, folderId: string, accountId?: string) => Promise<{ success: boolean; error?: string }>;
    bulkMoveToFolder: (emailIds: string[], folderId: string, accountId?: string, requestId?: string) => Promise<{ success: boolean; data?: { processedIds: string[]; failedIds: string[] }; error?: string }>;
    bulkCopyToFolder: (emailIds: string[], folderId: string, accountId?: string, requestId?: string) => Promise<{ success: boolean; data?: { processedIds: string[]; failedIds: string[] }; error?: string }>;
    getQuota: (accountId?: string) => Promise<{ success: boolean; data?: { used: number; limit: number } | null; error?: string }>;
    moveToTrash: (emailId: string, accountId?: string) => Promise<{ success: boolean; error?: string; gone?: boolean; undoId?: string }>;
    moveToSpam: (emailId: string, accountId?: string, wholeConversation?: boolean) => Promise<{ success: boolean; error?: string; gone?: boolean }>;
    moveFromSpam: (emailId: string, accountId?: string) => Promise<{ success: boolean; error?: string; gone?: boolean }>;
    archive: (emailId: string, accountId?: string) => Promise<{ success: boolean; error?: string; gone?: boolean }>;
    delete: (emailId: string, accountId?: string, allowPermanent?: boolean) => Promise<{ success: boolean; error?: string; gone?: boolean; movedToTrash?: boolean; undoId?: string }>;
    /** Undo of moveToTrash / delete, by the `undoId` it answered. */
    undoDelete: (undoId: string) => Promise<{ success: boolean; error?: string }>;
    bulkAction: (emailIds: string[], action: string, accountId?: string, allowPermanent?: boolean, requestId?: string) => Promise<{ success: boolean; data?: { processedIds: string[]; queuedIds?: string[]; failedIds: string[]; skippedIds?: string[] }; error?: string }>;
    onBulkActionProgress?: (callback: (progress: BulkActionProgress) => void) => () => void;
    allowImagesForSender: (address: string, accountId?: string) => Promise<{ success: boolean; error?: string }>;
    getImageAllowedSenders: (accountId?: string) => Promise<{ success: boolean; data?: string[]; error?: string }>;
    disallowImagesForSender: (address: string, accountId?: string) => Promise<{ success: boolean; error?: string }>;
    getEmailedAddresses: (accountId?: string) => Promise<{ success: boolean; data?: string[]; error?: string }>;
  };
  security: {
    listLinkRules: () => Promise<{ success: boolean; data?: Array<{ id: number; senderDomain: string; shownDomain: string; actualDomain: string; verdict: 'trust' | 'block'; createdAt: number }>; error?: string }>;
    addLinkRule: (rule: { senderDomain: string; shownDomain: string; actualDomain: string; verdict: 'trust' | 'block' }) => Promise<{ success: boolean; error?: string }>;
    removeLinkRule: (id: number) => Promise<{ success: boolean; error?: string }>;
    getHeaderBackfillState: () => Promise<{ success: boolean; data?: HeaderBackfillState; error?: string }>;
    kickHeaderBackfill: () => Promise<{ success: boolean; data?: HeaderBackfillState; error?: string }>;
    /** How many sites open from a link without the warning ("Don't ask again"). */
    getRememberedLinkSites: () => Promise<{ success: boolean; data?: { count: number }; error?: string }>;
    /** Forget them all; answers the count read back afterwards. */
    forgetRememberedLinkSites: () => Promise<{ success: boolean; data?: { count: number }; error?: string }>;
    /** Subscribe to backfill progress. Returns an unsubscribe fn. */
    onHeaderBackfillProgress: (cb: (state: HeaderBackfillState) => void) => () => void;
  };
  diagnostics: {
    /** The user's crash-report answer; 'unasked' until they give one (nothing is sent). */
    getCrashReports: () => Promise<{ success: boolean; data?: 'yes' | 'no' | 'unasked'; error?: string }>;
    /** Record an answer: true = send crash reports, false = don't. */
    setCrashReports: (enabled: boolean) => Promise<{ success: boolean; error?: string }>;
  };
  antivirus: {
    getOnboardingSetup: () => Promise<{ success: boolean; data?: AntivirusSetupStatus; error?: string }>;
    connectSarvOAuth: (accountId: string) => Promise<{ success: boolean; data?: { challenge: string; setup: AntivirusSetupStatus }; error?: string }>;
    completeSarvOAuth: (input: { challenge: string; accountId: string; attachmentConsent: boolean }) => Promise<{ success: boolean; data?: AntivirusSetupStatus; error?: string }>;
    cancelSarvOAuth: () => Promise<{ success: boolean; error?: string }>;
    getSetup: (extensionId: string) => Promise<{ success: boolean; data?: AntivirusSetupStatus; error?: string }>;
    probe: (extensionId: string, endpoint: string, credential?: string) => Promise<{ success: boolean; data?: AntivirusProbeResult; error?: string }>;
    configure: (extensionId: string, config: AntivirusConfigureRequest) => Promise<{ success: boolean; data?: AntivirusSetupStatus; error?: string }>;
    disable: (extensionId: string) => Promise<{ success: boolean; data?: AntivirusSetupStatus; error?: string }>;
    /** Scanner extensions that are turned on, each with its last failed scan this session. */
    listScanners: () => Promise<{ success: boolean; data?: AttachmentScannerSummary[]; error?: string }>;
    /** Read-only check of the saved scanner setup; never returns the credential. */
    testConnection: (extensionId: string) => Promise<{ success: boolean; data?: ScannerConnectionTest; error?: string }>;
    getPendingUnscannedWarning: () => Promise<{ success: boolean; data?: UnscannedWarningRequest | null; error?: string }>;
    respondUnscannedWarning: (response: UnscannedWarningResponse) => Promise<{ success: boolean; error?: string }>;
    getUnscannedWarningPreferences: () => Promise<{ success: boolean; data?: { suppressedAccountIds: string[] }; error?: string }>;
    resetUnscannedWarningPreference: (accountId: string) => Promise<{ success: boolean; error?: string }>;
    onUnscannedWarning: (callback: (payload: UnscannedWarningRequest) => void) => () => void;
    onUnscannedWarningClosed: (callback: (id: string) => void) => () => void;
    onOpenSetup: (callback: (payload: { extensionId: string }) => void) => () => void;
  };
  identity: {
    getSender: (address: string) => Promise<{ success: boolean; data?: SenderIdentity; error?: string }>;
    setPolicy: (policy: SenderIdentityPolicy) => Promise<{ success: boolean; data?: SenderIdentityPolicy; error?: string }>;
    list: (limit?: number) => Promise<{ success: boolean; data?: DomainIdentityRow[]; error?: string }>;
    refresh: (domain: string) => Promise<{ success: boolean; data?: DomainIdentityRow | null; error?: string }>;
    forget: (domain: string) => Promise<{ success: boolean; error?: string }>;
    /** Fired when a domain's lookup lands. Returns an unsubscribe fn. */
    onUpdated: (cb: (event: { domain: string }) => void) => () => void;
  };
  spam: {
    getReputationState: () => Promise<{ success: boolean; data?: SpamReputationState; error?: string }>;
    kickReputation: () => Promise<{ success: boolean; data?: SpamReputationState; error?: string }>;
    listJudged: (limit?: number, accountId?: string) => Promise<{ success: boolean; data?: SpamJudgedRow[]; error?: string }>;
    setUserVerdict: (emailId: string, verdict: SpamUserVerdict, accountId?: string) => Promise<{ success: boolean; data?: { moved: boolean; tags?: string }; error?: string }>;
    /** "Trust this sender": their authenticated mail bypasses the spam filter. */
    trustSender: (address: string, accountId?: string) => Promise<{ success: boolean; error?: string }>;
    listTrustedSenders: (accountId?: string) => Promise<{ success: boolean; data?: Array<{ email: string; createdAt: number }>; error?: string }>;
    untrustSender: (address: string, accountId?: string) => Promise<{ success: boolean; error?: string }>;
    /** Subscribe to reputation-pass progress. Returns an unsubscribe fn. */
    onReputationProgress: (cb: (state: SpamReputationState) => void) => () => void;
  };
  storage: {
    getUsage: () => Promise<{
      success: boolean;
      data?: Array<{
        accountId: string;
        email: string;
        host: string;
        fileBytes: number;
        freeBytes: number;
        liveBytes: number;
        freeRatio: number;
        worthwhile: boolean;
      }>;
      error?: string;
    }>;
    compact: (accountId?: string) => Promise<{
      success: boolean;
      data?: {
        accountId: string;
        beforeBytes: number;
        afterBytes: number;
        reclaimedBytes: number;
        elapsedMs: number;
        emailCount: number | null;
        rowsPreserved: boolean;
        autoVacuumEnabled: boolean;
      };
      error?: string;
    }>;
  };
  contacts: {
    list: (options: { limit: number; offset: number; search?: string; sortBy?: string; sortOrder?: 'asc' | 'desc'; contactType?: string }) =>
      Promise<{ success: boolean; data?: { contacts: any[]; total: number }; error?: string }>;
    get: (id: string, accountId?: string) => Promise<{ success: boolean; data?: any; error?: string }>;
    update: (id: string, updates: any) => Promise<{ success: boolean; data?: any; error?: string }>;
    delete: (id: string) => Promise<{ success: boolean; error?: string }>;
    confirmAvatar: (contactId: string, accountId?: string) => Promise<{ success: boolean; error?: string }>;
    rejectAvatar: (contactId: string, accountId?: string) => Promise<{ success: boolean; error?: string }>;
    onAvatarsUpdated: (cb: () => void) => () => void;
    onUpdated: (cb: () => void) => () => void;
    /** `numbersAdded`: contacts that got a phone number they did not have. */
    scan: () => Promise<{ success: boolean; data?: { scanned: boolean; totalContacts: number; newContacts?: number; numbersAdded?: number; numbersFailed?: boolean; unreadMailboxes?: number }; error?: string }>;
    findNumbers: (contactId: string) => Promise<{ success: boolean; data?: { numbersAdded: number }; error?: string }>;
    recentInbound: (contactId: string, limit?: number, accountId?: string, background?: boolean) =>
      Promise<{ success: boolean; data?: Array<{ id: string; date: number; subject: string; cleanBody: string | null; plainBody: string | null; htmlBody: string | null; miningText?: string | null }>; none?: 'own_address' | 'awaiting_body' | 'kept_from_ai' | 'unverified_mail' | 'no_inbound_mail'; error?: string }>;
    applyEnrichment: (input: {
      contactId: string;
      accountId?: string;
      enrichment: any;
      kind?: 'individual' | 'company';
      mobileE164?: string | null;
      enrichedThroughEmailAt: number;
      sourceEmailId?: string | null;
      source?: 'llm' | 'user';
      review?: { version: number; signatureFingerprint?: string };
    }) => Promise<{ success: boolean; data?: any; error?: string }>;
    recordEnrichmentWatermark: (contactId: string, throughEmailAt: number, accountId?: string, review?: { version: number; signatureFingerprint?: string }) =>
      Promise<{ success: boolean; error?: string }>;
    getRelatedByPerson: (contactId: string) =>
      Promise<{ success: boolean; data?: any[]; error?: string }>;
  };
  contactEnrichment: {
    onRunBatch: (callback: (payload: { contactIds: string[]; accountId?: string; batchId?: string }) => void) => () => void;
    reportProgress: (payload: { contactId: string; ok: boolean; reason?: string | null; batchId?: string }) =>
      Promise<{ success: boolean }>;
    reportBatchDone: (payload?: { batchId?: string; continue?: boolean }) => Promise<{ success: boolean }>;
    setReady: (ready: boolean, sessionId?: string, providerRevision?: string) => Promise<{ success: boolean }>;
  };
  smtp: {
    /** `code` 'STARTTLS_UNAVAILABLE': the sending server would not encrypt a
     *  STARTTLS account; 'CERTIFICATE_UNTRUSTED': its certificate is not
     *  approved. `error` says what the user can do. `settingsKept`: settings the
     *  user changed did not work, and sending goes on with the ones before them. */
    connect: (config: SMTPConfig, accountId?: string) => Promise<{ success: boolean; error?: string; code?: SecurityRefusalCode; settingsKept?: boolean }>;
    connectFor: (accountId: string, config: SMTPConfig) => Promise<{ success: boolean; error?: string; code?: SecurityRefusalCode }>;
    disconnect: () => Promise<{ success: boolean; error?: string }>;
    onConnected: (callback: (event: { accountId: string }) => void) => () => void;
    /**
     * `code` 'locked': the send asked to be signed with a key still locked this session; nothing was queued.
     * 'attachment': nothing was queued, and `error` is a plain note saying why — the user declined
     * main's question about an attachment (a program, or a file whose contents don't match its
     * type), or an attachment carried no file content; it names the file when there is one.
     * `id` is a row of `accountId`'s outbox (decided by main): name that account to commit or cancel it.
     */
    sendWithUndo: (options: SendEmailOptions, undoDelayMs: number) => Promise<{ success: boolean; id?: number; accountId?: string; messageId?: string; error?: string; code?: 'locked' | 'attachment' }>;
    /**
     * What became of THAT held send: sent/queued/deferred are success; failed, notFound and unavailable are not.
     * Every action on an outbox row names the account whose row it is; none named is refused.
     */
    commitSend: (id: number, accountId: string | null) => Promise<CommitSendResult>;
    cancelSend: (id: number, accountId: string | null) => Promise<{ success: boolean; cancelled: boolean; error?: string }>;
    scheduleSend: (options: SendEmailOptions, sendAt: number) => Promise<{ success: boolean; id?: number; accountId?: string; error?: string; code?: 'locked' | 'attachment' }>;
    rescheduleSend: (id: number, sendAt: number, accountId: string | null) => Promise<{ success: boolean; moved: boolean; error?: string }>;
  };
  unsubscribe: {
    run: (
      emailId: string,
      route: 'one-click' | 'page' | 'mailto',
      accountId?: string,
    ) => Promise<{ success: boolean; route?: 'one-click' | 'page' | 'mailto'; needsBrowser?: boolean; cancelled?: boolean; error?: string }>;
  };
  pgp: {
    status: () => Promise<PgpIpcResult<{ keychainAvailable: boolean }>>;
    listOwnKeys: () => Promise<PgpIpcResult<OwnKeySummary[]>>;
    generateKey: (input: { name: string; email: string; passphrase?: string }) => Promise<PgpIpcResult<OwnKeySummary>>;
    importOwnKey: (armored: string, passphrase?: string) => Promise<PgpIpcResult<OwnKeySummary[]>>;
    unlock: (fingerprint: string, passphrase: string) => Promise<PgpIpcResult<void>>;
    exportOwnKey: (fingerprint: string, passphrase: string) => Promise<PgpIpcResult<{ saved: boolean; filePath?: string }>>;
    exportPublicKey: (fingerprint: string) => Promise<PgpIpcResult<{ saved: boolean; filePath?: string }>>;
    deleteOwnKey: (fingerprint: string) => Promise<PgpIpcResult<boolean>>;
    setSignByDefault: (fingerprint: string, on: boolean) => Promise<PgpIpcResult<boolean>>;
    listContactKeys: () => Promise<PgpIpcResult<ContactKeySummary[]>>;
    importContactKeys: (armored: string) => Promise<PgpIpcResult<ContactKeySummary[]>>;
    deleteContactKey: (email: string, fingerprint: string) => Promise<PgpIpcResult<boolean>>;
    /** The user compared the key with its owner. */
    confirmContactKey: (email: string, fingerprint: string) => Promise<PgpIpcResult<boolean>>;
    /** `retryFailed`: ask again now for an address whose last lookup failed. */
    resolveRecipients: (emails: string[], retryFailed?: boolean) => Promise<PgpIpcResult<RecipientKeyStatus[]>>;
    composeDefaults: (fromEmail: string) => Promise<PgpIpcResult<PgpComposeDefaults>>;
    /** Whether the key for this From address is locked this session — the composer's unlock prompt re-checks with it. */
    signingKeyLocked: (fromEmail: string) => Promise<PgpIpcResult<boolean>>;
    open: (emailId: string, accountId?: string) => Promise<PgpViewResult>;
    openDraft: (emailId: string, accountId?: string) => Promise<PgpDraftResult>;
    saveAttachment: (emailId: string, accountId: string | undefined, index: number) => Promise<PgpIpcResult<{ saved: boolean; filePath?: string; notScanned?: boolean }>>;
    /** Some key was unlocked, wherever that was done. Never says which. Returns the unsubscribe. */
    onUnlocked: (listener: () => void) => () => void;
    /** A key was added, changed or removed, the user's own or somebody else's. */
    onKeysChanged: (listener: () => void) => () => void;
  };
  dialog: {
    /** The files to attach: a program, or a file that is not its type, only after the user's yes in main's dialog. */
    pickFiles: () => Promise<{ success: boolean; data?: Array<{ filename: string; content: string; contentType: string; encoding: 'base64'; size: number }>; error?: string }>;
  };
  signatures: {
    list: (options?: { limit?: number; offset?: number }) =>
      Promise<{ success: boolean; data?: { patterns: SignaturePattern[]; total: number }; error?: string }>;
    getByEmail: (email: string) => Promise<{ success: boolean; data?: SignaturePattern | null; error?: string }>;
    save: (pattern: { email: string; htmlSelector: string; sampleHtml?: string; emailId?: string; confidence: 'high' | 'medium' | 'low' }) =>
      Promise<{ success: boolean; data?: SignaturePattern; error?: string }>;
    delete: (id: string) => Promise<{ success: boolean; error?: string }>;
    clear: () => Promise<{ success: boolean; error?: string }>;
  };
  sender: {
    getStats: (email: string) => Promise<{ success: boolean; data?: SenderStats | null; error?: string }>;
    listVip: () => Promise<{ success: boolean; data?: SenderStats[]; error?: string }>;
  };
  followUps: {
    /** Every open reminder across all accounts, due ones first. */
    list: () => Promise<{ success: boolean; data?: AccountFollowUp[]; error?: string }>;
    dismiss: (id: string, accountId?: string) => Promise<{ success: boolean; error?: string }>;
    onChanged: (cb: (data: { due: number; replied: number }) => void) => () => void;
  };
  snooze: {
    set: (emailId: string, snoozeUntil: number, accountId?: string) => Promise<{ success: boolean; error?: string; gone?: boolean }>;
    remove: (emailId: string, accountId?: string) => Promise<{ success: boolean; error?: string; gone?: boolean }>;
    opened: (emailId: string, accountId?: string) => Promise<{ success: boolean; error?: string }>;
    listEmails: (options?: { limit?: number; offset?: number; accountIds?: string[] }) =>
      Promise<{ success: boolean; data?: any[]; total?: number; failedAccountIds?: string[]; error?: string }>;
    count: (accountIds?: string[]) => Promise<{ success: boolean; data?: number; error?: string }>;
    onWakeup: (callback: (data: { count: number; emailIds: string[] }) => void) => void;
    removeWakeupListener: () => void;
  };
  ai: {
    /** One page of a category's or a label's conversations; with `withTotal`, how many it has in the whole mailbox. */
    getByCategory: (category: string, limit?: number, offset?: number, folderId?: string, withTotal?: boolean) =>
      Promise<{ success: boolean; data?: any[]; total?: number; error?: string }>;
    getCategoryCounts: (folderId?: string, mode?: 'unread' | 'total') =>
      Promise<{ success: boolean; data?: Record<string, number>; error?: string }>;
    getCategoryDefinitions: (accountId?: string) =>
      Promise<{ success: boolean; data?: any[]; error?: string }>;
    setEmailCategory: (emailId: string, slug: string, on: boolean, accountId?: string) =>
      Promise<{ success: boolean; data?: string[]; syncStatus?: 'queued' | 'success' | 'local-only'; error?: string }>;
    getEmailCategoriesBatch: (emailIds: string[], accountId?: string) =>
      Promise<{ success: boolean; data?: Record<string, string[]>; error?: string }>;
    createCategoryDefinition: (def: { name: string; prompt: string; description?: string; icon?: string; color?: string }) =>
      Promise<{ success: boolean; data?: any; error?: string }>;
    restoreCategoryDefinition: (slug: string) =>
      Promise<{ success: boolean; data?: any; error?: string }>;
    upsertCategoryDefinition: (def: any) =>
      Promise<{ success: boolean; error?: string }>;
    deleteCategoryDefinition: (slug: string) =>
      Promise<{ success: boolean; data?: { deleted: boolean }; error?: string }>;
    toggleCategoryDefinition: (slug: string, enabled: boolean) =>
      Promise<{ success: boolean; error?: string }>;
    /**
     * The cached summary of a thread, in the account that owns it (the
     * active one when `accountId` is omitted). Thread ids repeat across
     * accounts, so a named account that cannot be resolved fails rather than
     * answering from the active account's cache.
     */
    getThreadSummary: (threadId: string, accountId?: string) =>
      Promise<{ success: boolean; data?: ThreadSummaryRecord | null; error?: string }>;
    /** Cache a summary in the account that owns the thread — strictly, as above. */
    saveThreadSummary: (summary: any, accountId?: string) =>
      Promise<{ success: boolean; error?: string }>;
    /**
     * The first-email split cache row plus main's CURRENT key for the thread
     * (its first conversation member and that email's stored-body
     * fingerprint). `withSource` adds the first member's record — exactly
     * what a run splits — and the members' distinct senders. Fails (never
     * falls back to the active account) when `accountId` cannot be resolved.
     */
    getFirstSplit: (accountId: string, threadId: string, options?: { withSource?: boolean }) =>
      Promise<{ success: boolean; data?: FirstSplitGetResult; error?: string }>;
    /** Store a run's result; `data.applied` is false with reason stale / kept / invalid. */
    saveFirstSplit: (accountId: string, request: FirstSplitSaveRequest) =>
      Promise<{ success: boolean; data?: FirstSplitSaveResult; error?: string }>;
    /** Clear the cache in every account; accounts that could not be cleared are listed. */
    clearAllFirstSplits: () =>
      Promise<{ success: boolean; data?: FirstSplitClearAllResult; error?: string }>;
    removeCategory: (emailId: string) =>
      Promise<{ success: boolean; error?: string }>;
    getUnprocessedEmailCount: (limit?: number, skipRead?: boolean) =>
      Promise<{ success: boolean; data?: number; error?: string }>;
    /** The breakdown behind the AI dashboard's "processing breakdown" panel. */
    getProcessingBreakdown: () =>
      Promise<{ success: boolean; data?: Record<string, number>; error?: string }>;
    /** Push the "AI Processing Limit" setting to the background pipeline. */
    setBacklogCap: (cap: number) =>
      Promise<{ success: boolean; data?: { cap: number }; error?: string }>;
    search: (searchQuery: SearchQuery) =>
      Promise<{ success: boolean; data?: any[]; range?: SearchRange; error?: string }>;
    searchCount: (searchQuery: SearchQuery) =>
      Promise<{ success: boolean; data?: number; error?: string }>;
    searchSuggest: (partial: string) =>
      Promise<{ success: boolean; data?: string[]; error?: string }>;
    setProviderConfigured: (configured: boolean) =>
      Promise<{ success: boolean; error?: string }>;
    /**
     * Tell main's first-split scheduler whether the background split is on
     * (conversation mode AND 'Auto Chat Extract'); it neither scans nor
     * nominates while it is off.
     */
    setBackgroundSplitEnabled: (enabled: boolean) =>
      Promise<{ success: boolean; error?: string }>;
    listPromptTemplates: () =>
      Promise<{ success: boolean; data?: Array<{ id: string; label: string; description: string | null; content: string; defaultContent: string; updatedAt: number; createdAt: number }>; error?: string }>;
    updatePromptTemplate: (id: string, content: string) =>
      Promise<{ success: boolean; error?: string }>;
    resetPromptTemplate: (id: string) =>
      Promise<{ success: boolean; error?: string }>;
    /**
     * Threads main's scheduler nominates for the background first-email split,
     * each naming its account (`conversation:first-split-candidates`). One
     * listener at a time: the renderer's job registers it once.
     */
    onFirstSplitCandidates: (callback: (data: { refs: { accountId: string; threadId: string }[] }) => void) => void;
    removeFirstSplitCandidatesListener: () => void;
  };
  spammers: {
    add: (spammer: { email: string; name?: string; reason?: string }) =>
      Promise<{ success: boolean; error?: string }>;
    remove: (email: string) => Promise<{ success: boolean; error?: string }>;
    list: (options?: { limit?: number; offset?: number; search?: string }) =>
      Promise<{ success: boolean; data?: { spammers: SpammerRecord[]; total: number }; error?: string }>;
  };
  outbox: {
    list: () => Promise<{ success: boolean; data?: OutboxSend[]; error?: string }>;
    get: (id: number, accountId: string | null) => Promise<{ success: boolean; data?: OutboxPreview; error?: string }>;
    counts: () => Promise<{ success: boolean; data?: { pending: number; failed: number }; error?: string }>;
    retry: (id: number, accountId: string | null) => Promise<{ success: boolean; data?: OutboxRetryResult; error?: string; notFound?: boolean }>;
    retryAll: () => Promise<{ success: boolean; data?: { retried: number; maybeSent?: number; connected: boolean; drained: { sent: number; queued: number; failed: number } }; error?: string }>;
    delete: (id: number, accountId: string | null) => Promise<{ success: boolean; sending?: boolean; error?: string }>;
    discardAll: () => Promise<{ success: boolean; data?: { removed: number }; error?: string }>;
    onChanged: (callback: () => void) => () => void;
  };
  opQueue: {
    failed: () => Promise<{ success: boolean; data?: FailedOperation[]; error?: string }>;
    retry: () => Promise<{ success: boolean; data?: { retried: number }; error?: string }>;
    retryOne: (id: number, accountId: string | null) => Promise<{ success: boolean; data?: { retried: number }; error?: string }>;
    /** Discards the row only while it is a FAILED operation; `deleted: 0` when it no longer is one. */
    delete: (id: number, accountId: string | null) => Promise<{ success: boolean; data?: { deleted: number }; error?: string }>;
    discardAll: () => Promise<{ success: boolean; data?: { removed: number }; error?: string }>;
  };
  accounts: {
    /**
     * Point main at a configured account. `adding: true` only from the add
     * flow, whose new account is not in the registry until its first connect
     * succeeds; any other id the registry does not list is refused
     * (`success: false`) and main stays where it was.
     */
    setActive: (accountId: string, options?: { adding?: boolean }) => Promise<{ success: boolean; error?: string }>;
    rekey: (oldId: string, newId: string) => Promise<{ success: boolean; error?: string }>;
    /**
     * `revocation` (OAuth accounts only): what happened to the grant at the
     * provider. Removal itself succeeds whatever it says.
     */
    remove: (accountId: string) => Promise<{ success: boolean; error?: string; revocation?: AccountRevocation }>;
    removalImpact: (accountId: string) => Promise<{ success: boolean; data?: AccountRemovalImpact; error?: string }>;
    // Durable DB-backed registry. The DTO mirrors the renderer's StoredAccount
    // persisted (non-secret) shape.
    list: () => Promise<{ success: boolean; data?: RegistryAccountDTO[]; error?: string }>;
    /** `refused`: the ids main left out because it never saw them sign in. */
    save: (accounts: RegistryAccountDTO[]) => Promise<{ success: boolean; error?: string; refused?: string[] }>;
    getActive: () => Promise<{ success: boolean; data?: string | null; error?: string }>;
    setActivePointer: (accountId: string | null) => Promise<{ success: boolean; error?: string }>;
    unifiedSection: (opts: { accountIds: string[]; filter: string; limit: number; offset: number; viewFilter?: ViewFilter }) => Promise<{ success: boolean; data?: EmailRecord[]; /** Accounts whose mail is missing from the answer: they could not be read. */ failedAccountIds?: string[]; error?: string }>;
    unifiedSectionCounts: (opts: { accountIds: string[]; filters: string[]; viewFilter?: ViewFilter }) => Promise<{ success: boolean; data?: Record<string, number>; failedAccountIds?: string[]; error?: string }>;
    unifiedInbox: (opts: { accountIds: string[]; limit?: number; offset?: number; filter?: ViewFilter; aiCategory?: string }) => Promise<{ success: boolean; data?: { emails: EmailRecord[]; total: number; hasMore: boolean }; failedAccountIds?: string[]; error?: string }>;
    unifiedCategoryCounts: (accountIds: string[], mode?: 'unread' | 'total') => Promise<{ success: boolean; data?: Record<string, number>; error?: string }>;
    unifiedSearch: (opts: { accountIds: string[]; searchQuery: any; limit?: number; offset?: number }) => Promise<{ success: boolean; data?: EmailRecord[]; total?: number; range?: SearchRange; /** Accounts whose mail is missing from the answer: they could not be searched. */ failedAccountIds?: string[]; error?: string }>;
    unreadSummary: (accountIds: string[]) => Promise<{ success: boolean; data?: Array<{ accountId: string; unread: number }>; error?: string }>;
    /** `code` with `retryable: false`: refused before any credential was sent (an untrusted certificate, a STARTTLS refusal, None to a remote server), or the sign-in itself (`AUTH_REFUSED`). */
    backgroundSync: (opts: { accountId: string; config: any }) => Promise<{ success: boolean; data?: { unread: number; skipped?: boolean }; error?: string; retryable?: boolean; code?: string }>;
    /** An account not on screen was refused (`code`), or its connection came back (null). Answers an unsubscribe. */
    onConnectionRefused: (callback: (event: { accountId: string; code: string | null }) => void) => () => void;
  };
  appSettings: {
    /** SYNCHRONOUS — every managed setting as { localStorageKey: rawStringValue }. */
    getAllSync: () => Record<string, string>;
    set: (key: string, value: string) => Promise<{ success: boolean; error?: string }>;
    delete: (key: string) => Promise<{ success: boolean; error?: string }>;
  };
  secureCreds: {
    set: (accountId: string, secrets: SecureAccountSecrets) => Promise<{ success: boolean; encrypted?: boolean; error?: string; code?: string }>;
    delete: (accountId: string) => Promise<{ success: boolean; error?: string; code?: string }>;
    hasPassword: (accountId: string, kind?: 'imap' | 'smtp') => Promise<{ success: boolean; data?: boolean; error?: string }>;
    /** `error` is a token: 'biometric-unavailable' | 'auth-cancelled' | 'no-stored-password' | 'account-unavailable' (not a configured account), or a sentence. */
    reveal: (accountId: string, kind?: 'imap' | 'smtp') => Promise<{ success: boolean; data?: { password: string }; error?: string; code?: string }>;
    status: () => Promise<{ success: boolean; data?: SecureStorageStatus; error?: string }>;
    requestAccess: () => Promise<{ success: boolean; data?: SecureStorageAccessResult; error?: string }>;
  };
  certificates: {
    list: (accountId: string) => Promise<{ success: boolean; data?: { imap?: ApprovedCertificate; smtp?: ApprovedCertificate }; error?: string }>;
    remove: (accountId: string, kind: 'imap' | 'smtp') => Promise<{ success: boolean; data?: { removed: boolean }; error?: string }>;
    /** The user just started a connect for this account's `kind` server from a
     *  form: that connect may ask (in main) about an untrusted certificate.
     *  Rate-limited; `armed` false when asked again too soon. */
    review: (accountId: string, kind: 'imap' | 'smtp') => Promise<{ success: boolean; data?: { armed: boolean }; error?: string }>;
  };
  notifications: {
    setConfig: (config: unknown) => Promise<{ success: boolean; error?: string }>;
    /** `supported: false` = the OS reports notifications unavailable for the app. */
    test: () => Promise<{ success: boolean; supported?: boolean; focus?: 'on' | 'off' | 'unknown'; error?: string }>;
    onOpenEmail: (cb: (data: { accountId: string; emailId: string; threadId?: string }) => void) => () => void;
    onInApp: (cb: (data: InAppToast) => void) => () => void;
    onReauthRequired: (cb: (data: { provider: string; email: string; reason: string }) => void) => () => void;
    onReauthResolved: (cb: (data: { provider: string; email: string }) => void) => () => void;
    onReauthOpenSettings: (cb: (data: { provider: string; email: string }) => void) => () => void;
  };
  aiSecrets: {
    list: () => Promise<{ success: boolean; data?: string[]; encrypted?: boolean; error?: string }>;
    /** `writeId` identifies this write, for `revert`. */
    set: (providerId: string, apiKey: string, baseUrl?: string) => Promise<{ success: boolean; encrypted?: boolean; writeId?: number; error?: string }>;
    delete: (providerId: string) => Promise<{ success: boolean; writeId?: number; error?: string }>;
    /** Undo write `writeId` if it is still the latest for this provider. */
    revert: (providerId: string, writeId: number) => Promise<{ success: boolean; error?: string }>;
  };
  aiProxy: {
    fetch: (request: AiProviderFetchRequest) => Promise<AiProviderFetchResult>;
    abort: (requestId: string) => Promise<void>;
  };
  /** Each account has its own filters; without an id, those of the active one. */
  filters: {
    list: (accountId?: string) => Promise<{ success: boolean; data?: FilterRule[]; error?: string }>;
    create: (input: FilterRuleInput, accountId?: string) => Promise<{ success: boolean; data?: FilterRule; error?: string }>;
    update: (id: string, updates: Partial<FilterRuleInput>, accountId?: string) => Promise<{ success: boolean; data?: FilterRule; error?: string }>;
    delete: (id: string, accountId?: string) => Promise<{ success: boolean; error?: string }>;
    reorder: (orderedIds: string[], accountId?: string) => Promise<{ success: boolean; error?: string }>;
    /** `count`: emails that match and are as the filter wants them; `failed`: left as they were. Both also on a partial failure. */
    applyToExisting: (id: string, accountId?: string) => Promise<{ success: boolean; data?: { count: number; failed: number }; error?: string }>;
    countMatches: (rule: { matchType: 'all' | 'any'; conditions: FilterCondition[] }, accountId?: string) => Promise<{ success: boolean; data?: { count: number }; error?: string }>;
  };
  labels: {
    list: (accountId?: string) => Promise<{ success: boolean; data?: Label[]; error?: string }>;
    create: (input: LabelInput, accountId?: string) => Promise<{ success: boolean; data?: Label; error?: string }>;
    /** `notice`: something the user should know about a name that was changed. */
    update: (id: string, updates: Partial<LabelInput>) => Promise<{ success: boolean; data?: Label; error?: string; notice?: string }>;
    delete: (id: string) => Promise<{ success: boolean; error?: string }>;
    setOnEmail: (emailId: string, label: string, on: boolean, accountId?: string) => Promise<{ success: boolean; error?: string }>;
    onChanged: (callback: (event: { accountId: string }) => void) => () => void;
  };
  aiCategorization: {
    start: (config: any, mode: string, options?: any) => Promise<{ success: boolean; error?: string }>;
    stop: () => Promise<{ success: boolean; error?: string }>;
    onProgress: (callback: (data: any) => void) => void;
    onComplete: (callback: (data: any) => void) => void;
    onError: (callback: (data: any) => void) => void;
    onLog: (callback: (data: { level: 'info' | 'warn' | 'error'; message: string; ts: number }) => void) => void;
    removeListeners: () => void;
  };
  composeJournal: {
    /** What main has run before the window or the app closes; false when a message could not be kept. */
    onKeepNow: (keepNow: () => Promise<boolean>) => void;
    /** Asked with it: whether typed text that was not saved goes with the window. */
    onAskUnsavedText: (holds: () => boolean) => void;
    keep: (message: UnsentMessage) => Promise<{ success: boolean; error?: string; code?: string }>;
    forget: (composeId: string) => Promise<{ success: boolean; error?: string }>;
    list: () => Promise<{ success: boolean; data?: UnsentMessageSummary[]; error?: string }>;
    open: (composeId: string) => Promise<{ success: boolean; data?: OpenedUnsentMessage; error?: string }>;
  };
  drafts: {
    save: (draft: { to?: string; cc?: string; bcc?: string; subject?: string; body?: string; htmlBody?: string; inReplyTo?: string; threadId?: string; accountId?: string; from?: string; attachments?: { filename: string; content: string; contentType?: string }[]; pgp?: { encrypt?: boolean }; calendarAvailability?: LocalCalendarAvailability; composeId?: string; journalRev?: number }) =>
      Promise<{ success: boolean; folderPath?: string; messageId?: string; error?: string }>;
    getCalendarAvailability: (messageId: string, accountId?: string) => Promise<{ success: true; data?: LocalCalendarAvailability } | { success: false; error: string }>;
    delete: (options: { messageId?: string; replacedBy?: string; composeId?: string; subject?: string; to?: string; threadId?: string; accountId?: string; savedAt?: number }) =>
      Promise<{ success: boolean; error?: string }>;
    debug: (event: string, data?: Record<string, unknown>) => Promise<{ success: boolean }>;
    onRemoved: (callback: (data: { threadId: string; messageIds: string[] }) => void) => () => void;
    onSaved: (callback: (data: { messageId: string; threadId?: string; composeId?: string }) => void) => () => void;
    findForThread: (messageIds: string[], accountId?: string) => Promise<{
      success: boolean;
      data?: {
        id: string; messageId: string; threadId: string; subject: string;
        fromAddress: string; toAddress: string; ccAddress: string; bccAddress?: string;
        date: number; cleanBody: string; rawBody: string; contentType?: string;
        inReplyTo: string; tags: string;
        attachmentNames?: string | null; attachmentSizes?: string | null;
        pgpStatus?: 'encrypted' | 'signed' | null;
      } | null;
      error?: string;
    }>;
  };
  agent: {
    getActionStats: (since?: number) =>
      Promise<{ success: boolean; data?: any; error?: string }>;
    /** What the AI did in the active account: by kind, emails it touched, and emails it categorized. */
    getAiActionCounts: () =>
      Promise<{ success: boolean; data?: { byKind: Record<AiActionKind, number>; emails: number; categorized: number }; error?: string }>;
    /** Whether the AI thought this email is spam, while neither the user nor the spam filter has decided it. */
    getAiSpamOpinion: (emailId: string, accountId?: string) => Promise<{ success: boolean; data?: boolean; error?: string }>;
    /** Mail in the active account that the AI marked as read by itself and that is still read. */
    listAiMarkedRead: () =>
      Promise<{ success: boolean; data?: { total: number; emails: Array<{ id: string; subject: string; fromName: string; fromAddress: string; markedAt: number }> }; error?: string }>;
    getWaitingDrafts: () =>
      Promise<{ success: boolean; data?: any[]; error?: string }>;
    getSenderTiers: () =>
      Promise<{ success: boolean; data?: { vip: string[]; noise: string[]; regular: string[] }; error?: string }>;
    getPeakHours: () =>
      Promise<{ success: boolean; data?: number[]; error?: string }>;
    // Contact classification
    setContactType: (email: string, contactType: string, source?: string) =>
      Promise<{ success: boolean; error?: string }>;
    autoClassifyContacts: (userEmail: string) =>
      Promise<{ success: boolean; data?: { classified: number }; error?: string }>;
    getContactTypeCounts: () =>
      Promise<{ success: boolean; data?: Record<string, number>; error?: string }>;
    // Agent service
    setConfig: (config: any) => Promise<{ success: boolean; error?: string }>;
    setEnabled: (enabled: boolean) => Promise<{ success: boolean; error?: string }>;
    /** Pending drafts from the named owning account; omitted keeps the active-account dashboard. */
    getProposals: (accountId?: string) => Promise<{ success: boolean; data?: any[]; error?: string }>;
    resolveProposal: (proposalId: string, approved: boolean, actualAction?: string, feedback?: string) =>
      Promise<{ success: boolean; error?: string }>;
    getAccuracyMetrics: (days?: number) =>
      Promise<{ success: boolean; data?: { total: number; approved: number; rejected: number; accuracy: number }; error?: string }>;
    onNewProposal: (callback: (proposal: any) => void) => void;
    onExecuteAction: (callback: (data: { emailId: string; action: string; value?: string }) => void) => void;
    onDraftReady: (callback: (data: { emailId: string; decisionId: string; draftBody: string; sent?: boolean }) => void) => (() => void);
    onPipelineStats: (callback: (data: { extractionPending?: number; agentPending?: number }) => void) => (() => void);
    removeAgentListeners: () => void;
    // Methods exposed at runtime via the agent block of contextBridge
    // but missing from this type surface. Loosely typed since callers
    // treat the payload as opaque dashboard data.
    getLearningSummary: () => Promise<{ success: boolean; data?: any; error?: string }>;
    getPipelineStats: () => Promise<{ success: boolean; data?: any; error?: string }>;
    getCategoryReadiness: () => Promise<{ success: boolean; data?: any; error?: string }>;
    undoAction: (actionId: string) => Promise<{ success: boolean; error?: string }>;
    setCategoryLabels: (cfg: { enabled: boolean; folderMode: 'copy' | 'move' }) => Promise<{ success: boolean; error?: string }>;
    syncCategoryLabels: (limit?: number) => Promise<{ success: boolean; data?: { accounts: number; labeled: number; connected: number }; error?: string }>;
    removeCategoryLabels: () => Promise<{ success: boolean; data?: { accounts: number; removed: number; movedToInbox: number; kept: Array<{ account: string; folders: string[] }>; notReached: string[]; failed: string[] }; error?: string }>;
    clearAIConfig: () => Promise<{ success: boolean }>;
    setAIConfig: (config: {
      type: string;
      /** Empty for a saved key — main fills it in by `providerId`. */
      apiKey: string;
      providerId?: string;
      model: string;
      baseUrl?: string;
      authMethod?: 'apiKey' | 'oauth';
      oauthProvider?: 'sarv';
      oauthEmail?: string;
    }) => Promise<{ success: boolean; error?: string }>;
    onEmailProcessed: (callback: (data: { emailId: string; categories?: string[]; aiAnswered?: boolean }) => void) => () => void;
    onPipelineAIStatus: (callback: (data: { available: boolean; reason: string }) => void) => () => void;
  };
  oauth: {
    listProviders: () => Promise<{
      success: boolean;
      data?: Array<{ id: 'gmail' | 'microsoft' | 'yahoo' | 'sarv'; label: string; purpose: 'email' | 'llm' | 'both'; configured: boolean; imapHost: string | null; smtpHost: string | null; llmBaseUrl: string | null; apiBaseUrl: string | null; edgeBaseUrl: string | null; reputationOrigin: string | null }>;
      error?: string;
    }>;
    startFlow: (providerId: 'gmail' | 'microsoft' | 'yahoo' | 'sarv') => Promise<{
      success: boolean;
      data?: { provider: 'gmail' | 'microsoft' | 'yahoo' | 'sarv'; purpose: 'email' | 'llm' | 'both'; email: string; displayName?: string; imap: { host: string; port: number; secure: boolean } | null; smtp: { host: string; port: number; secure: boolean } | null; llmBaseUrl: string | null; apiBaseUrl: string | null; edgeBaseUrl: string | null; scopes: string[] };
      error?: string;
    }>;
    cancel: () => Promise<{ success: boolean; error?: string }>;
    listAccounts: () => Promise<{
      success: boolean;
      data?: Array<{ provider: 'gmail' | 'microsoft' | 'yahoo' | 'sarv'; email: string; displayName?: string; scopes: string[]; createdAt: number; updatedAt: number }>;
      error?: string;
    }>;
    listReauthRequired: () => Promise<{
      success: boolean;
      data?: Array<{ provider: 'gmail' | 'microsoft' | 'yahoo' | 'sarv'; email: string; reason: string; since: string }>;
      error?: string;
    }>;
    /**
     * End a sign-in no AI provider uses any more: its tokens are deleted and the
     * grant revoked, unless a configured mailbox still signs in with it
     * (`revocation: 'skipped'`) or the account list could not be read
     * (`'unchecked'`: kept, still active). Otherwise `accounts.remove`'s outcomes.
     */
    signOut: (providerId: 'gmail' | 'microsoft' | 'yahoo' | 'sarv', email: string) =>
      Promise<{ success: boolean; error?: string; data?: { revocation: AccountRevocation } }>;
    /** Plain data: `{ ok, body }` or `{ ok: false, status, code, message }`. */
    sarvCatalog: (request: SarvCatalogIpcRequest) => Promise<SarvCatalogResult>;
  };
  extensions: {
    list: () => Promise<{ success: boolean; data?: InstalledExtension[]; error?: string }>;
    getInfo: (extensionId: string) => Promise<{ success: boolean; data?: ExtensionInfo; error?: string }>;
    enable: (extensionId: string) => Promise<{ success: boolean; error?: string }>;
    disable: (extensionId: string) => Promise<{ success: boolean; error?: string }>;
    uninstall: (extensionId: string) => Promise<{ success: boolean; error?: string }>;
    /** `code: 'CANCELLED'` when no folder was picked: nothing failed. */
    selectAndInstall: () => Promise<{ success: boolean; data?: InstalledExtension; error?: string; code?: string }>;
    browse: (options?: { force?: boolean }) =>
      Promise<{ success: boolean; data?: MarketplaceCatalog; error?: string }>;
    registryDetail: (extensionId: string) =>
      Promise<{ success: boolean; data?: MarketplaceExtensionDetail; error?: string }>;
    installFromRegistry: (extensionId: string, permissions: string[]) =>
      Promise<{ success: boolean; data?: { id: string; version: string }; error?: string }>;
    listPanels: () => Promise<{ success: boolean; data?: AvailablePanel[]; error?: string }>;
    /** Cards about extensions that stopped working before the window was listening. */
    takeHeldProblems: () => Promise<ExtensionNotificationCard[]>;
    /** Extensions whose code was not started this launch after repeated crashes. */
    getHeldBack: () => Promise<string[]>;
    startHeldBack: () => Promise<{ success: boolean; error?: string }>;
    panelRequest: (
      extensionId: string,
      payload: unknown,
      context?: { currentMessageId?: string; currentAccountId?: string },
    ) => Promise<PanelResponse>;
    onNotify: (callback: (card: ExtensionNotificationCard) => void) => () => void;
    onDismiss: (callback: (payload: { id: string; extensionId: string }) => void) => () => void;
    onOpenPanel: (callback: (payload: { extensionId: string; panelId: string }) => void) => () => void;
    onPanelFailed: (callback: (payload: { extensionId: string }) => void) => () => void;
    onOpenMessage: (
      callback: (payload: { extensionId: string; emailId: string; accountId?: string }) => void,
    ) => () => void;
    cardAction: (
      notificationId: string,
      action: {
        action: 'copy' | 'dismiss' | 'expire' | 'open';
        fieldIndex?: number;
        fieldLabel?: string;
        emailId?: string;
        accountId?: string;
        activeAccountId?: string;
      },
    ) => Promise<{ success: boolean; data?: boolean; error?: string }>;
    // Extension capability calls
    invoke: <T = unknown>(capability: string, ...args: unknown[]) => Promise<{
      success: boolean;
      data?: { served: true; extensionId: string; value: T } | { served: false };
      error?: string;
    }>;
    // AI bridge for extension backend
    onAICompleteRequest: (callback: (request: { requestId: string; systemPrompt: string; userPrompt: string; maxTokens?: number }) => void) => void;
    sendAICompleteResponse: (response: { requestId: string; success: boolean; result?: string; error?: string }) => void;
    removeAICompleteListener: () => void;
  };
  log: {
    forward: (record: { level: string; name: string; text: string }) => void;
  };
}

/**
 * Signature pattern - stores HTML selector to identify signature elements
 */
export interface SignaturePattern {
  id: string;
  email: string;
  /** CSS selector or HTML element pattern (e.g., "div.gmail_signature", "table.sig") */
  htmlSelector: string;
  /** Sample HTML of the signature element */
  sampleHtml: string | null;
  /** Email IDs where this pattern was found */
  emailIds: string[];
  confidence: 'high' | 'medium' | 'low';
  usageCount: number;
  lastUsed: number;
  createdAt: number;
}

/**
 * Authentication status for email
 */
export interface AuthStatus {
  spf: 'pass' | 'fail' | 'softfail' | 'neutral' | 'none' | 'unknown';
  dkim: 'pass' | 'fail' | 'none' | 'unknown';
  dmarc: 'pass' | 'fail' | 'none' | 'unknown';
  overall: 'pass' | 'partial' | 'fail' | 'none';
}

/**
 * Sender statistics for tracking interactions
 */
export interface SenderStats {
  id: string;
  email: string;
  domain: string;
  receivedCount: number;
  repliedCount: number;
  sentToCount: number;
  readCount: number;
  deletedCount: number;
  firstSeen: number;
  lastReceived: number | null;
  lastReplied: number | null;
  lastSentTo: number | null;
  reputationScore: number;
  isVip: boolean;
  isBlocked: boolean;
  authPassCount: number;
  authFailCount: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * Snoozed email record
 */
export interface SnoozedEmail {
  id: string;
  emailId: string;
  threadId: string | null;
  snoozeUntil: number;
  originalFolderId: string;
  originalTags: string;
  createdAt: number;
}

/**
 * AI category counts
 */
export interface AICategoryCounts {
  important: number;
  reminders: number;
  waitingReply: number;
  needsResponse: number;
  meeting: number;
  invoice: number;
}

/**
 * Search query structure for AI search
 */
export interface SearchQuery {
  from?: string;
  to?: string;
  subject?: string;
  hasAttachments?: boolean;
  isUnread?: boolean;
  isFlagged?: boolean;
  dateFrom?: number;
  dateTo?: number;
  textQuery?: string;
  labels?: string[];
  folderId?: string;  // Restrict search to specific folder
  range?: 'folder' | 'all'; // What the user chose beside the search box
  aiCategory?: string; // Restrict search to AI category
  listed?: boolean; // The page of a category tab, not a search: without snoozed mail
}

/**
 * Thread summary record
 */
export interface ThreadSummaryRecord {
  id?: string;
  threadId: string;
  summary: string;
  keyPoints: string[];
  participants: string[];
  lastEmailDate: number;
  emailCount: number;
  processedAt: number;
  modelUsed?: string | null;
  createdAt?: number;
  updatedAt?: number;
}

/**
 * Email AI category
 */
export interface EmailAICategory {
  id?: string;
  emailId: string;
  threadId?: string | null;
  isSpam: boolean;
  isImportant: boolean;
  isReminder: boolean;
  isWaitingReply: boolean;
  isNeedsResponse: boolean;
  isMeetingRelated: boolean;
  isInvoiceBilling: boolean;
  reasoning?: string | null;
  confidence: number;
  processedAt: number;
  modelUsed?: string | null;
}

/**
 * Spammer record for tracking blocked senders
 */
export interface SpammerRecord {
  id?: string;
  email: string;
  domain?: string | null;
  name?: string | null;
  reason?: string | null;
  reportedCount: number;
  firstReportedAt: number;
  lastReportedAt: number;
  createdAt?: number;
}

/**
 * A send sitting in the SMTP outbox (pending or dead-lettered).
 */
export interface OutboxSend {
  id: number;
  /** The account whose outbox row this is (null before any account is active): name it on every action on the row. */
  accountId: string | null;
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  status: string; // 'pending' | 'executing' | 'failed'
  retryCount: number;
  lastError: string | null;
  nextRetryAt: number | null;
  /** UTC epoch SECONDS the user chose, or null when this was never scheduled. */
  scheduledAt: number | null;
  createdAt: number;
}

/** Metadata for one attachment on a queued send (bytes stripped). */
export interface OutboxAttachmentMeta {
  filename: string;
  contentType: string;
  size: number;
}

/** Full stored content of a queued/failed send, for the Outbox preview. */
export interface OutboxPreview {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  htmlBody: string;
  status: string;
  lastError: string | null;
  createdAt: number;
  attachments: OutboxAttachmentMeta[];
}

/** Outcome the main process reports after a manual single-send retry. */
/** `smtp:commitSend`'s answer: the fate of the one held send it released. */
export interface CommitSendResult {
  success: boolean;
  outcome?: 'sent' | 'queued' | 'failed' | 'deferred';
  /** The outbox still has it and will send it; releasing the hold failed. */
  deferred?: boolean;
  /** With `sent`: recipients the server refused. The message waits in the Outbox for them. */
  refused?: string[];
  /** 1 when the send was refused for good (it waits in the Outbox as failed). */
  failed?: number;
  /** No such send in that account's outbox: nothing was released. */
  notFound?: boolean;
  /** The sending account's outbox is not open: nothing was released. */
  unavailable?: boolean;
  error?: string;
}

export interface OutboxRetryResult {
  outcome: 'sent' | 'queued' | 'failed';
  connected: boolean;
  lastError: string | null;
  drained: { sent: number; queued: number; failed: number };
}

/**
 * A dead-lettered IMAP operation (flag/move/delete that exhausted retries).
 */
export interface FailedOperation {
  id: number;
  /** The account whose operation row this is (null before any account is active): name it on every action on the row. */
  accountId: string | null;
  /** A row of an account other than the active one, and that account's address (display only). */
  otherAccount?: boolean;
  accountEmail?: string;
  type: string;
  /** The email it is about, when that is on this computer. */
  subject?: string;
  sender?: string;
  /** The folder it is in, and the folder or label it was to go to, as the app names them. */
  folderName?: string;
  destinationName?: string;
  folderPath: string;
  uid: number;
  status: string;
  retryCount: number;
  /** What failed, in fixed words (CASA 6.2.1): never the server's reply or the command sent. */
  lastError: string | null;
  /** The FAILURE_CODES code when the failure was recognised. */
  lastErrorCode?: string;
  createdAt: number;
}

/**
 * Installed extension record
 */
export interface InstalledExtension {
  id: string;
  source: 'builtin' | 'local' | 'marketplace';
  path: string;
  version: string;
  installedAt: number;
  enabled: boolean;
  grantedPermissions: string[];
  settings: Record<string, unknown>;
}

/**
 * A card an extension asked the app to show.
 *
 * Structurally identical to core's `SanitizedExtensionNotification`, restated
 * here because the preload bundle is standalone and must not pull the core
 * package into the sandboxed context. `id` is already namespaced by extension,
 * so two extensions cannot replace or dismiss each other's cards.
 */
export interface ExtensionNotificationField {
  label: string;
  value: string;
  copyable?: boolean;
  emphasis?: boolean;
}

export interface ExtensionNotificationCard {
  id: string;
  extensionId: string;
  title: string;
  body?: string;
  fields?: ExtensionNotificationField[];
  /** UTC epoch ms after which the card is useless; rendered as a countdown. */
  expiresAt?: number;
  timeoutMs?: number;
  emailId?: string;
  accountId?: string;
}

/**
 * Extension manifest
 */
export interface ExtensionManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  permissions: string[];
}

/**
 * Extension runtime info
 */
/**
 * What a registry offers, as the Browse tab sees it.
 *
 * Structurally identical to core's `CatalogItem` / the marketplace service's
 * `MarketplaceCatalog`, restated here for the same reason as the types above:
 * the preload bundle is standalone and must not pull core into the sandboxed
 * context.
 */
export interface MarketplaceCatalogItem {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  license?: string;
  keywords: string[];
  /** The catalogue shelf, already folded onto the app's known list. */
  category: string;
  homepage?: string;
  iconUrl?: string;
  readmeUrl?: string;
  engineRange?: string;
  permissions: string[];
  /** What it contributes, so the list can say what it does before installing. */
  contributes?: {
    panels?: { title?: string; surface?: string; autoOpen?: boolean }[];
    workflows?: { name?: string; requiresAI?: boolean }[];
    settings?: { key?: string }[];
    capabilities?: { id?: string; description?: string }[];
  };
  /** Pictures of it running. URLs are already host-checked. */
  screenshots?: { url: string; caption?: string }[];
  /** Bytes of the release archive, shown on the card without a detail fetch. */
  size: number;
  /**
   * How to fetch and verify the archive. Absent on a thin registry index until
   * `registryDetail` has been read for this extension.
   */
  download?: { url: string; sha256: string; size: number; publishedAt?: string; releaseTag?: string };
  stats: { downloads: number; rating?: number; ratingCount?: number };
  sourceUrl: string;
  state: 'available' | 'installed' | 'update-available' | 'incompatible';
  installedVersion?: string;
  /** The installed copy has a file missing: installing this version again puts it right. */
  incomplete?: boolean;
  enabled?: boolean;
  incompatibleReason?: string;
}

/**
 * One extension's full registry record, download block included.
 *
 * A thin index leaves the download URL and the digest out of the list, so the
 * permission prompt - which shows the checksum the archive is checked against -
 * has to ask for them for the one extension the user chose.
 */
export interface MarketplaceExtensionDetail {
  id: string;
  version: string;
  size: number;
  license?: string;
  homepage?: string;
  readmeUrl?: string;
  download: { url: string; sha256: string; size: number; publishedAt?: string; releaseTag?: string };
}

export interface MarketplaceRegistryStatus {
  url: string;
  source: string | null;
  stars: number;
  generatedAt: string | null;
  ok: boolean;
  error?: string;
  fromCache: boolean;
}

export interface MarketplaceCatalog {
  items: MarketplaceCatalogItem[];
  registries: MarketplaceRegistryStatus[];
  fetchedAt: number;
}

export interface ExtensionInfo {
  manifest: ExtensionManifest | null;
  state: string;
  enabled: boolean;
  path: string;
  error?: string;
  /** Running, but its own code kept failing: how often since it started, and when last. */
  problems?: { count: number; lastAt: number };
  activatedAt?: number;
  workflowIds: string[];
}

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}
