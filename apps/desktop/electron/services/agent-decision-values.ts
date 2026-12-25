/**
 * The action a renderer may record in an agent decision row when it resolves
 * one (`agent:resolveProposal`; its status is approved or rejected, chosen by
 * the handler).
 *
 * The handler used to cast whatever arrived (`as any`) straight into the
 * parameterized UPDATE. The SQL was safe, but any string became the row's
 * action, and the learning code reads it back as its enum — a bogus action is
 * a user correction nothing understands. The set below is the full enum,
 * checked by the compiler (a `Record` over the union fails to build when the
 * core type gains or loses a member), so a renderer value outside it is
 * refused.
 *
 * `agent:resolveDecision`, which also took a status from the renderer, was
 * removed (CASA revalidation): nothing in the app called it.
 */
import type { UserActionType } from '@sarvinbox/core';

/**
 * What the user actually did instead, recorded with the resolution: any
 * {@link UserActionType}, plus `dismissed` — what the composer and the agent
 * dashboard (and the pipeline's own housekeeping) record when a proposal is
 * thrown away without another action. It is not a mail action, so it is not
 * in the core union, but it is in the data. An `undo` is logged by main alone and
 * answers no proposal.
 */
type ActualAction = Exclude<UserActionType, 'undo'> | 'dismissed';
const ACTUAL_ACTIONS: Readonly<Record<ActualAction, true>> = {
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

/**
 * `value` as a recorded actual action. `undefined` / `null` mean "none given"
 * (the row keeps what it had); anything else must be a known action.
 */
export function decisionActualAction(
  value: unknown,
): { ok: true; action: ActualAction | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, action: null };
  return isOwnKey(ACTUAL_ACTIONS, value) ? { ok: true, action: value } : { ok: false };
}
