// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Security } from '../../../../../src/components/security/Security';
import { act, fire, render, settle, type Mounted } from '../../../../helpers/render';

/**
 * The Overview's reputation card — the one place that says, in words, who is
 * told about the user's incoming mail.
 *
 * What breaks if this file goes red: the card names the wrong party (or none)
 * for the blocklist lookups made as mail arrives, sends the user to the
 * Settings > General control that no longer exists, or offers "Run now" for a
 * background pass that has nothing to do.
 */
type State = {
  pending: number; judged: number; filed: number; linkPending: number; linkJudged: number;
  blocklists: string | null; blocklistStatus?: string; linkProvider: string | null; domainAge: boolean; ageChecked: number;
  notes: string[]; running: boolean; lastRun: number | null; passes: number; failed: boolean;
};
const base: State = {
  pending: 0, judged: 0, filed: 0, linkPending: 0, linkJudged: 0, blocklists: 'local-dnsbl', linkProvider: null,
  domainAge: true, ageChecked: 0, notes: [], running: false, lastRun: null, passes: 1, failed: false,
};

let mounted: Mounted | null = null;
let progress: ((state: State) => void) | null = null;
const kickReputation = vi.fn(async (): Promise<{ success: boolean; error?: string }> => ({ success: true }));
interface Backfill { remaining: number; done: number; running: boolean; drained: boolean }
let backfill: Backfill | null = null;
let backfillProgress: ((state: Backfill) => void) | null = null;
const kickHeaderBackfill = vi.fn(async (): Promise<{ success: boolean }> => ({ success: true }));

const mount = async (state: Partial<State>) => {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    security: {
      getHeaderBackfillState: async () => ({ success: backfill !== null, data: backfill }),
      onHeaderBackfillProgress: (cb: (s: Backfill) => void) => { backfillProgress = cb; return () => {}; },
      kickHeaderBackfill,
    },
    spam: {
      getReputationState: async () => ({ success: true, data: { ...base, ...state } }),
      onReputationProgress: (cb: (s: State) => void) => { progress = cb; return () => { progress = null; }; },
      kickReputation,
    },
  };
  mounted = render(<Security initialTab="overview" />);
  await settle();
  return mounted;
};
/** The green shield of the reputation card itself. */
const tick = () => mounted!.all('p').find((p) => /^Blocklists are/.test(p.textContent ?? ''))!.closest('.rounded-lg')!.querySelector('.text-green-600');
const text = () => mounted!.container.textContent ?? '';
const runNow = () => mounted!.all('button').find((b) => b.textContent === 'Run now') ?? null;

beforeEach(() => { kickReputation.mockClear(); kickHeaderBackfill.mockClear(); backfill = null; });
afterEach(() => {
  mounted?.unmount();
  mounted = null;
  progress = null;
  document.body.innerHTML = '';
});

describe('the reputation card', () => {
  it('names this computer’s DNS as who is asked about every arriving sender, and what the background pass did', async () => {
    await mount({ judged: 3, linkJudged: 2, filed: 1, pending: 4, ageChecked: 7 });
    expect(text()).toContain('Blocklists are asked about every arriving sender through this computer’s DNS.');
    expect(text()).toContain('Background checks: 5 messages judged this session, 1 filed as spam by them, 4 waiting.');
    expect(text()).toContain('7 domain registration dates looked up.');
    expect(text()).not.toContain('Settings → General');
  });

  it('names the Sarv service, and says when link domains are asked about too', async () => {
    await mount({ blocklists: 'sarv', linkProvider: 'sarv' });
    expect(text()).toContain('through the Sarv reputation service, and about the domains a message links to once its body is downloaded.');
  });

  // Regression: the old card pointed at a Settings > General control that no
  // longer exists. Off is changed where it is set.
  it('says blocklists are off, and where to change that', async () => {
    await mount({ blocklists: null, domainAge: false });
    expect(text()).toContain('Blocklists are off');
    expect(text()).toContain('Change this under Security → Blocklists.');
    expect(text()).not.toContain('Background checks');
    expect(text()).not.toContain('Sarv’s reputation service');
  });

  // Breaks: after upgrade, a user who had chosen Sarv's reputation service (which no build
  // can ask yet), whose DNS servers are no addresses, or whose settings cannot be read,
  // sees no reason their senders are no longer checked, or is told that they switched it off.
  it.each([
    ['no-service', 'set to Sarv’s reputation service, which is not available yet or has an address that is not Sarv’s'],
    ['bad-servers', 'the DNS servers entered for them cannot be used'],
    ['unreadable', 'your settings could not be read'],
  ])('says why they are not asked: %s', async (blocklistStatus, why) => {
    await mount({ blocklists: null, blocklistStatus });
    expect(text()).toContain(why);
    expect(text()).not.toContain('Blocklists are off');
    expect(tick()).toBeNull();
  });

  // Breaks (LT-135): a green shield beside "Blocklists are off".
  it('has the green shield only while somebody is asked', async () => {
    await mount({});
    expect(tick()).not.toBeNull();
    act(() => progress!({ ...base, blocklists: null, blocklistStatus: 'off' }));
    expect(tick()).toBeNull();
  });

  // "Run now" pulls the background pass forward; with neither link lookups
  // nor registration dates on there is no pass to pull.
  it('offers Run now only when the background pass has something to do', async () => {
    await mount({ domainAge: true });
    fire(runNow(), 'click');
    expect(kickReputation).toHaveBeenCalledTimes(1);
    mounted!.unmount();
    mounted = null;

    await mount({ domainAge: false, linkProvider: null });
    expect(runNow()).toBeNull();
  });

  it('follows the pass’s progress as it is pushed', async () => {
    await mount({ judged: 0 });
    act(() => progress!({ ...base, judged: 12, notes: ['Spamhaus ZEN: the query arrived via a public or open resolver'] }));
    expect(text()).toContain('12 messages judged this session');
    expect(text()).toContain('Spamhaus ZEN: the query arrived via a public or open resolver');
  });
});

describe('"What is always on"', () => {
  const reputation = () => mounted!.find('[data-protection="Sender reputation"]')?.textContent ?? null;

  // Breaks (LT-134): the Overview promises blocklist checks to a user who has switched them off.
  it('lists the reputation checks only while they are on, and only those', async () => {
    await mount({});
    expect(reputation()).toContain('spam blocklists through this computer’s DNS');
    expect(reputation()).toContain('registered');
    expect(reputation()).not.toContain('links to');
    act(() => progress!({ ...base, blocklists: null, blocklistStatus: 'off', linkProvider: 'sarv', domainAge: false }));
    expect(reputation()).toContain('links to');
    expect(reputation()).not.toContain('blocklists through');
    act(() => progress!({ ...base, blocklists: null, blocklistStatus: 'off', domainAge: false }));
    expect(reputation()).toBeNull();
    expect(mounted!.find('[data-protection="Spam filter"]')).not.toBeNull();
  });
});

describe('"Run now" answers', () => {
  const checking = () => mounted!.all('button').find((b) => b.textContent === 'Checking…') as HTMLButtonElement | undefined;
  const press = async () => { fire(runNow(), 'click'); await settle(); };

  // Breaks: "Run now" does its work without a sign, so it is pressed again and again.
  it('says that it is checking, then what came of it', async () => {
    await mount({ judged: 3, linkJudged: 2, filed: 1, passes: 4 });
    await press();
    expect(checking()!.disabled).toBe(true);

    // Progress of the pass before, or of a filing in between, is not the answer.
    act(() => progress!({ ...base, judged: 3, linkJudged: 2, filed: 2, passes: 4 }));
    expect(checking()).toBeTruthy();

    act(() => progress!({ ...base, judged: 5, linkJudged: 3, filed: 3, passes: 5 }));
    expect(text()).toContain('Checked just now: 3 messages judged, 2 filed as spam.');
    expect(runNow()).not.toBeNull();
  });

  it.each([
    ['nothing was waiting', { passes: 2 }, 'Checked just now: nothing was waiting.'],
    // Not "nothing was waiting" while a registry did not answer.
    ['nobody answered', { passes: 2, pending: 1, linkPending: 2 }, 'Checked just now: no answer yet for 3 messages.'],
    ['nobody answered for one', { passes: 2, pending: 1 }, 'no answer yet for 1 message.'],
    ['the pass broke off', { passes: 2, failed: true }, 'The check did not finish.'],
    ['one was judged', { passes: 2, judged: 1 }, 'Checked just now: 1 message judged, 0 filed as spam.'],
  ])('says when %s', async (_case, after, sentence) => {
    await mount({});
    await press();
    act(() => progress!({ ...base, ...after }));
    expect(text()).toContain(sentence);
  });

  // Breaks: a check that could not start says "Checking…" for ever.
  it.each([
    ['refused', async () => ({ success: false, error: 'Could not start the spam check.' })],
    ['lost', async () => { throw new Error('ipc'); }],
  ])('says so when it is %s', async (_case, answer) => {
    await mount({});
    kickReputation.mockImplementationOnce(answer);
    await press();
    expect(text()).toContain('Could not start the spam check.');
    expect(runNow()).not.toBeNull();
  });
});

describe('the line about older mail', () => {
  const idle: Backfill = { remaining: 0, done: 0, running: false, drained: false };

  // Breaks: "Checking older mail: 0 of 0 done, 0 to go" with a spinner for the first 45
  // seconds after every start.
  it('says nothing until there is something to check', async () => {
    backfill = idle;
    await mount({});
    expect(text()).not.toContain('older mail');

    act(() => backfillProgress!({ ...idle, remaining: 10, done: 2 }));
    expect(text()).toContain('Checking older mail: 2 of 12 done');
    act(() => backfillProgress!({ ...idle, done: 12, drained: true }));
    expect(text()).toContain('Older mail checked');
  });

  // Breaks: its "Run now" gives no sign either; or a refused one looks like it is running.
  it('shows its "Run now" as running at once, unless it was refused', async () => {
    backfill = { ...idle, remaining: 10 };
    await mount({ domainAge: false });
    fire(runNow(), 'click');
    await settle();
    expect(runNow()).toBeNull();
    expect(kickHeaderBackfill).toHaveBeenCalledTimes(1);

    act(() => backfillProgress!({ ...idle, remaining: 10 }));
    for (const refusal of [async () => ({ success: false }), async () => { throw new Error('ipc'); }]) {
      kickHeaderBackfill.mockImplementationOnce(refusal);
      fire(runNow(), 'click');
      await settle();
      expect(runNow()).not.toBeNull();
    }
  });
});

describe('switching tabs', () => {
  // Breaks: Overview opens scrolled down, its first lines out of sight, after a long tab.
  it('opens each one at its top', async () => {
    await mount({});
    const box = () => mounted!.container.querySelector('.overflow-y-auto') as HTMLElement;
    box().scrollTop = 400;
    fire(mounted!.all('nav button').find((b) => b.textContent === 'Trusted & blocked links') ?? mounted!.all('nav button')[1], 'click');
    await settle();
    expect(box().scrollTop).toBe(0);
  });
});
