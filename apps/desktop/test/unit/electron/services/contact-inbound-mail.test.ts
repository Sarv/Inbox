/** Which emails "Review signatures now" and the background review read (audit AI-25, AI-34, x-ai-1). */
import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { recentInboundMail, type InboundMailSource } from '../../../../electron/services/contact-inbound-mail';

const OWN = new Set(['me@home.example', 'me@work.example']);
const mailbox = (withText: number[], other: { withoutText?: number; received?: number } = {}) => ({
  getRecentInboundEmailsForContact: vi.fn(async (_address: string, _limit: number, bodyReadyOnly: boolean) =>
    withText.length || bodyReadyOnly ? withText.map((date) => ({ id: `m${date}`, date })) : Array.from({ length: other.withoutText ?? 0 }, () => ({ id: 'bare' }))),
  getSenderEngagement: vi.fn(async () => ({ received: other.received ?? 0 })),
});
const broken = () => {
  const fail = vi.fn(async (): Promise<never> => { throw Object.assign(new Error('sentinel /Users/jane/mail.db'), { code: 'SQLITE_BUSY' }); });
  return { getRecentInboundEmailsForContact: fail, getSenderEngagement: fail };
};
/** Its own questions only: the filters are asked in the background alone (skip-ai-background.test.ts). */
type MailQuestions = Pick<InboundMailSource, 'getRecentInboundEmailsForContact' | 'getSenderEngagement'>;
const read = (sources: MailQuestions[], address = 'board@club.example', limit = 20) => recentInboundMail(sources as InboundMailSource[], address, limit, OWN);

let logs: CapturedLogs;
beforeEach(() => { logs = captureLogs({ setLogSink, setLogLevel, getLogLevel }); });
afterEach(() => { logs.stop(); });

describe('the mail a contact is reviewed from', () => {
  // Breaks: a contact who only writes to the user's second account is "not available to review yet", for ever.
  it('comes from every mailbox, newest first, up to the limit', async () => {
    const { rows, none } = await read([mailbox([]), mailbox([3, 9]), mailbox([5])], 'board@club.example', 2);
    expect(rows.map((row) => row.date)).toEqual([9, 5]);
    expect(none).toBeUndefined();
  });

  // Breaks: the user's own words go to the AI provider as a signature.
  it('is never the user\'s own, and is not even read', async () => {
    const own = mailbox([1]);
    expect(await read([own], ' Me@Work.example ')).toEqual({ rows: [], none: 'own_address' });
    expect(own.getRecentInboundEmailsForContact).not.toHaveBeenCalled();
  });

  // Breaks: "no emails" is said of mail that is here, but not downloaded or not trusted.
  it('says why there is none', async () => {
    expect(await read([mailbox([]), mailbox([], { withoutText: 1, received: 1 })])).toEqual({ rows: [], none: 'awaiting_body' });
    expect(await read([mailbox([]), mailbox([], { received: 3 })])).toEqual({ rows: [], none: 'unverified_mail' });
    expect(await read([mailbox([]), mailbox([])])).toEqual({ rows: [], none: 'no_inbound_mail' });
    expect(await read([])).toEqual({ rows: [], none: 'no_inbound_mail' });
  });

  // Breaks: one locked mailbox hides the mail of the others, or a mailbox that could not be read counts as empty.
  it('goes on without a mailbox that fails, but does not call that empty', async () => {
    expect((await read([broken(), mailbox([4])])).rows).toHaveLength(1);
    expect(logs.containing('could not be read')).toHaveLength(1);
    expect(logs.containing('sentinel')).toEqual([]);
    await expect(read([broken(), mailbox([], { received: 2 })])).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
    // Failing only at the last question is no answer either.
    await expect(read([{ ...mailbox([]), getSenderEngagement: broken().getSenderEngagement }])).rejects.toThrow();
  });
});
