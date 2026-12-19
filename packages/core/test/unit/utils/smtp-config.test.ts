import { describe, expect, it } from 'vitest';

import { deriveSmtpFromImap, effectiveSmtpConfig } from '../../../src/utils/smtp-config';

// What breaks if this file fails: the main process connects another account's
// sending (its outbox has a send due) to a different server than the window
// would — or to any server at all for an account whose sending was never set
// up. The window and main read an account's sending settings through this ONE
// rule; main passes it its own registry row, whose configs are plain records.

const PASSWORD_ROW = {
  id: 'acct-b',
  email: 'b@example.org',
  imapConfig: { host: 'imap.example.org', port: 993, username: 'b@example.org' } as Record<string, unknown>,
  smtpConfig: { host: 'mail.example.org', port: 587, secure: false, username: 'b@example.org', password: '' } as Record<string, unknown>,
  smtpConfigured: true,
};

describe('effectiveSmtpConfig over a registry row', () => {
  it('uses the stored sending settings of a password account that set sending up', () => {
    expect(effectiveSmtpConfig(PASSWORD_ROW)).toEqual(PASSWORD_ROW.smtpConfig);
  });

  // Breaks: a background connect for an account whose sending was never
  // verified dials whatever settings happen to be stored.
  it('has none for a password account that never set sending up', () => {
    expect(effectiveSmtpConfig({ ...PASSWORD_ROW, smtpConfigured: false })).toBeNull();
    expect(effectiveSmtpConfig({ ...PASSWORD_ROW, smtpConfig: null })).toBeNull();
  });

  // Breaks: an OAuth account sends through a stored (possibly crossed-over)
  // config instead of its own provider's server.
  it('derives an OAuth account\'s sending from its provider, whatever is stored', () => {
    const row = {
      ...PASSWORD_ROW,
      imapConfig: { host: 'imap.gmail.com', username: 'b@gmail.com', authMethod: 'oauth2', oauthProvider: 'gmail' },
      smtpConfig: { host: 'smtp.sarv.com', username: 'b@gmail.com' },
      smtpConfigured: false,
    };
    expect(effectiveSmtpConfig(row)).toEqual({
      host: 'smtp.gmail.com', port: 465, secure: true, username: 'b@gmail.com', password: '', from: 'b@gmail.com',
      authMethod: 'oauth2', oauthProvider: 'gmail',
    });
  });

  it('has none without an incoming server and user name', () => {
    expect(effectiveSmtpConfig(null)).toBeNull();
    expect(effectiveSmtpConfig(undefined)).toBeNull();
    expect(effectiveSmtpConfig({ ...PASSWORD_ROW, imapConfig: null })).toBeNull();
    expect(effectiveSmtpConfig({ ...PASSWORD_ROW, imapConfig: { host: 'imap.example.org' } })).toBeNull();
  });
});

describe('deriveSmtpFromImap', () => {
  // A host that merely contains a provider's domain is not that provider.
  it('maps known providers by domain and others by imap. → smtp.', () => {
    expect(deriveSmtpFromImap({ host: 'imap.gmail.com', username: 'a@gmail.com' }).host).toBe('smtp.gmail.com');
    expect(deriveSmtpFromImap({ host: 'imap.acme.com', username: 'a@acme.com' }).host).toBe('smtp.acme.com');
    expect(deriveSmtpFromImap({ host: 'mail.example.org', username: 'a@example.org' }).host).toBe('mail.example.org');
    expect(deriveSmtpFromImap({ host: '', username: 'a@example.org' }).host).toBe('');
  });

  it('never carries a password over', () => {
    expect(deriveSmtpFromImap({ host: 'imap.example.org', username: 'a@example.org' }).password).toBe('');
  });
});
