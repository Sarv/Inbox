import { addTag, isFiledUnderLabel, isUnderLabel, removeTag, sanitizeTagName, type EmailRecord, type Label } from '@sarvinbox/core';

/** What the user reads when a label cannot be taken off, because on the server the mail is in its folder. */
export const FILED_LABEL_MESSAGE = 'This mail is in this label\'s folder on the mail server. Move it to another folder to take the label off.';

export interface EmailLabelStorage {
  getEmail(id: string): Promise<Pick<EmailRecord, 'tags' | 'folderId'> | null>;
  updateEmail(id: string, updates: { tags: string }): Promise<unknown>;
  getLabels(): Promise<Array<Pick<Label, 'name' | 'serverFolders'>>>;
}

/**
 * Put a label (by name) on an email or take it off: the label's name as a
 * tag, local only, like an AI category. The one way both the mail view
 * (`emails:setLabel`) and the Inbox Agent's change sets do it.
 *
 * Answers what happened, so a caller can tell a change from "already so":
 * `missing` when the email is not in this account's store, `filed` when the
 * label stays because the email lies in the label's folder on the server
 * ("Show in webmail"). The tag is that folder's as well; without it the mail
 * would be in no list, and still in the folder there.
 */
export async function setEmailLabel(
  storage: EmailLabelStorage, emailId: string, name: string, on: boolean,
): Promise<'changed' | 'unchanged' | 'missing' | 'filed'> {
  const tag = sanitizeTagName((name || '').trim());
  if (!tag) throw new Error('Label is required');
  const email = await storage.getEmail(emailId);
  if (!email) return 'missing';
  const label = (await storage.getLabels()).find((item) => sanitizeTagName(item.name) === tag) ?? { name: tag };
  const tags = email.tags || '||';
  if (isUnderLabel(tags, label) === on) return 'unchanged';
  if (!on && isFiledUnderLabel(email, label)) return 'filed';
  await storage.updateEmail(emailId, { tags: on ? addTag(tags, tag) : removeTag(tags, tag) });
  return 'changed';
}
