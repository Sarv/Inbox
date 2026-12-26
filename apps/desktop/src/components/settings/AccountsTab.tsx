import { resolveConnectionSecurity, type ConnectionSecurity, type SecurityResolvable } from '@sarvinbox/core/connection-security';
import { Mail, Loader2, Check, X, Trash2, Send, Pencil, Plus, ChevronRight, AlertTriangle, LogIn } from 'lucide-react';
import { useState, useEffect, useEffectEvent, useRef, type ReactNode } from 'react';

import { useBackdropClose } from '../../hooks/useBackdropClose';
import { useEscapeToClose } from '../../hooks/useEscapeToClose';
import { useOAuthSignIn } from '../../hooks/useOAuthSignIn';
import { useReauthSessions } from '../../hooks/useReauthSessions';
import { useRefusedAccounts } from '../../hooks/useRefusedAccounts';
import { confirmDiscardText, holdsUnsavedText, useUnsavedText } from '../../hooks/useUnsavedText';
import { aiProvidersUsingSignIn, endUncheckedSignIn } from '../../services/ai-service';
import { useEmailStore } from '../../store/email-store';
import { accountHost, accountMailboxChangeRefusal, findAccountByEmailHost, isAccountEmailDuplicated, effectiveSmtpConfig, SERVER_FIXED_HINT } from '../../store/helpers';
import { ALL_INBOXES, isInboxView } from '../../store/inbox-scope';
import type { StoredAccount } from '../../store/types';
import { signInRefusalLabel } from '../../utils/background-security';
import { allowCertificateReview } from '../../utils/certificate-review';
import { openMailScreen, returnHomeBeforeMail } from '../../utils/open-mail-screen';
import { findReauthSession } from '../../utils/reauth-sessions';
import { savedAccountSecurity } from '../../utils/saved-account-security';
import { AddAccountModal } from '../AddAccountModal';
import { ConnectionSecuritySelect } from '../ConnectionSecuritySelect';
import { GmailPrivacyNotice, openInboxPrivacyPolicy } from '../GmailPrivacyNotice';
import { SmtpConfigForm } from '../SmtpConfigForm';
import { Tooltip } from '../Tooltip';
import { TrustedCertificate } from '../TrustedCertificate';
import { VaultPasswordField } from '../VaultPasswordField';

import { receivingStatus, sendingStatus, STATUS_CARD, STATUS_TEXT } from './account-status';
import { AccountOptions } from './AccountOptions';
import { OAUTH_PROVIDER_LABELS, RemovalAccessNote } from './AccountRemovalNotes';
import { AccountsToAdd } from './AccountsToAdd';
import { AliasEditor } from './AliasEditor';
import { ProfileSection } from './ProfileSection';
import { RemovalImpactNote } from './RemovalImpactNote';
import { SenderNameField } from './SenderNameField';
import type { SettingsTabProps } from './types';
import { useRemovalImpact } from './useRemovalImpact';
import { useSignInEndingNotices } from './useSignInEndingNotices';

// Providers whose purpose is 'email' or 'both' — i.e. the ones this tab lists.
// 'sarv' belongs here: its session authenticates the Sarv mailbox over
// IMAP/SMTP as well as the AI features, and it is the account whose expiry
// the sign-in-required state is most often reporting.
type EmailOAuthProviderId = 'gmail' | 'microsoft' | 'yahoo' | 'sarv';

/** A form without a word on whether it was changed: anything typed in it counts while it is open. */
function UnsavedForm({ children }: { children: ReactNode }) {
  const [isTyped, setIsTyped] = useState(false);
  useUnsavedText(isTyped);
  return <div onInput={() => setIsTyped(true)}>{children}</div>;
}

export function AccountsTab({ settings, updateSetting, openAddAccount, addAgainId, onAddAccountConsumed, onAccountAdded, onAddAccountCancelled }: SettingsTabProps & {
  openAddAccount?: boolean;
  /** With `openAddAccount`: the account the app lost that is added again. */
  addAgainId?: string;
  onAddAccountConsumed?: () => void;
  /** An add that was started on another page (`openAddAccount`) succeeded. */
  onAccountAdded?: () => void;
  /** Its form was closed without that. */
  onAddAccountCancelled?: () => void;
}) {
  // IMAP Account settings
  const { connected, imapConfig, connect, addAccount, disconnect, connectionStatus, reconnect, syncTrouble, smtpConfigured, smtpConfig, smtpConnected, smtpError, connectSmtp, accounts, activeAccountId, selectAccount, removeAccountById, removeSmtp, updateAccount, showOutbox, deletingAccountIds, accountActionError } = useEmailStore();
  const [showSmtpForm, setShowSmtpForm] = useState(false);
  const [showAddAccount, setShowAddAccount] = useState(false);
  // The account the open wizard is filled in for, when it is one the app lost.
  const [addingAgain, setAddingAgain] = useState<StoredAccount | undefined>(undefined);
  // The open wizard was asked for on another page, which it goes back to.
  const [addStartedElsewhere, setAddStartedElsewhere] = useState(false);
  const [showRemoveConfirm, setShowRemoveConfirm] = useState(false);
  // An account was removed but its provider did not confirm the revocation, or
  // main could not read the account list, so its sign-in is still active.
  const signInNotices = useSignInEndingNotices((signIn) => endUncheckedSignIn(signIn.provider, signIn.email));
  const [showSmtpRemoveConfirm, setShowSmtpRemoveConfirm] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  // Which account the popup is showing. Kept separate from activeAccountId so the
  // popup renders the CLICKED account immediately, even while selectAccount's
  // async switch (which updates imapConfig/connected) is still in flight —
  // otherwise it briefly shows the previously-active account.
  const [detailsAccountId, setDetailsAccountId] = useState<string | null>(null);
  // The account a switch is under way to, and the one whose sending is being checked.
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [checkingSendingOf, setCheckingSendingOf] = useState<string | null>(null);

  // Auto-open the add-account wizard when navigated here with that intent (the
  // sidebar switcher / mailbox empty state route through Settings → Accounts so
  // every "Add account" entry behaves identically).
  useEffect(() => {
    if (openAddAccount) {
      setAddingAgain(useEmailStore.getState().accountsToAdd?.find((row) => row.id === addAgainId));
      setShowAddAccount(true);
      setAddStartedElsewhere(true);
      onAddAccountConsumed?.();
    }
  }, [openAddAccount, addAgainId, onAddAccountConsumed]);

  // Inspecting an account here opens its details popup, which switches the
  // active account so the popup shows live status and the SMTP form edits the
  // right account. But that must NOT change which mailbox the HOMEPAGE shows:
  // remember the account active when this tab opened and restore it on leave,
  // so "check another account's connection" never hijacks your home mailbox.
  // (Switching is instant via adopt, so the restore is seamless.) Once: a click
  // that leaves for a message in another account restores it first, and then
  // decides which account is on screen (utils/open-mail-screen.ts).
  // All Inboxes is restored too: a switch closes it, and so does the removal of
  // the account it was opened over.
  const homeRef = useRef<string | null>(null);
  const isHomeAllInboxes = useRef(false);
  const accountsAtFirst = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const atFirst = useEmailStore.getState();
    homeRef.current = atFirst.activeAccountId;
    isHomeAllInboxes.current = atFirst.selectedVirtualFolder === ALL_INBOXES;
    accountsAtFirst.current = new Set(atFirst.accounts.map((a) => a.id));
    const returnHome = () => {
      const s = useEmailStore.getState();
      const to = homeRef.current;
      homeRef.current = null;
      const switched = to && s.activeAccountId !== to && s.accounts.some((a) => a.id === to) ? s.selectAccount(to) : undefined;
      const reopens = isHomeAllInboxes.current;
      isHomeAllInboxes.current = false;
      if (!reopens || (!switched && s.selectedVirtualFolder === ALL_INBOXES)) return switched;
      return Promise.resolve(switched).then(() => {
        // Not over a folder or a search the user opened meanwhile, and not for
        // one account, whose list of folders has no All Inboxes.
        const now = useEmailStore.getState();
        if (now.accounts.length > 1 && isInboxView(now) && !now.searchQuery && !now.viewingAICategory) now.selectUnifiedInbox();
      });
    };
    const forget = returnHomeBeforeMail(returnHome);
    return () => { forget(); void returnHome(); };
  }, []);
  // An account just added was not merely looked at: Mail shows it from now on, or
  // All Inboxes as before. Going back to the old one would take both off the screen.
  // Closed without an account, the form goes back to its page as well.
  const [addEnded, setAddEnded] = useState<'added' | 'cancelled' | null>(null);
  const handleAccountAdded = () => {
    homeRef.current = useEmailStore.getState().activeAccountId;
    if (addStartedElsewhere) setAddEnded('added');
  };
  // Once the form is off the screen: what was typed in it is in use, not unsaved.
  const reportAddEnded = useEffectEvent((how: 'added' | 'cancelled') => { if (how === 'added') onAccountAdded?.(); else onAddAccountCancelled?.(); });
  useEffect(() => {
    if (!addEnded || showAddAccount) return;
    setAddEnded(null);
    reportAddEnded(addEnded);
  }, [addEnded, showAddAccount]);
  const closeAddAccount = () => {
    // Closed while its sending did not work yet: the account is there all the same.
    const active = useEmailStore.getState().activeAccountId;
    if (active && !accountsAtFirst.current.has(active)) homeRef.current = active;
    if (addStartedElsewhere) setAddEnded((how) => how ?? 'cancelled');
    setShowAddAccount(false);
    setAddStartedElsewhere(false);
    setAddingAgain(undefined);
  };
  const [imapForm, setImapForm] = useState<{ host: string; port: string; username: string; password: string; security: ConnectionSecurity }>({
    host: '',
    port: '993',
    username: '',
    password: '',
    security: 'ssl',
  });
  const [imapLoading, setImapLoading] = useState(false);
  const [imapError, setImapError] = useState('');
  // Something in the IMAP form is the user's own and not saved yet. Until it is
  // saved or dropped, nothing refills the form or swaps it for another one: a
  // failed try or a dropped connection used to throw away what was typed.
  const [imapTyped, setImapTyped] = useState(false);
  useUnsavedText(imapTyped);
  const typeImap = (change: Partial<typeof imapForm>) => { setImapTyped(true); setImapForm((prev) => ({ ...prev, ...change })); };
  // Which opening of the account window a connect was started from. One that
  // ends after the window closed or moved to another account reports nothing there.
  const detailsVisit = useRef(0);
  const [imapSuccess, setImapSuccess] = useState(false);
  // Inline "edit IMAP" form on the active account's card — updates the password
  // (and port) and reconnects, persisting the new secret to the vault.
  const [showImapEdit, setShowImapEdit] = useState(false);
  // Goes up each time the form is asked for by "Enter the current password":
  // the field for it, drawn anew, then takes the focus. 0: it does not.
  const [passwordAskedFor, setPasswordAskedFor] = useState(0);

  const handleSaveImap = async () => {
    if (!imapConfig) return;
    setImapError('');
    // The account being edited (the form is only open on the active one). It
    // keeps its mailbox: another server or user is refused here, before anything
    // is sent (main refuses it too), and the connect runs as THIS account's id.
    const editing = accounts.find((a) => a.id === activeAccountId);
    const config = {
      ...imapConfig,
      ...(imapForm.host.trim() ? { host: imapForm.host.trim() } : {}),
      port: parseInt(imapForm.port) || imapConfig.port || 993,
      security: imapForm.security,
      secure: imapForm.security === 'ssl',
      ...(imapForm.password ? { password: imapForm.password } : {}),
    };
    const refusal = accountMailboxChangeRefusal(editing, config);
    if (refusal || !editing) {
      setImapError(refusal ?? 'Choose the account to edit first.');
      return;
    }
    const visit = detailsVisit.current;
    setImapLoading(true);
    try {
      // The user asked to reconnect: this connect may ask (in main) about an
      // untrusted certificate — armed for the account id the connect runs as.
      allowCertificateReview(editing.id, 'imap');
      await connect(config, { accountId: editing.id });
      if (visit === detailsVisit.current) leaveImapEdit();
    } catch (err) {
      if (visit === detailsVisit.current) setImapError((err as Error).message || 'Failed to update IMAP');
    } finally {
      if (visit === detailsVisit.current) setImapLoading(false);
    }
  };
  // Open the form with the account's saved settings, and close it dropping
  // whatever was typed and any error it showed.
  const openImapEdit = (config: SecurityResolvable & { host?: string; port?: number }) => {
    setImapError('');
    setImapTyped(false);
    setImapForm((prev) => ({ ...prev, host: String(config.host || ''), port: String(config.port || 993), password: '', security: resolveConnectionSecurity(config) }));
    setShowImapEdit(true);
  };
  const enterCurrentPassword = (config: Parameters<typeof openImapEdit>[0]) => {
    if (!showImapEdit) openImapEdit(config);
    setPasswordAskedFor((times) => times + 1);
  };
  const leaveImapEdit = () => {
    setShowImapEdit(false);
    setPasswordAskedFor(0);
    setImapTyped(false);
    setImapError('');
    setImapForm((prev) => ({ ...prev, password: '' }));
  };
  // Reconnect with the saved settings: the same action as the status bar's.
  const [reconnecting, setReconnecting] = useState(false);
  const [reconnectFailure, setReconnectFailure] = useState('');
  const handleReconnect = async () => {
    const visit = detailsVisit.current;
    setReconnectFailure('');
    setReconnecting(true);
    await reconnect();
    if (visit !== detailsVisit.current) return;
    setReconnecting(false);
    const now = useEmailStore.getState();
    // A refused password has its own words and its own way out in this window.
    if (!now.connected && !now.needsReauth) setReconnectFailure(now.connectionSecurityIssue ?? 'Could not connect to the mail server. The app keeps trying in the background.');
  };
  const [oauthProviders, setOauthProviders] = useState<Array<{ id: EmailOAuthProviderId; label: string }>>([]);
  // Sign-in state lives in the shared hook: a flow the user abandoned by
  // closing the browser tab never settles, so the spinner needs a way out that
  // does not depend on the flow answering. `cancel` is that way out.
  const { pending: oauthLoading, start: startOAuthSignIn, cancel: cancelOAuthSignIn } = useOAuthSignIn();
  // Accounts the main process says need an interactive sign-in. Without this
  // the list happily reported "Connected" for an account whose refresh token
  // was dead — the state the user had come here to check.
  const reauthSessions = useReauthSessions();
  // Accounts whose server refused the saved sign-in: 'Password rejected', or
  // 'Sign in again' for one that signs in through the browser.
  const refusedAccounts = useRefusedAccounts();
  // A saved-but-not-connected account (e.g. a wrong port refuses the socket, so
  // `connected` is false). Surfacing it lets the user fix the port + reconnect
  // instead of the panel reading "No account connected" and forcing a re-setup.
  const [savedAccount, setSavedAccount] = useState<any | null>(null);

  // Load OAuth provider list — scoped to email-purpose providers only, and to
  // those this build can sign in with: a button that cannot work helps nobody.
  // Sarv (llm-purpose) lives in the AI Providers settings tab.
  useEffect(() => {
    (async () => {
      try {
        const res = await window.electronAPI.oauth.listProviders();
        if (res.success && res.data) {
          setOauthProviders(
            res.data
              .filter((p) => p.configured && (p.purpose === 'email' || p.purpose === 'both'))
              .map((p) => ({ id: p.id as EmailOAuthProviderId, label: p.label })),
          );
        }
      } catch {
        // no-op
      }
    })();
  }, []);

  const handleOAuthSignIn = async (providerId: EmailOAuthProviderId) => {
    setImapError('');
    try {
      const res = await startOAuthSignIn(providerId);
      // null = the attempt was cancelled or superseded. Reporting an error for
      // a flow the user deliberately abandoned would be noise over whatever
      // they did next.
      if (res === null) return;
      if (!res.success || !res.data) {
        throw new Error(res.error || 'Sign-in failed');
      }
      const { email, imap } = res.data;
      if (!imap) {
        throw new Error(`${providerId} returned no IMAP config`);
      }
      // Kick off IMAP connect using OAuth — main process will inject the token.
      const config = {
        host: imap.host,
        port: imap.port,
        secure: imap.secure,
        username: email,
        password: '',
        authMethod: 'oauth2',
        oauthProvider: providerId,
      };
      // A new address is a new account: the add flow (main's sign-in proof, its
      // own database) — a plain connect would fill whichever mailbox is open
      // and leave an account main never registered. Signing in again to an
      // account already here reconnects it, with the token main just saved.
      // Read the store NOW, not the render this handler closed over: the
      // browser sign-in can take minutes, and meanwhile the account shown may
      // have become (or stopped being) the open one — or the switch to it was
      // refused.
      const { accounts: current, activeAccountId: open, runBackgroundSyncCycle } = useEmailStore.getState();
      const existing = findAccountByEmailHost(current, email, imap.host);
      if (!existing) await addAccount(config);
      // The open account: reconnect its mailbox (imap:connect fills it).
      else if (existing.id === open) await connect(config, { accountId: existing.id });
      // Another account: imap:connect would refuse it (it fills only the open
      // account, connect-owner.ts), so its own background connection takes the
      // saved token — kicked now rather than at the next cycle. Switching to it
      // here instead would move the mailbox on screen, and a switch main
      // refuses would leave the sign-in reported as failed.
      else void runBackgroundSyncCycle();
      setImapSuccess(true);
      setTimeout(() => setImapSuccess(false), 3000);
    } catch (err) {
      setImapError((err as Error).message || 'OAuth sign-in failed');
    }
  };

  // Load IMAP config into form when available
  useEffect(() => {
    if (imapConfig && !imapTyped && !showImapEdit) {
      setImapForm({
        host: imapConfig.host || 'imap.gmail.com',
        port: String(imapConfig.port || 993),
        username: imapConfig.username || '',
        password: imapConfig.password || '',
        security: resolveConnectionSecurity(imapConfig),
      });
    }
  }, [imapConfig, imapTyped, showImapEdit]);

  // When there's no live connection, pull the encrypted saved account (main
  // process) so a disconnected account stays visible and editable rather than
  // vanishing. Only read while there is no connection: the live panel shows
  // otherwise, unless something typed here is not saved yet.
  useEffect(() => {
    if (connected) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await window.electronAPI.imap.getSavedConfig();
        if (!cancelled) setSavedAccount(res?.success && res.data ? res.data : null);
      } catch {
        if (!cancelled) setSavedAccount(null);
      }
    })();
    return () => { cancelled = true; };
  }, [connected]);

  // Seed the editable form from the saved account (so the port can be fixed).
  useEffect(() => {
    if (savedAccount && !imapTyped && !showImapEdit) {
      setImapForm({
        host: savedAccount.host || '',
        port: String(savedAccount.port || 993),
        username: savedAccount.username || '',
        password: savedAccount.password || '',
        security: savedAccountSecurity(savedAccount, imapConfig),
      });
    }
    // imapConfig only fills in a choice an older saved file lacks; re-seeding
    // on its every change would overwrite what the user is typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedAccount, imapTyped, showImapEdit]);

  // Reconnect the saved account with the (possibly corrected) port. Spreads the
  // saved config so OAuth accounts keep authMethod/oauthProvider and the main
  // process refreshes their token.
  const handleReconnectSaved = async () => {
    if (!savedAccount) return;
    const visit = detailsVisit.current;
    setImapError('');
    setImapLoading(true);
    setImapSuccess(false);
    try {
      // The account being reconnected (the form is only shown for the active
      // one): it keeps its mailbox, and the connect runs as its id.
      const editing = accounts.find((a) => a.id === activeAccountId);
      const config = {
        ...savedAccount,
        ...(imapForm.host.trim() ? { host: imapForm.host.trim() } : {}),
        port: parseInt(imapForm.port) || savedAccount.port,
        security: imapForm.security,
        secure: imapForm.security === 'ssl',
        ...(imapForm.password ? { password: imapForm.password } : {}),
      };
      const refusal = accountMailboxChangeRefusal(editing, config);
      if (refusal || !editing) throw new Error(refusal ?? 'Choose the account to reconnect first.');
      // The user asked to reconnect: this connect may ask (in main) about an
      // untrusted certificate — armed for the account id the connect runs as.
      if (savedAccount.authMethod !== 'oauth2') allowCertificateReview(editing.id, 'imap');
      await connect(config, { accountId: editing.id });
      if (visit !== detailsVisit.current) return;
      leaveImapEdit();
      setImapSuccess(true);
      setTimeout(() => setImapSuccess(false), 3000);
    } catch (err) {
      if (visit === detailsVisit.current) setImapError((err as Error).message || 'Failed to reconnect');
    } finally {
      if (visit === detailsVisit.current) setImapLoading(false);
    }
  };

  // "Check sending": ask the outgoing server now, with the saved settings. How
  // it ended is in the store (smtpConnected / smtpError), read by the status line.
  const handleCheckSending = async () => {
    if (!activeAccountId) return;
    setCheckingSendingOf(activeAccountId);
    // The user asked for this connect: it may ask (in main) about an untrusted
    // certificate. Never for a browser sign-in, which has none to approve.
    if (!dIsOAuth) allowCertificateReview(activeAccountId, 'smtp');
    await connectSmtp().catch(() => { /* the status line says why */ });
    setCheckingSendingOf(null);
  };

  const handleImapDisconnect = async () => {
    // Remove the account the popup is showing (falls back to the active one).
    const targetId = detailsAccountId || activeAccountId;
    const target = accounts.find((a) => a.id === targetId);
    try {
      // OAuth sign-out (local token delete + revocation at the provider) happens
      // in main as part of accounts:remove, for whichever account is removed.
      if (targetId) {
        const revocation = await removeAccountById(targetId);
        // Google and Sarv are the providers that revoke. If it didn't happen,
        // the grant may still be live there, so the user is told; and so they
        // are when main could not check whether another mailbox uses it.
        const provider = target?.imapConfig?.oauthProvider;
        if (target && provider) signInNotices.report({ email: target.email, provider }, revocation);
      } else await disconnect();
      setImapForm({ host: 'imap.gmail.com', port: '993', username: '', password: '', security: 'ssl' });
    } catch (err) {
      setImapError((err as Error).message || 'Failed to disconnect');
    }
  };

  // What the removal deletes, counted while its confirmation is open.
  const removalAccountId = showRemoveConfirm ? detailsAccountId || activeAccountId : null;
  const removalImpact = useRemovalImpact(removalAccountId);

  // From that confirmation to the Outbox, to see (or send) what would be lost.
  const openOutbox = () => {
    setShowRemoveConfirm(false);
    // Only once the way there is clear: it asks first when text here is not saved.
    openMailScreen(() => { setDetailsOpen(false); showOutbox(); });
  };

  // Disambiguate the same address connected via different providers (sarv vs
  // gmail IMAP): show the IMAP host when an email appears more than once. Shared
  // helpers (store/helpers) — single source, consistent with everywhere else.
  const isDupEmail = (a: (typeof accounts)[number]) => isAccountEmailDuplicated(accounts, a.email);
  const hostOf = (a: (typeof accounts)[number]) => accountHost(a);

  // Open the details popup for an account. Switching (selectAccount) makes it
  // active so the popup shows live status and the SMTP form edits the right
  // account. The popup renders from detailsAccountId, so it shows the clicked
  // account immediately even before the async switch lands.
  const openDetails = (id: string) => {
    setDetailsAccountId(id);
    if (id !== activeAccountId) {
      setOpeningId(id);
      void Promise.resolve(selectAccount(id)).catch(() => { /* shown as not opened */ })
        .finally(() => setOpeningId((opening) => (opening === id ? null : opening)));
    }
    leaveDetailForms();
    setDetailsOpen(true);
  };
  const closeDetails = async () => {
    const visit = detailsVisit.current;
    if (holdsUnsavedText() && !(await confirmDiscardText())) return;
    if (visit !== detailsVisit.current) return;
    setDetailsOpen(false);
    leaveDetailForms();
  };
  // An edit, its error and its spinner belong to the account they were made for.
  const leaveDetailForms = () => {
    detailsVisit.current++;
    leaveImapEdit();
    setImapLoading(false);
    setReconnecting(false);
    setReconnectFailure('');
    setShowSmtpForm(false);
  };

  // A click beside the account window closes it, unless a form in it is open
  // with something to lose; Escape and its Close button ask then. Escape
  // closes the window on top first.
  const detailsBackdrop = useBackdropClose(() => { if (!holdsUnsavedText() && !showSmtpForm) void closeDetails(); });
  const removeBackdrop = useBackdropClose(() => setShowRemoveConfirm(false));
  const smtpRemoveBackdrop = useBackdropClose(() => setShowSmtpRemoveConfirm(false));
  useEscapeToClose(showRemoveConfirm, () => setShowRemoveConfirm(false));
  useEscapeToClose(showSmtpRemoveConfirm, () => setShowSmtpRemoveConfirm(false));
  useEscapeToClose(detailsOpen && !showRemoveConfirm && !showSmtpRemoveConfirm && !showAddAccount, () => void closeDetails());

  // The account the popup is showing, and whether we have its LIVE (active +
  // connected) state yet. Until the switch lands we render its stored config.
  // ONE decision about whether an account needs an interactive sign-in, used by
  // the row, the detail popup and (via the same hook) the banner — so they can
  // never disagree, which is exactly what went wrong before: the banner said the
  // session had expired while this list still read "Connected".
  const reauthFor = (account: { email?: string | null; imapConfig?: { oauthProvider?: string | null } | null } | null | undefined) =>
    (account ? findReauthSession(reauthSessions, { provider: account.imapConfig?.oauthProvider ?? null, email: account.email ?? null }) : undefined);

  const detailAccount = accounts.find((a) => a.id === detailsAccountId) || null;
  const detailIsActive = !!detailAccount && detailAccount.id === activeAccountId;
  const detailLive = detailIsActive && connected && !!imapConfig;
  const detailReauth = reauthFor(detailAccount);
  const detailRefusal = detailReauth ? null : signInRefusalLabel(refusedAccounts.get(detailsAccountId ?? ''));
  const dImap: any = detailLive ? imapConfig : detailAccount?.imapConfig ?? null;
  // Show the EFFECTIVE sending config: OAuth accounts always resolve to their
  // provider's SMTP (smtp.gmail.com), never a stale/crossed stored password
  // config — this is what fixes the "Gmail account shows smtp.sarv.com" display.
  const dSmtpConfig = detailLive
    ? (smtpConfigured ? smtpConfig : null)
    : effectiveSmtpConfig(detailAccount);
  const dSmtpConfigured = detailLive ? smtpConfigured : !!dSmtpConfig;

  // How the shown account signs in. OAuth accounts have no editable IMAP/SMTP
  // credentials (host/port/token are provider-managed), so we hide the edit
  // affordances and label the sign-in method instead.
  const dOauthProvider: string | undefined = dImap?.oauthProvider;
  const dIsOAuth = dImap?.authMethod === 'oauth2' || !!dOauthProvider;
  const dOauthLabel = dOauthProvider ? (OAUTH_PROVIDER_LABELS[dOauthProvider] ?? 'OAuth') : 'OAuth';
  const receiving = receivingStatus({
    active: detailIsActive, opening: openingId === detailsAccountId, connected, connectionStatus, syncTrouble,
    refusal: detailReauth ? 'Sign-in required' : detailRefusal,
  });
  const sending = sendingStatus({
    active: detailIsActive, opening: openingId === detailsAccountId, checking: checkingSendingOf === detailsAccountId, connected: smtpConnected, error: smtpError,
  });
  const receivingCard = STATUS_CARD[receiving.tone];
  // `connected` alone outlasts a drop: main is trying again behind it.
  const isReceiving = connected && connectionStatus === 'connected';
  const sendingCard = STATUS_CARD[dSmtpConfigured ? sending.tone : 'busy'];

  // The account's own details: they need no connection, so they are there without one too.
  const accountOwnDetails = detailAccount && (
    <div className="border-t border-border pt-6 space-y-6">
      {/* The name in From, and send-as aliases. */}
      <SenderNameField
        key={detailAccount.id}
        address={detailAccount.email}
        name={detailAccount.name}
        fullName={settings.profileName}
        onChange={(name) => updateAccount(detailAccount.id, { name })}
      />
      <AliasEditor
        accountEmail={detailAccount.email}
        identities={detailAccount.identities}
        onChange={(identities) => updateAccount(detailAccount.id, { identities })}
      />
      <AccountOptions account={detailAccount} accounts={accounts} onChange={(changes) => updateAccount(detailAccount.id, changes)} />
    </div>
  );
  const authBadge = dIsOAuth ? `Signed in with ${dOauthLabel}` : 'Password sign-in';

  return (
    <div className="w-full min-w-0 space-y-6">
      {/* Every layer over the window in here carries `!m-0`: `space-y-6` gives
          a fixed one its margin too, which left a bright strip above it. */}
      {/* Top action: add another mailbox via the 3-step wizard */}
      <div className="flex items-center justify-between">
        <h2 className="text-base font-semibold">Accounts</h2>
        <div className="flex items-center gap-4">
          <button type="button" onClick={openInboxPrivacyPolicy} className="text-sm text-primary underline underline-offset-2 hover:text-primary/80">
            Privacy policy
          </button>
          <button
            onClick={() => setShowAddAccount(true)}
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded-md hover:bg-primary/90 transition-colors"
          >
            <Plus className="h-4 w-4" /> Add account
          </button>
        </div>
      </div>
      {showAddAccount && (
        <AddAccountModal
          onClose={closeAddAccount}
          onAdded={handleAccountAdded}
          again={addingAgain}
        />
      )}
      {signInNotices.notices}
      <AccountsToAdd onAddAgain={(account) => { setAddingAgain(account); setShowAddAccount(true); }} />

      {/* Remove-account confirmation — destructive, so confirm first and spell
          out that sending (SMTP) + locally cached mail go with it. */}
      {showRemoveConfirm && (
        <div className="fixed inset-0 !m-0 z-[210] flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" {...removeBackdrop}>
          <div className="w-full max-w-sm rounded-lg border border-border bg-background p-6 shadow-xl">
            <h2 className="text-lg font-semibold mb-2">Remove account?</h2>
            <p className="text-sm text-muted-foreground mb-3">
              This removes <span className="font-medium text-foreground">{detailAccount?.email || imapConfig?.username}</span> from Sarv Inbox, with its settings and the copy of its mail on this computer. The mail on its server stays. You can add the account again at any time.
            </p>
            {removalAccountId && <RemovalImpactNote impact={removalImpact} onOpenOutbox={openOutbox} />}
            <RemovalAccessNote
              oauthProvider={dIsOAuth ? (dOauthProvider ?? 'oauth') : undefined}
              powersAI={!!dOauthProvider && !!detailAccount?.email && aiProvidersUsingSignIn(dOauthProvider, detailAccount.email).length > 0}
            />
            <div className="flex items-center justify-end gap-2">
              <button onClick={() => setShowRemoveConfirm(false)} className="px-3 py-1.5 text-sm rounded-md border border-border hover:bg-muted/50">Cancel</button>
              <button
                onClick={() => { setShowRemoveConfirm(false); setDetailsOpen(false); handleImapDisconnect(); }}
                disabled={deletingAccountIds.includes(detailsAccountId || activeAccountId || '') || (!!removalAccountId && removalImpact === 'counting')}
                className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-destructive text-white rounded-md hover:bg-destructive/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Trash2 className="h-4 w-4" /> Remove
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Remove-SMTP confirmation — destructive, so confirm first. */}
      {showSmtpRemoveConfirm && (
        <div className="fixed inset-0 !m-0 z-[210] flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" {...smtpRemoveBackdrop}>
          <div className="w-full max-w-sm rounded-lg border border-border bg-background p-6 shadow-xl">
            <h2 className="text-lg font-semibold mb-2">Remove sending (SMTP)?</h2>
            <p className="text-sm text-muted-foreground mb-5">
              <span className="font-medium text-foreground">{detailAccount?.email}</span> will keep receiving mail, but you won't be able to send until you set up SMTP again. Any outgoing messages wait in the Outbox.
            </p>
            <div className="flex items-center justify-end gap-2">
              <button onClick={() => setShowSmtpRemoveConfirm(false)} className="px-3 py-1.5 text-sm rounded-md border border-border hover:bg-muted/50">Cancel</button>
              <button
                onClick={() => { setShowSmtpRemoveConfirm(false); removeSmtp(); }}
                className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-destructive text-white rounded-md hover:bg-destructive/90 transition-colors"
              >
                <Trash2 className="h-4 w-4" /> Remove
              </button>
            </div>
          </div>
        </div>
      )}

      {accounts.length === 0 ? (
        /* No accounts yet — provider sign-in; manual entry via "+ Add account" */
        <div className="space-y-4 border-b border-border pb-6">
          <div className="flex items-center gap-3 p-4 bg-muted/50 border border-border rounded-lg max-w-md">
            <div className="p-2 bg-muted rounded-full">
              <Mail className="h-5 w-5 text-muted-foreground" />
            </div>
            <div>
              <div className="font-medium">No account connected</div>
              <div className="text-sm text-muted-foreground">{oauthProviders.length > 0 ? 'Sign in with your provider, or use "Add account".' : 'Use "Add account" to connect one.'}</div>
            </div>
          </div>
          <div className="space-y-2 max-w-md">
            {oauthProviders.map((p) => (
              <div key={p.id} className="space-y-2">
                <button
                  onClick={() => handleOAuthSignIn(p.id)}
                  // Deliberately NOT disabled while a flow is pending: closing the
                  // browser tab never settles the flow, so a button that waits for
                  // it would sit on "Opening…" for the full five-minute timeout.
                  className="w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-background border border-input rounded-md hover:bg-accent disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  {oauthLoading === p.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mail className="h-4 w-4" />}
                  <span className="text-sm font-medium">
                    {oauthLoading === p.id ? `Opening ${p.label}…` : `Sign in with ${p.label}`}
                  </span>
                </button>
                {p.id === 'gmail' && <GmailPrivacyNotice />}
              </div>
            ))}
            {oauthLoading !== null && (
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>Finish signing in in your browser.</span>
                <button
                  onClick={cancelOAuthSignIn}
                  className="px-2 py-1 rounded-md hover:bg-accent hover:text-foreground transition-colors"
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
          {imapError && (
            <div className="max-w-md flex items-center gap-2 p-3 bg-destructive/10 border border-destructive/20 rounded-md text-sm text-destructive">
              <X className="h-4 w-4 flex-shrink-0" />
              {imapError}
            </div>
          )}
          {imapSuccess && (
            <div className="max-w-md flex items-center gap-2 p-3 bg-green-500/10 border border-green-500/20 rounded-md text-sm text-green-600">
              <Check className="h-4 w-4 flex-shrink-0" />
              Successfully connected!
            </div>
          )}
        </div>
      ) : (
        /* Connected accounts — click one to open its details popup. */
        <div className="border-b border-border pb-6">
          <div className="w-full min-w-0 space-y-1">
            {accounts.map((a) => {
              // Highlight ONLY the account whose details popup is currently open
              // — never the "active" account. Opening Settings shows no selection,
              // and closing the popup clears it.
              const isOpen = detailsOpen && a.id === detailsAccountId;
              // While a removal is in flight the row shows "Deleting…" and is
              // disabled — the teardown can block for the op timeout on a wedged
              // connection, and clicking a half-removed account is what looked
              // like "still connected, then it vanishes".
              const isDeleting = deletingAccountIds.includes(a.id);
              const removeError = accountActionError?.id === a.id ? accountActionError.message : null;
              // A dead refresh token does not close the connection, so nothing
              // else in this row would tell the user the account is broken.
              const needsSignIn = !isDeleting && !!reauthFor(a);
              const signInRefusal = isDeleting || needsSignIn ? null : signInRefusalLabel(refusedAccounts.get(a.id));
              return (
                <button
                  key={a.id}
                  onClick={() => { if (!isDeleting) openDetails(a.id); }}
                  disabled={isDeleting}
                  aria-busy={isDeleting}
                  className={`w-full flex items-center gap-2 px-2.5 py-2 rounded-md text-left transition-colors ${isOpen ? 'bg-primary/10 text-primary' : 'hover:bg-muted/60'} disabled:opacity-60 disabled:cursor-not-allowed`}
                >
                  <span
                    className="h-6 w-6 rounded-full flex items-center justify-center text-xs font-semibold shrink-0 text-white"
                    style={{ backgroundColor: a.color ?? '#2563eb' }}
                  >
                    {(a.email?.[0] || '?').toUpperCase()}
                  </span>
                  <span className="flex-1 min-w-0">
                    <span className="block truncate text-sm">{a.email}</span>
                    {isDeleting ? (
                      <span className="block truncate text-[11px] text-muted-foreground">Deleting…</span>
                    ) : removeError ? (
                      <span className="block truncate text-[11px] text-destructive">{removeError}</span>
                    ) : needsSignIn ? (
                      <span className="block truncate text-[11px] text-destructive">Sign-in required</span>
                    ) : signInRefusal ? (
                      <span className="block truncate text-[11px] text-destructive">{signInRefusal}</span>
                    ) : isDupEmail(a) && (
                      <span className="block truncate text-[11px] text-muted-foreground">{hostOf(a)}</span>
                    )}
                  </span>
                  {isDeleting ? (
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" />
                  ) : (
                    <>
                      {needsSignIn && <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" aria-label="Sign-in required" />}
                      {signInRefusal && <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" aria-label={signInRefusal} />}
                      <ChevronRight className={`h-4 w-4 shrink-0 ${isOpen ? 'text-primary' : 'text-muted-foreground'}`} />
                    </>
                  )}
                </button>
              );
            })}
            <button
              onClick={() => setShowAddAccount(true)}
              className="w-full flex items-center gap-2 px-2.5 py-2 rounded-md text-sm text-primary hover:bg-muted/60 text-left"
            >
              <Plus className="h-4 w-4" /> Add account
            </button>
          </div>
        </div>
      )}

      {/* Account details popup — IMAP + SMTP side by side; widens when the SMTP
          edit form is open so everything fits without a page scroll. */}
      {detailsOpen && (
        <div className="fixed inset-0 !m-0 z-[200] flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" {...detailsBackdrop}>
          <div
            className={`w-full ${showSmtpForm ? 'max-w-5xl' : 'max-w-3xl'} rounded-lg border border-border bg-background p-6 shadow-xl max-h-[85vh] overflow-y-auto transition-[max-width] duration-200`}
          >
            <div className="flex items-center justify-between mb-5">
              <h2 className="text-lg font-semibold truncate">{detailAccount?.email || 'Account'}</h2>
              <button type="button" onClick={() => void closeDetails()} aria-label="Close" className="p-1 rounded hover:bg-muted/60 text-muted-foreground hover:text-foreground">
                <X className="h-4 w-4" />
              </button>
            </div>

            {detailIsActive && (!connected || imapTyped) && !showImapEdit && !showSmtpForm && savedAccount && savedAccount.username === detailAccount?.email ? (
              /* Active account currently disconnected — fix port + reconnect.
                 Gated on the saved config MATCHING the viewed account so the
                 legacy single-account savedAccount can't render another
                 account's host/username here. Never in place of a form that is
                 open below, and it stays while something typed here is unsaved. */
              <div className="space-y-6">
              <div className="space-y-4 max-w-md">
                <div className="flex items-center gap-3 p-4 bg-yellow-500/10 border border-yellow-500/20 rounded-lg">
                  <div className="p-2 bg-yellow-500/20 rounded-full"><Mail className="h-5 w-5 text-yellow-600 dark:text-yellow-400" /></div>
                  <div className="flex-1 min-w-0">
                    <div className="font-medium text-yellow-700 dark:text-yellow-400">
                      {isReceiving ? 'Connected with the saved settings' : receiving.label}
                    </div>
                    <div className="text-sm text-muted-foreground truncate">{savedAccount.username}</div>
                  </div>
                  <button onClick={() => setShowRemoveConfirm(true)} className="flex items-center gap-2 px-3 py-1.5 text-sm text-destructive hover:bg-destructive/10 rounded-md transition-colors">
                    <Trash2 className="h-4 w-4" /> Remove
                  </button>
                </div>
                <div className="grid grid-cols-3 gap-3">
                  <div className="col-span-2">
                    <label className="block text-sm font-medium mb-1">IMAP server</label>
                    {/* The account keeps its server: another one is another account. */}
                    <input
                      type="text"
                      value={imapForm.host}
                      readOnly
                      aria-label="IMAP server"
                      className="w-full px-3 py-2 bg-muted/40 text-muted-foreground border border-input rounded-md cursor-not-allowed focus:outline-none"
                    />
                    <p className="mt-1 text-xs text-muted-foreground">{SERVER_FIXED_HINT}</p>
                  </div>
                  <div>
                    <label className="block text-sm font-medium mb-1">Port</label>
                    <input
                      type="number"
                      value={imapForm.port}
                      onChange={(e) => typeImap({ port: e.target.value })}
                      placeholder="993"
                      className="w-full px-3 py-2 bg-background border border-input rounded-md focus:outline-none focus:ring-2 focus:ring-ring"
                    />
                  </div>
                </div>
                <ConnectionSecuritySelect
                  server="imap"
                  host={imapForm.host}
                  port={imapForm.port}
                  value={imapForm.security}
                  onChange={(security, port) => typeImap({ security, port })}
                  className="w-full px-3 py-2 bg-background border border-input rounded-md focus:outline-none focus:ring-2 focus:ring-ring"
                />
                <VaultPasswordField
                  accountId={detailsAccountId}
                  kind="imap"
                  value={imapForm.password}
                  onChange={(password) => typeImap({ password })}
                  label="Password"
                  firstTimeHint="Enter a new password if it changed or expired; leave blank to reuse the saved one."
                />
                <p className="text-xs text-muted-foreground">Wrong port or a changed password are the usual causes of a refused connection — fix here and reconnect.</p>
                {imapError && (
                  <div className="flex items-center gap-2 p-3 bg-destructive/10 border border-destructive/20 rounded-md text-sm text-destructive">
                    <X className="h-4 w-4 flex-shrink-0" /> {imapError}
                  </div>
                )}
                <button
                  onClick={handleReconnectSaved}
                  disabled={imapLoading}
                  className="flex items-center justify-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  {imapLoading ? <><Loader2 className="h-4 w-4 animate-spin" /> Reconnecting…</> : 'Reconnect'}
                </button>
              </div>
              {accountOwnDetails}
              </div>
            ) : dImap ? (
              /* Details for the CLICKED account (dImap/dSmtp*). Config shows
                 immediately from the registry; live status + editing light up
                 once the switch to this account lands (detailLive). */
              <div className="space-y-6">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6 items-start">
                {/* IMAP (Incoming) */}
                <div className="space-y-3">
                  <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wider">IMAP (Incoming)</h3>
                  <div className={`flex items-center gap-3 p-4 border rounded-lg ${receivingCard.card}`}>
                    <div className={`p-2 rounded-full ${receivingCard.circle}`}><Mail className={`h-5 w-5 ${receivingCard.icon}`} /></div>
                    <div className="flex-1 min-w-0">
                      <div className="font-medium truncate">{dImap.username}</div>
                      <div className="text-xs text-muted-foreground truncate">{authBadge}</div>
                    </div>
                    <div className="shrink-0 flex items-center gap-1">
                      {/* OAuth accounts have provider-managed credentials — nothing to edit. */}
                      {!dIsOAuth && (
                        <Tooltip content="Edit incoming (IMAP port / security / password)" delayMs={40}>
                          <button
                            onClick={() => { if (showImapEdit) leaveImapEdit(); else openImapEdit(dImap); }}
                            disabled={!detailIsActive}
                            aria-label="Edit incoming (IMAP)"
                            className="p-1.5 text-primary hover:bg-primary/10 rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            <Pencil className="h-4 w-4" />
                          </button>
                        </Tooltip>
                      )}
                      <Tooltip content="Remove account" delayMs={40}>
                        <button
                          onClick={() => setShowRemoveConfirm(true)}
                          aria-label="Remove account"
                          className="p-1.5 text-destructive hover:bg-destructive/10 rounded-md transition-colors"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </Tooltip>
                    </div>
                  </div>
                  {showImapEdit && detailIsActive && (
                    <div className="space-y-3 p-3 border border-border rounded-lg bg-muted/20">
                      <div className="grid grid-cols-3 gap-3">
                        <div className="col-span-2">
                          <label className="block text-sm font-medium mb-1">IMAP server</label>
                          {/* The account keeps its server: another one is another account. */}
                          <input
                            type="text"
                            value={imapForm.host}
                            readOnly
                            aria-label="IMAP server"
                            className="w-full px-3 py-2 bg-muted/40 text-muted-foreground border border-input rounded-md cursor-not-allowed focus:outline-none"
                          />
                          <p className="mt-1 text-xs text-muted-foreground">{SERVER_FIXED_HINT}</p>
                        </div>
                        <div>
                          <label className="block text-sm font-medium mb-1">Port</label>
                          <input
                            type="number"
                            value={imapForm.port}
                            onChange={(e) => typeImap({ port: e.target.value })}
                            placeholder="993"
                            className="w-full px-3 py-2 bg-background border border-input rounded-md focus:outline-none focus:ring-2 focus:ring-ring"
                          />
                        </div>
                      </div>
                      <ConnectionSecuritySelect
                        server="imap"
                        host={imapForm.host}
                        port={imapForm.port}
                        value={imapForm.security}
                        onChange={(security, port) => typeImap({ security, port })}
                        className="w-full px-3 py-2 bg-background border border-input rounded-md focus:outline-none focus:ring-2 focus:ring-ring"
                      />
                      <VaultPasswordField
                        key={passwordAskedFor}
                        autoFocus={passwordAskedFor > 0}
                        accountId={detailsAccountId}
                        kind="imap"
                        value={imapForm.password}
                        onChange={(password) => typeImap({ password })}
                        label="New password"
                        firstTimeHint="Enter your mailbox (IMAP) password."
                      />
                      {imapError && (
                        <div className="flex items-center gap-2 p-2 bg-destructive/10 border border-destructive/20 rounded-md text-xs text-destructive">
                          <X className="h-4 w-4 flex-shrink-0" /> {imapError}
                        </div>
                      )}
                      <div className="flex items-center gap-2">
                        <button
                          onClick={handleSaveImap}
                          disabled={imapLoading}
                          className="flex items-center gap-2 px-3 py-1.5 text-sm bg-primary text-primary-foreground rounded-md hover:bg-primary/90 disabled:opacity-50"
                        >
                          {imapLoading ? <><Loader2 className="h-4 w-4 animate-spin" /> Saving…</> : 'Save & reconnect'}
                        </button>
                        <button onClick={leaveImapEdit} className="px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground hover:bg-accent rounded-md">Cancel</button>
                      </div>
                    </div>
                  )}
                  <div className="grid gap-1">
                    <div className="flex items-center justify-between py-1">
                      <span className="text-sm text-muted-foreground">IMAP Server</span>
                      <span className="text-sm font-medium">{dImap.host}:{dImap.port}</span>
                    </div>
                    <div className="flex items-center justify-between py-1">
                      <span className="text-sm text-muted-foreground">Status</span>
                      <span className={`text-sm font-medium ${STATUS_TEXT[receiving.tone]}`}>{receiving.label}</span>
                    </div>
                    {/* The way back whenever the account is not connected: it uses
                        the saved settings, whatever the form above holds. */}
                    {detailIsActive && !isReceiving && !detailReauth && (
                      <button
                        type="button"
                        onClick={() => void handleReconnect()}
                        disabled={reconnecting}
                        className="justify-self-start flex items-center gap-2 text-sm text-primary underline underline-offset-2 hover:text-primary/80 disabled:opacity-50 disabled:no-underline"
                      >
                        {reconnecting ? <><Loader2 className="h-3.5 w-3.5 animate-spin" /> Reconnecting…</> : 'Reconnect'}
                      </button>
                    )}
                    {reconnectFailure && detailIsActive && !isReceiving && <p role="alert" className="text-xs text-destructive">{reconnectFailure}</p>}
                    {detailRefusal && detailIsActive && (
                      <button
                        type="button"
                        onClick={() => {
                          if (dIsOAuth) void handleOAuthSignIn(dOauthProvider as EmailOAuthProviderId);
                          else enterCurrentPassword(dImap);
                        }}
                        className="justify-self-start text-sm text-primary underline underline-offset-2 hover:text-primary/80"
                      >
                        {dIsOAuth ? 'Sign in through the browser' : 'Enter the current password'}
                      </button>
                    )}
                  </div>
                  {/* The certificate approved for this server, if any (never for OAuth). */}
                  {!dIsOAuth && detailAccount && (
                    <TrustedCertificate accountId={detailAccount.id} kind="imap" host={String(dImap.host || '')} port={Number(dImap.port) || undefined} />
                  )}
                  {detailReauth && (
                    <div className="flex items-start gap-2 p-3 bg-destructive/10 border border-destructive/20 rounded-md">
                      <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0 text-destructive" />
                      <div className="flex-1 min-w-0 space-y-2">
                        <p className="text-xs text-destructive">
                          The saved sign-in for this account ended. New mail will not arrive until you sign in again.
                        </p>
                        <div className="flex items-center gap-2">
                          <button
                            onClick={() => handleOAuthSignIn(detailReauth.provider as EmailOAuthProviderId)}
                            className="flex items-center gap-2 px-3 py-1.5 text-xs font-medium bg-primary text-primary-foreground rounded-md hover:bg-primary/90 transition-colors"
                          >
                            {oauthLoading === detailReauth.provider
                              ? <><Loader2 className="h-3.5 w-3.5 animate-spin" /> Opening…</>
                              : <><LogIn className="h-3.5 w-3.5" /> Sign in again</>}
                          </button>
                          {oauthLoading !== null && (
                            <button
                              onClick={cancelOAuthSignIn}
                              className="px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground hover:bg-accent rounded-md transition-colors"
                            >
                              Cancel
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {/* SMTP (Sending) */}
                <div className="space-y-3">
                  <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wider">SMTP (Sending)</h3>
                  <div className={`flex items-center gap-3 p-4 rounded-lg border ${sendingCard.card}`}>
                    <div className={`p-2 rounded-full ${sendingCard.circle}`}>
                      <Send className={`h-5 w-5 ${sendingCard.icon}`} />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="font-medium truncate">{dSmtpConfig?.from || dSmtpConfig?.username || dImap.username || ''}</div>
                      {dIsOAuth ? (
                        <div className="text-xs text-muted-foreground truncate">{authBadge}</div>
                      ) : !dSmtpConfigured && (
                        <div className="text-sm text-muted-foreground">Outgoing mail stays queued until you set this up.</div>
                      )}
                    </div>
                    <div className="shrink-0 flex items-center gap-1">
                      {showSmtpForm ? (
                        <button
                          onClick={() => setShowSmtpForm(false)}
                          className="px-2.5 py-1.5 text-sm text-muted-foreground hover:text-foreground hover:bg-accent rounded-md transition-colors"
                        >
                          Cancel
                        </button>
                      ) : dSmtpConfigured ? (
                        <>
                          {/* OAuth sending is provider-managed — nothing to edit. */}
                          {!dIsOAuth && (
                            <Tooltip content="Edit sending (SMTP)" delayMs={40}>
                              <button
                                onClick={() => setShowSmtpForm(true)}
                                disabled={!detailIsActive}
                                aria-label="Edit sending (SMTP)"
                                className="p-1.5 text-primary hover:bg-primary/10 rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                              >
                                <Pencil className="h-4 w-4" />
                              </button>
                            </Tooltip>
                          )}
                          {/* OAuth sending is provider-managed and inseparable from
                              the account — there's no standalone SMTP credential to
                              drop, so hide Remove too (removing the account covers it). */}
                          {!dIsOAuth && (
                            <Tooltip content="Remove sending (SMTP)" delayMs={40}>
                              <button
                                onClick={() => setShowSmtpRemoveConfirm(true)}
                                disabled={!detailIsActive}
                                aria-label="Remove sending (SMTP)"
                                className="p-1.5 text-destructive hover:bg-destructive/10 rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                              >
                                <Trash2 className="h-4 w-4" />
                              </button>
                            </Tooltip>
                          )}
                        </>
                      ) : (
                        <button
                          onClick={() => setShowSmtpForm(true)}
                          disabled={!detailIsActive}
                          title={detailIsActive ? '' : 'Switching to this account…'}
                          className="px-3 py-1.5 text-sm text-primary hover:bg-primary/10 rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          Set up
                        </button>
                      )}
                    </div>
                  </div>
                  {dSmtpConfigured && !showSmtpForm && (
                    <div className="grid gap-1">
                      <div className="flex items-center justify-between py-1">
                        <span className="text-sm text-muted-foreground">SMTP Server</span>
                        <span className="text-sm font-medium">{dSmtpConfig?.host}:{dSmtpConfig?.port}</span>
                      </div>
                      <div className="flex items-center justify-between py-1">
                        <span className="text-sm text-muted-foreground">Status</span>
                        <span className={`text-sm font-medium ${STATUS_TEXT[sending.tone]}`}>{sending.label}</span>
                      </div>
                      {sending.label === 'Cannot send' && <p className="text-xs text-destructive">{smtpError}</p>}
                      {detailIsActive && (
                        <button
                          type="button"
                          onClick={() => void handleCheckSending()}
                          disabled={checkingSendingOf !== null}
                          className="justify-self-start text-sm text-primary underline underline-offset-2 hover:text-primary/80 disabled:opacity-50"
                        >
                          Check sending
                        </button>
                      )}
                    </div>
                  )}
                  {dSmtpConfigured && !showSmtpForm && !dIsOAuth && detailAccount && dSmtpConfig && (
                    <TrustedCertificate accountId={detailAccount.id} kind="smtp" host={String(dSmtpConfig.host || '')} port={Number(dSmtpConfig.port) || undefined} />
                  )}
                  {/* Gate on detailIsActive (stable), NOT detailLive — otherwise a
                      transient connection flicker (connected→reconnecting) would
                      unmount the form mid-entry and wipe what you typed. */}
                  {showSmtpForm && detailIsActive && (
                    <UnsavedForm>
                      <SmtpConfigForm onVerified={() => setShowSmtpForm(false)} submitLabel="Verify & Save" />
                    </UnsavedForm>
                  )}
                </div>
              </div>
              {accountOwnDetails}
              </div>
            ) : (
              <div className="flex items-center gap-2 text-sm text-muted-foreground p-4">
                <Loader2 className="h-4 w-4 animate-spin" /> Connecting…
              </div>
            )}
          </div>
        </div>
      )}

      <ProfileSection settings={settings} updateSetting={updateSetting} account={accounts.find((a) => a.id === activeAccountId)} />
    </div>
  );
}
