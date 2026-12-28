/**
 * Opening OpenPGP mail for the reader — decrypt on view, never on disk.
 *
 * An encrypted row stores a placeholder (see MessageProcessor.parseBody), so
 * the plaintext exists only here: produced from the message source when the
 * reader asks, handed to the renderer, and held in a small in-memory cache so
 * saving one of its attachments needs no second decryption. Nothing is written
 * back — not the body, not a snippet, not an FTS row — which is what keeps it
 * out of search, AI prompts, extensions and summaries.
 *
 * Signed (not encrypted) mail comes through here too, for the signature
 * verdict; its body is already stored and shown as usual.
 */
import { createLogger } from '@sarvinbox/core';
import {
  PGP_FAILURE_MESSAGE,
  openStoredPgp,
  readOpenedContent,
  type OpenedAttachment,
  type OpenedMessage,
  type PgpSignatureStatus,
} from '@sarvinbox/core/pgp';

import { logPgpFailure, pgpFlowCode } from './pgp-failure';
import { normalizeEmail } from './pgp-key-store';
import type { PgpKeyring, PgpSignerTrust } from './pgp-keyring';

const logger = createLogger('pgp-reader');

/** How many opened messages stay in memory. Small: plaintext is kept only for the one being read. */
export const OPENED_CACHE_SIZE = 8;

export interface PgpSignatureView {
  status: PgpSignatureStatus;
  signerFingerprint?: string;
  signerEmails?: string[];
  /** UTC ISO-8601. */
  signedAt?: string;
  /**
   * A valid signature is only worth a green badge when the key speaks for the
   * address in From. A good signature by someone else is shown as such.
   */
  fromMatches: boolean;
  /**
   * What stands behind the signing key, for a valid signature that names From.
   * Green needs `vouched`: a forged mail can bring its own key along.
   */
  signerTrust?: PgpSignerTrust;
}

export interface PgpViewAttachment {
  index: number;
  name: string;
  contentType: string;
  size: number;
}

/**
 * Why a message did not open, as the renderer may know it: `locked` asks for
 * the key's passphrase; every other cause — no key, a damaged or tampered
 * ciphertext, a keychain that will not open, a source that cannot be fetched —
 * is `failed`, and they cannot be told apart (CASA 4.1.4).
 */
export type PgpOpenFailureCode = 'locked' | 'failed';

/** A message that did not open. `error` is always PGP_FAILURE_MESSAGE. */
export interface PgpOpenFailure {
  ok: false;
  code: PgpOpenFailureCode;
  error: typeof PGP_FAILURE_MESSAGE;
}

export const pgpOpenFailure = (code: PgpOpenFailureCode = 'failed'): PgpOpenFailure => ({
  ok: false,
  code,
  error: PGP_FAILURE_MESSAGE,
});

export type PgpViewResult =
  | {
      ok: true;
      wasEncrypted: boolean;
      signature: PgpSignatureView;
      contentType: 'html' | 'text';
      body: string;
      attachments: PgpViewAttachment[];
    }
  | PgpOpenFailure;

/**
 * An encrypted draft, opened back into the composer. Unlike a view, its
 * attachments cross WITH their bytes: the composer holds the files it will
 * send, and these are the user's own files, attached by them.
 */
export interface PgpDraftAttachment {
  filename: string;
  contentType: string;
  size: number;
  /** Base64. */
  content: string;
  encoding: 'base64';
}

export type PgpDraftResult =
  | { ok: true; contentType: 'html' | 'text'; body: string; attachments: PgpDraftAttachment[] }
  | PgpOpenFailure;

/** The stored message a view is opened from. */
export interface StoredSource {
  /** Lossless latin1 raw source, as the sync engine returns it. */
  raw: string;
  fromAddress: string | null;
  /** The Autocrypt header it carries, when the sender's domain vouched for this very message. */
  vouchedAutocrypt?: string;
}

export interface PgpReaderDeps {
  keyring: () => Pick<PgpKeyring, 'openingKeys' | 'signerTrust' | 'proveHeldKey'>;
  source: (emailId: string, accountId?: string) => Promise<StoredSource | null>;
}

const cacheKey = (emailId: string, accountId?: string): string => `${accountId ?? ''}\u0000${emailId}`;

export class PgpReader {
  private readonly opened = new Map<string, OpenedMessage>();

  constructor(private readonly deps: PgpReaderDeps) {}

  async open(emailId: string, accountId?: string): Promise<PgpViewResult> {
    let source: StoredSource | null;
    try {
      source = await this.deps.source(emailId, accountId);
    } catch (error) {
      // The fetch's own text can quote a server's reply; the user reads the one sentence.
      logPgpFailure(logger, `Could not load the source of OpenPGP message ${emailId}`, error);
      return pgpOpenFailure();
    }
    if (!source) {
      logger.warn(`OpenPGP message ${emailId} has no source to open`);
      return pgpOpenFailure();
    }
    try {
      const ring = this.deps.keyring();
      await this.learnFrom(ring, source, emailId);
      const keys = await ring.openingKeys(source.fromAddress);
      const result = await openStoredPgp(Buffer.from(source.raw, 'latin1'), keys);
      // The verdict is all the renderer gets, and all the log gets: the library's reason is not kept.
      if (result.signature.status === 'invalid') logger.warn(`OpenPGP signature on ${emailId} did not verify`);
      const content = await readOpenedContent(result.content);
      this.remember(cacheKey(emailId, accountId), content);
      const from = source.fromAddress ? normalizeEmail(source.fromAddress) : null;
      const { status, signerFingerprint, signerEmails, signedAt } = result.signature;
      const fromMatches = from !== null && (signerEmails ?? []).includes(from);
      return {
        ok: true,
        wasEncrypted: result.wasEncrypted,
        signature: {
          status,
          signerFingerprint,
          // The address the message claims first: a key can name several, and the badge names one.
          signerEmails: fromMatches ? [from, ...signerEmails!.filter((email) => email !== from)] : signerEmails,
          signedAt,
          fromMatches,
          ...(status === 'valid' && fromMatches && signerFingerprint ? { signerTrust: ring.signerTrust(from, signerFingerprint) } : {}),
        },
        contentType: content.contentType,
        body: content.body,
        attachments: content.attachments.map(({ name, contentType, size }, index) => ({ index, name, contentType, size })),
      };
    } catch (error) {
      // One answer for every cause; which one it was is the logged class and code.
      logPgpFailure(logger, `Could not open OpenPGP message ${emailId}`, error);
      return pgpOpenFailure(pgpFlowCode(error) === 'locked' ? 'locked' : 'failed');
    }
  }

  /** What the message itself proves about its sender's key. The message opens whether or not that can be written down. */
  private async learnFrom(ring: Pick<PgpKeyring, 'proveHeldKey'>, source: StoredSource, emailId: string): Promise<void> {
    if (!source.vouchedAutocrypt || !source.fromAddress) return;
    try {
      await ring.proveHeldKey({ fromAddress: source.fromAddress, header: source.vouchedAutocrypt });
    } catch (error) {
      logPgpFailure(logger, `Could not weigh the key of OpenPGP message ${emailId}`, error);
    }
  }

  /** An encrypted draft's body and files, for the composer to reopen it with. */
  async openDraft(emailId: string, accountId?: string): Promise<PgpDraftResult> {
    const view = await this.open(emailId, accountId);
    if (!view.ok) return view;
    const files = this.opened.get(cacheKey(emailId, accountId))?.attachments ?? [];
    return {
      ok: true,
      contentType: view.contentType,
      body: view.body,
      attachments: files.map(({ name, contentType, size, content }) => ({
        filename: name,
        contentType,
        size,
        content: content.toString('base64'),
        encoding: 'base64' as const,
      })),
    };
  }

  /** An attachment of a message opened earlier this session, or null. */
  attachment(emailId: string, accountId: string | undefined, index: number): OpenedAttachment | null {
    return this.opened.get(cacheKey(emailId, accountId))?.attachments[index] ?? null;
  }

  /** Drop every plaintext held — after a key is deleted or the user locks up. */
  forget(): void {
    this.opened.clear();
  }

  private remember(key: string, content: OpenedMessage): void {
    this.opened.delete(key);
    this.opened.set(key, content);
    while (this.opened.size > OPENED_CACHE_SIZE) {
      const oldest = this.opened.keys().next().value as string;
      this.opened.delete(oldest);
    }
  }
}
