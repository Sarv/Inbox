import { describe, expect, it } from 'vitest';

import { peopleOnMessage, replyRecipients } from '../../../../src/utils/reply-recipients';

// Who a reply is addressed to. Wrong here and a reply goes to the wrong
// people — or, replying to our own sent message (the follow-up "Follow up"
// button), straight back to ourselves.

const ME = 'me@example.com';
const incoming = { fromAddress: 'alice@example.com', toAddress: 'Me <me@example.com>, bob@example.com', ccAddress: 'carol@example.com' };
const sent = { fromAddress: 'Me@Example.com', toAddress: 'Alice <alice@example.com>, me@example.com', ccAddress: 'carol@example.com, ME@example.com' };

describe('replyRecipients', () => {
  // Plain reply answers the sender only.
  it('replies to the sender of someone else\'s message', () => {
    expect(replyRecipients(incoming, 'reply', ME)).toEqual({ to: 'alice@example.com', cc: '' });
  });

  // Reply All keeps everyone else, minus us and the sender (already in To).
  it('reply-all copies everyone but us and the sender', () => {
    expect(replyRecipients(incoming, 'replyAll', ME)).toEqual({ to: 'alice@example.com', cc: 'bob@example.com, carol@example.com' });
  });

  // Our own message: back to the people we wrote to, never to ourselves.
  it('replies to our own message\'s recipients, case-insensitively', () => {
    expect(replyRecipients(sent, 'reply', ME)).toEqual({ to: 'Alice <alice@example.com>', cc: '' });
    expect(replyRecipients(sent, 'replyAll', ME)).toEqual({ to: 'Alice <alice@example.com>', cc: 'carol@example.com' });
  });

  // Unknown own address (not configured yet): behave as before, answer the sender.
  it('answers the sender when our address is unknown', () => {
    expect(replyRecipients({ fromAddress: 'alice@example.com' }, 'replyAll', '')).toEqual({ to: 'alice@example.com', cc: '' });
  });

  it('excludes the owning account and its aliases, retaining an unrelated account as an intentional recipient', () => {
    const source = { fromAddress: 'client@example.com', toAddress: 'owner@work.test, alias@work.test, active@home.test', ccAddress: 'ALIAS@work.test, teammate@work.test' };
    expect(replyRecipients(source, 'replyAll', 'owner@work.test', ['owner@work.test', 'alias@work.test'])).toEqual({
      to: 'client@example.com', cc: 'active@home.test, teammate@work.test',
    });
  });

  it('deduplicates the sender and To/Cc case-insensitively without losing the first recipient spelling', () => {
    expect(replyRecipients({ fromAddress: 'Alice <ALICE@example.com>',
      toAddress: 'alice@example.com, Bob <bob@example.com>, BOB@example.com, me@example.com',
      ccAddress: 'BOB@example.com, Carol <carol@example.com>, CAROL@example.com, ALICE@example.com',
    }, 'replyAll', ME)).toEqual({ to: 'Alice <ALICE@example.com>', cc: 'Bob <bob@example.com>, Carol <carol@example.com>' });
  });

  it.each(['reply', 'replyAll'] as const)('follows up an own send-as alias in %s mode', mode => {
    const source = { fromAddress: 'Sales <SALES@work.test>', toAddress: 'client@example.com, owner@work.test, sales@work.test, CLIENT@example.com',
      ccAddress: 'client@example.com, other@example.com, SALES@work.test' };
    expect(replyRecipients(source, mode, 'owner@work.test', ['sales@work.test'])).toEqual({
      to: 'client@example.com', cc: mode === 'replyAll' ? 'other@example.com' : '',
    });
  });

  it.each(['reply', 'replyAll'] as const)('answers external Cc when a self-sent alias message has no external To (%s)', mode => {
    expect(replyRecipients({ fromAddress: 'sales@work.test', toAddress: 'owner@work.test, sales@work.test', ccAddress: 'client@example.com, CLIENT@example.com' },
      mode, 'owner@work.test', ['sales@work.test'])).toEqual({ to: 'client@example.com', cc: '' });
  });

  // The answer went to the no-reply From; the address asked for was never used.
  // Two addresses, as the row will hold them once every Reply-To is stored.
  it('answers every Reply-To address instead of the sender', () => {
    const ticket = { ...incoming, replyTo: 'help@shop.test, desk@shop.test' };
    expect(replyRecipients(ticket, 'reply', ME)).toEqual({ to: 'help@shop.test, desk@shop.test', cc: '' });
    // Nobody twice, and the sender not copied: they asked for answers elsewhere.
    expect(replyRecipients({ ...ticket, toAddress: 'me@example.com, HELP@shop.test, bob@example.com, alice@example.com' }, 'replyAll', ME))
      .toEqual({ to: 'help@shop.test, desk@shop.test', cc: 'bob@example.com, carol@example.com' });
  });

  // A Reply-To that is the user's own alias would send the answer to themselves.
  it('answers the sender when the Reply-To is one of our own addresses', () => {
    expect(replyRecipients({ ...incoming, replyTo: 'Alias@example.com' }, 'reply', ME, ['alias@example.com'])).toEqual({ to: 'alice@example.com', cc: '' });
  });

  // Our own sent mail carries our Reply-To: a follow-up goes to the people, not there.
  it('keeps the people we wrote to when our own message has a Reply-To', () => {
    expect(replyRecipients({ ...sent, replyTo: 'crm@tools.test' }, 'replyAll', ME)).toEqual({ to: 'Alice <alice@example.com>', cc: 'carol@example.com' });
  });

  // Every answer went to bare addresses: the people read "customer@shop.test" where every other mail app writes their name.
  it('keeps the names the message gives, written so that the field can hold them', () => {
    const named = { fromAddress: 'jane@example.org', fromName: 'Doe, Jane', toAddress: 'me@example.com, "Rao, Priya" <priya@example.org>', ccAddress: '"J. Lee" <lee@example.org>' };
    expect(replyRecipients(named, 'replyAll', ME)).toEqual({ to: '"Doe, Jane" <jane@example.org>', cc: '"Rao, Priya" <priya@example.org>, "J. Lee" <lee@example.org>' });
    // A Reply-To person is not the sender: only a name written there is theirs.
    expect(replyRecipients({ ...named, replyTo: 'desk@example.org' }, 'reply', ME).to).toBe('desk@example.org');
    expect(replyRecipients({ ...named, fromName: 'jane@example.org' }, 'reply', ME).to).toBe('jane@example.org');
  });

  // Breaks (W27): the names of a mail as it is stored, in lists of their own, are lost.
  it('finds the names a synced message keeps beside its addresses', () => {
    const synced = { fromAddress: 'jane@example.org', fromName: 'Jane', toAddress: 'me@example.com, priya@example.org', toNames: 'Me, Priya', ccAddress: 'lee@example.org', ccNames: 'Lee, J.' };
    expect(replyRecipients(synced, 'replyAll', ME)).toEqual({ to: 'Jane <jane@example.org>', cc: 'Priya <priya@example.org>, "Lee, J." <lee@example.org>' });
  });

  // Breaks (LT-064): one "Singh, Neha" among the people of a mail, and Reply All goes to
  // all of them without a name.
  it('keeps every name when some of them hold a comma', () => {
    const synced = { fromAddress: 'jane@example.org', fromName: 'Jane', toAddress: 'me@example.com, neha@example.org, raj@example.org', toNames: '"Kapoor, Asha", "Singh, Neha", Raj' };
    expect(replyRecipients(synced, 'replyAll', ME)).toEqual({ to: 'Jane <jane@example.org>', cc: '"Singh, Neha" <neha@example.org>, Raj <raj@example.org>' });
  });

  it('plain reply to an incoming message does not add other recipients', () => {
    expect(replyRecipients(incoming, 'reply', ME, ['alias@example.com'])).toEqual({ to: 'alice@example.com', cc: '' });
  });
});

describe('peopleOnMessage', () => {
  // Breaks: on a mailing list "@anna" offers nobody, though Anna wrote the message that is answered.
  it('has the sender too when answers go elsewhere, and never the user', () => {
    const fromList = { fromAddress: 'anna@example.com', fromName: 'Anna Bee', replyTo: 'list@lists.test', toAddress: 'list@lists.test, me@example.com', ccAddress: 'bob@example.com' };
    expect(peopleOnMessage(fromList, ME)).toEqual(['list@lists.test', 'bob@example.com', 'Anna Bee <anna@example.com>']);
    expect(peopleOnMessage({ ...fromList, replyTo: 'Anna@example.com' }, ME)).toEqual(['Anna Bee <Anna@example.com>', 'list@lists.test', 'bob@example.com']);
    expect(peopleOnMessage(sent, 'other@example.com', [ME])).toEqual(['Alice <alice@example.com>', 'carol@example.com']);
  });
});
