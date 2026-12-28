// IMAP client implementation using ImapFlow (actively maintained, async/await).
//
// This is the app's sole IMAP client. It implements the `IIMAPClient` contract
// plus the extra surface the connection manager / pool rely on (EventEmitter
// 'error'/'end' events, `noop()`, `setShuttingDown()`).
//
// ImapFlow serializes commands internally via mailbox locks and handles
// unsolicited `* FETCH` responses correctly, giving a modern Promise/
// async-iterator API with a stable response pipeline.

import { AsyncLocalStorage } from 'async_hooks';
import { EventEmitter } from 'events';

import { extractAuthHeaderBlock, SPAM_HEADER_NAMES } from '@sarv-in/mailguard';
import type {
  ImapFlowOptions,
  FetchMessageObject,
  FetchQueryObject,
  MessageStructureObject,
  MessageAddressObject,
  ListResponse,
  SearchObject,
  ExistsEvent,
  ExpungeEvent,
  FlagsEvent,
} from 'imapflow';
import { ImapFlow } from 'imapflow';
import parseAddressHeader from 'nodemailer/lib/addressparser';

import { TOKEN_REQUEST_TIMEOUT_MS } from '../oauth/token-refresher';
import type {
  IIMAPClient,
  IMAPConfig,
  IMAPFolder,
  FolderStatus,
  IMAPMessage,
  FetchOptions,
  SearchCriteria,
  IMAPEvent,
  ConnectionState,
  EmailAddress,
  BodyStructure,
  FlagChange,
} from '../types/imap';
import { IMAPError } from '../types/imap';
import {
  BULK_HEADER_NAMES,
  hasBulkHeaderSignal,
  headerValueFromText,
} from '../utils/bulk-mail';
import {
  PLAINTEXT_NOT_ALLOWED,
  PLAINTEXT_NOT_ALLOWED_MESSAGE,
  refusesPlaintext,
  resolveConnectionSecurity,
  starttlsUnavailableMessage,
} from '../utils/connection-security';
import { errorDiagnostic, failureCause } from '../utils/error-diagnostic';
import { GMAIL_CLASSIFICATION_CATEGORY_SLUGS } from '../utils/gmail-labels';
import { folderLogLabel, labelLogLabel } from '../utils/log-labels';
import { logger } from '../utils/logger';
import { messageIdKey } from '../utils/message-id';
import { createMutex, type Mutex } from '../utils/mutex';
import { withTimeout, withStallTimeout, isTimeoutError } from '../utils/timeout';
import { CERTIFICATE_UNTRUSTED, certificateUntrustedMessage, resolveTlsOptions, untrustedCertificateCode } from '../utils/tls';

import { AttachmentSizeLimitError } from './attachment-size-limit';
import { acquireConnectionSlot, type ConnectionPriority } from './connection-budget';
import { preferRawHeader, withHeaderNames } from './envelope-mapper';
import { expungeExactly } from './expunge-exactly';
import { GMAIL_NATIVE_CATEGORY_SLUGS, modifyGmailNativeCategories, type GmailNativeCategory } from './gmail-category-api';
import { AUTOMATIC_MAIL_HEADER_NAMES } from './header-stage';
import { isConnectionError, isAuthError, STARTTLS_UNAVAILABLE } from './imap-errors';
import { isSarvHost } from './label-strategy';
import { receivingAuthserv, writesTopmostAuthResults } from './receiving-authserv';

// Max time to wait for the OAuth bearer resolver (token refresh) during connect.
// It runs before any socket opens; a hung DNS/OAuth window must fail fast into the
// reconnect ladder instead of stalling the whole connect. Kept modest so
// resolveBearer + the connect bound below stays within callers' outer timeouts.
//
// DERIVED, not a second magic number: the token POST now aborts ITSELF at
// TOKEN_REQUEST_TIMEOUT_MS, and this race must stay strictly LARGER or it would
// fire first — rejecting us while leaving the HTTP request running, which is
// precisely the orphaned-refresh bug that got a rotating session revoked. This
// is now only a backstop for a resolver that hangs OUTSIDE the HTTP call (a
// wedged token-store read/write).
const RESOLVE_BEARER_TIMEOUT_MS = TOKEN_REQUEST_TIMEOUT_MS + 2_000;
// Ceiling for the whole-connect bound (socket + greeting + AUTHENTICATE). Caps the
// derived `connectionTimeout*2` so the inner connect timeout can't be configured
// above the callers' outer budgets (foreground/background/forceReconnect ~25s+),
// keeping the force-close-on-stall the first thing to fire in the common case.
const CONNECT_TIMEOUT_CEILING_MS = 22000;
// Max time to wait for a per-account connection slot before failing the connect
// (treated as a connection error → backoff). A held slot frees when its socket
// closes (force-closed on the connect timeout above), so a wait resolves quickly.
const CONNECT_BUDGET_WAIT_MS = 20000;

// A decoded attachment is bounded independently of its enclosing message. The
// wire allowance covers base64/QP expansion plus the other MIME headers/parts;
// metadata alone must never authorize an arbitrarily large download window.
const DEFAULT_ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024;
const ATTACHMENT_WIRE_ALLOWANCE = 1024 * 1024;
const MAX_ATTACHMENT_WIRE_BYTES = DEFAULT_ATTACHMENT_MAX_BYTES * 4 + ATTACHMENT_WIRE_ALLOWANCE;

/**
 * A message flag for a log line: a system flag (`\Seen`, `\Flagged`) as written,
 * any keyword as a `label#` hash. Keywords are how categories and tags reach the
 * server, so a custom one is a name the user chose.
 */
const flagLogText = (flag: string): string => (flag.startsWith('\\') ? flag : labelLogLabel(flag));

interface IdleHandlers {
  exists: (data: ExistsEvent) => void;
  flags: (data: FlagsEvent) => void;
  expunge: (data: ExpungeEvent) => void;
}

/**
 * Whether to open an IMPLICIT-TLS connection (SSL on port 993): only for
 * 'ssl' (see resolveConnectionSecurity — `security` wins, else legacy `secure`).
 */
export function resolveImplicitTls(config: { security?: 'ssl' | 'starttls' | 'none'; secure: boolean; authMethod?: string }): boolean {
  return resolveConnectionSecurity(config) === 'ssl';
}

/**
 * The ImapFlow options for a config's connection security (CASA M-5):
 *   ssl      → secure:true (doSTARTTLS must stay unset: ImapFlow throws
 *              "Misconfiguration" for secure + doSTARTTLS).
 *   starttls → secure:false, doSTARTTLS:true — the upgrade is REQUIRED. Without
 *              it ImapFlow continued in cleartext when STARTTLS was missing, so
 *              anyone on the path could strip the capability and read the
 *              password or OAuth token. ImapFlow checks this after CAPABILITY
 *              and before authenticating, so nothing secret is sent on failure.
 *   none     → secure:false, doSTARTTLS unset — opportunistic: upgrade when
 *              offered (false would refuse even an offered upgrade).
 */
export function imapFlowSecurityOptions(config: { security?: 'ssl' | 'starttls' | 'none'; secure: boolean; authMethod?: string }): {
  secure: boolean;
  doSTARTTLS?: true;
} {
  const security = resolveConnectionSecurity(config);
  if (security === 'ssl') return { secure: true };
  return security === 'starttls' ? { secure: false, doSTARTTLS: true } : { secure: false };
}

/** ImapFlow's refusal of a required STARTTLS (not advertised, or refused). */
function isImapFlowStarttlsRefusal(err: unknown): boolean {
  return err instanceof Error
    && (err as { tlsFailed?: unknown }).tlsFailed === true
    && /does not support STARTTLS/i.test(err.message);
}

/** A FETCH answer that carries none of what a message fetch always asks for: only flags changed. */
const isFlagNotice = (m: FetchMessageObject): boolean =>
  !m.envelope && !m.headers && !m.source && !m.bodyStructure && m.size === undefined && m.internalDate === undefined;

/**
 * The messages a fetch asked for. A server may tell of any message's flags in
 * between (RFC 3501, 7.4.2): taken for the message, that notice hid the text of
 * a new mail, and in a range it would be stored as a mail without a sender.
 * `uids`: what was asked for by number; null for a range.
 */
function askedFor(messages: FetchMessageObject[], uids: number[] | null): FetchMessageObject[] {
  if (!uids) return messages.filter((m) => !isFlagNotice(m));
  const requested = new Set(uids);
  const answered = new Set(messages.filter((m) => !isFlagNotice(m)).map((m) => m.uid));
  return messages.filter((m) => requested.has(m.uid) && (!isFlagNotice(m) || !answered.has(m.uid)));
}

/**
 * How long the connection that watches a mailbox waits after its last command
 * before it listens again (IDLE). A server tells of new mail only then, and the
 * library's 15 s made mail wait that long after every action or arrival. Longer
 * than the gaps inside one piece of work, so that is not cut up by an IDLE.
 */
export const WATCH_IDLE_DELAY_MS = 1_500;

/**
 * A bearer that could not be minted, re-thrown under this client's own code.
 * The token layer's error rides along as `cause`: its code is the only thing
 * that says whether the grant is revoked (latch, stop the reconnect ladder) or
 * the refresh merely failed to complete (keep retrying) — see
 * `oauthTokenErrorOf`. Dropping it is what kept the ladder POSTing a dead
 * refresh token after a password change.
 */
function oauthRefreshFailedError(err: unknown): IMAPError {
  return Object.assign(
    new IMAPError(`OAuth token refresh failed: ${(err as Error).message}`, 'OAUTH_REFRESH_FAILED'),
    { cause: err },
  );
}

export class ImapFlowClient extends EventEmitter implements IIMAPClient {
  private client: ImapFlow | null = null;
  private currentFolder: string | null = null;
  /**
   * Serializes every mailbox SELECT on this socket, and — via `withFolder` —
   * whole select-then-command sections. See `withFolder` for the bug this
   * closes; `folderLockHeld` is how a section re-enters without deadlocking.
   */
  private readonly mailboxMutex: Mutex = createMutex();
  private readonly folderLockHeld = new AsyncLocalStorage<true>();
  private connectionState: ConnectionState = 'disconnected';
  private capabilities: string[] = [];
  private shuttingDown = false;
  private idleHandlers: IdleHandlers | null = null;
  /** Host of the last connect() config — see IIMAPClient.host. */
  private connectedHost: string | null = null;
  private gmailResolveBearer: IMAPConfig['resolveBearer'];
  // Releases this connection's per-account budget slot (see connection-budget).
  // Set on acquire (before connect), cleared on any close path. Idempotent.
  private releaseBudget: (() => void) | null = null;
  // Connection-governor priority for THIS client's socket. The user-facing primary
  // / IDLE connection is 'foreground' (full cap, jumps the queue); pool bulk work
  // (drain/backfill/labels/prefetch) constructs with 'background' so it yields the
  // reserved headroom and never starves the primary. See connection-budget.ts.
  private readonly role: ConnectionPriority;
  get host(): string | null { return this.connectedHost; }

  constructor(options: { role?: ConnectionPriority } = {}) {
    super();
    this.role = options.role ?? 'foreground';
  }

  /** Suppress error logging/emission during intentional shutdown. */
  setShuttingDown(): void {
    this.shuttingDown = true;
  }

  // ========== Connection ==========

  async connect(config: IMAPConfig): Promise<void> {
    if (this.connectionState === 'connected' || this.connectionState === 'authenticated' || this.connectionState === 'selected') {
      logger.warn('Already connected to IMAP server');
      return;
    }
    // Re-entrancy guard: a second connect() while one is already in flight would
    // build a SECOND ImapFlow and overwrite this.client, orphaning the first
    // socket mid-handshake (a leaked connection against the per-account cap).
    // Callers must disconnect() first to reconnect; a concurrent connect is a bug.
    if (this.connectionState === 'connecting') {
      logger.warn('connect() called while already connecting — ignoring the duplicate');
      return;
    }

    // Connection security None is for a server on this computer only (CASA
    // 4.1.2). Refused here, before a bearer is minted or a socket opens, so no
    // path — a probe, a connect, the pool, a background sync — and no stale or
    // forged config can get an unencrypted session with a remote server. A
    // security refusal: latched, never re-dialled (isSecurityRefusalError).
    if (refusesPlaintext(config)) {
      logger.warn('Refused before connecting: connection security None is allowed only for a mail server on this computer');
      throw new IMAPError(PLAINTEXT_NOT_ALLOWED_MESSAGE, PLAINTEXT_NOT_ALLOWED);
    }

    if (config.authMethod === 'oauth2' && !config.accessToken && !config.resolveBearer) {
      throw new IMAPError('OAuth2 auth requested but no accessToken or resolveBearer', 'OAUTH_MISSING_TOKEN');
    }

    // Resolve a FRESH bearer per connect for OAuth accounts (done here, before
    // flipping to 'connecting', so a refresh failure leaves the client cleanly
    // disconnected). This is what makes pooled worker connections and reconnects
    // authenticate with a currently-valid token instead of the one captured when
    // the pool was first built — the root of the "Invalid or expired token"
    // pool failures. Falls back to the static accessToken when no resolver.
    let oauthAccessToken = config.accessToken;
    if (config.authMethod === 'oauth2' && config.resolveBearer) {
      try {
        // Bound the OAuth resolve: it runs BEFORE any socket opens, and a cold /
        // wedged DNS window (e.g. transient ENOTFOUND for the OAuth host) can make
        // it HANG rather than throw — which would stall the whole connect until the
        // caller's outer timeout, wasting a reconnect slot. Fail fast into the ladder.
        oauthAccessToken = await withTimeout(config.resolveBearer(), RESOLVE_BEARER_TIMEOUT_MS, 'OAuth token refresh timed out');
      } catch (err) {
        throw oauthRefreshFailedError(err);
      }
    }

    try {
      await this.establishWithToken(config, oauthAccessToken);
    } catch (err) {
      // The server REJECTED our token at AUTHENTICATE even though the lazy gate
      // handed us one it thought valid — clock skew, or a revoke-then-reissue on
      // the OAuth server. Force a token refresh and retry the connect ONCE (the
      // IMAP analog of the SMTP refresh-on-send). Only for OAuth accounts that can
      // refresh, and only on a genuine auth error — quota ("too many
      // connections"), connection, and timeout failures propagate unchanged so
      // the connection manager's own backoff/ladder handles them.
      if (config.authMethod === 'oauth2' && config.resolveBearer && isAuthError(err)) {
        logger.warn('IMAP auth rejected — force-refreshing the OAuth token and retrying connect once');
        let freshToken: string | undefined;
        try {
          freshToken = await withTimeout(config.resolveBearer(true), RESOLVE_BEARER_TIMEOUT_MS, 'OAuth token refresh timed out');
        } catch (refreshErr) {
          throw oauthRefreshFailedError(refreshErr);
        }
        await this.establishWithToken(config, freshToken);
      } else {
        throw err;
      }
    }
  }

  /**
   * Build the ImapFlow client for a resolved access token (or password) and
   * connect it. Split out of connect() so an OAuth auth rejection can retry it
   * once with a force-refreshed token without duplicating the setup.
   */
  private async establishWithToken(config: IMAPConfig, oauthAccessToken: string | undefined): Promise<void> {
    this.connectedHost = config.host;
    this.gmailResolveBearer = config.authMethod === 'oauth2' ? config.resolveBearer : undefined;
    this.connectionState = 'connecting';

    // Connection security (imapFlowSecurityOptions): implicit TLS for 'ssl', a
    // REQUIRED STARTTLS upgrade for 'starttls' (and legacy secure:false), an
    // opportunistic one only for the user's explicit 'none'.
    const security = imapFlowSecurityOptions(config);

    const options: ImapFlowOptions = {
      host: config.host,
      port: config.port,
      ...security,
      auth: config.authMethod === 'oauth2'
        ? { user: config.username, accessToken: oauthAccessToken }
        : { user: config.username, pass: config.password },
      // ImapFlow is noisy by default; route nothing unless we opt in.
      logger: false,
      // Enable QRESYNC (RFC 7162) when the server advertises it: ImapFlow then
      // ENABLEs it (a safe no-op otherwise), makes EXPUNGE responses carry the
      // UID, and — on a SELECT with (changedSince, uidValidity) — surfaces
      // `VANISHED (EARLIER)` as `expunge` events. That's how we detect messages
      // deleted while the app was away without a full-folder UID diff.
      qresync: true,
      connectionTimeout: config.connectionTimeout || 10000,
      greetingTimeout: config.connectionTimeout || 10000,
      // Keepalive: ImapFlow auto-IDLEs in the background while a mailbox is
      // open and re-issues IDLE every maxIdleTime — this is the ONLY keepalive
      // we rely on (the realtime manager no longer fires its own NOOP, which
      // used to break IDLE every 90s and cause reconnect flapping). 10 min sits
      // comfortably under the RFC 2177 ~29 min server IDLE timeout while keeping
      // the TCP path + NAT mapping warm, and matches how Apple Mail/Thunderbird
      // pace their refresh.
      maxIdleTime: 10 * 60 * 1000,
      ...(this.role === 'foreground' ? { autoIdleDelay: WATCH_IDLE_DELAY_MS } : {}),
      // Backstop for a dead socket: no bytes from the server for this long tears
      // the connection down so ConnectionManager rebuilds it. Must exceed
      // maxIdleTime (10 min) so a healthy IDLE refresh always resets it first;
      // 13 min gives the refresh room without letting a wedged socket linger.
      socketTimeout: 13 * 60 * 1000,
      // Certificate verification is always on, with the TLS 1.2 floor; a pinned
      // password account accepts exactly its approved certificate. The same
      // resolver the SMTP client uses. Plain data on the config, so every
      // pooled, background and reconnecting connection builds the same check.
      tls: resolveTlsOptions(config),
    };

    logger.info('IMAP config (ImapFlow)', {
      host: options.host,
      port: options.port,
      secure: options.secure,
      security: resolveConnectionSecurity(config),
      starttls: options.doSTARTTLS ? 'required' : options.secure ? 'n/a' : 'if offered',
      certificate: options.tls?.ca ? 'approved certificate only' : 'system trust',
    });

    const client = new ImapFlow(options);
    this.client = client;

    // Connection-level errors after connect() resolves are surfaced as events
    // (the connection manager listens and decides whether to reconnect).
    client.on('error', (err: Error) => {
      if (!this.shuttingDown) {
        // A connection-level drop ("Unexpected close", socket reset, etc.) is
        // expected on flaky networks/startup and the connection manager
        // reconnects (logging its own attempt) — log concisely at debug rather
        // than an ERROR + stack. Genuine (non-connection) errors stay loud.
        if (isConnectionError(err)) {
          logger.debug(`IMAP connection error (reconnecting): ${failureCause(err)}`);
        } else {
          logger.error('IMAP error (ImapFlow):', errorDiagnostic(err));
        }
        this.connectionState = 'error';
        this.emit('error', new IMAPError(err.message, 'CONNECTION_ERROR', err.message));
      }
    });

    client.on('close', () => {
      logger.info('IMAP connection closed (ImapFlow)');
      this.connectionState = 'disconnected';
      // Free this account's connection slot the moment the socket closes — the
      // one reliable release point (fires on graceful disconnect, force-close, and
      // server drop alike). Idempotent, so the catch below can also call it.
      this.releaseBudget?.();
      this.releaseBudget = null;
      this.emit('end');
    });

    try {
      // Acquire a per-account connection slot BEFORE opening the socket. This is
      // the ONE bound on the TOTAL sockets to this account (primary + pool + IDLE +
      // background + reconnect overlap) — it's what actually keeps Gmail under its
      // ~15 cap, instead of each source capping only itself. Rejects (→ treated as
      // a connection error, backed off) if no slot frees in time, rather than
      // opening past the cap.
      this.releaseBudget = await acquireConnectionSlot(config.host, config.username, CONNECT_BUDGET_WAIT_MS, this.role);

      // Bound the WHOLE connect, not just the socket+greeting. ImapFlow's
      // connectionTimeout/greetingTimeout (10s) cover the socket and server
      // greeting, but the AUTHENTICATE phase after that is bounded only by the
      // 13-minute socketTimeout. Near a server's per-account connection cap (Gmail
      // ~15) AUTH stalls, so a caller's outer withTimeout would fire and ABANDON
      // this await — leaving the socket half-open for up to 13 min, holding a slot
      // and deepening the "too many connections / Unexpected close" spiral. Timing
      // out here routes into the catch below, which force-closes the socket so a
      // stalled connect releases its slot immediately.
      //
      // IMPORTANT: this force-close is the AUTHORITATIVE leak-prevention and runs
      // whenever this inner timer fires — it does NOT depend on firing before any
      // outer caller timeout. Even if an outer withTimeout wins the race and
      // abandons the await, this timer still fires later and closes the socket, so
      // the slot is always reclaimed. The `min(...)` just keeps it at/under the
      // callers' budget (foreground/background/forceReconnect all use ≥ this) so in
      // the common case the specific "IMAP connect timed out" reason surfaces.
      const connectTimeoutMs = Math.min((config.connectionTimeout || 10000) * 2, CONNECT_TIMEOUT_CEILING_MS);
      await withTimeout(client.connect(), connectTimeoutMs, 'IMAP connect timed out');
    } catch (err) {
      this.connectionState = 'error';
      // Edge case for the "too many connections" spiral (rare but real): the
      // connect may have opened the TCP/TLS socket BEFORE failing — e.g. rejected
      // at AUTHENTICATE with "Too many simultaneous connections", or timed out
      // mid-AUTH (above) — and ImapFlow does not guarantee that socket is torn
      // down. Force-close it (logout() is wrong here — unauthenticated, and would
      // hang), drop its listeners so the dead socket can't fire a late
      // 'close'/'error' into the manager, and clear our ref. Without this a FAILED
      // or TIMED-OUT attempt can LEAK its own socket, which itself counts against
      // the server's per-account cap and deepens the spiral.
      try { client.close(); } catch { /* socket already gone */ }
      try { (client as unknown as EventEmitter).removeAllListeners(); } catch { /* ignore */ }
      // ImapFlow runs its greeting→AUTH sequence DETACHED (startSession is fired
      // without an await), so a connect we force-close here can still reject that
      // out-of-band chain a tick LATER — typically AuthenticationFailure("Already
      // logged out"). ImapFlow routes such a post-settlement error through
      // emitError → `emit('error')`; with the line above having removed every
      // listener, a listener-less 'error' emit THROWS (Node EventEmitter contract)
      // inside that fire-and-forget catch and surfaces as a process-level
      // "Unhandled rejection: Error: Already logged out". Re-attach a silent sink so
      // the dead client's late error is absorbed — we still detached from the
      // connection manager above, so this causes no spurious reconnect.
      try {
        (client as unknown as EventEmitter).on('error', () => {
          /* dead connect: ImapFlow's out-of-band teardown error, already handled */
        });
      } catch { /* ignore */ }
      this.client = null;
      // removeAllListeners above dropped the 'close' handler, so release the
      // connection slot here too (idempotent) — a failed/timed-out attempt must
      // never leak its slot against the account's budget.
      this.releaseBudget?.();
      this.releaseBudget = null;
      // A required STARTTLS the server would not do (or that was stripped on the
      // way) is a settled configuration fact, not a blip: say what happened and
      // what the user can do, under its own code so nothing retries it as a
      // network error or treats it as a rejected password.
      if (isImapFlowStarttlsRefusal(err)) {
        throw new IMAPError(starttlsUnavailableMessage('incoming', config.host), STARTTLS_UNAVAILABLE, (err as Error).message);
      }
      // The handshake refused the server's certificate (CASA 4.1.2): self-signed
      // or from an unknown issuer with no approved certificate, or not the one
      // the account approved. Settled until the user approves one, and the
      // password was never sent — the same treatment as the STARTTLS refusal.
      const certificateCode = untrustedCertificateCode(err);
      if (certificateCode) {
        throw new IMAPError(certificateUntrustedMessage('incoming', config.host, config.port), CERTIFICATE_UNTRUSTED, certificateCode);
      }
      // The connect sequence runs several commands (CAPABILITY, LOGIN, ENABLE
      // QRESYNC/CONDSTORE, NAMESPACE, ID…). A bare "Command failed" hides WHICH
      // one — route through toImapError so the message carries the server's
      // response text + the executed command (e.g. "NO … (cmd: A ENABLE …)").
      throw this.toImapError(err, 'CONNECTION_ERROR');
    }

    this.connectionState = 'authenticated';
    this.capabilities = [...client.capabilities.keys()].map((c) => c.toUpperCase());

    // Enable TCP-level keepalive on the underlying socket so the OS holds the
    // NAT/firewall mapping open with cheap probes (first probe after 60s idle),
    // instead of relying on application-level command traffic. This is what lets
    // a laptop that's "on and connected but idle" keep a live IDLE connection
    // rather than silently losing it to a middlebox timeout. Best-effort: guard
    // for older ImapFlow internals that may not expose the socket.
    try {
      (client as unknown as { socket?: { setKeepAlive?: (enable: boolean, initialDelay: number) => void } })
        .socket?.setKeepAlive?.(true, 60_000);
    } catch {
      // ignore — keepalive is an optimization, not required for correctness
    }
  }

  async disconnect(): Promise<void> {
    const client = this.client;
    if (!client || this.connectionState === 'disconnected') {
      return;
    }

    // logout() can hang on a dead socket — cap it, then force-close.
    try {
      await Promise.race([
        client.logout(),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ]);
    } catch {
      // ignore — falling through to force close
    }
    try {
      client.close();
    } catch {
      // socket already gone
    }

    // Release the connection slot NOW rather than waiting for the async 'close'
    // event — so a follow-on reconnect can reuse the slot immediately instead of
    // waiting out the budget. Idempotent with the 'close' handler.
    this.releaseBudget?.();
    this.releaseBudget = null;

    this.client = null;
    this.currentFolder = null;
    this.connectionState = 'disconnected';
  }

  isConnected(): boolean {
    if (this.connectionState !== 'authenticated' && this.connectionState !== 'selected') return false;
    // The socket can die out from under our state machine. A wedged FETCH is
    // recycled by close()ing the client (see op()), and until ImapFlow's 'close'
    // event lands our own `connectionState` still reads 'authenticated'. Callers
    // that gate on isConnected() then act on a corpse: background sync logs
    // "re-armed IDLE (socket alive)" and both IDLE and its polling fallback fail
    // with ImapFlow's own "Connection not available" — every cycle, for the life
    // of the session, leaving that account with NO live monitoring at all.
    //
    // So trust the client's own usability as well. `undefined` means a client
    // that doesn't report it (or a test double), which stays connected.
    const usable = (this.client as { usable?: boolean } | null | undefined)?.usable;
    return usable !== false;
  }

  private ensureConnected(): void {
    if (!this.isConnected() || !this.client) {
      throw new IMAPError('Not connected to IMAP server', 'NOT_CONNECTED');
    }
  }

  /**
   * The throw for an ImapFlow command that answered `false` (or nothing)
   * instead of throwing. ImapFlow catches every failure of STORE, COPY, MOVE,
   * EXPUNGE and SEARCH — the server's NO or BAD and a socket that died
   * mid-command alike — logs it and returns false. Read as a result, a refused
   * STORE looked applied, a refused MOVE looked moved and a failed SEARCH
   * looked like "no matches", so the queue deleted the user's action as done.
   * When the connection is gone by then this is a connection error (re-queued,
   * retried after reconnect, no retry burned); otherwise the server refused
   * (the retry ladder, then the Failed actions list).
   */
  private commandFailed(label: string, code: string, refused = `The server refused IMAP ${label}`): IMAPError {
    if (!this.isConnected()) return new IMAPError(`Connection not available: IMAP ${label} did not complete`, 'NOT_CONNECTED');
    return new IMAPError(refused, code);
  }

  /**
   * Convert an ImapFlow command error into an IMAPError that preserves the
   * server's real reason. ImapFlow throws a generic `Error('Command failed')`
   * for any tagged NO/BAD response and hangs the actual detail off
   * `responseStatus` (NO/BAD), `responseText` (server text) and
   * `executedCommand` (the command we sent). Without this those are lost and
   * every failure just reads "Command failed".
   */
  // Per-operation timeout. Every IMAP command is raced against this so a
  // half-dead socket can't hang a sync/flag/fetch for minutes. Kept well under
  // the socket timeout; the connection manager's reconnect ladder recovers.
  private static readonly OP_TIMEOUT_MS = 60_000;

  // Lightweight metadata commands (STATUS, and other cheap folder peeks) return
  // in well under a second on a healthy server — they don't fetch a byte of body.
  // Racing them at the full bulk-FETCH budget means a WEDGED metadata command
  // sits for a whole minute before the op() catch recycles the socket. Half the
  // budget still clears a genuinely slow-but-alive Gmail STATUS (seconds, not
  // tens of seconds) while cutting wedge-detection latency in half.
  private static readonly META_OP_TIMEOUT_MS = 30_000;

  // A command that STREAMS a message body (FETCH ... BODY[]) is the one command
  // whose duration is a property of the data, not of the server's health: a
  // 40 MB message cannot arrive in 60 seconds on any ordinary link. Racing it
  // against the flat budget above made every such message permanently
  // un-fetchable — the download was killed at 60s, the socket recycled as
  // "wedged", the item re-queued, and the next attempt restarted from byte zero
  // and died at exactly the same point, forever. So a streaming fetch is judged
  // on whether bytes are still ARRIVING rather than on the clock: silence for
  // STREAM_STALL_MS is a wedge, while a transfer that keeps delivering is left
  // alone up to STREAM_MAX_MS. Both are enforced by `withStallTimeout`.
  private static readonly STREAM_STALL_MS = 30_000;

  private static readonly STREAM_MAX_MS = 5 * 60_000;

  /** Race an ImapFlow command against OP_TIMEOUT_MS so nothing hangs forever. */
  private op<T>(label: string, promise: Promise<T>, ms = ImapFlowClient.OP_TIMEOUT_MS): Promise<T> {
    return this.guard(label, withTimeout(promise, ms, `IMAP ${label} timed out after ${ms}ms`));
  }

  /**
   * Race a command that STREAMS message data against a stall, not a deadline.
   * Use this for the message FETCH, whose duration scales with what it returns
   * (the size of a body, or how many messages' headers); every other command
   * is fixed-size work and belongs on `op`.
   *
   * Progress is the connection's cumulative received-byte counter. On a pooled
   * connection — which serves one fetch at a time — that is exactly this
   * transfer. On the shared primary, another command's bytes can also read as
   * progress; that can only ever DELAY a give-up, never cause a premature one,
   * and STREAM_MAX_MS still bounds it.
   */
  private opStreaming<T>(label: string, promise: Promise<T>): Promise<T> {
    return this.guard(label, withStallTimeout(promise, {
      stallMs: ImapFlowClient.STREAM_STALL_MS,
      maxMs: ImapFlowClient.STREAM_MAX_MS,
      progress: () => this.bytesReceived(),
      message: `IMAP ${label} timed out`,
    }));
  }

  /** Wedge-detection + tracing shared by `op` and `opStreaming`. */
  private guard<T>(label: string, wrapped: Promise<T>): Promise<T> {
    const started = Date.now();
    // A timed-out command is STILL in-flight on the socket (ImapFlow serializes
    // commands per connection), so every command queued behind it also times out
    // at ${ms}ms — for minutes, until the 3-min health-check / 13-min socket
    // timeout finally recycles. That is the "heavy-account timeout cascade".
    // Recycle the wedged connection immediately: close() drops the socket so
    // ImapFlow rejects the queued commands (fail-fast, not 60s each), the pool
    // evicts it, and the primary reconnects (rate-limited by the reconnect
    // backoff). Only on a TIMEOUT, never mid-shutdown or on an already-dead socket.
    void wrapped.catch((err) => {
      if (this.shuttingDown || this.connectionState === 'disconnected') return;
      if (!isTimeoutError(err)) return;
      // Our own timeout, worded by op/opStreaming: never a server's text.
      logger.warn(`${(err as Error).message} — recycling the wedged connection`);
      try { this.client?.close(); } catch { /* socket already gone */ }
    });
    // Trace EVERY IMAP command we issue, with timing. TRACE-level (the full
    // firehose): during a sync this fires per FETCH/SELECT/STATUS and would flood
    // even the debug log, so it's off at debug and only shows at
    // SARV_LOG_LEVEL=trace — the complete IMAP record for the mail-server team.
    // Separate (void) subscription: it only observes; the caller still gets
    // `wrapped` and owns the error, so this adds no unhandled rejection.
    if (logger.isLevelEnabled('trace')) {
      void wrapped.then(
        () => logger.trace(`IMAP ${label} (${Date.now() - started}ms)`),
        (e) => logger.trace(`IMAP ${label} FAILED (${Date.now() - started}ms): ${failureCause(e)}`),
      );
    }
    return wrapped;
  }

  private toImapError(err: unknown, code: string): IMAPError {
    const e = err as Error & {
      code?: string;
      responseStatus?: string;
      responseText?: string;
      executedCommand?: string;
      throttleReset?: number;
      authenticationFailed?: boolean;
      serverResponseCode?: string;
      mailboxMissing?: boolean;
    };
    const detail = [
      e?.responseStatus ? `${e.responseStatus}` : null,
      e?.responseText ?? null,
    ]
      .filter(Boolean)
      .join(' ');
    const cmd = e?.executedCommand ? ` (cmd: ${e.executedCommand})` : '';
    const message = detail ? `${e.message}: ${detail}${cmd}` : (e?.message ?? 'IMAP command failed');
    // Preserve ImapFlow's throttle signal so callers can honor the server's
    // suggested backoff instead of retrying blindly. ETHROTTLE wins over the
    // generic caller-supplied code.
    const imapError = new IMAPError(
      message,
      e?.code === 'ETHROTTLE' ? 'ETHROTTLE' : code,
      e?.responseText,
      e?.executedCommand,
      e?.responseStatus,
    );
    if (typeof e?.throttleReset === 'number') {
      (imapError as IMAPError & { throttleReset?: number }).throttleReset = e.throttleReset;
    }
    // ImapFlow marks a refused LOGIN / AUTHENTICATE with these, and the
    // bracketed code is not in `responseText`. Dropping them left only the
    // server's wording for isAuthError, which misses replies such as
    // Microsoft 365's "NO AUTHENTICATE failed." — and with it the re-auth
    // prompt, the connection manager's latch and the OAuth refresh-once retry.
    if (e?.authenticationFailed === true) imapError.authenticationFailed = true;
    if (typeof e?.serverResponseCode === 'string' && e.serverResponseCode) {
      imapError.serverResponseCode = e.serverResponseCode.toUpperCase();
    }
    if (e?.mailboxMissing === true) imapError.mailboxMissing = true;
    return imapError;
  }

  /**
   * Send NOOP to verify the connection is alive and reset the server idle timer.
   * Returns false instead of throwing so callers can use it as a liveness probe.
   */
  async noop(): Promise<boolean> {
    if (!this.client || !this.isConnected()) {
      return false;
    }
    try {
      await this.client.noop();
      return true;
    } catch (err) {
      logger.warn(`NOOP failed: ${failureCause(err)}`);
      return false;
    }
  }

  /**
   * Bytes read off this socket so far, from ImapFlow's own counter. Cumulative
   * and never reset here, so a caller can sample it to tell a transfer that is
   * merely slow from one that has hung — see `withStallTimeout`. Returns NaN
   * (deliberately not 0) when there is no client to ask: a constant would look
   * like a permanent stall, whereas NaN is read as "no reading available".
   */
  bytesReceived(): number {
    try {
      return this.client?.stats().received ?? Number.NaN;
    } catch {
      return Number.NaN;
    }
  }

  // ========== Folder Operations ==========

  async listFolders(): Promise<IMAPFolder[]> {
    this.ensureConnected();
    return this.buildFolderTree(await this.listMailboxes('LIST'));
  }

  /** Every mailbox of the account, or a throw: "no answer" is not "no folders". */
  private async listMailboxes(label: string): Promise<ListResponse[]> {
    const list: unknown = await this.op(label, this.client!.list());
    if (!Array.isArray(list)) throw this.commandFailed(label, 'LIST_FAILED');
    return list as ListResponse[];
  }

  private buildFolderTree(list: ListResponse[]): IMAPFolder[] {
    const byPath = new Map<string, IMAPFolder>();
    for (const item of list) {
      byPath.set(item.path, {
        name: item.name,
        path: item.path,
        delimiter: item.delimiter || '/',
        specialUse: item.specialUse || (item.flags?.has('\\Inbox') ? '\\Inbox' : null),
        subscribed: item.subscribed ?? false,
        selectable: !item.flags?.has('\\Noselect'),
        children: [],
      });
    }

    const roots: IMAPFolder[] = [];
    for (const item of list) {
      const node = byPath.get(item.path)!;
      const parent = item.parentPath ? byPath.get(item.parentPath) : undefined;
      if (parent) parent.children.push(node);
      else roots.push(node);
    }
    return roots;
  }

  async selectFolder(folderPath: string): Promise<FolderStatus> {
    this.ensureConnected();
    return this.openFolder(folderPath);
  }

  async selectFolderWithCondstore(folderPath: string): Promise<FolderStatus> {
    this.ensureConnected();
    // ImapFlow auto-enables CONDSTORE when available, so mailboxOpen already
    // returns highestModseq — no separate code path needed.
    const status = await this.openFolder(folderPath);
    if (status.highestModseq) {
      logger.debug(`CONDSTORE: ${folderLogLabel(folderPath)} highestModseq=${status.highestModseq}`);
    }
    return status;
  }

  /**
   * Cheapest possible "make sure this mailbox is selected" for latency-sensitive
   * flag ops (read/star). Two round-trips are shaved vs. `selectFolder`:
   *  - if the live connection is ALREADY open on this exact mailbox, no-op (skip
   *    the redundant SELECT) — uses ImapFlow's own `mailbox.path` as the truth so
   *    it stays correct across reconnects (a dropped socket clears `mailbox`);
   *  - otherwise SELECT but skip the follow-up STATUS(unseen) round-trip, which a
   *    flag op never reads.
   */
  async ensureFolderSelected(folderPath: string): Promise<void> {
    this.ensureConnected();
    const openMailbox = (this.client as any)?.mailbox;
    if (openMailbox && openMailbox.path === folderPath) return;
    await this.openFolder(folderPath, undefined, { withUnseen: false });
  }

  /**
   * Run `fn` with `folderPath` SELECTed and GUARANTEED to stay selected for the
   * whole of it — the only safe way to issue more than one command against a
   * mailbox on a shared connection.
   *
   * `SELECT` is connection state, not a command argument: every command after it
   * is interpreted against whatever mailbox the socket last selected. So a
   * caller doing `selectFolder(X)` then `fetchAllUIDs(X)` is only correct if
   * nothing re-selects in the gap — and on this app's PRIMARY connection things
   * routinely do. The realtime manager re-selects the IDLE-monitored folder from
   * its poll timer, its flag-sync timer, and `reselectMonitoredFolder()` after
   * any foreground op; a flag reconcile, a drain or a Gmail-label repair is
   * running folder-scoped work on that same socket at the same time. The loser
   * of that race used to enumerate the WRONG mailbox and report it as this
   * folder's (see `ensureCurrentFolder` for what that cost us), and now fails
   * outright with MAILBOX_MISMATCH — correct, but it means the reconcile,
   * deletion sweep or drain simply did not run, and mail silently stops agreeing
   * with the server.
   *
   * Holding the mutex across select+work is what actually removes the race: a
   * barging `selectFolder` QUEUES behind the section instead of landing inside
   * it. Opportunistic re-selects (the realtime timers) need no change — they
   * wait their turn automatically because every select goes through the same
   * lock.
   *
   * Reentrant: `fn` may call `selectFolder`/`withFolder` on this same client
   * (a nested helper re-asserting its folder is normal) without deadlocking —
   * the AsyncLocalStorage flag marks the section's async context as already
   * holding the lock. It does NOT make the client reentrant across connections:
   * each client has its own lock.
   */
  async withFolder<T>(
    folderPath: string,
    fn: () => Promise<T>,
    opts?: { select?: boolean },
  ): Promise<T> {
    this.ensureConnected();
    // `select: false` is for a section that issues its OWN specialised SELECT
    // (the QRESYNC resynchronising select, whose VANISHED response is the whole
    // point of it) — it takes the lock without spending a redundant round-trip
    // on a plain SELECT that the section is about to replace.
    const shouldSelect = opts?.select !== false;
    const body = async (): Promise<T> => {
      if (shouldSelect) await this.ensureFolderSelected(folderPath);
      return fn();
    };
    // Already inside this connection's section — the lock is ours; run inline
    // (re-asserting the mailbox, a no-op when it is already the selected one).
    if (this.folderLockHeld.getStore()) return body();
    return this.mailboxMutex.runExclusive(() => this.folderLockHeld.run(true, body));
  }

  /**
   * Every SELECT on this socket funnels through here, and takes the mailbox
   * lock — that is what makes a `withFolder` section uninterruptible. Inside
   * such a section the lock is already ours, so re-select directly.
   */
  private async openFolder(
    folderPath: string,
    extraOpts?: { changedSince?: bigint; uidValidity?: bigint },
    opts?: { withUnseen?: boolean },
  ): Promise<FolderStatus> {
    if (this.folderLockHeld.getStore()) {
      return this.openFolderUnlocked(folderPath, extraOpts, opts);
    }
    return this.mailboxMutex.runExclusive(() =>
      this.folderLockHeld.run(true, () => this.openFolderUnlocked(folderPath, extraOpts, opts)),
    );
  }

  private async openFolderUnlocked(
    folderPath: string,
    extraOpts?: { changedSince?: bigint; uidValidity?: bigint },
    opts?: { withUnseen?: boolean },
  ): Promise<FolderStatus> {
    let mbox;
    try {
      mbox = await this.op('SELECT', this.client!.mailboxOpen(folderPath, { readOnly: false, ...extraOpts }));
    } catch (err) {
      throw this.toImapError(err, 'SELECT_FOLDER_ERROR');
    }
    this.currentFolder = folderPath;
    this.connectionState = 'selected';

    // mailboxOpen doesn't report unseen; fetch it via STATUS (best-effort).
    // Latency-sensitive callers that don't need the count (flag ops via
    // ensureFolderSelected) pass withUnseen:false to skip this extra round-trip.
    let unseen = 0;
    if (opts?.withUnseen !== false) {
      try {
        const st = await this.op(
          'STATUS',
          this.client!.status(folderPath, { unseen: true }),
          ImapFlowClient.META_OP_TIMEOUT_MS,
        );
        // ImapFlow 2 returns false when STATUS has no response. This count is
        // best-effort here, so leave the fallback at zero.
        if (st) unseen = st.unseen ?? 0;
      } catch {
        // some servers reject STATUS on the selected mailbox — leave at 0
      }
    }

    return {
      path: folderPath,
      uidValidity: Number(mbox.uidValidity),
      uidNext: mbox.uidNext,
      messages: mbox.exists,
      recent: 0,
      unseen,
      permanentFlags: mbox.permanentFlags ? [...mbox.permanentFlags] : [],
      readOnly: mbox.readOnly ?? false,
      highestModseq: mbox.highestModseq ? Number(mbox.highestModseq) : undefined,
    };
  }

  getCurrentFolder(): string | null {
    return this.currentFolder;
  }

  async getFolderStatus(
    folderPath: string,
  ): Promise<{ uidNext: number; messages: number; uidValidity: number; unseen: number; highestModseq?: number }> {
    this.ensureConnected();
    const st = await this.op('STATUS', this.client!.status(folderPath, {
      messages: true,
      uidNext: true,
      uidValidity: true,
      unseen: true,
      // CONDSTORE (RFC 7162). This is the only STATUS item that moves on a
      // \Flagged change: `unseen` and `messages` are both blind to a star being
      // removed in webmail, which left non-INBOX folders unable to notice it at
      // all (IDLE watches INBOX only). Safe to request unconditionally —
      // ImapFlow drops the item unless the server advertises CONDSTORE, so a
      // server without it still answers the other four rather than failing the
      // whole STATUS.
      highestModseq: true,
    }), ImapFlowClient.META_OP_TIMEOUT_MS);
    // An answer without the count is not an answer of 0: a caller deletes a
    // folder, or takes local mail for gone, on "the server says it is empty".
    if (!st || typeof st.messages !== 'number') {
      throw new IMAPError('STATUS returned no mailbox data', 'STATUS_ERROR');
    }
    return {
      uidNext: st.uidNext ?? 0,
      messages: st.messages,
      uidValidity: Number(st.uidValidity ?? 0),
      unseen: st.unseen ?? 0,
      // BigInt on the wire; narrowed to number for parity with the rest of the
      // codebase (FolderRecord.highestModseq, getCurrentMailboxState). Modseqs
      // scale with mailbox activity, so 2^53 is not a practical ceiling.
      highestModseq: st.highestModseq ? Number(st.highestModseq) : undefined,
    };
  }

  /**
   * Mailbox storage quota (RFC 2087). ImapFlow returns `storage.usage`/`.limit`
   * already converted to BYTES (it multiplies the 1024-byte wire units), or
   * `false` when QUOTA isn't advertised. Best-effort: a server that NOs the
   * command must NOT error the caller — we just report "no quota info" (null).
   */
  async getQuota(path = 'INBOX'): Promise<{ used: number; limit: number } | null> {
    this.ensureConnected();
    try {
      const res: any = await this.op('QUOTA', this.client!.getQuota(path));
      const storage = res && res.storage;
      if (!storage) return null;
      const used = Number(storage.usage) || 0;
      const limit = Number(storage.limit) || 0;
      if (limit <= 0) return null; // unlimited / not meaningful — nothing to show
      return { used, limit };
    } catch (err) {
      logger.debug(`getQuota failed (ignored): ${failureCause(err)}`); // low-frequency call
      return null;
    }
  }

  // ========== Message Fetch ==========

  async fetchMessages(range: string, options?: FetchOptions): Promise<IMAPMessage[]> {
    this.ensureCurrentFolder();
    return this.fetchInternal(range, false, options);
  }

  async fetchMessagesByUID(uids: number[], options?: FetchOptions): Promise<IMAPMessage[]> {
    this.ensureCurrentFolder();
    if (uids.length === 0) return [];
    return this.fetchInternal(uids, true, options);
  }

  async getNewMessages(sinceUID: number, options?: FetchOptions): Promise<IMAPMessage[]> {
    this.ensureCurrentFolder();
    return this.fetchInternal(`${sinceUID + 1}:*`, true, options);
  }

  /**
   * Fetch messages in the closed UID range `[loUid, hiUid]` (inclusive). The
   * BOUNDED, downward counterpart to getNewMessages — the historical backfill
   * pages older mail by fetching one bounded UID window at a time. A bounded
   * `UID FETCH lo:hi` is served fine even by servers that reject an unbounded
   * `FETCH 1:*` (see fetchFlagsOnly). Empty ranges (loUid > hiUid) short-circuit.
   */
  async fetchMessagesByUidRange(loUid: number, hiUid: number, options?: FetchOptions): Promise<IMAPMessage[]> {
    this.ensureCurrentFolder();
    if (loUid > hiUid || hiUid < 1) return [];
    return this.fetchInternal(`${Math.max(1, loUid)}:${hiUid}`, true, options);
  }

  async fetchMessage(uid: number, options?: FetchOptions): Promise<IMAPMessage | null> {
    const messages = await this.fetchMessagesByUID([uid], options);
    return messages.length > 0 ? messages[0] : null;
  }

  /**
   * Assert a mailbox is selected, and — when the caller names one — that it is
   * THAT mailbox, judged by ImapFlow's live `mailbox.path` rather than by this
   * class's own `currentFolder` bookkeeping.
   *
   * The distinction is the whole point. `currentFolder` is set by openFolder and
   * cleared on disconnect, so it records what we last MEANT to select. The live
   * `mailbox` is what the connection actually has open, and the two come apart
   * whenever a connection is recycled mid-operation — which this app does
   * routinely, on every wedged-command timeout. A stale-but-non-null
   * `currentFolder` then let a whole-mailbox enumeration run against a DIFFERENT
   * mailbox and report the result as this folder's.
   *
   * That is not a hypothetical: on 2026-09-13 a reconcile of a 917-message
   * folder enumerated INBOX instead and came back with 24,662 UIDs. Every
   * downstream guard PASSED, because a wrong list that is far LARGER than the
   * folder looks complete — `serverUidsSet.size >= serverExists` held, the
   * local-max-UID check held (985 < 27394) — and 410 live messages were
   * classified as server-side deletions and removed. An unreadable answer and a
   * true answer were the same value; only identity could tell them apart.
   */
  private ensureCurrentFolder(expectedPath?: string): string {
    this.ensureConnected();
    const livePath = (this.client as { mailbox?: { path?: string } })?.mailbox?.path;
    if (typeof livePath !== 'string' || livePath.length === 0) {
      throw new IMAPError('No folder selected', 'NO_FOLDER_SELECTED');
    }
    const wanted = expectedPath ?? this.currentFolder;
    if (wanted && livePath !== wanted) {
      throw new IMAPError(
        `Mailbox mismatch: connection has "${livePath}" selected, not "${wanted}"`,
        'MAILBOX_MISMATCH',
      );
    }
    return livePath;
  }

  private async fetchInternal(
    range: string | number[],
    useUid: boolean,
    options?: FetchOptions,
  ): Promise<IMAPMessage[]> {
    const selected = this.ensureCurrentFolder();
    const uidValidity = this.getCurrentMailboxState()?.uidValidity;
    let messages;
    try {
      const fetching = this.client!.fetchAll(
        range,
        {
          uid: true,
          flags: true,
          internalDate: true,
          size: true,
          envelope: true,
          bodyStructure: options?.fetchBodyStructure !== false,
          source: !!options?.fetchBody,
          // Gmail labels (X-GM-LABELS). On Gmail, ONE message lives in every
          // mailbox it is labelled with, so the historical download runs over the
          // All Mail superset once instead of re-fetching it per label — but
          // without the labels every such message is filed under All Mail ONLY
          // and is invisible in INBOX, Starred and the user's own labels. This is
          // the metadata that puts it in the right folders. Free on a fetch we
          // are already issuing, and only requested when the server advertises
          // the extension (never sent to a plain IMAP server).
          ...(this.supportsGmailLabels() ? { labels: true } : {}),
          // Fetch the key headers alongside the parsed envelope. ImapFlow's
          // `envelope` is occasionally empty (some servers return an ENVELOPE
          // this parser can't map) — without a fallback that stores blank
          // from/subject and a synthetic message-id. toIMAPMessage falls back
          // to these raw headers. (References is also envelope-omitted and
          // needed for threading.)
          // The bulk-mail names come from BULK_HEADER_NAMES rather than being
          // spelled out again: a header the detector reads but the fetch does
          // not ask for is a signal that silently never fires.
          headers: [
            'from', 'to', 'cc', 'bcc', 'reply-to', 'subject', 'date', 'message-id', 'in-reply-to', 'references',
            ...BULK_HEADER_NAMES,
            // RFC 8058. `list-unsubscribe` itself already rides in on
            // BULK_HEADER_NAMES (the bulk detector reads it), but the -Post
            // companion is not a bulk signal and nothing else asks for it —
            // and without it every message reads as "page, not one-click",
            // because the ONLY evidence a POST is permitted is this header.
            'list-unsubscribe-post',
            // Mail authentication verdicts, written by the receiving server. A
            // header-only sync is the common path, so unless these ride along
            // with the envelope the client never learns whether SPF / DKIM /
            // DMARC passed — see IMAPMessage.authHeaders.
            'authentication-results', 'arc-authentication-results', 'received-spf',
            // The spam filter's header stage: an upstream filter's verdict, and
            // the Received trace for the connecting client's address when the
            // SPF headers above do not name it — see spam-signals / origin-ip.
            ...SPAM_HEADER_NAMES,
            'received',
            // Whether an automatic answer may go back (see header-stage's automaticReplyOf).
            ...AUTOMATIC_MAIL_HEADER_NAMES,
            // The sender's OpenPGP key (Autocrypt Level 1). Only messages that
            // carry one pay for it; the keyring learns the key from here.
            'autocrypt',
          ],
        },
        { uid: useUid },
      );
      // Judged on stalls, not on a flat clock (see `opStreaming`). `source`
      // above makes this a whole-message download, whose duration is a property
      // of the message. A header fetch scales the same way, with the NUMBER of
      // messages: on 2026-11-12 imap.sarv.com took about a second per header, so
      // a 100-message drain batch needed ~100s and a flat 60s budget killed it
      // on every attempt — the batch was thrown away, the connection recycled,
      // and the same batch retried forever while new mail never arrived. A fetch
      // that is still delivering messages is slow, not wedged; a silent one now
      // fails at the stall window, sooner than the flat budget did.
      messages = await this.opStreaming(options?.fetchBody ? 'FETCH (body)' : 'FETCH', fetching);
    } catch (err) {
      throw this.toImapError(err, 'FETCH_ERROR');
    }

    this.ensureCurrentFolder(selected);
    const rawMapped = askedFor(messages, useUid && Array.isArray(range) ? range : null).map((m) => this.toIMAPMessage(m));
    const mapped = options?.discoverCategories === false ? rawMapped : await this.attachGmailCategories(rawMapped, selected, uidValidity);

    // ImapFlow has no markSeen option on fetch, so emulate it by adding \Seen.
    if (options?.markSeen && mapped.length > 0) {
      try {
        await this.op('STORE +\\Seen', this.client!.messageFlagsAdd(
          mapped.map((m) => m.uid),
          ['\\Seen'],
          { uid: true },
        ));
        mapped.forEach((m) => {
          if (!m.flags.includes('\\Seen')) m.flags.push('\\Seen');
        });
      } catch (err) {
        logger.warn(`markSeen failed: ${failureCause(err)}`);
      }
    }

    return mapped;
  }

  /** One bounded Promotions query per UID batch; other native Gmail tabs are categorized by AI. */
  private async attachGmailCategories<T extends { uid: number }>(rows: T[], folderPath: string, uidValidity?: number): Promise<Array<T & { categories?: string[]; gmailCategoriesKnown?: boolean }>> {
    if (!this.supportsGmailLabels() || rows.length === 0) return rows;
    const result = rows.map((row) => ({ ...row, gmailCategoriesKnown: false } as T & { categories?: string[]; gmailCategoriesKnown?: boolean }));
    if (!uidValidity || uidValidity <= 0) return result; // unknown mailbox identity cannot authorize a UID search
    await this.withFolder(folderPath, async () => {
      for (let start = 0; start < result.length; start += 500) {
        if (this.getCurrentMailboxState()?.uidValidity !== uidValidity) throw new IMAPError('Mailbox identity changed during Gmail category discovery', 'UIDVALIDITY_MISMATCH');
        const batch = result.slice(start, start + 500);
        const requested = new Set(batch.map((row) => row.uid).filter((uid) => Number.isSafeInteger(uid) && uid > 0));
        if (requested.size === 0) continue;
        const categoriesByUid = new Map([...requested].map((uid) => [uid, [] as string[]]));
        try {
          for (const category of GMAIL_CLASSIFICATION_CATEGORY_SLUGS) {
            // ImapFlow's typed gmraw compiles to X-GM-RAW; UID criterion and
            // uid:true both matter (SEARCH sequence numbers are not message UIDs).
            const matches = await this.op('UID SEARCH Gmail category', this.client!.search({ uid: [...requested].join(','), gmraw: `category:${category}` }, { uid: true }));
            if (!Array.isArray(matches)) throw new IMAPError('Gmail category query did not return a UID set', 'GMAIL_CATEGORY_DISCOVERY_FAILED');
            this.ensureCurrentFolder(folderPath);
            if (this.getCurrentMailboxState()?.uidValidity !== uidValidity) throw new IMAPError('Mailbox identity changed during Gmail category discovery', 'UIDVALIDITY_MISMATCH');
            for (const uid of matches) {
              if (!requested.has(uid)) throw new IMAPError('Gmail category query returned an out-of-batch UID', 'GMAIL_CATEGORY_DISCOVERY_FAILED');
              categoriesByUid.get(uid)!.push(category);
            }
          }
          // Publish only complete discovery: a partial/failing query is unknown,
          // never evidence that the remaining messages lack Promotions.
          for (const row of batch) {
            row.categories = categoriesByUid.get(row.uid) ?? [];
            row.gmailCategoriesKnown = true;
          }
        } catch (error) {
          if (error instanceof IMAPError && ['MAILBOX_MISMATCH', 'UIDVALIDITY_MISMATCH'].includes(error.code)) throw error;
          logger.warn('Gmail native category discovery failed; automatic categorization deferred');
          if (!this.isConnected()) break;
        }
      }
    });
    return result;
  }

  private toIMAPMessage(m: FetchMessageObject): IMAPMessage {
    const env = m.envelope || {};
    const headers = m.headers;

    // Addresses envelope-first, with a raw-header fallback for the fields
    // ImapFlow drops when it can't parse a server's ENVELOPE. The subject and
    // the names are TEXT, and come from the raw header wherever it has them:
    // see preferRawHeader for what a server's ENVELOPE does to them.
    const rawFrom = this.headerValue(headers, 'from');
    // Recover a display name that an unquoted comma split across ENVELOPE entries
    // (e.g. `From: Google Cloud Platform, and APIs <addr>`), the way Gmail/webmail
    // do — from the RAW From header. See recoverFromDisplayName.
    const from = withHeaderNames(
      this.recoverFromDisplayName(rawFrom, env.from?.length ? this.mapAddresses(env.from) : this.headerAddresses(headers, 'from')),
      rawFrom,
    );
    const addressField = (list: MessageAddressObject[] | undefined, name: string): EmailAddress[] =>
      list?.length ? withHeaderNames(this.mapAddresses(list), this.headerValue(headers, name)) : this.headerAddresses(headers, name);
    const to = addressField(env.to, 'to');
    const cc = addressField(env.cc, 'cc');
    const bcc = addressField(env.bcc, 'bcc');
    const replyTo = addressField(env.replyTo, 'reply-to');
    const rawSubject = this.headerValue(headers, 'subject');
    const subject = preferRawHeader(rawSubject, env.subject);
    const serverSubject = env.subject ?? rawSubject;
    const envDate = this.readableDate(env.date) ?? this.readableDate(this.headerValue(headers, 'date'));
    const authserv = receivingAuthserv(this.connectedHost);

    return {
      uid: m.uid,
      seqNo: m.seq,
      flags: m.flags ? [...m.flags] : [],
      date: m.internalDate ? new Date(m.internalDate) : (envDate ?? new Date()),
      size: m.size ?? 0,
      // Bulk/list mail signal (RFC 2919/2369/2076). Gmail suppresses its
      // subject-based thread fallback for bulk mail so recurring newsletters /
      // digests with identical subjects never collapse into one giant thread.
      // We carry the flag through to threading (see thread-resolver Path 3).
      isBulk: this.detectBulk(headers),
      authHeaders: extractAuthHeaderBlock(headers),
      // Whose verdict in that block to believe: the receiving server's, when
      // this provider's authserv-id is known (see receiving-authserv).
      ...(authserv ? { authserv } : {}),
      ...(writesTopmostAuthResults(this.connectedHost) ? { topmostAuthIsServers: true as const } : {}),
      // The fetched header fields, verbatim, for the header-only stages that
      // run at ingest (spam signals, origin IP). Only the fields asked for
      // above — a few hundred bytes — never the whole message.
      rawHeaders: headers ? headers.toString('utf8') : undefined,
      // Gmail labels, when the server sent them. ImapFlow surfaces X-GM-LABELS
      // as a Set; normalise to a plain array so downstream code (and the fake
      // server in tests) can treat it as data. Absent on non-Gmail servers.
      ...(m.labels ? { labels: [...m.labels] } : {}),
      envelope: {
        messageId: env.messageId || this.headerValue(headers, 'message-id') || '',
        inReplyTo: this.resolveInReplyTo(env.inReplyTo, headers),
        references: this.parseReferences(headers),
        subject,
        // Only where they differ: the id made up for a message without a
        // Message-ID is a hash over this, and must stay the one stored.
        ...(serverSubject && serverSubject !== subject ? { serverSubject } : {}),
        from,
        replyTo,
        to,
        cc,
        bcc,
        date: envDate,
      },
      bodyStructure: m.bodyStructure
        ? this.convertBodyStructure(m.bodyStructure)
        : ({} as BodyStructure),
      // LOSSLESS byte preservation: the raw MIME source is bytes in the message's
      // OWN charset(s)/transfer-encoding — decoding it as UTF-8 here destroys any
      // non-UTF-8 body (Windows-1252, ISO-8859-1, CJK, binary CTE) into mojibake
      // BEFORE mailparser can decode the declared charset. 'latin1' maps each byte
      // 1:1 to a char, so the exact bytes survive; the parser reconstructs them via
      // Buffer.from(body, 'latin1') and decodes the real charset.
      body: m.source ? m.source.toString('latin1') : undefined,
      bodyParts: {},
    };
  }

  private mapAddresses(addrs?: MessageAddressObject[]): EmailAddress[] {
    if (!addrs) return [];
    return addrs.map((a) => ({ name: a.name ?? null, address: a.address || '' }));
  }

  /**
   * In-Reply-To from the header block the FETCH asked for, and from the
   * ENVELOPE only when there is no block. The raw header is what the message
   * says; the ENVELOPE is the server's reading of it, and a server that puts
   * the Message-ID in the In-Reply-To slot turned every message into "a reply
   * to itself" — a spam signal, charged to all mail from that server. When
   * the block is there and has no In-Reply-To, the message is not a reply,
   * whatever the ENVELOPE claims.
   */
  private resolveInReplyTo(envelopeValue: string | undefined, headers: Buffer | undefined): string | null {
    if (headers && headers.length > 0) {
      return this.normalizeInReplyTo(this.headerValue(headers, 'in-reply-to') ?? undefined);
    }
    return this.normalizeInReplyTo(envelopeValue);
  }

  private normalizeInReplyTo(value?: string): string | null {
    if (!value) return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    return trimmed.startsWith('<') ? trimmed : `<${trimmed.replace(/^<|>$/g, '')}>`;
  }

  /**
   * Extract a single header's value from the raw header block, unfolding
   * continuation lines. Returns null when absent. Shared by every header
   * fallback so the folded-line handling lives in one place.
   */
  /**
   * Recover a From display name that an unquoted comma split across ENVELOPE
   * entries. An RFC-violating header like
   *   From: Google Cloud Platform, and APIs <CloudPlatform-noreply@google.com>
   * makes the server's ENVELOPE parse the name as two addresses, so reading
   * `from[0]` shows a truncated "and APIs". Mail clients (Gmail, our webmail)
   * instead read the RAW header: with a SINGLE `<addr>`, the display name is
   * everything before it — commas and all. So when the raw From line resolves to
   * exactly one address, rebuild a single sender {name-before-<, addr}.
   *
   * Guarded: only fires for a single `<addr>` whose address matches the
   * envelope's sender (or when the envelope found no address at all), so a
   * genuine multi-address From (rare) is left untouched. The name is kept RAW —
   * envelope-mapper RFC2047-decodes it downstream. A header that is not UTF-8
   * is left alone too: its name is lost, the ENVELOPE's may not be.
   */
  private recoverFromDisplayName(rawFrom: string | null, envFrom: EmailAddress[]): EmailAddress[] {
    if (!rawFrom || rawFrom.includes('\uFFFD')) return envFrom;
    const firstLt = rawFrom.indexOf('<');
    const lastLt = rawFrom.lastIndexOf('<');
    if (firstLt < 0 || firstLt !== lastLt) return envFrom; // 0 or >1 addresses → leave as-is
    const gt = rawFrom.indexOf('>', lastLt);
    if (gt < 0) return envFrom;
    const address = rawFrom.slice(lastLt + 1, gt).trim();
    if (!address || !address.includes('@')) return envFrom;
    const envAddr = (envFrom.find((a) => a.address)?.address || '').toLowerCase();
    if (envAddr && envAddr !== address.toLowerCase()) return envFrom; // different sender → leave
    let name = rawFrom.slice(0, firstLt).trim().replace(/,\s*$/, '').trim();
    if (name.startsWith('"') && name.endsWith('"')) name = name.slice(1, -1).trim();
    return [{ name: name || null, address }];
  }

  /**
   * True when the message carries mailing-list / bulk-mail headers. The rules
   * live in `bulkHeaderSignals` so the importance scorer cannot drift from what
   * sync decided; this end only supplies the lookup over its own Buffer.
   *
   * Used to suppress the subject-based thread fallback for newsletters/digests
   * (Gmail parity), so many same-subject bulk mails never merge into one thread.
   */
  private detectBulk(headers: Buffer | undefined): boolean {
    if (!headers) return false;
    return hasBulkHeaderSignal((name) => this.headerValue(headers, name));
  }

  /** One header's unfolded value. The parsing lives in `headerValueFromText`,
   *  shared with the callers that hold headers as text rather than a Buffer. */
  private headerValue(headers: Buffer | undefined, name: string): string | null {
    if (!headers) return null;
    return headerValueFromText(headers.toString('utf8'), name);
  }

  private parseReferences(headers?: Buffer): string[] {
    const value = this.headerValue(headers, 'references');
    if (!value) return [];
    return value
      .split(/\s+/)
      .map((r) => r.trim())
      .filter((r) => r.startsWith('<'));
  }

  /**
   * Parse an address-list header (e.g. From) into EmailAddress[]. Raw names
   * are decoded downstream. Used only as an envelope fallback.
   */
  private headerAddresses(headers: Buffer | undefined, name: string): EmailAddress[] {
    const value = this.headerValue(headers, name);
    if (!value) return [];
    return parseAddressHeader(value, { flatten: true })
      .filter(({ address }) => !!address)
      .map(({ name: person, address }) => ({ name: person || null, address }));
  }

  /** ImapFlow hands over a Date header it cannot parse as its text: that is no date, never an Invalid Date. */
  private readableDate(value: Date | string | null | undefined): Date | null {
    if (!value) return null;
    const d = new Date(value);
    return isNaN(d.getTime()) ? null : d;
  }

  /**
   * Convert ImapFlow's MessageStructureObject (type is full "text/plain") into
   * our BodyStructure (separate type/subtype, parts instead of childNodes).
   */
  private convertBodyStructure(node: MessageStructureObject): BodyStructure {
    const [type, subtype] = (node.type || 'text/plain').split('/');
    const isMultipart = type === 'multipart' || Array.isArray(node.childNodes);
    return {
      type: type || 'text',
      subtype: subtype || (isMultipart ? 'mixed' : 'plain'),
      params: node.parameters || {},
      id: node.id || null,
      description: node.description || null,
      encoding: node.encoding || '7bit',
      size: node.size || 0,
      lines: node.lineCount,
      disposition: node.disposition
        ? { type: node.disposition, params: node.dispositionParameters || {} }
        : null,
      // Part number for a later BODY[part] fetch of just this attachment.
      part: (node as { part?: string }).part,
      parts: node.childNodes
        ? node.childNodes.map((c) => this.convertBodyStructure(c))
        : undefined,
    };
  }

  /**
   * Download one MIME part by number (BODY[part]) for a UID, returning DECODED
   * bytes. ImapFlow's `download` already reverses the transfer-encoding, so the
   * collected stream IS the raw file — no base64/QP handling here. The folder
   * must already be selected by the caller. Returns null if the part is missing.
   */
  async downloadPart(uid: number, part: string, options?: { maxBytes?: number; signal?: AbortSignal; timeoutMs?: number; onProgress?: (transferredBytes: number) => void }): Promise<Buffer | null> {
    this.ensureConnected();
    const bounded = options?.maxBytes !== undefined || options?.signal !== undefined || options?.timeoutMs !== undefined;
    const maxBytes = options?.maxBytes ?? DEFAULT_ATTACHMENT_MAX_BYTES;
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error('Invalid attachment byte limit');
    if (options?.signal?.aborted) throw new Error('Attachment scan cancelled');
    let content: any;
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stopReason: Error | undefined;
    let rejectStopped: (error: Error) => void = () => {};
    const stopped = new Promise<never>((_resolve, reject) => { rejectStopped = reject; });
    // The initial command retains the mailbox lock until ImapFlow's guarded
    // operation finishes. Once it yields a stream, cancellation destroys that
    // stream and races its next chunk so a stalled attachment cannot retain
    // selected content indefinitely.
    void stopped.catch(() => {});
    const stop = (error: Error) => {
      if (stopReason) return;
      stopReason = error;
      content?.destroy?.();
      rejectStopped(error);
    };
    const abort = () => stop(new Error('Attachment scan cancelled'));
    options?.signal?.addEventListener('abort', abort, { once: true });
    const timeoutMs = Math.max(1, Math.min(options?.timeoutMs ?? 90_000, 90_000));
    const timer = bounded ? setTimeout(() => stop(new Error('Attachment scan download timed out')), timeoutMs) : undefined;
    timer?.unref();
    try {
      // Some servers repeat the first 64 KiB when BODY[part]<offset.length>
      // asks for a later window. The resulting decoded file can have the right
      // size but a repeated prefix and no tail. Keep ImapFlow's mature MIME
      // decoder, but fit this part in ONE window: no part can exceed its
      // immutable enclosing RFC822.SIZE. One sentinel byte makes even a part
      // occupying the complete message terminate after the initial fetch.
      const metadata = await this.op('ATTACHMENT_SIZE', this.client!.fetchOne(String(uid),
        { uid: true, size: true }, { uid: true }), Math.min(timeoutMs, ImapFlowClient.META_OP_TIMEOUT_MS));
      if (stopReason) throw stopReason;
      const messageSize = metadata && metadata.size;
      // MIME-header probes have a tiny decoded limit even when their enclosing
      // message contains large files. Their header output is still capped below.
      const headerSection = /^(?:\d+(?:\.\d+)*\.mime|header)$/i.test(part);
      const wireLimit = headerSection ? MAX_ATTACHMENT_WIRE_BYTES
        : Math.min(MAX_ATTACHMENT_WIRE_BYTES, maxBytes * 4 + ATTACHMENT_WIRE_ALLOWANCE);
      if (!metadata || metadata.uid !== uid || typeof messageSize !== 'number' || !Number.isSafeInteger(messageSize) || messageSize <= 0) {
        throw new Error('Attachment message size is unavailable');
      }
      if (messageSize > wireLimit) throw new AttachmentSizeLimitError('Attachment message exceeds the download byte limit');
      // ImapFlow's limiter truncates at maxBytes. Request one sentinel byte so
      // our actual-byte check can distinguish a complete part from truncation,
      // while bounding the upstream decoding pipeline as well as this collector.
      const downloadOptions = { uid: true, maxBytes: maxBytes + 1, chunkSize: messageSize + 1 };
      // The initial window now contains the complete encoded file. Ordinary
      // user opens therefore use the same progress watchdog as full bodies:
      // a large transfer that keeps receiving bytes may exceed sixty seconds.
      // Scanner/explicitly bounded reads retain their short absolute deadline.
      const download = this.client!.download(String(uid), part, downloadOptions);
      const dl: any = await (bounded
        ? this.op('DOWNLOAD', download, Math.min(timeoutMs, ImapFlowClient.OP_TIMEOUT_MS))
        : this.opStreaming('DOWNLOAD', download));
      content = dl && dl.content;
      if (stopReason) { content?.destroy?.(); throw stopReason; }
      if (!content) return null;
      const iterator = (content as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
      for (;;) {
        const next = await Promise.race([iterator.next(), stopped]);
        if (next.done) break;
        const buffer = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
        bytes += buffer.length;
        if (bytes > maxBytes) {
          buffer.fill(0);
          throw new AttachmentSizeLimitError('Attachment exceeds the scan byte limit');
        }
        chunks.push(buffer);
        options?.onProgress?.(bytes);
      }
      return Buffer.concat(chunks);
    } catch (error) {
      content?.destroy?.();
      for (const chunk of chunks) chunk.fill(0);
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      options?.signal?.removeEventListener('abort', abort);
      for (const chunk of chunks) chunk.fill(0);
    }
  }

  /**
   * Download one MIME part WITHOUT reversing its transfer encoding.
   *
   * For a part whose `Content-Transfer-Encoding` header lies. A base64 decoder
   * keeps only alphabet characters, so raw HTML text mislabelled `base64`
   * decodes to junk (`<p><span style=…` came out as 7 bytes under libbase64
   * 1.3.0, about half its length under 1.3.1). These are the bytes Gmail shows
   * for such a message.
   */
  async downloadPartRaw(uid: number, part: string): Promise<Buffer | null> {
    this.ensureConnected();
    const msg: any = await this.op(
      'FETCH_RAW_PART',
      this.client!.fetchOne(String(uid), { bodyParts: [part] }, { uid: true }),
    );
    const parts = msg?.bodyParts;
    if (!parts) return null;
    // ImapFlow hands back a Map; tolerate a plain object from a fake/other impl.
    const content = typeof parts.get === 'function' ? parts.get(part) : parts[part];
    return content ? Buffer.from(content) : null;
  }

  // ========== Flag-only fetches ==========

  /**
   * Flags for a known UID set, fetched in bounded batches.
   *
   * Batched because the servers this exists for are exactly the ones that
   * reject an unbounded fetch: imap.sarv.com answers "Command failed" to
   * `FETCH 1:*` on a 2.8k-message INBOX while serving ranges fine. Passing the
   * whole UID set as one command hit the same wall.
   *
   * Each batch is addressed as a UID RANGE (`min:max` of the slice) rather than
   * a comma-joined list, so the command stays short whatever the batch size;
   * UIDs missing from the range simply return nothing. Sorting keeps the ranges
   * tight.
   *
   * A failing batch is logged and skipped rather than aborting the call — every
   * batch that lands still reconciles its slice, which beats the all-or-nothing
   * behaviour this replaces.
   */
  async fetchFlagsOnly(
    uids: number[],
    onBatch?: () => void,
    expectedPath?: string,
  ): Promise<Array<{ uid: number; flags: string[]; labels?: string[]; categories?: string[]; gmailCategoriesKnown?: boolean }>> {
    // Anchored for the same reason as fetchAllUIDs: these flags are applied to
    // local rows BY UID, so a wrong mailbox silently rewrites this folder's
    // read/starred state from another folder's — the 2026-09-13 reconcile read
    // 24,662 flags from INBOX while reconciling a 917-message folder.
    const selected = this.ensureCurrentFolder(expectedPath);
    const uidValidity = this.getCurrentMailboxState()?.uidValidity;
    if (uids.length === 0) return [];

    const BATCH = 500;
    const sorted = [...uids].sort((a, b) => a - b);
    const out: Array<{ uid: number; flags: string[]; labels?: string[]; categories?: string[]; gmailCategoriesKnown?: boolean }> = [];
    let failedBatches = 0;

    for (let i = 0; i < sorted.length; i += BATCH) {
      // The connection can be recycled mid-loop (STATUS-wedge recycle, socket
      // end): `this.client` goes null and every remaining batch would just
      // null-deref `.fetchAll` — the "Cannot read properties of null" spam. Once
      // the socket is gone the whole set must be re-read after reconnect, so stop
      // and surface ONE clean connection error the caller re-queues, instead of
      // logging a cryptic crash per batch. Capture a stable non-null ref for the
      // call (no `!` that lies about the runtime state).
      const client = this.client;
      if (!client || !this.isConnected()) {
        throw new IMAPError('Not connected to IMAP server', 'NOT_CONNECTED');
      }
      // Reconnecting is not enough — a recycled connection comes back with
      // whatever mailbox the next caller selected, and the batches after that
      // point would report another folder's flags under this folder's UIDs.
      this.ensureCurrentFolder(selected);
      const slice = sorted.slice(i, i + BATCH);
      const range = `${slice[0]}:${slice[slice.length - 1]}`;
      try {
        const list = await this.op(
          'FETCH flags (batch)',
          client.fetchAll(range, { uid: true, flags: true, ...(this.supportsGmailLabels() ? { labels: true } : {}) }, { uid: true }),
        );
        for (const m of list) {
          if (m.uid > 0) out.push({ uid: m.uid, flags: m.flags ? [...m.flags] : [], ...(this.supportsGmailLabels() ? { labels: [...((m as { labels?: Set<string> }).labels ?? [])] } : {}) });
        }
        // Progress heartbeat for a pooled caller: a batch completed, so the
        // connection is alive and making progress — refresh stuck-eviction.
        onBatch?.();
      } catch (err) {
        // A CONNECTION error mid-batch (socket dropped, op timeout) means the rest
        // would fail identically — abort the whole call so the caller re-queues,
        // rather than logging one warn per doomed batch. A per-batch SERVER error
        // ("Command failed" on a range) is isolated: skip it, keep what lands.
        if (isConnectionError(err)) throw err;
        failedBatches++;
        logger.warn(`Batched FLAGS fetch failed for UID range ${range}: ${failureCause(err)}`);
      }
    }

    if (failedBatches > 0) {
      logger.warn(
        `Batched FLAGS fetch on ${folderLogLabel(this.currentFolder)}: ${failedBatches} batch(es) failed; `
        + `got flags for ${out.length}/${uids.length} uids`,
      );
    }
    return this.attachGmailCategories(out, selected, uidValidity);
  }

  /**
   * Gmail labels for the whole open mailbox (`FETCH 1:* (X-GM-LABELS)`).
   *
   * Deliberately labels-ONLY: it exists to REPAIR rows that were downloaded from
   * the All Mail superset before labels were fetched, and are therefore filed
   * under All Mail alone — present on disk but missing from INBOX, Starred and
   * the user's own labels. Re-downloading those messages would cost a full sync;
   * their labels cost a few bytes each. Empty array on a non-Gmail server so the
   * caller needs no capability check.
   */
  async fetchAllLabels(expectedPath?: string): Promise<Array<{ uid: number; labels: string[]; categories?: string[]; gmailCategoriesKnown?: boolean }>> {
    const selected = this.ensureCurrentFolder(expectedPath);
    const uidValidity = this.getCurrentMailboxState()?.uidValidity;
    if (!this.supportsGmailLabels()) return [];
    let rows: Array<{ uid: number; labels: string[] }>;
    try {
      const list = await this.op(
        'FETCH labels',
        this.client!.fetchAll('1:*', { uid: true, labels: true } as any, { uid: false }),
      );
      rows = list
        .filter((m) => m.uid > 0)
        .map((m) => ({ uid: m.uid, labels: (m as { labels?: Set<string> }).labels ? [...(m as { labels: Set<string> }).labels] : [] }));
    } catch (err) {
      throw this.toImapError(err, 'FETCH_LABELS_ERROR');
    }
    // Outside the catch so a mismatch surfaces as MAILBOX_MISMATCH rather than
    // being relabelled a fetch failure. Labels are filed against local rows BY
    // UID, so a set harvested from a re-selected mailbox re-files this folder's mail.
    this.ensureCurrentFolder(selected);
    return this.attachGmailCategories(rows, selected, uidValidity);
  }

  async fetchAllFlags(expectedPath?: string): Promise<Array<{ uid: number; flags: string[]; labels?: string[]; categories?: string[]; gmailCategoriesKnown?: boolean }>> {
    const selected = this.ensureCurrentFolder(expectedPath);
    const uidValidity = this.getCurrentMailboxState()?.uidValidity;
    let rows: Array<{ uid: number; flags: string[]; labels?: string[]; categories?: string[]; gmailCategoriesKnown?: boolean }>;
    try {
      const list = await this.op('FETCH flags', this.client!.fetchAll('1:*', { uid: true, flags: true, ...(this.supportsGmailLabels() ? { labels: true } : {}) }, { uid: false }));
      rows = list
        .filter((m) => m.uid > 0)
        .map((m) => ({ uid: m.uid, flags: m.flags ? [...m.flags] : [], ...(this.supportsGmailLabels() ? { labels: [...((m as { labels?: Set<string> }).labels ?? [])] } : {}) }));
    } catch (err) {
      throw this.toImapError(err, 'FETCH_FLAGS_ERROR');
    }
    // Same anchoring as fetchFlagsOnly, and outside the catch for the same reason:
    // flags land on local rows by UID.
    this.ensureCurrentFolder(selected);
    return this.attachGmailCategories(rows, selected, uidValidity);
  }

  async fetchAllUIDs(expectedPath?: string): Promise<number[]> {
    // Anchored: a UID set is only meaningful as THIS folder's UID set, and the
    // callers that diff it against local rows delete what is missing from it.
    const selected = this.ensureCurrentFolder(expectedPath);
    // Prefer a real `UID SEARCH ALL` — it returns the complete UID set in one
    // compact response and is far lighter than streaming a `FETCH 1:*` over the
    // whole (possibly 20k+) mailbox. Some servers (observed on Sarv's INBOX)
    // reject the large sequence `FETCH 1:*` with "Command failed" while happily
    // answering SEARCH. Fall back to the FETCH form if SEARCH is unavailable.
    let uids: number[] | false | undefined;
    try {
      uids = await this.op('UID SEARCH ALL', this.client!.search({ all: true }, { uid: true }));
    } catch (searchErr) {
      const msg = (searchErr as Error)?.message ?? String(searchErr);
      // On a TIMEOUT (heavy/slow account), the connection is already struggling —
      // escalating to the far heavier whole-mailbox `FETCH 1:*` just times out too
      // (another 60s that stays in-flight and wedges every command queued behind
      // it → the "heavy-account timeout cascade"). Abort instead: deletion
      // reconcile is a best-effort background pass and safely retries next cycle
      // (a PARTIAL uid set is never used, so skipping is the correct/safe choice).
      if ((searchErr as { isTimeout?: boolean })?.isTimeout === true || /timed out/i.test(msg)) {
        logger.warn(`UID SEARCH ALL timed out — skipping whole-folder UID enumeration this cycle (not escalating to FETCH 1:*)`);
        throw this.toImapError(searchErr, 'FETCH_UIDS_ERROR');
      }
      // SEARCH was REJECTED (some servers don't implement SEARCH ALL). Fall back to
      // FETCH, but CHUNK by UID range so no single command enumerates the whole
      // (possibly huge) mailbox in one 60s-bounded op.
      logger.warn(`UID SEARCH ALL failed (rejected) — falling back to chunked UID FETCH: ${failureCause(searchErr)}`);
      return await this.fetchAllUidsChunked(selected);
    }
    // OUTSIDE the catch, deliberately. The connection can be recycled and
    // re-selected WHILE the search is in flight, so the answer has to be
    // re-attributed to the mailbox it came from — checking only before the
    // round-trip guards the wrong instant. A mismatch must ABORT: if this threw
    // inside the try it would read as "SEARCH failed" and escalate to the chunked
    // FETCH fallback, re-asking the same wrong mailbox.
    this.ensureCurrentFolder(selected);
    if (uids === undefined) {
      // An absent reply is not an empty mailbox. Reconcile callers delete rows
      // missing from this set, so abort and retry on the next cycle.
      throw new IMAPError('UID SEARCH ALL returned no result', 'FETCH_UIDS_ERROR');
    }
    const found = Array.isArray(uids) ? uids.filter((u) => u > 0) : [];
    if (found.length > 0 || (Array.isArray(uids) && this.mailboxIsEmpty())) return found;
    // ImapFlow answers a refused SEARCH with false, and one that found nothing
    // with an empty list. Neither says that a mailbox with messages is empty.
    logger.warn(`UID SEARCH ALL ${uids === false ? 'was refused' : 'found nothing in a mailbox that has messages'} — falling back to chunked UID FETCH`);
    return await this.fetchAllUidsChunked(selected);
  }

  /** Whether the server itself reports 0 messages for the selected mailbox: the only proof of an empty one. */
  private mailboxIsEmpty(): boolean {
    return this.getCurrentMailboxState()?.exists === 0;
  }

  /**
   * The messages of a range, or a throw: an answer that is not a list, or an
   * empty one for a mailbox that has messages, would tell callers that mail is
   * gone from the server, and they delete local rows on that.
   */
  private async listRange(label: string, range: string, query: FetchQueryObject, uid: boolean): Promise<FetchMessageObject[]> {
    const list: unknown = await this.op(label, this.client!.fetchAll(range, query, { uid }));
    if (!Array.isArray(list)) throw this.commandFailed(label, 'FETCH_UIDS_ERROR');
    return list as FetchMessageObject[];
  }

  /** Enumerate every UID via ranged `UID FETCH` chunks (bounded per op), for
   *  servers that reject `SEARCH ALL` / `FETCH 1:*`. A chunk failure throws — the
   *  caller must never diff local rows against a PARTIAL server set (missing uids
   *  read as mass deletions). */
  private async fetchAllUidsChunked(expectedPath: string): Promise<number[]> {
    const uidNext = (this.client as { mailbox?: { uidNext?: number } })?.mailbox?.uidNext;
    const hi = typeof uidNext === 'number' && uidNext > 1 ? uidNext - 1 : 0;
    if (hi <= 0) {
      // No known upper bound — one bounded attempt at the whole range.
      const list = await this.listRange('FETCH uids', '1:*', { uid: true }, false);
      this.ensureCurrentFolder(expectedPath);
      return this.uidsOf(list);
    }
    const CHUNK = 3000;
    const listed: FetchMessageObject[] = [];
    for (let lo = 1; lo <= hi; lo += CHUNK) {
      const range = `${lo}:${Math.min(lo + CHUNK - 1, hi)}`;
      const list = await this.listRange(`FETCH uids ${range}`, range, { uid: true }, true);
      // Per chunk, not just once: a mid-enumeration re-select would otherwise
      // splice another mailbox's UIDs into this folder's set.
      this.ensureCurrentFolder(expectedPath);
      listed.push(...list);
    }
    return this.uidsOf(listed);
  }

  private uidsOf(list: FetchMessageObject[]): number[] {
    const uids = list.map((m) => m.uid).filter((u) => u > 0);
    this.requireAnyOrEmptyMailbox(uids.length);
    return uids;
  }

  /** "Nothing listed" is believed only of a mailbox that itself reports 0 messages. */
  private requireAnyOrEmptyMailbox(listed: number): void {
    if (listed > 0 || this.mailboxIsEmpty()) return;
    throw new IMAPError('The server listed no messages in a mailbox that has some', 'FETCH_UIDS_ERROR');
  }

  /**
   * `UID SEARCH SINCE <date>` — the complete UID set of messages received on or
   * after `since` in the current folder. The windowed counterpart to
   * fetchAllUIDs: for large mailboxes we reconcile only the recent window, where
   * the whole-mailbox SEARCH ALL / FETCH 1:* returns partial lists or times out.
   * SEARCH SINCE stays compact (a month of mail) so it completes reliably.
   */
  async fetchUidsSince(since: Date, expectedPath?: string): Promise<number[]> {
    const selected = this.ensureCurrentFolder(expectedPath);
    let uids: number[] | false | undefined;
    try {
      uids = await this.op('UID SEARCH SINCE', this.client!.search({ since }, { uid: true }));
    } catch (err) {
      throw this.toImapError(err, 'FETCH_UIDS_SINCE_ERROR');
    }
    // The windowed reconcile deletes local rows missing from this set, so it must
    // be re-attributed to the mailbox it actually came from.
    this.ensureCurrentFolder(selected);
    if (uids === undefined) {
      // An absent reply cannot be treated as an empty window during deletion
      // reconciliation; leave local mail intact and retry later.
      throw new IMAPError('UID SEARCH SINCE returned no result', 'FETCH_UIDS_SINCE_ERROR');
    }
    // false is a refused SEARCH; a window with no mail in it is an empty list.
    if (!Array.isArray(uids)) throw this.commandFailed('UID SEARCH SINCE', 'FETCH_UIDS_SINCE_ERROR');
    return uids.filter((u) => u > 0);
  }

  /**
   * Map every message's Message-ID → UID for the current folder, by fetching
   * envelopes directly. This is the RELIABLE way to locate a message by its
   * Message-ID on servers whose HEADER MESSAGE-ID SEARCH is unsupported/unindexed
   * (e.g. some Dovecot/custom IMAPs return no hits) — which otherwise leaves
   * deleted-locally messages on the server to be re-synced back. Keys are the
   * bracket-stripped, lower-cased id so both `<id>` and `id` forms match.
   *
   * `options.recent` bounds the scan to the newest N messages, for the caller
   * that only asks "is the message I just sent already filed here?". The full
   * `1:*` envelope fetch costs one envelope per message in the mailbox, so on a
   * large Sent folder it ran past the 60s op timeout — which recycles the
   * connection as wedged, killing the APPEND that was about to run on it. The
   * copy was never uploaded, and the retry wedged another connection a minute
   * later, indefinitely. A message just accepted by SMTP can only be among the
   * newest, so the window answers the same question in bounded time.
   */
  async fetchMessageIdToUidMap(
    expectedPath?: string,
    options?: { recent?: number },
  ): Promise<Map<string, number>> {
    const listed = await this.listUidsByMessageId(expectedPath, options?.recent);
    return new Map([...listed].map(([mid, uids]) => [mid, uids[uids.length - 1]]));
  }

  /**
   * The same with every UID of a Message-ID: two messages can carry the same id,
   * and a caller that acts on "the" message must be able to see that there is no
   * such thing.
   */
  async fetchMessageIdToUidsMap(
    expectedPath?: string,
    options?: { recent?: number },
  ): Promise<Map<string, number[]>> {
    return this.listUidsByMessageId(expectedPath, options?.recent);
  }

  private async listUidsByMessageId(expectedPath?: string, recent?: number): Promise<Map<string, number[]>> {
    const selected = this.ensureCurrentFolder(expectedPath);
    const range = this.recentSequenceRange(recent);
    const list = await this.listRange(`FETCH msgid-map ${range}`, range, { uid: true, envelope: true }, false);
    // Callers use this map to EXPUNGE on the server — a UID resolved against the
    // wrong mailbox would delete an unrelated message.
    this.ensureCurrentFolder(selected);
    // And a "not there" from it uploads a second copy, so nothing listed must mean nothing there.
    this.requireAnyOrEmptyMailbox(list.length);
    const map = new Map<string, number[]>();
    for (const m of list) {
      const mid = messageIdKey(m.envelope?.messageId);
      if (!mid || !(m.uid > 0)) continue;
      const uids = map.get(mid);
      if (!uids) map.set(mid, [m.uid]);
      else if (uids[uids.length - 1] !== m.uid) uids.push(m.uid);
    }
    return map;
  }

  /**
   * `1:*`, or a sequence range covering just the newest `recent` messages.
   *
   * The mailbox's live EXISTS count (kept current by untagged EXISTS) is all
   * this needs. When the server has not given one, or the mailbox is smaller
   * than the window, the whole mailbox IS the window — a scan we cannot bound
   * is better made complete than made silently partial, since a caller reading
   * a truncated map concludes the message is absent.
   */
  private recentSequenceRange(recent?: number): string {
    if (!recent || recent <= 0) return '1:*';
    const exists = (this.client as { mailbox?: { exists?: number } })?.mailbox?.exists;
    if (typeof exists !== 'number' || exists <= recent) return '1:*';
    return `${exists - recent + 1}:*`;
  }

  // ========== CONDSTORE ==========

  supportsCondstore(): boolean {
    return this.capabilities.includes('CONDSTORE');
  }

  supportsQresync(): boolean {
    return this.capabilities.includes('QRESYNC');
  }

  /**
   * QRESYNC (RFC 7162) resynchronising SELECT: opens `folderPath` passing the
   * client's last-known `(uidValidity, modseq)` so the server replies with
   * `VANISHED (EARLIER) <uids>` for every message expunged since — i.e. deletions
   * that happened while the app was away. ImapFlow surfaces those as `expunge`
   * events (with `uid`), which we collect for the duration of the open. Returns
   * the folder status plus the vanished UIDs so the caller can delete them
   * locally without a whole-folder UID diff. Only meaningful when
   * supportsQresync() is true and a prior modseq exists.
   */
  async selectFolderWithQresync(
    folderPath: string,
    uidValidity: number,
    modseq: number,
  ): Promise<{ status: FolderStatus; vanishedUids: number[] }> {
    this.ensureConnected();
    const vanishedUids: number[] = [];
    const onExpunge = (payload: { uid?: number; vanished?: boolean } | undefined): void => {
      // During a QRESYNC SELECT every expunge event is a server-side deletion to
      // reflect (VANISHED EARLIER). Collect the UID; ignore seq-only events.
      if (payload && typeof payload.uid === 'number' && payload.uid > 0) {
        vanishedUids.push(payload.uid);
      }
    };
    this.client!.on('expunge', onExpunge);
    try {
      const status = await this.openFolder(folderPath, {
        changedSince: BigInt(modseq),
        uidValidity: BigInt(uidValidity),
      });
      return { status, vanishedUids };
    } finally {
      this.client!.removeListener('expunge', onExpunge);
    }
  }

  /**
   * CONDSTORE state of the CURRENTLY-open mailbox: its `highestModseq` and
   * `uidValidity` as reported at SELECT time. Read straight off ImapFlow's live
   * `mailbox` object (the same one `mailboxOpen` returned), so it always
   * reflects the folder syncFlags is about to reconcile. Returns null when no
   * mailbox is open or the server didn't report a modseq — callers treat that
   * as "delta not eligible" and take the full path.
   */
  getCurrentMailboxState(): { path?: string; highestModseq?: number; uidValidity?: number; exists?: number; uidNext?: number } | null {
    const mbox = this.client?.mailbox;
    if (!mbox) return null;
    return {
      // The path of the mailbox ACTUALLY selected on this connection. Callers
      // compare it to the folder they think they're syncing — a mismatch means a
      // folder-selection race (e.g. IDLE re-selected INBOX under a sync), and any
      // flag/deletion reconciliation would run against the WRONG folder's data.
      path: typeof mbox.path === 'string' ? mbox.path : undefined,
      highestModseq: mbox.highestModseq ? Number(mbox.highestModseq) : undefined,
      uidValidity: mbox.uidValidity ? Number(mbox.uidValidity) : undefined,
      // Current message count in the open mailbox (kept live by EXISTS events).
      // Lets deletion detection tell a COMPLETE server UID list from a truncated
      // fetch: when we received as many UIDs as the mailbox claims to hold, the
      // fetch didn't get cut short.
      exists: typeof mbox.exists === 'number' ? mbox.exists : undefined,
      // The next UID this mailbox will hand out. Nothing in this folder can ever
      // carry a UID at or above it, which makes it an independent check on a UID
      // set's PROVENANCE — not just its completeness.
      uidNext: typeof mbox.uidNext === 'number' ? mbox.uidNext : undefined,
    };
  }

  async fetchFlagsChangedSince(modseq: number): Promise<FlagChange[]> {
    const selected = this.ensureCurrentFolder();
    const uidValidity = this.getCurrentMailboxState()?.uidValidity;
    if (!this.supportsCondstore()) {
      throw new IMAPError('Server does not support CONDSTORE', 'CONDSTORE_NOT_SUPPORTED');
    }
    const list = await this.op('FETCH CHANGEDSINCE', this.client!.fetchAll(
      '1:*',
      { uid: true, flags: true, ...(this.supportsGmailLabels() ? { labels: true } : {}) },
      { uid: false, changedSince: BigInt(modseq) },
    ));
    const results = list
      .filter((m) => m.uid > 0)
      .map((m) => ({
        uid: m.uid,
        flags: m.flags ? [...m.flags] : [],
        ...(this.supportsGmailLabels() ? { labels: [...((m as { labels?: Set<string> }).labels ?? [])] } : {}),
        modseq: m.modseq ? Number(m.modseq) : 0,
      }));
    logger.debug(`CONDSTORE: ${results.length} messages changed since modseq ${modseq}`);
    this.ensureCurrentFolder(selected);
    return this.attachGmailCategories(results, selected, uidValidity);
  }

  // ========== Append ==========

  async appendMessage(
    folderPath: string,
    rawMessage: string | Buffer,
    flags?: string[],
  ): Promise<number | undefined> {
    this.ensureConnected();
    const res = await this.op('APPEND', this.client!.append(
      folderPath,
      rawMessage,
      flags && flags.length > 0 ? flags : undefined,
    ));
    // ImapFlow answers an APPEND it could not send (the session was no longer
    // authenticated: the socket went) with false, and a server NO with a
    // throw. Read as a result, the false was a draft "saved to the server" and
    // a Sent copy "uploaded" that never were (see commandFailed). A uid of
    // undefined is still a success: the server gave no APPENDUID.
    if (!res) throw this.commandFailed('APPEND', 'APPEND_FAILED');
    return res.uid ? res.uid : undefined;
  }

  // ========== Message Flags ==========

  /**
   * Send a flag STORE for `uids`, and answer the ones this mailbox does not hold.
   *
   * A server answers OK to a STORE whose UIDs name no message, and that happens in
   * two ways: another client moved the message away, or this session has not been
   * told yet of a message another connection already saw arrive (a pooled session
   * learns of new mail with its next command). The messages it did change it names in
   * untagged FETCH answers. For one it did not name: look whether it is there, and if
   * not, catch the session up and look again. The STORE then goes out once more for
   * those that are there: the look itself may be what told this session of them, and
   * a mark that is set already is not harmed. Counting them as done left the reply of
   * a conversation opened the moment it came unread on the server.
   */
  private async storeFlags(label: string, uids: number[], send: (uids: number[]) => Promise<boolean>): Promise<{ done: boolean; missing: number[] }> {
    const client = this.client!;
    // A connection that reports no answers gives nothing to compare with.
    if (typeof client.on !== 'function') return { done: await this.op(label, send(uids)) === true, missing: [] };
    const named = new Set<number>();
    const onFlags = (event: { uid?: number }) => { if (event.uid) named.add(event.uid); };
    client.on('flags', onFlags);
    try {
      if (await this.op(label, send(uids)) !== true) return { done: false, missing: [] };
      const unnamed = uids.filter((uid) => !named.has(uid));
      let missing = await this.notInMailbox(unnamed);
      if (missing.length > 0 && await this.noop()) missing = await this.notInMailbox(missing);
      const there = unnamed.filter((uid) => !missing.includes(uid));
      if (there.length > 0 && await this.op(label, send(there)) !== true) return { done: false, missing: [] };
      return { done: true, missing };
    } finally {
      client.off('flags', onFlags);
    }
  }

  /**
   * Those of `uids` that name no message in the selected mailbox. A server that
   * will not say (it refused the SEARCH) has still accepted the STORE this is
   * asked after, so none is called missing then.
   */
  private async notInMailbox(uids: number[]): Promise<number[]> {
    if (uids.length === 0) return [];
    try {
      const there = new Set(await this.search({ uid: uids }));
      return uids.filter((uid) => !there.has(uid));
    } catch (error) {
      if (isConnectionError(error)) throw error;
      return [];
    }
  }

  async addFlags(uids: number[], flags: string[]): Promise<number[]> {
    this.ensureConnected();
    if (uids.length === 0 || flags.length === 0) return [];
    const { done: matched, missing } = await this.storeFlags('STORE +FLAGS', uids, (targets) => this.client!.messageFlagsAdd(targets, flags, { uid: true }));
    // Custom-keyword (category-label) STOREs only — log the exact command and the
    // server's tagged result so keyword-label application is visible. The filter
    // skips the hot system-flag path (\Seen/\Deleted during sync), so this never
    // floods. Set SARV_DEBUG_KEYWORDS=1 to ALSO fetch the flags back and show
    // what the server actually persisted — the definitive check for a keyword the
    // webmail simply doesn't render.
    const keywords = flags.filter((f) => !f.startsWith('\\'));
    if (keywords.length > 0) {
      const folder = (this.client as any)?.mailbox?.path;
      logger.info(`[IMAP] UID STORE ${uids.join(',')} +FLAGS (${keywords.map(flagLogText).join(' ')}) in "${folder ? folderLogLabel(folder) : '?'}" → matched=${matched}`);
      if (process.env.SARV_DEBUG_KEYWORDS === '1') {
        try {
          const list = await this.client!.fetchAll(uids.join(','), { uid: true, flags: true, ...(this.supportsGmailLabels() ? { labels: true } : {}) }, { uid: true });
          const back = list.map((m: any) => `uid ${m.uid}: [${[...(m.flags ?? [])].map(flagLogText).join(' ')}]`);
          logger.info(`[IMAP] server FLAGS after STORE → ${back.join('; ') || '(no messages returned)'}`);
        } catch (e) {
          logger.warn(`[IMAP] keyword verify FETCH failed: ${failureCause(e)}`);
        }
      }
    }
    // `false` is a refused (or never sent: a flag the mailbox does not accept)
    // STORE, never a done one — see commandFailed.
    if (matched !== true) throw this.commandFailed('STORE +FLAGS', 'STORE_FAILED');
    return missing;
  }

  async removeFlags(uids: number[], flags: string[]): Promise<number[]> {
    this.ensureConnected();
    if (uids.length === 0 || flags.length === 0) return [];
    const { done, missing } = await this.storeFlags('STORE -FLAGS', uids, (targets) => this.client!.messageFlagsRemove(targets, flags, { uid: true }));
    if (done !== true) throw this.commandFailed('STORE -FLAGS', 'STORE_FAILED');
    return missing;
  }

  /**
   * Remove one or more GMAIL LABELS from messages, in place, WITHOUT deleting
   * them (Gmail's `STORE -X-GM-LABELS`, via ImapFlow's `useLabels`). This is the
   * clean way to strip a stale category label (e.g. a "Sarv Inbox/Reminders" left
   * behind after re-categorisation) — the message stays in All Mail and every
   * other label is untouched. Removing a label a message doesn't have is a no-op.
   * Gmail-only; the caller must have already SELECTed the folder the uids live in.
   */
  async removeGmailLabels(uids: number[], labels: string[]): Promise<void> {
    this.ensureConnected();
    if (uids.length === 0 || labels.length === 0) return;
    const done = await this.op('STORE -X-GM-LABELS', this.client!.messageFlagsRemove(uids, labels, { uid: true, useLabels: true } as any));
    // A refused (or never sent: no X-GM-EXT-1) label STORE is not a removal.
    if (done !== true) throw this.commandFailed('STORE -X-GM-LABELS', 'STORE_FAILED');
  }

  canModifyGmailCategories(): boolean {
    return this.supportsGmailLabels() && typeof this.gmailResolveBearer === 'function';
  }

  async modifyGmailCategories(uids: number[], add: string[], remove: string[], expectedUidValidity: number): Promise<void> {
    const selected = this.ensureCurrentFolder();
    const activeClient = this.client;
    const resolveBearer = this.gmailResolveBearer;
    if (!this.canModifyGmailCategories()) throw new IMAPError('Connect Gmail with OAuth to change native categories', 'GMAIL_CATEGORY_OAUTH_REQUIRED');
    const native = (slug: string): slug is GmailNativeCategory => (GMAIL_NATIVE_CATEGORY_SLUGS as readonly string[]).includes(slug);
    if ([...add, ...remove].some((slug) => !native(slug))) throw new IMAPError('Unknown Gmail category', 'GMAIL_CATEGORY_INVALID');
    const before = this.getCurrentMailboxState();
    if (this.client!.mailbox && this.client!.mailbox.readOnly) throw new IMAPError('Mailbox is read-only', 'READ_ONLY_MAILBOX');
    if (!expectedUidValidity || before?.uidValidity !== expectedUidValidity) throw new IMAPError('Mailbox UIDVALIDITY changed; sync before changing categories', 'UIDVALIDITY_MISMATCH');
    if (uids.length === 0 || (add.length === 0 && remove.length === 0)) return;
    await this.withFolder(selected, async () => {
      if (this.getCurrentMailboxState()?.uidValidity !== expectedUidValidity) throw new IMAPError('Mailbox UIDVALIDITY changed', 'UIDVALIDITY_MISMATCH');
      const requested = new Set(uids);
      // ImapFlow always requests X-GM-MSGID on X-GM-EXT-1 FETCHes; there is no emailId query option.
      const identities = await this.op('UID FETCH Gmail message IDs', this.client!.fetchAll(uids.join(','), { uid: true }, { uid: true }));
      this.ensureCurrentFolder(selected);
      if (this.getCurrentMailboxState()?.uidValidity !== expectedUidValidity) throw new IMAPError('Mailbox UIDVALIDITY changed', 'UIDVALIDITY_MISMATCH');
      const byUid = new Map(identities.filter((row) => requested.has(row.uid)).map((row) => [row.uid, row.emailId]));
      if (byUid.size !== requested.size || [...byUid.values()].some((id) => !id)) throw new IMAPError('Gmail message identity is unavailable; sync this folder first', 'GMAIL_MESSAGE_ID_MISSING');
      for (const messageId of new Set(byUid.values())) {
        const accountBearer = async (forceRefresh?: boolean) => {
          if (this.client !== activeClient || this.gmailResolveBearer !== resolveBearer) throw new IMAPError('Connection changed during category update', 'CONNECTION_CHANGED');
          this.ensureCurrentFolder(selected);
          if (this.getCurrentMailboxState()?.uidValidity !== expectedUidValidity) throw new IMAPError('Mailbox UIDVALIDITY changed', 'UIDVALIDITY_MISMATCH');
          const token = await resolveBearer!(forceRefresh);
          if (this.client !== activeClient || this.gmailResolveBearer !== resolveBearer) throw new IMAPError('Connection changed during category update', 'CONNECTION_CHANGED');
          this.ensureCurrentFolder(selected);
          if (this.getCurrentMailboxState()?.uidValidity !== expectedUidValidity) throw new IMAPError('Mailbox UIDVALIDITY changed', 'UIDVALIDITY_MISMATCH');
          return token;
        };
        await modifyGmailNativeCategories({ messageId: messageId!, resolveBearer: accountBearer,
          add: add.filter(native), remove: remove.filter(native) });
      }
    });
  }

  async setImportance(uids: number[], important: boolean, expectedUidValidity: number): Promise<void> {
    const selected = this.ensureCurrentFolder();
    if (uids.length === 0) return;
    const mailbox = this.client!.mailbox;
    if (!mailbox || Number(mailbox.uidValidity) !== expectedUidValidity || expectedUidValidity <= 0) {
      throw new IMAPError('Mailbox UIDVALIDITY changed; sync this folder before changing importance', 'UIDVALIDITY_MISMATCH');
    }
    if (mailbox.readOnly) throw new IMAPError('Mailbox is read-only', 'READ_ONLY_MAILBOX');
    if (this.supportsGmailLabels()) {
      // Google documents native Important in X-GM-LABELS. This modifies only
      // importance: category labels, inbox membership, and stars remain intact.
      const command = important ? 'STORE +X-GM-LABELS Important' : 'STORE -X-GM-LABELS Important';
      const mutate = important ? this.client!.messageFlagsAdd.bind(this.client!) : this.client!.messageFlagsRemove.bind(this.client!);
      const matched = await this.op(command, mutate(uids, ['Important'], { uid: true, useLabels: true }));
      if (matched === false) throw new IMAPError('The selected message no longer exists', 'MESSAGE_NOT_FOUND');
    } else {
      const permanent = [...(mailbox.permanentFlags ?? [])].map((flag) => String(flag).toLowerCase());
      // Sarv reports canonical bare Important in FETCH FLAGS. Use that value
      // for STORE rather than inferring a keyword from SEARCH spelling.
      const sarv = isSarvHost(this.host ?? '') || permanent.includes('important');
      const keyword = sarv ? 'Important' : '$Important';
      if (!sarv && !permanent.includes('$important') && !permanent.includes('\\*')) {
        throw new IMAPError('This mail server does not support an importance keyword', 'IMPORTANCE_NOT_SUPPORTED');
      }
      const mutate = important ? this.client!.messageFlagsAdd.bind(this.client!) : this.client!.messageFlagsRemove.bind(this.client!);
      const matched = await this.op(important ? 'STORE +FLAGS Important' : 'STORE -FLAGS Important', mutate(uids, [keyword], { uid: true }));
      if (matched === false) throw new IMAPError('The selected message no longer exists', 'MESSAGE_NOT_FOUND');
    }
    this.ensureCurrentFolder(selected);
  }

  async setFlags(uids: number[], flags: string[]): Promise<void> {
    this.ensureConnected();
    await this.op('STORE FLAGS', this.client!.messageFlagsSet(uids, flags, { uid: true }));
  }

  // ========== Message Operations ==========

  async moveMessages(uids: number[], destinationFolder: string): Promise<Map<number, number> | null> {
    this.ensureConnected();
    if (uids.length === 0) return null;
    // Without MOVE, ImapFlow emulates it with COPY + its messageDelete, whose
    // EXPUNGE is mailbox-wide when the server lacks UIDPLUS too: every message
    // another client had marked \Deleted and kept went with the move. So on
    // such a server: COPY, then delete exactly these UIDs (expungeExactly).
    // With UIDPLUS the library's own fallback is exact (UID EXPUNGE).
    const capabilities = (this.client as { capabilities?: { has?: (name: string) => boolean } }).capabilities;
    if (capabilities?.has?.('MOVE') !== true && capabilities?.has?.('UIDPLUS') !== true) {
      const folder = this.ensureCurrentFolder();
      const copied = await this.op('COPY', this.client!.messageCopy(uids, destinationFolder, { uid: true }));
      if (!copied) throw this.commandFailed('COPY', 'COPY_FAILED');
      // The copies exist from here on. If the delete fails the move is
      // retried whole, and the repeated COPY can leave a second copy in the
      // destination: a duplicate, never a lost message and never anyone
      // else's mail removed.
      await expungeExactly(this, uids, folder);
      return copied.uidMap ?? null;
    }
    // ImapFlow's messageMove resolves to a CopyResponseObject carrying `uidMap`
    // (source UID -> destination UID) when the server answers with COPYUID
    // (MOVE + UIDPLUS). Surface it so the caller can re-home the local rows'
    // UIDs; null when unavailable (server lacks UIDPLUS). A move the server
    // refused (or the library could not complete) comes back as false: that
    // is a failure, never "moved".
    const res = await this.op('MOVE', this.client!.messageMove(uids, destinationFolder, { uid: true }));
    if (!res) throw this.commandFailed('MOVE', 'MOVE_FAILED');
    return res.uidMap ? res.uidMap : null;
  }

  async copyMessages(uids: number[], destinationFolder: string): Promise<Map<number, number> | null> {
    this.ensureConnected();
    if (uids.length === 0) return null;
    const copied = await this.op('COPY', this.client!.messageCopy(uids, destinationFolder, { uid: true }));
    if (!copied) throw this.commandFailed('COPY', 'COPY_FAILED');
    return copied.uidMap ?? null;
  }

  /**
   * Create a mailbox (a plain folder, or a Gmail label — Gmail exposes labels as
   * mailboxes). Idempotent: an ALREADYEXISTS response is treated as success, and
   * nested parents in `path` are auto-created by ImapFlow. Used by the
   * category-label strategies (Gmail copy-to-label, and the folder fallback).
   */
  async createMailbox(path: string): Promise<void> {
    this.ensureConnected();
    try {
      await this.op('CREATE', this.client!.mailboxCreate(path));
    } catch (e: any) {
      const msg = e?.message || '';
      if (!/exist/i.test(msg) && e?.serverResponseCode !== 'ALREADYEXISTS') throw e;
    }
  }

  /** Subscribe (LSUB) to a mailbox so it appears in the subscribed folder list. */
  async subscribeMailbox(path: string): Promise<void> {
    this.ensureConnected();
    await this.op('SUBSCRIBE', this.client!.mailboxSubscribe(path));
  }

  /** Unsubscribe from a mailbox — the folder still exists, just not in LSUB. */
  async unsubscribeMailbox(path: string): Promise<void> {
    this.ensureConnected();
    await this.op('UNSUBSCRIBE', this.client!.mailboxUnsubscribe(path));
  }

  /** Rename a mailbox (label rename). */
  async renameMailbox(oldPath: string, newPath: string): Promise<void> {
    this.ensureConnected();
    await this.op('RENAME', this.client!.mailboxRename(oldPath, newPath));
  }

  /** Delete a mailbox. Idempotent — a "doesn't exist" response is a no-op. */
  async deleteMailbox(path: string): Promise<void> {
    this.ensureConnected();
    try {
      // ImapFlow answers with nothing, and no error, when it sent no DELETE.
      if (!await this.op('DELETE mailbox', this.client!.mailboxDelete(path))) {
        throw this.commandFailed('DELETE mailbox', 'DELETE_FAILED');
      }
    } catch (e: any) {
      if (!/not.*exist|no.*such|nonexistent/i.test(e?.message || '')) throw e;
    }
  }

  /** Flat list of every mailbox path (for finding a label subtree). */
  async listMailboxPaths(): Promise<string[]> {
    this.ensureConnected();
    return (await this.listMailboxes('LIST paths')).map((m) => m.path).filter(Boolean);
  }

  /** True when the server speaks the Gmail IMAP extension (native labels). */
  supportsGmailLabels(): boolean {
    return this.capabilities.includes('X-GM-EXT-1');
  }

  /**
   * Whether `folderPath` accepts arbitrary custom keywords — i.e. its
   * PERMANENTFLAGS advertises `\*`. That's the signal a server can hold in-place
   * keyword-labels (sarv, Fastmail, most Dovecot). Selecting the folder is cheap
   * and gives us its permanentFlags.
   */
  async supportsKeywords(folderPath = 'INBOX'): Promise<boolean> {
    const status = await this.selectFolder(folderPath);
    return (status.permanentFlags || []).some((f) => f === '\\*');
  }

  /** The server's mailbox hierarchy delimiter (for nesting `Sarv Inbox/<x>`). */
  async getHierarchyDelimiter(): Promise<string> {
    this.ensureConnected();
    try {
      const list = await this.listMailboxes('LIST delimiter');
      const inbox = list.find((m) => (m.path || '').toUpperCase() === 'INBOX') ?? list[0];
      return inbox?.delimiter || '/';
    } catch {
      return '/';
    }
  }

  async deleteMessages(uids: number[]): Promise<void> {
    await this.addFlags(uids, ['\\Deleted']);
  }

  /**
   * Set \Deleted on AND expunge exactly the given UIDs, back to back (with
   * UIDPLUS: one STORE + `UID EXPUNGE`). Use this for draft deletion so there's
   * no lasting window where the messages are flagged-but-not-purged — otherwise
   * a concurrent sync pulls the \Deleted copies into the local DB as orphan rows
   * right before they vanish from the server.
   *
   * Exact, never mailbox-wide: ImapFlow's `messageDelete` falls back to a plain
   * EXPUNGE without UIDPLUS, which also purges every message another client
   * marked \Deleted and kept, and it reports a refused command as `false`. This
   * goes through `expungeExactly` instead, and throws when the server refuses.
   */
  async deleteAndExpunge(uids: number[]): Promise<void> {
    if (!uids || uids.length === 0) return;
    const folder = this.ensureCurrentFolder();
    await expungeExactly(this, uids, folder);
  }

  async expungeUids(uids: number[]): Promise<void> {
    if (!uids || uids.length === 0) return;
    this.ensureCurrentFolder();
    // ImapFlow's messageDelete sends UID EXPUNGE only when the connection
    // advertises UIDPLUS, and otherwise silently sends a plain EXPUNGE that
    // purges every \Deleted message in the mailbox. Check the same live
    // capability set it checks, and refuse rather than let it fall back.
    if (!this.client!.capabilities?.has?.('UIDPLUS')) {
      throw new IMAPError('This server cannot remove single messages (no UIDPLUS)', 'UIDPLUS_REQUIRED');
    }
    // messageDelete reports a refused STORE or EXPUNGE as `false`, not a throw.
    const done = await this.op('UID EXPUNGE', this.client!.messageDelete(uids, { uid: true }));
    if (done !== true) throw this.commandFailed('UID EXPUNGE', 'EXPUNGE_FAILED', 'The server did not remove the messages');
  }

  async expunge(): Promise<void> {
    this.ensureCurrentFolder();
    // ImapFlow has no standalone EXPUNGE; purge the \Deleted messages, which
    // messageDelete does (STORE \Deleted already set + EXPUNGE just those).
    const deleted = await this.op('SEARCH deleted', this.client!.search({ deleted: true }, { uid: true }));
    // A failed SEARCH is not "nothing marked": that read as a done EXPUNGE.
    if (!Array.isArray(deleted)) throw this.commandFailed('SEARCH deleted', 'SEARCH_FAILED');
    if (deleted.length > 0) {
      // messageDelete reports a refused STORE or EXPUNGE as `false`, not a throw.
      const done = await this.op('EXPUNGE', this.client!.messageDelete(deleted, { uid: true }));
      if (done !== true) throw this.commandFailed('EXPUNGE', 'EXPUNGE_FAILED', 'The server did not remove the messages');
    }
  }

  // ========== IDLE Support ==========

  supportsIdle(): boolean {
    return this.capabilities.includes('IDLE');
  }

  async startIdle(callback: (event: IMAPEvent) => void): Promise<void> {
    this.ensureConnected();
    if (!this.supportsIdle()) {
      throw new IMAPError('Server does not support IDLE', 'IDLE_NOT_SUPPORTED');
    }

    // Replace any prior handlers to avoid accumulation.
    this.detachIdleHandlers();

    // Without a pool this connection does the other jobs, too, and says what goes
    // from the folder it is in then. That UID is another mail's in the watched
    // folder, which would leave the list for it: only the watched folder's counts.
    const watched = this.getCurrentMailboxState()?.path;
    const handlers: IdleHandlers = {
      exists: (data) => callback({ type: 'new', uid: data.count }),
      flags: (data) =>
        callback({ type: 'update', seqNo: data.seq, uid: data.uid, flags: [...data.flags] }),
      expunge: (data) => callback({ type: 'expunge', seqNo: data.seq, uid: data.path === watched ? data.uid : undefined }),
    };
    this.idleHandlers = handlers;

    // ImapFlow auto-idles in the background while a mailbox is open and emits
    // these events — no explicit IDLE command needed.
    this.client!.on('exists', handlers.exists);
    this.client!.on('flags', handlers.flags);
    this.client!.on('expunge', handlers.expunge);
  }

  async stopIdle(): Promise<void> {
    this.detachIdleHandlers();
  }

  private detachIdleHandlers(): void {
    if (!this.idleHandlers || !this.client) {
      this.idleHandlers = null;
      return;
    }
    this.client.removeListener('exists', this.idleHandlers.exists);
    this.client.removeListener('flags', this.idleHandlers.flags);
    this.client.removeListener('expunge', this.idleHandlers.expunge);
    this.idleHandlers = null;
  }

  // ========== Search ==========

  async search(criteria: SearchCriteria): Promise<number[]> {
    this.ensureCurrentFolder();
    const query = this.buildSearchObject(criteria);
    const result = await this.op('SEARCH', this.client!.search(query, { uid: true }));
    // ImapFlow answers a failed SEARCH with false: an unreadable answer, not
    // "no matches" (see commandFailed). Callers that act on zero hits — the
    // queue dropping an action, the exact expunge checking what is marked —
    // must never get the one for the other.
    if (!Array.isArray(result)) throw this.commandFailed('SEARCH', 'SEARCH_FAILED');
    return result;
  }

  private buildSearchObject(criteria: SearchCriteria): SearchObject {
    const s: SearchObject = {};

    if (criteria.all) s.all = true;
    if (criteria.unseen) s.seen = false;
    if (criteria.seen) s.seen = true;
    if (criteria.flagged) s.flagged = true;
    if (criteria.unflagged) s.flagged = false;
    if (criteria.deleted) s.deleted = true;
    if (criteria.undeleted) s.deleted = false;
    if (criteria.draft) s.draft = true;
    if (criteria.undraft) s.draft = false;
    if (criteria.answered) s.answered = true;
    if (criteria.unanswered) s.answered = false;
    if (criteria.new) s.new = true;
    if (criteria.old) s.old = true;
    if (criteria.recent) s.recent = true;

    if (criteria.from) s.from = criteria.from;
    if (criteria.to) s.to = criteria.to;
    if (criteria.cc) s.cc = criteria.cc;
    if (criteria.bcc) s.bcc = criteria.bcc;
    if (criteria.subject) s.subject = criteria.subject;
    if (criteria.body) s.body = criteria.body;
    if (criteria.text) s.text = criteria.text;

    if (criteria.before) s.before = criteria.before;
    if (criteria.since) s.since = criteria.since;
    if (criteria.sentBefore) s.sentBefore = criteria.sentBefore;
    if (criteria.sentSince) s.sentSince = criteria.sentSince;

    if (criteria.larger) s.larger = criteria.larger;
    if (criteria.smaller) s.smaller = criteria.smaller;

    if (criteria.uid) s.uid = criteria.uid.join(',');

    if (criteria.header) {
      const header: { [key: string]: boolean | string } = {};
      for (const h of criteria.header) header[h.name] = h.value;
      s.header = header;
    }

    return s;
  }

  // ========== Server Capabilities ==========

  async getCapabilities(): Promise<string[]> {
    return this.capabilities;
  }

  hasCapability(capability: string): boolean {
    return this.capabilities.includes(capability.toUpperCase());
  }
}
