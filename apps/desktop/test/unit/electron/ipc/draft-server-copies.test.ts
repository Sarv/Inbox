// Which drafts are deleted when an answer goes out, and what the mail server
// holds of a draft that was saved while it was away. The real draft handlers,
// upload, account databases and operation queue, with a fake server. Each test
// says what the user loses when it fails.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ accounts: new Map<string, any>(), userData: '', sent: [] as Array<[string, any]> }));
vi.mock('electron', () => ({ ipcMain: { handle: () => {} }, dialog: {}, shell: {}, app: { getPath: () => h.userData } }));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => h.accounts.get('a').storage,
  getStorageFor: (id: string) => h.accounts.get(id)?.storage ?? null,
  getSyncEngine: () => null,
  getSyncEngineFor: () => null,
  getMainWindow: () => null,
  getCurrentAccountId: () => 'a',
  getAllAccountIds: () => [...h.accounts.keys()],
  getAllAccountRuntimes: () => [...h.accounts].map(([id, a]) => [id, { storage: a.storage, syncEngine: a.engine() }]),
  sendToWindow: (channel: string, data: unknown) => h.sent.push([channel, data]),
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn(async () => null) }));
vi.mock('../../../../electron/services/account-target', () => {
  const resolveNamedOrActiveAccountTarget = async (id?: string | null) => {
    const a = h.accounts.get(id || 'a');
    if (!a) throw Object.assign(new Error('This account is not available right now.'), { code: 'ACCOUNT_UNAVAILABLE' });
    return { storage: a.storage, syncEngine: a.engine(), accountId: id || 'a' };
  };
  return { resolveNamedOrActiveAccountTarget, requireTargetAccountId: (id?: string) => id ?? 'a', requireAccountStorage: async (id: string) => (await resolveNamedOrActiveAccountTarget(id)).storage };
});
vi.mock('../../../../electron/services/db-key-store', () => ({ getDbEncryptionKey: () => 'k'.repeat(64) }));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { recordAgentDraft } from '../../../helpers/agent-drafts';
import { openMailActionAccount, type MailActionAccount } from '../../../helpers/mail-action-harness';

const DRAFTS = 'INBOX.Drafts';
type Handlers = typeof import('../../../../electron/ipc/draft-handlers');
type Upload = import('../../../../electron/services/waiting-draft-upload').WaitingDraftUpload;

interface Account extends Omit<MailActionAccount, 'engine'> { engine: () => any }

let dir: string;
let a: Account;
let logs: CapturedLogs;
let drafts: Handlers;
let upload: Upload;
let now: number;

/** An account whose engine can also save, find and delete drafts. */
async function openAccount(id: string): Promise<Account> {
  const account = await openMailActionAccount(dir, id);
  const opened: Account = {
    ...account,
    engine: () => {
      const engine = account.engine();
      return {
        ...engine,
        onSpareConnection: (work: (conn: unknown) => unknown) => work(account.server),
        deleteEmail: (path: string, uid: number, messageId?: string) => engine.operationQueue.delete(path, uid, messageId),
      };
    },
  };
  h.accounts.set(id, opened);
  return opened;
}

/** The app starts: nothing is left but the databases. */
async function start(): Promise<void> {
  vi.resetModules();
  drafts = await import('../../../../electron/ipc/draft-handlers');
  const { WaitingDraftUpload } = await import('../../../../electron/services/waiting-draft-upload');
  upload = new WaitingDraftUpload(() => now);
  for (const account of h.accounts.values()) account.restart();
}

/** Save a draft as a composer does: the new version first, then the older one is replaced by it. */
async function save(over: Record<string, unknown> = {}, replaces?: string): Promise<string> {
  const saved = await drafts.saveDraftToIMAP({ to: 'zed@test.example', subject: 'Plan', body: 'Words', accountEmail: 'asha@test.example', accountId: 'a', ...over });
  expect(saved.success).toBe(true);
  if (replaces) await drafts.deleteDraft({ messageId: replaces, accountId: 'a', replacedBy: saved.messageId });
  return saved.messageId!;
}
const here = (account: Account = a): string[] =>
  ((account.storage as any).db.prepare(`SELECT message_id AS id FROM emails WHERE folder_id = 'f-drafts' ORDER BY date, id`).all() as Array<{ id: string }>).map((row) => row.id);
const onServer = (account: Account = a): string[] => account.onServer(DRAFTS);
const sourceOf = (messageId: string): string => (a.server as any).folders.get(DRAFTS).messages.find((m: any) => m.messageId === messageId).body;
const uidHere = (messageId: string): number | null => (a.storage as any).db.prepare('SELECT uid FROM emails WHERE message_id = ?').get(messageId)?.uid;
const connect = async (): Promise<void> => { await a.connect(); await upload.look(); };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'draft-copies-'));
  Object.assign(h, { userData: dir, sent: [] });
  h.accounts.clear();
  now = 1_000_000;
  logs = captureLogs({ getLogLevel, setLogLevel, setLogSink });
  a = await openAccount('a');
  await start();
});
afterEach(async () => {
  vi.restoreAllMocks();
  logs.stop();
  for (const account of h.accounts.values()) await account.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('the drafts of a conversation, once an answer is out', () => {
  let mail: string;
  beforeEach(async () => {
    mail = await a.receive('INBOX', { threadId: 't' });
    await a.connect();
  });
  const saveAiDraft = async (): Promise<string> => {
    const messageId = await save({ threadId: 't', body: 'By the AI' });
    await recordAgentDraft(a.storage, 't', mail, messageId);
    return messageId;
  };

  // THE regression of W-1, WX-1 and AI87-1: a long answer saved for later was
  // deleted, here and on the server, because a short one was sent (from the box,
  // the popup, the Outbox, or by the AI itself).
  it('lose only what the AI wrote: one the user saved stays, here and on the server', async () => {
    const long = await save({ threadId: 't', body: 'Half an hour of work' });
    const ai = await saveAiDraft();
    await drafts.deleteDraftsForThread('a', 't');
    expect(here()).toEqual([long]);
    expect(onServer()).toEqual([long]);
    expect(h.sent.filter(([channel]) => channel === 'drafts:removed')).toEqual([['drafts:removed', { threadId: 't', messageIds: [ai] }]]);
  });

  // Breaks: as above, on the way the window cleans up after Send and Discard.
  it('lose what was sent, named by its Message-ID, and no other one of the user', async () => {
    const other = await save({ threadId: 't', body: 'Another one' });
    const sent = await save({ threadId: 't', body: 'This one goes out' });
    const ai = await saveAiDraft();
    expect(await drafts.deleteDraft({ messageId: sent, threadId: 't', accountId: 'a' })).toMatchObject({ success: true });
    expect(here()).toEqual([other]);
    expect(onServer()).toEqual([other]);
    expect(onServer()).not.toContain(ai);
  });

  // Breaks: an AI draft that the user went on writing is thrown away as the AI's.
  it('keep an AI draft that the user changed', async () => {
    const ai = await saveAiDraft();
    const changed = await save({ threadId: 't', body: 'Better words' }, ai);
    await drafts.deleteDraftsForThread('a', 't');
    expect(here()).toEqual([changed]);
    expect(onServer()).toEqual([changed]);
  });

  // Breaks: with the record of the AI unreadable, "whose is it?" is answered with
  // "the AI's", and the user's drafts go. Unreadable is not empty.
  it('all stay when it cannot be read what the AI wrote; the named one still goes', async () => {
    const kept = [await save({ threadId: 't' }), await saveAiDraft()];
    const named = await save({ threadId: 't' });
    const { agent } = a.storage.getRepositories();
    vi.spyOn(agent, 'agentDraftKeysForThread').mockImplementation(() => { throw new Error('unreadable'); });
    await drafts.deleteDraftsForThread('a', 't');
    expect(here()).toHaveLength(3);
    expect(await drafts.deleteDraft({ messageId: named, threadId: 't', accountId: 'a' })).toMatchObject({ success: true });
    expect(here().sort()).toEqual([...kept].sort());
    expect(onServer().sort()).toEqual([...kept].sort());
  });

  // Breaks: sent from the Outbox without a connection to Drafts, the AI's draft
  // comes back with the next sync and is offered again under the answered mail.
  it('are removed from the server later when it is away', async () => {
    const ai = await saveAiDraft();
    a.restart();
    await drafts.deleteDraftsForThread('a', 't');
    expect(here()).toEqual([]);
    expect(onServer()).toEqual([ai]);
    await start();
    await a.connect();
    expect(onServer()).toEqual([]);
  });

  // Breaks: the same conversation is in two accounts, and answering in one
  // deletes the drafts of the other.
  it('are those of the account it was sent from; one that is not open deletes nothing', async () => {
    const b = await openAccount('b');
    const inB = await b.receive('INBOX', { threadId: 't' });
    await b.connect();
    const saved = await drafts.saveDraftToIMAP({ to: 'x@test.example', threadId: 't', accountId: 'b', accountEmail: 'b@test.example' });
    await recordAgentDraft(b.storage, 't', inB, saved.messageId!);
    await saveAiDraft();
    await expect(drafts.deleteDraftsForThread('gone', 't')).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
    await drafts.deleteDraftsForThread('a', '');
    expect(here()).toHaveLength(1);
    await drafts.deleteDraftsForThread('a', 't');
    expect(here()).toEqual([]);
    expect(here(b)).toEqual([saved.messageId]);
    expect(onServer(b)).toEqual([saved.messageId]);
  });
});

describe('a draft that is saved again', () => {
  // Breaks: a second version beside the first, on the phone and in webmail.
  it('takes the older version off the server at once when both are there', async () => {
    await a.connect();
    const first = await save();
    const second = await save({ body: 'More words' }, first);
    expect(here()).toEqual([second]);
    expect(onServer()).toEqual([second]);
  });

  // THE regression of EX89-1: the older version was deleted on the server as soon
  // as the connection was back, and the newer one was never put there. On the
  // phone the draft was gone; with the computer lost, so was the text.
  it.each([['', false], [' and the app was closed in between', true]])('while the server is away: the older version stays there until the newer one is on it%s', async (_when, closed) => {
    await a.connect();
    const first = await save({ body: 'Paragraph one' });
    a.restart();
    const second = await save({ body: 'Paragraph one and two' }, first);
    expect(here()).toEqual([second]);
    expect(onServer()).toEqual([first]);
    if (closed) await start();
    // Connected, and everything that was waiting has run: the older one is not among it.
    await a.connect();
    expect(onServer()).toEqual([first]);
    await upload.look();
    expect(onServer()).toEqual([second]);
    expect(sourceOf(second)).toContain('Paragraph one and two');
    expect(here()).toEqual([second]);
  });

  // Breaks: every version written offline is looked for on the server once more,
  // which never had it: a listing of Drafts for each.
  it('and never was on the server: nothing waits there', async () => {
    const first = await save();
    await save({ body: 'Two' }, first);
    const { awaitedReplacements } = await import('../../../../electron/services/replaced-drafts');
    expect(awaitedReplacements((a.storage as any).db)).toEqual([]);
  });

  // Breaks: of three versions the oldest stays on the server for ever, or it goes
  // for a middle one that the server never sees.
  it('several times: the oldest waits for the newest', async () => {
    await a.connect();
    const first = await save();
    a.restart();
    const second = await save({ body: 'Two' }, first);
    const third = await save({ body: 'Three' }, second);
    await start();
    await connect();
    expect(onServer()).toEqual([third]);
    await upload.look();
    expect(onServer()).toEqual([third]);
  });

  // Breaks: the server refuses the new version (too large, over quota) and the
  // older one is deleted all the same.
  it('and refused by the server: the older version stays there, until it is taken', async () => {
    await a.connect();
    const first = await save();
    vi.spyOn(a.server, 'appendMessage').mockRejectedValueOnce(new Error('NO [OVERQUOTA]'));
    const second = await save({ body: 'Two' }, first);
    expect(onServer()).toEqual([first]);
    await upload.look();
    expect(onServer()).toEqual([second]);
  });

  // Breaks: Drafts was numbered anew meanwhile, and the noted number deletes
  // some other draft of the user.
  it('finds the older version by its Message-ID when Drafts was numbered anew', async () => {
    await a.connect();
    const first = await save();
    a.restart();
    const second = await save({ body: 'Two' }, first);
    const noted = a.server.uidsIn(DRAFTS)[0]!;
    a.server.bumpUidValidity(DRAFTS);
    const other = '<other@phone.example>';
    a.server.expungeOnServer(DRAFTS, noted);
    a.server.addMessage(DRAFTS, { messageId: other, uid: noted });
    a.server.addMessage(DRAFTS, { messageId: first });
    // A sync has read the new numbering here already.
    a.account.run("UPDATE folders SET uid_validity = ? WHERE id = 'f-drafts'", (a.server as any).folders.get(DRAFTS).uidValidity);
    await connect();
    expect(onServer().sort()).toEqual([other, second].sort());
  });

  // Breaks: thrown away while offline, a draft comes back from the server in its
  // older version.
  it('and then discarded: every version goes, also from the server', async () => {
    await a.connect();
    const first = await save();
    a.restart();
    const second = await save({ body: 'Two' }, first);
    await drafts.deleteDraft({ messageId: second, accountId: 'a' });
    expect(here()).toEqual([]);
    await start();
    await connect();
    expect(onServer()).toEqual([]);
    await upload.look();
    expect(onServer()).toEqual([]);
  });

  // Breaks: deleted in the Drafts list while offline, where a draft goes to the
  // Trash, it comes back from the server in its older version. Taken out of the
  // Trash again it is the newer one, and the server gets that.
  it('and then put in the Trash: the older version goes from the server too', async () => {
    await a.connect();
    const first = await save();
    a.restart();
    const second = await save({ body: 'Two' }, first);
    a.account.run("UPDATE emails SET folder_id = 'f-trash' WHERE message_id = ?", second);
    await connect();
    expect(onServer()).toEqual([]);
    a.account.run("UPDATE emails SET folder_id = 'f-drafts' WHERE message_id = ?", second);
    await upload.look();
    expect(onServer()).toEqual([second]);
    expect(sourceOf(second)).toContain('Two');
  });

  // Breaks: the older version is deleted for one that was saved nowhere, or whose
  // place could not be noted, and the draft is gone in both.
  it('stays in its older version when the newer one is nowhere, or that cannot be noted', async () => {
    await a.connect();
    const first = await save();
    expect(await drafts.deleteDraft({ messageId: first, accountId: 'a', replacedBy: '<never-saved@test.example>' })).toMatchObject({ success: true, imap: false, queued: 0 });
    expect(here()).toEqual([first]);
    a.restart();
    const second = (await drafts.saveDraftToIMAP({ to: 'z@test.example', accountEmail: 'asha@test.example', accountId: 'a' })).messageId!;
    a.account.run('CREATE TABLE local_replaced_drafts (wrong TEXT)');
    expect(await drafts.deleteDraft({ messageId: first, accountId: 'a', replacedBy: second })).toMatchObject({ success: false, error: 'Could not replace the draft.' });
    expect(here().sort()).toEqual([first, second].sort());
    expect(onServer()).toEqual([first]);
  });

  // Breaks: the newer version was deleted on another device after all, and the
  // note about the older one is kept for ever, or takes the draft from the server.
  it('forgets the older version when the newer one is gone', async () => {
    await a.connect();
    const first = await save();
    a.restart();
    const second = await save({ body: 'Two' }, first);
    a.account.run('DELETE FROM emails WHERE message_id = ?', second);
    await connect();
    expect(onServer()).toEqual([first]);
    expect((a.storage as any).db.prepare('SELECT COUNT(*) AS n FROM local_replaced_drafts').get()).toEqual({ n: 0 });
  });

  // Breaks: a server that refuses the delete keeps both versions for ever.
  it('is asked again later when the server does not delete the older version', async () => {
    await a.connect();
    const first = await save();
    a.restart();
    const second = await save({ body: 'Two' }, first);
    await a.connect();
    const refuse = vi.spyOn(a.server, 'deleteAndExpunge').mockRejectedValue(new Error('NO'));
    const engine = a.engine;
    a.engine = () => ({ ...engine(), deleteEmail: async () => { throw new Error('disk full'); } });
    await upload.look();
    expect(onServer()).toEqual([first, second]);
    refuse.mockRestore();
    await upload.look();
    expect(onServer()).toEqual([first, second]);
    now += 31_000;
    await upload.look();
    expect(onServer()).toEqual([second]);
  });
});

describe('a draft written while the server is away', () => {
  // THE regression of LV84-3: it was never uploaded, not even after the restart.
  // The account was then removed as if the draft were on the server.
  it('is put on the server once it is back, with its people, its formatting and its files', async () => {
    const draft = await save({
      to: 'Zed <zed@test.example>', cc: 'mia@test.example', subject: 'Offer', body: 'Our offer', htmlBody: '<p>Our <b>offer</b></p>', inReplyTo: '<asked@test.example>',
      attachments: [{ filename: 'offer.txt', content: Buffer.from('The offer').toString('base64') }],
    });
    expect(uidHere(draft)).toBe(0);
    await start();
    await connect();
    expect(onServer()).toEqual([draft]);
    const source = sourceOf(draft);
    expect(source).toMatch(/^To: Zed <zed@test\.example>/m);
    expect(source).toMatch(/^Cc: mia@test\.example/m);
    expect(source).toMatch(/^In-Reply-To: <asked@test\.example>/m);
    expect(source).toContain('<b>offer</b>');
    expect(source).toContain('filename=offer.txt');
    expect(source).toContain(Buffer.from('The offer').toString('base64'));
    expect(a.server.flagsOf(DRAFTS, a.server.uidsIn(DRAFTS)[0]!)).toEqual(['\\Draft', '\\Seen']);
    expect(uidHere(draft)).toBe(a.server.uidsIn(DRAFTS)[0]);
    // Once: the next looks have nothing to do.
    await upload.look();
    expect(onServer()).toEqual([draft]);
    expect(logs.lines.join('\n')).not.toMatch(/zed@|Offer|offer\.txt/);
  });

  // Breaks: a text draft arrives in another form than it was written.
  it('goes up as it was built when it is plain text', async () => {
    const draft = await save({ body: 'Line one\nLine two' });
    await connect();
    expect(sourceOf(draft)).toContain('Line one');
    expect(sourceOf(draft)).toMatch(/^Content-Type: text\/plain/m);
  });

  // Breaks: a draft that was to stay encrypted is put on the server readable.
  it('goes up as ciphertext when it is encrypted, or not at all', async () => {
    const [sealed, lost] = [await save({ body: 'Secret plan' }), await save({ body: 'Secret two' })];
    const { db } = a.storage as any;
    const idOf = (messageId: string) => messageId.replace(/[<>]/g, '');
    db.prepare(`UPDATE emails SET pgp_status = 'encrypted' WHERE uid = 0`).run();
    db.prepare('UPDATE email_bodies SET raw_body = ? WHERE email_id = ?').run(`Message-ID: ${sealed}\r\nSubject: ...\r\n\r\n-----BEGIN PGP MESSAGE-----`, idOf(sealed));
    db.prepare(`UPDATE email_bodies SET raw_body = '' WHERE email_id = ?`).run(idOf(lost));
    await connect();
    expect(onServer()).toEqual([sealed]);
    expect(sourceOf(sealed)).toContain('BEGIN PGP MESSAGE');
    expect(here().sort()).toEqual([sealed, lost].sort());
    expect(logs.lines.join('\n')).toContain('ENCRYPTED_WITHOUT_SOURCE');
  });

  // Breaks: the server took it, the answer was lost with the connection, and the
  // next try leaves two of it.
  it('is not put there twice when only the answer was lost', async () => {
    await a.connect();
    const append = a.server.appendMessage.bind(a.server);
    vi.spyOn(a.server, 'appendMessage').mockImplementationOnce(async (...args) => { await append(...args); throw new Error('connection lost'); });
    const draft = await save();
    expect(uidHere(draft)).toBe(0);
    await upload.look();
    expect(onServer()).toEqual([draft]);
    expect(uidHere(draft)).toBe(a.server.uidsIn(DRAFTS)[0]);
  });

  // Breaks: as above, on a server whose search finds nothing (Sarv, Gmail right
  // after it took a message): only the list of its newest messages has it.
  it('is found among the newest messages when the search of the server finds nothing', async () => {
    await a.connect();
    const append = a.server.appendMessage.bind(a.server);
    vi.spyOn(a.server, 'appendMessage').mockImplementationOnce(async (...args) => { await append(...args); throw new Error('connection lost'); });
    const draft = await save();
    vi.spyOn(a.server, 'search').mockResolvedValue([]);
    await upload.look();
    expect(onServer()).toEqual([draft]);
  });

  // Breaks: a server that takes a draft without telling its number is asked for it
  // every ten seconds.
  it('is not looked for again when the server took it without giving its number', async () => {
    await a.connect();
    const append = a.server.appendMessage.bind(a.server);
    vi.spyOn(a.server, 'appendMessage').mockImplementation(async (...args) => { await append(...args); return null as unknown as number; });
    const draft = await save();
    const list = vi.spyOn(a.server, 'fetchMessageIdToUidMap');
    await upload.look();
    expect(list).not.toHaveBeenCalled();
    expect([onServer(), uidHere(draft)]).toEqual([[draft], 0]);
  });

  // Breaks: put in the Trash while it goes up, the draft gets its number of Drafts
  // there, and emptying the Trash deletes some other mail.
  it('gets no number when it was put in the Trash meanwhile', async () => {
    const draft = await save();
    await a.connect();
    const append = a.server.appendMessage.bind(a.server);
    vi.spyOn(a.server, 'appendMessage').mockImplementationOnce(async (...args) => {
      a.account.run("UPDATE emails SET folder_id = 'f-trash' WHERE message_id = ?", draft);
      return append(...args);
    });
    await upload.look();
    expect(uidHere(draft)).toBe(0);
  });

  // Breaks: sent or thrown away while it goes up, the draft stays on the server
  // and comes back with the next sync, ready to be sent once more.
  it('does not stay there when it was sent or discarded meanwhile', async () => {
    const draft = await save();
    await a.connect();
    const append = a.server.appendMessage.bind(a.server);
    vi.spyOn(a.server, 'appendMessage').mockImplementationOnce(async (...args) => {
      a.account.run('DELETE FROM emails WHERE message_id = ?', draft);
      return append(...args);
    });
    await upload.look();
    expect(onServer()).toEqual([]);
  });

  // Breaks: as above, while it waits for its turn: it goes up after it was sent.
  it('does not go up when it was sent or discarded just before', async () => {
    const draft = await save();
    await a.connect();
    const look = a.server.fetchMessageIdToUidMap.bind(a.server);
    vi.spyOn(a.server, 'fetchMessageIdToUidMap').mockImplementationOnce(async (...args) => {
      a.account.run('DELETE FROM emails WHERE message_id = ?', draft);
      return look(...args);
    });
    const append = vi.spyOn(a.server, 'appendMessage');
    await upload.look();
    expect(append).not.toHaveBeenCalled();
    expect(onServer()).toEqual([]);
  });

  // Breaks: the composer is still open and saves the next version while this one
  // goes up: two versions of the draft stay on the server, or none.
  it('gives way to a newer version that is saved while it goes up', async () => {
    const draft = await save();
    await a.connect();
    const append = a.server.appendMessage.bind(a.server);
    let answer!: () => void;
    vi.spyOn(a.server, 'appendMessage').mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { answer = resolve; });
      return append(...args);
    });
    const looking = upload.look();
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    const saving = save({ body: 'Two' }, draft);
    await vi.waitFor(() => expect(here()).toHaveLength(2));
    answer();
    const [newer] = await Promise.all([saving, looking]);
    await upload.look();
    expect(here()).toEqual([newer]);
    expect(onServer()).toEqual([newer]);
  });

  // Breaks: the draft arrives on the server without its files, and that copy is
  // then the draft: the files are lost without a word.
  it.each([
    ['a file of it is not here any more', async () => {
      const store = join(dir, readdirSync(dir).find((name) => name.includes('attach'))!);
      rmSync(store, { recursive: true, force: true });
      return ['report.txt'];
    }],
    ['a file of it is not here whole', async () => {
      const cache = await import('../../../../electron/services/attachment-cache');
      vi.spyOn(cache, 'readCachedAttachment').mockResolvedValue(Buffer.from('xyz'));
      return ['report.txt'];
    }],
    ['two files have one name', async () => ['same.txt', 'same.txt']],
  ])('stays on this computer when %s, and is not tried without a pause', async (_why, arrange) => {
    const names = _why.startsWith('two') ? ['same.txt', 'same.txt'] : ['report.txt'];
    const draft = await save({ htmlBody: '<p>See file</p>', attachments: names.map((filename) => ({ filename, content: 'eA==' })) });
    const other = await save({ body: 'Another draft' });
    await arrange();
    await a.connect();
    await upload.look();
    expect(onServer()).toEqual([other]);
    expect(here()).toContain(draft);
    const said = () => logs.lines.join('\n').split('A draft is still on this computer only').length - 1;
    expect(said()).toBe(1);
    now += 29_000;
    await upload.look();
    expect(said()).toBe(1);
    now += 2_000;
    await upload.look();
    expect(said()).toBe(2);
    // Twice as long the next time.
    now += 59_000;
    await upload.look();
    expect(said()).toBe(2);
    now += 2_000;
    await upload.look();
    expect(said()).toBe(3);
    expect(logs.lines.join('\n')).not.toMatch(/report\.txt|same\.txt/);
  });

  // Breaks: a save that is under way is uploaded a second time by the look.
  it('is left to its own save while that is running', async () => {
    await a.connect();
    let answer!: () => void;
    const append = a.server.appendMessage.bind(a.server);
    vi.spyOn(a.server, 'appendMessage').mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { answer = resolve; });
      return append(...args);
    });
    const saving = save();
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    const looking = upload.look();
    // Asked twice, it looks once.
    await upload.look();
    answer();
    await Promise.all([saving, looking]);
    expect(onServer()).toHaveLength(1);
  });

  // Breaks: as above, when the look comes between the row here and the upload.
  it('is left to its own save before that has begun to upload', async () => {
    await a.connect();
    const count = a.storage.recalculateFolderCounts.bind(a.storage);
    vi.spyOn(a.storage, 'recalculateFolderCounts').mockImplementationOnce(async (...args) => { await upload.look(); return count(...args); });
    await save();
    expect(onServer()).toHaveLength(1);
  });

  // Breaks: a draft of the phone, or one the server has under a number not known
  // here, is put there a second time.
  it('is only what this app wrote and the server never had', async () => {
    await a.receive(DRAFTS, { tags: `|${DRAFTS}|draft|`, uid: 0 });
    // Deleted on the phone: it must not come back.
    for (const uid of a.server.uidsIn(DRAFTS)) a.server.expungeOnServer(DRAFTS, uid);
    const known = await save();
    a.account.run('UPDATE emails SET uid = NULL WHERE message_id = ?', known);
    const append = vi.spyOn(a.server, 'appendMessage');
    await connect();
    expect(append).not.toHaveBeenCalled();
  });

  // Breaks: a draft of one account goes to the server of another, or one account
  // that cannot be read holds up the drafts of all.
  it('goes to its own account, whatever is wrong with another', async () => {
    const b = await openAccount('b');
    const away = await openAccount('c');
    const inA = await save();
    const inB = (await drafts.saveDraftToIMAP({ to: 'x@test.example', accountId: 'b', accountEmail: 'b@test.example' })).messageId!;
    const inC = (await drafts.saveDraftToIMAP({ to: 'x@test.example', accountId: 'c', accountEmail: 'c@test.example' })).messageId!;
    await a.connect();
    await b.connect();
    a.account.run('ALTER TABLE emails RENAME TO emails_gone');
    await upload.look();
    expect(onServer(b)).toEqual([inB]);
    expect(onServer()).toEqual([]);
    expect(onServer(away)).toEqual([]);
    expect(here(away)).toEqual([inC]);
    a.account.run('ALTER TABLE emails_gone RENAME TO emails');
    await upload.look();
    expect(onServer()).toEqual([inA]);
  });

  // Breaks: on quit the upload goes on over a database that is being closed.
  it('waits for the next start when the app is closing', async () => {
    const [first] = [await save(), await save({ body: 'Two' })];
    await a.connect();
    const append = a.server.appendMessage.bind(a.server);
    vi.spyOn(a.server, 'appendMessage').mockImplementation(async (...args) => { upload.stop(); return append(...args); });
    await upload.look();
    expect(onServer()).toEqual([first]);
    await upload.look();
    expect(onServer()).toEqual([first]);
  });
});

describe('looking for waiting drafts', () => {
  // Breaks: the look exists and nothing starts it, so a draft written offline never
  // goes up (LV84-3), or it runs on over databases that are being closed. main.ts
  // starts the app when it is imported, so its text is read.
  it('is started with the app\'s other services and stopped with them', () => {
    const lines = readFileSync(new URL('../../../../electron/main.ts', import.meta.url), 'utf8').split('\n').map((line) => line.trim());
    expect(lines.indexOf('startWaitingDraftUpload();')).toBeGreaterThan(lines.indexOf('startCalendarMailSync();'));
    expect(lines.indexOf('try { stopWaitingDraftUpload(); } catch {}')).toBeGreaterThan(lines.indexOf('try { stopCalendarMailSync(); } catch {}'));
  });

  // Breaks: nothing ever looks, or it goes on after the app was told to stop.
  it('runs from the start of the app until it closes, once', async () => {
    const service = await import('../../../../electron/services/waiting-draft-upload');
    const look = vi.spyOn(service.WaitingDraftUpload.prototype, 'look').mockResolvedValue();
    vi.useFakeTimers();
    try {
      service.startWaitingDraftUpload();
      service.startWaitingDraftUpload();
      vi.advanceTimersByTime(30_000);
      expect(look).toHaveBeenCalledTimes(3);
      service.stopWaitingDraftUpload();
      service.stopWaitingDraftUpload();
      vi.advanceTimersByTime(30_000);
      expect(look).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
