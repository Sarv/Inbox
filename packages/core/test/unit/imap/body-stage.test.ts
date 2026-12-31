import { assessmentOf, type SpamReason } from '@sarv-in/mailguard';
import { describe, it, expect } from 'vitest';

import { bodyStage, recipientDomainsOf, rescoreAuth, rescoreContent, rescoreWithBody } from '../../../src/imap/body-stage';

/**
 * The body stage is the half of the spam score that cannot run at sync,
 * because at sync there is no body: this app downloads them lazily. So it runs
 * later, against a verdict that is ALREADY STORED, and that is what makes it
 * worth testing on its own.
 *
 * Two properties carry the whole design. The re-score must be idempotent — a
 * body can be fetched more than once (a repaired UID, a charset re-parse, a
 * re-open) and charging the same rule twice would push ordinary mail over the
 * spam line while looking like nothing in the total. And a row that was never
 * scored must stay unscored, or the shield starts judging the user's own Sent
 * mail.
 */

const reason = (id: string, points: number): SpamReason =>
  ({ id, points, detail: `${id} fired` }) as SpamReason;

/** The verdict a header stage left on the row, as it is actually stored. */
const stored = (score: number, reasons: SpamReason[]) => ({
  spamScore: score,
  spamReasons: JSON.stringify(reasons),
});

describe('bodyStage', () => {
  it('scores the sender words and links of an HTML body', () => {
    const result = bodyStage({
      subject: 'Your account',
      contentType: 'html',
      rawBody: '<p>Confirm below.</p><a href="https://evil.example/x">https://yourbank.example</a>',
      cleanBody: 'Confirm below. https://yourbank.example',
    });

    expect(result.reasons.map((r) => r.id)).toEqual(['link-display-mismatch']);
    expect(result.score).toBe(2);
  });

  // Regression: a mark in front of them (`<![CDATA[ x >`, `<!-- --!>`, `<!>`) hid a false bank
  // link and the words of a lottery scam from the filter, and showed both to the reader.
  it.each(['<![CDATA[ x >', '<!-- x --!>', '<!>'])('scores what stands after %s', (mark) => {
    const shown = '<a href="https://evil.example/x">https://yourbank.example</a><p>You have won the lottery, claim your prize money.</p>';
    const input = { subject: 'Hello', contentType: 'html', cleanBody: '' } as const;
    const plain = bodyStage({ ...input, rawBody: `<p>Hi</p>${shown}` });
    expect(plain.reasons.map((r) => r.id)).toContain('link-display-mismatch');
    expect(bodyStage({ ...input, rawBody: `<p>Hi</p>${mark}${shown}` })).toEqual(plain);
  });

  /**
   * Breaks: a mail that is read in several ways is counted several times. The line of hidden text that every newsletter
   * starts with is then more than the filter lets pass, and the user is told of 180 hidden letters where there are 60.
   */
  it('counts hidden text once in a mail that can be read in several ways', () => {
    const mail = (doubt: string): string =>
      `<div style="display:none">${'Our news for you. '.repeat(4)}</div>${doubt}<h1>Blog</h1><div><![CDATA[<p>We opened a new shop.</p>]]></div>`;
    const input = { subject: 'Hello', contentType: 'html', cleanBody: '' } as const;
    expect(bodyStage({ ...input, rawBody: mail('') })).toMatchObject({ score: 0, reasons: [] });
    expect(bodyStage({ ...input, rawBody: mail('<svg><p></p></svg>') })).toMatchObject({ score: 0, reasons: [] });
  });

  // Breaks: of the ways a mail can be read, the filter takes the first one and not the worst. Only in the last is the bank the text of the link.
  it('scores the worst way to read a mail', () => {
    const input = { subject: 'Hello', contentType: 'html', cleanBody: '' } as const;
    const link = (section: string): string => `<p>Hi</p><a href="https://evil.example/x"><svg><p/><text><![CDATA[${section}]]></text></svg></a>`;
    for (const section of ['https://yourbank.example', '<b>https://yourbank.example', 'https://yourbank.example <!--']) {
      expect(bodyStage({ ...input, rawBody: link(section) }).reasons.map((r) => r.id)).toEqual(['link-display-mismatch']);
    }
    expect(bodyStage({ ...input, rawBody: link('Our shop') }).score).toBe(0);
  });

  // Breaks: the data that a drawing program leaves in a logo costs honest mail points.
  it('scores nothing in a logo that is not drawn', () => {
    const logo = '<svg><metadata><![CDATA[<x:xmpmeta xmlns:x="adobe:ns:meta/">www.adobe.com</x:xmpmeta>]]></metadata><path d="M0 0"/></svg>';
    expect(bodyStage({ subject: 'Hello', contentType: 'html', cleanBody: '', rawBody: `<a href="https://www.example.org/">${logo}</a><p>Hi Asha, see you at three.</p>` }).score).toBe(0);
  });

  // Regression: `rawBody` holds HTML only when content_type says so — for a
  // text/plain message it is the prose itself. Handed to the HTML extractor,
  // anything a person typed in angle brackets would be parsed as markup and
  // silently dropped from the words being scored.
  it('treats rawBody as prose, not markup, when the row is not HTML', () => {
    const result = bodyStage({
      subject: 'Pay now',
      contentType: 'text',
      rawBody: 'Pay at <https://1.2.3.4/pay> today',
      cleanBody: 'Pay at <https://1.2.3.4/pay> today',
    });

    expect(result.reasons.map((r) => r.id)).toEqual(['link-bare-ip']);
  });

  // Regression: the attachment verdict is computed elsewhere (only `parseBody`
  // ever holds the decoded bytes) and handed in. Dropped here, every
  // attachment rule would score zero on every message in the app.
  it('adds the attachment verdict it is handed to the content verdict', () => {
    const attachments = assessmentOf([reason('attachment-executable', 2)]);
    const result = bodyStage({
      subject: 'Invoice',
      contentType: 'text',
      rawBody: 'See attached http://5.6.7.8/inv',
      cleanBody: 'See attached http://5.6.7.8/inv',
      attachments,
    });

    expect(result.reasons.map((r) => r.id)).toEqual(['link-bare-ip', 'attachment-executable']);
    expect(result.score).toBe(4);
  });

  it('scores nothing for an empty body', () => {
    expect(bodyStage({ subject: '', cleanBody: '', rawBody: '', contentType: 'text' })).toEqual({
      score: 0,
      reasons: [],
      isSpam: false,
      suspicious: false,
    });
  });
});

describe('rescoreWithBody', () => {
  // Regression: NULL spam_score is the user's own outgoing mail, or mail that
  // predates the filter. A body arriving is not a reason to start judging
  // either — and "not judged" and "judged clean" are different facts to the
  // shield.
  it('leaves a row that was never scored unscored', () => {
    const body = assessmentOf([reason('content-shouting', 1)]);
    expect(rescoreWithBody({ spamScore: null, spamReasons: null }, body)).toBeNull();
    expect(rescoreWithBody({}, body)).toBeNull();
  });

  it('adds the body reasons to the verdict already stored', () => {
    const body = assessmentOf([reason('link-bare-ip', 2)]);
    const result = rescoreWithBody(stored(3, [reason('auth-failed', 3)]), body);

    expect(result!.score).toBe(5);
    expect(result!.isSpam).toBe(true);
    expect(result!.reasons.map((r) => r.id)).toEqual(['auth-failed', 'link-bare-ip']);
  });

  // Regression: THE reason this function exists. A body can be fetched more
  // than once, and appending the content reasons each time would charge the
  // same rule twice — an inflation that is invisible in a stored total and
  // eventually files ordinary mail as spam.
  it('is idempotent — re-running the body stage never charges a rule twice', () => {
    const body = assessmentOf([reason('link-bare-ip', 2), reason('attachment-macro', 1)]);
    const once = rescoreWithBody(stored(3, [reason('auth-failed', 3)]), body)!;
    const twice = rescoreWithBody(stored(once.score, once.reasons), body)!;

    expect(twice.score).toBe(once.score);
    expect(twice.reasons).toEqual(once.reasons);
  });

  // Regression: a re-score must only replace ITS OWN stages. The reputation
  // sweep writes its reasons into the same column and cannot recompute them
  // here — dropping them would undo a blocklist hit every time a body loaded.
  it('keeps the header and reputation reasons it cannot recompute', () => {
    const result = rescoreWithBody(
      stored(6, [reason('auth-failed', 3), reason('reputation-ip-listed', 3), reason('content-shouting', 1)]),
      assessmentOf([]),
    );

    expect(result!.reasons.map((r) => r.id)).toEqual(['auth-failed', 'reputation-ip-listed']);
    expect(result!.score).toBe(6);
  });

  // Regression: a verdict written by a NEWER version of the library can carry
  // a reason this build has never heard of. Dropping it would silently lower
  // the score for no better reason than an older reader.
  it('keeps a reason id it cannot place', () => {
    const result = rescoreWithBody(
      stored(4, [reason('a-rule-from-a-later-release', 4)]),
      assessmentOf([reason('content-shouting', 1)]),
    );

    expect(result!.reasons.map((r) => r.id)).toEqual(['a-rule-from-a-later-release', 'content-shouting']);
    expect(result!.score).toBe(5);
  });

  // Regression: corrupt JSON reads as "no reasons", and so does a genuinely
  // clean message — the same value, opposite facts. Re-scoring off a column we
  // could not read would silently delete every point the header stage charged,
  // so a scored row with unreadable reasons keeps the verdict it has.
  it('refuses to re-score a scored row whose reasons will not parse', () => {
    expect(rescoreWithBody({ spamScore: 3, spamReasons: 'not json' }, assessmentOf([reason('link-bare-ip', 2)]))).toBeNull();
    expect(rescoreWithBody({ spamScore: 3, spamReasons: null }, assessmentOf([]))).toBeNull();
  });

  // ...but a zero score with no reasons is exactly what a clean message looks
  // like, and that row MUST still get its body verdict.
  it('re-scores a clean row, which legitimately has no reasons', () => {
    const result = rescoreWithBody({ spamScore: 0, spamReasons: '[]' }, assessmentOf([reason('link-bare-ip', 2)]));
    expect(result!.score).toBe(2);
  });
});

describe('recipientDomainsOf', () => {
  // Regression: `to_address` is a stored, comma-separated list with display
  // names — a naive split shreds `"Doe, John"`. It must go through the shared
  // address parser, and yield each registrable domain once.
  it('collects the registrable domains of every address in the stored lists, once', () => {
    expect(
      recipientDomainsOf(
        'Ramesh <rc@sarv.com>, "Doe, John" <john@mail.acme.example>',
        'x@sarv.com, not-an-address',
        null,
        undefined,
        '',
      ),
    ).toEqual(['sarv.com', 'acme.example']);
    expect(recipientDomainsOf()).toEqual([]);
  });
});

describe('bodyStage — a link dressed as the reader’s own domain', () => {
  // Regression: the Adobe Sign lure. Text "Sarv.com Engagement Letter", href
  // kuaiyudh.top — dressed as the reader's own organisation, which the library
  // weighs at 4. But only if this app hands the recipient domains over: the
  // same call without them is an anonymous 2-point mismatch.
  it('weighs it at 4 with the recipient domains, and at 2 without them', () => {
    const input = {
      subject: 'Signature requested',
      contentType: 'html',
      rawBody: '<a href="https://kuaiyudh.top/v/#rc">Sarv.com Engagement Letter - for signature</a>',
      cleanBody: 'Sarv.com Engagement Letter - for signature',
    };
    const own = bodyStage({ ...input, recipientDomains: recipientDomainsOf('rc@sarv.com') });
    expect(own.reasons.map((r) => [r.id, r.points])).toEqual([['link-display-mismatch', 4]]);
    expect(bodyStage(input).score).toBe(2);
  });
});

describe('rescoreContent', () => {
  // Regression: the v96 repair re-judges stored bodies with a newer library
  // but has no attachment bytes. Dropping the attachment reasons would
  // un-charge a macro nobody re-inspected.
  it('replaces only the content reasons and keeps the attachment ones', () => {
    const result = rescoreContent(
      stored(7, [reason('auth-failed', 1), reason('link-display-mismatch', 4), reason('attachment-macro', 2)]),
      assessmentOf([]),
    );

    expect(result!.reasons.map((r) => r.id)).toEqual(['auth-failed', 'attachment-macro']);
    expect(result!.score).toBe(3);
  });

  // The same guards as rescoreWithBody: unscored stays unscored, unreadable
  // stays as stored.
  it('declines a row it cannot re-derive', () => {
    const content = assessmentOf([]);
    expect(rescoreContent({ spamScore: null, spamReasons: null }, content)).toBeNull();
    expect(rescoreContent({ spamScore: 5, spamReasons: '{bad' }, content)).toBeNull();
  });
});

describe('rescoreAuth', () => {
  const authFailed = (detail = 'DMARC failed'): SpamReason => ({ ...reason('auth-failed', 3), detail });

  // The v100 re-check: a forged `dmarc=pass` hid the failure, so the stored
  // verdict never carried `auth-failed`. It gains the reason and the points;
  // nothing else moves.
  it('charges auth-failed on a verdict that lacked it', () => {
    const result = rescoreAuth(stored(3, [reason('display-name-spoof', 3)]), [authFailed()]);
    expect(result!.score).toBe(6);
    expect(result!.reasons.map((r) => r.id)).toEqual(['display-name-spoof', 'auth-failed']);
  });

  // The other direction: the failure was read from a header nobody should
  // have believed. The reason and its points come off; the rest stays.
  it('takes auth-failed off when the re-read verdict no longer fails', () => {
    const result = rescoreAuth(stored(4, [reason('bulk-no-unsubscribe', 1), authFailed()]), []);
    expect(result!.score).toBe(1);
    expect(result!.reasons.map((r) => r.id)).toEqual(['bulk-no-unsubscribe']);
  });

  // DMARC failing and "SPF and DKIM both failed" are two sentences for one
  // reason; the stored one must say what the re-read verdict says.
  it('replaces the reason when its wording changed', () => {
    const result = rescoreAuth(stored(3, [authFailed('SPF and DKIM both failed')]), [authFailed('DMARC failed')]);
    expect(result!.reasons).toEqual([authFailed('DMARC failed')]);
    expect(result!.score).toBe(3);
  });

  // Nothing to change — null, so the caller does not rewrite the row. The
  // whole queue is re-read; rewriting every row for no difference is churn.
  it('returns null when the reason would come out as stored', () => {
    expect(rescoreAuth(stored(4, [reason('bulk-no-unsubscribe', 1), authFailed()]), [authFailed()])).toBeNull();
    expect(rescoreAuth(stored(1, [reason('bulk-no-unsubscribe', 1)]), [])).toBeNull();
  });

  // The same guards as rescoreWithBody: never scored stays never scored, and
  // an unreadable column keeps its score rather than being rebuilt from
  // nothing (unreadable and clean are the same value, opposite facts).
  it('leaves unscored and unreadable verdicts alone', () => {
    expect(rescoreAuth({ spamScore: null, spamReasons: null }, [authFailed()])).toBeNull();
    expect(rescoreAuth({ spamScore: 5, spamReasons: '{bad' }, [authFailed()])).toBeNull();
    // A clean score of 0 with no reasons IS readable, and gains the reason.
    expect(rescoreAuth({ spamScore: 0, spamReasons: '[]' }, [authFailed()])!.score).toBe(3);
  });
});
