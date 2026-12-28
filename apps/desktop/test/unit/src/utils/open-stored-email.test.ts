import { beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this goes red: a click on a row of the AI dashboard (a suggestion, a
// draft, something the AI did) opens an empty reader, because the email is not in the open
// list; or an email that is gone does nothing at all.

const h = vi.hoisted(() => ({ accountId: 'acct-b' as string | null, notice: vi.fn(), open: vi.fn() }));
vi.mock('../../../../src/store/email-store', () => ({ useEmailStore: { getState: () => ({ activeAccountId: h.accountId }) } }));
vi.mock('../../../../src/store/action-notice', () => ({ showActionNotice: h.notice }));
vi.mock('../../../../src/utils/open-email-from-notification', () => ({ openEmailFromNotification: h.open }));

import { openStoredEmail } from '../../../../src/utils/open-stored-email';

const source = vi.fn();
const GONE = 'This email could not be opened. It may have been deleted.';

beforeEach(() => {
  vi.clearAllMocks();
  h.accountId = 'acct-b';
  source.mockResolvedValue({ success: true, data: { emailId: 'old-mail', threadId: 'its-thread' } });
  vi.stubGlobal('window', { electronAPI: { inboxAssistant: { source } } });
});

describe('opening an email the list does not show', () => {
  it('opens it by its conversation in the account on screen, once the user is let through', async () => {
    let letThrough = () => {};
    await openStoredEmail('old-mail', (open) => { letThrough = open; });
    expect(source).toHaveBeenCalledWith({ accountId: 'acct-b', emailId: 'old-mail', filename: undefined });
    // Unsaved settings may still keep the user on the page.
    expect(h.open).not.toHaveBeenCalled();
    letThrough();
    expect(h.open).toHaveBeenCalledExactlyOnceWith('old-mail', 'acct-b', 'its-thread');
    expect(h.notice).not.toHaveBeenCalled();
  });

  it.each([
    ['the email is gone', () => source.mockResolvedValue({ success: false, error: 'gone' })],
    ['main does not answer', () => source.mockRejectedValue(new Error('no answer'))],
    ['there is no account', () => { h.accountId = null; }],
  ])('says so and leaves the page alone when %s', async (_why, arrange) => {
    arrange();
    const navigate = vi.fn();
    await openStoredEmail('old-mail', navigate);
    expect(navigate).not.toHaveBeenCalled();
    expect(h.notice).toHaveBeenCalledExactlyOnceWith(GONE);
  });
});
