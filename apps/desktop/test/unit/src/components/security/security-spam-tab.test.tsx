// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Security } from '../../../../../src/components/security/Security';
import { useEmailStore } from '../../../../../src/store/email-store';
import { resetTrustedSenders } from '../../../../../src/utils/trusted-senders';
import { act, fire, render, settle, type Mounted } from '../../../../helpers/render';

/**
 * Security → Spam: the reader's own verdicts.
 *
 * What breaks if this file goes red: reporting a message as spam here also
 * withdraws its sender's trust in main, but the trusted-sender list on this
 * very page (and the copy the shield and 'trusted' remote images read) kept
 * the sender until a restart — their other mail still counted as trusted.
 */

let mounted: Mounted | null = null;
let trusted: Array<{ email: string; createdAt: number }>;

const mount = async (verdictResult: { success: boolean }) => {
  trusted = [{ email: 'promo@shop.example', createdAt: 1 }];
  const setUserVerdict = vi.fn(async () => {
    if (verdictResult.success) trusted = []; // main untrusts the reported sender
    return verdictResult;
  });
  const listTrustedSenders = vi.fn(async () => ({ success: true, data: trusted }));
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    spam: {
      listJudged: async () => ({
        success: true,
        data: [{
          id: 'e1', subject: 'Deals', fromAddress: 'promo@shop.example', fromName: null, date: 1_770_000_000,
          folderPath: 'INBOX', tags: '|INBOX|', spamScore: 4, spamReasons: '[]', spamUserVerdict: null, place: 'inbox',
        }],
      }),
      onReputationProgress: () => () => {},
      setUserVerdict,
      listTrustedSenders,
      untrustSender: vi.fn(),
    },
  };
  mounted = render(<Security initialTab="spam" />);
  await settle();
  return { setUserVerdict, listTrustedSenders };
};

afterEach(() => {
  mounted?.unmount();
  mounted = null;
  resetTrustedSenders();
  document.body.innerHTML = '';
});

describe('Security → Spam — reporting a sender', () => {
  // Breaks: the reported sender stays in the trusted list (and trusted) until restart.
  it('re-reads the trusted senders once the report is stored', async () => {
    const { setUserVerdict, listTrustedSenders } = await mount({ success: true });
    expect(mounted!.container.textContent).toContain('promo@shop.example');
    const before = listTrustedSenders.mock.calls.length;

    await act(async () => { fire(mounted!.byLabel('Spam'), 'click'); });
    await settle();

    expect(setUserVerdict).toHaveBeenCalledWith('e1', 'spam');
    expect(listTrustedSenders.mock.calls.length).toBeGreaterThan(before);
  });

  // Breaks: mail the user reported themselves reads "No stored reasons — tagged by the AI categoriser".
  it('says of mail the user reported that they did, and of other mail without reasons what is known', async () => {
    const row = {
      id: 'e1', subject: 'Deals', fromAddress: 'promo@shop.example', fromName: null, date: 1_770_000_000,
      folderPath: 'Spam', tags: '|Spam|spam|', spamScore: null, spamReasons: null, place: 'spam',
    };
    await mount({ success: true });
    mounted!.unmount();
    (window as unknown as { electronAPI: { spam: { listJudged: unknown } } }).electronAPI.spam.listJudged = async () => ({
      success: true, data: [{ ...row, spamUserVerdict: 'spam' }, { ...row, id: 'e2', spamUserVerdict: null }],
    });
    mounted = render(<Security initialTab="spam" />);
    await settle();
    const why = [...mounted.container.querySelectorAll('tbody tr')].map((line) => line.children[2]?.textContent);
    expect(why).toEqual(['You marked it as spam', 'No stored reasons — tagged by the AI categoriser']);
  });

  // A report main refused changed nothing — trust included.
  it('re-reads nothing when the report was refused', async () => {
    const { listTrustedSenders } = await mount({ success: false });
    const before = listTrustedSenders.mock.calls.length;

    await act(async () => { fire(mounted!.byLabel('Spam'), 'click'); });
    await settle();

    expect(listTrustedSenders.mock.calls.length).toBe(before);
  });
});

describe('Security → Spam — where the mail is', () => {
  const judged = (id: string, over: Record<string, unknown>) => ({
    id, subject: `Mail ${id}`, fromAddress: 'service@bank.example', fromName: null, date: 1_770_000_000,
    folderPath: 'INBOX', tags: '|INBOX|spam|', spamScore: 6, spamReasons: '[]', spamUserVerdict: null, place: 'inbox', ...over,
  });
  const show = async (rows: unknown[], setUserVerdict = vi.fn(async () => ({ success: true } as { success: boolean; error?: string }))) => {
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      spam: {
        listJudged: async () => ({ success: true, data: rows }), onReputationProgress: () => () => {}, setUserVerdict,
        listTrustedSenders: async () => ({ success: true, data: [] }),
      },
    };
    mounted = render(<Security initialTab="spam" />);
    await settle();
    return setUserVerdict;
  };
  const text = () => mounted!.container.textContent ?? '';

  // Breaks: phishing that stands in the Inbox is counted as "filed as spam", with no way
  // offered to file it.
  it('tells mail that is only marked from mail that was filed, and offers to move it', async () => {
    const setUserVerdict = await show([
      judged('marked', {}),
      judged('filed', { folderPath: 'Spam', tags: '|Spam|spam|', place: 'spam' }),
      judged('odd', { tags: '|INBOX|', spamScore: 4 }),
      judged('mine', { spamUserVerdict: 'ham' }),
    ]);

    expect(text()).toContain('1 filed as spam');
    expect(text()).toContain('1 marked as spam, not moved');
    expect(text()).toContain('1 suspicious, left in place');
    expect(text()).toContain('1 overruled by you');
    expect(text()).toContain('INBOX · marked as spam, not moved');
    // The filed one has nothing left to do; the suspicious and the cleared one can be reported.
    expect(mounted!.all('button').filter((b) => b.getAttribute('aria-label') === 'Move to Spam')).toHaveLength(1);
    expect(mounted!.all('button').filter((b) => b.getAttribute('aria-label') === 'Spam')).toHaveLength(2);

    await act(async () => { fire(mounted!.byLabel('Move to Spam'), 'click'); });
    await settle();
    expect(setUserVerdict).toHaveBeenCalledWith('marked', 'spam');
  });

  // Breaks: spam the user deleted or archived is listed as left in the Inbox, and "Move to
  // Spam" takes it out of Trash again and blocks its sender.
  it('does not offer to move mail that is in Trash or Archive', async () => {
    await show([
      judged('filed', { folderPath: 'Spam', place: 'spam' }),
      judged('deleted', { folderPath: 'Trash', tags: '|Trash|spam|', place: 'elsewhere' }),
      judged('archived', { folderPath: 'Archive', tags: '|Archive|spam|', place: 'elsewhere' }),
    ]);
    expect(text()).toContain('1 filed as spam');
    expect(text()).toContain('2 marked as spam, in Trash or another folder');
    expect(text()).toContain('0 suspicious, left in place');
    expect(text()).not.toContain('not moved');
    expect(mounted!.byLabel('Move to Spam')).toBeNull();
    expect(mounted!.byLabel('Spam')).toBeNull();
  });

  it('says nothing about marked mail when all of it was filed', async () => {
    await show([judged('filed', { folderPath: 'Spam', place: 'spam' })]);
    expect(text()).not.toContain('not moved');
    expect(mounted!.byLabel('Move to Spam')).toBeNull();
  });

  // Breaks: an account without a Spam folder: the button is pressed, nothing moves, and
  // nothing says why.
  it.each([
    ['main refused it', async () => ({ success: false, error: 'This account has no Spam folder.' }), 'This account has no Spam folder.'],
    ['the call failed', async () => { throw new Error('ipc'); }, 'Could not save your spam verdict for this email.'],
  ])('says why when %s', async (_case, answer, sentence) => {
    await show([judged('marked', {})], vi.fn(answer as () => Promise<{ success: boolean; error?: string }>));
    await act(async () => { fire(mounted!.byLabel('Move to Spam'), 'click'); });
    await settle();
    expect(mounted!.find('[role="alert"]')?.textContent).toBe(sentence);
  });
});

describe('Security → Spam — whose list', () => {
  // Breaks: mail of another account is missing here and nothing says that this is not its list, or it stays under the next account's name.
  it('names the account and follows it', async () => {
    const account = (id: string) => ({ id, email: `me@${id}.test`, imapConfig: {}, smtpConfig: null, smtpConfigured: false }) as never;
    const open = (id: string | null) => act(() => { useEmailStore.setState({ accounts: [account('a'), account('b')], activeAccountId: id }); });
    try {
      open('a');
      await mount({ success: true });
      const heading = () => mounted!.all('h2').find((h) => h.textContent?.startsWith('Spam filter'))?.textContent;
      expect(heading()).toBe('Spam filter — me@a.test');
      expect(mounted!.container.textContent).toContain('promo@shop.example');
      (window as unknown as { electronAPI: { spam: { listJudged: unknown } } }).electronAPI.spam.listJudged = async () => ({ success: true, data: [] });
      open('b'); await settle();
      expect(heading()).toBe('Spam filter — me@b.test');
      expect(mounted!.container.textContent).toContain('Nothing yet');
    } finally { open(null); }
  });
});
