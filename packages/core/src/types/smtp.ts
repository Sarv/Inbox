// SMTP client interface for Sarv Inbox

import type { ConnectionSecurity } from '../utils/connection-security';
import type { CertificatePin } from '../utils/tls';

/**
 * SMTP configuration
 */
export interface SMTPConfig {
  host: string;
  port: number;
  secure: boolean; // legacy: true for 465, false for other ports (STARTTLS); `security` wins when set
  /** Connection security (resolveConnectionSecurity, CASA M-5): 'ssl' =
   *  implicit TLS (465); 'starttls' = upgrade REQUIRED (587) — the session
   *  stops before AUTH if the server will not encrypt; 'none' = the user's
   *  explicit opt-out (upgrades only if offered). Absent: from `secure`. */
  security?: ConnectionSecurity;
  username: string;
  password: string; // ignored when authMethod === 'oauth2'
  authMethod?: 'password' | 'oauth2';
  /** OAuth provider id — lets the main process refresh tokens. */
  oauthProvider?: 'gmail' | 'microsoft' | 'yahoo' | 'sarv';
  /** Bearer access token — required when authMethod === 'oauth2'. */
  accessToken?: string;
  from?: string; // Default "from" address
  /**
   * The certificate the user approved for this account's server (a pin), set
   * by the MAIN process only, from the account's saved credentials
   * (apps/desktop/electron/services/certificate-trust.ts). With it the
   * connection accepts exactly that certificate and rejects every other one;
   * without it, normal verification against the system trust store. Ignored
   * for OAuth (resolveTlsOptions). Plain data, so it reaches every pooled and
   * reconnecting connection with the rest of the config.
   */
  certificatePin?: CertificatePin;
}

/**
 * Email to send
 */
export interface SendEmailOptions {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string; // Plain text body
  htmlBody?: string; // Optional HTML body
  inReplyTo?: string; // Message-ID of email being replied to
  references?: string[]; // References header for threading
  /** What the user is sending. A forward names the message it passes on in
   *  `inReplyTo` too, but answers nobody: the conversation's reply draft and its
   *  reply bookkeeping stay as they are. Local metadata only, never in the MIME.
   *  Undefined (a new message, a row queued by an older build) = a reply, as before. */
  kind?: 'reply' | 'forward';
  /** The composer this was written in and the draft it saved last: what main
   *  removes once the message is sent, also when no window is open to do it.
   *  Local metadata only, never in the MIME. */
  composer?: { id?: string; draftMessageId?: string };
  attachments?: SendAttachment[];
  /** Send AS this account (multi-account). When set and not the active account,
   *  the send routes to this account's SMTP client + outbox + Sent folder.
   *  Undefined = the active account (normal single-account send). */
  accountId?: string;
  /** Header From address (identity/alias) to send as WITHIN the chosen account.
   *  Overrides the MIME From header; the SMTP envelope sender stays the
   *  authenticated account (SPF-safe). Undefined = the account's default from. */
  from?: string;
  /** Request a read receipt (MDN): adds a Disposition-Notification-To header. */
  requestReadReceipt?: boolean;
  /** Nobody pressed Send: the app answered by itself (Auto-send). Marks the mail
   *  `Auto-Submitted: auto-replied` (RFC 3834), so the other side's automatic
   *  answers leave it alone and the two never write to each other for ever. */
  automatic?: true;
  /** Remind the sender if nobody replies. Recorded only once the send succeeds. */
  followUp?: SendFollowUpRequest;
  /** Main-owned outbox guard for an explicit RSVP. Local metadata only; never
   *  serialized into MIME headers or message content. */
  calendarInvitationResponse?: { invitationId: string; sequence: number; dtstampMs: number; deliveryToken: string };
  /** OpenPGP choice made in compose. Applied by the main process's outgoing
   *  MIME transform; undefined = the account's defaults. */
  pgp?: SendPgpRequest;
  /** What the Outbox stored with the message. Never taken from a composer. */
  queued?: QueuedSendDetails;
}

/**
 * What the send queue adds to a message as it puts it in the Outbox, so that
 * every attempt sends the SAME message: one that went out just before a crash
 * and goes out again is one message to the recipient, not two.
 */
export interface QueuedSendDetails {
  /** Its Message-ID, the same for every attempt. */
  messageId: string;
  /** When the user sent it (unix seconds): its place and time in the Outbox, a Retry included. */
  at: number;
  /** The Date header, when it has to be an earlier one (ms): the rest of the recipients have the message with it. */
  dateMs?: number;
  /** Only these of its recipients still have to get it: the server refused them and took the others. */
  onlyTo?: string[];
}

/**
 * Per-message OpenPGP choice. `encrypt` fails the send (permanently) when a
 * recipient has no usable key — it is never silently downgraded to plaintext.
 */
export interface SendPgpRequest {
  encrypt: boolean;
  sign: boolean;
}

/** What an outgoing MIME transform knows about the message it rewrites. */
export interface OutgoingMimeContext {
  /** The header From actually used (identity/alias or the account default). */
  fromHeader: string;
  /** Every envelope recipient — to, cc AND bcc — each exactly as given. */
  recipients: string[];
  /** Those of them only in Bcc: nothing in the message may tell the others about them. */
  hiddenRecipients?: string[];
}

/**
 * Rewrites the fully built MIME just before submission (e.g. PGP encryption).
 * The returned bytes are what is transmitted AND what is appended to Sent.
 * Throw an `OutgoingMimeError` to fail the send with an explicit retry class.
 */
export type OutgoingMimeTransform = (raw: Buffer, context: OutgoingMimeContext) => Promise<Buffer>;

/**
 * "Remind me if nobody replies". Unix epoch seconds (UTC). `afterSeconds`
 * counts from the moment the message actually goes out; `at` is a fixed time
 * and wins when both are set.
 */
export interface SendFollowUpRequest {
  afterSeconds?: number;
  at?: number;
}

/**
 * Attachment to send
 */
export interface SendAttachment {
  filename: string;
  content: Buffer | string;
  contentType?: string;
  encoding?: 'base64' | 'utf-8';
}

/** Told by the client when the whole message is with the server and only its answer is missing. */
export interface SendHooks {
  /**
   * The last byte of the message went out: from here it may be delivered,
   * whatever happens to this app or the connection. Called at most once, in the
   * moment itself, so a crash right after it still finds what the caller wrote down.
   */
  onHandedOver?: () => void;
}

/**
 * Result of sending email
 */
export interface SendResult {
  success: boolean;
  messageId?: string;
  error?: string;
  /**
   * On failure: whether the error is transient (worth retrying via the outbox)
   * vs permanent. Undefined on success.
   */
  transient?: boolean;
  /**
   * On failure: the whole message was handed over and the server never said
   * whether it took it (the connection broke, or it fell silent). It may have
   * been delivered, so nothing may send it again by itself.
   */
  maybeSent?: true;
  /**
   * On failure: what KIND of failure, as one token a log line may carry — a
   * fixed kind (`invalid-recipient`, `not-connected`, `no-connection`) or `failureCause` of the
   * thrown error (`EENVELOPE`, `OutgoingMimeError`). `error` is for the user and
   * can quote recipients' addresses (a server's 5xx reply), so it is never
   * logged; this is. Undefined on success.
   */
  failure?: string;
  /**
   * On a failure that was THROWN (by nodemailer, the server, a MIME
   * transform): the error itself, in this process only, so the caller can
   * word it for the user (`error` is its raw message, which can quote the
   * server's reply). Never stored, logged or sent anywhere. Undefined for the
   * failures the client words itself (not connected, no or invalid
   * recipients, an unsendable part).
   */
  cause?: unknown;
  /**
   * On success: the exact raw MIME that was submitted to SMTP. Reused verbatim
   * to APPEND a copy into the IMAP Sent folder so the Message-ID matches (no
   * rebuild / drift). Undefined on failure.
   */
  rawMessage?: string;
  /**
   * On success: whether a client-side IMAP APPEND into the Sent folder is still
   * needed. False for providers that auto-file SMTP submissions into Sent
   * (Gmail) — appending there would create a duplicate. Set by the send path
   * that knows the provider (sendEmailFromMain), not the raw SMTP client.
   */
  needsSentAppend?: boolean;
  /**
   * On success: the recipients the server refused while it took the message for
   * the others. They did not get it, and nobody else says so. On failure: all of
   * them, when that is why nobody got it.
   */
  refused?: string[];
}

/**
 * SMTP error
 */
export class SMTPError extends Error {
  constructor(
    message: string,
    public code: string,
    public serverResponse?: string
  ) {
    super(message);
    this.name = 'SMTPError';
  }
}
