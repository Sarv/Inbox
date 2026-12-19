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
 *
 * The same proof is what lets a NEW id into the registry at all
 * (`accounts:save`, see upsertRegistryAccounts): the registry is what every
 * other gate trusts, so a row main never saw sign in would make the id
 * "configured" and walk it past `accounts:setActive` without a proof. The add
 * flow writes its row after its activation used the proof, so a used proof
 * still admits that one row, within the same window; writing the row spends it
 * (`settleVerifiedAccount`).
 */
import { accountIdFor } from '@sarvinbox/core';

/** How long after its probe an add may still activate the new account. */
export const ADD_PROOF_TTL_MS = 10 * 60_000;
/** Proofs kept at once; the oldest goes first. Bounded: they are cheap, but not free. */
const MAX_PROOFS = 16;

/** account id → when its probe succeeded. Memory only: a proof never outlives the process. */
const proofs = new Map<string, number>();
/**
 * account id → when the proof an add's activation used was recorded. Kept so
 * the add's registry row, written after that activation, is admitted on it.
 */
const activated = new Map<string, number>();

function remember(map: Map<string, number>, id: string, at: number): void {
  map.delete(id); // re-insert as the newest
  map.set(id, at);
  while (map.size > MAX_PROOFS) map.delete(map.keys().next().value as string);
}

function fresh(at: number | undefined, now: number): boolean {
  return at !== undefined && now - at >= 0 && now - at <= ADD_PROOF_TTL_MS;
}

/**
 * Record that `username` on `host` just signed in (a successful probe). Not
 * `imap:connect`: a connect fills an account that is already configured or one
 * the add flow activated, and never moves an account to another server (whose
 * id would then be new), so it has no id to register.
 */
export function noteVerifiedAccount(username: unknown, host: unknown, now: number = Date.now()): void {
  if (typeof username !== 'string' || typeof host !== 'string' || !username.trim() || !host.trim()) return;
  remember(proofs, accountIdFor(username, host), now);
}

/**
 * Whether `accountId` has an unused, unexpired proof — and USE it: a proof
 * admits one activation. An expired one is dropped either way.
 */
export function takeVerifiedAccount(accountId: string, now: number = Date.now()): boolean {
  const at = proofs.get(accountId);
  if (at === undefined) return false;
  proofs.delete(accountId);
  if (!fresh(at, now)) return false;
  remember(activated, accountId, at);
  return true;
}

/**
 * Whether main saw `accountId` sign in recently enough for a NEW registry row
 * to be written for it: a proof not used yet, or the one an add's activation
 * used. Spends nothing — `settleVerifiedAccount` does, once the row is written.
 */
export function hasVerifiedAccount(accountId: string, now: number = Date.now()): boolean {
  return fresh(proofs.get(accountId), now) || fresh(activated.get(accountId), now);
}

/** `accountId`'s registry row is written: whatever proof it had is spent. */
export function settleVerifiedAccount(accountId: string): void {
  proofs.delete(accountId);
  activated.delete(accountId);
}

/** Forget every proof. Tests only. */
export function clearVerifiedAccounts(): void {
  proofs.clear();
  activated.clear();
}
