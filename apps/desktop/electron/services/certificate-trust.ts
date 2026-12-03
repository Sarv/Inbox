/**
 * Which certificate a password account's mail server may present (CASA 4.1.2).
 *
 * Every mail connection verifies its certificate (resolveTlsOptions in core).
 * A server with its own certificate — self-signed, or from a private CA — is
 * reachable only once the user has approved that exact certificate, and then
 * ONLY that certificate is accepted for that account, transport, host and port:
 * a pin. This module owns the pins on the main-process side:
 *
 *   - `applyCertificatePin` puts the account's pin (or none) on a connect config
 *     right before it is dialled, replacing whatever the config arrived with —
 *     the window cannot supply or change a pin.
 *   - The trust question is NEVER asked automatically. A focus/online
 *     reconnect, a background sync, the pool or the Inbox Agent meeting an
 *     untrusted certificate gets the refusal at once (the window shows a banner
 *     pointing to Settings → Accounts). Otherwise anyone on a café network could
 *     make "Trust this certificate?" pop up unprompted, and one click would hand
 *     them the password on the retry.
 *   - Only a connect the USER just started asks: the window arms it with
 *     `certificates:review` (`armCertificateReview`) right before the connect —
 *     the add-account test, Settings → Reconnect / Save / Verify, the
 *     re-enter-password dialog, the onboarding submit. An arm is bound to one
 *     account and transport, is used by the next connect of that pair, lapses
 *     after a minute, and is rate-limited so a compromised window cannot raise
 *     the dialog over and over. The dialog is main's own and native: the window
 *     cannot click it.
 *   - The dialog shows the certificate the server presents (fetched by main), the
 *     account (from main's registry) and why it asks (from main's vault — an
 *     account saved with the retired "allow self-signed" switch is told so). An
 *     expired or not-yet-valid certificate cannot be approved. "Trust" stores the
 *     pin with the account's saved credentials (a write that fails loudly) and
 *     dials once more — for the same account, or not at all.
 *   - OAuth connections never use pins and never ask.
 *
 * A vault that cannot be read gives no pin (the connection verifies against the
 * system trust store, which refuses the self-signed server) and approves nothing.
 *
 * Logs name the account (accountLogLabel), the transport and the outcome — never
 * a host, a fingerprint or anything from the certificate.
 */
import {
  accountLogLabel,
  CERTIFICATE_UNTRUSTED,
  CertificateInspectionError,
  certificateOutsideValidity,
  createLogger,
  failureCause,
  inspectServerCertificate,
  normalizeFingerprint,
  type CertificateInspection,
  type CertificatePin,
  type ConnectionSecurity,
  type PresentedCertificate,
} from '@sarvinbox/core';
import { BrowserWindow, dialog, type MessageBoxOptions, type WebContents } from 'electron';

import { readRegistryAccounts } from './accounts-registry';
import {
  getAccountSecrets,
  removeAccountCertificatePin,
  setAccountCertificatePin,
  type CertificateKind,
  type CertificatePinRecord,
} from './secure-credential-store';
import { normalizeHost } from './vault-credentials';

const logger = createLogger('certificate-trust');

/** The parts of an IMAP/SMTP config a pin is bound to and applied on. */
export interface PinnableConfig {
  host: string;
  port: number;
  authMethod?: string;
  certificatePin?: CertificatePin;
}

const hasUsablePin = (pin: CertificatePinRecord | undefined): pin is CertificatePinRecord =>
  !!pin && !!normalizeFingerprint(pin.sha256) && typeof pin.pem === 'string' && !!pin.pem;

/**
 * The certificate approved for this connection — account (any of `ids`),
 * transport, host and port all matching — or null. Throws when the vault
 * cannot be read, so a caller can never mistake "unreadable" for "none".
 */
export async function findCertificatePin(
  ids: readonly string[],
  kind: CertificateKind,
  host: string,
  port: number,
): Promise<CertificatePinRecord | null> {
  const wanted = normalizeHost(host);
  if (!wanted) return null;
  for (const id of new Set(ids)) {
    if (!id) continue;
    const pin = (await getAccountSecrets(id))?.certificates?.[kind];
    if (!hasUsablePin(pin) || normalizeHost(pin.host) !== wanted || pin.port !== port) continue;
    return pin;
  }
  return null;
}

/** Any certificate this account approved for `kind`, whatever its server. Throws when the vault cannot be read. */
async function anyCertificatePin(ids: readonly string[], kind: CertificateKind): Promise<CertificatePinRecord | null> {
  for (const id of new Set(ids)) {
    if (!id) continue;
    const pin = (await getAccountSecrets(id))?.certificates?.[kind];
    if (pin) return pin;
  }
  return null;
}

/**
 * `config` with exactly the pin main has for it: the stored one for a password
 * account's host and port, else none. A pin the config arrived with (from the
 * window) is always dropped, and OAuth never gets one. A vault that cannot be
 * read gives none — normal verification, which refuses any certificate the
 * system does not trust — never "trusted".
 */
export async function applyCertificatePin<C extends PinnableConfig>(config: C, kind: CertificateKind, ids: readonly string[]): Promise<C> {
  const { certificatePin: _fromTheWindow, ...rest } = config;
  if (config.authMethod === 'oauth2') return rest as C;
  let pin: CertificatePinRecord | null = null;
  try {
    pin = await findCertificatePin(ids, kind, config.host, config.port);
  } catch (error) {
    logger.warn(`[Certificates] approved certificates unreadable for a ${kind} connection of ${accountLogLabel(ids[0])} (${failureCause(error)}); verifying against the system trust store only`);
  }
  return (pin ? { ...rest, certificatePin: { sha256: pin.sha256, pem: pin.pem } } : rest) as C;
}

export interface CertificateTrustRequest {
  kind: CertificateKind;
  /** The account's vault ids; a new pin is stored under the first, and the review arm is matched on it. */
  ids: readonly string[];
  host: string;
  port: number;
  security: ConnectionSecurity;
  /** The window that asked; the dialog is modal to it. May be null. */
  window?: BrowserWindow | null;
}

export type CertificateTrustOutcome =
  /** Something changed (a certificate was approved, or a pin removed): dial again. */
  | { outcome: 'retry' }
  | { outcome: 'refused'; message: string; retryable: boolean };

const KIND_LABEL: Record<CertificateKind, string> = { imap: 'incoming mail (IMAP)', smtp: 'outgoing mail (SMTP)' };

/** The user chose Cancel: the account stays refused until they review it from the settings. */
export function certificateDeclinedMessage(host: string, port: number): string {
  return `Sarv Inbox did not connect to ${host}:${port} because the certificate it presents has not been approved. `
    + 'To review the certificate again, open Settings → Accounts and reconnect the account.';
}

function certificateDateMessage(host: string, port: number, problem: 'expired' | 'not-yet-valid'): string {
  return problem === 'expired'
    ? `The certificate ${host}:${port} presents has expired, so it cannot be trusted. Ask the server's administrator to renew it.`
    : `The certificate ${host}:${port} presents is not valid yet, so it cannot be trusted. Check this computer's date and time, or ask the server's administrator.`;
}

function certificateUnavailableMessage(host: string, port: number): string {
  return `Sarv Inbox could not fetch the certificate ${host}:${port} presents, so it cannot be reviewed right now. Try reconnecting the account again.`;
}

function certificateNotSavedMessage(host: string, port: number): string {
  return `Sarv Inbox could not save the certificate you approved for ${host}:${port}, so it is not trusted yet. Try again.`;
}

/** The retry after an approval would not reach the account that asked. */
export const ACCOUNT_CHANGED_DURING_REVIEW = 'The account on screen changed while the certificate was being reviewed, so Sarv Inbox did not connect. Reconnect the account to try again.';

/** What main's own records say about the account asking: its address (registry) and whether it used the retired switch (vault). */
interface AccountFacts {
  label: string | null;
  legacyInsecureTLS: boolean;
}

async function accountFacts(ids: readonly string[], kind: CertificateKind): Promise<AccountFacts> {
  let label: string | null = null;
  try {
    label = readRegistryAccounts().find((account) => ids.includes(account.id))?.email || null;
  } catch { /* wording only: no account line */ }
  let legacyInsecureTLS = false;
  try {
    for (const id of new Set(ids)) {
      if (id && (await getAccountSecrets(id))?.[kind]?.allowInsecureTLS === true) {
        legacyInsecureTLS = true;
        break;
      }
    }
  } catch { /* wording only */ }
  return { label, legacyInsecureTLS };
}

const describeLines = (req: CertificateTrustRequest, leaf: PresentedCertificate, facts: AccountFacts): string[] => [
  ...(facts.label ? [`Account: ${facts.label}`] : []),
  `Server: ${req.host}:${req.port} (${KIND_LABEL[req.kind]})`,
  `Issued to: ${oneLine(leaf.subject)}`,
  `Issued by: ${oneLine(leaf.issuer)}`,
  `Valid from: ${leaf.validFrom}`,
  `Valid until: ${leaf.validTo}`,
  'SHA-256 fingerprint:',
  leaf.sha256,
];

/** A certificate's distinguished name (Node prints one field per line) on one line. */
function oneLine(name: string): string {
  return name.split('\n').map((part) => part.trim()).filter(Boolean).join(', ');
}

const NO_FACTS: AccountFacts = { label: null, legacyInsecureTLS: false };

/**
 * The approval dialog: Cancel is the default, and the only other choice trusts
 * exactly this certificate. `replacing` is ANY certificate the account already
 * trusts for this transport: trusting a new one replaces it, so the dialog says
 * so — "CHANGED" when it is the same server, the old server otherwise.
 */
export function trustDialogOptions(
  req: CertificateTrustRequest,
  leaf: PresentedCertificate,
  replacing: CertificatePinRecord | null,
  facts: AccountFacts = NO_FACTS,
): MessageBoxOptions {
  const sameServer = !!replacing && normalizeHost(replacing.host) === normalizeHost(req.host) && replacing.port === req.port;
  const intro = replacing
    ? (sameServer
      ? `The certificate for ${req.host} has CHANGED since you approved it.`
      : `This account already trusts a certificate for ${replacing.host}:${replacing.port}. Trusting this one REPLACES it.`)
      + ' If you did not expect this, someone may be intercepting the connection — choose Cancel.'
    : facts.legacyInsecureTLS
      ? `This account was set to accept any certificate from its server. Sarv Inbox now accepts only a certificate you approve, so it asks you once.`
      : `${req.host} presented a certificate that your system does not trust.`;
  return {
    type: 'warning',
    title: 'Untrusted certificate',
    message: replacing ? `Trust the new certificate for ${req.host}?` : `Trust the certificate for ${req.host}?`,
    detail: [
      intro,
      '',
      ...describeLines(req, leaf, facts),
      ...(replacing ? ['', `Currently trusted (${replacing.host}:${replacing.port}):`, replacing.sha256] : []),
      '',
      'Trust it only if you know this server uses its own certificate and the fingerprint matches the one your administrator gave you. '
        + 'Sarv Inbox will then accept exactly this certificate for this server, and refuse every other one.',
    ].join('\n'),
    buttons: ['Trust this certificate', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
}

/** For a certificate that cannot be approved: no trust button at all. */
export function untrustableDialogOptions(req: CertificateTrustRequest, leaf: PresentedCertificate, problem: 'expired' | 'not-yet-valid', facts: AccountFacts = NO_FACTS): MessageBoxOptions {
  return {
    type: 'error',
    title: 'Certificate cannot be trusted',
    message: problem === 'expired' ? `The certificate for ${req.host} has expired.` : `The certificate for ${req.host} is not valid yet.`,
    detail: [
      `${certificateDateMessage(req.host, req.port, problem)} Sarv Inbox did not connect and did not send your password.`,
      '',
      ...describeLines(req, leaf, facts),
    ].join('\n'),
    buttons: ['OK'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

/** For a pin that now blocks a certificate the system trusts. */
export function systemTrustedDialogOptions(req: CertificateTrustRequest, leaf: PresentedCertificate, facts: AccountFacts = NO_FACTS): MessageBoxOptions {
  return {
    type: 'warning',
    title: 'Certificate changed',
    message: `${req.host} now presents a certificate your system trusts.`,
    detail: [
      'It is not the certificate you approved for this account, so Sarv Inbox refused it. If the server has switched to a certificate from a public authority, '
        + 'stop using the approved certificate and Sarv Inbox will check this server like any other.',
      '',
      ...describeLines(req, leaf, facts),
    ].join('\n'),
    buttons: ['Stop using the approved certificate', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
}

/** The window an IPC request came from — the approval dialog's parent — or null. */
export function requestingWindow(event: unknown): BrowserWindow | null {
  const sender = (event as { sender?: unknown } | null | undefined)?.sender;
  if (!sender) return null;
  try {
    return BrowserWindow.fromWebContents(sender as WebContents) ?? null;
  } catch {
    return null;
  }
}

/** Test seam: the network inspection, the dialog and the clock. */
export interface CertificateTrustDeps {
  inspect: typeof inspectServerCertificate;
  showMessageBox: (window: BrowserWindow | null, options: MessageBoxOptions) => Promise<{ response: number }>;
  now: () => number;
}

const defaultDeps: CertificateTrustDeps = {
  inspect: (target) => inspectServerCertificate(target),
  showMessageBox: (window, options) => (window && !window.isDestroyed() ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options)),
  now: () => Date.now(),
};
let deps: CertificateTrustDeps = defaultDeps;

/** Replace the inspection / dialog / clock for a test; returns a restore function. */
export function setCertificateTrustDepsForTest(overrides: Partial<CertificateTrustDeps>): () => void {
  deps = { ...defaultDeps, ...overrides };
  return () => { deps = defaultDeps; };
}

// ===== The review arm: only a connect the user just started may ask ==========

/** How long an arm waits for its connect. */
export const REVIEW_ARM_TTL_MS = 60_000;
/** One arm per account+transport per this long: the window cannot raise the dialog over and over. */
export const REVIEW_ARM_INTERVAL_MS = 10_000;
/** And at most this many arms a minute across all accounts (fabricated ids included). */
export const REVIEW_ARMS_PER_MINUTE = 10;

const armKey = (accountId: string, kind: CertificateKind): string => `${accountId}\u0000${kind}`;
const armedUntil = new Map<string, number>();
const lastArmedAt = new Map<string, number>();
let recentArms: number[] = [];

/**
 * The user just asked to (re)connect this account's `kind` server from a form:
 * its next connect may ask about an untrusted certificate. Refused ('too-soon')
 * within REVIEW_ARM_INTERVAL_MS of the last arm for the same pair, or past the
 * per-minute cap.
 */
export function armCertificateReview(accountId: string, kind: CertificateKind): 'armed' | 'too-soon' {
  const now = deps.now();
  recentArms = recentArms.filter((at) => at > now - 60_000);
  for (const [key, at] of lastArmedAt) if (at <= now - REVIEW_ARM_TTL_MS) lastArmedAt.delete(key);
  for (const [key, until] of armedUntil) if (until < now) armedUntil.delete(key);
  const key = armKey(accountId, kind);
  const last = lastArmedAt.get(key);
  if ((last !== undefined && now - last < REVIEW_ARM_INTERVAL_MS) || recentArms.length >= REVIEW_ARMS_PER_MINUTE) {
    logger.info(`[Certificates] ${kind} review for ${accountLogLabel(accountId)}: not armed (too soon after the last one)`);
    return 'too-soon';
  }
  lastArmedAt.set(key, now);
  recentArms.push(now);
  armedUntil.set(key, now + REVIEW_ARM_TTL_MS);
  return 'armed';
}

/** Use up the arm for this account+transport: true when the user armed it and it has not lapsed. */
export function takeCertificateReview(accountId: string | undefined, kind: CertificateKind): boolean {
  if (!accountId) return false;
  const key = armKey(accountId, kind);
  const until = armedUntil.get(key);
  armedUntil.delete(key);
  return until !== undefined && until >= deps.now();
}

// ===== The question ==========================================================

const keyOf = (owner: string, kind: CertificateKind, host: string, port: number): string => [owner, kind, normalizeHost(host), port].join('\u0000');

/** Questions on screen or about to be, per account+transport+host+port: concurrent armed connects share one. */
const inFlight = new Map<string, Promise<CertificateTrustOutcome>>();

/**
 * Ask the user whether to trust the certificate this server presents, after
 * an ARMED connect was refused over it. Only `withCertificateApproval` calls
 * this, and only for a connect that took a review arm.
 */
export function requestCertificateTrust(req: CertificateTrustRequest): Promise<CertificateTrustOutcome> {
  const owner = req.ids[0] ?? '';
  const key = keyOf(owner, req.kind, req.host, req.port);
  const running = inFlight.get(key);
  if (running) return running;
  const decision = decide(req, owner).finally(() => inFlight.delete(key));
  inFlight.set(key, decision);
  return decision;
}

async function decide(req: CertificateTrustRequest, owner: string): Promise<CertificateTrustOutcome> {
  const label = `${req.kind} certificate for ${accountLogLabel(owner)}`;
  let inspection: CertificateInspection;
  try {
    inspection = await deps.inspect({ host: req.host, port: req.port, security: req.security, protocol: req.kind });
  } catch (error) {
    const reason = error instanceof CertificateInspectionError ? error.reason : failureCause(error);
    logger.warn(`[Certificates] ${label}: could not be fetched for review (${reason})`);
    return { outcome: 'refused', message: certificateUnavailableMessage(req.host, req.port), retryable: true };
  }
  const { leaf } = inspection;

  let exact: CertificatePinRecord | null;
  let anyForKind: CertificatePinRecord | null;
  try {
    exact = await findCertificatePin(req.ids, req.kind, req.host, req.port);
    anyForKind = exact ?? await anyCertificatePin(req.ids, req.kind);
  } catch (error) {
    // Nothing can be approved into a store that cannot be read.
    logger.warn(`[Certificates] ${label}: approved certificates unreadable (${failureCause(error)}); not asking`);
    return { outcome: 'refused', message: certificateNotSavedMessage(req.host, req.port), retryable: true };
  }
  const facts = await accountFacts(req.ids, req.kind);

  const dateProblem = certificateOutsideValidity(leaf, deps.now());
  if (dateProblem) {
    logger.warn(`[Certificates] ${label}: presented certificate is ${dateProblem}; cannot be approved`);
    await deps.showMessageBox(req.window ?? null, untrustableDialogOptions(req, leaf, dateProblem, facts));
    return { outcome: 'refused', message: certificateDateMessage(req.host, req.port, dateProblem), retryable: false };
  }

  if (inspection.systemTrusted) {
    if (!exact) {
      // The certificate verifies now: the refusal was for a certificate this
      // server no longer presents. Dial again; nothing to approve.
      logger.info(`[Certificates] ${label}: now verified by the system trust store; retrying without a question`);
      return { outcome: 'retry' };
    }
    const { response } = await deps.showMessageBox(req.window ?? null, systemTrustedDialogOptions(req, leaf, facts));
    if (response !== 0) {
      logger.info(`[Certificates] ${label}: kept the approved certificate; refused the system-trusted one`);
      return { outcome: 'refused', message: certificateDeclinedMessage(req.host, req.port), retryable: false };
    }
    try {
      await removeAccountCertificatePin(req.ids, req.kind);
    } catch (error) {
      logger.warn(`[Certificates] ${label}: could not remove the approved certificate (${failureCause(error)})`);
      return { outcome: 'refused', message: certificateNotSavedMessage(req.host, req.port), retryable: true };
    }
    logger.info(`[Certificates] ${label}: approved certificate removed; the system trust store decides`);
    return { outcome: 'retry' };
  }

  // Any certificate already trusted for this transport is named as replaced,
  // never silently overwritten (a re-approval of the very same one is not a change).
  const replacing = anyForKind && (anyForKind.sha256 !== leaf.sha256 || !exact) ? anyForKind : null;
  const { response } = await deps.showMessageBox(req.window ?? null, trustDialogOptions(req, leaf, replacing, facts));
  if (response !== 0) {
    logger.info(`[Certificates] ${label}: declined${facts.legacyInsecureTLS ? ' (account had accepted any certificate before)' : ''}`);
    return { outcome: 'refused', message: certificateDeclinedMessage(req.host, req.port), retryable: false };
  }
  try {
    await setAccountCertificatePin(owner, req.kind, {
      host: normalizeHost(req.host),
      port: req.port,
      sha256: leaf.sha256,
      pem: leaf.pem,
      approvedAt: deps.now(),
      subject: leaf.subject,
      issuer: leaf.issuer,
      validFrom: leaf.validFrom,
      validTo: leaf.validTo,
    });
  } catch (error) {
    logger.warn(`[Certificates] ${label}: approved, but could not be saved (${failureCause(error)})`);
    return { outcome: 'refused', message: certificateNotSavedMessage(req.host, req.port), retryable: true };
  }
  logger.info(`[Certificates] ${label}: approved${replacing ? ' (replaced the earlier one)' : ''}${facts.legacyInsecureTLS ? ' (account had accepted any certificate before)' : ''}`);
  return { outcome: 'retry' };
}

/** What a connect handler answers: success, or a failure that may carry the certificate code. */
export interface ConnectAnswer {
  success: boolean;
  error?: string;
  code?: string;
  retryable?: boolean;
}

export interface ApprovalOptions {
  /**
   * What the retry must still be connecting for — e.g. the account on screen,
   * whose engine or SMTP client the handler resolves when it runs. Read right
   * after the first attempt and again before the retry; if it changed (the user
   * switched accounts while the dialog was open), there is no retry.
   */
  sameTarget?: () => unknown;
}

/**
 * Run a connect. The review arm for its account+transport is used up FIRST
 * (whether or not anything goes wrong), so only the connect the user started
 * can ask. When it was refused over the certificate:
 *   - not armed (every automatic path), or OAuth (`request` null): the refusal
 *     is returned at once — no inspection, no dialog;
 *   - armed: main asks, and on approval runs the connect once more, for the
 *     same target (`options.sameTarget`) or not at all. A second certificate
 *     refusal is returned as it is (the server changed its certificate between
 *     the question and the retry: no second question).
 */
export async function withCertificateApproval<R extends ConnectAnswer>(
  attempt: () => Promise<R>,
  request: () => CertificateTrustRequest | null,
  options: ApprovalOptions = {},
): Promise<R | { success: false; error: string; retryable: boolean; code: typeof CERTIFICATE_UNTRUSTED }> {
  const req = request();
  const armed = req ? takeCertificateReview(req.ids[0], req.kind) : false;
  const first = await attempt();
  if (first.success || first.code !== CERTIFICATE_UNTRUSTED || !req || !armed) return first;
  const target = options.sameTarget?.();
  const decision = await requestCertificateTrust(req);
  if (decision.outcome === 'refused') {
    return { success: false, error: decision.message, retryable: decision.retryable, code: CERTIFICATE_UNTRUSTED };
  }
  if (options.sameTarget && options.sameTarget() !== target) {
    logger.warn(`[Certificates] ${req.kind} review for ${accountLogLabel(req.ids[0])}: the account changed during the question; not retrying`);
    return { success: false, error: ACCOUNT_CHANGED_DURING_REVIEW, retryable: true, code: CERTIFICATE_UNTRUSTED };
  }
  return attempt();
}

/** What the account settings show about an approved certificate (no PEM). */
export interface CertificatePinSummary {
  host: string;
  port: number;
  sha256: string;
  approvedAt: number;
  subject: string;
  issuer: string;
  validTo: string;
}

/** The approved certificates of one account, per transport. Throws when the vault cannot be read. */
export async function listAccountCertificates(accountId: string): Promise<Partial<Record<CertificateKind, CertificatePinSummary>>> {
  const certificates = (await getAccountSecrets(accountId))?.certificates ?? {};
  const out: Partial<Record<CertificateKind, CertificatePinSummary>> = {};
  for (const kind of ['imap', 'smtp'] as const) {
    const pin = certificates[kind];
    if (!pin) continue;
    out[kind] = { host: pin.host, port: pin.port, sha256: pin.sha256, approvedAt: pin.approvedAt, subject: pin.subject, issuer: pin.issuer, validTo: pin.validTo };
  }
  return out;
}

/**
 * Stop trusting the approved certificate for `kind` of this account. Automatic
 * reconnects then meet the refusal (no question); reconnecting from the account
 * settings asks again. Answers whether one was removed; throws when the vault
 * cannot be read or written.
 */
export async function removeAccountCertificate(accountId: string, kind: CertificateKind): Promise<boolean> {
  const removed = await removeAccountCertificatePin([accountId], kind);
  logger.info(`[Certificates] ${kind} certificate for ${accountLogLabel(accountId)}: ${removed ? 'removed by the user' : 'nothing to remove'}`);
  return removed;
}

/** Test seam: forget every question and arm. */
export function resetCertificateTrustForTest(): void {
  inFlight.clear();
  armedUntil.clear();
  lastArmedAt.clear();
  recentArms = [];
}
