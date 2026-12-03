/**
 * IPC surface for approved mail-server certificates (CASA 4.1.2).
 *
 * The window can SEE an account's approved certificates (fingerprint, server,
 * date — no PEM) and REMOVE one, and it can say the user just started a connect
 * from a form (`certificates:review`): only such an armed connect may ask about
 * an untrusted certificate, once, rate-limited. It can never approve one:
 * approval happens only in main's own dialog, during that connect
 * (certificate-trust.ts).
 */
import { createLogger, failureCause } from '@sarvinbox/core';
import { ipcMain } from 'electron';

import {
  armCertificateReview,
  listAccountCertificates,
  removeAccountCertificate,
} from '../services/certificate-trust';
import { getCurrentAccountId, getSmtpClient, getSmtpClientFor, getSyncEngineFor } from '../shared';

const logger = createLogger('certificate-handlers');

const isKind = (value: unknown): value is 'imap' | 'smtp' => value === 'imap' || value === 'smtp';
const isAccountId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512;

/**
 * Close the account's live connections of `kind`, which were opened while the
 * removed certificate was trusted: the removal takes effect now, not at the
 * next network blip. Best-effort.
 */
async function closeConnections(accountId: string, kind: 'imap' | 'smtp'): Promise<void> {
  try {
    if (kind === 'imap') {
      await getSyncEngineFor(accountId)?.disconnect();
      return;
    }
    await getSmtpClientFor(accountId)?.disconnect();
    if (getCurrentAccountId() === accountId) await getSmtpClient()?.disconnect();
  } catch (error) {
    logger.warn(`[Certificates] closing the ${kind} connections after a removal failed (${failureCause(error)})`);
  }
}

export function registerCertificateHandlers(): void {
  ipcMain.handle('certificates:list', async (_event, accountId: unknown) => {
    if (!isAccountId(accountId)) return { success: false, error: 'An account is required.' };
    try {
      return { success: true, data: await listAccountCertificates(accountId) };
    } catch (error) {
      logger.warn(`[Certificates] could not list approved certificates (${failureCause(error)})`);
      return { success: false, error: 'Approved certificates could not be read. Try again in a moment.' };
    }
  });

  ipcMain.handle('certificates:remove', async (_event, accountId: unknown, kind: unknown) => {
    if (!isAccountId(accountId) || !isKind(kind)) return { success: false, error: 'An account and a server kind are required.' };
    try {
      const removed = await removeAccountCertificate(accountId, kind);
      if (removed) await closeConnections(accountId, kind);
      return { success: true, data: { removed } };
    } catch (error) {
      logger.warn(`[Certificates] could not remove an approved certificate (${failureCause(error)})`);
      return { success: false, error: 'The approved certificate could not be removed. Try again in a moment.' };
    }
  });

  // The user just started a connect for this account's `kind` server from a
  // form: that connect (the next one, within a minute) may ask about an
  // untrusted certificate. Rate-limited per account+kind and overall.
  ipcMain.handle('certificates:review', async (_event, accountId: unknown, kind: unknown) => {
    if (!isAccountId(accountId) || !isKind(kind)) return { success: false, error: 'An account and a server kind are required.' };
    return { success: true, data: { armed: armCertificateReview(accountId, kind) === 'armed' } };
  });
}
