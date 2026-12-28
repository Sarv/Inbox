// @vitest-environment happy-dom
import { assessEmailSecurity as libraryAssess } from '@sarv-in/mailguard/security';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import {
  assessEmailSecurity,
  assessMessageSecurity,
  clearSecurityAssessments,
  EMPTY_RULES,
  firstFlaggedEmailId,
  linkRuleKey,
  type BimiIdentity,
  type LinkRuleSets,
  type MessageSecurityInput,
} from '../../../../src/utils/email-security';
import { replyChain, withBodyLanded } from '../components/email-detail/reply-chain-fixture';

/**
 * One security verdict per message, not one per render.
 *
 * What breaks if this goes red: opening a long reply chain freezes the reader
 * again — every message's body (each carrying the whole conversation) parsed
 * for its links on every render, every bubble remount and once more for the
 * thread's banner, 8 of the ~50 seconds measured — or, the failure that
 * matters more, a message shows a verdict worked out for content it no longer
 * has: a body that landed after it was assessed, a sender the reader has since
 * trusted, a link they have since blocked.
 */

// The library's decision, watched: how often it runs is the whole point here.
vi.mock('@sarv-in/mailguard/security', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sarv-in/mailguard/security')>();
  return { ...actual, assessEmailSecurity: vi.fn(actual.assessEmailSecurity) };
});
const decisions = vi.mocked(libraryAssess);

const auth = (spf: string, dkim: string, dmarc: string) => JSON.stringify({ spf, dkim, dmarc, overall: dmarc });
const PASS = auth('pass', 'pass', 'pass');
const FAIL = auth('fail', 'fail', 'fail');
const rules = (trusted: string[] = [], blocked: string[] = []): LinkRuleSets => ({ trusted: new Set(trusted), blocked: new Set(blocked) });

/** A link whose text names one domain and whose href goes to another. */
const DECEPTIVE = '<a href="https://evil.example/login">paypal.com</a>';
/** The same length, nothing deceptive about it. */
const HONEST = '<a href="https://acme.example/login">Log in now</a>';

beforeEach(() => {
  clearSecurityAssessments();
  decisions.mockClear();
});

describe('assessMessageSecurity — the verdict is the one assessEmailSecurity gives', () => {
  const LOGO: BimiIdentity = { status: 'verified', organization: 'Acme', issuer: 'DigiCert', detail: null };
  const cases: Array<[string, MessageSecurityInput]> = [
    ['verified mail', { fromName: 'Acme', fromAddress: 'billing@acme.example', authStatus: PASS, html: '<a href="https://acme.example/i">Invoice</a>' }],
    ['authenticated mail linking elsewhere', { fromAddress: 'news@shop.example', authStatus: PASS, html: '<a href="https://cdn.other.example/x">Shop</a>' }],
    ['unverified mail', { fromAddress: 'ravi@example.org', html: '<p>hi</p>' }],
    ['a deceptive link', { fromAddress: 'hello@acme.example', authStatus: PASS, html: DECEPTIVE }],
    ['failed authentication', { fromAddress: 'billing@bank.example', authStatus: FAIL, html: '<p>pay</p>' }],
    ['a display-name spoof', { fromName: 'PayPal.com', fromAddress: 'x@kekamail.example', html: '<p>hi</p>' }],
    ['a body not downloaded yet', { fromAddress: 'a@acme.example', authStatus: PASS, html: null, bodyLoaded: false }],
    ['a blocked link', { fromAddress: 'hello@acme.example', authStatus: PASS, html: DECEPTIVE, rules: rules([], [linkRuleKey('acme.example', 'paypal.com', 'evil.example')]) }],
    ['a spam-filed message from a trusted sender', { fromAddress: 'alerts@bank.example', authStatus: PASS, spamScore: 7, spamReasons: '[{"id":"x","points":7,"detail":"looks like a bank"}]', trustedSender: true, html: '<p>ok</p>' }],
    ['a verified brand', { fromAddress: 'billing@acme.example', authStatus: PASS, html: '<p>hi</p>', bimi: LOGO }],
    ['a brand not looked up yet', { fromAddress: 'billing@acme.example', authStatus: PASS, html: '<p>hi</p>', bimi: null }],
  ];

  // Breaks: the memo changes what the shield, the banner or the Security page
  // say about a message — it may only change how often the answer is worked out.
  it.each(cases)('%s', (_name, input) => {
    expect(assessMessageSecurity('m1', input)).toEqual(assessEmailSecurity(input));
  });

  // The table above is only representative if it reaches every level.
  it('covers every level a shield can show', () => {
    const levels = new Set(cases.map(([, input]) => assessMessageSecurity('m1', input).level));
    expect([...levels].sort()).toEqual(['authenticated', 'caution', 'danger', 'unverified', 'verified']);
  });
});

describe('assessMessageSecurity — decided once per message and content', () => {
  // Breaks: each render, remount and view asks the library again.
  it('asks the library once, however often a message is asked about', () => {
    const input = { fromAddress: 'a@acme.example', authStatus: PASS, html: HONEST, bodyLoaded: true };

    for (let i = 0; i < 5; i += 1) assessMessageSecurity('m1', { ...input });

    expect(decisions).toHaveBeenCalledTimes(1);
  });

  // Breaks: a body that arrives after the shield rendered keeps the
  // provisional "still checking" answer, and its links are never checked.
  it('decides again when the body lands', () => {
    const pending = assessMessageSecurity('m1', { fromAddress: 'hello@acme.example', authStatus: PASS, html: null, bodyLoaded: false });
    const landed = assessMessageSecurity('m1', { fromAddress: 'hello@acme.example', authStatus: PASS, html: DECEPTIVE, bodyLoaded: true });

    expect(pending.pending).toBe(true);
    expect(landed.pending).toBe(false);
    expect(landed.level).toBe('caution');
    expect(decisions).toHaveBeenCalledTimes(2);
  });

  // Breaks: right after "Not spam" the remembered "the spam filter flagged this" is shown again.
  it('decides again when the user marks it Not spam', () => {
    const filed = { fromAddress: 'a@acme.example', authStatus: PASS, html: HONEST, spamScore: 9, spamReasons: '[{"id":"x","points":9,"detail":"y"}]' };
    expect(assessMessageSecurity('m1', filed).level).toBe('caution');
    expect(assessMessageSecurity('m1', { ...filed, spamUserVerdict: 'ham' }).level).toBe('verified');
    expect(assessMessageSecurity('m1', { ...filed, spamUserVerdict: 'spam' }).level).toBe('caution');
    expect(decisions).toHaveBeenCalledTimes(2);
  });

  // Breaks: a cache keyed on the body's LENGTH (the cheap identity) answers a
  // re-fetched message whose body changed with the old body's verdict.
  it('decides again for a body of the same length with different content', () => {
    expect(HONEST.length).toBe(DECEPTIVE.length);
    const base = { fromAddress: 'hello@acme.example', authStatus: PASS, bodyLoaded: true };

    expect(assessMessageSecurity('m1', { ...base, html: HONEST }).level).not.toBe('caution');
    expect(assessMessageSecurity('m1', { ...base, html: DECEPTIVE }).level).toBe('caution');
  });

  // Breaks: "I trust this link", "Trust this sender", a re-scored message or a
  // brand lookup that changes its answer leaves the old verdict on screen.
  it('decides again when a rule, the sender’s trust, the score or the brand standing changes', () => {
    const base: MessageSecurityInput = { fromAddress: 'hello@acme.example', authStatus: PASS, html: DECEPTIVE, rules: rules() };
    expect(assessMessageSecurity('m1', base).level).toBe('caution');

    const vetted = rules([linkRuleKey('acme.example', 'paypal.com', 'evil.example')]);
    expect(assessMessageSecurity('m1', { ...base, rules: vetted }).level).not.toBe('caution');

    const spammy = { ...base, html: '<p>ok</p>', spamScore: 9, spamReasons: '[{"id":"x","points":9,"detail":"y"}]' };
    expect(assessMessageSecurity('m1', spammy).level).toBe('caution');
    expect(assessMessageSecurity('m1', { ...spammy, trustedSender: true }).level).not.toBe('caution');

    const none = assessMessageSecurity('m1', { ...base, bimi: { status: 'none' } });
    const logo = assessMessageSecurity('m1', { ...base, bimi: { status: 'logo' } });
    expect(none.checks.find((c) => c.id === 'brand')?.detail).not.toBe(logo.checks.find((c) => c.id === 'brand')?.detail);

    expect(decisions).toHaveBeenCalledTimes(6);
  });

  // Breaks: the brand line keeps saying "not looked up yet" after the lookup
  // answered — the identity cache answers after the first render of a thread.
  it('decides again when the brand lookup answers', () => {
    const base = { fromAddress: 'a@acme.example', authStatus: PASS, html: HONEST };

    const notYet = assessMessageSecurity('m1', { ...base, bimi: null });
    const answered = assessMessageSecurity('m1', { ...base, bimi: { status: 'logo' } });
    // A standing with a field more is a different answer, even if its value is empty.
    assessMessageSecurity('m1', { ...base, bimi: { status: 'logo', organization: null } });

    expect(decisions).toHaveBeenCalledTimes(3);
    expect(notYet.checks.find((c) => c.id === 'brand')?.detail).toBe('Not looked up yet');
    expect(answered).toEqual(assessEmailSecurity({ ...base, bimi: { status: 'logo' } }));
  });

  // Breaks: every time a sender's identity is re-fetched (a new object with
  // the same answer) the whole thread from that sender is re-assessed.
  it('does not decide again for a brand standing that came back the same', () => {
    const base = { fromAddress: 'a@acme.example', authStatus: PASS, html: HONEST };

    assessMessageSecurity('m1', { ...base, bimi: { status: 'logo', organization: null } });
    assessMessageSecurity('m1', { ...base, bimi: { status: 'logo', organization: null } });

    expect(decisions).toHaveBeenCalledTimes(1);
  });

  // Breaks: a caller that later changes its own brand object in place makes
  // the remembered verdict look like an answer to the new standing.
  it('keeps the brand standing it was decided with, not the caller’s object', () => {
    const bimi: BimiIdentity = { status: 'none' };
    const base = { fromAddress: 'a@acme.example', authStatus: PASS, html: HONEST };
    assessMessageSecurity('m1', { ...base, bimi });

    bimi.status = 'logo';
    const after = assessMessageSecurity('m1', { ...base, bimi });

    expect(decisions).toHaveBeenCalledTimes(2);
    expect(after.checks.find((c) => c.id === 'brand')).toEqual(
      assessEmailSecurity({ ...base, bimi: { status: 'logo' } }).checks.find((c) => c.id === 'brand'),
    );
  });

  // Breaks: a brand standing that is omitted and one that is `null` ("not
  // looked up yet") would share a verdict, and the tooltip loses its brand line.
  it('tells a missing brand standing from one not looked up yet', () => {
    const base = { fromAddress: 'a@acme.example', authStatus: PASS, html: HONEST };

    const without = assessMessageSecurity('m1', base);
    const notYet = assessMessageSecurity('m1', { ...base, bimi: null });

    expect(without.checks.some((c) => c.id === 'brand')).toBe(false);
    expect(notYet.checks.some((c) => c.id === 'brand')).toBe(true);
  });

  // The library documents an omitted `bodyLoaded` as `true` and omitted rules
  // as none: the banner (which omits them) and the card (which passes them)
  // share one verdict instead of each parsing the body.
  it('treats an omitted bodyLoaded or rule set as the documented default', () => {
    const base = { fromAddress: 'a@acme.example', authStatus: PASS, html: HONEST };

    assessMessageSecurity('m1', base);
    assessMessageSecurity('m1', { ...base, bodyLoaded: true, rules: EMPTY_RULES });

    expect(decisions).toHaveBeenCalledTimes(1);
  });

  // Multi-account: one mail delivered to two of the reader's accounts, trusted
  // in one of them. Breaks: the account that does not trust the sender is shown
  // the other account's verdict.
  it('gives the same message its own verdict in each account’s trust', () => {
    const message = {
      fromName: 'Axis Bank Alerts', fromAddress: 'alerts@unlisted-bank.example', authStatus: PASS,
      spamScore: 9, spamReasons: '[{"id":"brand-impersonation","points":9,"detail":"borrows a bank name"}]', html: '<p>ok</p>',
    };

    const untrusted = assessMessageSecurity('m1', { ...message, trustedSender: false });
    const trusted = assessMessageSecurity('m1', { ...message, trustedSender: true });

    expect(untrusted.level).not.toBe(trusted.level);
    expect(assessMessageSecurity('m1', { ...message, trustedSender: false })).toBe(untrusted);
  });

  // Breaks: a failure is remembered (the shield stays broken) or swallowed (a
  // message renders with no verdict instead of the error surfacing as before).
  it('remembers nothing when the decision throws, and decides again next time', () => {
    const input = { fromAddress: 'a@acme.example', authStatus: PASS, html: HONEST };
    decisions.mockImplementationOnce(() => { throw new Error('parser blew up'); });

    expect(() => assessMessageSecurity('m1', input)).toThrow('parser blew up');
    expect(assessMessageSecurity('m1', input)).toEqual(assessEmailSecurity(input));
  });
});

describe('firstFlaggedEmailId — the thread’s banner decision', () => {
  // Breaks: the banner decision re-assesses the whole thread every time one of
  // its bodies lands — once per message per arrival, quadratic in the thread.
  it('assesses only the message whose body landed when the thread is decided again', () => {
    const full = replyChain(8, { idPrefix: 'flag' });
    const before = full.map((row, index) => (index === 7 ? { ...row, rawBody: '', cleanBody: '' } : row));

    expect(firstFlaggedEmailId(before)).toBeNull();
    expect(decisions).toHaveBeenCalledTimes(8);

    expect(firstFlaggedEmailId(withBodyLanded(before, full, 7))).toBeNull();
    expect(decisions).toHaveBeenCalledTimes(9);
  });

  // Breaks: a reply that turns out to be the spoof once its body lands keeps
  // the banner off it, because its earlier (body-less) verdict was reused.
  it('moves the banner to a message whose landed body is the problem', () => {
    const thread = replyChain(3, { idPrefix: 'flag-move' });
    expect(firstFlaggedEmailId(thread)).toBeNull();

    const spoofed = thread.map((row, index) => (index === 1 ? { ...row, rawBody: `${row.rawBody}${DECEPTIVE}` } : row));

    expect(firstFlaggedEmailId(spoofed)).toBe('flag-move-1');
  });
});

// Heavy by design (whole bodies, corpora, builds): the CI time limit, see heavy-test-timeout.ts.
describe('opening a long reply chain', { timeout: heavyTestTimeout(360) }, () => {
  /**
   * What the reader does for a thread whose bodies arrive one at a time: after
   * each arrival every message's shield is asked again (a render, or a bubble
   * remount) and the banner decision runs over the whole thread.
   */
  function open(count: number): number {
    const full = replyChain(count, { idPrefix: `open-${count}` });
    let thread = full.map((row) => ({ ...row, rawBody: '', cleanBody: '' }));
    // One rule-set object, as security-rules.ts holds until a rule changes.
    const ruleSets = rules();
    const askShields = () => {
      for (const row of thread) {
        assessMessageSecurity(row.id, {
          fromName: row.fromName, fromAddress: row.fromAddress, authStatus: row.authStatus,
          html: row.rawBody, bodyLoaded: Boolean(row.rawBody), bimi: null, rules: ruleSets, trustedSender: false,
        });
      }
    };
    askShields();
    firstFlaggedEmailId(thread);
    for (let index = count - 1; index >= 0; index -= 1) {
      thread = withBodyLanded(thread, full, index);
      askShields();
      firstFlaggedEmailId(thread);
    }
    return decisions.mock.calls.length;
  }

  // Breaks: work on open grows with the square of the thread (every message
  // re-assessed on every arrival). Each message may be decided at most twice
  // per view — without its body and with it — whatever the thread's length.
  // Counted calls, not time: deterministic on any machine, CI included.
  it('decides each message a bounded number of times, linear in the thread', () => {
    const decided = open(56);
    // shield + banner, each once without the body and once with it
    expect(decided).toBeLessThanOrEqual(4 * 56);
  });
});
