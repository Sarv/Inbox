/**
 * Main's own proof that an account being ADDED really signed in.
 *
 * `accounts:setActive` opens (and creates) a mailbox database only for an
 * account the registry lists — except while one is being added: the add flow
 * points main at the new account before its first connect, and the renderer
 * writes the registry row only once that connect succeeds. That exception used
 * to rest on the renderer's word alone (`{ adding: true }`), so any id could be
 * activated unregistered, any number of times, each one a new database, an
 * open storage and a sync engine nobody closed.
 *
 * Now the exception needs a proof main recorded itself: a successful
 * `imap:probeCredentials` for that address and host. Every add path probes
 * first — `addAccount` itself, and the onboarding steps that pass
 * `alreadyVerified` (email setup, Sarv sign-in) probe just before. A proof
 * names exactly one account id (`accountIdFor(username, host)`, the id the add
 * flow mints), is good for one activation, and expires.
 */
import { accountIdFor } from '@sarvinbox/core';

/** How long after its probe an add may still activate the new account. */
export const ADD_PROOF_TTL_MS = 10 * 60_000;
/** Proofs kept at once; the oldest goes first. Bounded: they are cheap, but not free. */
const MAX_PROOFS = 16;

/** account id → when its probe succeeded. Memory only: a proof never outlives the process. */
const proofs = new Map<string, number>();

/** Record that `username` on `host` just signed in (a successful probe). */
export function noteVerifiedAccount(username: unknown, host: unknown, now: number = Date.now()): void {
  if (typeof username !== 'string' || typeof host !== 'string' || !username.trim() || !host.trim()) return;
  const id = accountIdFor(username, host);
  proofs.delete(id); // re-insert as the newest
  proofs.set(id, now);
  while (proofs.size > MAX_PROOFS) proofs.delete(proofs.keys().next().value as string);
}

/**
 * Whether `accountId` has an unused, unexpired proof — and USE it: a proof
 * admits one activation. An expired one is dropped either way.
 */
export function takeVerifiedAccount(accountId: string, now: number = Date.now()): boolean {
  const at = proofs.get(accountId);
  if (at === undefined) return false;
  proofs.delete(accountId);
  return now - at >= 0 && now - at <= ADD_PROOF_TTL_MS;
}

/** Forget every proof. Tests only. */
export function clearVerifiedAccounts(): void {
  proofs.clear();
}
