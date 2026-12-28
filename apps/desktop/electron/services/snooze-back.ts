import { addTag, isSnoozedCopy, removeTag, SNOOZED_TAG, type EmailRecord } from '@sarvinbox/core';

type SnoozeFields = Pick<EmailRecord, 'tags'> & Partial<Pick<EmailRecord, 'snoozeUntil' | 'snoozeOriginalTags'>>;

/**
 * What to write when a move is taken back (Undo, or a move the server queue
 * refused): `tags`, and the snooze the email had `before` it. The database ends
 * the snooze of mail that goes to Trash or Spam, so tags alone would leave the
 * email awake. The time is put back as it was: when it has passed meanwhile,
 * the snooze checker's next pass brings the email back as at any other start.
 */
export function withSnoozeBack(before: Partial<SnoozeFields>, tags: string): SnoozeFields {
  if (!isSnoozedCopy(before)) return { tags };
  return {
    tags: addTag(tags, SNOOZED_TAG),
    snoozeUntil: before.snoozeUntil,
    snoozeOriginalTags: before.snoozeOriginalTags ?? removeTag(before.tags || '||', SNOOZED_TAG),
  };
}
