import { describe, expect, it } from 'vitest';

import { isAddressedTo, isAutomatedSender, isMalformedSender } from '../../../src/utils/automated-sender';

// What breaks if this file fails: mail from people at mail.com or mail.ru, and from small
// firms the user writes with, loses "Needs response" and gets no drafted reply; or a
// machine gets an answer nobody reads.

describe('isAutomatedSender', () => {
  // Breaks: everybody with an address at a provider whose name is one of the words is a robot.
  it.each(['anna@mail.com', 'ivan@mail.ru', 'kim@email.com', 'jo@mail.co.uk', 'ana@info.de', 'tom@notmail.vendor.com', 'boss@company.test'])(
    '%s is a person', (address) => {
      expect(isAutomatedSender(address)).toBe(false);
    });

  // Breaks: bulk senders ask for replies again. The words count in front of a domain.
  it.each(['anna@mail.vendor.com', 'x@email.shop.co.uk', 'team@em12.vendor.com', 'Hi@News.Vendor.com', 'info@studio.test', 'billing@firm.test', 'alerts-eu@bank.test'])(
    '%s is taken for a machine without history', (address) => {
      expect(isAutomatedSender(address)).toBe(true);
    });

  // Breaks: a client whose only mailbox is info@ never shows as waiting for an answer.
  it.each(['info@studio.test', 'hello@firm.test', 'anna@mail.vendor.com'])('%s is a person once the user has written to them', (address) => {
    expect(isAutomatedSender(address, true)).toBe(false);
  });

  // Breaks: the app drafts answers to mailboxes that by their own name take none.
  it.each(['noreply@firm.test', 'jira.no-reply@firm.test', 'donotreply@firm.test', 'do-not-reply@firm.test', 'MAILER-DAEMON@firm.test', 'postmaster@firm.test', 'bounces+12@firm.test', 'bounce@firm.test'])(
    '%s stays a machine whatever the history', (address) => {
      expect(isAutomatedSender(address, true)).toBe(true);
    });

  // Breaks: a display name that leaked into the address field gets a reply sent to it.
  it.each(['"Anthropic', '', null, undefined, '@firm.test', 'anna@'])('%s is no address to answer', (address) => {
    expect(isMalformedSender(address)).toBe(true);
    expect(isAutomatedSender(address, true)).toBe(true);
  });

  it('has nothing against an ordinary address, nor a host without a public suffix', () => {
    expect(isMalformedSender('anna@firm.test')).toBe(false);
    expect(isAutomatedSender('anna@localhost')).toBe(false);
  });
});

describe('isAddressedTo', () => {
  // Breaks: mail to joann@ counts as mail to ann@, or mail to the user's own plus-address
  // does not count as theirs.
  it.each<[string | null, string[], boolean]>([
    ['Ann <ann@firm.test>, bob@firm.test', ['ann@firm.test'], true],
    ['joann@firm.test', ['ann@firm.test'], false],
    ['ANN+shop@Firm.test', ['ann@firm.test'], true],
    ['ann@firm.test', ['ann+shop@firm.test'], true],
    ['second@firm.test', ['ann@firm.test', 'second@firm.test'], true],
    ['ann@other.test', ['ann@firm.test'], false],
    ['ann@firm.test', [], false],
    ['ann@firm.test', [''], false],
    [null, ['ann@firm.test'], false],
  ])('%s for %j is %s', (header, own, expected) => {
    expect(isAddressedTo(header, own)).toBe(expected);
  });
});
