import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// CASA 6.2.1: the spam:* and images:* handlers answer a failure with a fixed
// sentence per channel, never the caught error's message. Changed
// deliberately: they used to return `(error as Error).message` (or
// `String(error)`), which for a storage failure names the database file (the
// OS user) and for an account lookup could name the account — an address.
// images:allowSender also used to LOG that message. What breaks if this file
// fails: that text reaches the Security page or the reading pane again, a
// channel loses its sentence, or the failure leaves no (or two) lines in
// app.log, or one that names the account.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  storage: {} as Record<string, unknown>,
  reputationFails: false,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) },
}));
vi.mock('../../../../electron/services/account-target', () => ({
  requireNamedOrActiveStorage: async () => h.storage,
  resolveNamedOrActiveAccountTarget: async () => ({ storage: h.storage, syncEngine: null, accountId: 'acct-1' }),
}));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  resolveAccountIdentity: () => ({ email: 'me@example.test', name: '', aliases: [] }),
  readOwnAddresses: () => new Set(['me@example.test']),
}));
vi.mock('../../../../electron/services/reputation-service', () => ({ reportSenderVerdict: vi.fn() }));
vi.mock('../../../../electron/services/spam-reputation-service', () => ({
  getSpamReputationState: () => { if (h.reputationFails) throw Object.assign(new Error(SENTINEL), { code: 'SQLITE_ERROR' }); return { running: false }; },
  kickSpamReputation: () => { if (h.reputationFails) throw Object.assign(new Error(SENTINEL), { code: 'SQLITE_ERROR' }); },
}));
vi.mock('../../../../electron/services/spam-verdict-actions', () => ({
  applyUserSpamVerdict: async () => { throw Object.assign(new Error(SENTINEL), { code: 'SQLITE_ERROR' }); },
  trustSender: async () => { throw Object.assign(new Error(SENTINEL), { code: 'SQLITE_ERROR' }); },
}));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerImageTrustHandlers } from '../../../../electron/ipc/image-trust-handlers';
import { registerSpamHandlers } from '../../../../electron/ipc/spam-handlers';

// vi.mock factories run before this line is evaluated, but only call SENTINEL
// lazily (inside the functions), after it exists.
const SENTINEL = 'SQLITE_ERROR: constraint failed for acct-sentinel-example-org in /Users/sentinel/Library/sarvinbox-1.db';
const broken = () => { throw Object.assign(new Error(SENTINEL), { code: 'SQLITE_ERROR' }); };

/** A database whose every trust method fails like a broken one. */
const brokenStorage = {
  getSpamJudgedEmails: broken,
  getFolders: async () => broken(),
  getTrustedSenders: async () => broken(),
  untrustSender: async () => broken(),
  allowSenderImages: async () => broken(),
  disallowSenderImages: async () => broken(),
  getImageAllowedSenders: async () => broken(),
  getEmailedAddresses: async () => broken(),
};

const invoke = (channel: string, ...args: unknown[]) =>
  h.handlers.get(channel)!({}, ...args) as Promise<Record<string, unknown>>;

let logs: CapturedLogs;
beforeEach(() => {
  h.handlers.clear();
  h.storage = brokenStorage;
  h.reputationFails = true;
  registerSpamHandlers();
  registerImageTrustHandlers();
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => logs.stop());

describe('spam:* and images:* — a failure answers a fixed sentence, never the error text', () => {
  it.each([
    ['spam:getReputationState', [], 'Could not load the spam filter status.'],
    ['spam:kickReputation', [], 'Could not start the spam check.'],
    ['spam:listJudged', [50], 'Could not load the emails the spam filter checked.'],
    ['spam:setUserVerdict', ['e1', 'spam', 'acct-sentinel-example-org'], 'Could not save your spam verdict for this email.'],
    ['spam:trustSender', ['boss@example.test', 'acct-sentinel-example-org'], 'Could not trust this sender.'],
    ['spam:listTrustedSenders', [], 'Could not load your trusted senders.'],
    ['spam:untrustSender', ['boss@example.test'], 'Could not remove this trusted sender.'],
    ['images:allowSender', ['boss@example.test', 'acct-sentinel-example-org'], 'Could not remember to load images from this sender.'],
    ['images:getAllowedSenders', [], 'Could not load the senders whose images you allowed.'],
    ['images:disallowSender', ['boss@example.test'], 'Could not stop loading images from this sender.'],
    ['images:getEmailedAddresses', [], 'Could not load the people you have emailed.'],
  ] as const)('%s answers its own sentence and logs one line without the message', async (channel, args, sentence) => {
    const answer = await invoke(channel, ...args);

    expect(answer).toEqual({ success: false, error: sentence });
    expect(JSON.stringify(answer)).not.toContain('sentinel');
    expect(logs.lines).toHaveLength(1);
    expect(logs.lines[0]).toContain(`[IPC] ${channel}`);
    expect(logs.lines[0]).toContain("code: 'SQLITE_ERROR'");
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // A rejection that is not an Error (a string) is answered and logged the
  // same way: `String(error)` used to be the answer.
  it('answers a non-Error rejection with the sentence too', async () => {
    h.storage = { ...brokenStorage, getTrustedSenders: async () => { throw 'sentinel string rejection'; } };
    const answer = await invoke('spam:listTrustedSenders');
    expect(answer).toEqual({ success: false, error: 'Could not load your trusted senders.' });
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // Success answers are untouched by the conversion.
  it('answers success as before', async () => {
    h.reputationFails = false;
    expect(await invoke('spam:getReputationState')).toEqual({ success: true, data: { running: false } });
  });

  // Breaks: the Spam page counts mail that is only marked as "filed as spam", so nobody looks
  // for the phishing that still stands in the Inbox; or it counts deleted spam as standing
  // there, and offers to take it out of Trash. The folder decides, whatever its name.
  it('says of each judged email where it is', async () => {
    const row = (id: string, folderPath: string, also = '') => ({ id, folderPath, tags: `|${folderPath}|${also}spam|` });
    h.storage = {
      ...brokenStorage,
      getFolders: async () => [
        { id: 'i', path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' },
        { id: 'j', path: 'Correo no deseado', name: 'Correo no deseado', specialUse: '\\Junk' },
        { id: 't', path: 'Papelera', name: 'Papelera', specialUse: '\\Trash' },
        { id: 'm', path: '[Gmail]/All Mail', name: 'All Mail', specialUse: '\\All' },
      ],
      getSpamJudgedEmails: () => [
        row('a', 'INBOX'), row('b', 'Correo no deseado'), row('c', 'Papelera'), row('d', '[Gmail]/All Mail', 'INBOX|'), row('e', '[Gmail]/All Mail'),
      ],
    };
    const judged = (await invoke('spam:listJudged', 50)).data as Array<{ id: string; place: string }>;
    expect(judged.map((r) => [r.id, r.place]))
      .toEqual([['a', 'inbox'], ['b', 'spam'], ['c', 'elsewhere'], ['d', 'inbox'], ['e', 'elsewhere']]);
    expect(judged[0]).toMatchObject(row('a', 'INBOX'));
  });
});
