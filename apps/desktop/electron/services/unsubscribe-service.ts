/**
 * Leaving a mailing list — the part that touches the network.
 *
 * The DECISION (which route a message offers, and what address that route
 * resolves to) lives in `@sarvinbox/core`'s `resolveUnsubscribeAction`, over the
 * headers the sender themselves set. This module only carries out the one
 * action that decision produced, so nothing here ever chooses a URL.
 *
 * ## Why the POST is written by hand rather than through a library
 *
 * RFC 8058 is one request with a fixed body and no response to parse. What the
 * request must NOT carry is the interesting part, and that is what an HTTP
 * convenience wrapper would quietly add back:
 *
 *   * no cookies and no cached credentials — Node's fetch has no jar and never
 *     sees the Electron session's, so the request cannot be linked to a signed-in
 *     browser identity on the sender's domain,
 *   * no `Referer`, and no request body beyond the required token,
 *   * no redirect off https: a 3xx to `http://` would replay the unsubscribe
 *     token in clear text, so the chain is followed only while it stays https.
 *
 * ## Where it may go
 *
 * The address is the sender's choice, so the POST is held to the same rules as
 * every other fetch a stranger names (core `checkPublicHttpsUrl`): https on the
 * default port, never an IP literal that is not public — for the first address
 * and for every redirect. A host NAME is judged where the socket connects: the
 * default transport is Node's https through sender identity's `publicOnlyLookup`,
 * which refuses a name that resolves to a private address (the reader's router,
 * a cloud metadata address, this computer). Without that, a crafted
 * List-Unsubscribe header turned one click into a POST from inside the reader's
 * network to wherever the sender pointed.
 *
 * ## What the reader is told
 *
 * `error` is always one of the fixed sentences below, never a caught error's
 * message (CASA 6.2.1): a network library's text names the host, and the host
 * names one of the reader's correspondents.
 */
import { request as httpsRequest, type RequestOptions } from 'node:https';

import { checkPublicHttpsUrl, createLogger, errorDiagnostic } from '@sarvinbox/core';

import {
  headerValue,
  publicOnlyLookup,
  RefusedDestinationError,
  sendRequest,
  USER_AGENT,
  type HttpsRequest,
  type Resolver,
} from './sender-identity-fetch';

const logger = createLogger('unsubscribe');

/** The sentences a failed one-click POST tells the reader. Fixed words only. */
export const ONE_CLICK_FAILURE = Object.freeze({
  /** The address (or a redirect) is not public https on the default port, or its name resolved to a private address. */
  refused: 'This unsubscribe link does not point to a public secure web address, so Sarv Inbox did not send the request.',
  /** No answer: a blip, a DNS failure, the deadline. Nothing changed, so clicking again is safe. */
  unreachable: "Sarv Inbox could not reach the sender's unsubscribe service. Check your connection, then try again.",
  /** A redirect to plain http, to nowhere, or to something that will not parse. */
  badRedirect: 'Unsubscribe link redirected somewhere we will not follow',
  tooManyRedirects: 'Unsubscribe link redirected too many times',
});

/**
 * How long the reader waits before the click is reported as failed.
 *
 * `AbortSignal.timeout` rather than the shared `withTimeout` helper on purpose:
 * that one stops WAITING for a promise, while this one has to stop the REQUEST.
 * An unsubscribe POST left running after its deadline is an action the reader
 * was told did not happen and that may yet succeed, which is the one outcome a
 * confirmation dialog cannot describe.
 */
export const ONE_CLICK_TIMEOUT_MS = 15_000;

/** How many https hops a sender's unsubscribe link may take. */
export const MAX_REDIRECTS = 5;

export interface OneClickResult {
  ok: boolean;
  /** The final HTTP status, or null when the request never completed (or was refused before it was sent). */
  status: number | null;
  /** One of {@link ONE_CLICK_FAILURE}'s sentences, or "The sender's server answered <status>". */
  error?: string;
}

/** Minimal shape of `fetch`, so tests can supply one without a socket. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; redirect: 'manual'; signal?: AbortSignal },
) => Promise<{ status: number; headers: { get(name: string): string | null } }>;

/**
 * POST the RFC 8058 one-click body and report what the sender's endpoint said.
 *
 * Redirects are followed MANUALLY, and only to https, because `redirect:
 * 'follow'` would send the body onward to whatever Location names — including
 * a plaintext http URL carrying the unsubscribe token. Any non-2xx final status
 * is a failure the reader is told about rather than a silent no-op: a button
 * that reports success without one is how a reader keeps receiving mail they
 * believe they have left.
 */
export async function postOneClick(
  url: string,
  body: string,
  fetchImpl: FetchLike = publicOneClickFetch(),
): Promise<OneClickResult> {
  let target = url;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    // Every hop, the first included: a redirect is the sender's choice too.
    const destination = checkPublicHttpsUrl(target);
    if (!destination.ok) {
      // The reason, never the address (it names one of the reader's correspondents).
      logger.warn(`One-click unsubscribe refused before sending: ${destination.reason} (hop ${hop})`);
      return { ok: false, status: null, error: ONE_CLICK_FAILURE.refused };
    }

    let response: { status: number; headers: { get(name: string): string | null } };
    try {
      response = await fetchImpl(target, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(ONE_CLICK_TIMEOUT_MS),
      });
    } catch (error) {
      // A name that resolved to a private address: refused at connect time,
      // nothing was sent. Otherwise a blip, a DNS failure or the deadline
      // above — transient as far as the reader is concerned: nothing was
      // changed, and clicking again is safe.
      const refused = error instanceof RefusedDestinationError;
      logger.warn(`One-click unsubscribe request ${refused ? 'refused at connect time' : 'failed'}:`, errorDiagnostic(error));
      return { ok: false, status: null, error: refused ? ONE_CLICK_FAILURE.refused : ONE_CLICK_FAILURE.unreachable };
    }

    const { status } = response;
    if (status >= 300 && status < 400) {
      const location = response.headers.get('location');
      const next = location ? nextHttpsHop(target, location) : null;
      if (!next) {
        return { ok: false, status, error: ONE_CLICK_FAILURE.badRedirect };
      }
      target = next;
      continue;
    }

    if (status >= 200 && status < 300) return { ok: true, status };
    return { ok: false, status, error: `The sender's server answered ${status}` };
  }

  return { ok: false, status: null, error: ONE_CLICK_FAILURE.tooManyRedirects };
}

/**
 * The default transport: one POST per call through Node's https, its socket
 * connected only to an address `publicOnlyLookup` accepts (a name with any
 * private address in its answer is refused before the TCP handshake, with a
 * `RefusedDestinationError`). The body of the answer is never read: only its
 * status and headers matter here. `signal` stops the request itself.
 *
 * Callers check the URL first (`postOneClick` does, on every hop); an address
 * that fails `checkPublicHttpsUrl` here is refused all the same.
 */
export function publicOneClickFetch(deps: { resolve?: Resolver; request?: HttpsRequest } = {}): FetchLike {
  const lookup = publicOnlyLookup(deps.resolve);
  const send = deps.request ?? ((options: RequestOptions) => httpsRequest(options));
  return async (url, init) => {
    const destination = checkPublicHttpsUrl(url);
    // No host in the error: it would name one of the reader's correspondents.
    if (!destination.ok) throw new RefusedDestinationError(destination.reason, '');
    init.signal?.throwIfAborted();
    const { req, response } = sendRequest(send, destination, lookup, {
      method: 'POST',
      headers: { ...init.headers, 'User-Agent': USER_AGENT },
      body: init.body,
    });
    // Always WITH an error: a request destroyed without one may never settle.
    const abort = () => {
      const reason: unknown = init.signal?.reason;
      req.destroy(reason instanceof Error ? reason : new Error('The unsubscribe request was stopped.'));
    };
    init.signal?.addEventListener('abort', abort, { once: true });
    try {
      const res = await response;
      return { status: res.statusCode ?? 0, headers: { get: (name: string) => headerValue(res.headers, name) } };
    } finally {
      init.signal?.removeEventListener('abort', abort);
      // Nothing of the answer is read: close the private socket now.
      req.destroy();
    }
  };
}

/** Resolve a Location header against the current URL, keeping https only. */
function nextHttpsHop(from: string, location: string): string | null {
  try {
    const next = new URL(location, from);
    return next.protocol === 'https:' ? next.toString() : null;
  } catch {
    return null;
  }
}
