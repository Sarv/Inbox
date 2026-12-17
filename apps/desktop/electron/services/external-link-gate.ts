/**
 * The external-link gate: the ONE way the main process hands a URL the app did
 * not write to the operating system (CASA 5.1.2 — "a warning is displayed when
 * redirecting to untrusted content").
 *
 * Every path that opens an address from outside the app comes through here:
 * a link clicked in a message (the renderer's `app:openExternal`, from the
 * standard view, the chat view and its "Open link"), a frame navigating to a
 * web page (the navigation guards' `external` verdict), a window-open request
 * (an email's `target="_blank"` link, an extension's homepage), and a sender's
 * unsubscribe page. It runs in MAIN, so a compromised renderer cannot skip it.
 *
 * What it decides, in order:
 *  1. Only http:, https: and mailto: leave the app. Anything else (file:, smb:,
 *     an OS-registered custom protocol) is refused outright — email content is
 *     attacker-controlled.
 *  2. mailto: opens at once. It loads no web content; it starts a message.
 *  3. A link the app wrote (`isAppLink`, the app-links allowlist in core) opens
 *     at once.
 *  4. A host the user chose "Don't ask again" for opens at once — exact
 *     hostname, never a subdomain, and only over https on the default port
 *     (`isRememberable`): the user trusted the site they saw, not whatever
 *     answers plain http (readable and changeable on the way) or another
 *     service on another port of that machine. A store that cannot be read
 *     means ASK: an unreadable store and an empty one are the same value and
 *     opposite facts, and "trusted" is the wrong default for both. Never for a
 *     link through a known forwarder (`isLinkWrapper`: Safe Links,
 *     google.com/url, Translate, shorteners, click trackers): trusting the
 *     first hop would trust every destination behind it, so those always ask.
 *     Only a link that could be remembered offers the checkbox at all.
 *  5. Everything else gets a native warning naming the host (punycode, so a
 *     look-alike Unicode host shows as xn--…) and the address — and, for a
 *     forwarder that says where it goes, the destination's host too. Cancel is
 *     the default. Nothing opens unless the user chooses "Open link".
 *
 * One warning at a time per window: a request that arrives while one is open
 * in that window is dropped, and only their number is logged when it closes.
 * The email body runs no scripts, but a frame can still fire navigations.
 *
 * Logging: never the URL, its host or its path (they are the mail's). Only the
 * scheme (`urlSchemeForLog`), booleans, counts and `errorDiagnostic`.
 */
import {
  createLogger,
  errorDiagnostic,
  isAppLink,
  isLinkWrapper,
  truncateMiddle,
  unwrappedDestination,
  urlSchemeForLog,
} from '@sarvinbox/core';
import { BrowserWindow, dialog, shell, type MessageBoxOptions, type MessageBoxReturnValue } from 'electron';

import { deleteBlob, readBlob, setBlob } from './core-db';

const logger = createLogger('external-link-gate');

/** The only schemes handed to the OS. */
export const OPENABLE_SCHEMES: ReadonlySet<string> = new Set(['http:', 'https:', 'mailto:']);

/** How many "Don't ask again" hosts are kept; the oldest is dropped past it. */
export const MAX_REMEMBERED_HOSTS = 500;

/** How much of an address the warning shows; the middle of a longer one is cut. */
export const MAX_SHOWN_URL_CHARS = 200;

/**
 * The longest host the warning shows whole. A DNS name is at most 253
 * characters, so any real host is shown exactly; a longer one (the URL parser
 * does not enforce DNS lengths) keeps its END, which names the domain.
 */
export const MAX_SHOWN_HOST_CHARS = 253;

/** The core-DB blob holding the remembered hosts, oldest first. */
export const REMEMBERED_HOSTS_BLOB_KEY = 'external-link-hosts';

export const OPEN_BUTTON = 0;
export const CANCEL_BUTTON = 1;

/**
 * - `opened`    handed to the OS
 * - `cancelled` the user said no (or closed the warning)
 * - `refused`   not a URL, or a scheme that never leaves the app
 * - `busy`      dropped: a warning was already open in that window
 * - `failed`    the warning could not be shown, or the OS could not open it
 */
export type ExternalLinkOutcome = 'opened' | 'cancelled' | 'refused' | 'busy' | 'failed';

/** Where "Don't ask again" hosts are kept. */
export interface RememberedHostStore {
  /** The hosts, oldest first. THROWS when the store cannot be read. */
  read(): string[];
  write(hosts: readonly string[]): void;
  clear(): void;
}

export interface ExternalLinkGateDeps<W> {
  openExternal(url: string): Promise<void>;
  /** Show the warning, attached to `parent` when there is one. */
  showWarning(parent: W | null, options: MessageBoxOptions): Promise<Pick<MessageBoxReturnValue, 'response' | 'checkboxChecked'>>;
  store: RememberedHostStore;
}

export interface ExternalLinkGate<W> {
  /** Open `url` if the rules above allow it. Never rejects. */
  open(url: unknown, parent: W | null): Promise<ExternalLinkOutcome>;
  /**
   * Open an address MAIN built itself from fixed parts (the Translate page),
   * without the warning. Still http/https/mailto only. Never rejects.
   */
  openAppBuilt(url: URL): Promise<ExternalLinkOutcome>;
  /** How many hosts open without asking. THROWS when the store cannot be read. */
  rememberedHostCount(): number;
  /** Forget every remembered host; the next link to any of them asks again. */
  forgetRememberedHosts(): void;
}

/** A URL the gate may hand to the OS, parsed; null for anything else. */
function parseOpenable(url: unknown): URL | null {
  if (typeof url !== 'string') return null;
  try {
    const parsed = new URL(url);
    return OPENABLE_SCHEMES.has(parsed.protocol) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Whether "Don't ask again" can cover this link: https on the default port (a
 * URL parser writes `:443` as no port at all), and not through a forwarder.
 * The store keeps hostnames only, so this is also the whole of what a
 * remembered entry means: an http link, or one to another port, of a
 * remembered host still asks — and the warning for one offers no checkbox,
 * since ticking it would trust a different link than the one on screen.
 */
export function isRememberable(parsed: URL): boolean {
  return parsed.protocol === 'https:' && parsed.port === '' && !isLinkWrapper(parsed);
}

/** The host as the warning shows it: exactly, unless it is longer than any DNS name. */
function shownHost(hostname: string): string {
  return hostname.length <= MAX_SHOWN_HOST_CHARS
    ? hostname
    : `…${hostname.slice(hostname.length - (MAX_SHOWN_HOST_CHARS - 1))}`;
}

/**
 * The warning for one web link. `parsed.hostname` and `parsed.href` are the
 * URL parser's ASCII forms: a Unicode host is punycode (`xn--…`) and anything
 * else non-ASCII in the address is percent-encoded, so neither line can hide a
 * look-alike character or a direction override.
 *
 * "Don't ask again" is offered only for a link `isRememberable` allows. A link
 * through a known forwarder (see LINK_WRAPPERS) says why it always asks and,
 * when it carries its destination as a URL parameter, gets a second host line
 * naming where it goes on to — parsed the same way, shown only, never opened
 * in place of the link. A link to a port other than the default says that
 * links to other ports always ask; an http one already says it is not secure.
 */
export function linkWarningOptions(parsed: URL): MessageBoxOptions {
  const host = shownHost(parsed.hostname);
  const forwarder = isLinkWrapper(parsed);
  const rememberable = isRememberable(parsed);
  const destination = forwarder ? unwrappedDestination(parsed) : null;
  const lines = [host];
  if (destination) lines.push(`It goes on to: ${shownHost(destination.hostname)}`);
  lines.push('', truncateMiddle(parsed.href, MAX_SHOWN_URL_CHARS, '…'));
  if (parsed.protocol === 'http:') lines.push('', 'This link is not secure (http).');
  if (parsed.port !== '') lines.push('', `This link goes to port ${parsed.port}, not the site's usual one, so it always asks.`);
  if (forwarder) lines.push('', 'This site forwards links to other sites, so its links always ask.');
  return {
    type: 'warning',
    title: 'Open link',
    message: 'Open this link in your browser?',
    detail: lines.join('\n'),
    buttons: ['Open link', 'Cancel'],
    defaultId: CANCEL_BUTTON,
    cancelId: CANCEL_BUTTON,
    // No checkbox at all for a forwarder (remembering it would trust every
    // site it forwards to), nor for an http link or another port (what is
    // remembered opens only over https on the default port).
    ...(rememberable ? { checkboxLabel: `Don't ask again for ${host}`, checkboxChecked: false } : {}),
    // Windows: keep the two buttons as buttons, not "command links".
    noLink: true,
  };
}

/** A host as stored: the parser's lower-case ASCII hostname, nothing else. */
function isStorableHost(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024
    && value === value.toLowerCase() && !/\s/.test(value);
}

export function createExternalLinkGate<W extends object>(deps: ExternalLinkGateDeps<W>): ExternalLinkGate<W> {
  /** The window a warning is open in (or NO_WINDOW), and what was dropped meanwhile. */
  const asking = new Map<object, { dropped: number }>();
  const NO_WINDOW = {};

  const isRemembered = (host: string): boolean => {
    try {
      return deps.store.read().includes(host);
    } catch (error) {
      logger.warn('[ExternalLink] The sites that open without asking could not be read, so this link asks:', errorDiagnostic(error));
      return false;
    }
  };

  /** Write the host down; true only when reading the list back shows it there. */
  const remember = (host: string): boolean => {
    let hosts: string[];
    try {
      hosts = deps.store.read();
    } catch (error) {
      // Never overwrite a list that could not be read: writing [host] over it
      // would forget every other site the user chose.
      logger.warn('[ExternalLink] The sites that open without asking could not be read; this one is not remembered:', errorDiagnostic(error));
      return false;
    }
    const next = [...hosts.filter((stored) => stored !== host), host].slice(-MAX_REMEMBERED_HOSTS);
    try {
      deps.store.write(next);
      // Read back: the core-DB write logs and swallows its own failures, so
      // only the list as stored says whether the next link will skip the warning.
      return deps.store.read().includes(host);
    } catch (error) {
      logger.warn('[ExternalLink] The site could not be remembered:', errorDiagnostic(error));
      return false;
    }
  };

  const launch = async (parsed: URL): Promise<ExternalLinkOutcome> => {
    try {
      // The parsed form, so what opens is exactly what the warning showed.
      await deps.openExternal(parsed.href);
      return 'opened';
    } catch (error) {
      logger.warn(`[ExternalLink] The browser could not open a ${parsed.protocol} link:`, errorDiagnostic(error));
      return 'failed';
    }
  };

  const open = async (url: unknown, parent: W | null): Promise<ExternalLinkOutcome> => {
    const parsed = parseOpenable(url);
    if (!parsed) {
      // The scheme only: the URL is typically a link clicked in a message.
      logger.warn('[ExternalLink] Refused a link with an unsupported scheme:', urlSchemeForLog(url));
      return 'refused';
    }

    const key = parent ?? NO_WINDOW;
    const pending = asking.get(key);
    if (pending) {
      pending.dropped += 1;
      return 'busy';
    }

    // A remembered entry is honoured only for https on the default port, and
    // never for a forwarder: it would trust every destination behind it (Safe
    // Links: all mail in the tenant).
    const forwarder = isLinkWrapper(parsed);
    const rememberable = isRememberable(parsed);
    if (parsed.protocol === 'mailto:' || isAppLink(parsed.href) || (rememberable && isRemembered(parsed.hostname))) {
      return launch(parsed);
    }

    const state = { dropped: 0 };
    asking.set(key, state);
    let answer: Pick<MessageBoxReturnValue, 'response' | 'checkboxChecked'>;
    try {
      answer = await deps.showWarning(parent, linkWarningOptions(parsed));
    } catch (error) {
      logger.warn('[ExternalLink] The link warning could not be shown, so nothing opened:', errorDiagnostic(error));
      return 'failed';
    } finally {
      asking.delete(key);
      if (state.dropped > 0) {
        logger.info(`[ExternalLink] Dropped ${state.dropped} more link request(s) while a warning was open`);
      }
    }

    const confirmed = answer.response === OPEN_BUTTON;
    // The rememberable check again, not only the missing checkbox: a forwarder,
    // an http link or another port is never written down, whatever the
    // dialog answered.
    const remembered = confirmed && rememberable && answer.checkboxChecked === true && remember(parsed.hostname);
    // `remembered`: the host is in the list now, not merely that the box was ticked.
    logger.info(
      `[ExternalLink] Warned before a ${parsed.protocol} link: opened=${confirmed}, remembered=${remembered}, forwarder=${forwarder}`,
    );
    if (!confirmed) return 'cancelled';
    return launch(parsed);
  };

  const openAppBuilt = async (url: URL): Promise<ExternalLinkOutcome> => {
    const parsed = parseOpenable(url instanceof URL ? url.href : undefined);
    if (!parsed) {
      logger.warn('[ExternalLink] Refused an app-built link with an unsupported scheme:', urlSchemeForLog(url instanceof URL ? url.href : url));
      return 'refused';
    }
    return launch(parsed);
  };

  return {
    open,
    openAppBuilt,
    rememberedHostCount: () => deps.store.read().length,
    forgetRememberedHosts: () => deps.store.clear(),
  };
}

/**
 * The remembered hosts in the core DB (encrypted at rest), as JSON
 * `{ "hosts": [...] }`, oldest first. Read with `readBlob`, which THROWS when
 * the store cannot be read; a value that is not that shape throws too — both
 * mean "ask", and neither is ever overwritten by a remember. "Forget all"
 * deletes the blob, which also clears a damaged one.
 */
export const coreDbRememberedHostStore: RememberedHostStore = {
  read() {
    const blob = readBlob(REMEMBERED_HOSTS_BLOB_KEY);
    if (!blob) return [];
    const value = JSON.parse(blob.toString('utf8')) as { hosts?: unknown };
    if (!value || !Array.isArray(value.hosts)) throw new TypeError('remembered hosts: not a host list');
    return value.hosts.filter(isStorableHost);
  },
  write(hosts) {
    setBlob(REMEMBERED_HOSTS_BLOB_KEY, Buffer.from(JSON.stringify({ hosts }), 'utf8'));
  },
  clear() {
    deleteBlob(REMEMBERED_HOSTS_BLOB_KEY);
  },
};

const gate = createExternalLinkGate<BrowserWindow>({
  openExternal: (url) => shell.openExternal(url),
  showWarning: (parent, options) =>
    parent && !parent.isDestroyed() ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options),
  store: coreDbRememberedHostStore,
});

/**
 * Open a URL the app did not write — a link from a message, a frame, a
 * window-open request, a sender's header — in the user's browser or mail
 * handler, warning first when its host is not one the app or the user trusts.
 * `parent` is the window the warning attaches to (null: none). Never rejects.
 */
export function openExternalUrl(url: unknown, parent: BrowserWindow | null): Promise<ExternalLinkOutcome> {
  return gate.open(url, parent);
}

/**
 * Open an address MAIN assembled itself from fixed parts — today only the
 * Translate menu item's page (`translationUrl`) — without the warning: the
 * user chose the app's own command, and the renderer named only what to
 * translate, never where to go. NEVER pass a URL that came from mail, a
 * header, the renderer, an extension, a provider or configuration; those go
 * through `openExternalUrl`. `external-link-paths.test.ts` pins the callers.
 */
export function openAppBuiltUrl(url: URL): Promise<ExternalLinkOutcome> {
  return gate.openAppBuilt(url);
}

/** How many sites open without asking. THROWS when the store cannot be read. */
export function rememberedLinkHostCount(): number {
  return gate.rememberedHostCount();
}

/** Forget every "Don't ask again" site. */
export function forgetRememberedLinkHosts(): void {
  gate.forgetRememberedHosts();
}

/**
 * The window an IPC request came from, for the warning to attach to; null when
 * there is none (or the sender is already gone).
 */
export function windowOfSender(event: { sender?: Electron.WebContents } | null | undefined): BrowserWindow | null {
  try {
    return event?.sender ? BrowserWindow.fromWebContents(event.sender) : null;
  } catch {
    return null;
  }
}
