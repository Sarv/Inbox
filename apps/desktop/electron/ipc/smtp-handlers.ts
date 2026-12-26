/**
 * SMTP IPC Handlers
 *
 * Handles SMTP connection and email sending operations.
 */

import * as fs from 'fs';
import * as path from 'path';

import { extractEmailAddress, failureCause, folderLogLabel, generateMessageId, isTooLargeError, leastMessageBytes, tooLargeMessage, oauthFailureForLog, SMTPClient, emailContentHash, resolveStandardFolder, providerAutoSavesSentCopy, isAuthTokenError, withFolderSelected, messageIdForLog, messageIdKey, parseAddresses, resolveConnectionSecurity, sameConnectionSettings, outgoingPartProblem, errorDiagnostic, FAILURE_CODES, refreshCountsForFolders, SEND_NOT_SENT_MESSAGE, UNSENDABLE_PART_MESSAGE, UserFacingError, type SMTPConfig, type SendEmailOptions, type SendHooks, type SendQueue, createLogger, accountLogLabel, effectiveSmtpConfig, getEventBus, createEvent } from '@sarvinbox/core';
import { PGP_ENCRYPTED_PLACEHOLDER, PGP_FAILURE_MESSAGE } from '@sarvinbox/core/pgp';
import { UPSERT_BODY_SQL, bodyLengthFromParam, relocateBodyForInsert, writeImageLinks, writeThreadKey } from '@sarvinbox/storage-node';
import { ipcMain, dialog } from 'electron';

import { readRegistryAccounts, readSenderName, registryAccountEmail } from '../services/accounts-registry';
import { ensureAccountRuntime } from '../services/accounts-runtime';
import { seedAttachmentCache } from '../services/attachment-cache';
import { recordResponseDelivered } from '../services/calendar-response-delivery';
import { applyCertificatePin, requestingWindow, withCertificateApproval, type CertificateTrustRequest } from '../services/certificate-trust';
import { activeConnectOwnerId, connectOwner, resolveConnectOwner } from '../services/connect-owner';
import { CalendarInvitationValidationError, getLocalCalendarInvitationService } from '../services/local-calendar-invitations';
import { oauthSignInLogLabel } from '../services/oauth-log-label';
import { getAccessTokenForMailHost } from '../services/oauth-service';
import { drainOutbox, drainOutboxForAccount, notifyOutboxChanged } from '../services/outbox-service';
import { NO_SENDING_ACCOUNT_MESSAGE, OUTBOX_ACCOUNT_REQUIRED_MESSAGE, OUTBOX_ACCOUNT_UNAVAILABLE_MESSAGE, outboxOwnerForSend, requireOutboxQueueFor } from '../services/outbox-target';
import { confirmOutgoingFilesWithDialog, OutgoingAttachmentGuard } from '../services/outgoing-attachments';
import { lockedSigningKeyFor } from '../services/pgp-failure';
import { getPgpKeyring, sendTransformFor } from '../services/pgp-service';
import { pokeReadModel } from '../services/read-model-poke';
import { narrowSavedTransport, ownerVaultIds, resolveVaultPassword, vaultIdCandidates, vaultRefusalMessage, withSavedPassword, type VaultPasswordFound } from '../services/vault-credentials';
import { getSmtpClient, setSmtpClient, getMainWindow, getStorage, getSyncEngine, getStorageFor, getSmtpClientFor, setSmtpClientFor, getSyncEngineFor, getCurrentAccountId, getAccountIdForStorage } from '../shared';
import { accountFormFailureAnswer, ipcFailure, ipcFailureAnswer, logIpcFailure, publicErrorMessage, publicFailure } from '../utils/ipc-failure';
import { looksOffline } from '../utils/looks-offline';

// Static import (not require()): the bundled main.js has no on-disk services
// file, so a runtime require() throws "Cannot find module".
import { draftAttachmentColumns } from './draft-attachments';
import { deleteDraft, deleteDraftsForThread, settleUnsentMessage } from './draft-handlers';
import { recordFollowUpForSend } from './follow-up-handlers';

const logger = createLogger('smtp-handlers');

const MIME_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.json': 'application/json',
  '.xml': 'application/xml',
};

function getMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

/**
 * A password-auth SMTP config with its password filled in from the vault, and
 * the certificate this account approved for its sending server (or none).
 * The renderer never holds stored passwords, so a saved account's config
 * arrives without one; main injects it — but only for the host it was saved
 * for, and no more loosely than it was saved for (vault-credentials.ts), since
 * the config comes from the renderer. `saved` is the vault hit, for
 * `narrowSavedTransport` once the connection works.
 *
 * Whose: only the saved password or sign-in of `ownerId`, the account whose
 * sending slot this connect fills, and only when the config names that
 * account's own mailbox — never another configured account's, whatever id or
 * address the window names (CASA 3.1.4, connect-owner.ts). An OAuth config is
 * checked here, before any token is read; the caller then mints the token.
 *
 * A config that already carries a password (the user just typed it) keeps it;
 * OAuth gets no password and no pin. Every config leaves with exactly main's
 * pin, looked up for `pinAccountId` (the id the connect named, where the
 * approval stored it; a pin names a server certificate, not a sign-in) — the
 * one SMTP entry point for both connect handlers.
 *
 * A refusal is a `UserFacingError`: its sentence (written by connect-owner /
 * vault-credentials for the person at the form, naming only the servers the
 * account was set up with) is what the window shows. A plain Error here would
 * reach it as the handler's generic fallback, and the user would never learn
 * to re-enter the password (CASA 6.2.1 conversion).
 */
export async function withVaultSmtpPassword(
  config: SMTPConfig,
  ownerId: string | null,
  pinAccountId: string | undefined,
): Promise<{ config: SMTPConfig; saved?: VaultPasswordFound }> {
  const pinIds = vaultIdCandidates(pinAccountId, config.username, config.host);
  if (config.authMethod === 'oauth2') {
    const own = resolveConnectOwner(ownerId, 'smtp', 'oauth', config);
    if ('refusal' in own) throw new UserFacingError(own.refusal);
    return { config: await applyCertificatePin(config, 'smtp', pinIds) };
  }
  if (config.password) return { config: await applyCertificatePin(config, 'smtp', pinIds) };
  const own = resolveConnectOwner(ownerId, 'smtp', 'password', config);
  if ('refusal' in own) throw new UserFacingError(own.refusal);
  const vaulted = await resolveVaultPassword(ownerVaultIds(own.owner), 'smtp', config.host);
  if (vaulted.status !== 'found') {
    throw new UserFacingError(vaultRefusalMessage('smtp', config.host, vaulted) ?? `No sending password saved for ${config.host} — set up sending for this account.`);
  }
  const applied = withSavedPassword(config, 'smtp', vaulted);
  if ('refusal' in applied) throw new UserFacingError(applied.refusal);
  return { config: await applyCertificatePin(applied.config, 'smtp', pinIds), saved: vaulted };
}

/**
 * The refusal for a send from the window whose parts are not all plain
 * content (CASA 3.1.4), or null. A body or attachment that names a `path`, an
 * `href` or `raw` is an instruction to nodemailer to read a file or fetch a
 * URL and mail what it gets — never something the user typed or attached (the
 * composer sends text and base64 strings). Refused before anything is queued,
 * so nothing reaches the outbox; the log names the field, never its value.
 */
export function refuseUnsendableParts(options: unknown): { success: false; error: string } | null {
  const problem = outgoingPartProblem(options as SendEmailOptions);
  if (!problem) return null;
  logger.warn(`[SMTP] Refused a send from the window: its ${problem} is not text or a file's bytes`);
  return { success: false, error: UNSENDABLE_PART_MESSAGE };
}

/**
 * The outbox a send from the window is persisted in, and its owner: the
 * send-as account it names, else the active account — resolved strictly
 * (`requireOutboxQueueFor`). Throws when there is no such account, before
 * anything is written: the window must be able to name this outbox again to
 * commit, cancel, move or retry the row.
 */
async function sendingOutbox(options: SendEmailOptions) {
  const owner = outboxOwnerForSend(options);
  if (!owner) throw new UserFacingError(NO_SENDING_ACCOUNT_MESSAGE);
  return requireOutboxQueueFor(owner);
}

/**
 * What `smtp:commitSend` and `smtp:connectFor` answer when the sending account
 * cannot be opened. Fixed words, never the account's id, which spells its
 * owner's address (outbox-target.ts).
 */
export const SEND_ACCOUNT_UNAVAILABLE_MESSAGE = OUTBOX_ACCOUNT_UNAVAILABLE_MESSAGE;

/**
 * Connect `accountId`'s OWN sending slot with `config`: only that account's
 * saved password or sign-in is used (withVaultSmtpPassword, owner-checked —
 * CASA 3.1.4), and the client goes into that account's runtime slot. The one
 * body behind `smtp:connectFor` (settings from the window) and the outbox's
 * background connect (settings from main's own registry,
 * {@link connectSavedSendingAccount}). The runtime must already be open.
 * Throws when it cannot connect.
 */
async function connectSendingSlot(accountId: string, config: SMTPConfig): Promise<void> {
  const vaulted = await withVaultSmtpPassword(config, accountId, accountId);
  let cfg = vaulted.config;
  if (cfg.authMethod === 'oauth2') {
    if (!cfg.oauthProvider) throw new Error('authMethod=oauth2 requires oauthProvider');
    cfg = { ...cfg, accessToken: await getAccessTokenForMailHost(cfg.oauthProvider, cfg.username, 'smtp', cfg.host) };
  }
  const client = new SMTPClient();
  await client.connect(cfg);
  // Connected meanwhile by the user, with settings just changed: theirs stay.
  if (getSmtpClientFor(accountId)?.isConnected()) { await client.disconnect(); return; }
  if (vaulted.saved) await narrowSavedTransport('smtp', vaulted.saved, cfg);
  setSmtpClientFor(accountId, client);
}

/**
 * Connect a configured account's sending from MAIN's own records, for the
 * outbox: a send scheduled (or held, or retrying) must leave on time. Nothing
 * else connects the sending of an account that is not the active one after a
 * restart, or tries again for the active one after a refused sign-in. The
 * settings are the ones the account sends with (`effectiveSmtpConfig` over its
 * registry row — the same rule the window uses); the secret is that account's
 * own saved password or sign-in, exactly as `smtp:connectFor` would use it.
 * Never asks about a certificate: a refused one fails here, and the user's own
 * connect from the window can approve it.
 *
 * True once connected (or already connected); false when the account is not
 * configured, has no sending set up, or its runtime cannot be opened. Throws
 * when the registry cannot be read or the connect fails.
 */
export async function connectSavedSendingAccount(accountId: string): Promise<boolean> {
  if (getSmtpClientFor(accountId)?.isConnected()) return true;
  const config = effectiveSmtpConfig(readRegistryAccounts().find((account) => account.id === accountId));
  if (!config) return false;
  if (!(await ensureAccountRuntime(accountId))) return false;
  await connectSendingSlot(accountId, config);
  return true;
}

/** What `smtp:commitSend` answers for an id that is no longer in the outbox. */
export const SEND_NOT_IN_OUTBOX_MESSAGE = 'This message is no longer in the Outbox.';

/** What `smtp:commitSend` answers for a send that was refused for good: nothing tries it again by itself. */
export const SEND_FAILED_MESSAGE = 'The message was not sent. It is in the Outbox, where you can see why and choose Retry.';

/** What `smtp:commitSend` answers for a message the mail server got and never confirmed (core `mayHaveBeenSent`). */
export const SEND_NOT_CONFIRMED_MESSAGE = 'This message may already have been sent: the mail server got it but did not confirm it. It is in the Outbox, where you can send it again or remove it.';

/** What a meeting response (RSVP) refused before sending is stored with: the invitation changed or is not valid. */
export const CALENDAR_RESPONSE_REFUSED_MESSAGE = 'This meeting response was not sent: the invitation changed or is no longer valid. Review its latest details and respond again.';

/** What a meeting response is stored with when the invitation could not be checked at all. */
export const CALENDAR_CHECK_FAILED_MESSAGE = 'The meeting invitation could not be checked before sending.';

/**
 * The text a failed send leaves on its Outbox row (and the Outbox shows): the
 * client's own words for the refusals it words itself (not connected, no or
 * invalid recipients, an unsendable part); for a THROWN failure (the server, the
 * connection, a MIME transform) what ipc-failure's rule makes of the error — a
 * sentence our code wrote (an OpenPGP refusal), a fixed one for a recognised
 * failure, or "the server did not accept this message" with the SMTP reply code
 * (a number). Never the server's reply, which names the rejected recipient and
 * quotes whatever the server chose (CASA 6.2.1).
 */
export function outboxSendFailure(result: { error?: string; cause?: unknown }): string | undefined {
  if (result.cause === undefined) return result.error;
  const reply = (result.cause as { responseCode?: unknown } | null)?.responseCode;
  const fallback = typeof reply === 'number' && Number.isInteger(reply) && reply >= 400 && reply < 600
    ? `The server did not accept this message (reply code ${reply}).`
    : SEND_NOT_SENT_MESSAGE;
  if (isTooLargeError(result.cause)) return tooLargeMessage();
  const { message, code } = publicFailure(result.cause, fallback);
  // The Outbox tries again by itself: nothing for the user to do.
  return code === FAILURE_CODES.NETWORK_TIMEOUT ? SEND_TIMED_OUT_MESSAGE : message;
}

/** What an Outbox row says of a server that fell silent. */
export const SEND_TIMED_OUT_MESSAGE = 'The server took too long to answer.';

/** The sending connection of the account a message goes out from; null or absent while it has none. */
const sendingClientOf = ({ accountId }: SendEmailOptions) =>
  (accountId && accountId !== getCurrentAccountId() ? getSmtpClientFor(accountId) : getSmtpClient());

/** The From a message will be sent with, its account's sending connected or not. */
function fromHeaderOf(options: SendEmailOptions): string {
  const config = sendingClientOf(options)?.getConfig();
  return options.from || config?.from || config?.username || registryAccountEmail(options.accountId ?? getCurrentAccountId()) || '';
}

/** The Message-ID a message gets as it is put in the Outbox, for every attempt at it (SendQueue `newMessageId`). */
export const newOutboxMessageId = (options: SendEmailOptions): string => generateMessageId(fromHeaderOf(options));

/** What `smtp:connect` / `smtp:connectFor` answer for a failure none of the classifiers recognises. */
export const SMTP_CONNECT_FAILED_MESSAGE = 'Could not connect to the outgoing mail server.';

/**
 * Whom to ask when an ARMED SMTP connect was refused over its certificate, or
 * null for OAuth. What the dialog says about the account comes from main's own
 * records, never from this config.
 */
function smtpCertificateRequest(event: unknown, config: SMTPConfig, accountId: string | undefined): CertificateTrustRequest | null {
  if (!config || config.authMethod === 'oauth2' || !config.host) return null;
  return {
    kind: 'smtp',
    ids: vaultIdCandidates(accountId, config.username, config.host),
    host: config.host,
    port: config.port,
    security: resolveConnectionSecurity(config),
    window: requestingWindow(event),
  };
}

/**
 * Whether these are settings the user is setting up now: a password they typed,
 * or something else than the account sends with. Only then can a wrong name,
 * port or security be the reason a connect fails.
 */
function newSendingSettings(config: SMTPConfig | undefined, accountId: string | undefined): boolean {
  if (!config || config.authMethod === 'oauth2') return false;
  if (config.password) return true;
  try {
    const account = connectOwner(activeConnectOwnerId(accountId))?.account;
    return !sameConnectionSettings(account ? effectiveSmtpConfig(account) : null, config);
  } catch {
    return false; // the account list cannot be read: nothing to say about the settings
  }
}

export function registerSmtpHandlers(): void {
  // What the user attaches and sends is checked here, in main (CASA 5.2.1):
  // a program, or a file that is not the type its name says, needs the user's
  // yes in main's own dialog. One guard, so a yes given when a file was
  // attached also covers sending it.
  const outgoing = new OutgoingAttachmentGuard({ confirm: confirmOutgoingFilesWithDialog(getMainWindow) });
  const refuseAttachments = async (options: SendEmailOptions) => {
    // Larger than the server takes: said now, while the composer can come back
    // with the message, not after it was built and uploaded.
    const limit = sendingClientOf(options)?.maxMessageBytes() ?? null;
    if (limit && leastMessageBytes(options) > limit) return { success: false as const, error: tooLargeMessage(limit), code: 'attachment' as const };
    const refusal = await outgoing.vetSend(options?.attachments);
    return refusal ? { success: false as const, error: refusal, code: 'attachment' as const } : null;
  };

  /**
   * Connect to SMTP server
   */
  // Refused over the certificate (CASA 4.1.2): only a connect the user started
  // from a form (armed) asks, in main's dialog, and on approval connects once
  // more with the new pin — on the client of the account still on screen, or
  // not at all. Startup and lazy-send connects get the refusal at once.
  //
  // Settings the user changed (or another password) are tried on a client
  // of their own: mail goes on leaving with the ones that work until the new
  // ones are known to. A failure then leaves everything as it was and says so
  // (`settingsKept`). A failed try with the SAME settings speaks for the client
  // in the slot too, which is then set aside as before: its mail waits in the
  // Outbox instead of failing one message after another.
  ipcMain.handle('smtp:connect', (event, original: SMTPConfig, accountId?: string) => withCertificateApproval(async () => {
    let config = original;
    let settingsKept = false;
    try {
      const slot = getCurrentAccountId();
      const previous = getSmtpClient();
      const previousWorks = !!previous?.isConnected();
      // The window sends the password with the settings as they are, too: only
      // another one than the client works with is a new try.
      const inUse = previousWorks ? previous?.getConfig() : null;
      settingsKept = previousWorks && ((!!original?.password && original.password !== inUse?.password) || !sameConnectionSettings(inUse, original));
      // This fills the ACTIVE account's sending slot, so only the active
      // account's own saved password or sign-in is used (CASA 3.1.4).
      const vaulted = await withVaultSmtpPassword(config, activeConnectOwnerId(accountId), accountId);
      config = vaulted.config;

      // OAuth2: fetch a valid access token (refreshing if needed).
      if (config.authMethod === 'oauth2') {
        if (!config.oauthProvider) {
          throw new Error('authMethod=oauth2 requires oauthProvider');
        }
        config = {
          ...config,
          accessToken: await getAccessTokenForMailHost(config.oauthProvider, config.username, 'smtp', config.host),
        };
      }

      // Certificate checks are decided in core (resolveTlsOptions): always on,
      // and a pinned password account accepts exactly its approved certificate
      // (withVaultSmtpPassword).
      const smtpClient = new SMTPClient();
      try {
        await smtpClient.connect(config);
      } catch (error) {
        if (previousWorks && !settingsKept) await previous?.disconnect();
        throw error;
      }
      // Into the slot of the account it was made for: the user may have moved
      // to another one meanwhile, whose mail must not leave with this sign-in.
      if (slot) setSmtpClientFor(slot, smtpClient);
      else setSmtpClient(smtpClient);
      logger.info('[SMTP] Connected successfully');
      if (vaulted.saved) await narrowSavedTransport('smtp', vaulted.saved, config);
      // Now that SMTP is (re)connected, flush any sends waiting in the outbox.
      const drained = slot && slot !== getCurrentAccountId() ? drainOutboxForAccount(slot) : drainOutbox();
      drained.catch((e) => logger.warn('[SMTP] Outbox drain after connect failed:', errorDiagnostic(e)));
      return { success: true };
    } catch (error) {
      // What went wrong, said with a fixed sentence and a stable code, never
      // the server's reply (CASA 6.2.1). The security refusals keep their
      // codes, so the window still explains why mail waits in the Outbox:
      // connection security None for a remote server (PLAINTEXT_NOT_ALLOWED,
      // CASA 4.1.2), a STARTTLS server that would not encrypt
      // (STARTTLS_UNAVAILABLE, CASA M-5), an untrusted certificate
      // (CERTIFICATE_UNTRUSTED, CASA 4.1.2). A refused password reads as
      // AUTH_REFUSED, a dead network as NETWORK_UNREACHABLE, and so on.
      // A login the server refused reads AUTH_REFUSED (ipc-failure's classifier
      // knows nodemailer's EAUTH / 535), never the server's reply (CASA 6.2.1).
      // Settings typed in a form also hear which of them to check.
      const extra = settingsKept ? { settingsKept } : undefined;
      if (!newSendingSettings(original, accountId)) return ipcFailure('smtp:connect', error, SMTP_CONNECT_FAILED_MESSAGE, extra);
      logIpcFailure('smtp:connect', error);
      return accountFormFailureAnswer(error, SMTP_CONNECT_FAILED_MESSAGE, looksOffline(), extra);
    }
  }, () => smtpCertificateRequest(event, original, accountId), { sameTarget: () => getCurrentAccountId() }));

  /**
   * Disconnect from SMTP server
   */
  ipcMain.handle('smtp:disconnect', async () => {
    try {
      const smtpClient = getSmtpClient();
      if (smtpClient) {
        await smtpClient.disconnect();
      }
      return { success: true };
    } catch (error) {
      return ipcFailure('smtp:disconnect', error, 'Could not disconnect from the outgoing mail server.');
    }
  });

  // Connect a SPECIFIC account's SMTP on demand (multi-account send-as). The
  // renderer supplies the target account's SMTPConfig (main doesn't store it).
  // Idempotent: no-op if that account's client is already connected.
  ipcMain.handle('smtp:connectFor', (event, accountId: string, config: SMTPConfig) => withCertificateApproval(async () => {
    try {
      if (!accountId || !config) return { success: false, error: 'accountId + config required' };
      if (getSmtpClientFor(accountId)?.isConnected()) return { success: true };
      // The runtime slot the client is stored in. Registry-checked: no slot
      // (and no database) for an account that is not configured — and nothing
      // connected or vault password read for it either.
      if (!(await ensureAccountRuntime(accountId))) {
        logger.warn(`[SMTP] connectFor refused: ${accountLogLabel(accountId)} is not available`);
        return { success: false, error: SEND_ACCOUNT_UNAVAILABLE_MESSAGE };
      }
      // The slot is this account's, so only its own saved password or sign-in
      // is used (CASA 3.1.4).
      await connectSendingSlot(accountId, config);
      // Flush anything queued for this account now that it can send.
      drainOutboxForAccount(accountId).catch((e) => logger.warn('[SMTP] connectFor drain failed:', errorDiagnostic(e)));
      return { success: true };
    } catch (error) {
      // As smtp:connect: a fixed sentence and code (the certificate and
      // plaintext refusals keep theirs), never the server's reply.
      return ipcFailure(`smtp:connectFor ${accountLogLabel(accountId)}`, error, SMTP_CONNECT_FAILED_MESSAGE);
    }
  }, () => (accountId ? smtpCertificateRequest(event, config, accountId) : null)));

  // A send that asks to be signed with a key still locked this session is
  // refused BEFORE it is queued, with the `locked` prompt code: the composer
  // is still open to ask for the passphrase, and the queued send would only
  // fail after the undo window. The From address is the one the send will
  // write (sendEmailFromMain → SMTPClient.sendEmail): the chosen alias, else
  // the sending account's SMTP identity — and, before that client is
  // connected (no config yet, or a failed verify), the account's address.
  const refuseLockedSend = async (options: SendEmailOptions) => {
    return (await lockedSigningKeyFor(options.pgp, fromHeaderOf(options), getPgpKeyring))
      ? { success: false as const, error: PGP_FAILURE_MESSAGE, code: 'locked' as const }
      : null;
  };

  // Persist-first undo-send: write the mail to the outbox NOW (durable), held for
  // the undo window. The renderer commits it when the window elapses, or cancels
  // it on Undo. A crash during the window can only DELAY delivery (the outbox
  // drains it on restart), never lose the mail — the old path kept it in renderer
  // memory only, so a quit within 5s destroyed the whole email.
  ipcMain.handle('smtp:sendWithUndo', async (_event, options: SendEmailOptions, undoDelayMs: number) => {
    const unsendable = refuseUnsendableParts(options);
    if (unsendable) return unsendable;
    try {
      const refused = await refuseAttachments(options);
      if (refused) return refused;
      const locked = await refuseLockedSend(options);
      if (locked) return locked;
      const { queue, accountId } = await sendingOutbox(options);
      const { id, messageId } = await queue.enqueueHeld(options, undoDelayMs);
      // Durable in the outbox: no longer a message being written.
      if (options.composer?.id) settleUnsentMessage(options.composer.id);
      notifyOutboxChanged();
      // The row id is a number in THIS account's outbox: the window names the
      // account again to commit or cancel it, whatever is active by then. Its
      // Message-ID lets the window answer the message before it has gone.
      return { success: true, id, accountId, messageId };
    } catch (error) {
      return ipcFailure('smtp:sendWithUndo', error, 'Could not send the message.');
    }
  });

  // Release a held send (the undo window ran out, or "Send now" on a scheduled
  // one) and say what became of THAT message — never a success for a send this
  // call did not reach:
  //   * sent / queued (offline, or retrying) → success;
  //   * deferred → success: the row is in the outbox, the release failed, and
  //     its hold runs out on its own, so the next drain sends it;
  //   * failed → the send was refused for good, or handed over and never
  //     confirmed (it may have been sent), and waits in the Outbox;
  //   * not in the outbox, or the account's outbox is not open → a refusal.
  ipcMain.handle('smtp:commitSend', async (_event, id: number, accountId?: string) => {
    let queue: SendQueue;
    try {
      ({ queue } = await requireOutboxQueueFor(accountId));
    } catch (error) {
      // No account named (a row id alone could be any account's), or the named
      // one cannot be opened: nothing is released.
      logger.warn(`[SMTP] commitSend refused: ${accountId ? 'the sending account is not available' : 'no account named'}`);
      return accountId
        ? { success: false, unavailable: true, error: SEND_ACCOUNT_UNAVAILABLE_MESSAGE }
        : ipcFailureAnswer(error, OUTBOX_ACCOUNT_REQUIRED_MESSAGE);
    }
    try {
      const result = await queue.commitHeld(id);
      notifyOutboxChanged();
      switch (result.outcome) {
        case 'not-found':
          return { success: false, notFound: true, error: SEND_NOT_IN_OUTBOX_MESSAGE };
        case 'failed':
          // A fixed sentence, never `result.error`: that is the server's
          // reply to the send, which can quote the rejected recipient
          // (CASA 6.2.1). The row waits in the Outbox.
          return { success: false, outcome: result.outcome, failed: 1, error: result.maybeSent ? SEND_NOT_CONFIRMED_MESSAGE : SEND_FAILED_MESSAGE };
        case 'deferred':
          return { success: true, outcome: result.outcome, deferred: true };
        case 'sent':
          // The addresses the user wrote, never the server's words about them.
          return { success: true, outcome: result.outcome, ...(result.refused?.length ? { refused: result.refused } : {}) };
        default:
          return { success: true, outcome: result.outcome };
      }
    } catch (error) {
      // The outbox could not be read, so nothing true can be said about the send.
      logger.error('[SMTP] commitSend error:', errorDiagnostic(error));
      return { success: false, error: 'The Outbox could not be read. Try again.' };
    }
  });

  /**
   * Send later: persist the mail held until a time the user picked. Same
   * durability as the undo hold — the row exists before this resolves — with
   * `sendAt` (UTC epoch SECONDS) recorded as the intent, so the Outbox can tell
   * a chosen delivery time from an undo window or a retry backoff.
   */
  ipcMain.handle('smtp:scheduleSend', async (_event, options: SendEmailOptions, sendAt: number) => {
    const unsendable = refuseUnsendableParts(options);
    if (unsendable) return unsendable;
    try {
      const refused = await refuseAttachments(options);
      if (refused) return refused;
      const locked = await refuseLockedSend(options);
      if (locked) return locked;
      const { queue, accountId } = await sendingOutbox(options);
      const { id } = await queue.scheduleSend(options, sendAt);
      if (options.composer?.id) settleUnsentMessage(options.composer.id);
      notifyOutboxChanged();
      return { success: true, id, accountId };
    } catch (error) {
      return ipcFailure('smtp:scheduleSend', error, 'Could not schedule the message.');
    }
  });

  /** Move a still-waiting scheduled send. `moved: false` = the drain has it. */
  ipcMain.handle('smtp:rescheduleSend', async (_event, id: number, sendAt: number, accountId?: string) => {
    try {
      const { queue } = await requireOutboxQueueFor(accountId);
      const moved = await queue.rescheduleSend(id, sendAt);
      notifyOutboxChanged();
      return { success: true, moved };
    } catch (error) {
      return ipcFailure('smtp:rescheduleSend', error, 'Could not change when the message is sent.', { moved: false });
    }
  });

  ipcMain.handle('smtp:cancelSend', async (_event, id: number, accountId?: string) => {
    try {
      const { queue } = await requireOutboxQueueFor(accountId);
      const cancelled = await queue.cancelHeld(id);
      notifyOutboxChanged();
      return { success: true, cancelled };
    } catch (error) {
      return ipcFailure('smtp:cancelSend', error, 'Could not cancel sending the message.', { cancelled: false });
    }
  });

  /**
   * Open file picker dialog and return selected files as base64
   */
  ipcMain.handle('dialog:pickFiles', async () => {
    try {
      const mainWindow = getMainWindow();
      const dialogOptions: Electron.OpenDialogOptions = {
        properties: ['openFile', 'multiSelections'],
        title: 'Attach Files',
      };

      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);

      if (result.canceled || result.filePaths.length === 0) {
        return { success: true, data: [] };
      }

      const picked = await Promise.all(
        result.filePaths.map(async (filePath) => ({
          filename: path.basename(filePath),
          content: await fs.promises.readFile(filePath),
        }))
      );
      // Checked before the composer ever holds them: a program, or a file
      // that is not its type, is attached only after the user says so in
      // main's dialog (one question for all of them); a Cancel leaves them out.
      const { keep } = await outgoing.vetPicked(picked);
      const files = keep.map((index) => {
        const { filename, content } = picked[index]!;
        return {
          filename,
          content: content.toString('base64'),
          contentType: getMimeType(filename),
          encoding: 'base64' as const,
          size: content.length,
        };
      });

      return { success: true, data: files };
    } catch (error) {
      // Never the error's text: a file read error quotes the file's path.
      return ipcFailure('dialog:pickFiles', error, 'Could not attach the files.');
    }
  });
}

/**
 * Core main-process send path — the send queue's send function (undo-send,
 * scheduled sends and outbox drains) and main-side callers (the agent's
 * auto-send in unified-pipeline-service).
 *
 * Does everything a user-initiated send does: SMTP submit, local Sent-folder
 * mirror row, and a background Sent sync. Returns the send queue's
 * `{ success, messageId, error, transient, failure }` shape.
 *
 * NOTE on connection state: the SMTP client is connected by the RENDERER
 * (smtp:connect) using credentials held in renderer localStorage — main has
 * no stored SMTP config to connect from on its own. When the client is
 * missing/unconnected we fail honestly instead of throwing; agent callers
 * fall back to saving a draft.
 */
/**
 * After a reply is sent, mark every PENDING reply/reply_all agent decision for
 * the replied-to THREAD as resolved ("answered"). autoDraftReply only drafts for
 * PENDING decisions, so this guarantees the AI never prepares a fresh draft for a
 * message the user has already answered — the instant the send succeeds, before
 * the Sent copy even syncs back, and regardless of how the reply was composed (AI
 * draft, manual reply, or outbox retry). This complements the renderer-side
 * dismiss guard and autoDraftReply's own not-latest / own-mail gates.
 * Idempotent + best-effort.
 */
async function markThreadRepliesAnswered(storage: any, inReplyToMessageId?: string): Promise<string | null> {
  if (!storage || !inReplyToMessageId) return null;

  // Replied-to email → its thread. Resolved BEFORE the agent-repo gate so the
  // caller still gets the threadId (for draft cleanup) even when there are no
  // agent decisions to update.
  const repliedRows = await storage.getEmailsByMessageIds([inReplyToMessageId]);
  const threadId = repliedRows?.[0]?.threadId;
  if (!threadId) return null;

  const agentRepo = storage.getRepositories?.()?.agent;
  if (agentRepo) {
    const pending = await agentRepo.getPendingDecisions();
    const replyDecisions = pending.filter(
      (d: any) => d.proposedAction === 'reply' || d.proposedAction === 'reply_all',
    );
    if (replyDecisions.length > 0) {
      // Keep only decisions whose email lives in THIS thread.
      const emails = await storage.getEmailsByIds(replyDecisions.map((d: any) => d.emailId));
      const idsInThread = new Set(
        (emails || []).filter((e: any) => e.threadId === threadId).map((e: any) => e.id),
      );
      for (const d of replyDecisions) {
        if (!idsInThread.has(d.emailId)) continue;
        // 'answered-by-send' marks this as a SYSTEM resolution (not an explicit
        // user approval) so analytics/dismiss-gates can tell them apart.
        await agentRepo.updateDecisionStatus(d.id, 'approved', 'reply', 'answered-by-send');
        logger.info(`[SMTP] Resolved pending reply-proposal ${d.id} for answered thread ${messageIdForLog(threadId)}`);
      }
    }
  }
  return threadId;
}

/**
 * Mark the message a sent reply or forward is about on its server, as other
 * mail apps do: the webmail and the phone went on showing it as not answered.
 * Every copy this account has under a server number; durable, so it is sent at
 * the next connect when there is none now.
 */
async function markOriginalOnServer(storage: any, syncEngine: any, inReplyTo: string | undefined, how: 'replied' | 'forwarded'): Promise<void> {
  if (!storage || !inReplyTo || !syncEngine?.markAnswered) return;
  for (const email of await storage.getEmailsByMessageIds([inReplyTo])) {
    const folder = email.uid > 0 ? await storage.getFolder(email.folderId) : null;
    if (folder) await syncEngine.markAnswered(folder.path, email.uid, how);
  }
}

/**
 * The body the local Sent mirror row stores. An encrypted send's plaintext
 * never reaches the DB — and so never search, snippets or AI; the Sent copy on
 * the server is encrypted to the sender too and is decrypted on view.
 */
export function sentMirrorBody(options: Pick<SendEmailOptions, 'body' | 'htmlBody' | 'pgp'>): { bodyText: string; bodyHtml: string } {
  if (options.pgp?.encrypt) return { bodyText: PGP_ENCRYPTED_PLACEHOLDER, bodyHtml: '' };
  return { bodyText: options.body || '', bodyHtml: options.htmlBody || '' };
}

/** Main-owned provenance, never accepted from the renderer's mail payload. */
export interface SendExecutionContext extends SendHooks {
  /** Who is sending; the user when nothing is said (the Outbox sends only what they wrote). */
  source?: 'user' | 'agent_auto';
}

const replyLearningTails = new WeakMap<object, Map<string, Promise<void>>>();

/** A successful human reply is engagement; a draft, retry failure or auto-send is not. */
async function recordSuccessfulUserReply(
  storage: ReturnType<typeof getStorage>, options: SendEmailOptions, sentMessageId: string, source: SendExecutionContext['source'],
): Promise<void> {
  if (source !== 'user' || !storage || !options.inReplyTo || options.inReplyTo.length > 998 || sentMessageId.length > 998) return;
  const parentKey = messageIdKey(options.inReplyTo);
  const sentKey = messageIdKey(sentMessageId);
  if (!parentKey || !sentKey) return;
  let tails = replyLearningTails.get(storage);
  if (!tails) { tails = new Map(); replyLearningTails.set(storage, tails); }
  const previous = tails.get(sentKey) ?? Promise.resolve();
  const job = previous.catch(() => {}).then(async () => {
    const rows = await storage.getEmailsByMessageIds([options.inReplyTo!]);
    const original = rows.find(email => messageIdKey(email.messageId || '') === parentKey);
    if (!original?.fromAddress) return;
    const repo = storage.getRepositories().agent;
    const actions = await repo.getActionsByEmail(original.id);
    // The queue can repeat completion after a crash. Persist the SMTP result's
    // Message-ID rather than retaining an unbounded in-memory sent-message set.
    if (actions.some(action => {
      if (action.source !== 'user' || !['reply', 'reply_all'].includes(action.actionType) || !action.actionValue) return false;
      try { return JSON.parse(action.actionValue).sentMessageId === sentKey; } catch { return false; }
    })) return;
    const recipients = new Set([...options.to, ...(options.cc ?? [])].flatMap(address => parseAddresses(address)).map(address => address.toLowerCase()));
    // Avoid another static dependency in SMTP -> pipeline -> agent -> SMTP.
    // This code runs only after initialization and successful SMTP acceptance.
    const { logUserAction } = await import('./agent-handlers');
    await logUserAction(original.id, recipients.size > 1 ? 'reply_all' : 'reply', {
      source: 'user', threadId: original.threadId, senderAddress: original.fromAddress,
      actionValue: JSON.stringify({ sentMessageId: sentKey }),
    }, storage);
  });
  tails.set(sentKey, job);
  try { await job; }
  catch (error) { logger.warn('[SMTP] Could not record successful reply engagement:', errorDiagnostic(error)); }
  finally { if (tails.get(sentKey) === job) tails.delete(sentKey); }
}

/**
 * Who a message is from: the chosen alias, else the account's own address, and
 * the name recipients see beside it, read from the account's settings. The Sent
 * copy shown here carries the same. A name that cannot be read is left out;
 * it never holds a message back.
 */
function senderOf(options: SendEmailOptions, client: SMTPClient, accountId: string | null): { address: string; name: string | null } {
  const config = client.getConfig();
  const address = extractEmailAddress(options.from || config?.from || config?.username || '');
  try {
    return { address, name: address ? readSenderName(accountId, address) : null };
  } catch (error) {
    logger.warn('[SMTP] Sending without a name in From: it could not be read:', errorDiagnostic(error));
    return { address, name: null };
  }
}

/** Drafts of sent messages that are still being removed. */
const draftsBeingRemoved = new Set<Promise<unknown>>();

/**
 * Not waited for by the send: the outbox row is marked sent only once
 * sendEmailFromMain returns, and an app that ends before that sends the
 * message again. Quitting waits a moment for it instead (sentDraftsRemoved).
 */
function removeInBackground(removal: Promise<unknown>): void {
  const run = removal
    .catch((err) => logger.warn('[SMTP] Removing the draft of a sent message failed (non-fatal):', errorDiagnostic(err)))
    .finally(() => draftsBeingRemoved.delete(run));
  draftsBeingRemoved.add(run);
}

/** Resolves once the drafts of the messages sent so far are gone, or could not be removed. */
export async function sentDraftsRemoved(): Promise<void> {
  await Promise.all(draftsBeingRemoved);
}

export async function sendEmailFromMain(
  options: SendEmailOptions,
  { source = 'user', onHandedOver }: SendExecutionContext = {},
): Promise<{ success: boolean; messageId?: string; error?: string; transient?: boolean; maybeSent?: true; failure?: string; rawMessage?: string; needsSentAppend?: boolean; refused?: string[] }> {
  // Resolve the sending account: a non-active accountId (reply from another
  // mailbox) uses that account's SMTP client + DB + sync engine; otherwise the
  // active account (unchanged behavior).
  const acctId = options.accountId;
  if (options.calendarInvitationResponse) {
    try {
      if (!acctId || options.to.length !== 1 || options.cc?.length || options.bcc?.length) throw new CalendarInvitationValidationError('Meeting responses require the original receiving account and organizer.');
      getLocalCalendarInvitationService().assertResponseDelivery({ ...options.calendarInvitationResponse, accountId: acctId,
        organizer: options.to[0]!, accountEmail: registryAccountEmail(acctId) });
    } catch (error) {
      const validation = error instanceof CalendarInvitationValidationError;
      // Stored on the outbox row and shown there: a fixed sentence, never the
      // error's text (CASA 6.2.1). A refusal written for the user (a
      // UserFacingError) reads as written.
      return { success: false, transient: !validation, failure: validation ? 'calendar-response-refused' : 'calendar-check-failed', error: publicErrorMessage(error, validation ? CALENDAR_RESPONSE_REFUSED_MESSAGE : CALENDAR_CHECK_FAILED_MESSAGE) };
    }
  }
  const scoped = !!acctId && acctId !== getCurrentAccountId();
  // Whose storage `scopedStorage` is, fixed NOW: the post-send draft cleanup
  // runs after the network round-trip, and an account switch in between must
  // not re-point it at whichever account became active meanwhile.
  const sendingAccountId = scoped ? acctId! : getCurrentAccountId();
  const smtpClient = scoped ? getSmtpClientFor(acctId!) : getSmtpClient();
  const scopedStorage = scoped ? getStorageFor(acctId!) : getStorage();
  const scopedSyncEngine = scoped ? getSyncEngineFor(acctId!) : getSyncEngine();
  if (!smtpClient) {
    // No client yet — the renderer connects it lazily. Transient so the outbox
    // holds the send and retries once connected.
    return { success: false, error: 'SMTP client not initialized', transient: true, failure: 'not-initialized' };
  }
  if (!smtpClient.isConnected()) {
    return { success: false, error: 'Not connected to SMTP server. Please check connection settings.', transient: true, failure: 'not-connected' };
  }

  // OpenPGP: Autocrypt header always, encrypt/sign when the send asked. Built
  // once so the OAuth retry below wraps the message the same way.
  const transformMime = sendTransformFor(options.pgp);
  const from = senderOf(options, smtpClient, sendingAccountId);
  let result = await smtpClient.sendEmail(options, transformMime, from.name, { onHandedOver });

  // OAuth access tokens expire (~hourly) while the SMTP transporter keeps caching
  // the one it connected with — a later send then fails "invalid or expired token"
  // and nodemailer (static accessToken, no refresh token) can't recover on its
  // own. This is the ONE send choke point (compose, reply, agent auto-send, outbox
  // drains all pass here), so recover uniformly: on an auth/token failure for an
  // OAuth account, force a fresh token, reconnect, and retry once.
  const cfg = smtpClient.getConfig();
  // Never for a message the server has got: its failure is not about the token.
  if (!result.success && !result.maybeSent && cfg?.authMethod === 'oauth2' && cfg.oauthProvider && isAuthTokenError(result.error)) {
    logger.warn(`[SMTP] Send failed with an auth/token error for ${oauthSignInLogLabel(cfg.oauthProvider, cfg.username)} — refreshing token and retrying`);
    try {
      const accessToken = await getAccessTokenForMailHost(cfg.oauthProvider, cfg.username, 'smtp', cfg.host, true /* forceRefresh */);
      await smtpClient.connect({ ...cfg, accessToken });
      if (options.calendarInvitationResponse) {
        getLocalCalendarInvitationService().assertResponseDelivery({ ...options.calendarInvitationResponse, accountId: acctId!, organizer: options.to[0]!, accountEmail: registryAccountEmail(acctId) });
      }
      result = await smtpClient.sendEmail(options, transformMime, from.name, { onHandedOver });
    } catch (refreshErr) {
      if (refreshErr instanceof CalendarInvitationValidationError) return { success: false, transient: false, failure: 'calendar-response-refused', error: publicErrorMessage(refreshErr, CALENDAR_RESPONSE_REFUSED_MESSAGE) };
      logger.error(`[SMTP] Token refresh/reconnect failed for ${oauthSignInLogLabel(cfg.oauthProvider, cfg.username)}: ${oauthFailureForLog(refreshErr)}`);
      // The send now stands or falls on THIS failure, not the first attempt's
      // EAUTH: the expired token was what the refresh was for. Worded from it,
      // a network blip on the refresh reads "could not reach the server"
      // (the classifier keeps a transient token failure off AUTH_REFUSED),
      // and only a refresh the provider refused reads "sign in again".
      result = { ...result, cause: refreshErr, failure: failureCause(refreshErr) };
    }
    // If it STILL failed after a refresh attempt, keep it TRANSIENT so the outbox
    // holds and retries rather than permanently dead-lettering the message: an
    // OAuth auth error is recoverable once the token refreshes or the user
    // re-authenticates. (The outbox retry cap still bounds this.) Without this a
    // 5xx "invalid or expired token" classified permanent, dropping the mail.
    if (!result.success && !result.maybeSent) result = { ...result, transient: true };
  }

  // A late copy for the recipients the server refused before. All that follows
  // a send was done when the others got it, and a draft or a request for a
  // reply in that conversation has come since: it is not this message's.
  const lateCopy = !!options.queued?.onlyTo;

  // The organizer's mail server has the user's answer: only now does it count.
  if (result.success && acctId && options.calendarInvitationResponse) recordResponseDelivered(acctId, options.calendarInvitationResponse);

  // Write a local Sent-folder mirror row so the UI sees the sent message
  // immediately (in thread view, lists, etc.) without waiting for the next
  // IMAP sync to pull it down from the server's Sent folder. Dedupe by
  // message_id when the real IMAP row arrives via sync.
  if (result.success && result.messageId && !lateCopy) {
    try {
      await writeLocalSentRow({
        messageId: result.messageId,
        subject: options.subject || '',
        to: options.to.join(', '),
        cc: options.cc?.join(', ') || '',
        bcc: options.bcc?.join(', ') || '',
        fromAddress: from.address,
        fromName: from.name ?? '',
        ...sentMirrorBody(options),
        inReplyTo: options.inReplyTo || '',
        references: options.references?.join(' ') || options.inReplyTo || '',
        // Encrypted filenames and bytes stay inside the encrypted Sent copy,
        // as they do for encrypted drafts; plaintext sends are usable locally
        // before the server's Sent copy has acquired a UID.
        attachments: options.pgp?.encrypt ? [] : options.attachments,
        encryptedSource: options.pgp?.encrypt ? result.rawMessage ?? PGP_ENCRYPTED_PLACEHOLDER : undefined,
      }, scopedStorage);
    } catch (err) {
      logger.error('[SMTP] Local sent mirror write failed (non-fatal):', errorDiagnostic(err));
    }

    // A forward answers nobody, though it names the message it passes on: it
    // is not a reply to record, and an unsent reply waiting in that
    // conversation is the user's own text, not a leftover of this send.
    const isForward = options.kind === 'forward';
    if (!isForward) await recordSuccessfulUserReply(scopedStorage, options, result.messageId, source);

    // "Remind me if nobody replies" — recorded only now that the send
    // succeeded, keyed by Message-ID so an outbox retry can't add a second.
    await recordFollowUpForSend(scopedStorage, options, result.messageId, from.address);

    // Belt-and-suspenders: resolve this thread's pending reply-proposals so the
    // pipeline never re-drafts a reply the user just sent, AND remove the
    // draft the AI wrote for it, now that a real reply has gone out. A draft
    // the user wrote themselves stays (deleteDraftsForThread takes the AI's
    // own ones only). This is the ONE choke point every send passes through
    // (interactive compose, inline reply, agent auto-send, outbox retries), so it
    // uniformly kills the stale draft the composer paths miss. Non-fatal.
    try {
      const answeredThreadId = isForward ? null : await markThreadRepliesAnswered(scopedStorage, options.inReplyTo);
      if (answeredThreadId) removeInBackground(deleteDraftsForThread(sendingAccountId, answeredThreadId));
    } catch (err) {
      logger.warn('[SMTP] Post-send thread cleanup (proposals/drafts) failed (non-fatal):', errorDiagnostic(err));
    }

    // Not awaited: the send is done, and this waits for a connection of its own.
    void markOriginalOnServer(scopedStorage, scopedSyncEngine, options.inReplyTo, isForward ? 'forwarded' : 'replied')
      .catch((err) => logger.warn('[SMTP] The original was not marked as answered (non-fatal):', errorDiagnostic(err)));

    // The draft this very message was saved as. Main removes it itself: an
    // undo-held or scheduled send can go out with no window open.
    const { id: composeId, draftMessageId } = options.composer ?? {};
    if (composeId || draftMessageId) {
      removeInBackground(deleteDraft({ composeId, messageId: draftMessageId, accountId: sendingAccountId ?? undefined }));
    }

    // Kick off a background Sent-folder sync so the real server row is
    // pulled and reconciled by message-id. Non-blocking so the UI returns
    // fast; any failure is logged and next sync tick will retry.
    try {
      const syncEngine = scopedSyncEngine;
      if (syncEngine && syncEngine.isConnected()) {
        const storage = scopedStorage;
        const sent = storage ? await resolveStandardFolder(storage as any, 'sent') : null;
        if (sent?.path) {
          (syncEngine as any).syncAll({
            folders: [sent.path],
            maxMessages: 20,
            skipUnchanged: false,
            parallelSync: false,
          }).catch((e: any) => logger.warn('[SMTP] Background Sent sync failed:', failureCause(e)));
        }
      }
    } catch (err) {
      logger.warn('[SMTP] Background Sent sync trigger failed:', errorDiagnostic(err));
    }
  }

  // sendEmail does NOT throw on failure — it returns {success:false,error}.
  // Surface that directly (renderer checks the outer success and expects
  // messageId top-level), instead of wrapping as success unconditionally.
  // `transient` is propagated so the outbox can decide retry vs dead-letter.
  //
  // rawMessage + needsSentAppend drive the durable Sent-folder APPEND: the raw
  // MIME is uploaded to Sent (unless the provider auto-files SMTP submissions,
  // e.g. Gmail). Provider is detected from the sending client's own host.
  const host = (smtpClient as any).config?.host || '';
  const needsSentAppend = result.success && !!result.rawMessage && !lateCopy && !providerAutoSavesSentCopy(host);
  return {
    success: result.success,
    messageId: result.messageId,
    // Stored on the Outbox row and shown there: never a server's reply (CASA 6.2.1).
    error: result.success ? result.error : outboxSendFailure(result),
    transient: result.transient,
    // Handed over and never confirmed: nothing may send it again by itself.
    maybeSent: result.maybeSent,
    // The kind of failure, for log lines that must not quote `error`.
    failure: result.failure,
    rawMessage: result.rawMessage,
    needsSentAppend,
    refused: result.refused,
  };
}

/**
 * Upload a just-sent message into the IMAP Sent folder and reconcile the local
 * Sent row's UID by Message-ID. This is the durable half of the send: SMTP
 * accepted the message, but on a generic server (sarv.com) the Sent copy only
 * exists if WE append it — otherwise the message is lost on reinstall / another
 * device.
 *
 * Reuses the EXACT raw MIME submitted to SMTP (so the Message-ID matches), and
 * is idempotent: it dedupes by Message-ID before appending, so a crash-retry
 * (append succeeded but the marker wasn't cleared) won't create a duplicate.
 *
 * Throws when the append cannot be completed right now (IMAP offline) so the
 * caller keeps the append-pending marker and retries on the next drain/restart.
 * Injected into the outbox SendQueue and also called best-effort by the agent
 * auto-send path (which sends outside the queue).
 */
/**
 * How far back the Sent dedupe looks, in messages.
 *
 * The question it answers is only ever "did the server file its own copy of the
 * message SMTP just accepted?", and such a copy is among the very newest in the
 * mailbox. The whole-mailbox envelope scan that used to answer it costs one
 * envelope per message: on a 1,700-message Sent folder it ran past the client's
 * 60s op timeout, the client recycled the connection as wedged, and the APPEND
 * that was about to run on it failed with "Not connected" — every minute, for
 * as long as the app stayed open, with the Sent copy never uploaded.
 */
const SENT_DEDUPE_WINDOW = 50;

export async function appendSentCopy(
  rawMime: string,
  messageId: string,
  payload: SendEmailOptions,
): Promise<void> {
  const acctId = payload.accountId;
  const scoped = !!acctId && acctId !== getCurrentAccountId();
  const storage = scoped ? getStorageFor(acctId!) : getStorage();
  const syncEngine = scoped ? getSyncEngineFor(acctId!) : getSyncEngine();

  if (!storage) throw new Error('No storage for Sent append');
  if (!syncEngine || !syncEngine.isConnected()) {
    // Transient: keep the marker, retry when IMAP reconnects.
    throw new Error('IMAP offline — Sent append deferred');
  }

  const sent = await resolveStandardFolder(storage as any, 'sent');
  if (!sent?.path) {
    // No Sent folder exists on this account — nothing to append to. Returning
    // (not throwing) lets the caller clear the marker instead of looping.
    logger.warn('[SMTP] No Sent folder — skipping Sent append');
    return;
  }
  const sentPath = sent.path;
  const midKey = messageIdKey(messageId);

  const run = async (conn: any): Promise<void> => withFolderSelected(conn, sentPath, async () => {

    // Dedupe: is this message ALREADY in the server's Sent folder? Some servers
    // auto-file a Sent copy, so only append when it's genuinely missing. A
    // Message-ID scan is the reliable locator on servers without
    // UIDPLUS/HEADER-SEARCH (sarv.com).
    let alreadyOnServer = false;
    if (midKey && typeof conn.fetchMessageIdToUidMap === 'function') {
      try {
        const map: Map<string, number> = await conn.fetchMessageIdToUidMap(sentPath, {
          recent: SENT_DEDUPE_WINDOW,
        });
        alreadyOnServer = map.has(midKey);
      } catch (e) {
        // An unanswered dedupe question is survivable — a duplicate in Sent
        // beats a message that isn't there — so we still append. Appending over
        // a connection the scan just KILLED is not: a timed-out command is
        // recycled by the client (the socket is dropped), so the APPEND below
        // would fail with "Not connected to IMAP server" every single time, and
        // the retry a minute later would wedge another connection, forever.
        // Defer instead, so the next attempt begins on a live connection.
        logger.warn('[SMTP] Sent Message-ID scan failed:', failureCause(e));
        if (typeof conn.isConnected === 'function' && !conn.isConnected()) {
          throw new Error('IMAP connection recycled during Sent dedupe — Sent append deferred');
        }
        logger.warn('[SMTP] Appending without the dedupe check (connection still live)');
      }
    }

    if (!alreadyOnServer) {
      // Not already in Sent → upload it (seen, since the user sent it).
      await conn.appendMessage(sentPath, rawMime, ['\\Seen']);
    }

    // DELIBERATELY do NOT stamp the local mirror row's UID here. The local Sent
    // row (writeLocalSentRow) is intentionally uid=0, which Phase-2 deletion
    // PROTECTS — it diffs only rows carrying a real server UID
    // (message-processor's `.filter(r => !!r.uid)`). Stamping the just-APPENDed
    // UID here dropped the row out of that protection into the "diff against the
    // server's Sent UID list" set — and on a server whose Sent listing lags the
    // APPEND (sarv.com), the very next Sent sync saw that UID as "missing from
    // server" and DELETED the local copy, so a just-sent mail VANISHED from Sent
    // until a later full sync re-fetched it. Leaving it uid=0 keeps it visible +
    // protected; the next natural Sent sync fetches the server copy and stamps the
    // real UID via linkEmailToFolder — at which point the UID is provably IN the
    // server listing, so deletion can't fire.
  });

  const pool = (syncEngine as any).connectionPool;
  if (pool?.withConnection) {
    await pool.withConnection(run);
  } else {
    await syncEngine.onSpareConnection(run); // and the watch goes back to the Inbox
  }
  logger.info('[SMTP] Sent copy appended (UID stamped by the next Sent sync)', folderLogLabel(sentPath), messageIdForLog(messageId));
}

/**
 * Write a local emails-table mirror row for a just-sent message.
 *
 * Why: IMAP Sent-folder sync may lag (or be broken) so a user-sent reply or
 * forward doesn't appear in the thread until the next sync tick. Writing a
 * local row here makes the sent message visible immediately. When the real
 * IMAP row arrives via sync, message-id collision is handled by the UPSERT
 * path (storage.insertEmail dedupes on message_id).
 *
 * Exported for tests: like the draft mirror, this hand-writes an `emails` row
 * instead of going through EmailRepository, so the column contracts the
 * repository would have maintained (body lengths, thread key, `content_hash`)
 * are this function's responsibility and need a real schema to verify. It is
 * not part of the IPC surface.
 */
export async function writeLocalSentRow(row: {
  messageId: string;
  subject: string;
  to: string;
  cc: string;
  bcc: string;
  fromAddress: string;
  fromName?: string;
  bodyText: string;
  bodyHtml: string;
  inReplyTo: string;
  references: string;
  attachments?: SendEmailOptions['attachments'];
  /**
   * The message as it went out encrypted; `bodyText` is then the placeholder.
   * Kept as the row's raw body, like an encrypted draft's: the reader opens it
   * from there until the server's Sent copy has a UID, and the row's OpenPGP
   * mark is what keeps the next answer in the conversation encrypted.
   */
  encryptedSource?: string;
}, targetStorage?: ReturnType<typeof getStorage>): Promise<void> {
  // Mirror into the SENDING account's DB (targetStorage), not just the active one.
  const storage = targetStorage ?? getStorage();
  if (!storage) return;
  const db = (storage as any).db;
  if (!db?.prepare) return;

  // Find the Sent folder via the unified resolver — the SAME answer the
  // sidebar and the sync engine reach, filed counts and all. Resolving it from
  // a bare folder list files the mirror row under the SPECIAL-USE alias of a
  // duplicated Sent, which the app collapses away: the mail is sent, the row is
  // written, and Sent shows nothing.
  const sentRecord = await resolveStandardFolder(storage as any, 'sent');
  if (!sentRecord?.path) {
    logger.warn('[SMTP] No Sent folder found — skipping local sent mirror');
    return;
  }
  const sentFolder = db
    .prepare('SELECT id, path FROM folders WHERE path = ? LIMIT 1')
    .get(sentRecord.path) as any;
  if (!sentFolder?.id) {
    logger.warn('[SMTP] Sent folder not in folders table — skipping');
    return;
  }

  const attachments = (row.attachments ?? []).map((file) => ({
    filename: file.filename,
    content: Buffer.isBuffer(file.content)
      ? file.content
      : Buffer.from(file.content, file.encoding ?? 'utf-8'),
  }));
  const attachmentColumns = draftAttachmentColumns(attachments);
  const cacheAttachments = async (emailId: string) => {
    if (attachments.length === 0) return;
    try {
      // Sealed attachment entries belong to the same account as their Sent
      // row, even if the user changed the active mailbox during SMTP submit.
      await seedAttachmentCache(getAccountIdForStorage(storage), emailId, attachments);
    } catch (err) {
      logger.warn('[SMTP] Could not cache sent attachments locally:', errorDiagnostic(err));
    }
  };

  // A server header row can arrive before this mirror. Keep its body, thread
  // and UID, while filling file metadata from this exact send's own payload.
  const existing = db
    .prepare('SELECT id FROM emails WHERE message_id = ?')
    .get(row.messageId) as any;
  if (existing?.id) {
    if (attachments.length > 0) {
      db.prepare(`UPDATE emails SET has_attachments = @hasAttachments,
        attachment_count = @attachmentCount, attachment_names = @attachmentNames,
        attachment_sizes = @attachmentSizes WHERE id = @id`)
        .run({ id: existing.id, ...attachmentColumns });
      await cacheAttachments(existing.id);
      pokeReadModel(storage);
    }
    // A header row says nothing about its body: without the mark the next
    // reply in this conversation would start with encryption off.
    if (row.encryptedSource !== undefined) db.prepare("UPDATE emails SET pgp_status = 'encrypted' WHERE id = ? AND pgp_status IS NULL").run(existing.id);
    logger.info('[SMTP] Sent mirror already exists for message-id', messageIdForLog(row.messageId));
    return;
  }

  // Derive a stable id from the message-id.
  const id = row.messageId.replace(/[<>]/g, '');
  const now = Math.floor(Date.now() / 1000);

  // Thread the reply into the same conversation. If inReplyTo matches an
  // existing email, reuse its thread_id; otherwise start a new thread.
  let threadId = id;
  if (row.inReplyTo) {
    const inReply = db
      .prepare('SELECT thread_id FROM emails WHERE message_id = ? LIMIT 1')
      .get(row.inReplyTo) as any;
    if (inReply?.thread_id) threadId = inReply.thread_id;
  }

  // emails.thread_id has a FK to threads(id) — if we're starting a brand new
  // thread here (no matching inReplyTo), we have to insert the parent row
  // first or the email insert below fails with SQLITE_CONSTRAINT_FOREIGNKEY.
  try {
    db.prepare(`
      INSERT OR IGNORE INTO threads
        (id, subject, first_message_id, last_message_id, last_message_date, message_count, participants, has_unread, has_flagged, labels)
      VALUES
        (?, ?, ?, ?, ?, 1, '[]', 0, 0, '[]')
    `).run(threadId, row.subject || '', row.messageId, row.messageId, now);
  } catch (err) {
    logger.warn('[SMTP] Thread upsert failed, insert may still succeed if row exists:', errorDiagnostic(err));
  }

  const insertSentRow = db.prepare(`
    INSERT INTO emails (
      id, message_id, thread_id, folder_id, uid, tags,
      subject, from_address, from_name, to_address, to_names,
      cc_address, cc_names, bcc_address, bcc_names, reply_to,
      date, received_date,
      clean_body, raw_body, clean_body_len, raw_body_len, content_type, content_hash,
      in_reply_to, "references",
      priority,
      has_attachments, attachment_count, attachment_names, attachment_sizes,
      importance_score, importance_source, pgp_status,
      extraction_status, agent_status
    ) VALUES (
      @id, @messageId, @threadId, @folderId, @uid, @tags,
      @subject, @fromAddress, @fromName, @toAddress, @toNames,
      @ccAddress, @ccNames, @bccAddress, @bccNames, @replyTo,
      @date, @receivedDate,
      -- The bodies go to the email_bodies side table (migration 73), written in
      -- the same transaction below; '' rather than NULL so the read-side
      -- COALESCE stays total.
      '', '',
      -- Same contract as the drafts insert and the repository: every writer of
      -- a body writes its length, in SQL, through the shared helper. A NULL
      -- here would make the sent copy invisible to the fast has-body test.
      ${bodyLengthFromParam('@cleanBody')}, ${bodyLengthFromParam('@rawBody')},
      @contentType, @contentHash,
      @inReplyTo, @refs,
      @priority,
      @hasAttachments, @attachmentCount, @attachmentNames, @attachmentSizes,
      @importanceScore, @importanceSource, @pgpStatus,
      'done', 'done'
    )
  `);
  const sentRawBody = row.encryptedSource || row.bodyHtml || row.bodyText;
  const insertParams = {
    id,
    messageId: row.messageId,
    threadId,
    folderId: sentFolder.id,
    uid: 0, // local-only until IMAP assigns a real UID during sync
    tags: `|${sentFolder.path}|read|`,
    subject: row.subject,
    fromAddress: row.fromAddress,
    fromName: row.fromName || '',
    toAddress: row.to,
    toNames: '',
    ccAddress: row.cc,
    ccNames: '',
    bccAddress: row.bcc,
    bccNames: '',
    replyTo: '',
    date: now,
    receivedDate: now,
    cleanBody: row.bodyText,
    rawBody: sentRawBody,
    contentType: row.bodyHtml ? 'html' : 'text',
    // Through the shared rule, like every other writer of a body. This used to
    // be '', which is the one value that makes EVERY sent copy look like the
    // same content to anything comparing hashes.
    contentHash: emailContentHash({
      cleanBody: row.bodyText,
      rawBody: sentRawBody,
      messageId: row.messageId,
    }),
    inReplyTo: row.inReplyTo,
    refs: row.references,
    priority: 'normal',
    ...attachmentColumns,
    // Unlike an older mirror whose files are unknown, this send is known to
    // have no attachments when its own compose payload contained none.
    attachmentSizes: attachmentColumns.attachmentSizes ?? '[]',
    importanceScore: 0,
    importanceSource: 'none',
    pgpStatus: row.encryptedSource !== undefined ? 'encrypted' : null,
  };

  // Header row, body row and thread key in ONE transaction: the sent mirror is
  // the user's only local record of what they sent, so a torn write that leaves
  // the row without its body is worse than no row at all.
  //
  // This row is inserted directly, not through EmailRepository, so the thread
  // resolver's lookup key has to be written here too. Without it the reply that
  // comes back to a mail WE sent cannot find the sent copy by subject and starts
  // its own conversation.
  db.transaction(() => {
    // The sent mirror carries whatever the composer produced, inline images
    // included, so it bloats exactly like a received mail. Blobs first, the
    // rewritten body bound to the insert (its `raw_body_len` must describe what
    // is stored), edges last because they reference `emails(id)`. Same order as
    // EmailRepository.insertRows — see `inline-image-store.ts`.
    const { rawBody, hashes } = relocateBodyForInsert(db, insertParams.rawBody);
    insertSentRow.run({ ...insertParams, rawBody });
    db.prepare(UPSERT_BODY_SQL).run({
      id,
      cleanBody: insertParams.cleanBody,
      rawBody,
    });
    writeImageLinks(db, id, hashes);
    writeThreadKey(db, { id, subject: row.subject, date: now });
  })();

  // Written past insertEmailBatch, which counts mail for the people in it.
  (storage as Partial<typeof storage>).countSentCopy?.(id);
  // Nor does the Sent sync count it: that finds the message already here.
  await refreshCountsForFolders(storage, [sentFolder.path], 'a sent message');

  // The Sent sync finds this row and sends no event, so the extensions that learn
  // whom the user writes to hear of the message here.
  try {
    const sent = await storage.getEmail(id);
    if (sent) getEventBus().emit(createEvent.emailSentCopy(sent, sentFolder.path));
  } catch (err) {
    logger.warn('[SMTP] Could not tell the extensions of a sent message:', errorDiagnostic(err));
  }

  // Like an offline draft, this local-first Sent row has UID 0. Its own bytes
  // must be available now so both message views can open/download the files.
  await cacheAttachments(id);

  // Written on the raw handle, so the projection the Sent list and its badge
  // are read from only learns about it on the drain.
  pokeReadModel(storage);
  logger.info('[SMTP] Wrote local sent mirror row', messageIdForLog(id), 'thread', messageIdForLog(threadId));
}
