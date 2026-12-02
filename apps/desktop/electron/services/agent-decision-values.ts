/**
 * The values a renderer may write into an agent decision row when it resolves
 * one (`agent:resolveDecision`, `agent:resolveProposal`).
 *
 * Both handlers used to cast whatever arrived (`as any`) straight into the
 * parameterized UPDATE. The SQL was safe, but any string became the row's
 * status or action, and the learning code reads those back as its enums — an
 * unknown status is a decision no query counts, and a bogus action a user
 * correction nothing understands. Each set below is the full enum, checked by
 * the compiler (a `Record` over the union fails to build when the core type
 * gains or loses a member), so a renderer value outside it is refused.
 */
import type { AgentDecisionStatus, UserActionType } from '@sarvinbox/core';

/**
 * The statuses a decision can be RESOLVED to. `pending` is the unresolved
 * state: writing it from a resolve call would stamp `resolved_at` on a row that
 * then reads as still waiting.
 */
const RESOLVED_STATUSES: Readonly<Record<Exclude<AgentDecisionStatus, 'pending'>, true>> = {
  approved: true,
  rejected: true,
  auto: true,
  expired: true,
  overridden: true,
};

/**
 * What the user actually did instead, recorded with the resolution: any
 * {@link UserActionType}, plus `dismissed` — what the composer and the agent
 * dashboard (and the pipeline's own housekeeping) record when a proposal is
 * thrown away without another action. It is not a mail action, so it is not
 * in the core union, but it is in the data.
 */
const ACTUAL_ACTIONS: Readonly<Record<UserActionType | 'dismissed', true>> = {
  read: true,
  unread: true,
  star: true,
  unstar: true,
  archive: true,
  delete: true,
  spam: true,
  move: true,
  label_add: true,
  label_remove: true,
  snooze: true,
  unsnooze: true,
  reply: true,
  reply_all: true,
  forward: true,
  important: true,
  unimportant: true,
  mute: true,
  open: true,
  ignore: true,
  dismissed: true,
};

function isOwnKey<T extends object>(table: T, value: unknown): value is keyof T {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(table, value);
}

/** `value` as a resolved decision status, or null when it is not one. */
export function resolvedDecisionStatus(value: unknown): Exclude<AgentDecisionStatus, 'pending'> | null {
  return isOwnKey(RESOLVED_STATUSES, value) ? value : null;
}

/**
 * `value` as a recorded actual action. `undefined` / `null` mean "none given"
 * (the row keeps what it had); anything else must be a known action.
 */
export function decisionActualAction(
  value: unknown,
): { ok: true; action: UserActionType | 'dismissed' | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, action: null };
  return isOwnKey(ACTUAL_ACTIONS, value) ? { ok: true, action: value } : { ok: false };
}
