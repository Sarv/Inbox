import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MessageProcessor } from '../../../src/imap/message-processor';
import { getEventBus } from '../../../src/pipeline/event-bus';
import { FakeEmailStorage, resetFakeStorageIds } from '../../../src/test-support/fake-email-storage';
import { FakeImapServer, resetFakeMessageIds } from '../../../src/test-support/fake-imap-server';
import type { IMAPMessage } from '../../../src/types/imap';
import { hasCidRefs } from '../../../src/utils/cid-images';
import { BODY_FETCH_DEFERRED } from '../../../src/utils/deferred-fetch-error';


// Body fetching is the LAZY half of ingest: sync stores headers, and the body is
// downloaded later, by UID, on a shared connection. That makes it the one path
// where a UID can be plain WRONG by the time it's used — the mailbox may have been
// re-selected, renumbered, or the row repointed — and a wrong body is worse than
// no body: a newsletter rendered inside an unrelated work thread. So fetchBody
// must (a) verify the fetched message's identity against the stored Message-ID and
// (b) REPAIR the stale UID from the message-id instead of looping forever on an
// empty body.
//
// It is also where attachment metadata becomes authoritative (parsed from the real
// source, matching what the download path will look for) and where a calendar
// invite is captured.
//
// Sibling message-body-charset.test.ts covers parseBody's charset decoding; this
// file covers its attachment/calendar extraction plus the whole fetchBody flow.

const INBOX = 'INBOX';

function setup() {
  resetFakeMessageIds();
  resetFakeStorageIds();
  const server = new FakeImapServer();
  server.addFolder(INBOX, { uidValidity: 1 });
  const db = new FakeEmailStorage();
  db.addFolder(INBOX, { uidValidity: 1 });
  return { server, db, mp: new MessageProcessor({ headersOnly: false }) };
}

const crlf = (lines: string[]): string => lines.join('\r\n');

/** A multipart message with one real attachment. */
const withAttachment = (messageId: string): string => crlf([
  `Message-ID: ${messageId}`,
  'Subject: Invoice',
  'From: sender@test.local',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary=BOUND',
  '',
  '--BOUND',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'See attached.',
  '--BOUND',
  'Content-Type: application/pdf; name="invoice.pdf"',
  'Content-Disposition: attachment; filename="invoice.pdf"',
  'Content-Transfer-Encoding: base64',
  '',
  Buffer.from('%PDF-1.4 fake').toString('base64'),
  '--BOUND--',
  '',
]);

/**
 * A message whose .txt attachment declares base64 but carries RAW HTML text —
 * the shape of the real message this was found on. A base64 decoder keeps only
 * alphabet characters and stops at the first `=`, so mailparser decodes this to
 * a handful of junk bytes.
 */
const withLyingBase64Attachment = (messageId: string, encoding = 'base64'): string => crlf([
  `Message-ID: ${messageId}`,
  'Subject: Decorated',
  'From: sender@test.local',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary=BOUND',
  '',
  '--BOUND',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'See attached.',
  '--BOUND',
  'Content-Type: text/plain; name="note.txt"',
  'Content-Disposition: attachment; filename="note.txt"',
  `Content-Transfer-Encoding: ${encoding}`,
  '',
  '<p><span style="font-family: sans-serif;">Hello World</span></p>',
  '--BOUND--',
  '',
]);

/** The bodystructure the server reports for that same message. */
const lyingStructure = (declaredSize: number, encoding = 'base64'): IMAPMessage['bodyStructure'] => ({
  type: 'multipart', subtype: 'mixed', params: {}, id: null, description: null,
  encoding: '7bit', size: 0, disposition: null,
  parts: [
    {
      type: 'text', subtype: 'plain', params: {}, id: null, description: null,
      encoding: '7bit', size: 13, disposition: null, part: '1',
    },
    {
      type: 'text', subtype: 'plain', params: { name: 'note.txt' }, id: null, description: null,
      encoding, size: declaredSize, part: '2',
      disposition: { type: 'attachment', params: { filename: 'note.txt' } },
    },
  ],
} as IMAPMessage['bodyStructure']);

const ICS = crlf([
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'BEGIN:VEVENT',
  'UID:evt-1@test.local',
  'SUMMARY:Standup',
  'END:VEVENT',
  'END:VCALENDAR',
]);

/** A calendar invite: an unnamed text/calendar part, as Google Calendar sends. */
const withInvite = (messageId: string): string => crlf([
  `Message-ID: ${messageId}`,
  'Subject: Standup',
  'From: organiser@test.local',
  'MIME-Version: 1.0',
  'Content-Type: multipart/alternative; boundary=BOUND',
  '',
  '--BOUND',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'You are invited.',
  '--BOUND',
  'Content-Type: text/calendar; charset=utf-8; method=REQUEST',
  '',
  ICS,
  '--BOUND--',
  '',
]);

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('fetchBody', () => {
  it('stores the parsed body and hands the RAW source back for "Show Original"', async () => {
    const ctx = setup();
    const uid = ctx.server.addMessage(INBOX, { subject: 'Hello', messageId: '<a@test.local>' });
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid, tags: `|${INBOX}|`, messageId: '<a@test.local>',
    });

    const res = await ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id);

    expect(res!.cleanBody).toContain('Body of Hello');
    expect(res!.contentType).toBe('text');
    // The source is downloaded here anyway — returning it saves a second fetch.
    expect(res!.source).toContain('Message-ID: <a@test.local>');
    expect(ctx.db.row(row.id)!.cleanBody).toContain('Body of Hello');
  });

  it('returns null for a GHOST uid without touching the row', async () => {
    const ctx = setup();
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid: 99, tags: `|${INBOX}|`, messageId: '<a@test.local>',
    });

    const res = await ctx.mp.fetchBody(ctx.server, INBOX, 99, ctx.db.asStorage(), row.id);

    expect(res).toBeNull();
    expect(ctx.db.callCount('updateEmail')).toBe(0);
    expect(ctx.db.row(row.id)!.cleanBody).toBe('');
  });

  describe('texts that arrive together', () => {
    /** Five waiting texts, and the turns of the event loop in which each is read and each is stored. */
    async function fetchTogether(read?: (parse: () => ReturnType<MessageProcessor['parseBody']>) => ReturnType<MessageProcessor['parseBody']>) {
      const ctx = setup();
      const ids = [1, 2, 3, 4, 5].map((n) => `<t${n}@test.local>`);
      const rows = ids.map((messageId) => ctx.db.seedEmail({
        folderId: ctx.db.folderId(INBOX), uid: ctx.server.addMessage(INBOX, { subject: messageId, messageId }), tags: `|${INBOX}|`, messageId,
      }));
      let turn = 0;
      let running = true;
      const count = (): void => { turn += 1; if (running) setImmediate(count); };
      setImmediate(count);
      const readIn: number[] = [];
      const storedIn: number[] = [];
      const parseBody = ctx.mp.parseBody.bind(ctx.mp);
      vi.spyOn(ctx.mp, 'parseBody').mockImplementation((source) => {
        readIn.push(turn);
        return read ? read(() => parseBody(source)) : parseBody(source);
      });
      const storage = ctx.db.asStorage();
      const updateEmail = storage.updateEmail.bind(storage);
      vi.spyOn(storage, 'updateEmail').mockImplementation((id, update) => { storedIn.push(turn); return updateEmail(id, update); });

      await Promise.all(rows.map((row) => ctx.mp.fetchBody(ctx.server, INBOX, row.uid!, storage, row.id)));
      running = false;
      expect(rows.map((row) => ctx.db.row(row.id)!.cleanBody)).toEqual(ids.map((id) => expect.stringContaining(`Body of ${id}`)));
      return { readIn, storedIn };
    }

    // Breaks: several large mails of a new account are read and stored in one go, and
    // nothing else in the app moves for about a second.
    it('are read and stored one per turn of the event loop', async () => {
      const { readIn, storedIn } = await fetchTogether();
      expect(readIn).toHaveLength(5);
      expect(new Set([...readIn, ...storedIn]).size).toBe(10);
    });

    // Breaks: long texts whose reading ends at the same moment are all stored in one go.
    it('are stored one per turn also when their reading ends together', async () => {
      let started = 0;
      let release = (): void => {};
      const all = new Promise<void>((resolve) => { release = resolve; });
      const { storedIn } = await fetchTogether(async (parse) => {
        const parsed = await parse();
        started += 1;
        if (started === 5) release();
        await all;
        return parsed;
      });
      expect(new Set(storedIn).size).toBe(5);
    });
  });

  // THE regression: another mail's flag change stood first in the answer and was
  // taken for this mail, which then had no text and no preview until a later try.
  it('takes the message it asked for, not the first in the answer', async () => {
    const ctx = setup();
    const [other, uid] = ['<other@test.local>', '<a@test.local>'].map((messageId) => ctx.server.addMessage(INBOX, { subject: messageId, messageId }));
    const row = ctx.db.seedEmail({ folderId: ctx.db.folderId(INBOX), uid, tags: `|${INBOX}|`, messageId: '<a@test.local>' });
    const real = ctx.server.fetchMessagesByUID.bind(ctx.server);
    const flagChange = { uid: other, flags: ['\\Seen'], envelope: {} };
    vi.spyOn(ctx.server, 'fetchMessagesByUID').mockImplementation(async (uids, options) => [flagChange as never, ...await real(uids, options)]);

    const res = await ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id);
    expect(res!.cleanBody).toContain('Body of <a@test.local>');
  });

  // Breaks: an answer that names only the other mail counts as "this mail has no text", for good.
  it('asks again later when the answer does not name the message', async () => {
    const ctx = setup();
    const [other, uid] = ['<other@test.local>', '<a@test.local>'].map((messageId) => ctx.server.addMessage(INBOX, { messageId }));
    const row = ctx.db.seedEmail({ folderId: ctx.db.folderId(INBOX), uid, tags: `|${INBOX}|`, messageId: '<a@test.local>' });
    vi.spyOn(ctx.server, 'fetchMessagesByUID').mockResolvedValue([{ uid: other, flags: [], envelope: {} } as never]);

    await expect(ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id)).rejects.toMatchObject({ code: 'BODY_FETCH_DEFERRED' });
    expect(ctx.db.callCount('updateEmail')).toBe(0);
  });

  it('returns null when the server has the message but no body', async () => {
    const ctx = setup();
    const uid = ctx.server.addMessage(INBOX, { messageId: '<a@test.local>', body: '' });
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid, tags: `|${INBOX}|`, messageId: '<a@test.local>',
    });

    expect(await ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id)).toBeNull();
    expect(ctx.db.callCount('updateEmail')).toBe(0);
  });

  it('REPAIRS a stale UID by re-resolving the message-id, and writes the right body', async () => {
    // The reported bug: UID 1 now holds a newsletter, so the work email got the
    // newsletter's body. Discarding alone left it permanently blank (every retry
    // re-fetched the same wrong slot), so the UID must be repaired.
    const ctx = setup();
    ctx.server.addMessage(INBOX, { subject: 'Newsletter', messageId: '<newsletter@test.local>' }); // uid 1
    const realUid = ctx.server.addMessage(INBOX, { subject: 'Work', messageId: '<work@test.local>' });
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid: 1, tags: `|${INBOX}|`, messageId: '<work@test.local>', subject: 'Work', date: Date.UTC(2026, 0, 1) / 1000,
    });

    const res = await ctx.mp.fetchBody(ctx.server, INBOX, 1, ctx.db.asStorage(), row.id);

    expect(res!.cleanBody).toContain('Body of Work');
    expect(res!.cleanBody).not.toContain('Newsletter');
    expect(ctx.db.row(row.id)!.uid).toBe(realUid); // stale uid healed
  });

  it('RESOLVES a MISSING uid (null, from a folder relink) via message-id and repairs the row', async () => {
    // The Gmail backlog bug: a category-label move cleared the row's uid, so it
    // sat body-less forever — body-prefetch short-circuited on the null uid and
    // re-seeded it every tick (0/N fetched, backlog frozen). fetchBody must fall
    // back to the message-id, find the real uid, fetch the body and heal the row.
    const ctx = setup();
    const realUid = ctx.server.addMessage(INBOX, { subject: 'Relinked', messageId: '<relinked@test.local>' });
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid: 0, tags: `|${INBOX}|`, messageId: '<relinked@test.local>', subject: 'Relinked', date: Date.UTC(2026, 0, 1) / 1000,
    });

    // 0 = "no uid" (what the scheduler passes for email.uid ?? 0).
    const res = await ctx.mp.fetchBody(ctx.server, INBOX, 0, ctx.db.asStorage(), row.id);

    expect(res!.cleanBody).toContain('Body of Relinked');
    expect(ctx.db.row(row.id)!.uid).toBe(realUid); // missing uid healed → won't re-seed
    expect(ctx.db.row(row.id)!.cleanBody).toContain('Body of Relinked');
  });

  it('returns a null VERDICT for a missing uid whose message-id is not on the server', async () => {
    // Truly unresolvable (relinked away / expunged): must NOT loop — a null verdict
    // lets body-prefetch accrue a strike and eventually stop re-seeding it.
    const ctx = setup();
    ctx.server.addMessage(INBOX, { subject: 'Other', messageId: '<other@test.local>' });
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid: 0, tags: `|${INBOX}|`, messageId: '<gone@test.local>',
    });

    const res = await ctx.mp.fetchBody(ctx.server, INBOX, 0, ctx.db.asStorage(), row.id);

    expect(res).toBeNull();
    expect(ctx.db.row(row.id)!.cleanBody).toBe('');
  });

  it('leaves the body EMPTY (never writes the wrong one) when re-resolution finds nothing', async () => {
    const ctx = setup();
    ctx.server.addMessage(INBOX, { subject: 'Newsletter', messageId: '<newsletter@test.local>' });
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid: 1, tags: `|${INBOX}|`, messageId: '<gone@test.local>',
    });

    const res = await ctx.mp.fetchBody(ctx.server, INBOX, 1, ctx.db.asStorage(), row.id);

    expect(res).toBeNull();
    expect(ctx.db.row(row.id)!.cleanBody).toBe('');
    expect(ctx.db.row(row.id)!.uid).toBe(1); // not repaired to something wrong
  });

  it('refuses a re-resolved UID that STILL does not match — and DEFERS rather than answering', async () => {
    // The HEADER search substring-matches, so it can hit a message that quotes the
    // id in a header without being it. The identity check must run again.
    //
    // UPDATED (deliberate): this used to return null, which the prefetch scheduler
    // counts as "the server has no such message" and retires the row after 3
    // ticks. But the search DID find something — the mailbox is inconsistent with
    // our UID right now, which is a reason to ask again, not to give up on live
    // mail. The row is still left untouched (no wrong body written).
    const ctx = setup();
    ctx.server.addMessage(INBOX, { subject: 'Newsletter', messageId: '<newsletter@test.local>' });
    // uid 2's RAW header claims the wanted id, but its envelope id is different.
    ctx.server.addMessage(INBOX, {
      messageId: '<impostor@test.local>',
      body: crlf(['Message-ID: <work@test.local>', 'Subject: Impostor', '', 'body', '']),
    });
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid: 1, tags: `|${INBOX}|`, messageId: '<work@test.local>',
    });

    await expect(ctx.mp.fetchBody(ctx.server, INBOX, 1, ctx.db.asStorage(), row.id))
      .rejects.toMatchObject({ code: BODY_FETCH_DEFERRED });
    expect(ctx.db.row(row.id)!.cleanBody).toBe('');
  });

  it('DEFERS when the HEADER search itself fails — a broken search is not a verdict', async () => {
    // UPDATED (deliberate): this returned null, so a SEARCH that timed out or hit a
    // dropped socket was reported as "no such message" and the row was retired
    // after 3 ticks. app.log showed 332 emails given up with ZERO "no message
    // found" lines — none of them had actually been answered by the server. The
    // caller must be told to ask again.
    const ctx = setup();
    ctx.server.addMessage(INBOX, { messageId: '<newsletter@test.local>' });
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid: 1, tags: `|${INBOX}|`, messageId: '<work@test.local>',
    });
    vi.spyOn(ctx.server, 'search').mockRejectedValue(new Error('NO unsupported SEARCH'));

    await expect(ctx.mp.fetchBody(ctx.server, INBOX, 1, ctx.db.asStorage(), row.id))
      .rejects.toMatchObject({ code: BODY_FETCH_DEFERRED });
    expect(ctx.db.row(row.id)!.cleanBody).toBe(''); // and no wrong body written
  });

  it('DEFERS when the search finds the message only at the UID that just failed', async () => {
    // The FETCH said "nothing at UID 1" while the SEARCH says the message-id IS at
    // UID 1 — the two disagree, so the mailbox shifted under us. A contradiction is
    // a reason to retry; treating it as a verdict retires a message the server has.
    const ctx = setup();
    const uid = ctx.server.addMessage(INBOX, { subject: 'Work', messageId: '<work@test.local>' });
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid, tags: `|${INBOX}|`, messageId: '<work@test.local>',
    });
    // Fetch comes back empty (the transient half), search still resolves the id.
    vi.spyOn(ctx.server, 'fetchMessagesByUID').mockResolvedValue([]);

    await expect(ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id))
      .rejects.toMatchObject({ code: BODY_FETCH_DEFERRED });
    expect(ctx.db.row(row.id)!.uid).toBe(uid); // row untouched
  });

  // Breaks (LT-038): the text of new mail is asked for on a connection that has not been told
  // of the mail yet; its first fetch finds nothing, and the row stays without a preview line.
  it('asks once more at once when the search names the very UID the fetch did not find', async () => {
    const ctx = setup();
    const uid = ctx.server.addMessage(INBOX, { subject: 'Just in', date: new Date(1700000000_000), messageId: '<new@test.local>' });
    const other = ctx.server.addMessage(INBOX, { subject: 'Another mail', messageId: '<new@test.local>' }); // it is not taken for it
    const row = ctx.db.seedEmail({ folderId: ctx.db.folderId(INBOX), uid, subject: 'Just in', tags: `|${INBOX}|`, messageId: '<new@test.local>' });
    const fetch = vi.spyOn(ctx.server, 'fetchMessagesByUID').mockResolvedValueOnce([]);

    const res = await ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id);

    expect(res!.cleanBody).toContain('Body of Just in');
    expect(ctx.db.row(row.id)).toMatchObject({ uid, cleanBody: expect.stringContaining('Body of Just in') });
    // Between the two, both are asked who they are.
    expect(fetch.mock.calls.map(([uids]) => uids)).toEqual([[uid], [uid, other], [uid]]);
  });

  // The stored UID now names other mail and the search says otherwise too: never that body.
  it('does not take what the second fetch finds for another message', async () => {
    const ctx = setup();
    const uid = ctx.server.addMessage(INBOX, { subject: 'Work', messageId: '<work@test.local>' });
    const row = ctx.db.seedEmail({ folderId: ctx.db.folderId(INBOX), uid, tags: `|${INBOX}|`, messageId: '<work@test.local>' });
    vi.spyOn(ctx.server, 'fetchMessagesByUID').mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ uid, body: 'x', envelope: { messageId: '<other@test.local>' } } as unknown as IMAPMessage]);
    await expect(ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id)).rejects.toMatchObject({ code: BODY_FETCH_DEFERRED });
    expect(ctx.db.row(row.id)!.cleanBody).toBe('');
  });

  // Breaks: the server names two copies; the one at our UID turns out to be other mail, and
  // the good one beside it is not looked at.
  it('takes the other copy when its own UID turns out to be another message', async () => {
    const ctx = setup();
    const uid = ctx.server.addMessage(INBOX, { subject: 'Work', messageId: '<work@test.local>' });
    const copy = ctx.server.addMessage(INBOX, { subject: 'Work copy', date: new Date(1700000000_000), messageId: '<work@test.local>' });
    const row = ctx.db.seedEmail({ folderId: ctx.db.folderId(INBOX), uid, subject: 'Work', tags: `|${INBOX}|`, messageId: '<work@test.local>' });
    const real = ctx.server.fetchMessagesByUID.bind(ctx.server);
    vi.spyOn(ctx.server, 'fetchMessagesByUID').mockResolvedValueOnce([])
      .mockImplementationOnce(async (uids, options) => (await real(uids, options))
        .map((message) => (message.uid === uid ? { ...message, envelope: { ...message.envelope, messageId: '<other@test.local>' } } : message)));
    const res = await ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id);
    expect(res!.cleanBody).toContain('Body of Work copy');
    expect(ctx.db.row(row.id)!.uid).toBe(copy);
  });

  it('still returns a null VERDICT when the search legitimately finds nothing', async () => {
    // The other side of the split: zero hits means the server WAS asked and has no
    // such message-id. That must stay a verdict, or a genuinely expunged ghost row
    // is re-seeded every tick forever (the backlog that never drained).
    const ctx = setup();
    ctx.server.addMessage(INBOX, { messageId: '<newsletter@test.local>' });
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid: 1, tags: `|${INBOX}|`, messageId: '<gone@test.local>',
    });

    expect(await ctx.mp.fetchBody(ctx.server, INBOX, 1, ctx.db.asStorage(), row.id)).toBeNull();
  });

  it('accepts the body when the SERVER omits the message-id (no identity to check)', async () => {
    const ctx = setup();
    const uid = ctx.server.addMessage(INBOX, { messageId: '' , subject: 'Anon' });
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid, tags: `|${INBOX}|`, messageId: '<stored@test.local>',
    });

    const res = await ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id);

    expect(res!.cleanBody).toContain('Body of Anon');
    expect(ctx.server.callCount('search')).toBe(0); // no repair attempted
  });

  it('writes AUTHORITATIVE attachment names + sizes from the source', async () => {
    const ctx = setup();
    const uid = ctx.server.addMessage(INBOX, {
      messageId: '<inv@test.local>', body: withAttachment('<inv@test.local>'),
    });
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid, tags: `|${INBOX}|`, messageId: '<inv@test.local>',
      hasAttachments: false, attachmentCount: 0,
    });

    await ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id);

    const stored = ctx.db.row(row.id)!;
    expect(stored.hasAttachments).toBe(true);
    expect(stored.attachmentCount).toBe(1);
    expect(JSON.parse(stored.attachmentNames!)).toEqual(['invoice.pdf']);
    expect(JSON.parse(stored.attachmentSizes!)[0]).toBeGreaterThan(0);
  });

  // Stored sizes come from the DECODED part, so a part whose
  // Content-Transfer-Encoding header lies poisons them: raw text claiming
  // `base64` collapses to junk and a 64-byte .txt was listed as "7 B" on the
  // chip and in the viewer header — the size the real message showed. The
  // honest number is the part's RAW length in the source just parsed, and
  // deliberately NOT the size the server declared in BODYSTRUCTURE (400 here):
  // mailboxes exist that return every bodystructure parameter with its value
  // missing, so neither the filename nor the size is there to compare against.
  // Breaks if the source cross-check is dropped: the row advertises the junk
  // size again even though the download path now recovers the real content.
  it('stores the part’s RAW source length when it lies about being base64', async () => {
    const ctx = setup();
    const messageId = '<lying@test.local>';
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid: 5, tags: `|${INBOX}|`, messageId,
    });
    vi.spyOn(ctx.server, 'fetchMessagesByUID').mockResolvedValue([{
      uid: 5, body: withLyingBase64Attachment(messageId),
      envelope: { messageId }, bodyStructure: lyingStructure(400),
    } as unknown as IMAPMessage]);

    await ctx.mp.fetchBody(ctx.server, INBOX, 5, ctx.db.asStorage(), row.id);

    const stored = ctx.db.row(row.id)!;
    expect(JSON.parse(stored.attachmentNames!)).toEqual(['note.txt']);
    // 64 = the part's body in the source. Not 7 (the collapsed decode) and not
    // 400 (what the server claimed).
    expect(JSON.parse(stored.attachmentSizes!)).toEqual([64]);
  });

  it('does NOT override the decoded size when the part never claimed base64', async () => {
    // Breaks if the correction keys off size alone: a genuinely tiny attachment
    // would be re-labelled with the size of its MIME part, headers included.
    // The SOURCE is what decides this now, so it is the source's CTE that is
    // varied here — the bodystructure below still says base64 and must not matter.
    const ctx = setup();
    const messageId = '<7bit@test.local>';
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid: 6, tags: `|${INBOX}|`, messageId,
    });
    vi.spyOn(ctx.server, 'fetchMessagesByUID').mockResolvedValue([{
      uid: 6, body: withLyingBase64Attachment(messageId, '7bit'),
      envelope: { messageId }, bodyStructure: lyingStructure(400),
    } as unknown as IMAPMessage]);

    await ctx.mp.fetchBody(ctx.server, INBOX, 6, ctx.db.asStorage(), row.id);

    // A 7bit part decodes to itself: the 64 source bytes, unchanged.
    expect(JSON.parse(ctx.db.row(row.id)!.attachmentSizes!)).toEqual([64]);
  });

  it('corrects the size even when the server sends a bodystructure with no values', async () => {
    // THE reason this moved off BODYSTRUCTURE. The mailbox that produced the
    // report returns every parameter with its VALUE missing — `("NAME" )`,
    // `("FILENAME" )`, `("BOUNDARY" )` — so there is no filename to match and no
    // size to compare, and three successive fixes keyed off it did nothing at
    // all. Breaks if the size correction ever consults the server's structure
    // again: the chip goes back to showing "7 B" for a 1 KB attachment.
    const ctx = setup();
    const messageId = '<stripped@test.local>';
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid: 8, tags: `|${INBOX}|`, messageId,
    });
    const stripped = {
      type: 'multipart/mixed',
      parts: [
        { type: 'text/plain', part: '1', params: {} },
        { type: 'text/plain', part: '2', encoding: '', size: 0, params: {}, disposition: null },
      ],
    };
    vi.spyOn(ctx.server, 'fetchMessagesByUID').mockResolvedValue([{
      uid: 8, body: withLyingBase64Attachment(messageId),
      envelope: { messageId }, bodyStructure: stripped,
    } as unknown as IMAPMessage]);

    await ctx.mp.fetchBody(ctx.server, INBOX, 8, ctx.db.asStorage(), row.id);

    expect(JSON.parse(ctx.db.row(row.id)!.attachmentSizes!)).toEqual([64]);
  });

  it('leaves a healthy base64 attachment at its decoded size', async () => {
    // Breaks if the heuristic fires on normal mail: every attachment would be
    // listed at its ENCODED size, ~33% larger than the file the user gets.
    const ctx = setup();
    const messageId = '<healthy@test.local>';
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid: 7, tags: `|${INBOX}|`, messageId,
    });
    const structure = lyingStructure(20);
    structure!.parts![1].disposition!.params.filename = 'invoice.pdf';
    vi.spyOn(ctx.server, 'fetchMessagesByUID').mockResolvedValue([{
      uid: 7, body: withAttachment(messageId), envelope: { messageId }, bodyStructure: structure,
    } as unknown as IMAPMessage]);

    await ctx.mp.fetchBody(ctx.server, INBOX, 7, ctx.db.asStorage(), row.id);

    // '%PDF-1.4 fake' is 13 bytes decoded from 20 of base64 — plausible, kept.
    expect(JSON.parse(ctx.db.row(row.id)!.attachmentSizes!)).toEqual([13]);
  });

  // Breaks: the row on screen keeps the sync's guess ("no file"), and a file placed in the text stays unseen until a reload.
  it('says which files it found and stored, for the rows already on screen', async () => {
    const ctx = setup();
    const seed = (messageId: string, body?: string) => {
      const uid = ctx.server.addMessage(INBOX, { messageId, ...(body ? { body } : {}) });
      return { uid, row: ctx.db.seedEmail({ folderId: ctx.db.folderId(INBOX), uid, tags: `|${INBOX}|`, messageId, hasAttachments: !body }) };
    };
    const withPdf = seed('<pdf@test.local>', withAttachment('<pdf@test.local>').replace('Content-Disposition: attachment', 'Content-Disposition: inline'));
    const without = seed('<none@test.local>');
    const filesOf = async ({ uid, row }: typeof withPdf) => {
      const fetched = await ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id);
      const { hasAttachments, attachmentCount, attachmentNames, attachmentSizes } = ctx.db.row(row.id)!;
      expect(fetched!.files).toEqual({ hasAttachments, attachmentCount, attachmentNames, attachmentSizes });
      return fetched!.files;
    };
    expect(await filesOf(withPdf)).toEqual({ hasAttachments: true, attachmentCount: 1, attachmentNames: '["invoice.pdf"]', attachmentSizes: '[13]' });
    expect(await filesOf(without)).toEqual({ hasAttachments: false, attachmentCount: 0, attachmentNames: '', attachmentSizes: '[]' });
  });

  it('CORRECTS a body-structure over-count when the source has no attachments', async () => {
    // The BODYSTRUCTURE walk counts inline images as attachments; left uncorrected
    // the paperclip stays and every open re-triggers a source re-fetch.
    const ctx = setup();
    const uid = ctx.server.addMessage(INBOX, { messageId: '<a@test.local>' });
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid, tags: `|${INBOX}|`, messageId: '<a@test.local>',
      hasAttachments: true, attachmentCount: 3,
    });

    await ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id);

    expect(ctx.db.row(row.id)!.hasAttachments).toBe(false);
    expect(ctx.db.row(row.id)!.attachmentCount).toBe(0);
    expect(ctx.db.row(row.id)!.attachmentNames).toBe('');
    expect(ctx.db.row(row.id)!.attachmentSizes).toBe('[]');
  });

  it('captures a calendar invite so the event card renders offline', async () => {
    const ctx = setup();
    const uid = ctx.server.addMessage(INBOX, {
      messageId: '<evt@test.local>', body: withInvite('<evt@test.local>'),
    });
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid, tags: `|${INBOX}|`, messageId: '<evt@test.local>',
    });

    await ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id);

    expect(ctx.db.row(row.id)!.calendarIcs).toContain('BEGIN:VCALENDAR');
    expect(ctx.db.row(row.id)!.calendarIcs).toContain('SUMMARY:Standup');
  });

  // RECOVERY for mail already stored garbled. body-reheal-scheduler finds rows
  // whose stored body carries U+FFFD and re-fetches them through here — but for
  // a message whose SENDER declared the wrong charset, the server's copy tells
  // the same lie, so the re-fetch used to rewrite the identical mojibake and the
  // row stayed corrupt for good. Breaks: that permanence comes back, and a user
  // on an older build never recovers the bodies it already ruined.
  it('HEALS a stored body that was saved with replacement characters', async () => {
    const ctx = setup();
    const source = [
      'Message-ID: <mislabelled@test.local>',
      'Subject: Order update',
      'From: sender@test.local',
      'Content-Type: text/plain; charset=us-ascii', // the lie
      '',
      // Windows-1252 bytes, one char per byte, exactly as the fetch layer hands
      // them over (latin1). 0xe9 = é, 0xef = ï, 0x92 = right single quote.
      'Dear customer, we couldn\x92t process your order because the caf\xe9 was '
      + 'closed. Please r\xe9sum\xe9 the na\xefve request at your convenience.',
      '',
    ].join('\r\n');
    const uid = ctx.server.addMessage(INBOX, { messageId: '<mislabelled@test.local>', body: source });
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX),
      uid,
      tags: `|${INBOX}|`,
      messageId: '<mislabelled@test.local>',
      // What the old build wrote: the corruption the re-heal scan looks for.
      cleanBody: 'Dear customer, we couldn�t process your order because the caf� was closed.',
      rawBody: 'Dear customer, we couldn�t process your order because the caf� was closed.',
    });

    await ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id);

    const healed = ctx.db.row(row.id)!;
    expect(healed.cleanBody).toContain('café');
    expect(healed.cleanBody).toContain('naïve');
    expect(healed.cleanBody).not.toContain('�');
    expect(healed.rawBody).not.toContain('�');
  });
});

describe('parseBody — the text of a mail that is a table', () => {
  const receipt = '<table><tr><th>Item</th><th>Price</th></tr><tr><td>Lamp &amp; shade</td><td>12</td></tr></table>';
  const mp = new MessageProcessor({ headersOnly: false });

  // Breaks: the stored text of a receipt or newsletter reads "ItemPriceLamp & shade12": the
  // list shows that, search does not find "Lamp", and the AI reads it so. A mail that is one
  // HTML part and one with parts around it are converted in two different places.
  it.each([
    ['one HTML part', ['Content-Type: text/html; charset=utf-8', '', receipt, '']],
    ['HTML with a picture beside it', [
      'Content-Type: multipart/related; boundary=B', '', '--B', 'Content-Type: text/html; charset=utf-8', '', receipt,
      '--B', 'Content-Type: image/png', 'Content-ID: <logo>', 'Content-Transfer-Encoding: base64', '', Buffer.from('PNGDATA').toString('base64'), '--B--', '',
    ]],
  ])('keeps its rows and cells apart: %s', async (_shape, lines) => {
    const parsed = await mp.parseBody(crlf(lines));
    expect(parsed.cleanBody).toBe('Item Price\nLamp & shade 12');
    // What the reader shows is the page as it came.
    expect(parsed.rawBody.trim()).toBe(receipt);
  });
});

describe('parseBody — attachments and invites', () => {
  const mp = new MessageProcessor({ headersOnly: false });

  it('reports a real attachment with its decoded name and byte size', async () => {
    const parsed = await mp.parseBody(withAttachment('<inv@test.local>'));

    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].name).toBe('invoice.pdf');
    expect(parsed.attachments[0].contentType).toBe('application/pdf');
    expect(parsed.attachments[0].size).toBeGreaterThan(0);
  });

  it('EXCLUDES an inline (cid:) image — it is not a downloadable file', async () => {
    const raw = crlf([
      'Content-Type: multipart/related; boundary=B',
      '',
      '--B',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>Hi <img src="cid:logo"></p>',
      '--B',
      'Content-Type: image/png; name="logo.png"',
      'Content-Disposition: inline; filename="logo.png"',
      'Content-ID: <logo>',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('PNGDATA').toString('base64'),
      '--B--',
      '',
    ]);

    const parsed = await mp.parseBody(raw);

    expect(parsed.attachments).toEqual([]);
    expect(parsed.contentType).toBe('html');
  });

  it('captures the invite but keeps the unnamed calendar part OUT of the file list', async () => {
    // Google Calendar ships the event as an unnamed text/calendar part; Gmail lists
    // only a named invite.ics. Showing "attachment" as a downloadable file was wrong.
    const parsed = await mp.parseBody(withInvite('<evt@test.local>'));

    expect(parsed.calendarIcs).toContain('BEGIN:VEVENT');
    expect(parsed.attachments.map((a) => a.name)).not.toContain('attachment');
  });

  /** Google's two copies of one invite: inline text/calendar, then invite.ics. */
  const twoCopies = (inline: string[], attached: string[], end = ['--MIX--', '']) => crlf([
    'Message-ID: <two@test.local>', 'Subject: Booked', 'From: host@test.local', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary=MIX', '',
    '--MIX', 'Content-Type: multipart/alternative; boundary=ALT', '',
    '--ALT', 'Content-Type: text/plain; charset=utf-8', '', 'Booked.',
    '--ALT', 'Content-Type: text/calendar; charset="UTF-8"; method=REQUEST', ...inline,
    '--ALT--',
    '--MIX', 'Content-Type: application/ics; name="invite.ics"', 'Content-Disposition: attachment; filename="invite.ics"', ...attached, ...end,
  ]);
  const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');

  // Breaks: the 2026-12-22 report. The server delivered the inline copy as base64
  // still labelled 7bit and cut the message off inside invite.ics; the first
  // part had no BEGIN:VCALENDAR, so the booking never reached the calendar.
  it('reads an invite whose base64 is labelled 7bit, in a message cut off in the second copy', async () => {
    const parsed = await mp.parseBody(twoCopies(
      ['Content-Transfer-Encoding: 7bit', '', base64(ICS)],
      ['Content-Transfer-Encoding: base64', '', base64(ICS).slice(0, 60)], []));
    expect(parsed.calendarIcs).toBe(ICS.trim());
  });

  // Breaks: only the first calendar part is ever looked at, so a damaged inline
  // copy hides the good invite.ics next to it.
  it('uses the complete copy when the first one is unreadable or cut short', async () => {
    const good = ['Content-Transfer-Encoding: base64', '', base64(ICS)];
    expect((await mp.parseBody(twoCopies(['', 'not a calendar'], good))).calendarIcs).toBe(ICS.trim());
    expect((await mp.parseBody(twoCopies(['', ICS.slice(0, 60)], good))).calendarIcs).toBe(ICS.trim());
  });

  // Breaks: base64 of anything, or of an oversized calendar, is stored as an invite.
  it('still refuses base64 that is no calendar or is over the size cap', async () => {
    const none = ['', 'nothing here'];
    expect((await mp.parseBody(twoCopies(['Content-Transfer-Encoding: 7bit', '', base64('hello there, no calendar')], none))).calendarIcs).toBeNull();
    const huge = ICS.replace('SUMMARY:Standup', `SUMMARY:${'x'.repeat(300 * 1024)}`);
    expect((await mp.parseBody(twoCopies(['Content-Transfer-Encoding: 7bit', '', base64(huge)], none))).calendarIcs).toBeNull();
  });

  it('returns no invite for a plain message', async () => {
    const parsed = await mp.parseBody(crlf(['Content-Type: text/plain', '', 'no invite here', '']));

    expect(parsed.calendarIcs).toBeNull();
  });
});

// The mail that looked bodyless in the list. mailparser only converts HTML→text
// when the HTML part is the ROOT node or the message also has a text/plain part
// (mail-parser.js: `(!alternative && this.hasText) || (node.root && !this.hasText)`).
// So a multipart/related or multipart/mixed carrying ONLY HTML — the standard
// shape for marketing mail with inline images — yields `text: undefined`, and
// cleanBody was stored EMPTY: 205 of 26,185 real rows. cleanBody is what the
// list snippet, the filter engine and every AI prompt read, so the mail read as
// having no body even though its HTML had downloaded fine.
describe('parseBody — cleanBody for an HTML-only mail', () => {
  const mp = new MessageProcessor({ headersOnly: false });

  /** multipart/related, HTML + one inline image, NO text/plain part. */
  const htmlOnly = (inner: string): string => crlf([
    'Message-ID: <html-only@test.local>',
    'Subject: A $130M startup is hiring',
    'From: info@minis.naukri.com',
    'MIME-Version: 1.0',
    'Content-Type: multipart/related; boundary=REL',
    '',
    '--REL',
    'Content-Type: text/html; charset=utf-8',
    '',
    `<html><body>${inner}</body></html>`,
    '--REL',
    'Content-Type: image/png; name="logo.png"',
    'Content-Disposition: inline; filename="logo.png"',
    'Content-ID: <logo>',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from('PNGDATA').toString('base64'),
    '--REL--',
    '',
  ]);

  // The regression itself: text derived from the HTML, so the row has a snippet.
  it('derives cleanBody from the HTML instead of storing it empty', async () => {
    const parsed = await mp.parseBody(htmlOnly(
      '<img height="0px" src="https://logs.example.com/uba?data=%7B%22a%22%3A1%7D">' +
      '<div>Hey Advik, Emergent just raised $130M. And now, it is hiring.</div>' +
      '<a href="https://example.com/tracked?x=1">Read the full story</a>',
    ));

    expect(parsed.contentType).toBe('html');
    expect(parsed.cleanBody).toContain('Emergent just raised $130M');
    expect(parsed.cleanBody).toContain('Read the full story');
    // The tracking pixel and the tracked href must NOT become the snippet.
    expect(parsed.cleanBody).not.toContain('logs.example.com');
    expect(parsed.cleanBody).not.toContain('tracked?x=1');
    // rawBody stays the HTML — the detail view still renders the real thing.
    expect(parsed.rawBody).toContain('<div>');
  });

  // Breaks: the list previews "<!DOCTYPE html>", and search and AI prompts read
  // a style sheet, for senders who put their page in the text part as well.
  it('reads a text part that is itself an HTML page', async () => {
    const page = '<!DOCTYPE html>\n<html><head><style>p{color:red}</style></head><body><p>Your order &amp; bill</p></body></html>';
    const mail = (parts: string[]) => crlf(['MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary=ALT', '', ...parts, '--ALT--', '']);
    const text = ['--ALT', 'Content-Type: text/plain; charset=utf-8', '', page];
    const both = await mp.parseBody(mail([...text, '--ALT', 'Content-Type: text/html; charset=utf-8', '', '<p>Your order</p>']));
    expect(both).toMatchObject({ contentType: 'html', cleanBody: 'Your order & bill' });
    const alone = await mp.parseBody(mail(text));
    expect(alone).toMatchObject({ contentType: 'text', cleanBody: 'Your order & bill' });
    expect(alone.rawBody).toContain('<!DOCTYPE html>'); // what was sent is kept, and shown as text
    // A text about tags is what the sender wrote.
    expect((await mp.parseBody(mail(['--ALT', 'Content-Type: text/plain', '', 'Use <html> here']))).cleanBody).toContain('Use <html> here');
  });

  // Regression: when the mail DOES carry a text/plain part, that part is the
  // author's own text and must win over anything derived from the HTML.
  it('prefers the real text/plain part over the derived text', async () => {
    const parsed = await mp.parseBody(crlf([
      'Message-ID: <alt@test.local>',
      'MIME-Version: 1.0',
      'Content-Type: multipart/alternative; boundary=ALT',
      '',
      '--ALT',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'THE PLAIN PART',
      '--ALT',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>the html part</p>',
      '--ALT--',
      '',
    ]));

    expect(parsed.cleanBody).toContain('THE PLAIN PART');
    expect(parsed.cleanBody).not.toContain('the html part');
  });

  // Regression: an image-only mail has no readable text at all. It must still
  // parse to a normal record (empty cleanBody, HTML preserved), not throw.
  it('leaves cleanBody empty when the HTML has no readable text', async () => {
    const parsed = await mp.parseBody(htmlOnly('<img src="https://x.test/a.png">'));

    expect(parsed.cleanBody).toBe('');
    expect(parsed.rawBody).toContain('<img');
  });
});

// The reported bug: one avatar in a Bitbucket notification rendered broken in
// this app and fine in Gmail. mailparser rewrites `cid:` references to `data:`
// URIs, but skips any part whose type fails its own `/^image\/[\w]+$/` test —
// `image/x-png` and friends. What it leaves behind can never render: no scheme
// in the app answers `cid:`, the body iframe's CSP drops it without a console
// message, and the "remote images blocked" banner only looks for `http(s):`. So
// the failure is completely silent, which is why it went unnoticed. parseBody is
// the last place holding both the HTML and the part bytes — if these fail, the
// image is broken by the time anything is stored.
describe('parseBody — cid: images mailparser leaves behind', () => {
  const mp = new MessageProcessor({ headersOnly: false });

  const PNG_B64 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ).toString('base64');

  /** multipart/related: HTML plus inline parts addressed by Content-ID. */
  const withRelated = (parts: string[][], html: string): string => crlf([
    'Message-ID: <rel@test.local>',
    'Subject: Pull request #455',
    'From: notifications@test.local',
    'MIME-Version: 1.0',
    'Content-Type: multipart/related; type="text/html"; boundary=BOUND',
    '',
    '--BOUND',
    'Content-Type: text/html; charset=utf-8',
    '',
    html,
    ...parts.flatMap((lines) => ['--BOUND', ...lines]),
    '--BOUND--',
    '',
  ]);

  /** One inline image part, declared however the sender felt like declaring it. */
  const imagePart = (cid: string, contentType: string, filename: string): string[] => [
    `Content-Type: ${contentType}; name="${filename}"`,
    `Content-ID: <${cid}>`,
    `Content-Disposition: inline; filename="${filename}"`,
    'Content-Transfer-Encoding: base64',
    '',
    PNG_B64,
  ];

  it('inlines a part typed image/x-png, which mailparser refuses to rewrite', async () => {
    const parsed = await mp.parseBody(withRelated(
      [imagePart('avatar@test.local', 'image/x-png', 'avatar.png')],
      '<p>Ramesh commented</p><img src="cid:avatar@test.local" width="32">',
    ));

    expect(parsed.rawBody).toContain(`data:image/x-png;base64,${PNG_B64}`);
    expect(parsed.rawBody).not.toContain('cid:');
  });

  // Breaks: the repair replaces mailparser's work instead of completing it, and
  // the ordinary inline image (the 99% case) regresses to broken.
  it('leaves the parts mailparser DID rewrite intact, alongside the repaired one', async () => {
    const parsed = await mp.parseBody(withRelated(
      [
        imagePart('ok@test.local', 'image/png', 'ok.png'),
        imagePart('odd@test.local', 'image/x-icon', 'favicon.ico'),
      ],
      '<img src="cid:ok@test.local"><img src=cid:odd@test.local>',
    ));

    expect(parsed.rawBody).toContain(`data:image/png;base64,${PNG_B64}`);
    expect(parsed.rawBody).toContain(`data:image/x-icon;base64,${PNG_B64}`);
    expect(parsed.rawBody).not.toContain('cid:');
  });

  // Breaks: a sender whose parts genuinely don't line up gets a mangled body
  // instead of one broken image — and (see email-handlers) the mail would
  // re-download its whole source on every single open, forever.
  it('leaves a reference that names no part exactly where it was', async () => {
    const html = '<img src="cid:gone@test.local">';
    const parsed = await mp.parseBody(withRelated(
      [imagePart('avatar@test.local', 'image/x-png', 'avatar.png')],
      html,
    ));

    expect(parsed.rawBody).toContain('cid:gone@test.local');
  });

  // Breaks: a repaired inline image starts showing up in the attachment chips
  // and the download menu. An inline image is part of the body, not a file the
  // user attached — Gmail lists neither, and the paperclip would be wrong.
  it('does not turn a repaired inline image into a listed attachment', async () => {
    const parsed = await mp.parseBody(withRelated(
      [imagePart('avatar@test.local', 'image/x-png', 'avatar.png')],
      '<img src="cid:avatar@test.local">',
    ));

    expect(parsed.attachments).toHaveLength(0);
  });

  // Breaks: cleanBody (the list snippet, the filters and every AI prompt) is
  // derived from the html BEFORE substitution — or worse, from the base64.
  it('keeps base64 image bytes out of cleanBody', async () => {
    const parsed = await mp.parseBody(withRelated(
      [imagePart('avatar@test.local', 'image/x-png', 'avatar.png')],
      '<p>Ramesh commented on your pull request</p><img src="cid:avatar@test.local">',
    ));

    expect(parsed.cleanBody).toContain('Ramesh commented');
    expect(parsed.cleanBody).not.toContain('base64');
  });
});

describe('convertMessage — attachment indicator from BODYSTRUCTURE', () => {
  const mp = new MessageProcessor({ headersOnly: true, processAttachments: true });

  const message = (bodyStructure: unknown): IMAPMessage => ({
    uid: 1,
    seqNo: 1,
    flags: [],
    date: new Date('2026-01-01T00:00:00Z'),
    size: 10,
    bodyStructure,
    envelope: {
      messageId: '<a@test.local>',
      inReplyTo: null,
      references: [],
      subject: 'S',
      from: [{ address: 'a@test.local', name: '' }],
      replyTo: [],
      to: [],
      cc: [],
      bcc: [],
      date: null,
    },
  } as unknown as IMAPMessage);

  it('counts an explicit attachment part (cheap indicator, no download)', async () => {
    const record = await mp.convertMessage(message({
      type: 'multipart',
      parts: [
        { type: 'text' },
        { type: 'application', disposition: { type: 'attachment', params: { filename: 'a.pdf' } } },
      ],
    }), 'f', INBOX);

    expect(record.hasAttachments).toBe(true);
    expect(record.attachmentCount).toBe(1);
    // Names/sizes stay null until the SOURCE is parsed (fetchBody) — that is what
    // the download path matches against.
    expect(record.attachmentNames).toBeNull();
    expect(record.attachmentSizes).toBeNull();
  });

  it('counts a named part with NO disposition (servers that omit it)', async () => {
    const record = await mp.convertMessage(
      message({ type: 'multipart', parts: [{ type: 'application', params: { name: 'report.xlsx' } }] }),
      'f', INBOX,
    );

    expect(record.attachmentCount).toBe(1);
  });

  // CHANGED on purpose with the shared rule in utils/attachment-parts: the old
  // test left out ANY inline part, which is how a PDF placed in the text was
  // lost. Only a picture the page can be drawing is left out now.
  it('does NOT count a picture of the page, and recurses into nested multiparts', async () => {
    const record = await mp.convertMessage(message({
      type: 'multipart',
      parts: [
        {
          type: 'multipart',
          subtype: 'related',
          parts: [
            { type: 'text', subtype: 'html' },
            { type: 'image', id: '<logo@x>', disposition: { type: 'inline', params: { filename: 'logo.png' } } },
            { type: 'application', disposition: { type: 'attachment', params: { filename: 'deep.pdf' } } },
          ],
        },
      ],
    }), 'f', INBOX);

    expect(record.hasAttachments).toBe(true);
    expect(record.attachmentCount).toBe(1); // only deep.pdf
  });

  // Breaks: a mail whose PDF or photo sits in the text shows no paperclip.
  it('counts an inline file nothing in the page can be showing', async () => {
    const record = await mp.convertMessage(message({
      type: 'multipart',
      subtype: 'mixed',
      parts: [
        { type: 'text', subtype: 'plain' },
        { type: 'application', subtype: 'pdf', disposition: { type: 'inline', params: { filename: 'offer.pdf' } } },
        { type: 'image', subtype: 'jpeg', disposition: { type: 'inline', params: { filename: 'photo.jpeg' } } },
      ],
    }), 'f', INBOX);

    expect(record.attachmentCount).toBe(2);
  });

  it('reports none when the message has no body structure at all', async () => {
    const record = await mp.convertMessage(message(undefined), 'f', INBOX);

    expect(record.hasAttachments).toBe(false);
    expect(record.attachmentCount).toBe(0);
  });
});

/**
 * The BODY half of the spam score.
 *
 * A sync stores headers, so the verdict written at ingest is a header verdict:
 * the content rules had no words to read and the attachment rules had no bytes
 * to sniff. Those only become possible here, when the body finally arrives —
 * which for most mail in this app is the first time anyone opens it. Without
 * this the content and attachment stages would be dead code on every message
 * the user actually reads.
 *
 * `fetchBody` re-scores; it deliberately does NOT re-file. Filing belongs to
 * ingest and the reputation sweep, which run in the background and own the
 * folder list — a message must not vanish out of the folder a reader is
 * looking at because they opened it.
 */
describe('fetchBody — the body stage', () => {
  const HEADER_VERDICT = JSON.stringify([
    { id: 'auth-failed', points: 3, detail: 'SPF, DKIM or DMARC failed' },
  ]);

  /** An HTML message whose one link shows a bank and goes somewhere else. */
  const withDeceptiveLink = (messageId: string): string => crlf([
    `Message-ID: ${messageId}`,
    'Subject: Your account',
    'From: sender@test.local',
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>Confirm below.</p><a href="https://evil.example/x">https://yourbank.example</a>',
    '',
  ]);

  /** A .pdf, declared as a .pdf, whose bytes are a Windows program. */
  const withDisguisedExecutable = (messageId: string): string => crlf([
    `Message-ID: ${messageId}`,
    'Subject: Report',
    'From: sender@test.local',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary=BOUND',
    '',
    '--BOUND',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Report attached.',
    '--BOUND',
    'Content-Type: application/pdf; name="report.pdf"',
    'Content-Disposition: attachment; filename="report.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]).toString('base64'),
    '--BOUND--',
    '',
  ]);

  const seedScored = (ctx: ReturnType<typeof setup>, uid: number, messageId: string) =>
    ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX),
      uid,
      tags: `|${INBOX}|`,
      messageId,
      subject: 'Your account',
      spamScore: 3,
      spamReasons: HEADER_VERDICT,
    });

  it('adds the content verdict to the score the headers already earned', async () => {
    const ctx = setup();
    const messageId = '<phish@test.local>';
    const uid = ctx.server.addMessage(INBOX, { messageId, body: withDeceptiveLink(messageId) });
    const row = seedScored(ctx, uid, messageId);

    await ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id);

    const stored = ctx.db.row(row.id)!;
    expect(stored.spamScore).toBe(5);
    expect(JSON.parse(stored.spamReasons!).map((r: { id: string }) => r.id))
      .toEqual(['auth-failed', 'link-display-mismatch']);
  });

  // Regression: the attachment rules need the decoded BYTES, and nothing in
  // this app stores them — they exist only for the length of the MIME parse.
  // Lose them and the one claim a sender cannot fake goes unchecked: here the
  // filename and the declared Content-Type both say PDF, and only the first
  // two bytes say otherwise.
  it('sniffs an attachment whose bytes contradict both its name and its type', async () => {
    const ctx = setup();
    const messageId = '<exe@test.local>';
    const uid = ctx.server.addMessage(INBOX, { messageId, body: withDisguisedExecutable(messageId) });
    const row = seedScored(ctx, uid, messageId);

    await ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id);

    const stored = ctx.db.row(row.id)!;
    expect(JSON.parse(stored.spamReasons!).map((r: { id: string }) => r.id))
      .toEqual(['auth-failed', 'attachment-executable', 'attachment-type-mismatch']);
    expect(stored.spamScore).toBe(7);
  });

  // Regression: a body can be fetched more than once — a repaired UID, a
  // charset re-parse, a re-open. Appending the body reasons each time would
  // charge the same rule twice and eventually file ordinary mail as spam,
  // and a stored total gives nothing away about how it was reached.
  it('does not charge the body rules twice when the body is fetched again', async () => {
    const ctx = setup();
    const messageId = '<phish2@test.local>';
    const uid = ctx.server.addMessage(INBOX, { messageId, body: withDeceptiveLink(messageId) });
    const row = seedScored(ctx, uid, messageId);

    await ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id);
    const once = ctx.db.row(row.id)!.spamScore;
    await ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id);

    expect(ctx.db.row(row.id)!.spamScore).toBe(once);
    expect(JSON.parse(ctx.db.row(row.id)!.spamReasons!)).toHaveLength(2);
  });

  // Regression: NULL spam_score is the user's own outgoing mail, or mail that
  // predates the filter. Downloading a body is not a reason to start judging
  // either — "not judged" and "judged clean" are different facts to the shield.
  it('leaves a row that was never scored unscored', async () => {
    const ctx = setup();
    const messageId = '<own@test.local>';
    const uid = ctx.server.addMessage(INBOX, { messageId, body: withDeceptiveLink(messageId) });
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid, tags: `|${INBOX}|`, messageId, spamScore: null,
    });

    await ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id);

    const stored = ctx.db.row(row.id)!;
    expect(stored.spamScore).toBeNull();
    expect(stored.spamReasons ?? null).toBeNull();
  });

  // Regression: the tag is the classification the AI pipeline excludes on and
  // the Spam filter view lists; the MOVE is somebody else's job. Filing from
  // here would take a message out of the folder of a reader who just opened
  // it — which is exactly when this path runs.
  it('tags a message the body convicts, without moving it', async () => {
    const ctx = setup();
    const messageId = '<exe2@test.local>';
    const uid = ctx.server.addMessage(INBOX, { messageId, body: withDisguisedExecutable(messageId) });
    const row = seedScored(ctx, uid, messageId);

    await ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id);

    expect(ctx.db.tagsOf(row.id)).toContain('spam');
    expect(ctx.db.row(row.id)!.folderId).toBe(ctx.db.folderId(INBOX));
  });

  // Regression: a clean body must not gain a tag it did not earn, and must
  // not lose the header verdict either.
  it('leaves an innocent body tagged as it was', async () => {
    const ctx = setup();
    const messageId = '<ok@test.local>';
    const uid = ctx.server.addMessage(INBOX, { messageId, subject: 'Lunch' });
    const row = seedScored(ctx, uid, messageId);

    await ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id);

    expect(ctx.db.tagsOf(row.id)).not.toContain('spam');
    expect(ctx.db.row(row.id)!.spamScore).toBe(3);
  });

  // Regression: the user's word outranks the body. A message they cleared
  // ("Not spam", or a trusted sender's mail, both stored as `ham`) used to be
  // re-tagged spam the moment its body was opened and crossed the line — the
  // shield turned red again on a message the user had just rescued.
  it('does not re-tag a message the user cleared, however the body scores', async () => {
    const ctx = setup();
    const messageId = '<cleared@test.local>';
    const uid = ctx.server.addMessage(INBOX, { messageId, body: withDisguisedExecutable(messageId) });
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX),
      uid,
      tags: `|${INBOX}|`,
      messageId,
      subject: 'Your account',
      spamScore: 3,
      spamReasons: HEADER_VERDICT,
      spamUserVerdict: 'ham',
    });

    await ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id);

    // Still scored — the reasons stay visible — but not tagged.
    expect(ctx.db.row(row.id)!.spamScore).toBe(7);
    expect(ctx.db.tagsOf(row.id)).not.toContain('spam');
  });

  /** Which messages the background was told to file while `run` ran. */
  const convicted = async (run: () => Promise<unknown>): Promise<string[]> => {
    const ids: string[] = [];
    const off = getEventBus().on('email:spam-by-body', (event) => { ids.push((event as { emailId: string }).emailId); });
    try { await run(); } finally { off(); }
    return ids;
  };

  // Regression: nobody hears that the body took a message over the line, so the phishing
  // stays in the Inbox for good; or it is told on every open, and filed again after the
  // user took it back.
  it('says once that a body took a message over the line', async () => {
    const ctx = setup();
    const messageId = '<phish3@test.local>';
    const uid = ctx.server.addMessage(INBOX, { messageId, body: withDeceptiveLink(messageId) });
    const row = seedScored(ctx, uid, messageId);
    const fetch = () => ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id);

    expect(await convicted(fetch)).toEqual([row.id]);
    expect(ctx.db.tagsOf(row.id)).toContain('spam'); // stored before it is told
    expect(await convicted(fetch)).toEqual([]);
  });

  // Regression: mail somebody put into the Inbox (out of the server's Junk folder, which
  // marks it) or that a first download left there on purpose is filed as if it had just come.
  it.each([
    ['it was marked before', { tags: `|${INBOX}|spam|` }],
    ['its headers alone were enough', { spamScore: 5, spamReasons: JSON.stringify([{ id: 'auth-failed', points: 5, detail: 'x' }]) }],
    ['the user cleared it', { spamUserVerdict: 'ham' as const }],
  ])('says nothing when %s', async (_case, over) => {
    const ctx = setup();
    const messageId = '<known@test.local>';
    const uid = ctx.server.addMessage(INBOX, { messageId, body: withDisguisedExecutable(messageId) });
    const row = ctx.db.seedEmail({
      folderId: ctx.db.folderId(INBOX), uid, tags: `|${INBOX}|`, messageId, spamScore: 3, spamReasons: HEADER_VERDICT, ...over,
    });
    expect(await convicted(() => ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id))).toEqual([]);
  });

  // Regression: the tags from before the download were written back with the mark, so mail
  // read, starred or cleared while its body loaded was unread, unstarred or marked again.
  it('keeps what the user did while the body was loading', async () => {
    const during = async (change: Record<string, unknown>) => {
      const ctx = setup();
      const messageId = '<slow@test.local>';
      const uid = ctx.server.addMessage(INBOX, { messageId, body: withDisguisedExecutable(messageId) });
      const row = seedScored(ctx, uid, messageId);
      const storage = ctx.db.asStorage();
      // A row that was read does not change by itself, as with the real database.
      const read = storage.getEmail.bind(storage);
      storage.getEmail = async (id) => { const found = await read(id); return found && { ...found }; };
      const download = ctx.server.fetchMessagesByUID.bind(ctx.server);
      ctx.server.fetchMessagesByUID = async (...args) => {
        const answer = await download(...args);
        await storage.updateEmail(row.id, change);
        return answer;
      };
      const told = await convicted(() => ctx.mp.fetchBody(ctx.server, INBOX, uid, storage, row.id));
      return { tags: ctx.db.tagsOf(row.id), told: told.length };
    };

    expect(await during({ tags: `|${INBOX}|read|starred|` })).toEqual({ tags: expect.arrayContaining(['read', 'starred', 'spam']), told: 1 });
    expect(await during({ spamUserVerdict: 'ham' })).toEqual({ tags: [INBOX], told: 0 });
  });
});

/**
 * reader-1 and reader-2: a message is shown whole, or not at all.
 *
 * Apple Mail marks every file placed in the text as inline, and the old rule
 * dropped all inline parts. And a message with no text part at all was stored
 * as its own SOURCE, so the reader showed headers and base64.
 */
describe('parseBody — files placed in the text, and messages without text', () => {
  const mp = new MessageProcessor({ headersOnly: false });
  const mail = (type: string, ...lines: string[]): string => crlf([
    'Message-ID: <one@test.local>', 'Subject: S', 'From: a@test.local', 'MIME-Version: 1.0', `Content-Type: ${type}`, ...lines, '',
  ]);
  const file = (type: string, disposition: string, name: string, extra: string[] = []): string[] => [
    '--B', `Content-Type: ${type}; name="${name}"`, `Content-Disposition: ${disposition}; filename="${name}"`,
    'Content-Transfer-Encoding: base64', ...extra, '', Buffer.from('%PDF-1.4 fake').toString('base64'),
  ];

  // Breaks: the PDF somebody dragged into an Apple Mail message is not listed,
  // and nothing in the reader says it was sent.
  it('lists a PDF Apple Mail placed between two pieces of text', async () => {
    const parsed = await mp.parseBody(mail(
      'multipart/mixed; boundary=B', '',
      '--B', 'Content-Type: text/html; charset=us-ascii', '', '<html><body>Our offer:</body></html>',
      ...file('application/pdf', 'inline', 'offer.pdf'),
      '--B', 'Content-Type: text/html; charset=us-ascii', '', '<html><body>Regards</body></html>', '--B--',
    ));

    expect(parsed.attachments.map((a) => a.name)).toEqual(['offer.pdf']);
    expect(parsed.cleanBody).toContain('Our offer');
    expect(parsed.cleanBody).toContain('Regards');
  });

  // Breaks: the picture the page already draws is listed again as a file, or a
  // photo beside it that the page does not use is lost.
  it('tells a picture the HTML uses from one it does not, outside a related group', async () => {
    const parsed = await mp.parseBody(mail(
      'multipart/mixed; boundary=B', '',
      '--B', 'Content-Type: text/html', '', '<p>Look: <img src="cid:used@x"></p>',
      ...file('image/png', 'inline', 'used.png', ['Content-ID: <used@x>']),
      ...file('image/png', 'inline', 'photo.png', ['Content-ID: <photo@x>']), '--B--',
    ));

    expect(parsed.attachments.map((a) => a.name)).toEqual(['photo.png']);
    expect(parsed.rawBody).toContain('data:image/png;base64,');
  });

  // Breaks: a mail that writes ABOUT its picture ("cid:holiday@x") shows thousands of
  // characters of picture data in the reader and the list preview, and the picture itself
  // is listed nowhere because the page seems to draw it.
  it('keeps a Content-ID written in the text as text, and lists the picture', async () => {
    const parsed = await mp.parseBody(mail(
      'multipart/mixed; boundary=B', '',
      '--B', 'Content-Type: text/html', '', '<p>It has the id "cid:holiday@x" (cid:holiday@x).</p>',
      ...file('image/png', 'inline', 'holiday.png', ['Content-ID: <holiday@x>']), '--B--',
    ));

    expect(parsed.rawBody).not.toContain('data:');
    expect(parsed.cleanBody).toBe('It has the id "cid:holiday@x" (cid:holiday@x).');
    expect(parsed.attachments.map((a) => a.name)).toEqual(['holiday.png']);
    // Nor is the mail downloaded again on opening, to look for a picture it does not miss.
    expect(hasCidRefs(parsed.rawBody)).toBe(false);
  });

  // Breaks: a program hidden behind an inline .pdf name is not judged by the
  // attachment rules, because the part they skip is one nobody looks at.
  it('scores an inline file like any other attachment', async () => {
    const program = Buffer.from([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0]).toString('base64');
    const parsed = await mp.parseBody(mail(
      'multipart/mixed; boundary=B', '', '--B', 'Content-Type: text/plain', '', 'See the report',
      '--B', 'Content-Type: application/pdf; name="report.pdf"', 'Content-Disposition: inline; filename="report.pdf"',
      'Content-Transfer-Encoding: base64', '', program, '--B--',
    ));

    expect(parsed.attachmentSpam?.reasons.length).toBeGreaterThan(0);
  });

  // Breaks: the reader and the list preview show Message-ID, Received and base64
  // for every scan, phone photo and bare invitation.
  it.each([
    ['only a PDF', mail('application/pdf; name="scan.pdf"', 'Content-Disposition: attachment; filename="scan.pdf"', 'Content-Transfer-Encoding: base64', '', 'JVBERi0xLjQ='), 1],
    ['only an inline photo', mail('multipart/mixed; boundary=B', '', ...file('image/jpeg', 'inline', 'photo.jpeg'), '--B--'), 1],
    ['a zero-length text part', mail('text/plain', '', ''), 0],
    ['spaces only', mail('text/plain', '', '   '), 0],
    ['an empty HTML page', mail('text/html', '', '   '), 0],
  ])('stores %s as read and empty, never as its source', async (_what, source, files) => {
    const parsed = await mp.parseBody(source);

    expect(parsed.bodyEmpty).toBe(true);
    expect(parsed.cleanBody.trim()).toBe('');
    expect(parsed.rawBody).toBe('\n');
    expect(parsed.contentType).toBe('text');
    expect(parsed.attachments).toHaveLength(files as number);
  });

  // Breaks: "This message has no text" is shown INSTEAD of the message, in every
  // view and for good, for each sender who puts a blank text part beside the page.
  it.each([
    ['nothing', '', ''],
    ['a space', '', ' '],
    ['line breaks', '', '\r\n\r\n'],
    ['a no-break space', '; charset=utf-8', Buffer.from('\u00a0').toString('latin1')],
    ['zero-width characters', '; charset=utf-8', Buffer.from('\u200b\u200c\ufeff').toString('latin1')],
    ['a line break in base64', '\r\nContent-Transfer-Encoding: base64', 'DQo='],
    ['an empty web page', '', '<html><body></body></html>'],
  ])('reads the HTML when the text part holds only %s', async (_what, headers, text) => {
    const parsed = await mp.parseBody(mail(
      'multipart/alternative; boundary=B', '', '--B', `Content-Type: text/plain${headers}`, '', text,
      '--B', 'Content-Type: text/html', '', '<p>Hello, the invoice is due on Friday.</p>', '--B--',
    ));

    expect(parsed.bodyEmpty).toBeUndefined();
    expect(parsed.cleanBody).toBe('Hello, the invoice is due on Friday.');
    expect(parsed.rawBody).toContain('the invoice is due');
    expect(parsed.contentType).toBe('html');
  });

  // Breaks: a scan or a photo that came without a file name opens as an empty
  // message, and nothing says that anything was sent.
  it.each([
    ['a nameless inline PDF', mail('application/pdf', 'Content-Disposition: inline', 'Content-Transfer-Encoding: base64', '', 'JVBERi0xLjQ='), 'Attachment 1.pdf'],
    ['a nameless inline photo', mail('multipart/mixed; boundary=B', '', '--B', 'Content-Type: text/plain', '', '', '--B', 'Content-Type: image/jpeg', 'Content-Disposition: inline', 'Content-Transfer-Encoding: base64', '', '/9j/4A==', '--B--'), 'Attachment 2.jpeg'],
    ['a nameless PDF in a related group', mail('multipart/related; boundary=B', '', '--B', 'Content-Type: application/pdf', 'Content-ID: <a@x>', 'Content-Transfer-Encoding: base64', '', 'JVBERi0xLjQ=', '--B--'), 'Attachment 1.pdf'],
    ['a named photo in a related group', mail('multipart/related; boundary=B', '', ...file('image/jpeg', 'inline', 'photo.jpeg', ['Content-ID: <p@x>']), '--B--'), 'photo.jpeg'],
    ['a photo beside a blank page', mail('multipart/related; boundary=B', '', '--B', 'Content-Type: text/html', '', '<html><body><p>&nbsp;</p></body></html>', ...file('image/jpeg', 'inline', 'photo.jpeg', ['Content-ID: <p@x>']), '--B--'), 'photo.jpeg'],
  ])('lists the file of a message that is only %s', async (_what, source, name) => {
    const parsed = await mp.parseBody(source);

    expect(parsed.bodyEmpty).toBe(true);
    expect(parsed.attachments.map((a) => a.name)).toEqual([name]);
  });

  // Breaks: Outlook's blank page around one attachment shows as a blank reader
  // with no explanation; or a mail that is one picture claims to have no text.
  it('says an HTML page with nothing on it is empty, and one with a picture is not', async () => {
    const blank = await mp.parseBody(mail('text/html', '', '<html><body><p>&nbsp;</p></body></html>'));
    expect(blank.bodyEmpty).toBe(true);
    expect(blank.contentType).toBe('html');
    const picture = await mp.parseBody(mail('text/html', '', '<html><body><img src="https://x.example/a.png"></body></html>'));
    expect(picture.bodyEmpty).toBeUndefined();
  });

  // Breaks: an ordinary message is marked empty, or the mark of an old empty
  // read survives when the body arrives after all.
  it('stores the state on the row, and clears it when there is text after all', async () => {
    const ctx = setup();
    const messageId = '<scan@test.local>';
    const uid = ctx.server.addMessage(INBOX, {
      messageId,
      body: mail('application/pdf; name="scan.pdf"', 'Content-Transfer-Encoding: base64', '', 'JVBERi0xLjQ=').replace('<one@test.local>', messageId),
    });
    const row = ctx.db.seedEmail({ folderId: ctx.db.folderId(INBOX), uid, tags: `|${INBOX}|`, messageId, subject: 'S' });
    // The answer says so too: the window shows it before it reads the row again.
    expect(await ctx.mp.fetchBody(ctx.server, INBOX, uid, ctx.db.asStorage(), row.id)).toMatchObject({ bodyEmpty: true });
    expect(ctx.db.row(row.id)).toMatchObject({ bodyEmpty: true, rawBody: '\n', cleanBody: '', attachmentCount: 1, attachmentNames: '["scan.pdf"]' });

    const other = '<text@test.local>';
    const textUid = ctx.server.addMessage(INBOX, { messageId: other, body: mail('text/plain', '', 'Hello').replace('<one@test.local>', other) });
    const text = ctx.db.seedEmail({ folderId: ctx.db.folderId(INBOX), uid: textUid, tags: `|${INBOX}|`, messageId: other, subject: 'S', bodyEmpty: true });
    await ctx.mp.fetchBody(ctx.server, INBOX, textUid, ctx.db.asStorage(), text.id);
    expect(ctx.db.row(text.id)).toMatchObject({ bodyEmpty: false });
  });
});

/** Whether a program wrote the mail, stored on arrival for the follow-ups. */
describe('convertMessage — automatic replies', () => {
  const mp = new MessageProcessor({ headersOnly: true });
  const arrive = async (from: string, rawHeaders?: string) => (await mp.convertMessage({
    uid: 1, seqNo: 1, flags: [], date: new Date('2026-01-01T00:00:00Z'), size: 1, bodyStructure: undefined, rawHeaders,
    envelope: { messageId: '<a@test.local>', inReplyTo: null, references: [], subject: 'S', from: [{ address: from, name: '' }], replyTo: [], to: [], cc: [], bcc: [], date: null },
  } as unknown as IMAPMessage, 'f', INBOX)).autoReply;

  // Breaks: a vacation notice or a bounce is taken for the answer somebody is
  // waiting for, and the follow-up reminder is dropped.
  it('marks Auto-Submitted mail and the mail system itself', async () => {
    expect(await arrive('ann@test.local', 'Auto-Submitted: auto-replied\r\n')).toBe(true);
    expect(await arrive('MAILER-DAEMON@mx.test.local', 'Subject: x\r\n')).toBe(true);
    expect(await arrive('postmaster@test.local')).toBe(true);
  });

  // Breaks: Auto-send answers the notice of an older vacation program, which says what it
  // is only here, and the two write to each other.
  it('marks what an older vacation program sent, and not every mail with a precedence', async () => {
    expect(await arrive('ann@test.local', 'Subject: x\r\nPrecedence: Auto_Reply \r\n')).toBe(true);
    expect(await arrive('ann@test.local', 'Precedence: bulk\r\n')).toBe(false);
  });

  // Breaks: Auto-send answers a bounce that does not say it is one, for ever.
  it('marks what has the empty return path of a bounce', async () => {
    expect(await arrive('mail@test.local', 'Return-Path: <>\r\n')).toBe(true);
    expect(await arrive('ann@test.local', 'Return-Path: <ann@test.local>\r\n')).toBe(false);
  });

  // Breaks: Auto-send answers a mail that asks for no automatic answer; or what the people
  // of a help desk write counts as a program's, gets no draft, and answers no reminder.
  it('leaves open who wrote a mail that wants no automatic answer', async () => {
    expect(await arrive('desk@test.local', 'X-Auto-Response-Suppress: OOF, AutoReply\r\n')).toBeNull();
    expect(await arrive('desk@test.local', 'X-Auto-Response-Suppress: All\r\nAuto-Submitted: auto-generated\r\n')).toBe(true);
    expect(await arrive('ann@test.local', 'X-Auto-Response-Suppress: None\r\n')).toBe(false);
  });

  // Breaks: a real answer is ignored, or "we never saw the headers" is stored as
  // "a person wrote it".
  it('says a person wrote it only when the headers were read', async () => {
    expect(await arrive('ann@test.local', 'Auto-Submitted: no\r\n')).toBe(false);
    expect(await arrive('ann@test.local', 'Subject: x\r\n')).toBe(false);
    expect(await arrive('postmaster.smith@test.local', 'Subject: x\r\n')).toBe(false);
    expect(await arrive('ann@test.local')).toBeNull();
  });
});
