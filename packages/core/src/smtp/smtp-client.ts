// SMTP client for sending emails

import nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';

import type { OutgoingMimeTransform, SMTPConfig, SendEmailOptions, SendHooks, SendResult } from '../types/smtp';
import {
  PLAINTEXT_NOT_ALLOWED,
  PLAINTEXT_NOT_ALLOWED_MESSAGE,
  refusesPlaintext,
  resolveConnectionSecurity,
  starttlsUnavailableMessage,
} from '../utils/connection-security';
import { errorDiagnostic, failureCause } from '../utils/error-diagnostic';
import { replyHeaders } from '../utils/id';
import { messageIdForLog } from '../utils/log-text';
import { createLogger } from '../utils/logger';
import { CERTIFICATE_UNTRUSTED, certificateUntrustedMessage, resolveTlsOptions, untrustedCertificateCode } from '../utils/tls';

const logger = createLogger('SMTPClient');

import { serverSizeListener } from './message-size';
import { NO_EXTERNAL_CONTENT, UNSENDABLE_PART_MESSAGE, composeMime, outgoingPartProblem, withPicturesAsParts } from './outgoing-mime';
import { readRecipients, type OutgoingRecipient } from './recipients';
import { NO_CONNECTION_FAILURE, isNoConnectionError, isStarttlsRefusedError, isTransientSendError } from './smtp-errors';

/**
 * Extract the bare email address from a "Display Name <addr@host>" string (or
 * return it unchanged if it's already bare). Used only for the SMTP envelope's
 * MAIL FROM — the human-readable From header is preserved verbatim in the MIME.
 */
function bareAddress(from: string): string {
  let openingBracket = -1;
  for (let i = 0; i < from.length; i++) {
    if (from[i] === '<' && openingBracket < 0) {
      openingBracket = i;
    } else if (from[i] === '>') {
      if (openingBracket >= 0 && i > openingBracket + 1) {
        return from.slice(openingBracket + 1, i).trim();
      }
      openingBracket = -1;
    }
  }
  return from.trim();
}

/** The domain an address belongs to, for the ids of a message sent from it. */
const domainOf = (address: string): string => bareAddress(address).split('@')[1] || 'sarvinbox.local';

/** An address as nodemailer hands it to the server, and names it when it is refused: the domain in lower case. */
function asOnTheWire(address: string): string {
  const at = address.lastIndexOf('@');
  return address.slice(0, at) + address.slice(at).toLowerCase();
}

/**
 * Generate a stable RFC-5322 Message-ID we control, so the exact same value
 * lands in the transmitted message AND in the Sent-folder copy we APPEND.
 */
export function generateMessageId(fromAddress: string): string {
  return `<${Date.now()}.${Math.random().toString(36).slice(2, 12)}@${domainOf(fromAddress)}>`;
}

/**
 * The user-facing text for a required-STARTTLS refusal: what happened and what
 * to change (starttlsUnavailableMessage), plus the server's own reply when it
 * gave one. The reply is the only clue when the cause is not encryption at all
 * — e.g. a server policy rejecting EHLO ("550 HELO/EHLO must not be an address
 * literal"), which nodemailer reports the same way under requireTLS.
 */
function starttlsRefusalText(error: unknown, host: string): string {
  const base = starttlsUnavailableMessage('outgoing', host);
  const reply = (error as { response?: unknown }).response;
  if (typeof reply !== 'string') return base;
  const said = reply.split(/\s+/).filter(Boolean).join(' ').slice(0, 300);
  return said ? `${base} The server replied: "${said}".` : base;
}

/**
 * A required-STARTTLS refusal, re-worded for the user (starttlsRefusalText)
 * but keeping nodemailer's code / responseCode / command, which the send-retry
 * classification (isTransientSendError) keys off.
 */
function withStarttlsMessage(error: Error, host: string): Error {
  const e = error as Error & { code?: string; responseCode?: number; command?: string; response?: unknown };
  return Object.assign(new Error(starttlsRefusalText(error, host)), {
    starttlsRefused: true,
    cause: error,
    code: e.code,
    responseCode: e.responseCode,
    command: e.command,
    response: e.response,
  });
}

/**
 * SMTP client for sending emails
 */
export class SMTPClient {
  /** Of the connection {@link connect} verified; a send gets one of its own ({@link transportTo}). */
  private transporter: Transporter | null = null;
  private transportOptions: Record<string, unknown> | null = null;
  private config: SMTPConfig | null = null;
  private sizeLimit: number | null = null;

  /**
   * Connect to SMTP server
   */
  async connect(config: SMTPConfig): Promise<void> {
    const security = resolveConnectionSecurity(config);
    const tlsOptions = resolveTlsOptions(config);
    logger.info('[SMTPClient] Connecting to SMTP server:', config.host, `(security: ${security}, certificate: ${tlsOptions.ca ? 'approved certificate only' : 'system trust'})`);

    // This client is a reused singleton — smtp:connect re-calls connect() on
    // every (re)auth / token refresh. Close the previous transporter before
    // replacing it so we don't abandon the old one (and any socket it holds).
    if (this.transporter) {
      try {
        this.transporter.close();
      } catch {
        // Already closed / never fully opened — nothing to release.
      }
      this.transporter = null;
    }

    // Connection security None is for a server on this computer only (CASA
    // 4.1.2). Refused before a transport exists, so no send — the outbox, the
    // agent, a retry — gets an unencrypted session with a remote server; the
    // previous transport is already closed, so nothing sends with an older
    // account's settings either. Permanent, never a blip (isTransientSendError).
    if (refusesPlaintext(config)) {
      this.config = null;
      logger.warn('[SMTPClient] Refused before connecting: connection security None is allowed only for a mail server on this computer');
      throw Object.assign(new Error(PLAINTEXT_NOT_ALLOWED_MESSAGE), { code: PLAINTEXT_NOT_ALLOWED });
    }

    this.config = config;
    this.sizeLimit = null;

    const auth = config.authMethod === 'oauth2'
      ? (() => {
          if (!config.accessToken) {
            throw new Error('OAuth2 auth requested but accessToken missing');
          }
          return {
            type: 'OAuth2' as const,
            user: config.username,
            accessToken: config.accessToken,
          };
        })()
      : {
          user: config.username,
          pass: config.password,
        };

    this.transportOptions = {
      host: config.host,
      port: config.port,
      // Connection security (resolveConnectionSecurity, CASA M-5): implicit TLS
      // for 'ssl'; for 'starttls' the upgrade is REQUIRED, so a server that will
      // not encrypt — or a network that strips STARTTLS — stops the session
      // before AUTH instead of sending the password or token in cleartext. Only
      // the user's explicit 'none' upgrades opportunistically.
      secure: security === 'ssl',
      requireTLS: security === 'starttls',
      opportunisticTLS: security === 'none',
      auth: auth as any,
      // Verification always on + TLS 1.2 floor; a pinned password account
      // accepts exactly its approved certificate (see resolveTlsOptions).
      // nodemailer opens a fresh session per send, each with these options.
      tls: tlsOptions,
    };
    this.transporter = this.transportTo(this.transportOptions);

    // Verify connection
    try {
      await this.transporter.verify();
      logger.info('[SMTPClient] Connected and verified');
    } catch (error) {
      this.transporter = null;
      this.config = null;
      if (isStarttlsRefusedError(error)) {
        logger.warn(`[SMTPClient] Refused: STARTTLS is required for ${config.host} but the server did not encrypt the session`);
        throw withStarttlsMessage(error as Error, config.host);
      }
      // The handshake refused the server's certificate (CASA 4.1.2), before
      // AUTH: settled until the user approves a certificate, never a blip.
      const certificateCode = untrustedCertificateCode(error);
      if (certificateCode) {
        logger.warn(`[SMTPClient] Refused: the server's certificate is not trusted (${certificateCode})`);
        throw Object.assign(new Error(certificateUntrustedMessage('outgoing', config.host, config.port)), {
          code: CERTIFICATE_UNTRUSTED,
          certificateFailure: certificateCode,
        });
      }
      logger.error('[SMTPClient] Connection failed:', errorDiagnostic(error));
      throw error;
    }
  }

  /**
   * A way to the server `options` name. nodemailer opens a session per send
   * either way; a transport per send as well is what tells two messages that go
   * out at the same moment apart when one of them has been handed over.
   */
  private transportTo(options: Record<string, unknown>, onHandedOver?: () => void): Transporter {
    return nodemailer.createTransport({
      ...options,
      // Only how large a message this server takes, and that the message is out,
      // is read from what it says; nothing of the conversation is kept or logged.
      transactionLog: true,
      logger: serverSizeListener((bytes) => { this.sizeLimit = bytes; }, onHandedOver),
      // Never read a file or fetch a URL for a message part (CASA 3.1.4). We
      // only ever hand it prebuilt bytes, so this is the backstop: nodemailer
      // forces these onto every message this transport sends.
      ...NO_EXTERNAL_CONTENT,
    } as Parameters<typeof nodemailer.createTransport>[0]);
  }

  /**
   * Disconnect from SMTP server
   */
  async disconnect(): Promise<void> {
    if (this.transporter) {
      this.transporter.close();
      this.transporter = null;
      this.config = null;
      logger.info('[SMTPClient] Disconnected');
    }
  }

  /**
   * Check if connected
   */
  isConnected(): boolean {
    return this.transporter !== null;
  }

  /** The largest message the server takes, in bytes; null when it named no limit (or was not reached yet). */
  maxMessageBytes(): number | null {
    return this.sizeLimit;
  }

  /**
   * The config this client last connected with (null until connected). Exposed so
   * the send path can reconnect with a freshly-refreshed OAuth token after a
   * token-expired failure — the transporter caches the token it connected with
   * and nodemailer (static accessToken) never refreshes it on its own.
   */
  getConfig(): SMTPConfig | null {
    return this.config;
  }

  /**
   * Send an email. `transformMime`, when given, rewrites the built MIME before
   * it is submitted (PGP lives in the main process, so core never loads it).
   * `senderName` is what recipients see beside the address in From. It comes
   * from the caller's own settings, never from the message to send.
   */
  async sendEmail(options: SendEmailOptions, transformMime?: OutgoingMimeTransform, senderName?: string | null, hooks: SendHooks = {}): Promise<SendResult> {
    if (!this.transporter || !this.transportOptions || !this.config) {
      // Not connected is transient: the outbox should hold this and retry once
      // the renderer re-establishes the SMTP connection.
      return {
        success: false,
        error: 'Not connected to SMTP server',
        transient: true,
        failure: 'not-connected',
      };
    }

    // Validate every recipient address before handing off to nodemailer. A
    // malformed/injected recipient is a permanent (non-transient) error — retrying
    // it in the outbox would just fail forever — so fail fast and clearly.
    const to = readRecipients(options.to);
    const cc = readRecipients(options.cc ?? []);
    const bcc = readRecipients(options.bcc ?? []);
    const invalid = [...to.invalid, ...cc.invalid, ...bcc.invalid];
    if (invalid.length > 0) {
      return {
        success: false,
        error: `Invalid recipient address(es): ${invalid.join(', ')}`,
        transient: false,
        failure: 'invalid-recipient',
      };
    }
    // Everybody the message goes to, as bare addresses. Only those still
    // without it, for one the server took for the others before.
    const onlyTo = options.queued?.onlyTo;
    const addressesOf = (people: OutgoingRecipient[]) => people.map((person) => person.address).filter((address) => !onlyTo || onlyTo.includes(address));
    const shown = addressesOf([...to.recipients, ...cc.recipients]);
    const inBcc = addressesOf(bcc.recipients);
    const envelopeRecipients = [...shown, ...inBcc];
    if (envelopeRecipients.length === 0) {
      return { success: false, error: 'No recipients specified', transient: false, failure: 'no-recipients' };
    }

    // Every part must be plain content: a part that names a file or a URL is
    // an instruction to read it (outgoing-mime.ts). Permanent — the same
    // message is refused on every retry. The window's sends are checked when
    // they arrive; this catches the rest, a send queued before that check
    // existed included.
    const unsendable = outgoingPartProblem(options, { bytes: true });
    if (unsendable) {
      logger.warn(`[SMTPClient] Refused a send: its ${unsendable} is not text or a file's bytes`);
      return { success: false, error: UNSENDABLE_PART_MESSAGE, transient: false, failure: 'unsendable-part' };
    }

    // Whose session this is, fixed now: a reconnect while the message is built replaces it.
    const { transportOptions } = this;
    let handedOver = false;
    try {
      // Counts only: a recipient's display name survives the release log's
      // address redaction, and names the people the user writes to.
      logger.info(`[SMTPClient] Sending email: to=${options.to.length} cc=${options.cc?.length ?? 0} bcc=${options.bcc?.length ?? 0} recipient(s)`);

      // Header From: a chosen identity/alias (options.from) wins, else the
      // account default. The SMTP envelope sender stays the AUTHENTICATED account
      // (below) so aliases don't trip SPF / server "MAIL FROM must match" rules.
      const fromHeader = options.from || this.config.from || this.config.username;
      // Stamp our OWN Message-ID so the transmitted message and the Sent-folder
      // copy we later APPEND carry the identical id (dedupe + reconcile depend
      // on it). MailComposer would otherwise generate one we can't predict. A
      // message from the Outbox has had its own since it was put there, so a
      // second attempt is the same message.
      const messageId = options.queued?.messageId || generateMessageId(fromHeader);

      // Build the message ONCE with MailComposer, then submit that exact MIME to
      // SMTP and reuse the same bytes for the Sent APPEND — no second build, no
      // header/boundary drift. Bcc is deliberately kept OUT of the MIME (it must
      // never be transmitted or saved to Sent); Bcc recipients are delivered via
      // the explicit SMTP envelope below.
      const composerOptions: Record<string, unknown> = {
        // The mail library writes the name (quoted or encoded as it needs); the
        // address alone is used everywhere else, the envelope included.
        from: senderName ? { name: senderName, address: bareAddress(fromHeader) } : fromHeader,
        subject: options.subject,
        messageId,
        date: new Date(options.queued?.dateMs ?? Date.now()),
      };
      const headers = {
        // Read receipt (MDN): ask the recipient's client to notify this sender.
        ...(options.requestReadReceipt ? { 'Disposition-Notification-To': fromHeader } : {}),
        // RFC 3834: an answer no person sent says so, or the other side's
        // automatic answers and ours answer each other for ever.
        ...(options.automatic ? { 'Auto-Submitted': 'auto-replied' } : {}),
      };
      if (Object.keys(headers).length > 0) composerOptions.headers = headers;
      if (to.recipients.length > 0) composerOptions.to = to.recipients;
      if (cc.recipients.length > 0) composerOptions.cc = cc.recipients;
      const { html, pictures } = withPicturesAsParts(options.htmlBody ?? '', domainOf(fromHeader));
      if (html) composerOptions.html = html;
      if (options.body) composerOptions.text = options.body;
      if (options.inReplyTo) Object.assign(composerOptions, replyHeaders(options.inReplyTo, options.references ?? []));
      const files = (options.attachments ?? []).map((att) => ({
        filename: att.filename,
        content: att.content,
        contentType: att.contentType,
        encoding: att.encoding as BufferEncoding | undefined,
      }));
      if (files.length + pictures.length > 0) composerOptions.attachments = [...pictures, ...files];

      const builtMessage = await composeMime(composerOptions as any);
      const rawMessage = transformMime
        ? await transformMime(builtMessage, { fromHeader, recipients: envelopeRecipients, hiddenRecipients: inBcc.filter((address) => !shown.includes(address)) })
        : builtMessage;

      // Deliver the prebuilt MIME. The explicit envelope carries every recipient
      // (to + cc + bcc) so Bcc still gets the mail even though its header isn't
      // in the message body.
      const result = await this.transportTo(transportOptions, () => {
        if (handedOver) return;
        handedOver = true;
        try {
          hooks.onHandedOver?.();
        } catch (error) {
          // Thrown into nodemailer's stream it would end the app.
          logger.warn('[SMTPClient] Could not note that a message was handed over:', errorDiagnostic(error));
        }
      }).sendMail({
        envelope: {
          // Envelope sender = the AUTHENTICATED account (not the alias header
          // From) so alias sends pass SPF / server MAIL-FROM checks.
          from: bareAddress(this.config.username || fromHeader),
          to: envelopeRecipients,
          // Said before the message goes: a server refuses one that is too large
          // here, not after the whole of it was uploaded.
          size: rawMessage.length,
        },
        raw: rawMessage,
      });

      logger.info('[SMTPClient] Email sent, messageId:', messageIdForLog(messageId), '(smtp:', messageIdForLog(result.messageId), ')');
      // The server may take a message for some recipients and refuse others: a
      // success for nodemailer, with those left out of it.
      const turnedAway = new Set((result.rejected ?? []).map((person: string | { address: string }) => asOnTheWire(typeof person === 'string' ? person : person.address)));
      // As the user wrote them, and each once, however often it is on the message.
      const refused = envelopeRecipients.filter((address) => turnedAway.delete(asOnTheWire(address)));
      if (refused.length > 0) logger.warn(`[SMTPClient] The server refused ${refused.length} of ${envelopeRecipients.length} recipient(s)`);

      return {
        success: true,
        messageId,
        rawMessage: rawMessage.toString('utf-8'),
        ...(refused.length > 0 ? { refused } : {}),
      };
    } catch (error) {
      // No connection at all: nothing was sent, so the outbox tries again
      // without counting this try.
      const unreached = isNoConnectionError(error);
      const failure = failureCause(error);
      // The kind of failure and the server's reply CODE, never the error: its
      // message (and nodemailer's `response`) quotes the server's reply, which
      // names the rejected recipient.
      const responseCode = (error as { responseCode?: unknown } | null)?.responseCode;
      const rejected = (error as { rejected?: string[] } | null)?.rejected;
      const reply = typeof responseCode === 'number' && Number.isInteger(responseCode) ? responseCode : 'none';
      // The server has the whole message and never answered: it may deliver it.
      // Its answer, a refusal with a code, is what says that it did not take it.
      const maybeSent = handedOver && reply === 'none';
      const transient = !maybeSent && (unreached || isTransientSendError(error));
      logger.error(`[SMTPClient] Failed to send email (${failure}, reply code ${reply}, transient=${transient}${maybeSent ? ', the server has the message and did not answer' : ''})`);
      return {
        success: false,
        // nodemailer opens a fresh session per send, so a STARTTLS refusal can
        // happen here too: say what the user can do. Retry class comes from the
        // ORIGINAL error (responseCode), as for any other failure.
        error: isStarttlsRefusedError(error) && this.config
          ? starttlsRefusalText(error, this.config.host)
          : (error as Error).message,
        transient,
        ...(maybeSent ? { maybeSent } : {}),
        failure: unreached ? NO_CONNECTION_FAILURE : failure,
        // For the caller to word for the user (SendResult.cause): `error` is raw.
        cause: error,
        ...(rejected?.length ? { refused: rejected } : {}),
      };
    }
  }
}

// Export singleton instance for convenience
export const smtpClient = new SMTPClient();
