import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { escapeHtml } from '@sarvinbox/core/html-escape';
import { hostForLog } from '@sarvinbox/core/log-text';
import { createLogger } from '@sarvinbox/core/logger';
import { useEffect, useState, useCallback, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { AIStatusBanner } from './components/AIStatusBanner';
import { UnscannedAttachmentWarning } from './components/antivirus/UnscannedAttachmentWarning';
import { AppSidebar, AppSection } from './components/AppSidebar';
import { AssistantSourcePane } from './components/assistant/AssistantSourcePane';
import { AssistantWorkspace } from './components/assistant/AssistantWorkspace';
import { InboxAssistant } from './components/assistant/InboxAssistant';
import { AttachmentViewer } from './components/attachment-viewer/AttachmentViewer';
import { useAttachmentActions } from './components/attachment-viewer/useAttachmentActions';
import { BackgroundSecurityBanner } from './components/BackgroundSecurityBanner';
import { Calendar } from './components/calendar/Calendar';
import { ComposeEmail } from './components/ComposeEmail';
import { ConnectionDialog } from './components/ConnectionDialog';
import { ConnectionSecurityBanner } from './components/ConnectionSecurityBanner';
import { Contacts } from './components/Contacts';
import { CrashReportConsentDialog } from './components/CrashReportConsentDialog';
import { DefaultAppsStartupPrompt } from './components/DefaultAppsStartupPrompt';
import { EmailList } from './components/email-list';
import { ExtensionManager } from './components/ExtensionManager';
import { ExtensionNotification } from './components/ExtensionNotification';
import { MailDetailWithPanels } from './components/extensions/MailDetailWithPanels';
import { useExtensionOpenMessage } from './components/extensions/useExtensionOpenMessage';
import { ExternalOpenIntents, type ExternalComposeSeed } from './components/ExternalOpenIntents';
import { FollowUpsList } from './components/FollowUpsList';
import { GlobalConfirmDialog } from './components/GlobalConfirmDialog';
import { InAppNotification } from './components/InAppNotification';
import { NoAccountEmptyState } from './components/NoAccountEmptyState';
import { OAuthSessionBanner } from './components/OAuthSessionBanner';
import { Onboarding } from './components/onboarding/Onboarding';
import { PasswordNotSavedBanner } from './components/PasswordNotSavedBanner';
import { ReauthBanner } from './components/ReauthBanner';
import { Security } from './components/security/Security';
import { SecurityStatusBanner } from './components/SecurityStatusBanner';
import { Settings } from './components/settings';
import { AISettings } from './components/settings/ai';
import { OutboxTab } from './components/settings/OutboxTab';
import { ShortcutsHelpModal } from './components/ShortcutsHelpModal';
import { Sidebar } from './components/Sidebar';
import { SmtpSetup } from './components/SmtpSetup';
import { SyncTroubleBanner } from './components/SyncTroubleBanner';
import { UndoDeleteToast } from './components/UndoDeleteToast';
import { UndoSendToast } from './components/UndoSendToast';
import { UpdateDialog } from './components/UpdateDialog';
import { UpdateReadyBanner } from './components/UpdateReadyBanner';
import { useActiveSection } from './hooks/useActiveSection';
import { useAppVersion } from './hooks/useAppVersion';
import { useAssistantShortcutGate } from './hooks/useAssistantShortcutGate';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { useNotificationBridge } from './hooks/useNotificationBridge';
import { AI_ASSIST_CHANGED_EVENT, loadAgentSettings, pushAgentSettingsToBackend, pushCategoryLabelSetting } from './services/agent-settings';
import { makeAICompletion, hydrateAiSecrets, syncAIProviderToMain, pruneOrphanedOAuthProvidersAtStartup } from './services/ai-service';
import { installEnrichmentBatchListener } from './services/contact-enrichment-service';
import { removeFirstSplitJob, startFirstSplitJob } from './services/first-split/job';
import { suspendOnboardingAI } from './services/onboarding-ai-choice';
import { isOnboardingPending } from './services/onboarding-progress';
import { ensureSarvAiProvider } from './services/sarv-ai-auto-register';
import { requestConfirm } from './store/confirm-service';
import { useEmailStore } from './store/email-store';
import { migrateCredentialsToVault, canonicalizeAccountIds, isSignInRefused } from './store/helpers';
import { refreshVisibleViewForFolder } from './store/slices/sync-slice';
import type { InboxAssistantSource } from './types/inbox-assistant';
import type { LocalCalendarOpenEvent } from './types/local-calendar';
import { shouldShowOnboarding, shouldShowNoAccountEmptyState } from './utils/app-gates';
import { openInboxAssistantDraft } from './utils/inbox-assistant-draft';
import { setImageTrustAccount } from './utils/remote-images';

// The extension AI bridge: prompts an extension built from mail go to the
// provider here, and a provider's error can carry its response body, which can
// quote that mail. Lines name the request and the failure's class, never text.
const aiBridgeLog = createLogger('AIBridge');
const connectionLog = createLogger('Connection');

function App() {
  const attachmentActions = useAttachmentActions();
  // An extension asking for a message to be opened can arrive in any view.
  useExtensionOpenMessage();

  // Shallow slice-select so App only re-renders when one of these fields
  // changes, not on every unrelated store mutation.
  const { connected, imapConfig, hasAccounts, needsReauth, smtpConfigured, activeAccountId, connect, loadFolders, loadLabels, checkConnection, checkingConnection, compose, closeCompose, handleDisconnection, viewMode, selectedEmailId, selectedVirtualFolder, restoreDraft, clearRestoreDraft } = useEmailStore(
    useShallow((s) => ({
      connected: s.connected,
      imapConfig: s.imapConfig,
      // Durable "an account exists" signal. imapConfig is a transient runtime
      // field: it's null at cold start (accounts now live in the main-owned DB,
      // not localStorage — so hydrateAccountsFromDb restores `accounts` but not
      // imapConfig) and it's nulled on disconnect. Gating the onboarding /
      // no-account screens on `!imapConfig` therefore flashed "No account
      // connected" for the ~2s between hydrate and the auto-connect landing.
      // The registry length is the truth for whether the user has an account.
      hasAccounts: s.accounts.length > 0,
      needsReauth: s.needsReauth,
      smtpConfigured: s.smtpConfigured,
      activeAccountId: s.activeAccountId,
      connect: s.connect,
      loadFolders: s.loadFolders,
      loadLabels: s.loadLabels,
      checkConnection: s.checkConnection,
      checkingConnection: s.checkingConnection,
      compose: s.compose,
      closeCompose: s.closeCompose,
      handleDisconnection: s.handleDisconnection,
      viewMode: s.viewMode,
      selectedEmailId: s.selectedEmailId,
      selectedVirtualFolder: s.selectedVirtualFolder,
      restoreDraft: s.restoreDraft,
      clearRestoreDraft: s.clearRestoreDraft,
    })),
  );
  // Survives a reload (Cmd+R, the dev server, the error boundary's retry) so the
  // screen you were on comes back instead of the inbox. See useActiveSection.
  const [activeSection, setActiveSection] = useActiveSection();
  const [calendarEvent, setCalendarEvent] = useState<LocalCalendarOpenEvent | null>(null);
  const [defaultAppsPromptOpen, setDefaultAppsPromptOpen] = useState(false);
  const [externalOpen, setExternalOpen] = useState(false);
  const openExternalCompose = useCallback((seed: ExternalComposeSeed) => {
    const store = useEmailStore.getState();
    if (store.compose.isOpen) return false;
    if (!store.accounts.length) throw new Error('Add an email account in Settings to open this email link.');
    const accountId = store.accounts.some(account => account.id === store.activeAccountId) ? store.activeAccountId! : store.accounts[0]!.id;
    store.editDraftInComposer({ accountId, to: seed.to.join(', '), cc: seed.cc.join(', '), bcc: seed.bcc.join(', '), subject: seed.subject,
      htmlContent: escapeHtml(seed.body).split('\n').map(line => `<p>${line || '&nbsp;'}</p>`).join(''), attachments: [] });
    return true;
  }, []);
  // When set, the Settings screen opens directly on this tab (e.g. the
  // no-account empty state deep-links to "accounts"). Cleared on any manual
  // section switch so the gear normally opens General.
  const [settingsInitialTab, setSettingsInitialTab] = useState<string | undefined>(undefined);
  // On-demand re-auth dialog, opened from the (non-blocking) ReauthBanner. An
  // auth rejection no longer takes over the whole app — the cached mailbox and
  // other accounts stay usable; this only opens when the user clicks Reconnect.
  const [showReauth, setShowReauth] = useState(false);
  // Deep-link the AI screen to a specific tab (e.g. the "Fix" button in
  // the AI-inactive banner opens Providers, where the provider is configured).
  const [aiSettingsInitialTab, setAiSettingsInitialTab] = useState<string | undefined>(undefined);
  const [aiSettingsNavigationId, setAiSettingsNavigationId] = useState(0);
  // Deep-link Security to a tab: "Set up antivirus" anywhere opens Security → Antivirus.
  const [securityInitialTab, setSecurityInitialTab] = useState<string | undefined>(undefined);
  const [securityNavigationId, setSecurityNavigationId] = useState(0);
  const [assistantAttachment, setAssistantAttachment] = useState<{ accountId: string; emailId: string; filename: string } | null>(null);
  const [assistantSource, setAssistantSource] = useState<InboxAssistantSource | null>(null);
  const [assistantReplyRequestId, setAssistantReplyRequestId] = useState<number | undefined>();
  const assistantReplySequence = useRef(0);
  const openAssistantSource = useCallback((source: InboxAssistantSource) => {
    setAssistantReplyRequestId(undefined);
    setAssistantSource(source);
  }, []);
  const replyToAssistantSource = useCallback((source: InboxAssistantSource) => {
    setAssistantReplyRequestId(++assistantReplySequence.current);
    setAssistantSource(source);
  }, []);
  const closeAssistantSource = useCallback(() => { setAssistantSource(null); setAssistantReplyRequestId(undefined); setAssistantAttachment(null); }, []);
  // One-shot: open the add-account wizard once AccountsTab mounts. Set by the
  // shared add-account flow so every entry point (sidebar switcher, mailbox
  // empty state, in-tab button) lands on Settings → Accounts with the wizard open.
  const [openAddAccountOnMount, setOpenAddAccountOnMount] = useState(false);
  // Debounces transient IMAP connection blips so the sidebar/status doesn't
  // flicker connected↔reconnecting: a "down" state is applied only if it
  // OUTLASTS this window; a reconnect within it cancels the pending flip and
  // the UI stays "Connected". Especially important with multiple accounts,
  // where a background account's brief drop shouldn't paint the whole UI red.
  const connectionBlipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Focusable app root. When the window regains OS focus (fullscreen / external
  // monitor / a macOS hot-corner or Mission Control blur), Chromium doesn't
  // deliver keydown to the document until something in the page is focused — so
  // the arrow-key / j-k shortcuts go dead until the user clicks. Re-focusing this
  // root on window 'focus' resumes them without a click.
  const appRootRef = useRef<HTMLDivElement>(null);
  const [onboardingComplete, setOnboardingComplete] = useState(() => {
    return localStorage.getItem('sarvinbox-onboarding-complete') === 'true';
  });
  // Latched once onboarding appears, so its own addAccount (Login with Sarv,
  // Connect Email) doesn't flip hasAccounts and unmount it mid-flow.
  const [onboardingInProgress, setOnboardingInProgress] = useState(false);
  const onboardingPending = isOnboardingPending();
  const showOnboarding = shouldShowOnboarding({
    checkingConnection, onboardingComplete, hasAccounts, needsReauth, activeSection, onboardingInProgress, onboardingPending,
  });
  const [aiSecretsReady, setAiSecretsReady] = useState(false);
  const [aiAssistEnabled, setAiAssistEnabled] = useState(() => loadAgentSettings().enabled);
  useEffect(() => {
    if (showOnboarding) setOnboardingInProgress(true);
  }, [showOnboarding]);

  // Keep keyboard shortcuts alive across window-focus loss. On regaining focus
  // (and once on mount), if nothing meaningful is focused, focus the app root so
  // Chromium delivers keydown to the document again. Guarded so we never steal
  // focus from an input/textarea/contenteditable the user is typing in.
  useEffect(() => {
    const restoreFocus = () => {
      const active = document.activeElement as HTMLElement | null;
      // A real element already has focus (input, button, list item) — leave it.
      if (active && active !== document.body) return;
      appRootRef.current?.focus({ preventScroll: true });
    };
    // Defer the initial focus so it doesn't beat autofocus on a mounted field.
    const t = setTimeout(restoreFocus, 0);
    window.addEventListener('focus', restoreFocus);
    return () => { clearTimeout(t); window.removeEventListener('focus', restoreFocus); };
  }, []);

  const focusSearch = useCallback(() => {
    (document.querySelector('input[placeholder="Search emails..."]') as HTMLInputElement)?.focus();
  }, []);

  // Unsaved-changes guard for the Settings / AI screens (which have an
  // explicit "Save Changes" button). The screens report their dirty state here;
  // a user-initiated section switch (sidebar, keyboard) while dirty prompts to
  // discard before leaving, so edits aren't silently lost.
  const settingsDirtyRef = useRef(false);

  // Perform the actual section switch, clearing any deep-link tab hints.
  const doNavigate = useCallback((next: AppSection) => {
    setSettingsInitialTab(undefined);
    setAiSettingsInitialTab(undefined);
    setSecurityInitialTab(undefined);
    if (next === 'security') setSecurityNavigationId((id) => id + 1);
    if (next === 'ai-settings') setAiSettingsNavigationId((id) => id + 1);
    setActiveSection(next);
  }, []);

  // Guarded navigation: confirm discard when leaving a dirty settings screen.
  const requestSection = useCallback((next: AppSection, onNavigate?: () => void) => {
    const navigate = () => {
      doNavigate(next);
      onNavigate?.();
    };
    const leavingSettings = activeSection === 'settings' || activeSection === 'ai-settings';
    if (leavingSettings && next !== activeSection && settingsDirtyRef.current) {
      void requestConfirm({
        title: 'Discard changes?',
        message: 'Your changes have not been saved. Discard changes?',
        confirmLabel: 'Discard',
        cancelLabel: 'Cancel',
      }).then((ok) => {
        if (ok) {
          settingsDirtyRef.current = false;
          navigate();
        }
      });
      return; // stay put until the user answers
    }
    navigate();
  }, [activeSection, doNavigate]);

  useEffect(() => {
    const openCalendarEvent = (event: LocalCalendarOpenEvent) => requestSection('calendar', () => setCalendarEvent(event));
    const unsubscribe = window.electronAPI?.calendar?.onOpenEvent(openCalendarEvent);
    const onCalendarToast = (event: Event) => {
      if (!(event instanceof CustomEvent) || !event.detail || typeof event.detail !== 'object') return;
      const { eventId, startMs, occurrenceId } = event.detail;
      if (typeof eventId === 'string' && eventId.length > 0 && eventId.length <= 300 && typeof startMs === 'number' && Number.isFinite(startMs)
        && (occurrenceId === undefined || (typeof occurrenceId === 'string' && occurrenceId.length <= 500))) openCalendarEvent({ eventId, startMs, ...(occurrenceId ? { occurrenceId } : {}) });
    };
    window.addEventListener('sarvinbox:calendar-open', onCalendarToast);
    return () => { unsubscribe?.(); window.removeEventListener('sarvinbox:calendar-open', onCalendarToast); };
  }, [requestSection]);

  // Single entry to the add-account flow: go to Settings → Accounts and open the
  // wizard there, so every "Add account" affordance behaves identically.
  const openAddAccountFlow = useCallback(() => {
    setSettingsInitialTab('accounts');
    setOpenAddAccountOnMount(true);
    setActiveSection('settings');
  }, []);

  // The sidebar account switcher (rendered deep in the tree) triggers the flow
  // via this event since it has no direct access to app navigation.
  useEffect(() => {
    const handler = () => openAddAccountFlow();
    document.addEventListener('sarvinbox:add-account', handler);
    return () => document.removeEventListener('sarvinbox:add-account', handler);
  }, [openAddAccountFlow]);

  // "Manage Inbox settings" from a section's 3-dot menu → Settings → Inbox tab.
  useEffect(() => {
    const handler = (e: Event) => {
      setSettingsInitialTab((e as CustomEvent).detail?.tab || 'inbox');
      setActiveSection('settings');
    };
    document.addEventListener('sarvinbox:open-settings', handler);
    return () => document.removeEventListener('sarvinbox:open-settings', handler);
  }, []);

  // "Set up antivirus" (the unscanned-attachment warning, the scanner's own
  // panel) → Security → Antivirus, the one place scanning is set up.
  useEffect(() => window.electronAPI?.antivirus?.onOpenSetup?.(() => {
    requestSection('security', () => setSecurityInitialTab('antivirus'));
  }), [requestSection]);

  // Clicking a new-mail notification (from any section) → switch to the Mail
  // view so the email the bridge just selected is actually shown.
  useEffect(() => {
    const handler = () => setActiveSection('mail');
    document.addEventListener('sarvinbox:open-mail', handler);
    return () => document.removeEventListener('sarvinbox:open-mail', handler);
  }, []);

  // The user CLICKED the "Sign in again" OS notification — an explicit request
  // to be taken to Settings → Accounts. Deliberately NOT wired to the failure
  // itself: a refresh that fails while the user is reading mail shows the
  // OAuthSessionBanner instead of yanking them into Settings.
  useEffect(() => {
    const api = window.electronAPI?.notifications;
    if (!api?.onReauthOpenSettings) return;
    const off = api.onReauthOpenSettings(() => {
      setSettingsInitialTab('accounts');
      setActiveSection('settings');
    });
    return () => { try { off?.(); } catch { /* ignore */ } };
  }, []);

  const { setAssistantFocused, ...mailShortcuts } = useAssistantShortcutGate({ onboarding: showOnboarding, section: activeSection, source: assistantSource });
  useKeyboardShortcuts({ setActiveSection: requestSection, focusSearch, ...mailShortcuts });
  useNotificationBridge();

  // Load user-defined labels once on mount (local DB — no connection needed).
  useEffect(() => {
    void loadLabels();
  }, [loadLabels]);

  useEffect(() => {
    const update = () => setAiAssistEnabled(loadAgentSettings().enabled);
    window.addEventListener(AI_ASSIST_CHANGED_EVENT, update);
    return () => window.removeEventListener(AI_ASSIST_CHANGED_EVENT, update);
  }, []);

  // Hydrate secrets first. Restoring the default provider waits for the boot
  // gate, so signing into email during onboarding cannot enable AI early.
  useEffect(() => {
    let mounted = true;
    void hydrateAiSecrets().then(() => {
      if (mounted) setAiSecretsReady(true);
    }).catch(() => { if (mounted) setAiSecretsReady(true); });
    return () => { mounted = false; };
  }, []);

  useEffect(() => {
    if (!aiSecretsReady || checkingConnection || showOnboarding || onboardingPending) return;
    if (!aiAssistEnabled) {
      void window.electronAPI?.ai?.setProviderConfigured?.(false).catch(() => {});
      return;
    }
    let current = true;
    void syncAIProviderToMain().then(() => {
      if (current && !isOnboardingPending()) return ensureSarvAiProvider();
      return undefined;
    }).catch(() => {});
    return () => { current = false; };
  }, [aiSecretsReady, checkingConnection, showOnboarding, onboardingPending, aiAssistEnabled]);

  // Log app version from main process
  const appVersion = useAppVersion();
  useEffect(() => {
    if (appVersion) {
      console.log('==============================================');
      console.log('[App] Sarv Inbox Version:', appVersion);
      console.log('==============================================');
    }
  }, [appVersion]);

  // Push Profile Information to the main-process pipeline so the AI reply
  // drafter writes as the real user ("I will…") instead of treating them as
  // a third party. Runs once on mount; Settings.saveSettings() re-pushes
  // whenever the profile changes.
  useEffect(() => {
    try {
      const stored = localStorage.getItem('sarvinbox-settings');
      if (!stored) return;
      const s = JSON.parse(stored);
      if (!s.profileName && !s.profileTitle && !s.profileCompany) return;
      window.electronAPI?.agent?.setConfig?.({
        userName: s.profileName || '',
        profileTitle: s.profileTitle || '',
        profileCompany: s.profileCompany || '',
      } as any).catch(() => {});
    } catch {}
  }, []);

  // Restore AI Assist state (esp. the `enabled` master switch) into the
  // main-process pipeline at STARTUP, in its OWN effect so it can never be
  // blocked by an exception in the larger connection/setup effect below. The
  // pipeline boots disabled every launch and previously only heard the user's
  // real setting when the Email Agent settings tab mounted — so on a plain
  // restart new mail wasn't categorized until that tab was opened. Main mirrors
  // what it receives to agent-config.json so it survives subsequent restarts.
  useEffect(() => {
    if (onboardingPending || showOnboarding) suspendOnboardingAI();
    else pushAgentSettingsToBackend(checkingConnection ? { ...loadAgentSettings(), enabled: false } : loadAgentSettings());
    pushCategoryLabelSetting();
  }, [checkingConnection, showOnboarding, onboardingPending]);

  useEffect(() => {
    console.log('[App] Component mounted');
    console.log('[App] Connected:', connected);
    console.log('[App] Checking Connection:', checkingConnection);
    // The server only: the user name is the user's own address, and a release
    // forwards this line to app.log.
    connectionLog.info(`Saved IMAP config: ${imapConfig ? hostForLog(imapConfig.host) : 'none'}`);

    // Auto-connect on mount if credentials exist
    const autoConnect = async () => {
      // One-time: migrate any plaintext IMAP/SMTP secrets out of localStorage
      // into the encrypted main-process vault BEFORE we connect, so even the
      // "adopt an already-live main session" path leaves no plaintext behind.
      // Pass the IN-MEMORY accounts (they still carry the secrets even after the
      // module-load registry migration stripped localStorage). Runs BEFORE the
      // id canonicalization below so secrets are vaulted (under the current id)
      // before that step re-keys them and strips localStorage.
      await migrateCredentialsToVault(useEmailStore.getState().accounts);

      // One-time: canonicalize any legacy (host-less) account ids to the current
      // acct-<email>--<host> scheme BEFORE anything opens/connects an account —
      // main re-keys each account's DB file, vault, primary pointer and runtime,
      // and we reflect the new ids into the running store so THIS session opens
      // the right (renamed) DB. Idempotent + backed by the read-time fallback.
      try {
        const migrated = await canonicalizeAccountIds();
        if (migrated) {
          useEmailStore.setState({ accounts: migrated.accounts, activeAccountId: migrated.activeAccountId });
        }
      } catch (e) {
        console.warn('[App] Account-id canonicalization failed (continuing):', (e as Error)?.message ?? e);
      }

      // Hydrate the registry from the DURABLE DB (main-owned source of truth)
      // FIRST — this restores ANY account (password or OAuth) that a lost/corrupt
      // localStorage dropped, because the DB was mirrored while localStorage was
      // intact and main also seeds it from its own durable stores. Runs before
      // reconcile/auto-connect so a recovered account can reconnect this session.
      try {
        await useEmailStore.getState().hydrateAccountsFromDb();
      } catch (e) {
        console.warn('[App] DB registry hydrate failed (continuing):', (e as Error)?.message ?? e);
      }

      // The active account is settled: load its remote-image trust sources
      // (allowlist, trusted senders, people emailed) NOW, so the first message
      // opened is decided on real lists rather than a cold cache. A store that
      // is not ready yet is retried on a backoff, never read as empty.
      setImageTrustAccount(useEmailStore.getState().activeAccountId);

      // Self-heal OAuth mail accounts: re-add any Gmail/Outlook/Yahoo account the
      // main process still knows about but the local registry lost (e.g. after a
      // corrupt localStorage read rebuilt the list from only the legacy password
      // creds). Runs BEFORE auto-connect/activation so the recovered account can
      // reconnect this session. Reuses its existing DB (deterministic id).
      try {
        await useEmailStore.getState().reconcileOAuthAccounts();
      } catch (e) {
        console.warn('[App] OAuth account reconcile failed (continuing):', (e as Error)?.message ?? e);
      }

      // Self-heal orphaned AI providers: once the account registry is authoritative,
      // drop any OAuth AI provider whose backing mail account is gone. Without this,
      // an account deleted by an older build leaves the provider behind and the
      // extraction/body-rewrite loop retries a dead OAuth session forever, locking
      // up the UI. Re-sync the main pipeline gate only when something was pruned.
      // A provider whose sign-in main still holds is kept: a Sarv sign-in made
      // only for AI has no mailbox.
      try {
        const pruned = await pruneOrphanedOAuthProvidersAtStartup(useEmailStore.getState().accounts);
        if (pruned > 0) void syncAIProviderToMain();
      } catch (e) {
        console.warn('[App] orphaned AI provider prune failed (continuing):', (e as Error)?.message ?? e);
      }

      // First, check if main process already has an active connection
      console.log('[App] Checking connection status with main process...');
      const isConnected = await checkConnection();

      if (isConnected) {
        console.log('[App] Main process is already connected, loading folders...');
        await loadFolders();
      } else if (imapConfig) {
        // No active connection, but we have saved credentials - try to connect
        try {
          console.log('[App] Auto-connecting with saved credentials...');
          await connect(imapConfig);
          console.log('[App] Auto-connect successful!');
        } catch (error) {
          // Downgraded from console.error: a failed initial auto-connect is
          // expected on flaky startup and self-heals via the reconnect ladder.
          // Keep it concise; genuine auth rejections are flagged below.
          console.warn('[App] Auto-connect failed (reconnect will retry):', (error as Error)?.message ?? error);
          // Only FORGET the saved login on a DEFINITIVE auth rejection
          // (wrong password / revoked or expired token). A transient
          // startup failure — network not ready, slow/zombie server, an
          // OAuth refresh hiccup — must NOT wipe credentials: doing so
          // forced a full re-login on the next launch after any flaky
          // connect. For transient errors we keep the creds; the
          // focus/online/IDLE reconnect paths retry on their own.
          // Told by main's code (AUTH_REFUSED), never the error's words.
          const authRejected = isSignInRefused(error);
          // NEVER delete the saved credentials. On a genuine auth rejection
          // flag for re-auth (shows the dialog, pre-fillable); on a transient
          // failure just keep them and let the reconnect paths retry — the
          // cached inbox stays visible, no blocking dialog.
          if (authRejected) {
            console.warn('[App] Server rejected credentials — flagging for re-authentication');
            useEmailStore.setState({ needsReauth: true });
          } else {
            console.log('[App] Transient auto-connect failure — keeping credentials for retry');
          }
          // Connect failed, but the account's mail is already in the local DB —
          // load it so the cached mailbox renders behind the (non-blocking)
          // ReauthBanner. Without this an auth rejection left the list empty.
          try { await loadFolders(); } catch { /* DB not ready yet — sidebar retries */ }
        }
      } else {
        // No localStorage credentials — try to recover the last-good config
        // the main process persisted (survives localStorage loss). This is
        // what keeps a wiped/cleared renderer profile from forcing a full
        // re-login when the account is still known to main.
        try {
          const saved = await window.electronAPI.imap.getSavedConfig?.();
          if (saved?.success && saved.data) {
            console.log('[App] Recovered saved IMAP config from main — auto-connecting…');
            await connect(saved.data);
            console.log('[App] Recovery connect successful!');
          } else {
            console.log('[App] No saved credentials found, showing connection dialog');
          }
        } catch (error) {
          if (isSignInRefused(error)) {
            console.warn('[App] Recovered credentials rejected — clearing them');
            window.electronAPI.imap.clearSavedConfig?.().catch(() => {});
          } else {
            console.log('[App] Recovery connect failed transiently — will retry');
          }
        }
      }
    };

    autoConnect();

    // Debounce transient "down" transitions: hold the flip for a short window;
    // if a reconnect lands first, cancel it so the UI never flickers. Sized to
    // outlast a self-healing reconnect on a FLAPPING server (observed recoveries
    // of a few seconds up to ~8s) — a genuine outage still surfaces once the
    // window elapses, but the common "drop → reconnect a few seconds later" churn
    // no longer strobes the sidebar between "Reconnecting…" and "Live".
    const CONNECTION_BLIP_MS = 8000;
    const clearPendingDown = () => {
      if (connectionBlipTimerRef.current) {
        clearTimeout(connectionBlipTimerRef.current);
        connectionBlipTimerRef.current = null;
      }
    };
    const scheduleDown = (apply: () => void) => {
      clearPendingDown();
      connectionBlipTimerRef.current = setTimeout(() => {
        connectionBlipTimerRef.current = null;
        apply();
      }, CONNECTION_BLIP_MS);
    };

    // Listen for disconnection events from main process
    const handleDisconnect = () => {
      console.log('[App] Received disconnection event from main process');
      scheduleDown(() => handleDisconnection());
    };

    // Set up disconnection listener if available
    if (window.electronAPI?.imap?.onDisconnected) {
      window.electronAPI.imap.onDisconnected(handleDisconnect);
    }

    // Positive recovery signal: main's reconnect ladder self-heals
    // without renderer involvement — flip the sidebar back to connected.
    // Cancels any pending "down" flip so a quick blip never surfaces.
    if (window.electronAPI?.imap?.onReconnected) {
      window.electronAPI.imap.onReconnected(() => {
        console.log('[App] Received reconnection event from main process');
        clearPendingDown();
        useEmailStore.getState().handleReconnection?.();
      });
    }

    // In-progress retry signal: the ladder is between attempts. Only surface a
    // distinct "reconnecting" state if the retry OUTLASTS the blip window —
    // fast self-heals stay silent (no flicker).
    if (window.electronAPI?.imap?.onReconnecting) {
      window.electronAPI.imap.onReconnecting(() => {
        console.log('[App] Received reconnecting event from main process');
        scheduleDown(() => useEmailStore.getState().setConnectionStatus?.('reconnecting'));
      });
    }

    // Terminal auth failure: the server rejected the password/token. Flag
    // for re-auth (which surfaces the sign-in dialog) but DO NOT delete the
    // saved credentials — keeping them means a transient blip mis-tagged as
    // auth can't wipe the account, and the dialog can pre-fill. The user
    // overwrites them by submitting a new password.
    if (window.electronAPI?.imap?.onAuthError) {
      window.electronAPI.imap.onAuthError(() => {
        console.warn('[App] IMAP auth failed — flagging for re-authentication');
        useEmailStore.getState().handleDisconnection?.();
        useEmailStore.setState({ needsReauth: true });
      });
    }
    // The server stopped encrypting a STARTTLS account mid-session (CASA M-5),
    // or now presents a certificate the account does not trust (CASA 4.1.2):
    // reconnects stopped. Show what to change — NOT the re-auth prompt, the
    // password was never sent or rejected.
    if (window.electronAPI?.imap?.onSecurityError) {
      window.electronAPI.imap.onSecurityError((message, code) => {
        connectionLog.warn(code === 'CERTIFICATE_UNTRUSTED'
          ? 'IMAP server presented a certificate the account does not trust'
          : 'IMAP server would not encrypt a STARTTLS account');
        useEmailStore.getState().handleDisconnection?.();
        useEmailStore.setState({ connectionSecurityIssue: message, connectionSecurityCode: code ?? 'STARTTLS_UNAVAILABLE' });
      });
    }

    // The background first-email split: main's scheduler nominates threads
    // (per account); the job re-checks and splits the ones that qualify.
    startFirstSplitJob();
    // Handle contact enrichment batches pushed from the main-process
    // scheduler — runs LLM calls serially in the renderer.
    installEnrichmentBatchListener();
    // Provider restore is handled by the hydrated, onboarding-aware effect
    // above. The user's profile can be pushed independently of AI activation.
    try {
      const raw = localStorage.getItem('sarvinbox-settings');
      const userEmail = raw ? JSON.parse(raw).profileEmail : '';
      if (userEmail) void window.electronAPI?.agent?.setConfig({ userEmail } as any).catch(() => {});
    } catch { /* unreadable profile does not interrupt setup */ }

    // Set up AI bridge listener for extension backend
    // When extensions in main process need AI, they send requests here
    if (window.electronAPI?.extensions?.onAICompleteRequest) {
      window.electronAPI.extensions.onAICompleteRequest(async (request) => {
        aiBridgeLog.info(`received an AI completion request ${request.requestId}`);
        try {
          const result = await makeAICompletion({
            systemPrompt: request.systemPrompt,
            userPrompt: request.userPrompt,
            maxTokens: request.maxTokens,
          });
          window.electronAPI.extensions.sendAICompleteResponse({
            requestId: request.requestId,
            success: true,
            result,
          });
        } catch (error) {
          aiBridgeLog.error(`AI completion failed for request ${request.requestId}`, errorDiagnostic(error));
          window.electronAPI.extensions.sendAICompleteResponse({
            requestId: request.requestId,
            success: false,
            error: (error as Error).message,
          });
        }
      });
    }

    return () => {
      // Cleanup listeners
      if (window.electronAPI?.imap?.removeDisconnectedListener) {
        window.electronAPI.imap.removeDisconnectedListener();
      }
      if (window.electronAPI?.imap?.removeReconnectedListener) {
        window.electronAPI.imap.removeReconnectedListener();
      }
      if (window.electronAPI?.imap?.removeReconnectingListener) {
        window.electronAPI.imap.removeReconnectingListener();
      }
      window.electronAPI?.imap?.removeSecurityErrorListener?.();
      if (window.electronAPI?.imap?.removeAuthErrorListener) {
        window.electronAPI.imap.removeAuthErrorListener();
      }
      if (window.electronAPI?.extensions?.removeAICompleteListener) {
        window.electronAPI.extensions.removeAICompleteListener();
      }
      removeFirstSplitJob();
    };
  }, []); // Run only once on mount

  // Check connection and sync on window focus / visibility change / Cmd+R.
  //
  // Reconnect-attempt gating policy:
  //   1. navigator.onLine === false           → skip + queue a pending
  //      check that fires when the OS sends an "online" event.
  //   2. Online but just transitioned (focus / visibility / online)
  //      → wait NETWORK_SETTLE_MS so DNS has time to come up. We've
  //      seen ENOTFOUND on oauth2.googleapis.com when reconnects
  //      fire immediately after a Wi-Fi reattach or wake-from-sleep
  //      — the OS reports onLine=true before resolver is ready, and
  //      the backend then burns through its 5-attempt reconnect cap.
  //   3. After settle, do a lightweight reachability probe before
  //      poking the backend. If the probe fails we re-queue and try
  //      again on the next online/focus event.
  useEffect(() => {
    let lastCheckTime = 0;
    let pendingCheck: ReturnType<typeof setTimeout> | null = null;
    let pendingWhenOnline = false;
    const MIN_CHECK_INTERVAL = 30_000; // Debounce: at most once per 30s
    const NETWORK_SETTLE_MS = 2000;    // Let DNS / route table settle

    const probeNetwork = async (): Promise<boolean> => {
      // Cheap reachability probe — no-cors HEAD against a 204 endpoint.
      // Aborts at 3s. Used to verify DNS+route actually works before
      // we ask the backend to reconnect.
      try {
        const ctrl = new AbortController();
        const tmo = setTimeout(() => ctrl.abort(), 3000);
        await fetch('https://www.google.com/generate_204', {
          method: 'HEAD',
          mode: 'no-cors',
          cache: 'no-store',
          signal: ctrl.signal,
        });
        clearTimeout(tmo);
        return true;
      } catch {
        return false;
      }
    };

    const runCheck = async (reason: string) => {
      const state = useEmailStore.getState();
      if (!state.imapConfig) return;

      // WEAK triggers (alt-tab / tab-visible): if the connection is already live
      // — connected AND IDLE running — it is proven alive, so don't fire a NOOP
      // liveness probe + sync on every focus. The probe shares (and briefly
      // breaks) the IDLE socket, and a busy-socket false-positive forces a
      // needless reconnect — a real driver of reconnect flapping. STRONG triggers
      // (network online / OS resume / screen unlock) can invalidate a socket that
      // still "looks" live, so they always run the check.
      const isWeakTrigger = reason === 'focus' || reason === 'visibility';
      if (isWeakTrigger && state.connected && state.idleActive) {
        return;
      }

      // Hard gate: OS says we're offline. Mark pending; the 'online'
      // listener fires this check when network comes back.
      if (!navigator.onLine) {
        console.log(`[App] ${reason} — but navigator.onLine=false, deferring until network returns`);
        pendingWhenOnline = true;
        state.handleDisconnection?.();
        return;
      }

      // Soft gate: probe before pulling the trigger. Catches the
      // "onLine flipped to true but DNS still cold" window.
      const reachable = await probeNetwork();
      if (!reachable) {
        console.log(`[App] ${reason} — reachability probe failed, deferring`);
        pendingWhenOnline = true;
        return;
      }

      lastCheckTime = Date.now();
      pendingWhenOnline = false;
      // Reset backend reconnect counter so we don't immediately hit
      // "Max reconnect attempts reached" from earlier failed attempts
      // that piled up while the network was down.
      try {
        await window.electronAPI?.imap?.resetAndReconnect?.();
      } catch {
        // resetAndReconnect itself does a sync — if it fails, fall
        // through to ensureConnectionAndSync which has its own retry
        // path. Either way we tried.
      }
      state.ensureConnectionAndSync();
    };

    const scheduleCheck = (reason: string) => {
      const now = Date.now();
      if (now - lastCheckTime < MIN_CHECK_INTERVAL && !pendingWhenOnline) {
        return; // debounced
      }
      if (pendingCheck) clearTimeout(pendingCheck);
      pendingCheck = setTimeout(() => {
        pendingCheck = null;
        void runCheck(reason);
      }, NETWORK_SETTLE_MS);
    };

    const handleFocus = () => {
      console.log('[App] Window focused — checking connection');
      scheduleCheck('focus');
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        console.log('[App] Tab became visible — checking connection');
        scheduleCheck('visibility');
      }
    };

    const handleOnline = () => {
      console.log('[App] Network online — re-running connection check');
      // Force the next runCheck through regardless of debounce —
      // a network transition is exactly what we've been waiting for.
      lastCheckTime = 0;
      scheduleCheck('online');
    };

    const handleOffline = () => {
      console.log('[App] Network offline — marking disconnected, pausing checks');
      pendingWhenOnline = true;
      if (pendingCheck) {
        clearTimeout(pendingCheck);
        pendingCheck = null;
      }
      useEmailStore.getState().handleDisconnection?.();
    };

    // Cmd/Ctrl+R to refresh (check connection + sync)
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'r') {
        e.preventDefault();
        console.log('[App] Manual refresh (Cmd+R) — checking connection');
        lastCheckTime = 0; // bypass debounce for manual refresh
        scheduleCheck('manual-refresh');
      }
    };

    // Electron powerMonitor → system events from the main process.
    // Catches laptop sleep/wake before any window/focus event fires.
    const handleSuspend = () => {
      console.log('[App] System suspending — pausing reconnect attempts');
      pendingWhenOnline = true;
      if (pendingCheck) {
        clearTimeout(pendingCheck);
        pendingCheck = null;
      }
      useEmailStore.getState().handleDisconnection?.();
    };

    const handleResume = () => {
      console.log('[App] System resumed — scheduling network-gated reconnect');
      // Force through debounce; network just came back.
      lastCheckTime = 0;
      scheduleCheck('resume');
    };

    const handleUnlock = () => {
      console.log('[App] Screen unlocked — scheduling network-gated reconnect');
      lastCheckTime = 0;
      scheduleCheck('unlock');
    };

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.electronAPI?.system?.onSuspend?.(handleSuspend);
    window.electronAPI?.system?.onResume?.(handleResume);
    window.electronAPI?.system?.onUnlock?.(handleUnlock);

    return () => {
      if (pendingCheck) clearTimeout(pendingCheck);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.electronAPI?.system?.removeAllListeners?.();
    };
  }, []);

  // Render content based on active section
  const renderContent = () => {
    // Follow-ups stand in for the mail list pane; the reading pane is unchanged.
    const listPane = selectedVirtualFolder === 'virtual-follow-ups' ? <FollowUpsList /> : <EmailList />;
    switch (activeSection) {
      case 'mail':
        // Outbox is a virtual view (the send-queue) — show it full-pane in the
        // mail area, keeping the folder sidebar, regardless of split mode.
        if (selectedVirtualFolder === 'virtual-outbox') {
          return (
            <>
              <Sidebar />
              <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
                <div className="flex-1 overflow-y-auto p-6">
                  <OutboxTab />
                </div>
              </div>
            </>
          );
        }
        // Different layouts based on view mode
        if (viewMode === 'no-split') {
          // No split: Show list or detail (not both)
          return (
            <>
              <Sidebar />
              <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
                {selectedEmailId ? <MailDetailWithPanels /> : listPane}
              </div>
            </>
          );
        } else if (viewMode === 'horizontal') {
          // Horizontal split: List on top, detail below
          return (
            <>
              <Sidebar />
              <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
                <div className="h-1/2 border-b border-border overflow-hidden flex flex-col">
                  {listPane}
                </div>
                <div className="h-1/2 overflow-hidden">
                  <MailDetailWithPanels />
                </div>
              </div>
            </>
          );
        } else {
          // Vertical split (default): List on left, detail on right
          return (
            <>
              <Sidebar />
              <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
                <div className="flex flex-1 min-w-0 overflow-hidden">
                  {listPane}
                  <MailDetailWithPanels />
                </div>
              </div>
            </>
          );
        }
      case 'contacts':
        return <Contacts
          onSearchMail={(query: string) => {
            useEmailStore.getState().search(query);
            setActiveSection('mail');
          }}
        />;
      case 'settings':
        return <Settings initialTab={settingsInitialTab as any} openAddAccount={openAddAccountOnMount} onAddAccountConsumed={() => setOpenAddAccountOnMount(false)} onDirtyChange={(d) => { settingsDirtyRef.current = d; }} />;
      case 'security':
        return <Security initialTab={securityInitialTab as any} tabRequestId={securityNavigationId} />;
      case 'ai-settings':
        return <AISettings
          initialTab={aiSettingsInitialTab as any}
          tabRequestId={aiSettingsNavigationId}
          onDirtyChange={(d) => { settingsDirtyRef.current = d; }}
          onNavigateToEmail={(emailId: string) => {
            requestSection('mail', () => { void useEmailStore.getState().selectEmail(emailId); });
          }}
          onNavigateToContacts={() => requestSection('contacts')}
          onNavigateToCategory={(category) => requestSection('mail', () => {
            useEmailStore.setState({ selectedEmailId: null, highlightedEmailId: null });
            void useEmailStore.getState().loadAICategoryEmails(category);
          })}
        />;
      case 'assistant':
        return null; // The persistent workspace owns the sole assistant instance.
      case 'extensions':
        return <ExtensionManager />;
      case 'calendar':
        return <Calendar initialEvent={calendarEvent} onEventOpened={event => setCalendarEvent(current => current === event ? null : current)} />;
      case 'teams':
      case 'chat':
      case 'meet':
      case 'webinar':
      case 'drive':
        return (
          <div className="flex-1 min-w-0 h-full overflow-y-auto p-6 text-muted-foreground">
            <div>
              <h2 className="text-xl font-semibold mb-2 capitalize">{activeSection}</h2>
              <p>Coming soon</p>
            </div>
          </div>
        );
      default:
        return null;
    }
  };

  return (
    <div ref={appRootRef} tabIndex={-1} className="flex h-screen overflow-hidden bg-background outline-none">
      {/* Establish the SMTP session once IMAP is connected and SMTP is
          configured, so the outbox drains (queued messages send) on startup
          instead of waiting for the next compose. Best-effort. */}
      <SmtpConnector connected={connected} smtpConfigured={smtpConfigured} />
      {/* Bind the main process to the active account on startup so the primary
          account claims its existing DB (sarvinbox.db) before any 2nd account
          is added — otherwise switching back to it would open an empty DB. */}
      <AccountActivator activeAccountId={activeAccountId} />
      {/* Tier B: periodically refresh inactive accounts' INBOX so unread badges
          and All Inboxes stay current without keeping every account live. */}
      <BackgroundSyncScheduler />

      {/* Onboarding — first-time users only (genuinely no account in the
          registry, not merely a transient null imapConfig during boot/reconnect). */}
      {showOnboarding && (aiSecretsReady ? (
        <Onboarding onComplete={() => { setOnboardingComplete(true); setOnboardingInProgress(false); }} />
      ) : (
        <div role="status" className="fixed inset-0 z-50 flex items-center justify-center bg-background text-sm text-muted-foreground">Preparing setup…</div>
      ))}

      {/* Re-auth is NO LONGER a blocking gate. When the server rejects auth
          (needsReauth), the cached mailbox stays readable and other accounts stay
          switchable; a non-blocking ReauthBanner (in the banner stack below)
          offers Reconnect / Account settings. This dialog opens ONLY on demand
          (Reconnect), and closes itself on a successful reconnect. */}
      {showReauth && <ConnectionDialog onClose={() => setShowReauth(false)} />}

      {/* SMTP setup is NO LONGER a blocking gate. An IMAP-connected account is
          fully usable without SMTP (mail queues in the Outbox), so sending is
          set up on demand: the compose/reply banner's "Set up sending" opens the
          dismissible SmtpSetup modal (mounted below, listening for the event). */}

      {/* App Sidebar - Icon Navigation */}
      <AppSidebar activeSection={activeSection} onSectionChange={requestSection} />

      {/* Main Layout */}
      <div className="flex flex-col flex-1 min-h-0 min-w-0 overflow-hidden">
        {/* Security warning — only shows if the OS keychain is unavailable and
            credentials can't be encrypted at rest (never on macOS/Windows). */}
        <SecurityStatusBanner />
        {/* A password typed this session that the vault refused to save: it
            works until the app quits, then is asked for again. */}
        <PasswordNotSavedBanner />
        {/* AI inactive banner — "Fix" jumps to AI provider settings, where a
            passing Test reactivates AI. */}
        <AIStatusBanner onFix={() => requestSection('ai-settings', () => setAiSettingsInitialTab('providers'))} />
        {/* Non-blocking account re-auth prompt (replaces the old full-screen gate). */}
        <ReauthBanner
          onReconnect={() => setShowReauth(true)}
          onFix={() => { setSettingsInitialTab('accounts'); setActiveSection('settings'); }}
        />
        {/* The server would not encrypt a STARTTLS account (CASA M-5): the
            remedy is the account's connection security, not a password. */}
        <ConnectionSecurityBanner
          onFix={() => { setSettingsInitialTab('accounts'); setActiveSection('settings'); }}
        />
        {/* The same for an account NOT on screen, from its background sync:
            otherwise it just stops receiving mail with nothing saying why. */}
        <BackgroundSecurityBanner
          onFix={() => { setSettingsInitialTab('accounts'); setActiveSection('settings'); }}
        />
        {/* An OAuth session that could not be refreshed. Separate from the
            password banner above: the remedy is the provider's sign-in, not a
            password prompt. Shown regardless of whether the OS notification
            was ever seen. */}
        <OAuthSessionBanner
          onFix={() => { setSettingsInitialTab('accounts'); setActiveSection('settings'); }}
        />
        {/* Socket up but mail sync failing — tells the user instead of showing a
            reassuring green "Live" while nothing arrives. Hidden when re-auth is
            needed (that banner takes over). */}
        <SyncTroubleBanner />
        {/* A downloaded update waiting for the next quit — restart now or be
            reminded later. Hidden while the update dialog is asking the same. */}
        <UpdateReadyBanner />
        <AssistantWorkspace
          section={activeSection}
          onOpenInbox={() => requestSection('mail')}
          onOpenAssistant={() => requestSection('assistant')}
          onFocusChange={setAssistantFocused}
          renderAssistant={({ compact, visible, onStateChange }) => <InboxAssistant
            compact={compact}
            visible={visible}
            onStateChange={onStateChange}
            defaultDraftAccountId={activeAccountId ?? undefined}
            onMailChanged={() => {
              const store = useEmailStore.getState();
              void Promise.allSettled([store.loadFolders(), store.refreshUnreadSummary()]).then(() => {
                const current = useEmailStore.getState();
                const folder = current.folders.find(value => value.id === current.selectedFolderId);
                return refreshVisibleViewForFolder(() => useEmailStore.getState(), folder?.path ?? 'INBOX');
              });
            }}
            onOpenDraft={draft => openInboxAssistantDraft(draft, useEmailStore.getState())}
            onOpenCalendarEvent={event => requestSection('calendar', () => setCalendarEvent(event))}
            onNavigateToSource={openAssistantSource}
            onReplyToSource={replyToAssistantSource}
            onCloseSourcePane={closeAssistantSource}
            sourcePane={assistantSource ? <AssistantSourcePane source={assistantSource} replyAllRequestId={assistantReplyRequestId} autoMarkRead={false} onClose={closeAssistantSource} onOpenAttachment={target => {
              if (attachmentActions.requestPreview) attachmentActions.requestPreview({ accountId: target.accountId, emailId: target.emailId,
                attachments: [{ name: target.filename }], initialIndex: 0 });
              else setAssistantAttachment({ accountId: target.accountId, emailId: target.emailId, filename: target.filename });
            }} /> : undefined}
          />}
        >
          {/* No account + on the mail view → show the empty state. Only overrides
              the mail section so Settings (and other sections) stay reachable and
              the user can add/configure there. "Add account" deep-links to
              Settings → Accounts rather than opening a popup. */}
          {shouldShowNoAccountEmptyState({ checkingConnection, onboardingComplete, hasAccounts, needsReauth, activeSection, onboardingInProgress })
            ? <NoAccountEmptyState onAddAccount={openAddAccountFlow} />
            : renderContent()}
        </AssistantWorkspace>
      </div>

      {/* Compose Email Modal */}
      {compose.isOpen && (
        <ComposeEmail
          mode={compose.mode}
          replyToEmail={compose.replyToEmail}
          draftBody={compose.draftBody}
          draft={compose.draft ?? (restoreDraft?.isInline === false ? restoreDraft : undefined)}
          onClose={() => { clearRestoreDraft(); closeCompose(); }}
        />
      )}

      {/* Keyboard Shortcuts Help Modal (? key) */}
      <ShortcutsHelpModal />

      {/* App-wide confirmation prompt — backs requestConfirm() so store-level
          guards (e.g. bulk delete) can prompt regardless of entry point. */}
      <GlobalConfirmDialog />
      {assistantAttachment && (
        <AttachmentViewer
          emailId={assistantAttachment.emailId}
          accountId={assistantAttachment.accountId}
          attachments={[{ name: assistantAttachment.filename }]}
          initialIndex={0}
          onClose={() => setAssistantAttachment(null)}
        />
      )}
      <UnscannedAttachmentWarning />
      {/* Auto-update prompt. Self-hiding: renders nothing unless the main
          process says there is something to show. */}
      <UpdateDialog />
      {/* One-time crash-report consent (CASA L-8). Self-hiding: only while main
          reports the question unanswered, and never on top of onboarding. */}
      <CrashReportConsentDialog suppressed={showOnboarding || defaultAppsPromptOpen || externalOpen} />
      <DefaultAppsStartupPrompt suppressed={showOnboarding || checkingConnection || showReauth || compose.isOpen || externalOpen} onOpenChange={setDefaultAppsPromptOpen} />
      <ExternalOpenIntents suppressed={showOnboarding || checkingConnection || showReauth} onCompose={openExternalCompose} onOpenChange={setExternalOpen} />

      {/* Set-up-sending (SMTP) modal — dismissible, opened on demand via the
          'sarvinbox:open-smtp-setup' event from the compose/reply banner. */}
      <SmtpSetup />



      {/* Undo Delete Toast — top-level so it's visible in all views */}
      <UndoDeleteToast />

      {/* Undo Send Toast — 5-second delay before actually sending */}
      <UndoSendToast />

      {/* In-app notification toasts — fallback when native OS toasts can't show
          (dev build / no notification daemon). */}
      <InAppNotification />

      {/* Cards extensions asked to show (the `ui:notify` permission) — bottom
          right, so they never collide with the mail toasts above. */}
      <ExtensionNotification />
    </div>
  );
}

/** Establishes the SMTP session (and thus drains the outbox) whenever IMAP is
 *  connected and SMTP is configured. Rendered as a child so it doesn't add a
 *  hook to App's own body. */
function SmtpConnector({ connected, smtpConfigured }: { connected: boolean; smtpConfigured: boolean }) {
  useEffect(() => {
    if (connected && smtpConfigured) {
      useEmailStore.getState().connectSmtp().catch(() => { /* lazy send will retry */ });
    }
  }, [connected, smtpConfigured]);
  return null;
}

/** Points the main process at the active account (claims its DB slot) whenever
 *  the active account changes, including on startup. */
function AccountActivator({ activeAccountId }: { activeAccountId: string | null }) {
  useEffect(() => {
    if (activeAccountId) {
      window.electronAPI?.accounts?.setActive(activeAccountId).catch(() => { /* best effort */ });
    }
  }, [activeAccountId]);
  return null;
}

/** Multi-account liveness driver. Shortly after startup (and periodically as a
 *  FALLBACK) it ensures every inactive account is connected + on IMAP IDLE (and
 *  catches up its INBOX). New mail then arrives in real time via each account's
 *  own IDLE push — this interval re-ensures liveness after a dropped socket /
 *  sleep-resume. It's cheap now that backgroundSync short-circuits when an
 *  account is already live (connected + IDLE), so it runs often enough to
 *  re-IDLE a background account promptly if the reconnect ladder ever misses a
 *  drop — instead of leaving it dark for up to 15 min. Disabled with 0/1
 *  accounts; interval cleared on unmount (no leak); the cycle is overlap-guarded. */
const BACKGROUND_SYNC_INTERVAL_MS = 2 * 60 * 1000;
function BackgroundSyncScheduler() {
  const accountCount = useEmailStore((s) => s.accounts.length);
  const runBackgroundSyncCycle = useEmailStore((s) => s.runBackgroundSyncCycle);
  useEffect(() => {
    if (accountCount <= 1) return;
    const initial = setTimeout(() => { runBackgroundSyncCycle(); }, 15_000);
    const interval = setInterval(() => { runBackgroundSyncCycle(); }, BACKGROUND_SYNC_INTERVAL_MS);
    return () => { clearTimeout(initial); clearInterval(interval); };
  }, [accountCount, runBackgroundSyncCycle]);
  return null;
}

export default App;
