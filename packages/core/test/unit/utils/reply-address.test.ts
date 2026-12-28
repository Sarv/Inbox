// Who a reply goes to, for the reply boxes and for the AI's drafts. If these
// fail, answers go to a box nobody reads, back to the user, or to a stranger.
import { describe, expect, it } from 'vitest';

import { answersAnotherDomain, askedForElsewhere, otherAddresses, replyAddresses, senderAddressOf } from '../../../src/utils/reply-address';

const OWN = ['Me@Mine.test', 'sales@mine.test'];
const mail = { fromAddress: 'Tickets <no-reply@shop.test>', toAddress: 'me@mine.test, bob@x.test', ccAddress: 'carol@x.test' };

describe('replyAddresses', () => {
  // The common case must not change: no Reply-To, answer the sender.
  it('answers the sender when there is no usable Reply-To', () => {
    for (const replyTo of [undefined, null, '', '  ', 'undisclosed', 'helpdesk@', '<>']) {
      expect(replyAddresses({ ...mail, replyTo }, OWN)).toEqual(['no-reply@shop.test']);
    }
  });

  // A ticket system's From is a box nobody reads: the answer was lost there.
  it('answers every Reply-To address, once, and not the sender', () => {
    expect(replyAddresses({ ...mail, replyTo: 'help@shop.test, "Desk, Second" <desk@shop.test>, HELP@shop.test' }, OWN))
      .toEqual(['help@shop.test', 'desk@shop.test']);
  });

  // Mail that asks for answers at the user's own address (their list, their form) must not reply to themselves.
  it('leaves the user\'s own addresses out of the Reply-To', () => {
    expect(replyAddresses({ ...mail, replyTo: 'ME@mine.test, help@shop.test' }, OWN)).toEqual(['help@shop.test']);
    expect(replyAddresses({ ...mail, replyTo: 'me@mine.test, SALES@mine.test' }, OWN)).toEqual(['no-reply@shop.test']);
  });

  // Following up on one's own mail must reach the people it was written to, not its Reply-To.
  it('keeps the people the user wrote to when following up on a sent message', () => {
    const sent = { fromAddress: 'sales@mine.test', replyTo: 'archive@crm.test', toAddress: 'Ann <ann@x.test>, me@mine.test, ANN@x.test', ccAddress: 'bob@x.test' };
    expect(replyAddresses(sent, OWN)).toEqual(['ann@x.test']);
    expect(replyAddresses({ ...sent, toAddress: 'me@mine.test' }, OWN)).toEqual(['bob@x.test']);
  });

  // A web form mails the site owner From their own address with the visitor in Reply-To:
  // without this the reply had no recipient at all.
  it('answers the visitor of a web form that writes from the user\'s own address', () => {
    const form = { fromAddress: 'me@mine.test', toAddress: 'me@mine.test', replyTo: 'visitor@x.test' };
    expect(replyAddresses(form, OWN)).toEqual(['visitor@x.test']);
    expect(replyAddresses({ ...form, replyTo: null }, OWN)).toEqual([]);
  });

  // An account whose address is not known yet still answers the sender.
  it('works without own addresses', () => {
    expect(replyAddresses({ fromAddress: 'ann@x.test' })).toEqual(['ann@x.test']);
  });
});

describe('answersAnotherDomain', () => {
  // The warning on an AI draft: missing, the user approves a reply that leaves the company unseen;
  // shown for help@mail.acme.co.uk, it cries wolf and is ignored.
  it('is true only when an answer leaves the sender\'s organisation', () => {
    const from = { fromAddress: 'Ann <ann@mail.acme.co.uk>' };
    expect(answersAnotherDomain(from, ['help@ACME.co.uk'])).toBe(false);
    expect(answersAnotherDomain(from, ['help@acme.co.uk', 'ann@gmail.com'])).toBe(true);
    expect(answersAnotherDomain(from, ['help@other.co.uk'])).toBe(true);
    // Two sites of one hosting service are two strangers.
    expect(answersAnotherDomain({ fromAddress: 'a@one.github.io' }, ['b@two.github.io'])).toBe(true);
    // A domain with no public suffix (an office server) matches only itself.
    expect(answersAnotherDomain({ fromAddress: 'a@office' }, ['b@office'])).toBe(false);
    expect(answersAnotherDomain({ fromAddress: 'a@office' }, ['b@shop'])).toBe(true);
    expect(answersAnotherDomain(from, [])).toBe(false);
  });

  // Recorded on purpose: two strangers at one mail provider share a domain, so
  // this must never be what lets a reply go out by itself (the pipeline's gate
  // compares the addresses).
  it('does not tell two people at one mail provider apart', () => {
    expect(answersAnotherDomain({ fromAddress: 'alice@gmail.com' }, ['stranger@gmail.com'])).toBe(false);
  });
});

// If this is wrong, the reply box hides that a message chose where its answer goes,
// or claims it of people the user chose.
describe('askedForElsewhere', () => {
  const message = { fromAddress: 'Alice <alice@gmail.com>', replyTo: 'Alice@Gmail.com, "The Desk" <Desk@shop.test>, box@gmail.com' };
  it('is the Reply-To addresses among the recipients, without the sender', () => {
    expect(askedForElsewhere(message, ['alice@gmail.com', 'desk@shop.test', 'box@gmail.com', 'mine@work.test'])).toEqual(['desk@shop.test', 'box@gmail.com']);
    expect(askedForElsewhere(message, ['alice@gmail.com', 'mine@work.test'])).toEqual([]);
    expect(askedForElsewhere({ fromAddress: 'alice@gmail.com' }, ['desk@shop.test'])).toEqual([]);
  });
});

describe('the address helpers', () => {
  // A From the parser cannot read is still shown and answered as it stands.
  it('reads the sender\'s address, or keeps the text when there is none', () => {
    expect(senderAddressOf({ fromAddress: 'Ann <ann@x.test>' })).toBe('ann@x.test');
    expect(senderAddressOf({ fromAddress: '   ' })).toBe('');
  });

  // Reply All must not write to one person twice.
  it('keeps the first spelling of each address and drops the excepted ones', () => {
    expect(otherAddresses(['Ann@x.test', 'ann@X.test', 'bob@x.test'], ['bob@x.test'])).toEqual(['Ann@x.test']);
  });
});
