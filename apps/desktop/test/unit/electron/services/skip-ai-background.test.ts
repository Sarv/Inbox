// "Skip AI checks" for the two background readers that are not the sorting: the split of
// a quoted conversation and the reading of a contact's signature. Real databases, the
// real scan and the real rules; only the window is a stand-in. What breaks if this file
// goes red: the whole text of a mail the user kept from the AI goes to the provider.
import type { FilterRuleInput } from '@sarvinbox/core';
import type { SQLiteStorage } from '@sarvinbox/storage-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  open: [] as Array<{ accountId: string | null; storage: any }>,
  sent: [] as Array<{ accountId: string; threadId: string }>,
}));
vi.mock('../../../../electron/shared', () => ({
  getAllAccountRuntimes: () => h.open.map(({ accountId, storage }) => [accountId, { storage }]),
  getMainWindow: () => ({ webContents: { send: (_channel: string, payload: { refs: typeof h.sent }) => { h.sent.push(...payload.refs); } } }),
}));
vi.mock('../../../../electron/services/agent-config-store', () => ({ isBackgroundAIAllowed: () => true }));

import { recentInboundMail, type InboundMailSource } from '../../../../electron/services/contact-inbound-mail';
import {
  NOMINATION_COOLDOWN_MS, setAIProviderConfigured, setBackgroundSplitEnabled, startConversationScheduler, stopConversationScheduler,
} from '../../../../electron/services/conversation-extraction-scheduler';
import { contactDirectory, mailRecord, type ContactDirectory } from '../../../helpers/contact-directory';

const NOW = Date.UTC(2026, 11, 24, 10);
const QUIET = 'quinn@quiet.example';
const skipQuiet: FilterRuleInput = {
  name: 'Quiet', enabled: true, priority: 0, matchType: 'all', stopProcessing: false,
  conditions: [{ field: 'from', operator: 'contains', value: 'quiet.example' }],
  actions: [{ type: 'star' }, { type: 'skipAI' }],
};

let directory: ContactDirectory;
let work: SQLiteStorage;
let home: SQLiteStorage;

const forwarded = (id: string, over: Parameters<typeof mailRecord>[1] = {}) => mailRecord(id, {
  subject: `Fwd: ${id}`, inReplyTo: '<earlier@mail.test>', date: NOW / 1000 - 3600, receivedDate: NOW / 1000 - 3600,
  cleanBody: `Text of ${id}`, rawBody: `Text of ${id}`, ...over,
});
/** The scheduler's first pass, or its next one after the cool-down. */
const pass = async () => { await vi.advanceTimersByTimeAsync(NOMINATION_COOLDOWN_MS + 45_000); };
const nominated = () => h.sent.map(({ threadId }) => threadId).sort();
const threadOf = async (storage: SQLiteStorage, id: string) => (await storage.getEmail(id))!.threadId;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(NOW);
  h.sent.length = 0;
  directory = contactDirectory(h.open);
  work = await directory.mailbox('acct-work');
  home = await directory.mailbox('acct-home');
  setAIProviderConfigured(true);
  setBackgroundSplitEnabled(true);
});
afterEach(async () => {
  stopConversationScheduler();
  vi.useRealTimers();
  await directory.close();
});

describe('the background split of a quoted conversation', () => {
  // Breaks: an unopened mail of a sender the user kept from the AI is sent to it, whole (LT-029);
  // or the filter of one account keeps the mail of another away.
  it('leaves out what a filter of that account keeps from the AI', async () => {
    await work.createFilterRule(skipQuiet);
    for (const storage of [work, home]) await storage.insertEmailBatch([forwarded('quiet', { fromAddress: QUIET }), forwarded('other')]);
    const [quietAtHome, other] = [await threadOf(home, 'quiet'), await threadOf(home, 'other')];
    startConversationScheduler();
    await pass();
    const atWork = h.sent.filter(({ accountId }) => accountId === 'acct-work').map(({ threadId }) => threadId);
    const atHome = h.sent.filter(({ accountId }) => accountId === 'acct-home').map(({ threadId }) => threadId);
    expect([...new Set(atWork)]).toEqual([await threadOf(work, 'other')]);
    expect([...new Set(atHome)].sort()).toEqual([quietAtHome, other].sort());
    // Retired, so hundreds of such mails do not crowd out the rest; the reader's click can still split it.
    expect(work.getFirstSplitSync(await threadOf(work, 'quiet'))).toMatchObject({ status: 'skipped' });
  });

  // Breaks: a filter on the text is asked before there is one, answers "no match", and the mail
  // is sent when its text arrives a moment later; or the mail is written off without being read.
  it('waits for the text of a mail while a filter could match it', async () => {
    await work.createFilterRule({ ...skipQuiet, conditions: [{ field: 'body', operator: 'contains', value: 'salary' }] });
    await work.insertEmailBatch([
      forwarded('late-secret', { cleanBody: undefined, rawBody: undefined }), forwarded('late-plain', { cleanBody: undefined, rawBody: undefined }),
    ]);
    startConversationScheduler();
    await pass();
    expect(nominated()).toEqual([]);
    const db = (work as any).db;
    db.prepare("UPDATE emails SET raw_body = 'Your salary letter', clean_body = 'Your salary letter' WHERE id = 'late-secret'").run();
    db.prepare("UPDATE emails SET raw_body = 'Lunch?', clean_body = 'Lunch?' WHERE id = 'late-plain'").run();
    await pass();
    expect([...new Set(nominated())]).toEqual([await threadOf(work, 'late-plain')]);
  });

  // Breaks: filters that cannot be read count as no filters, and the kept mail goes out;
  // or the other account, whose filters are fine, waits too.
  it('waits with an account whose filters cannot be read, and goes on when they can', async () => {
    await work.createFilterRule(skipQuiet);
    await work.insertEmailBatch([forwarded('quiet', { fromAddress: QUIET }), forwarded('other')]);
    await home.insertEmailBatch([forwarded('at-home')]);
    const locked = vi.spyOn(work, 'getEnabledFilterRules').mockRejectedValue(Object.assign(new Error('locked'), { code: 'SQLITE_BUSY' }));
    startConversationScheduler();
    await pass();
    expect(new Set(h.sent.map(({ accountId }) => accountId))).toEqual(new Set(['acct-home']));
    locked.mockRestore();
    h.sent.length = 0;
    await pass();
    expect(new Set(h.sent.filter(({ accountId }) => accountId === 'acct-work').map(({ threadId }) => threadId)))
      .toEqual(new Set([await threadOf(work, 'other')]));
  });
});

describe('the mail a contact is reviewed from', () => {
  const read = (address: string, background: boolean) =>
    recentInboundMail([work, home] as unknown as InboundMailSource[], address, 20, new Set(), background);

  // Breaks: the signature, name and phone number out of a mail the user kept from the AI are sent to it.
  it('has nothing a filter keeps from the AI, unless the user asked for the review', async () => {
    await work.createFilterRule(skipQuiet);
    await work.insertEmailBatch([mailRecord('signed', { fromAddress: QUIET, cleanBody: 'Regards, Quinn' })]);
    expect(await read(QUIET, true)).toEqual({ rows: [], none: 'kept_from_ai' });
    expect((await read(QUIET, false)).rows.map((row) => row.id)).toEqual(['signed']);
    // The same person in an account without that filter is still read there.
    await home.insertEmailBatch([mailRecord('at-home', { fromAddress: QUIET, cleanBody: 'Regards, Quinn' })]);
    expect((await read(QUIET, true)).rows.map((row) => row.id)).toEqual(['at-home']);
  });

  // Breaks: one mail matched by its subject takes the sender's other mail with it.
  it('keeps the other mail of the same sender', async () => {
    await work.createFilterRule({ ...skipQuiet, conditions: [{ field: 'subject', operator: 'contains', value: 'payslip' }] });
    await work.insertEmailBatch([
      mailRecord('payslip', { fromAddress: QUIET, subject: 'Your payslip' }), mailRecord('hello', { fromAddress: QUIET, subject: 'Hello' }),
    ]);
    expect((await read(QUIET, true)).rows.map((row) => row.id)).toEqual(['hello']);
  });

  // Breaks: filters that cannot be read count as no filters, or as "nothing there" and the contact is settled for hours.
  it('is not answered while the filters cannot be read', async () => {
    await work.insertEmailBatch([mailRecord('signed', { fromAddress: QUIET })]);
    vi.spyOn(work, 'getEnabledFilterRules').mockRejectedValue(Object.assign(new Error('locked'), { code: 'SQLITE_BUSY' }));
    await expect(read(QUIET, true)).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
  });
});
