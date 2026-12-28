import { beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: the AI judges a mailbox by the wrong person — mail to a
// second account is "not for you", or a mail that greets the user by name is not seen.

const account = vi.hoisted(() => ({ identity: { email: '', name: '', aliases: [] as string[], sendAs: [] as string[] | null } }));
vi.mock('../../../../electron/services/accounts-registry', () => ({ resolveAccountIdentity: () => account.identity }));

import { mailboxIdentity } from '../../../../electron/services/mailbox-identity';

beforeEach(() => { account.identity = { email: '', name: '', aliases: [], sendAs: [] }; });

describe('mailboxIdentity', () => {
  // Breaks: the profile address from Settings stands in for the account's own again.
  it('is the account itself; the profile only adds its name', () => {
    account.identity = { email: ' Ben@Second.test ', name: 'Ben', aliases: ['ben@second.test', 'asha@first.test'], sendAs: [] };
    expect(mailboxIdentity({}, { email: 'profile@elsewhere.test', name: 'Benjamin Roy' })).toEqual({
      email: 'ben@second.test', name: 'Ben', names: ['Ben', 'Benjamin Roy'],
      // Never the user's OTHER accounts: mail to them is not addressed to this one.
      addresses: ['ben@second.test'], aliasesKnown: true,
    });
  });

  // Breaks: mail to a send-as address of the account is "not for you": it loses "Needs
  // response", the AI drafts no answer, and reads the user as somebody else in To.
  it('has the send-as addresses of the account, each once', () => {
    account.identity = { email: 'ben@second.test', name: '', aliases: ['asha@first.test'], sendAs: ['Sales@Second.test ', 'BEN@second.test'] };
    expect(mailboxIdentity({})).toMatchObject({ addresses: ['ben@second.test', 'sales@second.test'], aliasesKnown: true });
  });

  // Breaks: a database that is busy for a moment reads as "has no aliases", and mail to one is judged as not theirs.
  it('says when the send-as addresses could not be read', () => {
    account.identity = { email: 'ben@second.test', name: '', aliases: [], sendAs: null };
    expect(mailboxIdentity({})).toMatchObject({ email: 'ben@second.test', addresses: ['ben@second.test'], aliasesKnown: false });
  });

  it('takes the profile for what the account does not say', () => {
    expect(mailboxIdentity({}, { email: 'Profile@Elsewhere.test', name: ' Ben ' }))
      .toEqual({ email: 'profile@elsewhere.test', name: 'Ben', names: ['Ben'], addresses: ['profile@elsewhere.test'], aliasesKnown: true });
  });

  // Breaks: an unknown address becomes a guess, and every answer of the model is overruled.
  it('stays unknown when nothing is known', () => {
    expect(mailboxIdentity({})).toEqual({ email: '', name: '', names: [], addresses: [], aliasesKnown: true });
  });
});
