import { showActionNotice } from '../store/action-notice';
import { useEmailStore } from '../store/email-store';

import { resolveInboxAssistantSource } from './inbox-assistant-source';
import { openEmailFromNotification } from './open-email-from-notification';

/**
 * Open an email of the account on screen that the open list may not show (a row of the AI
 * dashboard: older mail, another folder). It is looked up in main and opened by its
 * conversation; selecting it in the list opened an empty reader. `navigate` takes the user
 * to the Mail page, or asks first when settings are not saved.
 */
export async function openStoredEmail(emailId: string, navigate: (open: () => void) => void): Promise<void> {
  const accountId = useEmailStore.getState().activeAccountId;
  try {
    if (!accountId) throw new Error('no account');
    const email = await resolveInboxAssistantSource({ accountId, emailId });
    navigate(() => openEmailFromNotification(email.emailId, email.accountId, email.threadId));
  } catch {
    showActionNotice('This email could not be opened. It may have been deleted.');
  }
}
