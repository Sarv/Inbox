import { getLogLevel, setLogLevel, setLogSink, type EmailRecord, type FolderRecord, type SenderReport } from '@sarvinbox/core';
import { describe, expect, it, vi } from 'vitest';

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { applyUserSpamVerdict, NO_SPAM_FOLDER_MESSAGE, revertUserSpamVerdict, senderDomainOf, trustSender, type VerdictStorage } from '../../../../electron/services/spam-verdict-actions';
import { queueAnswers } from '../../../helpers/queue-answers';

/** The change made here, which the queue runs once the server move is on disk. */
const FILES = { file: expect.any(Function) };

/**
 * Report spam / Not spam, the one implementation behind three doors.
 *
 * What this protects: these are the two actions a user takes on a message they
 * have judged, and each has five consequences that must agree — the local
 * folder and tags, the server-side move, the spammer list, the stored verdict
 * the filter respects, and the (opt-in) report. Three call sites used to
 * hand-roll the first three; a drift between them showed as "I said not spam
 * and it came back".
 */
const T0 = 1_760_000_000;
const folder = (id: string, path: string, specialUse: string | null): FolderRecord => ({
  id, name: path, path, parentId: null, uidValidity: 1, lastSyncUid: null, lastSyncTime: null,
  totalCount: 0, unreadCount: 0, specialUse, subscribed: true, createdAt: T0, updatedAt: T0,
});
const INBOX = folder('f-inbox', 'INBOX', '\\Inbox');
const SPAM = folder('f-spam', 'Spam', '\\Junk');
const ARCHIVE = folder('f-arch', 'Archive', null);

const email = (over: Partial<EmailRecord> = {}): EmailRecord => ({
  id: 'e1', messageId: '<m@x>', threadId: 't1', folderId: 'f-inbox', uid: 42, tags: '|INBOX|',
  subject: 's', fromAddress: 'spammer@evil.example', fromName: 'Evil', toAddress: 'me@x', toNames: null,
  ccAddress: null, ccNames: null, bccAddress: null, bccNames: null, replyTo: null, date: T0, receivedDate: T0,
  cleanBody: '', rawBody: '', contentType: 'text', contentHash: 'h', inReplyTo: null, references: null, priority: null,
  hasAttachments: false, attachmentCount: 0, attachmentNames: null, attachmentSizes: null, hasEmbedding: false,
  embeddingLastGenerated: null, createdAt: T0, updatedAt: T0, originIp: '5.6.7.8', ...over,
});

function harness(e: EmailRecord | null, folders: FolderRecord[] = [INBOX, SPAM, ARCHIVE]) {
  const calls: string[] = [];
  const storage: VerdictStorage = {
    getEmail: async () => e,
    getFolders: async () => folders,
    updateEmail: vi.fn(async (id, u) => { calls.push(`update ${id} ${u.folderId ?? '-'} ${u.tags ?? '-'}`); }),
    addSpammer: vi.fn(async (s) => { calls.push(`addSpammer ${s.email}`); }),
    removeSpammer: vi.fn(async (a) => { calls.push(`removeSpammer ${a}`); }),
    trustSender: vi.fn(async (a) => { calls.push(`trust ${a}`); }),
    untrustSender: vi.fn(async (a) => { calls.push(`untrust ${a}`); }),
    setSpamUserVerdict: vi.fn(async (id, v) => { calls.push(`verdict ${id} ${v}`); }),
    recalculateFolderCounts: vi.fn(async () => { calls.push('recount'); }),
    // Nobody the user knows, and no other mail in the conversation.
    isTrustedSender: async () => false,
    getSenderStats: async () => null,
    getSpammers: async () => [],
    getThreadLightRowsSync: () => [],
  };
  const queue = {
    moveToSpam: vi.fn(queueAnswers()),
    move: vi.fn(queueAnswers()),
  };
  const reports: SenderReport[] = [];
  return { storage, queue, calls, reports, deps: { storage, queue, ownAddresses: () => new Set(['me@company.test']), report: (r: SenderReport) => { reports.push(r); } } };
}

describe('applyUserSpamVerdict — spam', () => {
  it('tags, files locally, queues the server move, blocks the sender, stores the verdict and reports', async () => {
    const h = harness(email());
    const out = await applyUserSpamVerdict(h.deps, 'e1', 'spam');
    expect(out).toMatchObject({ success: true, moved: true });
    expect(h.storage.updateEmail).toHaveBeenCalledWith('e1', { tags: '|spam|Spam|', folderId: 'f-spam' });
    expect(h.queue.moveToSpam).toHaveBeenCalledWith('INBOX', 42, 'e1', FILES); // CHANGED: + the row's id (re-filed before the move; how the queue knows the message)
    expect(h.calls).toContain('addSpammer spammer@evil.example');
    expect(h.calls).toContain('verdict e1 spam');
    expect(h.calls).toContain('recount');
    expect(h.reports).toEqual([{ domain: 'evil.example', ip: '5.6.7.8', verdict: 'spam' }]);
  });

  // CHANGED (mail-list-15): this used to answer success for a message that
  // stayed in the Inbox, tagged spam and so missing from every category. Breaks:
  // the window takes the row away and the next refresh brings it back, unexplained.
  it('changes nothing and says why when the account has no spam folder', async () => {
    const h = harness(email(), [INBOX, ARCHIVE]);
    expect(await applyUserSpamVerdict(h.deps, 'e1', 'spam')).toEqual({ success: false, error: NO_SPAM_FOLDER_MESSAGE, moved: false });
    expect(h.calls).toEqual([]);
    expect(h.queue.moveToSpam).not.toHaveBeenCalled();
  });
});

describe('applyUserSpamVerdict — not spam', () => {
  it('moves a message out of the spam folder to INBOX, drops the tag, unblocks the sender, stores ham and reports', async () => {
    const h = harness(email({ folderId: 'f-spam', tags: '|spam|Spam|read|' }));
    const out = await applyUserSpamVerdict(h.deps, 'e1', 'ham');
    expect(out.moved).toBe(true);
    expect(h.storage.updateEmail).toHaveBeenCalledWith('e1', { tags: '|read|INBOX|', folderId: 'f-inbox' });
    expect(h.queue.move).toHaveBeenCalledWith('Spam', 42, 'INBOX', 'e1', FILES); // CHANGED: + the row's id (re-filed before the move; how the queue knows the message)
    expect(h.calls).toContain('removeSpammer spammer@evil.example');
    expect(h.calls).toContain('verdict e1 ham');
    expect(h.reports).toEqual([{ domain: 'evil.example', ip: '5.6.7.8', verdict: 'ham' }]);
  });

  // "Not spam" on a message that is NOT in the spam folder (the filter only
  // tagged it, or it sits in Archive) must not drag it into INBOX.
  it('only drops the tag and stores the verdict when the message is not in a spam folder', async () => {
    const h = harness(email({ folderId: 'f-arch', tags: '|Archive|spam|' }));
    const out = await applyUserSpamVerdict(h.deps, 'e1', 'ham');
    expect(out.moved).toBe(false);
    expect(h.storage.updateEmail).toHaveBeenCalledWith('e1', { tags: '|Archive|', folderId: 'f-arch' });
    expect(h.queue.move).not.toHaveBeenCalled();
    expect(h.calls).toContain('verdict e1 ham');
  });

  it('writes nothing to the row when neither tags nor folder change, but still stores the verdict', async () => {
    const h = harness(email({ folderId: 'f-inbox', tags: '|INBOX|' }));
    await applyUserSpamVerdict(h.deps, 'e1', 'ham');
    expect(h.storage.updateEmail).not.toHaveBeenCalled();
    expect(h.calls).toContain('verdict e1 ham');
  });
});

describe('applyUserSpamVerdict — edges', () => {
  it('fails cleanly for an unknown message', async () => {
    const h = harness(null);
    expect(await applyUserSpamVerdict(h.deps, 'nope', 'spam')).toEqual({ success: false, error: 'Email not found', gone: true, moved: false });
    expect(h.calls).toEqual([]);
  });

  it('queues no server op without a uid or a queue, and survives a spammer-list or verdict failure', async () => {
    const h = harness(email({ uid: 0 }));
    expect((await applyUserSpamVerdict({ ...h.deps, queue: null }, 'e1', 'spam')).success).toBe(true);
    expect(h.queue.moveToSpam).not.toHaveBeenCalled();
    const failing = harness(email());
    (failing.storage.addSpammer as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('db locked'));
    (failing.storage.setSpamUserVerdict as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('db locked'));
    expect((await applyUserSpamVerdict(failing.deps, 'e1', 'spam')).success).toBe(true);
  });

  it('senderDomainOf reads the domain or nothing', () => {
    expect(senderDomainOf('A@Mail.Example')).toBe('mail.example');
    expect(senderDomainOf('nope')).toBeNull();
    expect(senderDomainOf('a@localhost')).toBeNull();
    expect(senderDomainOf(null)).toBeNull();
  });

  it('"not spam" on a message whose folder the account no longer lists changes tags only, and reports a null address', async () => {
    const h = harness(email({ folderId: 'f-gone', tags: '|spam|', originIp: undefined }));
    const out = await applyUserSpamVerdict(h.deps, 'e1', 'ham');
    expect(out.moved).toBe(false);
    expect(h.storage.updateEmail).toHaveBeenCalledWith('e1', { tags: '||', folderId: 'f-gone' });
    expect(h.reports).toEqual([{ domain: 'evil.example', ip: null, verdict: 'ham' }]);
  });
});

describe('applyUserSpamVerdict — remaining branches', () => {
  const PLAIN_INBOX = folder('f-inbox', 'INBOX', null); // no \\Inbox special-use: found by path

  it('finds INBOX by path when no folder carries the special-use, and reports through no channel when none is wired', async () => {
    const h = harness(email({ folderId: 'f-spam', tags: '|spam|Spam|', fromName: null }), [PLAIN_INBOX, SPAM]);
    const out = await applyUserSpamVerdict({ storage: h.storage, queue: h.queue, ownAddresses: h.deps.ownAddresses }, 'e1', 'ham');
    expect(out.moved).toBe(true);
    expect(h.queue.move).toHaveBeenCalledWith('Spam', 42, 'INBOX', 'e1', FILES); // CHANGED: + the row's id (re-filed before the move; how the queue knows the message)
    expect(h.reports).toEqual([]);
  });

  it('with no inbox at all, "not spam" on a spam-folder message drops the tag and stores the verdict but moves nothing', async () => {
    const h = harness(email({ folderId: 'f-spam', tags: '|spam|Spam|' }), [SPAM]);
    const out = await applyUserSpamVerdict(h.deps, 'e1', 'ham');
    expect(out.moved).toBe(false);
    expect(h.storage.updateEmail).toHaveBeenCalledWith('e1', { tags: '|Spam|', folderId: 'f-spam' });
    expect(h.queue.move).not.toHaveBeenCalled();
  });

  it('copes with empty tags and a folder the account no longer lists', async () => {
    const h = harness(email({ tags: '', folderId: 'f-gone' }));
    const out = await applyUserSpamVerdict(h.deps, 'e1', 'spam');
    expect(out).toMatchObject({ success: true, moved: true });
    expect(h.storage.updateEmail).toHaveBeenCalledWith('e1', { tags: '|spam|Spam|', folderId: 'f-spam' });
    // No source folder is known, so no server op can name the message.
    expect(h.queue.moveToSpam).not.toHaveBeenCalled();
    expect(h.calls).toContain('addSpammer spammer@evil.example');
  });

  it('survives a recount failure and a failing server op', async () => {
    const h = harness(email());
    (h.storage.recalculateFolderCounts as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('busy'));
    h.queue.moveToSpam.mockImplementation(queueAnswers(() => { throw new Error('NO refused'); }));
    const out = await applyUserSpamVerdict(h.deps, 'e1', 'spam');
    await new Promise((r) => setTimeout(r, 0));
    expect(out.success).toBe(true);
  });
});

describe('applyUserSpamVerdict — spammer list details', () => {
  it('blocks a sender that has no display name, and does nothing to the list for a message with no sender', async () => {
    const named = harness(email({ fromName: null }));
    await applyUserSpamVerdict(named.deps, 'e1', 'spam');
    expect(named.storage.addSpammer).toHaveBeenCalledWith({ email: 'spammer@evil.example', name: undefined, reason: 'Marked as spam by user' });
    const anonymous = harness(email({ fromAddress: '' }));
    await applyUserSpamVerdict(anonymous.deps, 'e1', 'spam');
    expect(anonymous.storage.addSpammer).not.toHaveBeenCalled();
    expect(anonymous.reports).toEqual([{ domain: null, ip: '5.6.7.8', verdict: 'spam' }]);
  });
});

describe('applyUserSpamVerdict — what reaches the log', () => {
  // Breaks: "spammer list not updated for <sender>: <error>" — the reported
  // sender's address (which the release redaction misses when it is not
  // plain ASCII) and the store's error text. The line stays, naming the
  // message, the verdict and the kind of failure; the verdict still applies.
  it.each(['spam', 'ham'] as const)('logs a failed spammer-list update (%s) without the sender', async (verdict) => {
    const SENTINEL = 'sentinel-spammer';
    for (const address of [`${SENTINEL}@evil.example`, `${SENTINEL}-jos\u00e9@b\u00fccher.example`, `${SENTINEL}@localhost`]) {
      const h = harness(email({ fromAddress: address, fromName: `${SENTINEL} Name` }));
      const failure = Object.assign(new Error(`UNIQUE constraint failed: ${address}`), { code: 'SQLITE_CONSTRAINT' });
      (h.storage.addSpammer as ReturnType<typeof vi.fn>).mockRejectedValue(failure);
      (h.storage.removeSpammer as ReturnType<typeof vi.fn>).mockRejectedValue(failure);
      const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
      try {
        expect(await applyUserSpamVerdict(h.deps, 'e1', verdict)).toMatchObject({ success: true });
        expect(h.calls).toContain(`verdict e1 ${verdict}`);
        expect(logs.containing(SENTINEL)).toEqual([]);
        expect(logs.containing(`[SpamVerdict] spammer list not updated for e1 (${verdict}): SQLITE_CONSTRAINT`)).toHaveLength(1);
      } finally {
        logs.stop();
      }
    }
  });
});

describe('applyUserSpamVerdict — failures of the verdict store and the server move', () => {
  // Breaks: the stored-verdict failure or the IMAP move's failure is logged with
  // the error itself, whose message can quote the server's reply or the mail
  // (the subject in a refused COPY, the sender). Its class and code instead.
  it('logs them by class and code, without the error text', async () => {
    const SENTINEL = 'sentinel-server-reply';
    const h = harness(email());
    (h.storage.setSpamUserVerdict as ReturnType<typeof vi.fn>).mockRejectedValue(new Error(`${SENTINEL} store`));
    h.queue.moveToSpam.mockImplementation(queueAnswers(() => { throw Object.assign(new Error(`NO [TRYCREATE] ${SENTINEL}`), { code: 'TRYCREATE' }); }));
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      expect(await applyUserSpamVerdict(h.deps, 'e1', 'spam')).toMatchObject({ success: true });
      await new Promise((resolve) => setImmediate(resolve));

      expect(logs.containing(SENTINEL)).toEqual([]);
      expect(logs.containing('could not store the verdict for e1')).toHaveLength(1);
      expect(logs.containing('The mail server did not take a change')).toEqual([expect.stringContaining('TRYCREATE')]);
    } finally {
      logs.stop();
    }
  });
});

describe('trust — "I trust this sender" and its undoing', () => {
  // Regression: reporting a sender you had trusted is a change of mind. If
  // the trust stayed, their next message would bypass the filter again —
  // straight after the user said it was spam.
  it('Report spam withdraws trust in the sender', async () => {
    const h = harness(email({ fromAddress: 'alerts@axis.bank.in' }));
    await applyUserSpamVerdict(h.deps, 'e1', 'spam');
    expect(h.calls).toContain('untrust alerts@axis.bank.in');
  });

  // ...and Not spam does NOT create trust by itself: clearing one message is
  // not vouching for everything the sender will ever send.
  it('Not spam leaves the trusted list alone', async () => {
    const h = harness(email({ folderId: 'f-spam', tags: '|spam|Spam|' }));
    await applyUserSpamVerdict(h.deps, 'e1', 'ham');
    expect(h.calls.some((c) => c.startsWith('trust ') || c.startsWith('untrust '))).toBe(false);
  });

  // Trusting someone you once reported must take them off the spammer list,
  // or `known-spammer` (5 points) would keep scoring their mail as spam and
  // the stored trust would be fighting the user's own old report.
  it('trustSender records the address and takes it off the spammer list', async () => {
    const h = harness(email());
    await trustSender(h.storage, 'alerts@axis.bank.in');
    expect(h.calls).toEqual(['trust alerts@axis.bank.in', 'removeSpammer alerts@axis.bank.in']);
  });

  it('trustSender refuses a blank address instead of storing one', async () => {
    const h = harness(email());
    await expect(trustSender(h.storage, '  ')).rejects.toThrow(/No sender address/);
    expect(h.calls).toEqual([]);
  });

  // A storage failure surfaces to the caller (the IPC reports it to the
  // banner), rather than claiming a trust that was never stored.
  it('trustSender surfaces a storage failure', async () => {
    const h = harness(email());
    (h.storage.trustSender as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('db busy'));
    await expect(trustSender(h.storage, 'alerts@axis.bank.in')).rejects.toThrow('db busy');
    expect(h.calls).not.toContain('removeSpammer alerts@axis.bank.in');
  });
});


// The Inbox Agent's Undo of a verdict. A regression here is an Undo that
// leaves mail in Spam, loses a verdict the message had, leaves the sender
// listed (their mail keeps going to Spam), or moves only the local copy.
describe('revertUserSpamVerdict', () => {
  const before = { emailId: 'e1', tags: '|INBOX|', folderId: 'f-inbox', verdict: null };

  it('moves the message back, drops only the verdict\'s tag, restores the verdict and the sender lists, and queues the server move', async () => {
    const h = harness(email({ folderId: 'f-spam', tags: '|spam|Spam|read|', uid: 77 }));
    const out = await revertUserSpamVerdict(h.deps, { ...before, sender: { address: 'spammer@evil.example', spammer: false, trusted: true } });
    expect(out).toMatchObject({ success: true, moved: true });
    // read stays: a flag changed since the verdict is the user's.
    expect(h.storage.updateEmail).toHaveBeenCalledWith('e1', { tags: '|read|INBOX|', folderId: 'f-inbox' });
    expect(h.calls).toEqual(expect.arrayContaining(['verdict e1 null', 'removeSpammer spammer@evil.example', 'trust spammer@evil.example', 'recount']));
    expect(h.queue.move).toHaveBeenCalledWith('Spam', 77, 'INBOX', 'e1', FILES); // CHANGED: + the row's id (re-filed before the move; how the queue knows the message)
    // Undo is never reported anywhere.
    expect(h.reports).toEqual([]);
  });

  // Breaks: Undo of the Inbox Agent's report brings a snoozed mail back into the Inbox today, not on its day.
  it('gives a snoozed message its snooze back', async () => {
    const h = harness(email({ folderId: 'f-spam', tags: '|spam|Spam|read|', uid: 77 }));
    await revertUserSpamVerdict(h.deps, { ...before, tags: '|INBOX|snoozed|', snoozeUntil: 1_900_000_000 });
    expect(h.storage.updateEmail).toHaveBeenCalledWith('e1', {
      tags: '|read|INBOX|snoozed|', folderId: 'f-inbox', snoozeUntil: 1_900_000_000, snoozeOriginalTags: '|INBOX|',
    });
  });

  it('puts back a "not spam" verdict: spam tag, folder, earlier verdict and spammer listing', async () => {
    const h = harness(email({ folderId: 'f-inbox', tags: '|INBOX|', uid: 9 }));
    const out = await revertUserSpamVerdict(h.deps, { emailId: 'e1', tags: '|spam|Spam|', folderId: 'f-spam', verdict: 'spam',
      sender: { address: 'spammer@evil.example', spammer: true, trusted: false } });
    expect(out.success).toBe(true);
    expect(h.storage.updateEmail).toHaveBeenCalledWith('e1', { tags: '|spam|Spam|', folderId: 'f-spam' });
    expect(h.calls).toEqual(expect.arrayContaining(['verdict e1 spam', 'addSpammer spammer@evil.example', 'untrust spammer@evil.example']));
    expect(h.queue.move).toHaveBeenCalledWith('INBOX', 9, 'Spam', 'e1', FILES); // CHANGED: + the row's id (re-filed before the move; how the queue knows the message)
  });

  it('restores a verdict on mail that never moved (no spam folder) without a server move or a sender change when none was given', async () => {
    const h = harness(email({ folderId: 'f-inbox', tags: '|INBOX|spam|' }), [INBOX, ARCHIVE]);
    const out = await revertUserSpamVerdict(h.deps, { ...before, verdict: 'ham' });
    expect(out).toMatchObject({ success: true, moved: false });
    expect(h.storage.updateEmail).toHaveBeenCalledWith('e1', { tags: '|INBOX|', folderId: 'f-inbox' });
    expect(h.calls).toContain('verdict e1 ham');
    expect(h.calls.some(call => /Spammer|trust/.test(call))).toBe(false);
    expect(h.queue.move).not.toHaveBeenCalled();
  });

  // Breaks: an Undo right after the verdict moves only the local copy, and the next sync puts the mail back in Spam.
  it('refuses to move a message whose new server UID sync has not reported yet', async () => {
    const h = harness(email({ folderId: 'f-spam', tags: '|spam|Spam|', uid: 0 }));
    expect(await revertUserSpamVerdict(h.deps, before)).toEqual({ success: false, error: 'Not synced yet', moved: false });
    expect(h.storage.updateEmail).not.toHaveBeenCalled();
    // Offline with no queue at all, the local move is all there is, as for the verdict itself.
    const offline = harness(email({ folderId: 'f-spam', tags: '|spam|Spam|', uid: 0 }));
    expect((await revertUserSpamVerdict({ ...offline.deps, queue: null }, before)).success).toBe(true);
  });

  it('fails cleanly for a message or folder that is gone, and survives a failing recount, sender list or server move', async () => {
    expect(await revertUserSpamVerdict(harness(null).deps, before)).toMatchObject({ success: false, error: 'Email not found' });
    expect(await revertUserSpamVerdict(harness(email()).deps, { ...before, folderId: 'f-gone' })).toMatchObject({ success: false, error: 'Its folder no longer exists' });
    const h = harness(email({ folderId: 'f-spam', tags: '|spam|Spam|', uid: 5 }));
    vi.mocked(h.storage.recalculateFolderCounts).mockRejectedValue(new Error('busy'));
    vi.mocked(h.storage.removeSpammer).mockRejectedValue(new Error('locked'));
    h.queue.move.mockImplementation(queueAnswers(() => { throw new Error('NO refused'); }));
    const out = await revertUserSpamVerdict(h.deps, { ...before, sender: { address: 'a@b.example', spammer: false, trusted: false } });
    expect(out.success).toBe(true);
    await Promise.resolve();
  });
});
