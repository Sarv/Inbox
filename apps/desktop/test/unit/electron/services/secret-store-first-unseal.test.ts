import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * CASA 6.7.1: access to the OS key store is recorded. The credential vault and
 * the database key write one `[SecretAccess]` line the first time a run opens
 * them; so must the other stores sealed with the same envelope — the OAuth
 * token store, the AI key store and the saved IMAP sign-in (the last-good
 * connect config, password included).
 *
 * What breaks if this file fails: one of those stores is opened with no
 * record in app.log, the record says nothing about how it was protected, a
 * line is written on every read (the token store is read on every connect),
 * or the line carries what the store holds.
 */

const h = vi.hoisted(() => ({ userData: '', lines: [] as string[] }));

vi.mock('electron', () => ({
  app: { getPath: () => h.userData, getName: () => 'Sarv Inbox Test', isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (s: string) => Buffer.from(`${process.platform === 'linux' ? 'v11' : ''}enc(${s})`, 'utf8'),
    decryptString: (b: Buffer) => /^(?:v11)?enc\((.*)\)$/s.exec(b.toString('utf8'))![1],
  },
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('@sarvinbox/core', async (orig) => ({
  ...(await orig<typeof import('@sarvinbox/core')>()),
  createLogger: (name: string) => {
    const write = (level: string) => (...args: unknown[]) => { h.lines.push(`${level} [${name}] ${args.map(String).join(' ')}`); };
    return { info: write('INFO'), warn: write('WARN'), error: write('ERROR'), debug: write('DEBUG'), trace: write('TRACE') };
  },
}));

const SECRETS = ['tok-access-SENTINEL', 'tok-refresh-SENTINEL', 'sk-ai-SENTINEL', 'imap-pw-SENTINEL', 'me@example.org', 'imap.example.org'];

/** Fresh store modules: "first time this run" is module state of the envelope. */
async function fresh() {
  vi.resetModules();
  const db = await import('../../../../electron/services/__testing__/fake-core-db');
  db.resetFakeCoreDb();
  const { sealJson } = await import('../../../../electron/services/safe-storage-envelope');
  return {
    db,
    sealJson,
    oauth: await import('../../../../electron/services/oauth-token-store'),
    ai: await import('../../../../electron/services/ai-secret-store'),
    imap: await import('../../../../electron/services/imap-account-store'),
  };
}

const unsealLines = () => h.lines.filter((line) => line.includes('[SecretAccess]'));

beforeAll(() => { h.userData = mkdtempSync(join(tmpdir(), 'sarvinbox-first-unseal-')); });
beforeEach(() => {
  h.lines.length = 0;
  rmSync(h.userData, { recursive: true, force: true });
  mkdirSync(h.userData, { recursive: true });
});
afterAll(() => { rmSync(h.userData, { recursive: true, force: true }); });

describe('[SecretAccess] first-unseal line for every sealed secret store', () => {
  it('OAuth token store: one line naming the store and its protection, then none', async () => {
    const { db, sealJson, oauth } = await fresh();
    db.setBlob('oauth-accounts', sealJson([{ provider: 'gmail', email: 'me@example.org', accessToken: 'tok-access-SENTINEL', refreshToken: 'tok-refresh-SENTINEL', accessExpiresAt: 1, updatedAt: 1 }]));
    await oauth.loadAccounts();
    await oauth.loadAccounts();
    expect(unsealLines()).toEqual(['INFO [oauth-token-store] [SecretAccess] Opened the OAuth token store (first time this run): protection=os-key-store']);
  });

  it('AI key store: one line, however often a key is read', async () => {
    const { db, sealJson, ai } = await fresh();
    db.setBlob('ai-secrets', sealJson({ openai: 'sk-ai-SENTINEL' }));
    await ai.getAllAiSecrets();
    await ai.listAiSecretIds();
    expect(unsealLines()).toEqual(['INFO [ai-secret-store] [SecretAccess] Opened the AI key store (first time this run): protection=os-key-store']);
  });

  // The fallback is recorded as such (Linux with no keyring): what CASA asks is how it was protected.
  it('saved IMAP sign-in: one line, saying when it was the marked plaintext fallback', async () => {
    const { db, imap } = await fresh();
    db.setBlob('imap-account', Buffer.from(`PLAIN1:${JSON.stringify({ host: 'imap.example.org', username: 'me@example.org', password: 'imap-pw-SENTINEL' })}`, 'utf8'));
    await imap.loadImapAccount();
    await imap.loadImapAccount();
    expect(unsealLines()).toEqual(['INFO [imap-account-store] [SecretAccess] Opened the saved IMAP sign-in (first time this run): protection=marked-plaintext']);
  });

  // Breaks: a store that could NOT be opened is recorded as opened.
  it('writes no access line for a store that could not be opened', async () => {
    const { db, imap } = await fresh();
    db.setBlob('imap-account', Buffer.from('GARBAGE', 'utf8'));
    await expect(imap.loadImapAccount()).resolves.toBeNull();
    expect(unsealLines()).toEqual([]);
  });

  // Multi-store: each store is recorded once, on its own line.
  it('records each store once, and never what any of them holds', async () => {
    const { db, sealJson, oauth, ai, imap } = await fresh();
    db.setBlob('oauth-accounts', sealJson([{ provider: 'gmail', email: 'me@example.org', accessToken: 'tok-access-SENTINEL', refreshToken: 'tok-refresh-SENTINEL', accessExpiresAt: 1, updatedAt: 1 }]));
    db.setBlob('ai-secrets', sealJson({ openai: 'sk-ai-SENTINEL' }));
    db.setBlob('imap-account', sealJson({ host: 'imap.example.org', username: 'me@example.org', password: 'imap-pw-SENTINEL' }));
    await oauth.loadAccounts();
    await ai.getAllAiSecrets();
    await imap.loadImapAccount();
    expect(unsealLines().map((line) => /Opened the (.+) \(first/.exec(line)?.[1])).toEqual(['OAuth token store', 'AI key store', 'saved IMAP sign-in']);
    for (const secret of SECRETS) expect(h.lines.filter((line) => line.includes(secret))).toEqual([]);
  });
});
