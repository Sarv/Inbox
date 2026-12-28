/**
 * Accounts registry — the durable, main-owned list of configured mail accounts
 * and which one is active. Lives in the `account_registry` table of the core DB
 * (`sarvinbox-core.db`, see core-db.ts), so it survives a localStorage wipe that
 * used to silently drop accounts (Gmail vanished though its DB + tokens survived).
 *
 * The renderer HYDRATES from `accounts:list` on startup and MIRRORS every change
 * back via `accounts:save`; main also SEEDS it from the durable secret stores on
 * startup so an account is recoverable even with no localStorage at all.
 *
 * SECRETS NEVER LAND IN THIS TABLE. IMAP/SMTP passwords + OAuth tokens live in
 * the credential vault / oauth-token store (now also core-DB blobs). Account
 * configs are secret-stripped defensively before every write.
 */
import { existsSync, unlinkSync } from 'fs';
import { join } from 'path';

import { accountLogLabel, accountIdFor, errorDiagnostic, oauthImapPreset, createLogger, senderNameFor, UserFacingError, type OAuthProviderId, type SavedMailServer } from '@sarvinbox/core';
import { app } from 'electron';

import { aliasesOf } from '../../src/store/identities';
import { getAccountIdForStorage } from '../shared';

import { loadPrimaryAccountId } from './accounts-runtime';
import { getCoreDb, getMeta, readAppSetting, readMeta, setMeta, writeMeta, coreDbExists, hasBlob } from './core-db';
import { parseTextList, REMOVED_ACCOUNTS_META_KEY } from './core-db-keys';
import { loadImapAccount } from './imap-account-store';
import { loadAccounts as loadOAuthAccounts } from './oauth-token-store';

// Re-exported so existing importers (accounts-handlers, main) keep one import
// site. These now live in core-db (shared across all core-DB-backed stores).
export {
  getAllAppSettings,
  setAppSetting,
  deleteAppSetting,
  writeAppSetting,
  isMigrationDone,
  markMigrationDone,
} from './core-db';

const logger = createLogger('accounts-registry');

const ACTIVE_META_KEY = 'active_account_id';

/**
 * The persisted (non-secret) shape of an account — mirrors the renderer's
 * `StoredAccount`. `imapConfig`/`smtpConfig` are stored as JSON so no field is
 * lost across the round-trip; a few fields are also denormalized into columns.
 */
export interface RegistryAccount {
  id: string;
  email: string;
  name?: string;
  imapConfig: Record<string, any> | null;
  smtpConfig: Record<string, any> | null;
  smtpConfigured: boolean;
  color?: string;
  includeInUnified?: boolean;
  backgroundSync?: boolean;
  notify?: boolean;
  /**
   * The addresses the user may send as from this account. Only the window's
   * snapshot (`accounts:save`) and its answer (`accounts:list`) carry them:
   * they are kept beside the row, and read with {@link readAccountAliases}.
   */
  identities?: string[];
}

const OAUTH_PROVIDERS: readonly OAuthProviderId[] = ['gmail', 'microsoft', 'yahoo', 'sarv'];

/**
 * The OAuth grant a registry account signs in with — `{ provider, email }` as
 * the oauth-token-store keys it — or null for a password account (or a config
 * too malformed to trust; sign-out must never act on a guess).
 */
export function oauthIdentityOf(
  account: Pick<RegistryAccount, 'imapConfig'> | undefined,
): { provider: OAuthProviderId; email: string } | null {
  const cfg = account?.imapConfig;
  if (!cfg || cfg.authMethod !== 'oauth2') return null;
  const provider = cfg.oauthProvider as OAuthProviderId;
  const email = typeof cfg.username === 'string' ? cfg.username : '';
  if (!OAUTH_PROVIDERS.includes(provider) || !email) return null;
  return { provider, email };
}

// Secret fields that must NEVER be written to the registry (they live in the
// vault / oauth-token-store). Kept in sync with the renderer's SECRET_KEYS.
const SECRET_KEYS = ['password', 'accessToken', 'refreshToken'] as const;

/** A shallow copy of a config object with every secret field removed. */
function stripSecrets(config: Record<string, any> | null | undefined): Record<string, any> | null {
  if (!config) return null;
  const clean: Record<string, any> = { ...config };
  for (const k of SECRET_KEYS) delete clean[k];
  return clean;
}

function rowToAccount(row: any): RegistryAccount {
  const parse = (s: string | null): Record<string, any> | null => {
    if (!s) return null;
    try { return JSON.parse(s); } catch { return null; }
  };
  return {
    id: row.id,
    email: row.email,
    name: row.name || undefined,
    imapConfig: parse(row.imap_config),
    smtpConfig: parse(row.smtp_config),
    smtpConfigured: !!row.smtp_configured,
    color: row.color ?? undefined,
    includeInUnified: row.include_in_unified == null ? undefined : !!row.include_in_unified,
    backgroundSync: row.background_sync == null ? undefined : !!row.background_sync,
    notify: row.notify == null ? undefined : !!row.notify,
  };
}

/**
 * All accounts in the registry, THROWING if the registry cannot be read.
 *
 * Use this — never the swallowing `listRegistryAccounts` — anywhere the answer
 * decides what to DELETE. An unreadable registry and an empty one are the same
 * value (`[]`) but opposite facts: "there are no accounts" licenses a cleanup,
 * "I could not find out" must stop it. Conflating them once deleted two live
 * mailbox DBs, because a native-module load failure made every account look
 * like it had been removed.
 */
export function readRegistryAccounts(): RegistryAccount[] {
  const rows = getCoreDb().prepare('SELECT * FROM account_registry ORDER BY created_at ASC').all();
  return rows.map(rowToAccount);
}

/**
 * Is `accountId` one of the configured accounts? Read with the THROWING
 * {@link readRegistryAccounts}: "I could not read the registry" surfaces as an
 * error, never as "not configured" (nor as "configured").
 *
 * The one membership check for anything that opens a mailbox database or
 * resolves a named account, so every such path refuses the same ids: a removed
 * account's id arriving late, a mistyped one, or one never added.
 */
export function isRegisteredAccountId(accountId: string): boolean {
  if (typeof accountId !== 'string' || accountId === '') return false;
  return readRegistryAccounts().some((account) => account.id === accountId);
}

/** All accounts in the registry (secrets already excluded). `[]` if the read
 *  fails — only safe for callers that merely DISPLAY or hydrate. */
export function listRegistryAccounts(): RegistryAccount[] {
  try {
    return readRegistryAccounts();
  } catch (e) {
    logger.error('[Registry] list failed:', e);
    return [];
  }
}

// ===== Send-as aliases ========================================================
//
// The extra addresses the user may send as from an account (Settings, Accounts,
// Send-as addresses). They are the user's own addresses as much as the account's
// is, and main needs them to know that: before it lets mail name an address, and
// for the AI, spam and invitation code. One value for each account, beside its
// row, so no schema change is needed.
const aliasesKey = (accountId: string): string => `send_as_aliases:${accountId}`;

/**
 * The send-as aliases of one account, as the user typed them (compare them
 * lowercased), without its own address. THROWS when the store cannot be read:
 * "could not find out" must not answer "has none".
 */
export function readAccountAliases(accountId: string): string[] {
  const raw = accountId ? readMeta(aliasesKey(accountId)) : null;
  if (!raw) return [];
  try {
    const saved: unknown = JSON.parse(raw);
    return Array.isArray(saved) ? saved.filter((alias): alias is string => typeof alias === 'string') : [];
  } catch {
    return []; // read, but not a list: the window's next snapshot writes it anew
  }
}

/** Keep `identities` (own address or not) as the account's aliases. THROWS on a failed write. */
function writeAccountAliases(accountId: string, email: string, identities: readonly unknown[]): void {
  const aliases = aliasesOf(email, identities.filter((address): address is string => typeof address === 'string'));
  const value = aliases.length ? JSON.stringify(aliases) : null;
  if (value !== readMeta(aliasesKey(accountId))) writeMeta(aliasesKey(accountId), value);
}

// ===== Removed accounts (tombstones) ==========================================
//
// `accounts:remove` drops the registry row early, but the window keeps the
// account in its own list until the removal returns — which waits for the
// provider to confirm the OAuth sign-out. Any snapshot the window mirrors in that
// time (`accounts:save` after a reconnect or a sending-setup change) used to
// upsert the row straight back, and on the next launch the removed account was
// "configured" again: in the switcher, in every all-accounts loop, its database
// recreated on first touch. A token still on disk did the same through seeding.
//
// So a removed id is remembered, durably, and every upsert drops it. Only adding
// that account again through the add flow (accounts:setActive with a verified
// `adding`) clears it.
//
// Read and written LOUDLY (`readMeta` / `writeMeta`): a list that could not be
// read is not an empty list. Read as empty, it let a removed id back in (an id
// change, a seed, a snapshot), and `markAccountRemoved` then wrote a list of one
// over every other removal. So each of these THROWS when the store cannot be read
// or written, and its caller refuses what it was about to do.
/** Tombstones kept; the oldest goes first. A re-add clears its own anyway. */
const MAX_REMOVED_IDS = 200;

function readRemovedAccountIds(): string[] {
  return parseTextList(readMeta(REMOVED_ACCOUNTS_META_KEY));
}

function writeRemovedAccountIds(ids: string[]): void {
  writeMeta(REMOVED_ACCOUNTS_META_KEY, ids.length ? JSON.stringify(ids.slice(-MAX_REMOVED_IDS)) : null);
}

/**
 * Remember that `id` was removed, so no snapshot or seed can re-add it. THROWS
 * when the list cannot be read or written — it never writes over removals it
 * could not read.
 */
export function markAccountRemoved(id: string): void {
  if (!id) return;
  writeRemovedAccountIds([...readRemovedAccountIds().filter((removed) => removed !== id), id]);
}

/** Forget `id`'s removal: the user is adding that account again. THROWS like markAccountRemoved. */
export function clearAccountRemoved(id: string): void {
  if (!id) return;
  const ids = readRemovedAccountIds();
  if (ids.includes(id)) writeRemovedAccountIds(ids.filter((removed) => removed !== id));
}

/** Whether `id` was removed and not added again since. THROWS when that cannot be read. */
export function isAccountRemoved(id: string): boolean {
  return !!id && readRemovedAccountIds().includes(id);
}

/**
 * Insert or update ONE account (by id). Secrets are stripped before writing.
 * A removed account (see the tombstones above) is not written. THROWS when the
 * removed-account list cannot be read, or the row cannot be written.
 */
export function upsertRegistryAccount(a: RegistryAccount): void {
  if (!a?.id || !a.email) return;
  if (isAccountRemoved(a.id)) {
    logger.info('[Registry] not re-adding a removed account', accountLogLabel(a.id));
    return;
  }
  writeRegistryRow(a);
}

function writeRegistryRow(a: RegistryAccount): void {
  const imap = stripSecrets(a.imapConfig);
  const smtp = stripSecrets(a.smtpConfig);
  const now = Date.now();
  getCoreDb()
    .prepare(
      `INSERT INTO account_registry
         (id, email, name, imap_config, smtp_config, smtp_configured, auth_method,
          oauth_provider, color, include_in_unified, background_sync, notify, created_at, updated_at)
       VALUES
         (@id, @email, @name, @imap_config, @smtp_config, @smtp_configured, @auth_method,
          @oauth_provider, @color, @include_in_unified, @background_sync, @notify, @now, @now)
       ON CONFLICT(id) DO UPDATE SET
         email=@email, name=@name, imap_config=@imap_config, smtp_config=@smtp_config,
         smtp_configured=@smtp_configured, auth_method=@auth_method, oauth_provider=@oauth_provider,
         color=@color, include_in_unified=@include_in_unified, background_sync=@background_sync,
         notify=@notify, updated_at=@now`,
    )
    .run({
      id: a.id,
      email: a.email,
      name: a.name ?? null,
      imap_config: imap ? JSON.stringify(imap) : null,
      smtp_config: smtp ? JSON.stringify(smtp) : null,
      smtp_configured: a.smtpConfigured ? 1 : 0,
      auth_method: (imap?.authMethod as string) ?? null,
      oauth_provider: (imap?.oauthProvider as string) ?? null,
      color: a.color ?? null,
      include_in_unified: a.includeInUnified === false ? 0 : 1,
      background_sync: a.backgroundSync === false ? 0 : 1,
      notify: a.notify === false ? 0 : 1,
      now,
    });
}

/**
 * The id main derives for an account from its OWN saved address and server:
 * `accountIdFor(username, host)` — the id the add flow mints, the one a sign-in
 * proof names (account-add-proof) and the one seeding uses. The username is the
 * IMAP login, else the address, exactly as the window's canonicalization reads
 * them. Null when the config names no server or no login: an id that cannot be
 * derived is nobody's canonical id.
 */
export function derivedAccountId(account: Pick<RegistryAccount, 'email' | 'imapConfig'> | null | undefined): string | null {
  const cfg = account?.imapConfig;
  const host = typeof cfg?.host === 'string' ? cfg.host : '';
  const login = typeof cfg?.username === 'string' ? cfg.username : '';
  const username = login || (typeof account?.email === 'string' ? account.email : '');
  if (!host.trim() || !username.trim()) return null;
  return accountIdFor(username, host);
}

/** What a snapshot mirror did: the ids it newly registered, and the ids it left out. */
export interface RegistrySnapshotResult {
  added: string[];
  refused: string[];
}

const recordedText = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null;
const sameText = (a: unknown, b: unknown): boolean =>
  typeof a === 'string' && typeof b === 'string' && a.trim().toLowerCase().replace(/\.$/, '') === b.trim().toLowerCase().replace(/\.$/, '');

/**
 * `a` as the window sent it, but with the mailbox its registry row already
 * records: the address, the IMAP user name and the incoming server. The
 * window's mirror renames accounts and changes their settings (and the port or
 * connection security of their server); it never re-points an account at
 * another mailbox. An account's database holds ITS server's UIDs, folder state
 * and queued changes, and connect-owner.ts trusts these three fields to decide
 * whose mailbox a connect may fill — so they change only when an account is
 * added. `changed` says whether the window had asked for another one.
 */
function withRecordedMailbox(a: RegistryAccount, recorded: RegistryAccount): { account: RegistryAccount; changed: boolean } {
  const email = recordedText(recorded.email);
  const login = recordedText(recorded.imapConfig?.username);
  const host = recordedText(recorded.imapConfig?.host);
  const sent = a.imapConfig;
  const changed = (email !== null && !sameText(a.email, email))
    || (login !== null && !sameText(sent?.username, login))
    || (host !== null && !sameText(sent?.host, host));
  if (!changed) return { account: a, changed };
  const imapConfig = sent
    ? { ...sent, ...(login !== null ? { username: login } : {}), ...(host !== null ? { host } : {}) }
    : recorded.imapConfig;
  return { account: { ...a, email: email ?? a.email, imapConfig }, changed };
}

/**
 * Mirror the window's account list into the registry (`accounts:save`).
 *
 * Upsert-only: it NEVER deletes rows the snapshot omits — a transiently-empty
 * renderer registry (the very bug this table fixes) must not be able to wipe the
 * durable list. Explicit removal goes through `removeRegistryAccount`. Removed
 * accounts (tombstones) are dropped from the snapshot.
 *
 * A row the registry already holds is updated as the window sends it (a rename,
 * the order, its settings), except for the mailbox it names: its address, user
 * name and incoming server stay as recorded (`withRecordedMailbox`) — another
 * server is another account. A NEW id is written only when it is an account main
 * saw sign in: `mayAdd(id)` (the sign-in proof, account-add-proof) and the row
 * is that account — its id is the one main derives from the row's own address
 * and server. Every other gate (accounts:setActive, ensureAccountRuntime, the
 * named-account resolver) trusts this table, so a row the window could write
 * for any id would walk that id past all of them. Anything else is left out and
 * reported in `refused`.
 *
 * Each row's `identities` are kept as that account's send-as aliases. A row
 * without them, or without a name, leaves the saved ones alone: the window sends
 * none for an account it had to add again and knows nothing more about. An empty
 * list, or an empty name, is the user's choice and is stored.
 *
 * THROWS when the registry cannot be read or written: "could not save" must not
 * answer "saved", and "could not read" must not decide which ids are new.
 */
export function upsertRegistryAccounts(
  accounts: RegistryAccount[],
  mayAdd: (accountId: string) => boolean,
): RegistrySnapshotResult {
  const result: RegistrySnapshotResult = { added: [], refused: [] };
  if (!Array.isArray(accounts) || accounts.length === 0) return result;
  // Removed accounts are dropped from the snapshot (read once, not per row).
  const removed = new Set(readRemovedAccountIds());
  const kept = accounts.filter((a) => !a?.id || !removed.has(a.id));
  if (kept.length < accounts.length) {
    logger.info(`[Registry] snapshot mirror skipped ${accounts.length - kept.length} removed account(s)`);
  }
  const known = new Map(readRegistryAccounts().map((a) => [a.id, a]));
  const rows: RegistryAccount[] = [];
  const keptMailbox: string[] = [];
  for (const a of kept) {
    if (!a?.id || typeof a.id !== 'string' || !a.email) continue;
    const recorded = known.get(a.id);
    if (!recorded) {
      if (derivedAccountId(a) !== a.id || !mayAdd(a.id)) {
        result.refused.push(a.id);
        continue;
      }
      known.set(a.id, a); // a duplicate row in the same snapshot is an update
      result.added.push(a.id);
      rows.push(a);
      continue;
    }
    const { account, changed } = withRecordedMailbox(a, recorded);
    if (changed) keptMailbox.push(a.id);
    rows.push({ ...account, name: account.name ?? recorded.name });
  }
  if (result.refused.length) {
    logger.warn(
      `[Registry] snapshot mirror left out ${result.refused.length} account(s) main never saw sign in:`,
      result.refused.map((id) => accountLogLabel(id)).join(', '),
    );
  }
  if (keptMailbox.length) {
    logger.warn(
      `[Registry] snapshot mirror kept the recorded address, user name and incoming server of ${keptMailbox.length} account(s):`,
      keptMailbox.map((id) => accountLogLabel(id)).join(', '),
    );
  }
  if (rows.length === 0) return result;
  getCoreDb().transaction((list: RegistryAccount[]) => {
    for (const a of list) {
      writeRegistryRow(a);
      if (Array.isArray(a.identities)) writeAccountAliases(a.id, a.email, a.identities);
    }
  })(rows);
  return result;
}

/** Permanently remove one account row and its send-as aliases (on account deletion). Idempotent. */
export function removeRegistryAccount(id: string): void {
  if (!id) return;
  try {
    getCoreDb().prepare('DELETE FROM account_registry WHERE id = ?').run(id);
    if (getRegistryActiveAccountId() === id) setRegistryActiveAccountId(null);
    writeMeta(aliasesKey(id), null);
  } catch (e) {
    logger.error('[Registry] remove failed:', e);
  }
}

export function getRegistryActiveAccountId(): string | null {
  return getMeta(ACTIVE_META_KEY);
}

/**
 * The persisted active-account pointer, THROWING when it cannot be read (where
 * `getRegistryActiveAccountId` answers null). For a caller that may write the
 * value it read back (accounts:setActive's undo): a pointer it could not read
 * must not be restored as "none".
 */
export function readRegistryActiveAccountId(): string | null {
  return readMeta(ACTIVE_META_KEY);
}

export function setRegistryActiveAccountId(id: string | null): void {
  setMeta(ACTIVE_META_KEY, id);
}

/**
 * Persist the active-account pointer, THROWING when the core DB cannot be
 * written (`setRegistryActiveAccountId` only logs). For the window's own mirror
 * of it (`accounts:setActivePointer`), which is told whether it was saved.
 */
export function writeRegistryActiveAccountId(id: string | null): void {
  writeMeta(ACTIVE_META_KEY, id);
}

// ===== Account-id canonicalization (accounts:rekey) ===========================

/** Whether two rows record the same mailbox: the same address, IMAP user name and incoming server. */
function sameMailbox(a: RegistryAccount, b: RegistryAccount): boolean {
  const login = (account: RegistryAccount): unknown => recordedText(account.imapConfig?.username) ?? account.email;
  return sameText(a.email, b.email) && sameText(login(a), login(b)) && sameText(a.imapConfig?.host, b.imapConfig?.host);
}

/** The rows an id change joins: `oldId`'s, and `newId`'s when it already has one (always the same mailbox). */
export interface RekeyRows {
  source: RegistryAccount;
  target: RegistryAccount | null;
}

/**
 * The registry rows of an id change from `oldId` to `newId`, when it is the
 * one-time canonicalization it claims to be — and a THROW otherwise, before
 * anything has moved. The change is allowed only when:
 *   - `oldId` is a configured account (read loudly: an unreadable registry
 *     refuses, never guesses);
 *   - `newId` is exactly the id main derives from that row's own address and
 *     server (`derivedAccountId`), the id the window's canonicalization asks for;
 *   - `newId` is not a removed account, and is either not configured or
 *     configured for the SAME mailbox — the same address, IMAP user name and
 *     incoming server (`target`). Such a row is a second record of this very
 *     account: one startup seeding wrote from the saved sign-in before the
 *     window canonicalized, or one an earlier attempt registered before it
 *     stopped (rekeyAccount writes the new row first). Refusing it would leave
 *     the account on its old id forever.
 * An id change moves `oldId`'s saved password, cached attachments, mail
 * database and primary pointer onto `newId`. Without these checks the window
 * could name ANOTHER account as `newId`: `oldId`'s password dropped, its
 * attachments merged into the other account's, and — `oldId` being the
 * primary — the other account pointed at `oldId`'s mail. Which of the two ids
 * holds a mail database is the caller's to check (rekeyAccount never puts one
 * over another).
 */
export function rekeySourceAccount(oldId: string, newId: string): RekeyRows {
  if (typeof oldId !== 'string' || typeof newId !== 'string' || !oldId || !newId) {
    throw new UserFacingError('Both account ids are required.');
  }
  const accounts = readRegistryAccounts();
  const source = accounts.find((a) => a.id === oldId);
  if (!source) throw new UserFacingError('That account is not configured.');
  if (derivedAccountId(source) !== newId) {
    throw new UserFacingError('That is not the id this account is saved under.');
  }
  const target = accounts.find((a) => a.id === newId) ?? null;
  if ((target && !sameMailbox(source, target)) || isAccountRemoved(newId)) {
    throw new UserFacingError('That id already belongs to another account.');
  }
  return { source, target };
}

/**
 * Register `newId` with the saved settings of `source`, whose data an id change
 * is about to move there (see rekeySourceAccount); a row `newId` already had
 * (the same mailbox) takes them. THROWS on a failed read or write. The old row
 * is left in place, as the window's mirror always left it.
 *
 * Its send-as aliases are COPIED, joined with any `newId` had: the change may
 * still fail, and the old id then goes on being the account. Once the mail has
 * moved, {@link forgetRekeyedAliases} drops the old id's.
 */
export function registerRekeyedAccount(source: RegistryAccount, newId: string): void {
  const aliases = [...readAccountAliases(newId), ...readAccountAliases(source.id)];
  getCoreDb().transaction(() => {
    writeRegistryRow({ ...source, id: newId });
    if (!aliases.length || source.id === newId) return;
    writeAccountAliases(newId, source.email, aliases);
  })();
}

/**
 * Drop the send-as aliases still kept under an id whose account has moved to a
 * new one: its row stays, so they would count as the user's own after the
 * account is removed. Never throws, because the id change is already done.
 */
export function forgetRekeyedAliases(oldId: string): void {
  try {
    writeMeta(aliasesKey(oldId), null);
  } catch (error) {
    logger.warn('[Registry] The send-as addresses of a former account id stay behind:', accountLogLabel(oldId), errorDiagnostic(error));
  }
}

/**
 * The address-shaped names an account signs in or sends as, its send-as aliases
 * included, lowercased. THROWS when the aliases cannot be read.
 */
function addressesOf(account: RegistryAccount): string[] {
  return [account.email, account.imapConfig?.username, ...readAccountAliases(account.id)]
    .filter((value): value is string => typeof value === 'string' && value.includes('@'))
    .map((value) => value.trim().toLowerCase());
}

/**
 * The addresses of EVERY configured account, its send-as aliases included,
 * lowercased. THROWS when the registry or the aliases cannot be read: the
 * contact directory asks this before letting mail name an address, and "could
 * not find out" must not answer "not ours".
 */
export function readOwnAddresses(): Set<string> {
  return new Set(readRegistryAccounts().flatMap(addressesOf));
}

/**
 * The name the user gave themselves in Settings (Profile Information, Full
 * Name), or null. THROWS when the settings cannot be read; a saved blob that
 * will not parse holds no name.
 */
function readProfileName(): string | null {
  const raw = readAppSetting('sarvinbox-settings');
  if (!raw) return null;
  try {
    const name = (JSON.parse(raw) as { profileName?: unknown } | null)?.profileName;
    return typeof name === 'string' && name.trim() ? name.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Every own address with the name its contact should carry and its mail should
 * show (`senderNameFor`): the account's own name, else the user's Full Name from
 * Settings, else null (no name). A shared mailbox (support@, info@) does not get
 * the person's name. THROWS when the registry or the settings cannot be read, so
 * a caller that rewrites contacts from this changes nothing then.
 */
export function readOwnAddressNames(): Map<string, string | null> {
  const profileName = readProfileName();
  const own = new Map<string, string | null>();
  for (const account of readRegistryAccounts()) {
    for (const address of addressesOf(account)) {
      own.set(address, own.get(address) ?? senderNameFor(address, account.name, profileName));
    }
  }
  return own;
}

/**
 * The name to put beside `address` in the From of mail that account `accountId`
 * sends, or null for none. The sending account's own row decides: the same
 * address may be configured twice, with two names. With no account id (the
 * start-up slot) every own address is asked. THROWS like readOwnAddressNames.
 */
export function readSenderName(accountId: string | null, address: string): string | null {
  const account = accountId ? readRegistryAccounts().find((row) => row.id === accountId) : undefined;
  if (account) return senderNameFor(address, account.name, readProfileName());
  return readOwnAddressNames().get(address.trim().toLowerCase()) ?? null;
}

export interface AccountIdentity {
  email: string;
  name: string;
  /** Every configured account's address, then their send-as aliases, lowercased. */
  aliases: string[];
  /** The send-as aliases of THIS account alone, as typed; null when they could not be read. */
  sendAs?: string[] | null;
}

/** The send-as aliases of each of `accounts`; null, and a log line, when they cannot be read: an identity is best effort. */
function sendAsAliasesOf(accounts: RegistryAccount[]): Map<string, string[]> | null {
  try {
    return new Map(accounts.map((account) => [account.id, readAccountAliases(account.id)]));
  } catch (error) {
    logger.warn('[Registry] The send-as addresses could not be read:', errorDiagnostic(error));
    return null;
  }
}

/**
 * Resolve the user's OWN identity — their address, display name, and every
 * known alias — for a given per-account `storage`. THE single source of truth
 * for "who are we", used by every pipeline path (init, post-sync,
 * categorization, drafting) so they can never disagree.
 *
 * Order, authoritative first:
 *   1. The registry account that owns this `storage` — its IMAP username /
 *      OAuth email, i.e. the actual login = the user's real address.
 *   2. The active registry account, when the storage can't be mapped (the
 *      legacy single-account default slot maps to no id).
 *   3. A sole registry account (single-account install).
 *   4. The legacy per-DB `accounts` table (pre-registry installs).
 *
 * It deliberately does NOT fall back to an arbitrary Sent message's
 * `from_address`: that used to pick up vendor / no-reply senders (e.g.
 * "no-reply@kekamail.com") and poison self-detection and sender memory. An
 * EMPTY identity is safe — the "is this addressed to me" heuristics simply skip
 * — whereas a WRONG identity is actively corrupting, so we return '' rather
 * than guess.
 */
export function resolveAccountIdentity(storage?: unknown): AccountIdentity {
  const accounts = listRegistryAccounts();
  const sendAs = sendAsAliasesOf(accounts);
  const registryAliases = [...new Set([...accounts.map((a) => a.email), ...[...(sendAs?.values() ?? [])].flat()].filter(Boolean).map((e) => e.toLowerCase()))];

  const owning = (): RegistryAccount | undefined => {
    const id = getAccountIdForStorage((storage as any) ?? null) ?? getRegistryActiveAccountId();
    if (id) { const m = accounts.find((a) => a.id === id); if (m) return m; }
    if (accounts.length === 1) return accounts[0];
    return undefined;
  };

  const acct = owning();
  if (acct?.email) {
    return {
      email: acct.email,
      name: acct.name || '',
      aliases: registryAliases.length ? registryAliases : [acct.email.toLowerCase()],
      sendAs: sendAs && (sendAs.get(acct.id) ?? []),
    };
  }

  // Legacy fallback: the per-DB `accounts` table (older single-account installs
  // that predate the registry).
  try {
    const rows = (storage as any)?.db?.prepare?.('SELECT email, name FROM accounts')?.all?.() as
      | Array<{ email?: string; name?: string }>
      | undefined;
    if (rows?.length) {
      return {
        email: rows[0].email || '',
        name: rows[0].name || '',
        aliases: rows.map((r) => r.email).filter(Boolean).map((e) => (e as string).toLowerCase()),
      };
    }
  } catch { /* table absent or empty — fall through */ }

  return { email: '', name: '', aliases: registryAliases };
}

/** Convenience: just the user's own address for `storage`. See resolveAccountIdentity. */
export function resolveAccountEmail(storage?: unknown): string {
  return resolveAccountIdentity(storage).email;
}

/**
 * The address of exactly the account `accountId` (its own registry row), or ''
 * when the id is missing, not in the registry, or the registry can't be read.
 *
 * The STRICT sibling of `resolveAccountEmail`: no active-account or
 * sole-account fallback. Use it wherever the answer picks the mailbox an action
 * lands in, such as whose OAuth grant to act with. A missing address only skips
 * the action; a guessed one performs it on another user's mailbox.
 */
export function registryAccountEmail(accountId: string | null | undefined): string {
  if (!accountId) return '';
  return listRegistryAccounts().find((a) => a.id === accountId)?.email ?? '';
}

/**
 * The IMAP server exactly the account `accountId` was saved with, for what must
 * be known before its first connection. Null when that is not known (no such
 * account, no server saved, a registry that cannot be read): never a guess.
 */
export function savedImapServer(accountId: string | null | undefined): SavedMailServer | null {
  const config = accountId ? listRegistryAccounts().find((a) => a.id === accountId)?.imapConfig : null;
  if (typeof config?.host !== 'string' || !config.host) return null;
  return { host: config.host, ...(typeof config.authMethod === 'string' && { authMethod: config.authMethod }) };
}

/**
 * Seed the registry from the durable MAIN-side stores so accounts survive even a
 * total localStorage loss. Only fills in accounts the registry is MISSING (by
 * id) — it never overwrites a renderer-mirrored entry. Sources:
 *
 *   - oauth-token store   → OAuth accounts (provider + email); IMAP host/port
 *                           come from OAUTH_IMAP_PRESETS (main-importable).
 *   - imap-account store  → the last-good password/OAuth config, full fidelity.
 *   - primary pointer     → the active pointer, if the registry has none yet.
 *
 * Idempotent + best-effort: any source failing is logged and skipped.
 */
export async function seedAccountRegistryFromDurableStores(): Promise<void> {
  try {
    const existing = new Set(listRegistryAccounts().map((a) => a.id));

    // 1. Full-fidelity last-good IMAP config (host/port/auth all present).
    try {
      const imap = await loadImapAccount();
      if (imap?.host && imap.username) {
        const id = accountIdFor(imap.username, imap.host);
        if (!existing.has(id)) {
          upsertRegistryAccount({
            id,
            email: imap.username,
            imapConfig: stripSecrets(imap),
            smtpConfig: null,
            smtpConfigured: false,
          });
          existing.add(id);
          logger.info('[Registry] seeded account from imap-account store:', accountLogLabel(id));
        }
      }
    } catch (e) {
      logger.warn('[Registry] imap-account seed skipped:', (e as Error)?.message);
    }

    // 2. OAuth accounts — reconstruct IMAP config from the provider preset.
    try {
      const oauth = await loadOAuthAccounts();
      for (const oa of oauth) {
        const preset = oauthImapPreset(oa.provider);
        if (!preset) continue; // e.g. 'sarv' sign-in — not a mailbox
        const id = accountIdFor(oa.email, preset.host);
        if (existing.has(id)) continue;
        upsertRegistryAccount({
          id,
          email: oa.email,
          name: oa.displayName,
          imapConfig: {
            host: preset.host,
            port: preset.port,
            secure: preset.secure,
            username: oa.email,
            authMethod: 'oauth2',
            oauthProvider: oa.provider,
          },
          smtpConfig: null,
          smtpConfigured: false,
        });
        existing.add(id);
        logger.info(`[Registry] seeded OAuth account from oauth store: ${accountLogLabel(id)} (${oa.provider})`);
      }
    } catch (e) {
      logger.warn('[Registry] oauth store seed skipped:', (e as Error)?.message);
    }

    // 3. Active pointer — only if the registry hasn't recorded one yet.
    if (!getRegistryActiveAccountId()) {
      const primary = loadPrimaryAccountId();
      if (primary && existing.has(primary)) setRegistryActiveAccountId(primary);
    }
  } catch (e) {
    logger.error('[Registry] seed failed:', e);
  }
}

/** True once the core DB (which holds the registry) exists on disk. */
export function accountRegistryExists(): boolean {
  return coreDbExists();
}

// ===== Legacy secret/config file cleanup ===================================
// The OAuth tokens, credential vault, last-good IMAP config, and primary pointer
// now live in the core DB. Once each is confirmed migrated (its blob/meta
// exists), its old JSON file — plus any .premigrated/.bak/.tmp sibling — is
// removed. Gating deletion on the migrated blob/meta is the "verified migration"
// safety: a file is never deleted until its data is provably in the core DB.
const LEGACY_MIGRATED_FILES: Array<{ blobKey?: string; metaKey?: string; file: string }> = [
  { blobKey: 'oauth-accounts', file: 'oauth-accounts.json' },
  { blobKey: 'secure-credentials', file: 'secure-credentials.json' },
  { blobKey: 'imap-account', file: 'imap-account.json' },
  { metaKey: 'primary_account_id', file: 'primary-account.json' },
  { metaKey: 'pipeline_ai_state', file: 'pipeline-ai-state.json' },
  // Migrated into core_blobs by their stores on first read (write-to-DB first):
  { blobKey: 'agent-config', file: 'agent-config.json' },
  { blobKey: 'ai-secrets', file: 'ai-secrets.json' },
  { blobKey: 'pipeline-ai-config', file: 'pipeline-ai-config.json' },
];

/** Remove legacy JSON files whose data has been verified-migrated into the core
 *  DB. Idempotent + best-effort; returns the removed filenames. */
export function cleanupMigratedLegacyFiles(): string[] {
  const dir = app.getPath('userData');
  const removed: string[] = [];
  for (const { blobKey, metaKey, file } of LEGACY_MIGRATED_FILES) {
    const migrated = blobKey ? hasBlob(blobKey) : metaKey ? !!getMeta(metaKey) : false;
    if (!migrated) continue;
    for (const suffix of ['', '.premigrated', '.bak', '.tmp']) {
      const p = join(dir, file + suffix);
      try {
        if (existsSync(p)) { unlinkSync(p); removed.push(file + suffix); }
      } catch (e) {
        logger.warn('[Registry] could not remove legacy file', file + suffix, (e as Error)?.message);
      }
    }
  }

  // A standalone `accounts-registry.db` from an earlier design is dead weight —
  // the registry is now the `account_registry` TABLE inside the core DB (see
  // listRegistryAccounts). Nothing opens the file and no migration reads it, so
  // once the core DB (the live backend) exists it can go, along with its SQLite
  // sidecars. Idempotent + gated on coreDbExists() (the verified-migration rule:
  // never delete the old store until the new one is provably present).
  if (coreDbExists()) {
    for (const suffix of ['', '-shm', '-wal', '-journal']) {
      const name = 'accounts-registry.db' + suffix;
      const p = join(dir, name);
      try {
        if (existsSync(p)) { unlinkSync(p); removed.push(name); }
      } catch (e) {
        logger.warn('[Registry] could not remove legacy accounts-registry.db', suffix, (e as Error)?.message);
      }
    }
  }

  return removed;
}
