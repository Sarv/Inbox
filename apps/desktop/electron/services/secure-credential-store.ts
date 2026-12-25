/**
 * Secure per-account credential vault (main process).
 *
 * The renderer must NEVER persist IMAP/SMTP passwords or OAuth tokens — those
 * used to live in plaintext in localStorage. This store keeps them in the MAIN
 * process only, encrypted with Electron `safeStorage` (OS-keychain backed),
 * keyed by account id. The renderer keeps non-secret metadata and asks main to
 * inject the secret at connect time.
 *
 * Storage moved from a standalone `secure-credentials.json` file INTO the core
 * DB (`core_blobs` row, key `secure-credentials`). The stored bytes are the SAME
 * safeStorage ENC1:/PLAIN1: envelope that used to be written to the file — the
 * encryption model is unchanged; only the container moved. On first run the
 * legacy file is migrated into the DB and renamed `.premigrated` (kept as a
 * recovery fallback until the startup cleanup removes it).
 */
import { existsSync, renameSync } from 'fs';
import { promises as fs } from 'fs';
import { join } from 'path';

import { createLogger } from '@sarvinbox/core';
import { app } from 'electron';

import { readBlob, setBlob, writeBlob } from './core-db';
import { isOsBackedEncryption } from './os-encryption';
import { noteFirstUnseal, sealJson, openJson, type EnvelopeErrors } from './safe-storage-envelope';
import { createWriteQueue } from './write-queue';
const logger = createLogger('secure-credential-store');

const LEGACY_FILE_NAME = 'secure-credentials.json';
const BLOB_KEY = 'secure-credentials';

/**
 * One credential kind. `host` is the server the secret was saved FOR: main only
 * ever sends the secret to that host (see vault-credentials.ts). The transport
 * relaxation is the one the user chose WITH the secret: main only sends it over
 * a connection that is at least that strict. Entries written before either
 * binding lack those fields and are bound on first use.
 */
export interface VaultCredential {
  password?: string;
  accessToken?: string;
  refreshToken?: string;
  host?: string;
  /**
   * RETIRED "accept any certificate" switch, still present on entries saved
   * before certificate pinning (CASA 4.1.2). Never written, never obeyed: read
   * only so the approval dialog can tell the user why it is asking once.
   */
  allowInsecureTLS?: boolean;
  /** Connect without requiring encryption (security 'none'). */
  allowPlaintext?: boolean;
}

/** The relaxations a vault entry may record. */
export type VaultTransportField = 'allowPlaintext';
const TRANSPORT_FIELDS: readonly VaultTransportField[] = ['allowPlaintext'];

/**
 * A certificate the user approved, in main's own dialog, for one server of this
 * account (CASA 4.1.2). Bound to the transport (the `certificates` key), host
 * and port: it is used only for a connection to exactly that host and port, and
 * then that connection accepts exactly this certificate. Written only by main's
 * approval flow (certificate-trust.ts) — `setAccountSecrets`, which the window
 * reaches, never copies it.
 */
export interface CertificatePinRecord {
  host: string;
  port: number;
  /** SHA-256 of the leaf's DER, Node's fingerprint256 form. */
  sha256: string;
  /** The approved leaf certificate, PEM. */
  pem: string;
  /** When the user approved it (epoch ms). */
  approvedAt: number;
  subject: string;
  issuer: string;
  validFrom: string;
  validTo: string;
  /**
   * The certificate this one is to replace, for ANOTHER server of the account
   * (another host or port). It stays, for exactly that server, until a connect
   * with the new one has worked (settleCertificatePin): settings that then fail
   * must not take away the approval the account's own settings need.
   */
  previous?: Omit<CertificatePinRecord, 'previous'>;
}

export type CertificateKind = 'imap' | 'smtp';

export interface AccountSecrets {
  imap?: VaultCredential;
  smtp?: VaultCredential;
  /** Approved certificates, per transport. */
  certificates?: Partial<Record<CertificateKind, CertificatePinRecord>>;
}

type Vault = Record<string, AccountSecrets>;

function legacyFilePath(): string {
  return join(app.getPath('userData'), LEGACY_FILE_NAME);
}

/** True only when the OS key store protects the vault (not Linux `basic_text`). */
export function isSecureStorageAvailable(): boolean {
  return isOsBackedEncryption();
}

function serialize(vault: Vault): Buffer {
  return sealJson(vault);
}

/** This store's wording for an envelope it can't open (tests pin these). */
const ENVELOPE_ERRORS: EnvelopeErrors = {
  locked: 'Credentials are encrypted but safeStorage is unavailable',
  unknownFormat: 'Unknown secure-credentials blob format',
};

function deserialize(buf: Buffer): Vault {
  const vault = openJson<Vault>(buf, ENVELOPE_ERRORS);
  // Once per run: the vault is opened on every connect.
  noteFirstUnseal(logger, 'credential vault', buf);
  return vault;
}

/** One-time migration of the legacy secure-credentials.json into the core DB. */
async function migrateLegacyFile(): Promise<Vault | null> {
  const path = legacyFilePath();
  let buf: Buffer;
  try {
    buf = await fs.readFile(path);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  const vault = deserialize(buf); // may throw — do NOT swallow (never clobber)
  setBlob(BLOB_KEY, buf);
  try { renameSync(path, `${path}.premigrated`); } catch { /* keep original if rename fails */ }
  logger.info('[SecureCreds] migrated secure-credentials.json into core DB');
  return vault;
}

async function readVault(): Promise<Vault> {
  // The LOUD read (readBlob): a core DB that cannot be read throws here rather
  // than reading as "no vault". Writes are read-modify-write of the whole
  // vault, so an unreadable store taken for an empty one would be overwritten
  // with just the new entry — every other account's password and approved
  // certificate gone. Readers already treat a throw as "not readable yet".
  const blob = readBlob(BLOB_KEY);
  if (blob) {
    // A present-but-undecryptable vault must NOT read as empty (that would let a
    // later write clobber every other account's secret) — deserialize throws.
    return deserialize(blob) || {};
  }
  const migrated = await migrateLegacyFile();
  if (migrated) return migrated;
  // Re-check: a concurrent call may have migrated + renamed the file between our
  // getBlob and here — don't conclude "empty vault" (which a later write would
  // then persist, clobbering the real secrets).
  const blob2 = readBlob(BLOB_KEY);
  return blob2 ? (deserialize(blob2) || {}) : {};
}

// Serialize writes so two concurrent set/delete calls can't clobber each other
// (read-modify-write on the whole vault).
const writeQueue = createWriteQueue();

/**
 * Read-modify-write the whole vault, serialised. `strict` writes with the
 * throwing `writeBlob`, for a change the user is told was saved (an approved or
 * removed certificate): `setBlob` only logs a failed write.
 */
async function writeVault(mutate: (vault: Vault) => void, { strict = false }: { strict?: boolean } = {}): Promise<void> {
  return writeQueue.enqueue(async () => {
    const vault = await readVault();
    mutate(vault);
    (strict ? writeBlob : setBlob)(BLOB_KEY, serialize(vault));
  });
}

/** Store the secrets for one account, MERGING per kind. Each account holds up to
 *  two independent credentials — `imap` and `smtp` — so writing one (e.g. on an
 *  SMTP connect) must NEVER wipe the other (the IMAP mailbox password). Empty/
 *  undefined fields are dropped so we never persist blank strings, and a kind
 *  that's absent from THIS call is left untouched (that's how "leave blank to
 *  keep current" preserves the stored password). No-op if there's nothing new. */
export async function setAccountSecrets(accountId: string, secrets: AccountSecrets): Promise<void> {
  if (!accountId) return;
  const pick = (o?: VaultCredential): VaultCredential | undefined => {
    if (!o) return undefined;
    const out: VaultCredential = {};
    for (const k of ['password', 'accessToken', 'refreshToken'] as const) {
      if (o[k]) out[k] = o[k] as string;
    }
    if (!Object.keys(out).length) return undefined;
    // The host travels WITH a secret, never alone: a call carrying only a host
    // must not be able to re-point an existing password at another server.
    if (typeof o.host === 'string' && o.host.trim()) out.host = o.host.trim();
    // So does the transport relaxation, and always as a boolean: a call
    // carrying only "None" must not loosen how an existing password is sent,
    // and a new secret is bound to exactly what was chosen with it. The retired
    // "allow self-signed" switch is never copied, and neither is a certificate
    // pin: only main's own approval dialog writes one (setAccountCertificatePin).
    for (const k of TRANSPORT_FIELDS) out[k] = o[k] === true;
    return out;
  };
  const imap = pick(secrets.imap);
  const smtp = pick(secrets.smtp);
  if (!imap && !smtp) return;
  await writeVault((v) => {
    const existing = v[accountId] ?? {};
    // Only overwrite the kind(s) actually supplied; keep the other kind intact,
    // and the approved certificates (each is bound to its own host and port).
    v[accountId] = {
      ...existing,
      ...(imap ? { imap } : {}),
      ...(smtp ? { smtp } : {}),
    };
  });
}

/** Get the stored secrets for one account, or null if none. */
export async function getAccountSecrets(accountId: string): Promise<AccountSecrets | null> {
  if (!accountId) return null;
  const vault = await readVault();
  return vault[accountId] ?? null;
}

/**
 * Record the host an UNBOUND (pre-binding) credential belongs to. Never
 * overwrites an existing binding — re-pointing a bound secret takes a new
 * secret via `setAccountSecrets`.
 */
export async function bindAccountSecretHost(accountId: string, kind: 'imap' | 'smtp', host: string): Promise<void> {
  if (!accountId || !host) return;
  await writeVault((v) => {
    const entry = v[accountId]?.[kind];
    if (!entry || entry.host) return;
    entry.host = host;
  });
}

/**
 * Record the transport relaxations an entry saved before transport binding
 * belongs to. Only fills fields the entry lacks — never changes a recorded one.
 */
export async function bindAccountSecretTransport(
  accountId: string,
  kind: 'imap' | 'smtp',
  transport: Record<VaultTransportField, boolean>,
): Promise<void> {
  if (!accountId) return;
  await writeVault((v) => {
    const entry = v[accountId]?.[kind];
    if (!entry) return;
    for (const k of TRANSPORT_FIELDS) {
      if (typeof entry[k] !== 'boolean') entry[k] = transport[k] === true;
    }
  });
}

/**
 * Switch off relaxations the saved `password` turned out not to need: only
 * ever true → false, and only while the entry still holds that password (a
 * secret saved since carries its own choice).
 */
export async function narrowAccountSecretTransport(
  accountId: string,
  kind: 'imap' | 'smtp',
  password: string,
  fields: readonly VaultTransportField[],
): Promise<void> {
  if (!accountId || !password) return;
  await writeVault((v) => {
    const entry = v[accountId]?.[kind];
    if (!entry || entry.password !== password) return;
    for (const k of fields) if (entry[k] === true) entry[k] = false;
  });
}

/**
 * Copy an account's vaulted secrets from `oldId` to `newId` for an account-id
 * change (`rekeyAccount`), KEEPING the old entry: until the account's mail has
 * moved, the old id is still the one in use, and a change that stops halfway
 * must leave it able to sign in. The caller forgets the old entry once the
 * change is done.
 *
 * The old entry wins, kind by kind (and certificate by certificate): an id change
 * only ever joins two ids of the SAME mailbox (rekeySourceAccount), and the old
 * id is the one the window has been saving under — whatever `newId` holds is a
 * copy left by an earlier attempt, or a seeded row's. A kind only `newId` holds
 * is kept. No-op when `oldId` has nothing.
 *
 * THROWS when the vault cannot be read or written (a strict write): a copy that
 * did not happen must stop the id change before the mail moves. Answers whether
 * `newId` had no entry before, so a caller undoing the change knows it may
 * forget the copy.
 */
export async function copyAccountSecrets(oldId: string, newId: string): Promise<boolean> {
  if (!oldId || !newId || oldId === newId) return false;
  let created = false;
  await writeVault((v) => {
    const old = v[oldId];
    if (!old) return;
    const existing = v[newId];
    created = !existing;
    const certificates = { ...existing?.certificates, ...old.certificates };
    v[newId] = {
      ...existing,
      ...old,
      ...(Object.keys(certificates).length ? { certificates } : {}),
    };
  }, { strict: true });
  return created;
}

/** Forget one account's secrets (on account removal). */
export async function deleteAccountSecrets(accountId: string): Promise<void> {
  if (!accountId) return;
  await writeVault((v) => { delete v[accountId]; });
}

/** True if we have any secret on file for this account (renderer can skip a
 *  re-login prompt when secrets already live in the vault). An approved
 *  certificate alone is not a secret to sign in with. */
export async function hasAccountSecrets(accountId: string): Promise<boolean> {
  const secrets = await getAccountSecrets(accountId);
  return !!(secrets?.imap || secrets?.smtp);
}

type PinnedServer = Pick<CertificatePinRecord, 'host' | 'port'>;
const sameServer = (a: PinnedServer, b: PinnedServer): boolean => a.host === b.host && a.port === b.port;

/**
 * Store the certificate the user approved for `kind` of this account,
 * replacing any earlier one for that transport: at once when it is for the same
 * server, else as soon as a connect with it has worked (`previous`, above).
 * MAIN ONLY — called by the approval flow after the user chose "Trust this
 * certificate" in main's own dialog. Throws when the vault cannot be read OR
 * written (a strict write: nothing is then trusted, and the user is told it was
 * not saved).
 */
export async function setAccountCertificatePin(accountId: string, kind: CertificateKind, pin: CertificatePinRecord): Promise<void> {
  if (!accountId) throw new Error('No account to store the approved certificate for');
  await writeVault((v) => {
    const account = v[accountId] ?? {};
    // One waiting to be replaced already is the one that has worked; the pin
    // between the two was never settled, and goes.
    const earlier = account.certificates?.[kind];
    const worked = earlier?.previous ?? earlier;
    const record: CertificatePinRecord = { ...pin };
    delete record.previous;
    if (worked && !sameServer(worked, pin)) record.previous = { ...worked };
    account.certificates = { ...account.certificates, [kind]: record };
    // The retired "accept any certificate" switch has done its last job (it
    // worded the dialog); drop it so nothing reads it again.
    if (account[kind]) delete account[kind]!.allowInsecureTLS;
    v[accountId] = account;
  }, { strict: true });
}

/**
 * Settle which certificate stays when a newly approved one was to replace
 * another server's: the one for `server` when a connect there has `worked`, the
 * other one when `server`'s settings failed and the account keeps those it had.
 * Nothing to do while only one is on file. `server.host` as the pins store it
 * (normalised). Throws when the vault cannot be read or written; both then stay,
 * each for its own server only.
 */
export async function settleCertificatePin(accountId: string, kind: CertificateKind, server: PinnedServer, worked: boolean): Promise<void> {
  const settled = (pin: CertificatePinRecord | undefined): CertificatePinRecord | null => {
    if (!pin?.previous) return null;
    const { previous, ...approved } = pin;
    if (sameServer(approved, server)) return worked ? approved : previous;
    return worked && sameServer(previous, server) ? previous : null;
  };
  // Asked after every connect: nearly always there is only one, and nothing is written.
  if (!settled((await getAccountSecrets(accountId))?.certificates?.[kind])) return;
  await writeVault((v) => {
    const certificates = v[accountId]?.certificates;
    const keep = settled(certificates?.[kind]);
    if (certificates && keep) certificates[kind] = keep;
  }, { strict: true });
}

/**
 * Forget the approved certificate for `kind` under each of `accountIds`.
 * Answers whether one was removed. Throws when the vault cannot be read.
 */
export async function removeAccountCertificatePin(accountIds: readonly string[], kind: CertificateKind): Promise<boolean> {
  let removed = false;
  await writeVault((v) => {
    for (const id of accountIds) {
      const certificates = v[id]?.certificates;
      if (!certificates?.[kind]) continue;
      delete certificates[kind];
      if (!Object.keys(certificates).length) delete v[id]!.certificates;
      // An entry that held only certificates leaves no empty shell behind.
      if (!Object.keys(v[id]!).length) delete v[id];
      removed = true;
    }
  }, { strict: true });
  return removed;
}

/** True if the legacy secure-credentials.json (or its rename) still exists —
 *  used by the startup cleanup to remove it after migration. */
export function legacySecureCredFilesExist(): boolean {
  const p = legacyFilePath();
  return existsSync(p) || existsSync(`${p}.premigrated`) || existsSync(`${p}.bak`);
}

/**
 * Force the one-time file→DB migration for the vault. Unlike the OAuth/IMAP
 * stores (migrated during the startup registry seed), the vault is only read on
 * connect/reveal — so nothing triggers its migration at startup. Call this
 * before the legacy-file cleanup so the vault lands in the core DB and its old
 * file can be safely removed. Best-effort; on a keychain-locked read it throws
 * inside readVault and is caught by the caller (file is then left in place).
 */
export async function migrateSecureCredsFromFile(): Promise<void> {
  await readVault();
}
