/**
 * Why an attachment scan, or a check of the scanner, gave no usable answer.
 *
 * Shared by main (which classifies the failure, words the "Download blocked"
 * error and keeps the last one per scanner) and the renderer (which lets those
 * exact messages through to the user and describes the last failure under
 * Security → Attachment scanning). One table, so the words cannot drift apart.
 *
 * Nothing here carries what was being scanned: a reason is a code, never a
 * file name, a message id or a server's own words.
 */
export type ScanFailureReason =
  // The app's own limit on scans running at once was reached.
  | 'busy'
  // The scanner answered 401: the saved credential is missing, invalid, expired or revoked.
  | 'sign-in-rejected'
  // The scanner answered 403: it accepted the credential, but its operator's policy refuses the request.
  | 'forbidden-by-policy'
  // No connection, a network error or a timeout on the way to the scanner.
  | 'unreachable'
  // The scanner's TLS certificate failed verification, or it answered with a redirect.
  | 'untrusted-connection'
  // The scanner (or its gateway) answered 429/502/503/504: over its quota, busy or down for now.
  | 'scanner-unavailable'
  // The scanner failed the file, its ticket expired, or its answer could not be used.
  | 'scanner-error'
  // The attachment's bytes could not be fetched from the mail server to scan.
  | 'read-failed'
  // The scanner's privacy terms or scan policy differ from what the user approved.
  | 'policy-changed'
  // The scanner reports virus definitions older than the app accepts.
  | 'outdated-definitions'
  // The attachment is over the scanner's size limit (or the message carrying it is too large to fetch).
  | 'too-large'
  // The scanner finished but could not inspect the whole file (an encrypted archive, a scan limit).
  | 'incomplete-scan'
  // The scan took longer than the app waits for one.
  | 'timed-out'
  // Scanner setup or account approval changed while the file was being scanned.
  | 'setup-changed'
  // No scanner setup is saved.
  | 'not-set-up'
  // The saved setup exists but cannot be opened (a locked keychain).
  | 'setup-unreadable';

/**
 * Whether trying again later, with nothing changed, can succeed. A permanent
 * failure needs the user (sign in again, review setup) or a different file.
 */
const TRANSIENT: ReadonlySet<ScanFailureReason> = new Set<ScanFailureReason>([
  'busy', 'unreachable', 'scanner-unavailable', 'scanner-error', 'read-failed', 'outdated-definitions', 'timed-out',
]);

export function isTransientScanFailure(reason: ScanFailureReason): boolean {
  return TRANSIENT.has(reason);
}

/**
 * The error main gives the user when a scan blocks a view, open or save. Each
 * one is also on the renderer's list of messages it shows as they are.
 */
export const SCAN_FAILURE_DOWNLOAD_MESSAGES: Readonly<Record<ScanFailureReason, string>> = {
  busy: 'Download blocked: the scanner is busy with other files. Try again in a moment.',
  'sign-in-rejected': 'Download blocked: the scanner sign-in is no longer valid. Sign in again in Security → Attachment scanning.',
  'forbidden-by-policy': 'Download blocked: the scanner accepted the sign-in, but its operator’s policy refused this request. Review scanner setup in Security → Attachment scanning.',
  unreachable: 'Download blocked: the scanner could not be reached. Check your connection and try again.',
  'untrusted-connection': 'Download blocked: the scanner’s certificate or redirect could not be trusted. Check the scanner address in Security → Attachment scanning.',
  'scanner-unavailable': 'Download blocked: the scanner is not accepting files right now. Try again later.',
  'scanner-error': 'Download blocked: the scanner could not finish this file. Try again.',
  'read-failed': 'Download blocked: the attachment could not be fetched from the mail server for scanning. Check this account’s connection and try again.',
  'policy-changed': 'Download blocked: the scanner changed its privacy terms or scan policy. Review scanner setup in Security → Attachment scanning.',
  'outdated-definitions': 'Download blocked: the scanner’s virus definitions are out of date. Try again later.',
  'too-large': 'Download blocked: this attachment is too large to scan.',
  // Kept word for word: this message was already specific before reasons existed.
  'incomplete-scan': 'Download blocked: the attachment could not be fully scanned.',
  // The host's own message for its deadline, which the user already sees for it.
  'timed-out': 'Attachment download timed out.',
  // Kept word for word: this message was already specific before reasons existed.
  'setup-changed': 'Download blocked: scanner settings changed. Review scanner setup and try again.',
  'not-set-up': 'Configure ClamAV Scan before downloading attachments.',
  'setup-unreadable': 'Download blocked: the saved scanner sign-in could not be opened. Unlock the system keychain, or sign in again in Security → Attachment scanning.',
};

/** What happened, in words, for the Security page's last failure and connection test. */
export const SCAN_FAILURE_DESCRIPTIONS: Readonly<Record<ScanFailureReason, string>> = {
  busy: 'Too many attachments were being scanned at once.',
  'sign-in-rejected': 'The scanner did not accept the saved sign-in. Sign in again.',
  'forbidden-by-policy': 'The scanner accepted the sign-in, but its operator’s policy refused the request. Review the scanner setup.',
  unreachable: 'The scanner could not be reached: no connection, or it did not answer in time.',
  'untrusted-connection': 'The scanner’s certificate could not be verified, or it tried to redirect the app elsewhere. Check the scanner address.',
  'scanner-unavailable': 'The scanner was not accepting files: it was busy, down, or its limit was reached.',
  'scanner-error': 'The scanner could not finish the file, or sent an answer the app could not use.',
  'read-failed': 'The attachment could not be fetched from the mail server for scanning.',
  'policy-changed': 'The scanner changed its privacy terms or scan policy since you approved it. Review setup.',
  'outdated-definitions': 'The scanner’s virus definitions were out of date.',
  'too-large': 'The attachment was too large to scan.',
  'incomplete-scan': 'The scanner could not inspect the whole file (for example an encrypted archive), so it could not be cleared.',
  'timed-out': 'The scan took longer than the app waits for one.',
  'setup-changed': 'Scanner settings changed while the file was being scanned.',
  'not-set-up': 'Scanning is not set up yet.',
  'setup-unreadable': 'The saved scanner sign-in could not be opened. The system keychain may be locked.',
};

/** The most recent failed scan for one scanner extension, this app session. */
export interface ScanFailureRecord {
  reason: ScanFailureReason;
  transient: boolean;
  /** Epoch milliseconds. */
  at: number;
}

/** An enabled scanner extension, as Security → Attachment scanning lists it. */
export interface AttachmentScannerSummary {
  extensionId: string;
  /** The extension's own name, from its manifest. */
  name: string;
  /** Installed intact and turned on (see `isScannerExtensionAvailable`). */
  available: boolean;
  /** Holds the attachment-scanning permission. */
  granted: boolean;
  lastFailure: ScanFailureRecord | null;
}

/** The answer of a read-only check of the saved scanner setup. */
export type ScannerConnectionTest =
  | {
      ok: true;
      /** Epoch milliseconds. */
      checkedAt: number;
      engine: { name: string; version: string; signatureVersion: string; signaturesUpdatedAt: string };
    }
  | { ok: false; checkedAt: number; reason: ScanFailureReason; transient: boolean };
