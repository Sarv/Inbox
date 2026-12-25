// Learning from stored mail in pieces: what the user did with it, and how they
// write to each person. Drafts copy the second, automatic actions use the first.
import type Sqlite from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentRepository, type WrittenMailByPerson } from '../../src/repositories/agent-repository';
import { AIRepository } from '../../src/repositories/ai-repository';
import { newMigratedDb } from '../../src/test-support/test-db';

const ME = 'me@our-company.example';
const NOW = 1_790_000_000;

let db: Sqlite.Database;
let repo: AgentRepository;
beforeEach(() => {
  db = newMigratedDb();
  repo = new AgentRepository(() => db);
  const folder = db.prepare('INSERT INTO folders (id, name, path, special_use, last_sync_time) VALUES (?, ?, ?, ?, ?)');
  // A server that names its folders in German, and one that puts them under INBOX.
  folder.run('inbox', 'INBOX', 'INBOX', '\\Inbox', NOW);
  folder.run('sent', 'Gesendet', 'Gesendet', '\\Sent', NOW);
  folder.run('sent2', 'Sent', 'INBOX.Sent', null, NOW);
  folder.run('news', 'Newsletters', 'Newsletters', null, NOW);
  db.prepare("INSERT INTO threads (id, subject, first_message_id, last_message_id, last_message_date) VALUES ('t', 's', '1', '1', 1)").run();
});
afterEach(() => { db.close(); });

interface Mail { from?: string; to?: string; folder?: string; tags?: string; date?: number; body?: string; reply?: boolean; at?: number }
const store = (id: string, mail: Mail = {}) => {
  db.prepare(`INSERT INTO emails (id, message_id, thread_id, folder_id, uid, tags, subject, from_address, to_address, date, clean_body, raw_body,
      clean_body_len, content_type, content_hash, in_reply_to, created_at, updated_at)
    VALUES (@id, @id, 't', @folder, 1, @tags, 's', @from, @to, @date, @body, '', LENGTH(@body), 'text', @id, @reply, @at, @at)`).run({
    id, folder: mail.folder ?? 'inbox', tags: mail.tags ?? '|INBOX|', from: mail.from ?? 'someone@client.example', to: mail.to ?? ME,
    date: mail.date ?? NOW, body: mail.body ?? 'text', reply: mail.reply ? '<p>' : null, at: mail.at ?? NOW,
  });
};
const wrote = (id: string, to: string, body: string, over: Mail = {}) =>
  store(id, { from: ME, to, folder: 'sent', tags: '|Gesendet|', body, ...over });
const person = (email: string) =>
  db.prepare("INSERT INTO sender_stats (id, email, domain, first_seen) VALUES (?, ?, 'x', 1)").run(email, email);
const remembered = (email: string) => db.prepare('SELECT greeting, closing, tone FROM sender_stats WHERE email = ?').get(email) as {
  greeting: string | null; closing: string | null; tone: string | null;
};
const actions = () => db.prepare('SELECT action_type AS action, sender_address AS person FROM user_action_log ORDER BY id').all();

/** The whole run as main does it, with the number of pauses it offered. */
const learn = (own: string | string[] = ME) => {
  const written: WrittenMailByPerson = new Map();
  let pauses = 0;
  const finish = <T>(steps: Generator<void, T>): T => {
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
      pauses += 1;
    }
  };
  const history = finish(repo.historySteps(own, written));
  return { history, styles: finish(repo.senderMemorySteps(written)), pauses };
};

describe('the Sent folder, by its role', () => {
  // Breaks: on a server whose Sent folder is not called "Sent", drafts never
  // learn how the user writes, and nobody the user answered counts as answered.
  it('is found whatever the server calls it', () => {
    person('bob@client.example');
    person('carol@client.example');
    wrote('w1', 'Bob <bob@client.example>', 'Dear Bob,\nCould you sign it?\nSincerely,\nMe', { reply: true });
    wrote('w2', 'carol@client.example', 'Hey Carol,\nCheers,\nMe', { folder: 'sent2', tags: '|INBOX.Sent|Archive|' });
    expect(learn()).toMatchObject({ history: { totalEmails: 2, actionsCreated: 1 }, styles: 2 });
    expect(remembered('bob@client.example')).toEqual({ greeting: 'Dear Bob,', closing: 'Sincerely,', tone: 'formal' });
    expect(remembered('carol@client.example')).toEqual({ greeting: 'Hey Carol,', closing: 'Cheers,', tone: 'casual' });
    // Sent mail that also lies in the archive is not mail the user archived.
    expect(actions()).toEqual([{ action: 'reply', person: 'bob@client.example' }]);
  });
});

describe('how the user writes to a person', () => {
  // Breaks: a draft to one person opens with the greeting used for another whose
  // address merely contains theirs, or with a colleague's from a shared mailbox.
  it('comes from the user\'s own mail to exactly that person', () => {
    ['bob@client.example', 'jimbob@client.example', 'ann@client.example'].forEach(person);
    wrote('w1', 'jimbob@client.example, "Ann, HR" <ANN@client.example>', 'Hey you two,\nCheers,');
    store('w2', { from: 'colleague@our-company.example', to: 'bob@client.example', folder: 'sent', tags: '|Gesendet|', body: 'Hello Bob,\nRegards,' });
    expect(learn().styles).toBe(2);
    expect(remembered('jimbob@client.example').greeting).toBe('Hey you two,');
    expect(remembered('ann@client.example').greeting).toBe('Hey you two,');
    expect(remembered('bob@client.example').greeting).toBeNull();
    // The same mail is the user's own once that address is one of theirs.
    expect(learn([ME, 'Colleague@our-company.example']).styles).toBeGreaterThan(0);
    expect(remembered('bob@client.example').greeting).toBe('Hello Bob,');
  });

  // Breaks: a greeting from years ago wins over last week's, because older mail
  // was downloaded later.
  it('takes the ten latest messages by date, whatever order they arrived in', () => {
    person('bob@client.example');
    wrote('latest', 'bob@client.example', 'Hi Bob,\nCheers,', { date: NOW });
    for (let i = 1; i <= 90; i += 1) wrote(`old${i}`, 'bob@client.example', 'Dear Mr Bob,\nSincerely,', { date: NOW - i * 86_400 });
    learn();
    // One casual against nine formal: the greeting is the latest, the tone is most of them.
    expect(remembered('bob@client.example')).toEqual({ greeting: 'Hi Bob,', closing: 'Cheers,', tone: 'formal' });
  });

  // Breaks: every day the bodies of all the user's sent mail are read again.
  it('is left alone until there is new mail to them', () => {
    person('bob@client.example');
    person('carol@client.example');
    const later = Math.floor(Date.now() / 1000) + 60;
    wrote('w1', 'bob@client.example', 'Hi Bob,\nThanks,');
    wrote('w2', 'carol@client.example', 'Hi Carol,\nThanks,');
    expect(learn().styles).toBe(2);
    const bodies = vi.spyOn(repo as any, 'bodiesOf');
    expect(learn().styles).toBe(0);
    expect(bodies).not.toHaveBeenCalled();
    wrote('w3', 'bob@client.example', 'Hey Bob,\nCheers,', { date: NOW + 60, at: later });
    expect(learn().styles).toBe(1);
    expect(bodies).toHaveBeenCalledTimes(1);
    expect(remembered('bob@client.example').greeting).toBe('Hey Bob,');
  });

  // Breaks: a person whose mail was listed before its text was downloaded is
  // "remembered" as nothing, and stays that way.
  it('waits for the text of a message that is only listed yet', () => {
    person('bob@client.example');
    wrote('w1', 'bob@client.example', '');
    expect(learn().styles).toBe(0);
    expect(remembered('bob@client.example')).toEqual({ greeting: null, closing: null, tone: null });
    db.prepare("UPDATE emails SET clean_body = 'Hi Bob,\nThanks,' WHERE id = 'w1'").run();
    expect(learn().styles).toBe(1);
    expect(remembered('bob@client.example').greeting).toBe('Hi Bob,');
  });

  it('is not kept for an address nothing else is known about', () => {
    wrote('w1', 'stranger@client.example', 'Hi,\nThanks,');
    expect(learn()).toMatchObject({ styles: 0 });
    expect(db.prepare('SELECT COUNT(*) FROM sender_stats').pluck().get()).toBe(0);
  });
});

describe('what the user did with stored mail', () => {
  // Breaks: with the "read" rows left out, five deleted newsletters out of fifty
  // read ones look like "always deletes these", and AI Assist deletes the next
  // one by itself for a user who allowed it to clear mail away.
  it('keeps the read mail that the share of deleted mail is taken over', () => {
    new AIRepository(() => db, () => { throw new Error('not read here'); }).upsertCategoryDefinition({ slug: 'weekly_reads', name: 'Weekly' });
    for (let i = 0; i < 45; i += 1) store(`kept${i}`, { tags: '|INBOX|read|weekly_reads|' });
    for (let i = 0; i < 5; i += 1) store(`gone${i}`, { tags: '|Trash|read|weekly_reads|' });
    learn();
    const deleted = repo.getCategoryActionCorrelation('weekly_reads').find(({ action }) => action === 'delete');
    expect(deleted?.rate ?? 0).toBeLessThan(0.2);
    const readiness = repo.getCategoryReadiness().find(({ slug }) => slug === 'weekly_reads')!;
    expect(readiness.dominantAction === 'delete' && readiness.ready).toBe(false);
  });

  // Breaks: a run that was cut off (the app was closed) leaves history half
  // learned for good, or counts the first half twice the next day.
  it('goes on where it was cut off, without counting anything twice', () => {
    for (let i = 0; i < 600; i += 1) store(`m${i}`, { tags: i % 2 ? '|INBOX|read|starred|' : '|INBOX|' });
    const cut = repo.historySteps();
    cut.next();
    expect(actions()).toHaveLength(250);
    expect(learn().history).toMatchObject({ totalEmails: 600, actionsCreated: 350 });
    expect(learn().history).toMatchObject({ actionsCreated: 0, sendersProcessed: 0 });
    expect(actions()).toHaveLength(600);
  });

  // Breaks: the app stands still while a large mailbox is learned from.
  it('reads the mailbox once, in pieces, for the history and the writing styles together', () => {
    ['bob', 'carol', 'dave'].forEach((name) => person(`${name}@client.example`));
    for (let i = 0; i < 1_000; i += 1) store(`m${i}`, { tags: '|INBOX|read|' });
    ['bob', 'carol', 'dave'].forEach((name) => wrote(name, `${name}@client.example`, 'Hi,\nThanks,'));
    const pages = vi.spyOn(repo as any, 'storedMailPages');
    const { pauses, styles } = learn();
    expect(pages).toHaveBeenCalledTimes(1);
    expect(styles).toBe(3);
    // Four between five pages of mail, and one after each person.
    expect(pauses).toBe(4 + 3);
  });
});

describe('whether there is something to learn from', () => {
  // Breaks: a new account is learned from while only its first Inbox mail is
  // here, and then not again until the next day.
  it('waits for the first mail, and for the Sent folder', () => {
    db.prepare('UPDATE folders SET last_sync_time = NULL').run();
    expect(repo.learningState()).toBe('waiting');
    store('m1');
    expect(repo.learningState()).toBe('waiting');
    db.prepare("UPDATE folders SET last_sync_time = ? WHERE id = 'sent2'").run(NOW);
    expect(repo.learningState()).toBe('ready');
  });

  it('does not wait for a Sent folder the account does not have', () => {
    store('m1');
    db.prepare("DELETE FROM folders WHERE id IN ('sent', 'sent2')").run();
    expect(repo.learningState()).toBe('ready');
  });
});
