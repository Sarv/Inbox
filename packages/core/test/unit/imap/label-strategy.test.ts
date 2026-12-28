import { describe, expect, it, vi } from 'vitest';

import {
  SARV_LABEL_PARENT,
  folderPathForCategory,
  isSarvHost,
  isSarvLabelPath,
  keywordForCategory,
  resolveLabelStrategy,
} from '../../../src/imap/label-strategy';
import { FakeImapServer, type FakeImapServerOptions } from '../../../src/test-support/fake-imap-server';
import { IMAPError } from '../../../src/types/imap';
import { setLogLevel } from '../../../src/utils/logger';


// Category mirroring writes into the user's real mailbox, so it must never
// duplicate or lose mail — and WHERE the label lives turns on whose server it
// is: our own host gets a bare keyword (the sarv webmail team creates and
// renders those categories), EVERY other host gets the `Sarv Inbox/` prefix.
// This suite pins:
//
//   - which strategy each host resolves to, including the deliberately
//     anchored `sarv.com` match (mysarv.com must NOT be treated as ours)
//   - keyword = in place (STORE +FLAGS): no copy, no move, no duplicate
//   - Gmail = COPY to the label mailbox (Gmail reads that as "add label"), and
//     removal via STORE -X-GM-LABELS, never a delete
//   - folder = CREATE + MOVE or COPY per the user's setting
//   - a category's mailbox is created with the first mail filed into it, once,
//     and never before there is mail for it
//
// Where the label LIVES matters too, and the two answers are deliberate: on OUR
// host the keyword IS the label, so NOTHING is created and NO prefix is sent —
// we flag the mail and the sarv webmail renders it; every other provider gets a
// real `Sarv Inbox/<Category>` mailbox, and that prefix is what keeps our labels
// from passing as the user's folders. Keyword CAPABILITY no longer earns the
// keyword strategy: Fastmail and Dovecot accept custom keywords too, but nobody
// there turns one into a category the user can see. An interim scheme created
// registration folders on Sarv too; `migrate()` prunes them, WITHOUT ever
// deleting a mailbox the server hasn't confirmed is empty.

setLogLevel('error');

const FINANCE = { slug: 'finance', name: 'Finance' };

async function makeServer(options: FakeImapServerOptions = {}) {
  const server = new FakeImapServer(options);
  await server.connect();
  server.addFolder('INBOX');
  server.addMessages('INBOX', 2); // UIDs 1..2
  return server;
}

describe('keywordForCategory', () => {
  it('keeps an already keyword-safe slug', () => {
    expect(keywordForCategory({ slug: 'finance', name: 'Finance' })).toBe('finance');
    expect(keywordForCategory({ slug: 'needs_response', name: 'Needs Response' })).toBe('needs_response');
  });

  it('collapses everything IMAP would reject into underscores', () => {
    expect(keywordForCategory({ slug: 'follow-up / later', name: '' })).toBe('follow_up_later');
    expect(keywordForCategory({ slug: '(bills!)', name: '' })).toBe('bills');
  });

  it('falls back to the display name, then to a safe literal', () => {
    expect(keywordForCategory({ slug: '', name: 'Finance' })).toBe('Finance');
    expect(keywordForCategory({ slug: '', name: '' })).toBe('label');
    expect(keywordForCategory({ slug: '✈', name: '✈' })).toBe('label'); // nothing survives sanitising
  });

  // Breaks: an underscore inside the keyword is trimmed, or one at an edge kept.
  it('trims edge underscores only, keeping inner runs', () => {
    expect(keywordForCategory({ slug: '__needs__response__', name: '' })).toBe('needs__response');
    expect(keywordForCategory({ slug: '_', name: 'x' })).toBe('label');
  });

  // Breaks: a category name (typed, or suggested by the AI) with a long run of
  // underscores stalls labelling. `_` survives the collapse step, and the trim
  // was `/^_+|_+$/g`, which restarted at every underscore of a run not at the end
  // — quadratic (CodeQL js/polynomial-redos): 200 K took about 14 s, so this
  // test timed out under it.
  it('is linear on a long run of underscores inside the name', () => {
    const slug = `a${'_'.repeat(200_000)}b`;
    expect(keywordForCategory({ slug, name: '' })).toBe(slug);
  });
});

describe('folderPathForCategory', () => {
  it('nests the display name under the shared parent, honouring the delimiter', () => {
    expect(folderPathForCategory(FINANCE, '/')).toBe('Sarv Inbox/Finance');
    expect(folderPathForCategory(FINANCE, '.')).toBe('Sarv Inbox.Finance');
    expect(SARV_LABEL_PARENT).toBe('Sarv Inbox');
  });

  it('never lets a name forge a deeper path (delimiter and backslash are neutralised)', () => {
    expect(folderPathForCategory({ slug: 'x', name: 'A/B' }, '/')).toBe('Sarv Inbox/A-B');
    expect(folderPathForCategory({ slug: 'x', name: 'A\\B' }, '/')).toBe('Sarv Inbox/A-B');
    expect(folderPathForCategory({ slug: 'x', name: 'v1.2' }, '.')).toBe('Sarv Inbox.v1-2');
  });

  it('falls back to the slug, then to a literal leaf', () => {
    expect(folderPathForCategory({ slug: 'finance', name: '' }, '/')).toBe('Sarv Inbox/finance');
    expect(folderPathForCategory({ slug: '', name: '' }, '/')).toBe('Sarv Inbox/Label');
  });
});

describe('resolveLabelStrategy — whose server is it', () => {
  it('a Gmail host takes the native-label path even though keywords are supported', async () => {
    const server = await makeServer({ keywords: true });
    const strategy = await resolveLabelStrategy(server as any, 'imap.gmail.com', 'copy');
    expect(strategy.kind).toBe('gmail');
  });

  it('the Gmail IMAP extension wins on an unknown host', async () => {
    const server = await makeServer({ gmailLabels: true, keywords: true });
    const strategy = await resolveLabelStrategy(server as any, 'imap.somewhere.test', 'copy');
    expect(strategy.kind).toBe('gmail');
  });

  // Breaks: a third-party account gets a bare `promotions` keyword again,
  // landing in whatever corner of that webmail shows custom flags, named by no
  // one. Fastmail and most Dovecot servers DO accept custom keywords — the
  // whole point of this test is that accepting them no longer earns the keyword
  // strategy. Only our own webmail creates the categories a keyword stands for.
  it.each(['imap.fastmail.com', 'mail.dovecot.test', 'imap.somewhere.test'])(
    'a keyword-CAPABLE server that is not ours (%s) still gets the Sarv Inbox/ prefix',
    async (host) => {
      const server = await makeServer({ keywords: true });
      const strategy = await resolveLabelStrategy(server as any, host, 'copy');

      expect(strategy.kind).toBe('folder');

      await strategy.apply('INBOX', [1], FINANCE);
      expect(await server.listMailboxPaths()).toContain('Sarv Inbox/Finance');
    },
  );

  // Breaks: the label choice starts costing a SELECT round-trip again on every
  // account, to answer a question that no longer changes the answer.
  it('never probes keyword support — the host decides, not the capability', async () => {
    const server = await makeServer({ keywords: true });
    const keywordProbe = vi.spyOn(server, 'supportsKeywords');

    await resolveLabelStrategy(server as any, 'sarv.com', 'copy');
    await resolveLabelStrategy(server as any, 'imap.somewhere.test', 'copy');
    await resolveLabelStrategy(server as any, 'imap.gmail.com', 'copy');

    expect(keywordProbe).not.toHaveBeenCalled();
  });

  it('falls back to folders when the server takes neither Gmail labels nor keywords', async () => {
    const server = await makeServer({ keywords: false });
    expect((await resolveLabelStrategy(server as any, 'imap.somewhere.test', 'move')).kind).toBe('folder');
  });

  it('resolves for a client that cannot even be asked about keywords', async () => {
    const server = await makeServer({ keywords: true });
    (server as any).supportsKeywords = undefined;
    expect((await resolveLabelStrategy(server as any, 'imap.somewhere.test', 'copy')).kind).toBe('folder');
    expect((await resolveLabelStrategy(server as any, 'sarv.com', 'copy')).kind).toBe('keyword');
  });

  // Breaks: an account whose host we never learned is treated as ours — no
  // prefix sent, and `migrate()` starts DELETING "Sarv Inbox" mailboxes on a
  // stranger's server. An unknown host is not our host.
  it('treats an unknown (empty) host as "not ours" — prefixed, and nothing deleted', async () => {
    const server = await makeServer({ keywords: true });
    server.addFolder('Sarv Inbox/Finance');
    const strategy = await resolveLabelStrategy(server as any, '', 'copy');
    await strategy.apply('INBOX', [1], FINANCE);

    expect(strategy.kind).toBe('folder');
    expect(strategy.migrate).toBeUndefined();
    expect(server.callCount('deleteMailbox')).toBe(0);
  });

  // Only OUR server takes the bare keyword — and only its leftovers are ours to
  // delete, so the host match is anchored. A look-alike domain must never have
  // mailboxes removed from it.
  it.each(['sarv.com', 'imap.sarv.com', 'IMAP.SARV.COM', '  mail.sarv.com  '])(
    'recognises the sarv.com domain (%s): bare keyword, and the leftover folders go',
    async (host) => {
      const server = await makeServer({ keywords: true });
      server.addFolder('Sarv Inbox/Finance');
      const strategy = await resolveLabelStrategy(server as any, host, 'copy');
      await strategy.migrate!(FINANCE);
      expect(strategy.kind).toBe('keyword');
      expect(await server.listMailboxPaths()).not.toContain('Sarv Inbox/Finance');
    },
  );

  it.each(['mysarv.com', 'sarvodaya.com', 'sarv.com.evil.test', 'imap.notsarv.com'])(
    'a look-alike host (%s) is prefixed like any stranger, and deletes nothing',
    async (host) => {
      const server = await makeServer({ keywords: true });
      server.addFolder('Sarv Inbox/Finance');
      const strategy = await resolveLabelStrategy(server as any, host, 'copy');
      expect(strategy.kind).toBe('folder');
      expect(strategy.migrate).toBeUndefined();
      expect(await server.listMailboxPaths()).toContain('Sarv Inbox/Finance');
    },
  );
});

// The host predicate on its own — it is the whole branch now, so its edges are
// pinned here rather than only through the strategies it selects.
describe('isSarvHost', () => {
  it.each(['sarv.com', 'imap.sarv.com', 'IMAP.SARV.COM', '  mail.sarv.com  ', 'a.b.sarv.com'])(
    'accepts our own domain (%s)',
    (host) => expect(isSarvHost(host)).toBe(true),
  );

  // Breaks: a stranger's server is mistaken for ours — it stops getting the
  // prefix AND becomes eligible for mailbox deletion.
  it.each([
    'mysarv.com', 'sarvodaya.com', 'sarv.com.evil.test', 'imap.notsarv.com',
    'sarv.co', 'sarv.com.br', '', '   ',
  ])('rejects everything else (%s)', (host) => expect(isSarvHost(host)).toBe(false));

  it('tolerates a missing host without throwing', () => {
    expect(isSarvHost(undefined as unknown as string)).toBe(false);
  });
});

describe('keyword strategy — in place, no duplication', () => {
  it('applies the keyword with a STORE and leaves the mailbox untouched otherwise', async () => {
    const server = await makeServer({ keywords: true });
    const strategy = await resolveLabelStrategy(server as any, 'sarv.com', 'copy');

    await strategy.apply('INBOX', [1, 2], FINANCE);

    expect(server.flagsOf('INBOX', 1)).toEqual(['finance']);
    expect(server.callCount('addFlags')).toBe(1);   // one STORE for both UIDs
    expect(server.callCount('copyMessages')).toBe(0);
    expect(server.callCount('moveMessages')).toBe(0);
    expect(server.callCount('createMailbox')).toBe(0); // no folder clutter on Sarv
    expect(server.messageCount('INBOX')).toBe(2);
  });

  it('removes the keyword again', async () => {
    const server = await makeServer({ keywords: true });
    const strategy = await resolveLabelStrategy(server as any, 'sarv.com', 'copy');
    await strategy.apply('INBOX', [1], FINANCE);

    await strategy.remove('INBOX', [1], FINANCE);

    expect(server.flagsOf('INBOX', 1)).toEqual([]);
  });

  // Breaks: we start manufacturing folders in the user's own mailbox again. On
  // Sarv the webmail already knows these labels — the flag is the whole job, and
  // a folder per category is clutter the user has to look at.
  it('on Sarv, flags the mail and creates NO folder for it', async () => {
    const server = await makeServer({ keywords: true });
    const strategy = await resolveLabelStrategy(server as any, 'imap.sarv.com', 'copy');

    await strategy.apply('INBOX', [1], FINANCE);

    expect(server.flagsOf('INBOX', 1)).toEqual(['finance']); // the bare category name
    expect(server.callCount('createMailbox')).toBe(0);
    expect(await server.listMailboxPaths()).toEqual(['INBOX']);
  });

  // Breaks: tagging mail gets slower the longer the app runs. The one-time
  // migration probes and DELETEs; on the apply path that is a round-trip per
  // category per message, forever, to clean something up once.
  it('never pays for the migration on the apply path', async () => {
    const server = await makeServer({ keywords: true });
    server.addFolder('Sarv Inbox/Finance');
    const strategy = await resolveLabelStrategy(server as any, 'sarv.com', 'copy');

    await strategy.apply('INBOX', [1], FINANCE);

    expect(server.callCount('deleteMailbox')).toBe(0);
    expect(server.callCount('getFolderStatus')).toBe(0);
  });


  // Breaks: the migration asks for the delimiter on every category instead of
  // once — the nested path it has to find is delimiter-dependent.
  it('asks for the hierarchy delimiter only once across migrations', async () => {
    const server = await makeServer({ keywords: true, hierarchyDelimiter: '.' });
    server.addFolder('Sarv Inbox.Finance');
    const delimiter = vi.spyOn(server, 'getHierarchyDelimiter');
    const strategy = await resolveLabelStrategy(server as any, 'sarv.com', 'copy');

    await strategy.migrate!(FINANCE);
    await strategy.migrate!(FINANCE);

    expect(delimiter).toHaveBeenCalledTimes(1);
    expect(await server.listMailboxPaths()).not.toContain('Sarv Inbox.Finance');
  });

  it('survives a refused DELETE and still tags the mail', async () => {
    const server = await makeServer({ keywords: true });
    server.addFolder('Sarv Inbox');
    server.addFolder('Sarv Inbox/Finance');
    (server as any).deleteMailbox = async () => { throw new Error('NO mailbox is not empty'); };
    const strategy = await resolveLabelStrategy(server as any, 'sarv.com', 'copy');

    await expect(strategy.migrate!(FINANCE)).resolves.toBeUndefined();
    // The tagging is independent of the cleanup — it is never gated on it.
    await expect(strategy.apply('INBOX', [1], FINANCE)).resolves.toBeUndefined();
    expect(server.flagsOf('INBOX', 1)).toEqual(['finance']);
  });

  it('tolerates a client with no deleteMailbox at all (optional method)', async () => {
    const server = await makeServer({ keywords: true });
    server.addFolder('Sarv Inbox/Finance');
    (server as any).deleteMailbox = undefined;
    const strategy = await resolveLabelStrategy(server as any, 'sarv.com', 'copy');

    await expect(strategy.migrate!(FINANCE)).resolves.toBeUndefined();
    expect(await server.listMailboxPaths()).toContain('Sarv Inbox/Finance');
  });

  it('defaults to "/" when the client cannot report a hierarchy delimiter', async () => {
    const server = await makeServer({ keywords: true, hierarchyDelimiter: '.' });
    server.addFolder('Sarv Inbox/Finance');
    (server as any).getHierarchyDelimiter = undefined;
    const strategy = await resolveLabelStrategy(server as any, 'sarv.com', 'copy');

    await strategy.migrate!(FINANCE);

    expect(await server.listMailboxPaths()).not.toContain('Sarv Inbox/Finance');
  });

  it('rename is a no-op — the keyword is keyed on the stable slug, not the name', async () => {
    const server = await makeServer({ keywords: true });
    const renamed = vi.spyOn(server, 'renameMailbox');
    const strategy = await resolveLabelStrategy(server as any, 'sarv.com', 'copy');

    await expect(strategy.rename(FINANCE, { slug: 'finance', name: 'Money' })).resolves.toBeUndefined();
    expect(renamed).not.toHaveBeenCalled();
  });
});

describe('migrate — undoing the interim nested scheme, without losing mail', () => {
  const INVOICES = { slug: 'invoices', name: 'Invoices' };

  // Breaks: the interim "Sarv Inbox/Finance" tree stays in Sarv webmail forever
  // next to the flat labels that replaced it — two entries for one category.
  it('drops the nested leaf and then the childless parent', async () => {
    const server = await makeServer({ keywords: true });
    server.addFolder(SARV_LABEL_PARENT);
    server.addFolder('Sarv Inbox/Finance');
    const strategy = await resolveLabelStrategy(server as any, 'sarv.com', 'copy');

    await strategy.migrate!(FINANCE);

    expect(await server.listMailboxPaths()).not.toContain('Sarv Inbox/Finance');
    expect(await server.listMailboxPaths()).not.toContain(SARV_LABEL_PARENT);
  });

  // Breaks: DATA LOSS. IMAP's DELETE destroys the messages in the mailbox, so a
  // category folder someone actually filed mail into must survive the cleanup.
  it('refuses to delete a nested label that holds mail', async () => {
    const server = await makeServer({ keywords: true });
    server.addFolder('Sarv Inbox/Finance');
    server.addMessages('Sarv Inbox/Finance', 3);
    const strategy = await resolveLabelStrategy(server as any, 'sarv.com', 'copy');

    await strategy.migrate!(FINANCE);

    expect(await server.listMailboxPaths()).toContain('Sarv Inbox/Finance');
    expect(server.messageCount('Sarv Inbox/Finance')).toBe(3);
  });

  // Breaks: DATA LOSS again, one level up. Many servers delete a mailbox that
  // still has inferiors and take the subtree with it, so the parent may only go
  // once the server LISTS nothing under it — not merely once we migrated a leaf.
  it('leaves the parent alone while another category is still nested under it', async () => {
    const server = await makeServer({ keywords: true });
    server.addFolder(SARV_LABEL_PARENT);
    server.addFolder('Sarv Inbox/Finance');
    server.addFolder('Sarv Inbox/Invoices');
    const strategy = await resolveLabelStrategy(server as any, 'sarv.com', 'copy');

    await strategy.migrate!(FINANCE);

    expect(await server.listMailboxPaths()).toContain(SARV_LABEL_PARENT);
    expect(await server.listMailboxPaths()).toContain('Sarv Inbox/Invoices');

    // ...and once the last leaf migrates, the parent goes with it.
    await strategy.migrate!(INVOICES);
    expect(await server.listMailboxPaths()).not.toContain(SARV_LABEL_PARENT);
  });

  // Breaks: THE lesson from the orphan-DB sweep — an unreadable store and an
  // empty store are the same value and opposite facts. A STATUS that fails
  // (blip, denied, gone) must mean "leave it", never "it was empty".
  it('deletes nothing when the server will not say how much is in there', async () => {
    const server = await makeServer({ keywords: true });
    server.addFolder(SARV_LABEL_PARENT);
    server.addFolder('Sarv Inbox/Finance');
    (server as any).getFolderStatus = async () => { throw new Error('NO [SERVERBUG] try again'); };
    const deleted = vi.spyOn(server, 'deleteMailbox');
    const strategy = await resolveLabelStrategy(server as any, 'sarv.com', 'copy');

    await strategy.migrate!(FINANCE);

    expect(deleted).not.toHaveBeenCalled();
    expect(await server.listMailboxPaths()).toContain('Sarv Inbox/Finance');
  });

  // Breaks: a server that answers STATUS without a message count is read as
  // "zero messages" and the mailbox is destroyed on the strength of a field
  // that was never there.
  it('deletes nothing when STATUS comes back without a message count', async () => {
    const server = await makeServer({ keywords: true });
    server.addFolder('Sarv Inbox/Finance');
    (server as any).getFolderStatus = async () => ({ uidNext: 1, uidValidity: 1, unseen: 0 });
    const deleted = vi.spyOn(server, 'deleteMailbox');
    const strategy = await resolveLabelStrategy(server as any, 'sarv.com', 'copy');

    await strategy.migrate!(FINANCE);

    expect(deleted).not.toHaveBeenCalled();
    expect(await server.listMailboxPaths()).toContain('Sarv Inbox/Finance');
  });

  // Breaks: the parent survives on a client that cannot LIST, because "no
  // children found" would be read out of an answer we never got.
  it('leaves the parent alone when the client cannot list mailboxes', async () => {
    const server = await makeServer({ keywords: true });
    server.addFolder(SARV_LABEL_PARENT);
    (server as any).listMailboxPaths = undefined;
    const deleted = vi.spyOn(server, 'deleteMailbox');
    const strategy = await resolveLabelStrategy(server as any, 'sarv.com', 'copy');

    await strategy.migrate!(FINANCE);

    expect(deleted).not.toHaveBeenCalled();
  });

  // Same, for a LIST that errors rather than being absent.
  it('leaves the parent alone when listing fails', async () => {
    const server = await makeServer({ keywords: true });
    server.addFolder(SARV_LABEL_PARENT);
    (server as any).listMailboxPaths = async () => { throw new Error('NO cannot list'); };
    const deleted = vi.spyOn(server, 'deleteMailbox');
    const strategy = await resolveLabelStrategy(server as any, 'sarv.com', 'copy');

    await strategy.migrate!(FINANCE);

    expect(deleted).not.toHaveBeenCalled();
  });

  // Breaks: we start deleting mailboxes on servers that were never ours to tidy
  // — a Fastmail/Dovecot account with a folder called "Sarv Inbox". Since the
  // keyword strategy is reachable only on sarv.com, a stranger's server cannot
  // even obtain the object that does the deleting.
  it('a keyword-capable server that is not ours has no migration to run', async () => {
    const server = await makeServer({ keywords: true });
    server.addFolder('Sarv Inbox/Finance');
    const deleted = vi.spyOn(server, 'deleteMailbox');
    const strategy = await resolveLabelStrategy(server as any, 'imap.fastmail.com', 'copy');

    expect(strategy.kind).toBe('folder');
    expect(strategy.migrate).toBeUndefined();
    expect(deleted).not.toHaveBeenCalled();
    expect(await server.listMailboxPaths()).toContain('Sarv Inbox/Finance');
  });

  // Breaks: the prefixed providers get their labels deleted out from under them.
  // Only the keyword strategy has an old scheme to migrate away from.
  it.each([
    ['gmail', 'imap.gmail.com', { gmailLabels: true } as FakeImapServerOptions],
    ['folder', 'imap.outlook.test', { keywords: false } as FakeImapServerOptions],
    ['folder', 'imap.fastmail.com', { keywords: true } as FakeImapServerOptions],
  ])('the %s strategy has nothing to migrate (%s)', async (kind, host, options) => {
    const server = await makeServer(options);
    const strategy = await resolveLabelStrategy(server as any, host, 'copy');

    expect(strategy.kind).toBe(kind);
    expect(strategy.migrate).toBeUndefined();
  });
});

describe('isSarvLabelPath', () => {
  // Breaks: the cleanup action either misses our label tree or eats the user's
  // folders. It is the one definition of "this mailbox is ours".
  it('matches the parent and anything under it, whatever the delimiter', () => {
    expect(isSarvLabelPath(SARV_LABEL_PARENT)).toBe(true);
    expect(isSarvLabelPath('Sarv Inbox/Finance')).toBe(true);
    expect(isSarvLabelPath('Sarv Inbox.Finance')).toBe(true);
    expect(isSarvLabelPath('Sarv Inbox\\Finance')).toBe(true);
  });

  it('does not match a folder that merely starts with the same words', () => {
    expect(isSarvLabelPath('Sarv Inbox Archive')).toBe(false);
    expect(isSarvLabelPath('INBOX/Sarv Inbox')).toBe(false);
    expect(isSarvLabelPath('finance')).toBe(false); // a plain folder, not our tree
    expect(isSarvLabelPath('')).toBe(false);
  });
});

describe('gmail strategy — COPY means "add label", not duplicate', () => {
  it('creates the parent, then the label, then COPYs — and the mail stays in INBOX', async () => {
    const server = await makeServer({ gmailLabels: true });
    const strategy = await resolveLabelStrategy(server as any, 'imap.gmail.com', 'copy');

    await strategy.apply('INBOX', [1], FINANCE);

    expect(server.calls.filter((c) => c === 'createMailbox' || c === 'copyMessages'))
      .toEqual(['createMailbox', 'createMailbox', 'copyMessages']);
    expect(await server.listMailboxPaths()).toContain('Sarv Inbox/Finance');
    expect(server.messageCount('INBOX')).toBe(2);              // no duplicate in the inbox
    expect(server.messageCount('Sarv Inbox/Finance')).toBe(1); // labelled
  });

  it('removes the label in place with STORE -X-GM-LABELS, never deleting the message', async () => {
    const server = await makeServer({ gmailLabels: true });
    const strategy = await resolveLabelStrategy(server as any, 'imap.gmail.com', 'copy');
    const removeLabels = vi.spyOn(server, 'removeGmailLabels');

    await strategy.remove('INBOX', [1], FINANCE);

    expect(removeLabels).toHaveBeenCalledWith([1], ['Sarv Inbox/Finance']);
    expect(server.callCount('deleteMessages')).toBe(0);
    expect(server.messageCount('INBOX')).toBe(2);
  });

  // Regression: an unsupported remove must not be reported as successfully synced.
  it('reports removal unavailable on a client without Gmail-label support', async () => {
    const server = await makeServer({ gmailLabels: true });
    const strategy = await resolveLabelStrategy(server as any, 'imap.gmail.com', 'copy');
    (server as any).removeGmailLabels = undefined;
    const before = server.calls.length;

    await expect(strategy.remove('INBOX', [1], FINANCE)).rejects.toThrow('removal is unavailable');
    expect(server.calls.length).toBe(before); // not even a SELECT
  });

  // Regression: an existing provider classification must not get a duplicate app label or reappear after removal.
  it('respects and removes the actual matching provider category label', async () => {
    const server = await makeServer({ gmailLabels: true });
    const fetch = vi.spyOn(server, 'fetchFlagsOnly').mockResolvedValue([{ uid: 1, flags: [], labels: ['Finance', '\\Inbox', 'Personal Project'] }]);
    const remove = vi.spyOn(server, 'removeGmailLabels');
    const strategy = await resolveLabelStrategy(server, 'imap.gmail.com', 'copy');
    await strategy.apply('INBOX', [1], FINANCE);
    expect(server.callCount('createMailbox')).toBe(0);
    expect(server.callCount('copyMessages')).toBe(0);
    await strategy.remove('INBOX', [1], FINANCE);
    expect(remove).toHaveBeenCalledWith([1], ['Sarv Inbox/Finance', 'Finance']);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(server.callCount('deleteMessages')).toBe(0);
  });

  it('defaults the delimiter to "/" when the client cannot report one', async () => {
    const server = await makeServer({ gmailLabels: true, hierarchyDelimiter: '.' });
    (server as any).getHierarchyDelimiter = undefined;
    const strategy = await resolveLabelStrategy(server as any, 'imap.gmail.com', 'copy');

    await strategy.apply('INBOX', [1], FINANCE);

    expect(await server.listMailboxPaths()).toContain('Sarv Inbox/Finance');
  });

  it('rename moves the label mailbox, and no-ops when the client cannot rename', async () => {
    const server = await makeServer({ gmailLabels: true });
    const strategy = await resolveLabelStrategy(server as any, 'imap.gmail.com', 'copy');
    await strategy.apply('INBOX', [1], FINANCE);

    await strategy.rename(FINANCE, { slug: 'finance', name: 'Money' });
    expect(await server.listMailboxPaths()).toContain('Sarv Inbox/Money');
    expect(await server.listMailboxPaths()).not.toContain('Sarv Inbox/Finance');

    (server as any).renameMailbox = undefined;
    await expect(strategy.rename(FINANCE, { slug: 'finance', name: 'Cash' })).resolves.toBeUndefined();
  });
});

describe('folder strategy — the move-vs-copy trade-off the user picked', () => {
  it('mode "move" takes the mail out of the inbox with no duplicate', async () => {
    const server = await makeServer({ keywords: false });
    const strategy = await resolveLabelStrategy(server as any, 'imap.somewhere.test', 'move');

    await strategy.apply('INBOX', [1], FINANCE);

    expect(server.uidsIn('INBOX')).toEqual([2]);
    expect(server.messageCount('Sarv Inbox/Finance')).toBe(1);
    expect(server.callCount('copyMessages')).toBe(0);
  });

  it('mode "copy" keeps the inbox copy (and accepts the real duplicate)', async () => {
    const server = await makeServer({ keywords: false });
    const strategy = await resolveLabelStrategy(server as any, 'imap.somewhere.test', 'copy');

    await strategy.apply('INBOX', [1], FINANCE);

    expect(server.uidsIn('INBOX')).toEqual([1, 2]);
    expect(server.messageCount('Sarv Inbox/Finance')).toBe(1);
    expect(server.callCount('moveMessages')).toBe(0);
  });

  // Breaks: a category picked in the app makes folders and second copies on a server the user keeps free of them.
  it('mode "none" makes no folder and no copy there, and still marks the message on Gmail and on our own server', async () => {
    const folders = await makeServer({ keywords: true });
    await (await resolveLabelStrategy(folders as any, 'imap.somewhere.test', 'none')).apply('INBOX', [1], FINANCE);
    expect(folders.callCount('createMailbox') + folders.callCount('copyMessages') + folders.callCount('moveMessages')).toBe(0);
    expect(folders.uidsIn('INBOX')).toEqual([1, 2]);
    const ours = await makeServer({ keywords: true });
    await (await resolveLabelStrategy(ours as any, 'sarv.com', 'none')).apply('INBOX', [1], FINANCE);
    expect(ours.flagsOf('INBOX', 1)).toEqual(['finance']);
    const gmail = await makeServer({ gmailLabels: true });
    await (await resolveLabelStrategy(gmail as any, 'imap.gmail.com', 'none')).apply('INBOX', [1], FINANCE);
    expect(gmail.messageCount('Sarv Inbox/Finance')).toBe(1);
  });

  it('removal is a documented no-op in v1 — it must not delete or move anything', async () => {
    const server = await makeServer({ keywords: false });
    const strategy = await resolveLabelStrategy(server as any, 'imap.somewhere.test', 'move');
    await strategy.apply('INBOX', [1], FINANCE);
    const before = server.calls.length;

    await expect(strategy.remove('INBOX', [1], FINANCE)).resolves.toBeUndefined();

    expect(server.calls.length).toBe(before);
    expect(server.messageCount('Sarv Inbox/Finance')).toBe(1);
  });

  it('defaults the delimiter to "/" when the client cannot report one', async () => {
    const server = await makeServer({ keywords: false, hierarchyDelimiter: '.' });
    (server as any).getHierarchyDelimiter = undefined;
    const strategy = await resolveLabelStrategy(server as any, 'imap.somewhere.test', 'copy');

    await strategy.apply('INBOX', [1], FINANCE);

    expect(await server.listMailboxPaths()).toContain('Sarv Inbox/Finance');
  });

  it('rename moves the label folder, and no-ops without renameMailbox', async () => {
    const server = await makeServer({ keywords: false });
    const strategy = await resolveLabelStrategy(server as any, 'imap.somewhere.test', 'copy');
    await strategy.apply('INBOX', [1], FINANCE);

    await strategy.rename(FINANCE, { slug: 'finance', name: 'Money' });
    expect(await server.listMailboxPaths()).toContain('Sarv Inbox/Money');

    (server as any).renameMailbox = undefined;
    await expect(strategy.rename(FINANCE, { slug: 'finance', name: 'Cash' })).resolves.toBeUndefined();
  });
});

// A category mailbox used to be created for every category on every connect. What
// breaks if this block goes red: a new account gets a "Sarv Inbox" folder and one
// folder per category on its mail server before the user has filed anything.
describe.each([
  ['gmail', 'imap.gmail.com', { gmailLabels: true } as FakeImapServerOptions, 'copyMessages'],
  ['folder', 'imap.somewhere.test', {} as FakeImapServerOptions, 'copyMessages'],
] as const)('category mailboxes on a %s server are created only for mail', (_kind, host, options, command) => {
  const TRAVEL = { slug: 'travel', name: 'Travel' };
  const label = async (server: FakeImapServer) => resolveLabelStrategy(server as any, host, 'copy');

  // Breaks if knowing a category is enough to create its folder again.
  it('creates nothing until mail is filed, then only that category', async () => {
    const server = await makeServer(options);
    const strategy = await label(server);
    expect('ensure' in strategy).toBe(false);
    await strategy.rename(FINANCE, TRAVEL).catch(() => undefined); // nothing there to rename: refused
    await strategy.remove('INBOX', [1], FINANCE);
    expect(server.callCount('createMailbox')).toBe(0);

    await strategy.apply('INBOX', [1], TRAVEL);
    expect(await server.listMailboxPaths()).toEqual(['INBOX', 'Sarv Inbox', 'Sarv Inbox/Travel']);
  });

  // Breaks if every filed message sends CREATE for a folder that is there.
  it('creates the parent and each category once, over any number of messages', async () => {
    const server = await makeServer(options);
    for (const uid of [1, 2]) {
      await (await label(server)).apply('INBOX', [uid], FINANCE);
      await (await label(server)).apply('INBOX', [uid], TRAVEL);
    }
    expect(server.callCount('createMailbox')).toBe(3);
    expect(server.messageCount('Sarv Inbox/Travel')).toBe(2);
  });

  // Breaks if deleting a category folder in webmail stops that category from
  // ever being mirrored again until the app restarts.
  it('creates the mailbox again when the user deleted it meanwhile', async () => {
    const server = await makeServer(options);
    await (await label(server)).apply('INBOX', [1], FINANCE);
    await server.deleteMailbox('Sarv Inbox/Finance');
    const send = server.copyMessages.bind(server);
    server.copyMessages = async (uids, dest) => {
      if (!(await server.listMailboxPaths()).includes(dest)) throw new IMAPError('NO [TRYCREATE]', 'COPY_FAILED');
      return send(uids, dest);
    };

    await (await label(server)).apply('INBOX', [2], FINANCE);
    expect(server.messageCount('Sarv Inbox/Finance')).toBe(1);
  });

  // Breaks if a lost connection is answered with a second COPY: the server may
  // have done the first, and the mail would then be filed twice.
  it('does not repeat the command after a lost connection', async () => {
    const server = await makeServer(options);
    await (await label(server)).apply('INBOX', [1], FINANCE);
    const send = vi.spyOn(server, command).mockRejectedValue(new Error('Connection not available'));

    await expect((await label(server)).apply('INBOX', [2], FINANCE)).rejects.toThrow('Connection not available');
    expect(send).toHaveBeenCalledTimes(1);
  });

  // Breaks if a refusal is answered with a second COPY while the mailbox is
  // there (or nobody can say): what was filed in the first is filed twice.
  it.each([
    ['is still there', {}],
    ['cannot be looked up', { listMailboxPaths: async () => { throw new Error('NO try later'); } }],
    ['cannot be asked for', { listMailboxPaths: undefined }],
  ])('does not repeat a refused command when the mailbox %s', async (_why, client) => {
    const server = await makeServer(options);
    await (await label(server)).apply('INBOX', [1], FINANCE);
    Object.assign(server, client);
    const send = vi.spyOn(server, command).mockRejectedValue(new IMAPError('NO over quota', 'COPY_FAILED'));

    await expect((await label(server)).apply('INBOX', [2], FINANCE)).rejects.toThrow('over quota');
    expect(send).toHaveBeenCalledTimes(1);
  });

  // Breaks if a server that always refuses is asked again without end.
  it('gives up when the server refuses a mailbox that was just created', async () => {
    const server = await makeServer(options);
    const send = vi.spyOn(server, command).mockRejectedValue(new IMAPError('NO over quota', 'COPY_FAILED'));

    await expect((await label(server)).apply('INBOX', [1], FINANCE)).rejects.toThrow('over quota');
    expect(send).toHaveBeenCalledTimes(1);
  });

  // Breaks if one account's folders are taken for another's: its first message
  // would be sent to a folder that does not exist there.
  it('remembers mailboxes per account', async () => {
    const [first, second] = [await makeServer(options), await makeServer(options)];
    await (await label(first)).apply('INBOX', [1], FINANCE);
    await (await label(second)).apply('INBOX', [1], FINANCE);
    expect(await second.listMailboxPaths()).toContain('Sarv Inbox/Finance');
  });
});

describe('folder strategy, "move" on a server without the MOVE command', () => {
  // Regression: there a move is COPY and then a delete. Where only the delete is
  // refused, the command was sent once more at once and the mail was filed twice.
  it.each(['/', '.'])('files the mail once when the server copies it and refuses the delete (delimiter %s)', async (delimiter) => {
    const server = await makeServer({ hierarchyDelimiter: delimiter });
    const finance = `Sarv Inbox${delimiter}Finance`;
    const strategy = await resolveLabelStrategy(server as any, 'imap.somewhere.test', 'move');
    await strategy.apply('INBOX', [1], FINANCE);
    if (delimiter === '.') { // a server that keeps every folder under INBOX lists ours there too
      const list = server.listMailboxPaths.bind(server);
      server.listMailboxPaths = async () => (await list()).map((path) => (path === 'INBOX' ? path : `INBOX.${path}`));
    }
    server.moveMessages = async (uids, dest) => {
      await server.copyMessages(uids, dest);
      throw new IMAPError('NO delete refused', 'MOVE_FAILED');
    };

    await expect(strategy.apply('INBOX', [2], FINANCE)).rejects.toThrow('delete refused');
    expect(server.messageCount(finance)).toBe(2); // message 1 and message 2, each once
    expect(server.messageCount('INBOX')).toBe(1);
  });
});

describe('native Important remains independent of category label strategies', () => {
  const IMPORTANT = { slug: 'important', name: 'Important' };
  const providers = [
    { host: 'imap.sarv.com', options: { keywords: true } },
    { host: 'imap.gmail.com', options: { gmailLabels: true } },
    { host: 'imap.example.test', options: { keywords: false } },
  ];
  it.each(providers)('uses native UID-bound toggles on $host without copying or creating Importance folders', async ({ host, options }) => {
    const server = await makeServer(options);
    await server.selectFolder('INBOX');
    await server.addFlags([1], ['promotions', '\\Flagged']);
    const native = vi.spyOn(server, 'setImportance');
    const strategy = await resolveLabelStrategy(server, host, 'copy');
    await strategy.apply('INBOX', [1], IMPORTANT);
    await strategy.apply('INBOX', [1], IMPORTANT); // safe replay
    let row = (await server.fetchFlagsOnly([1]))[0];
    expect(row.flags).toEqual(expect.arrayContaining(['promotions', '\\Flagged']));
    expect(options.gmailLabels ? row.labels : row.flags).toContain('Important');
    await strategy.remove('INBOX', [1], IMPORTANT);
    await strategy.remove('INBOX', [1], IMPORTANT); // safe replay
    row = (await server.fetchFlagsOnly([1]))[0];
    expect(options.gmailLabels ? row.labels : row.flags).not.toContain('Important');
    expect(row.flags).toEqual(expect.arrayContaining(['promotions', '\\Flagged']));
    expect(native.mock.calls).toEqual([[[1], true, 1], [[1], true, 1], [[1], false, 1], [[1], false, 1]]);
    expect(server.callCount('createMailbox')).toBe(0);
    expect(server.callCount('copyMessages')).toBe(0);
    expect(server.callCount('moveMessages')).toBe(0);
    expect(server.messageCount('INBOX')).toBe(2);
  });
  it.each(providers)('never creates, migrates, or renames Importance folders on $host', async ({ host, options }) => {
    const server = await makeServer(options);
    server.addFolder('Sarv Inbox');
    server.addFolder('Sarv Inbox/Important');
    const strategy = await resolveLabelStrategy(server, host, 'copy');
    await strategy.apply('INBOX', [1], IMPORTANT);
    await strategy.migrate?.(IMPORTANT);
    await strategy.rename(IMPORTANT, { slug: 'important', name: 'Priority' });
    await strategy.rename(FINANCE, IMPORTANT);
    expect(server.callCount('createMailbox')).toBe(0);
    expect(server.callCount('deleteMailbox')).toBe(0);
    expect(server.callCount('renameMailbox')).toBe(0);
    expect(await server.listMailboxPaths()).toContain('Sarv Inbox/Important');
  });
  it.each(['missing writer', 'missing identity'])('fails visibly on %s before mutating mailbox content', async (missing) => {
    const server = await makeServer({ gmailLabels: true });
    if (missing === 'missing writer') (server as any).setImportance = undefined;
    else vi.spyOn(server, 'getCurrentMailboxState').mockReturnValue(null as any);
    const strategy = await resolveLabelStrategy(server, 'imap.gmail.com', 'copy');
    await expect(strategy.apply('INBOX', [1], IMPORTANT)).rejects.toThrow('importance sync is unavailable');
    await expect(strategy.remove('INBOX', [1], IMPORTANT)).rejects.toThrow('importance sync is unavailable');
    expect(server.callCount('copyMessages')).toBe(0);
    expect(server.callCount('createMailbox')).toBe(0);
  });
  it('propagates a refused native mutation and passes the selected mailbox identity', async () => {
    const server = await makeServer({ keywords: true });
    server.addFolder('Other', { uidValidity: 42 });
    server.addMessages('Other', 1);
    const native = vi.spyOn(server, 'setImportance').mockRejectedValue(new Error('Native STORE refused'));
    const strategy = await resolveLabelStrategy(server, 'imap.sarv.com', 'copy');
    await expect(strategy.apply('Other', [1], IMPORTANT)).rejects.toThrow('Native STORE refused');
    expect(native).toHaveBeenCalledWith([1], true, 42);
    expect(server.callCount('addFlags')).toBe(0);
  });
});

describe('Gmail category matching is per message and replay-safe', () => {
  it('applies only to unlabelled UIDs and removes each UID actual labels without deleting mail', async () => {
    const server = await makeServer({ gmailLabels: true });
    const fetch = vi.spyOn(server, 'fetchFlagsOnly').mockResolvedValue([
      { uid: 1, flags: [], labels: ['Finance', '\\Inbox', 'Personal Project'] },
      { uid: 2, flags: [] },
    ]);
    const copy = vi.spyOn(server, 'copyMessages');
    const remove = vi.spyOn(server, 'removeGmailLabels');
    const strategy = await resolveLabelStrategy(server, 'imap.gmail.com', 'copy');
    await strategy.apply('INBOX', [1, 2], FINANCE);
    await strategy.apply('INBOX', [1, 2], FINANCE);
    expect(copy).toHaveBeenCalledExactlyOnceWith([2], 'Sarv Inbox/Finance');
    await strategy.remove('INBOX', [1, 2], FINANCE);
    expect(remove.mock.calls).toEqual([
      [[1], ['Sarv Inbox/Finance', 'Finance']],
      [[2], ['Sarv Inbox/Finance']],
    ]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(server.callCount('deleteMessages')).toBe(0);
  });
});

it('never removes Gmail labels from unselected intermediate UIDs returned by a ranged FLAGS fetch', async () => {
  const server = await makeServer({ gmailLabels: true });
  server.addMessages('INBOX', 1);
  vi.spyOn(server, 'fetchFlagsOnly').mockResolvedValue([
    { uid: 1, flags: [], labels: ['Finance'] },
    { uid: 2, flags: [], labels: ['Finance', 'Unselected'] },
    { uid: 3, flags: [], labels: ['Finance'] },
  ]);
  const remove = vi.spyOn(server, 'removeGmailLabels');
  const strategy = await resolveLabelStrategy(server, 'imap.gmail.com', 'copy');
  await strategy.remove('INBOX', [1, 3], FINANCE);
  expect(remove.mock.calls.map(([uids]) => uids)).toEqual([[1], [3]]);
});

it('refuses a missing selected Gmail UID before applying or removing any labels', async () => {
  const server = await makeServer({ gmailLabels: true });
  vi.spyOn(server, 'fetchFlagsOnly').mockResolvedValue([{ uid: 1, flags: [], labels: ['Finance'] }]);
  const copy = vi.spyOn(server, 'copyMessages');
  const remove = vi.spyOn(server, 'removeGmailLabels');
  const strategy = await resolveLabelStrategy(server, 'imap.gmail.com', 'copy');
  await expect(strategy.apply('INBOX', [1, 3], FINANCE)).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
  await expect(strategy.remove('INBOX', [1, 3], FINANCE)).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
  expect(server.callCount('createMailbox')).toBe(0);
  expect(copy).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});
