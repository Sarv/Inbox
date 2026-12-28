import * as core from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';

// What breaks if this file fails: a message being written is lost when the app
// quits, comes back in the wrong shape, or its text reaches the log.

const h = vi.hoisted(() => ({ protects: true, opens: true }));

vi.mock('electron', () => ({
  app: { getPath: () => '/nowhere', getName: () => 'Sarv Inbox Test', isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: () => h.protects,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (text: string) => Buffer.from(`${process.platform === 'linux' ? 'v11' : ''}${Buffer.from(text, 'utf8').toString('hex')}`, 'utf8'),
    decryptString: (sealed: Buffer) => {
      if (!h.opens) throw new Error('refused SENTINEL');
      return Buffer.from(sealed.toString('utf8').replace(/^v11/, ''), 'hex').toString('utf8');
    },
  },
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));

const db = await import('../../../../electron/services/__testing__/fake-core-db');
/** The service as the next start of the app finds it: nothing in memory. */
const restarted = async () => { vi.resetModules(); return import('../../../../electron/services/compose-journal'); };
let journal: Awaited<ReturnType<typeof restarted>>;

const message = (over: Record<string, unknown> = {}) => ({
  composeId: 'c-1', rev: 1, mode: 'new', to: 'client@example.test', cc: '', bcc: 'boss@example.test', subject: 'Offer SENTINEL',
  htmlBody: '<p>Dear <strong>client</strong> SENTINEL</p>', attachments: [{ filename: 'offer.pdf', size: 12 }], accountId: 'acct-1', ...over,
});
const stored = () => db.state.blobs.get('compose-journal')?.toString('utf8') ?? '';
const ids = (from = journal) => from.listUnsentMessages().map((entry) => entry.composeId);

beforeEach(async () => {
  db.resetFakeCoreDb();
  Object.assign(h, { protects: true, opens: true });
  journal = await restarted();
});
afterEach(() => vi.useRealTimers());

describe('a message being written', () => {
  // Breaks (lifecycle-1): text, people or subject are gone after a quit.
  it('is there after a restart, exactly as it was, and stays until it is told to go', async () => {
    const full = message({
      inline: true, mode: 'reply', from: 'sales@example.test', sourceEmailId: 'e-1', threadId: 't-1', draftMessageId: '<d@x.test>',
      readReceipt: true, followUp: { afterSeconds: 3600 },
    });
    journal.keepUnsentMessage(full);
    const next = await restarted();
    expect(next.listUnsentMessages()).toEqual([{ composeId: 'c-1', mode: 'reply', accountId: 'acct-1', savedAt: expect.any(Number), encrypted: false, subject: 'Offer SENTINEL', to: 'client@example.test' }]);
    expect(next.openUnsentMessage('c-1')).toEqual(full);
    expect(ids(next)).toEqual(['c-1']);
  });

  // THE regression of WX-3: a message that was to be signed came back after a crash
  // without it, and went out unsigned. "Never decided" is kept as just that: the
  // settings say then.
  it.each([[true, true], [false, false], [undefined, undefined], ['yes', undefined]])('says whether it was to be signed (%s)', async (sign, kept) => {
    journal.keepUnsentMessage(message({ sign }));
    expect((await restarted()).openUnsentMessage('c-1').sign).toBe(kept);
  });

  // Breaks: file contents, or anything else a window sends, are written to the database.
  it('keeps the names of its files and nothing it does not know', () => {
    journal.keepUnsentMessage(message({ attachments: [{ filename: 'a.pdf', size: 3, content: 'QkFTRTY0' }, null], surprise: 'x', followUp: { at: 'soon' } }));
    expect(stored()).not.toMatch(/QkFTRTY0|surprise|soon/);
    expect(journal.openUnsentMessage('c-1').attachments).toEqual([{ filename: 'a.pdf', size: 3 }, { filename: '', size: 0 }]);
  });

  // Breaks: a draft save that started before the last words were typed takes those words with it.
  it('stays when it is newer than the draft that was saved, and goes when it is not', () => {
    journal.keepUnsentMessage(message({ rev: 5 }));
    journal.forgetUnsentMessage('c-1', 4);
    expect(ids()).toEqual(['c-1']);
    journal.forgetUnsentMessage('c-1', 5);
    expect(ids()).toEqual([]);
    // Again (a retried send): nothing to do, nothing thrown.
    expect(() => journal.forgetUnsentMessage('c-1')).not.toThrow();
  });

  // Breaks: two messages at once, or two accounts, overwrite or drop each other.
  it('is one of several, newest first, and a removed account takes only its own', () => {
    vi.useFakeTimers({ now: 1_000 });
    journal.keepUnsentMessage(message({ composeId: 'a' }));
    vi.setSystemTime(2_000);
    journal.keepUnsentMessage(message({ composeId: 'b', accountId: 'acct-2' }));
    vi.setSystemTime(3_000);
    journal.keepUnsentMessage(message({ composeId: 'c' }));
    expect(ids()).toEqual(['c', 'b', 'a']);
    journal.forgetUnsentMessagesOf('acct-1');
    expect(ids()).toEqual(['b']);
    const writes = vi.spyOn(db, 'writeBlob');
    journal.forgetUnsentMessagesOf('acct-1');
    expect(writes).not.toHaveBeenCalled();
  });

  // Breaks: a broken request is stored as a message nobody can open.
  it.each([
    ['no id', message({ composeId: '' })], ['a huge id', message({ composeId: 'x'.repeat(200) })], ['no revision', message({ rev: undefined })],
    ['an unknown kind', message({ mode: 'fax' })], ['nothing at all', undefined],
  ])('is refused with %s', (_what, value) => {
    expect(() => journal.keepUnsentMessage(value)).toThrow('Not an unsent message');
    expect(stored()).toBe('');
  });

  // Breaks: one enormous message ends the main process as it is turned into JSON.
  it('is refused with a sentence when it is too long, leaving the others', () => {
    journal.keepUnsentMessage(message({ composeId: 'small' }));
    expect(() => journal.keepUnsentMessage(message({ htmlBody: 'x'.repeat(4_000_001) }))).toThrow(journal.JOURNAL_TOO_LARGE_MESSAGE);
    expect(ids()).toEqual(['small']);
  });

  // Breaks: the window is told a message was opened that is not there any more.
  it('that is gone says so', () => {
    expect(() => journal.openUnsentMessage('nope')).toThrow(journal.JOURNAL_ENTRY_GONE_MESSAGE);
  });
});

describe('the store', () => {
  // Breaks: a database that could not be read once reads as "nothing unsent",
  // and the next word typed overwrites every message kept in it.
  it('that cannot be read is neither empty nor written over, and is asked again', async () => {
    journal.keepUnsentMessage(message({ composeId: 'before' }));
    const next = await restarted();
    db.state.fail.add('blob-read');
    expect(() => next.listUnsentMessages()).toThrow();
    expect(() => next.keepUnsentMessage(message())).toThrow();
    db.state.fail.clear();
    expect(ids(next)).toEqual(['before']);
  });

  // Breaks: a message the disk refused is believed to be kept, so nobody asks before closing.
  it('that refuses a write keeps saying what it really holds', () => {
    journal.keepUnsentMessage(message({ rev: 1 }));
    db.state.failBlobWrite = true;
    expect(() => journal.keepUnsentMessage(message({ rev: 2, subject: 'newer' }))).toThrow();
    db.state.failBlobWrite = false;
    expect(journal.openUnsentMessage('c-1')).toMatchObject({ rev: 1, subject: 'Offer SENTINEL' });
  });

  // Breaks: a damaged journal stops every later message from being kept, or is thrown away.
  it.each([['not JSON', '{"entries":[SENTINEL'], ['no list', '{"entries":7}']])('that holds %s is put aside and starts again', async (_what, damaged) => {
    db.state.blobs.set('compose-journal', Buffer.from(damaged));
    const logs = captureLogs(core);
    try {
      expect(ids()).toEqual([]);
      journal.keepUnsentMessage(message());
      expect(ids(await restarted())).toEqual(['c-1']);
      expect(db.state.blobs.get('compose-journal-unreadable')?.toString()).toBe(damaged);
      expect(logs.lines.join('\n')).toContain('kept aside');
      expect(logs.lines.join('\n')).not.toContain('SENTINEL');
    } finally {
      logs.stop();
    }
  });
});

describe('a message that will go out encrypted', () => {
  // Breaks: the text the user wants encrypted lies readable in the database, or its subject shows in the list.
  it('is sealed, says nothing of itself, and opens whole', async () => {
    journal.keepUnsentMessage(message({ encrypt: true }));
    expect(stored()).not.toMatch(/SENTINEL|client@|offer\.pdf/);
    const next = await restarted();
    expect(next.listUnsentMessages()).toEqual([{ composeId: 'c-1', mode: 'new', accountId: 'acct-1', savedAt: expect.any(Number), encrypted: true }]);
    expect(next.openUnsentMessage('c-1')).toMatchObject({ encrypt: true, subject: 'Offer SENTINEL', bcc: 'boss@example.test' });
  });

  // Breaks: on a computer without a key store it is kept in the clear, or the
  // copy from before encryption was turned on stays behind.
  it('is not kept at all where it cannot be sealed, and neither is its older plain copy', () => {
    journal.keepUnsentMessage(message({ composeId: 'other' }));
    journal.keepUnsentMessage(message());
    h.protects = false;
    expect(() => journal.keepUnsentMessage(message({ rev: 2, encrypt: true }))).toThrow(expect.objectContaining({ code: 'SECURE_STORAGE_UNAVAILABLE' }));
    expect(ids()).toEqual(['other']);
    expect(() => journal.keepUnsentMessage(message({ composeId: 'never', encrypt: true }))).toThrow();
  });

  // Breaks: a locked keychain throws the message away, or its refusal is quoted.
  it('waits for a key store that does not open it, and says what to do', () => {
    journal.keepUnsentMessage(message({ encrypt: true }));
    h.opens = false;
    const logs = captureLogs(core);
    try {
      expect(() => journal.openUnsentMessage('c-1')).toThrow(journal.JOURNAL_LOCKED_MESSAGE);
      expect(logs.lines.join('\n')).not.toContain('SENTINEL');
    } finally {
      logs.stop();
    }
    h.opens = true;
    expect(journal.openUnsentMessage('c-1').subject).toBe('Offer SENTINEL');
  });
});

// Breaks (CASA): what the user writes, or to whom, reaches app.log.
it('nothing of a message is ever logged', () => {
  const logs = captureLogs(core);
  try {
    journal.keepUnsentMessage(message());
    journal.keepUnsentMessage(message({ composeId: 'c-2', encrypt: true }));
    journal.openUnsentMessage('c-2');
    journal.listUnsentMessages();
    journal.forgetUnsentMessage('c-1');
    expect(logs.lines.join('\n')).not.toMatch(/SENTINEL|example\.test|offer\.pdf/);
  } finally {
    logs.stop();
  }
});
