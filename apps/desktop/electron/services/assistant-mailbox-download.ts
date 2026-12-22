import {
  fetchBodyQueued,
  UserFacingError,
  waitForAbortableOperation,
  type IMAPConfig,
} from '@sarvinbox/core';

import { getIsQuitting, getSystemSuspended } from '../shared';

import { requireAccountStorage, requireTargetAccountId, resolveNamedOrActiveAccountTarget } from './account-target';
import { readRegistryAccounts } from './accounts-registry';
import { applyCertificatePin } from './certificate-trust';
import { resolveConnectOwner } from './connect-owner';
import { attachImapBearer, getAccessTokenForMailHost } from './oauth-service';
import {
  narrowSavedTransport, ownerVaultIds, resolveVaultPassword, vaultIdCandidates, vaultRefusalMessage,
  withSavedPassword, type VaultPasswordFound,
} from './vault-credentials';

type Mailbox = Awaited<ReturnType<typeof resolveNamedOrActiveAccountTarget>>;
type Engine = NonNullable<Mailbox['syncEngine']>;

const connecting = new WeakMap<Engine, Promise<void>>();
const failedUntil = new WeakMap<Engine, number>();
const CONNECT_TIMEOUT_MS = 45_000;

async function assertOwner(accountId: string, mailbox: Mailbox): Promise<void> {
  requireTargetAccountId(accountId);
  if (await requireAccountStorage(accountId) !== mailbox.storage) throw new UserFacingError('The source account changed during download.');
}

async function credentials(accountId: string, signal: AbortSignal): Promise<{ config: IMAPConfig; saved?: VaultPasswordFound }> {
  const raw = readRegistryAccounts().find(account => account.id === accountId)?.imapConfig;
  if (!raw || typeof raw.host !== 'string' || !raw.host || typeof raw.username !== 'string' || !raw.username ||
    typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535)
    throw new UserFacingError('This account needs its IMAP settings completed.');
  let config = { ...raw } as unknown as IMAPConfig;
  let saved: VaultPasswordFound | undefined;
  const provider = config.authMethod === 'oauth2' ? config.oauthProvider : undefined;
  if (config.authMethod === 'oauth2' && !provider) throw new UserFacingError('This account needs its OAuth provider configured.');
  // Only this account's own saved sign-in (CASA 3.1.4, connect-owner.ts). The
  // registry row is written by the window too (accounts:save), so the password
  // is looked up under the account's own ids only, never ids derived from the
  // row, and a token only for the address the account's id was made from.
  const own = resolveConnectOwner(accountId, 'imap', provider ? 'oauth' : 'password', config);
  if ('refusal' in own) throw new UserFacingError(own.refusal);
  if (provider) {
    config = { ...config, accessToken: await waitForAbortableOperation(
      getAccessTokenForMailHost(provider, config.username, 'imap', config.host), signal,
    ) };
  } else {
    // Use the foreground connection's host and transport bindings. Merely
    // finding a password under a legacy account alias cannot authorize sending
    // it to another host or over a less secure connection.
    const vaulted = await waitForAbortableOperation(resolveVaultPassword(
      ownerVaultIds(own.owner), 'imap', config.host,
    ), signal);
    if (vaulted.status !== 'found') {
      throw new UserFacingError(vaultRefusalMessage('imap', config.host, vaulted) ?? 'This account needs its password or sign-in refreshed.');
    }
    const applied = withSavedPassword(config, 'imap', vaulted);
    if ('refusal' in applied) throw new UserFacingError(applied.refusal);
    config = applied.config;
    saved = vaulted;
  }
  // Core owns certificate/encryption checks; the certificate this account
  // approved for its server (or none) is main's, never the registry's. OAuth's
  // refresh closure retains the same host binding for subsequent reconnects and
  // pool connections. No approval question from here: an agent's download is not
  // the user reconnecting, so an untrusted certificate just fails it.
  config = await waitForAbortableOperation(applyCertificatePin(config, 'imap', vaultIdCandidates(accountId, config.username, config.host)), signal);
  return { config: attachImapBearer(config), saved };
}

/** Reuse the account's reconnect ladder; bootstrap credentials only for a fresh runtime. */
export async function ensureAssistantMailboxConnection(accountId: string, signal?: AbortSignal): Promise<Mailbox & { syncEngine: Engine }> {
  signal?.throwIfAborted();
  requireTargetAccountId(accountId);
  const storage = await requireAccountStorage(accountId);
  const mailbox = await resolveNamedOrActiveAccountTarget(accountId);
  if (mailbox.storage !== storage || !mailbox.syncEngine) throw new UserFacingError('This account is unavailable for download.');
  await assertOwner(accountId, mailbox);
  const engine = mailbox.syncEngine;
  if (engine.isConnected()) return { ...mailbox, syncEngine: engine };
  if (getIsQuitting() || getSystemSuspended()) throw new UserFacingError('Mail downloads are paused while the app is closing or asleep.');
  if ((failedUntil.get(engine) ?? 0) > Date.now()) throw new UserFacingError('This account could not reconnect. Check its connection or sign-in, then try again shortly.');
  let pending = connecting.get(engine);
  if (!pending) {
    pending = (async () => {
      let freshConnect = false;
      let connectedCredentials: Awaited<ReturnType<typeof credentials>> | undefined;
      const deadline = AbortSignal.timeout(CONNECT_TIMEOUT_MS);
      try {
        if (engine.hasConnectionConfig() || engine.isConnecting()) {
          // False for an existing configuration includes auth failure/backoff.
          // Never clear that state by forcing another password login.
          if (!await waitForAbortableOperation(engine.ensureConnection(), deadline))
            throw new UserFacingError('This account could not reconnect. Check its connection or sign-in.');
        } else {
          const resolved = await credentials(accountId, deadline);
          const { config } = resolved;
          await assertOwner(accountId, mailbox);
          if (engine.isConnected()) return;
          if (engine.hasConnectionConfig() || engine.isConnecting()) {
            if (!await waitForAbortableOperation(engine.ensureConnection(), deadline))
              throw new UserFacingError('This account could not reconnect. Check its connection or sign-in.');
          } else {
            freshConnect = true;
            await waitForAbortableOperation(engine.connect(config), deadline);
            connectedCredentials = resolved;
          }
        }
        await assertOwner(accountId, mailbox);
        if (!engine.isConnected()) throw new UserFacingError('This account did not establish a mail connection.');
        if (connectedCredentials?.saved && engine.isConnectedWith(connectedCredentials.config)) {
          await waitForAbortableOperation(narrowSavedTransport('imap', connectedCredentials.saved, connectedCredentials.config), deadline);
        }
        failedUntil.delete(engine);
      } catch (error) {
        failedUntil.set(engine, Date.now() + 60_000);
        // Only tear down a handshake started here. Existing foreground/IDLE
        // sockets and another account's connection remain under their owners.
        if (freshConnect) { try { await engine.disconnect(); } catch {} }
        throw error;
      }
    })().finally(() => { connecting.delete(engine); });
    connecting.set(engine, pending);
  }
  // Cancellation stops this consumer without cancelling another consumer's
  // shared handshake. The handshake itself always has its own deadline.
  await (signal ? waitForAbortableOperation(pending, signal) : pending);
  signal?.throwIfAborted();
  await assertOwner(accountId, mailbox);
  return { ...mailbox, syncEngine: engine };
}

/** Download and persist a missing body through the normal queued BODY.PEEK path. */
export async function fetchAssistantMessageBody(accountId: string, emailId: string, signal?: AbortSignal, options: { force?: boolean } = {}) {
  signal?.throwIfAborted();
  requireTargetAccountId(accountId);
  const storage = await requireAccountStorage(accountId);
  const email = await storage.getEmail(emailId);
  if (!email) return null;
  if (!options.force && (email.cleanBody?.trim() || email.rawBody)) return email;
  const mailbox = await ensureAssistantMailboxConnection(accountId, signal);
  if (mailbox.storage !== storage) throw new UserFacingError('The source account changed during download.');
  const current = await storage.getEmail(emailId);
  if (!current) return null;
  const folder = await storage.getFolder(current.folderId);
  if (!folder) throw new UserFacingError('The source folder is unavailable.');
  const fetching = fetchBodyQueued(mailbox.syncEngine, emailId, folder.path, current.uid || 0);
  await (signal ? waitForAbortableOperation(fetching, signal) : fetching);
  signal?.throwIfAborted();
  await assertOwner(accountId, mailbox);
  return storage.getEmail(emailId);
}
