/**
 * Finding a recipient's public key on the network.
 *
 * Two places are asked, in this order, each only when its setting allows:
 *
 *   1. WKD — the recipient's own mail domain (advanced subdomain first, then
 *      the domain itself, as the draft specifies). That domain receives the
 *      mail anyway, so asking it tells nobody anything new.
 *   2. keys.openpgp.org — a third party. Off unless the user turned it on.
 *
 * A key is only accepted when one of its user IDs carries the address asked
 * about and it can encrypt: a directory that answers with somebody else's key
 * (or a key for a different address) must not become where this person's mail
 * is encrypted to.
 *
 * Every answer is size-bounded (a key server has no business sending a large
 * body) and time-bounded by the injected fetch.
 */
import { promises as dns } from 'node:dns';

import { errorDiagnostic, failureCause, fetchBounded, type FetchLike } from '@sarvinbox/core';
import { keyserverUrl, pickEncryptionKey, readAllKeys, wkdUrls } from '@sarvinbox/core/pgp';
import type { PgpKeySource } from '@sarvinbox/core/pgp';

/** Largest key body accepted. Real keys are a few KB; certification-spam keys are not wanted. */
export const MAX_KEY_BYTES = 256 * 1024;

export interface KeyLookupPolicy {
  wkd: boolean;
  keyserver: boolean;
}

export interface DiscoveredKey {
  source: Extract<PgpKeySource, 'wkd' | 'keyserver'>;
  armoredPublicKey: string;
  fingerprint: string;
}

export interface KeyLookupResult {
  key: DiscoveredKey | null;
  /**
   * True when some place that was asked could not answer (network, timeout,
   * server error) — as opposed to answering "no key". A caller caching the
   * outcome keeps a failed lookup only briefly.
   */
  failed: boolean;
}

/**
 * `unreachable`: no connection was made. `no-answer`: the place is there, or may be, and did not say.
 * `nothing-there`: the host turned the connection down, or does not exist: nobody publishes keys on it.
 */
type Attempt = { key: DiscoveredKey | null; failed: false | 'unreachable' | 'no-answer' | 'nothing-there' };

/**
 * Whether DNS itself says that nothing lives at `host`. False for any other
 * outcome: offline, or a resolver that is silent or broken, is no answer.
 */
export async function isNoSuchHost(host: string, resolve: (host: string) => Promise<unknown> = (name) => dns.resolve4(name)): Promise<boolean> {
  try {
    await resolve(host);
    return false;
  } catch (error) {
    return ['ENOTFOUND', 'ENODATA'].includes(errorDiagnostic(error).code ?? '');
  }
}

const gaveNoAnswerInTime = (error: unknown): boolean => /timed?_?out/i.test(failureCause(error));
/** The server is there and could not say: overloaded, or broken. */
const isServerTrouble = (status: number): boolean => status === 429 || status >= 500;

/** Why no connection was made. */
async function unreached(url: string, error: unknown, noSuchHost: (host: string) => Promise<boolean>): Promise<Attempt['failed']> {
  if (gaveNoAnswerInTime(error)) return 'no-answer';
  const cause = failureCause(error);
  if (/CONN(?:ECTION_)?REFUSED/.test(cause)) return 'nothing-there';
  return /NAME_NOT_RESOLVED|ENOTFOUND/.test(cause) && await noSuchHost(new URL(url).hostname) ? 'nothing-there' : 'unreachable';
}

async function tryUrl(
  fetch: FetchLike,
  url: string,
  email: string,
  source: DiscoveredKey['source'],
  noSuchHost: (host: string) => Promise<boolean>,
): Promise<Attempt> {
  let body: Uint8Array | null;
  let status = 0;
  try {
    const fetched = await fetchBounded(async (asked) => {
      const response = await fetch(asked);
      status = response.status;
      return response;
    }, url, MAX_KEY_BYTES);
    body = fetched?.bytes ?? null;
  } catch (error) {
    return { key: null, failed: await unreached(url, error, noSuchHost) };
  }
  if (!body || body.length === 0) return { key: null, failed: isServerTrouble(status) && 'no-answer' };
  try {
    const keys = await readAllKeys(body);
    const picked = await pickEncryptionKey(keys, email);
    if (!picked) return { key: null, failed: false };
    return {
      key: { source, armoredPublicKey: picked.toPublic().armor(), fingerprint: picked.getFingerprint().toUpperCase() },
      failed: false,
    };
  } catch {
    // Not a key at all (an HTML 200 page from a catch-all host is common).
    return { key: null, failed: false };
  }
}

export async function lookupPublicKey(
  email: string,
  policy: KeyLookupPolicy,
  fetch: FetchLike,
  noSuchHost: (host: string) => Promise<boolean> = isNoSuchHost,
): Promise<KeyLookupResult> {
  let failed = false;
  // [url, source, whether an unreachable host counts as a failure]. Most
  // domains have no `openpgpkey.` subdomain at all, so not reaching the
  // advanced WKD host is the ordinary case, not an outage. One that is silent
  // or answers with a server error is an outage: the key may well be there.
  // A mail domain without a web server publishes no key: read as a failure, the
  // composer waited for an answer that could never come (EXT-P8). The key
  // server is always there, so not reaching it is a failure whatever the cause.
  const attempts: Array<[string, DiscoveredKey['source'], boolean]> = [];
  const wkd = policy.wkd ? wkdUrls(email) : null;
  if (wkd) attempts.push([wkd.advanced, 'wkd', false], [wkd.direct, 'wkd', true]);
  if (policy.keyserver && email.includes('@')) attempts.push([keyserverUrl(email), 'keyserver', true]);
  for (const [url, source, countsFailure] of attempts) {
    const attempt = await tryUrl(fetch, url, email, source, noSuchHost);
    failed ||= attempt.failed === 'no-answer' || (attempt.failed === 'unreachable' && countsFailure) || (attempt.failed === 'nothing-there' && source === 'keyserver');
    if (attempt.key) return { key: attempt.key, failed: false };
  }
  return { key: null, failed };
}
