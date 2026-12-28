// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdvancedTab } from '../../../../../src/components/settings/AdvancedTab';
import { defaultSettings } from '../../../../../src/components/settings/types';
import { useEmailStore } from '../../../../../src/store/email-store';
import { cleanup, fire, render, settle, type Mounted } from '../../../../helpers/render';

vi.mock('../../../../../src/components/settings/UpdatesSection', () => ({ UpdatesSection: () => null }));
vi.mock('../../../../../src/components/settings/EraseLocalDataSection', () => ({ EraseLocalDataSection: () => null }));

/**
 * Settings → Advanced: compressing a mailbox and grouping older mail.
 *
 * What breaks if this file goes red: a button that does nothing and says
 * nothing, a failure that shows a raw error, or words that only a developer
 * understands. (What is fetched first is tested in Settings.controls.)
 */
const BIG = { accountId: 'a', email: 'a@example.org', host: 'imap.example.org', fileBytes: 4e9, freeBytes: 2e9, liveBytes: 2e9, freeRatio: 0.5, worthwhile: true };
const FULL = { ...BIG, accountId: 'b', email: 'b@example.org', freeBytes: 0, freeRatio: 0, worthwhile: false };
const getUsage = vi.fn();
const compact = vi.fn();
const repairThreading = vi.fn();
let view: Mounted;
const button = (text: string) => view.all('button').find((b) => b.textContent?.trim() === text) as HTMLButtonElement;
const press = async (text: string) => { fire(button(text), 'click'); await settle(); };
const text = () => document.body.textContent!;

beforeEach(async () => {
  getUsage.mockReset().mockResolvedValue({ success: true, data: [BIG, FULL] });
  compact.mockReset();
  repairThreading.mockReset();
  window.electronAPI = { storage: { getUsage, compact }, emails: { repairThreading } } as unknown as typeof window.electronAPI;
  view = render(<AdvancedTab settings={defaultSettings} updateSetting={vi.fn()} />);
  await settle();
});
afterEach(() => { cleanup(); document.body.innerHTML = ''; });

describe('Compress', () => {
  // Breaks: the button is dead and nobody says why, or it rebuilds a mailbox to win nothing.
  it('can be pressed only where it is worth it, and says why not elsewhere', () => {
    const buttons = view.all('button').filter((b) => b.textContent?.trim() === 'Compress') as HTMLButtonElement[];
    expect(buttons.map((b) => b.disabled)).toEqual([false, true]);
    expect(text()).toContain('Nothing worth compressing yet. New mail will fill the empty space.');
    expect(text()).toContain('(50%)');
    expect(text()).toContain('· no empty space');
  });

  // Breaks: a failed rebuild shows a raw error, or looks as if it worked.
  it.each([
    ['main refused it', async () => ({ success: false }), 'The mailbox could not be compressed. Your mail is as it was. Try again in a moment.'],
    ['main gave a reason', async () => ({ success: false, error: 'There is not enough free disk space.' }), 'There is not enough free disk space.'],
    ['main did not answer', async () => { throw new Error('ipc secret'); }, 'The mailbox could not be compressed. Your mail is as it was. Try again in a moment.'],
  ])('says so in one plain sentence when %s', async (_why, answer, sentence) => {
    compact.mockImplementation(answer);
    await press('Compress');
    expect(compact).not.toHaveBeenCalled(); // it asks first
    fire([...view.find('[role$="dialog"]')!.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Compress')!, 'click');
    await settle();
    expect(compact).toHaveBeenCalledExactlyOnceWith('a');
    expect(text()).toContain(sentence);
    expect(text()).not.toContain('ipc secret');
    expect(getUsage).toHaveBeenCalledTimes(2);
  });

  // Breaks: the open account stays Disconnected for up to two minutes after it was compressed, and gets no mail.
  it.each([
    ['the open account', 'a', async () => ({ success: true, data: { beforeBytes: 4e9, afterBytes: 2e9, reclaimedBytes: 2e9, elapsedMs: 1000 } }), 1],
    // The connection was closed then too.
    ['the open account, also when it failed', 'a', async () => ({ success: false }), 1],
    ['another account than the open one: not its own', 'b', async () => ({ success: false }), 0],
  ])('connects again as soon as it is over: %s', async (_which, activeAccountId, answer, times) => {
    const before = useEmailStore.getState();
    const ensureConnectionAndSync = vi.fn(async () => {});
    useEmailStore.setState({ activeAccountId, ensureConnectionAndSync });
    try {
      compact.mockImplementation(async () => { expect(ensureConnectionAndSync).not.toHaveBeenCalled(); return answer(); });
      await press('Compress');
      expect(ensureConnectionAndSync).not.toHaveBeenCalled();
      fire([...view.find('[role$="dialog"]')!.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Compress')!, 'click');
      await settle();
      expect(ensureConnectionAndSync).toHaveBeenCalledTimes(times);
    } finally { useEmailStore.setState({ activeAccountId: before.activeAccountId, ensureConnectionAndSync: before.ensureConnectionAndSync }); }
  });
});

describe('Group older emails', () => {
  // Breaks: mail is regrouped, which cannot be undone, without the user having agreed.
  it('asks with the real number first, and does nothing on Cancel', async () => {
    repairThreading.mockResolvedValue({ success: true, data: { emailsRetargeted: 12 } });
    await press('Group older emails');
    expect(text()).toContain('12 emails will be grouped into conversations with other emails that share the same subject and sender. This cannot be undone.');
    await press('Cancel');
    expect(repairThreading.mock.calls).toEqual([[{ dryRun: true }]]);
  });

  it('says when there is nothing to group', async () => {
    repairThreading.mockResolvedValue({ success: true, data: { emailsRetargeted: 0 } });
    await press('Group older emails');
    expect(text()).toContain('Your emails are already grouped into conversations. There is nothing to do.');
  });

  // Breaks: a failure shows an error text of the program, or nothing at all.
  it('says so in one plain sentence when it fails, before or after the question', async () => {
    const FAILED = 'Your emails could not be grouped. Try again in a moment.';
    repairThreading.mockResolvedValueOnce({ success: false });
    await press('Group older emails');
    expect(text()).toContain(FAILED);

    repairThreading.mockRejectedValueOnce(new Error('ipc secret'));
    await press('Group older emails');
    expect(text()).toContain(FAILED);
    expect(text()).not.toContain('ipc secret');

    repairThreading.mockResolvedValueOnce({ success: true, data: { emailsRetargeted: 1 } }).mockResolvedValueOnce({ success: false });
    await press('Group older emails');
    expect(text()).toContain('1 email will be grouped');
    await press('Group');
    expect(text()).toContain(FAILED);
  });

  it('says how many were grouped', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); // it reloads the window a moment later
    repairThreading.mockResolvedValue({ success: true, data: { emailsRetargeted: 12 } });
    fire(button('Group older emails'), 'click');
    await vi.waitFor(() => expect(button('Group')).toBeDefined());
    fire(button('Group'), 'click');
    await vi.waitFor(() => expect(text()).toContain('12 emails grouped. Reloading…'));
    expect(repairThreading).toHaveBeenLastCalledWith({ dryRun: false });
    vi.clearAllTimers();
    vi.useRealTimers();
  });
});
