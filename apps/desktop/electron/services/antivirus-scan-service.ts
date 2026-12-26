import { createHash, randomUUID } from 'node:crypto';

import type { AntivirusScanJob, AntivirusScanTarget, AntivirusSetupStatus, ExtensionSecurityBackend } from '@sarvinbox/core';
import { createLogger, errorDiagnostic, FAILURE_CODES, isAttachmentSizeLimitError, isTimeoutError, isUserFacingError,
  UserFacingError, waitForAbortableOperation } from '@sarvinbox/core';

import { isTransientScanFailure, SCAN_FAILURE_DOWNLOAD_MESSAGES, type ScanFailureReason, type ScanFailureRecord,
  type ScannerConnectionTest } from '../../src/utils/attachment-scan-failures';

import { consentFingerprint, hasControlCharacters, object, opaqueId, ScannerError, scanFailureReason, ScannerTransport, scannerOrigin, timestamp,
  underlyingCause, validateCapabilities, validateEngine, type ScannerCapabilities } from './antivirus-transport';
import { downloadCancelled, type AttachmentTransferBytes } from './attachment-download-protection';

const logger = createLogger('antivirus-scan');

export interface ScanSource {
  accountId: string;
  messageId: string;
  kind: 'attachment' | 'email-body';
  displayName: string;
  byteLength: number | null;
  partId?: string;
  partFilename?: string;
  folderPath?: string;
  uid?: number;
  unavailableReason?: string;
  unavailableCode?: 'account-offline' | 'encrypted-content' | 'attachment-location';
}

export interface ScannerConfiguration {
  endpoint: string;
  credential: string;
  allowedAccountIds: string[];
  allowBody: boolean;
  capabilities: ScannerCapabilities;
  fingerprint: string;
}

export interface AntivirusDependencies {
  readConfiguration(extensionId: string): Promise<ScannerConfiguration | undefined>;
  writeConfiguration(extensionId: string, config: ScannerConfiguration | undefined, storage?: AntivirusSetupStatus['credentialStorage']): Promise<void>;
  credentialStorage?(extensionId: string): AntivirusSetupStatus['credentialStorage'];
  newConfigurationStorage?(): AntivirusSetupStatus['credentialStorage'];
  savedCredentialsLocked?(extensionId: string): boolean;
  accounts(): Array<{ id: string; name: string; email: string }>;
  sources(messageId: string, accountId: string, signal?: AbortSignal): Promise<ScanSource[]>;
  read(source: ScanSource, maxBytes: number, signal?: AbortSignal, onProgress?: (transferredBytes: number) => void): Promise<Buffer>;
  openSetup(extensionId: string): void;
  allowDevelopmentLoopback: boolean;
  requestFetch?: typeof fetch;
  now?: () => number;
  pollMs?: number;
}

interface Target extends ScanSource { targetId: string; extensionId: string; generation: number }
interface Work {
  job: AntivirusScanJob;
  extensionId: string;
  config: ScannerConfiguration;
  generation: number;
  targets: Target[];
  abort: AbortController;
  transport: ScannerTransport;
  ticketId?: string;
  finishedAt?: number;
  /** Why the scan gave no verdict, once `run` has recorded it. */
  failure?: ScanFailureReason;
  /** `given`: bytes the caller already holds, scanned instead of what the server would send. */
  download?: { given?: Buffer; content?: Buffer; onProgress?: (phase: 'downloading' | 'uploading' | 'scanning', bytes?: AttachmentTransferBytes) => void };
}
export interface VerifiedAttachmentDownload {
  content: Buffer;
  assertCurrent(): Promise<void>;
  dispose(): void;
}
/** A host-only snapshot proving setup is still missing for this one action. */
export interface AttachmentSetupRequirement {
  assertCurrent(): Promise<void>;
}
const terminal = new Set(['completed', 'cancelled', 'error', 'expired']);
/**
 * What a scan job's `error` says (the extension panel shows it): a sentence our
 * code wrote for the user, or a fixed one — never a caught error's text, which
 * can quote the mail server or the scanner (CASA 6.2.1).
 */
const safeError = (error: unknown): string => isUserFacingError(error) ? error.message : 'The scan could not be completed.';

/**
 * A view, open or save the scanner did not clear, saying why in the user's
 * words. `code` is the reason, so the IPC handler's `errorDiagnostic` line
 * names it too; the message never carries the file, the message or the server.
 */
/**
 * A download the scan could not clear. A `UserFacingError`: its sentence is the
 * fixed one for its reason (SCAN_FAILURE_DOWNLOAD_MESSAGES), shown as written,
 * and the reason is its code.
 */
export class AttachmentScanBlockedError extends UserFacingError {
  declare readonly code: ScanFailureReason;
  constructor(reason: ScanFailureReason) {
    super(SCAN_FAILURE_DOWNLOAD_MESSAGES[reason], { code: reason });
    this.name = 'AttachmentScanBlockedError';
  }
}

/**
 * What a per-item verdict that is not a clean one says about the scan, by the
 * scanner's own reason code (the same codes the panel words). Anything else is
 * read from the verdict: `incomplete` could not cover the file, `error` failed.
 */
const VERDICT_FAILURES: Readonly<Record<string, ScanFailureReason>> = {
  stale_definitions: 'outdated-definitions', engine_unavailable: 'scanner-unavailable',
  scan_timeout: 'scanner-error', scan_failed: 'scanner-error', ticket_deadline_expired: 'scanner-error', cancelled: 'scanner-error',
  encrypted_archive: 'incomplete-scan', scan_limit: 'incomplete-scan', coverage_unknown: 'incomplete-scan', invalid_content: 'incomplete-scan',
};
function verdictFailure(verdict?: { verdict: string; code: string }): ScanFailureReason {
  if (verdict && Object.prototype.hasOwnProperty.call(VERDICT_FAILURES, verdict.code)) return VERDICT_FAILURES[verdict.code]!;
  return verdict?.verdict === 'incomplete' ? 'incomplete-scan' : 'scanner-error';
}

/** Who a saved credential is, without keeping it: a rejection is remembered for this pair only. */
const credentialIdentity = (config: Pick<ScannerConfiguration, 'endpoint' | 'credential'>): string =>
  createHash('sha256').update(JSON.stringify([config.endpoint, config.credential])).digest('hex');

/** Content/credentials remain in main. The extension receives opaque handles and verdicts only. */
export class AntivirusScanService implements ExtensionSecurityBackend {
  private contexts = new Map<string, { messageId?: string; accountId?: string; targets: Target[]; generation: number }>();
  private generations = new Map<string, number>();
  private accountGenerations = new Map<string, number>();
  private jobs = new Map<string, Work>();
  private probes = new Map<string, { extensionId: string; config: ScannerConfiguration; expires: number; credentialStorage?: AntivirusSetupStatus['credentialStorage'] }>();
  /** The most recent failed scan per extension, this session. Codes and times only. */
  private lastFailures = new Map<string, ScanFailureRecord>();
  /** Per extension: the saved credential the scanner last refused (by identity, never the value). */
  private rejectedSignIns = new Map<string, string>();
  private sweep: ReturnType<typeof setInterval>;
  private disposed = false;
  constructor(private deps: AntivirusDependencies) {
    this.sweep = setInterval(() => this.prune(), 5000);
    this.sweep.unref();
  }
  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private iso(): string { return new Date(this.now()).toISOString(); }
  private generation(id: string): number { return this.generations.get(id) ?? 0; }
  private transport(config: Pick<ScannerConfiguration, 'endpoint' | 'credential'>): ScannerTransport {
    return new ScannerTransport(config.endpoint, config.credential, this.deps.requestFetch);
  }
  private publicSetup(config?: ScannerConfiguration, extensionId?: string): AntivirusSetupStatus {
    const accounts = this.deps.accounts();
    return { endpoint: config?.endpoint ?? '', configured: !!config, enabled: !!config,
      ...(extensionId && this.deps.credentialStorage ? { credentialStorage: this.deps.credentialStorage(extensionId) } : {}),
      ...(config && extensionId && this.signInRejected(extensionId, config) ? { signInRejected: true } : {}),
      allowedAccountIds: config?.allowedAccountIds.filter(id => accounts.some(a => a.id === id)) ?? [],
      allowBody: config?.allowBody ?? false, accounts,
      operator: config?.capabilities.operator.name, region: config?.capabilities.operator.region,
      privacyPolicyUrl: config?.capabilities.operator.privacyPolicyUrl,
      privacyTermsVersion: config?.capabilities.operator.privacyTermsVersion,
      scanPolicyVersion: config?.capabilities.engine.scanPolicyVersion,
      metadataRetentionSeconds: config?.capabilities.authenticationRetentionSeconds,
      contentLifetimeSeconds: config?.capabilities.contentLifetimeSeconds,
      resultLifetimeSeconds: config?.capabilities.resultLifetimeSeconds,
      developmentOnly: !!config && config.endpoint.startsWith('http:') };
  }
  async getSetup(extensionId: string): Promise<AntivirusSetupStatus> {
    const { accounts: _accounts, ...setup } = await this.getTrustedSetup(extensionId);
    return setup;
  }
  async getTrustedSetup(extensionId: string): Promise<AntivirusSetupStatus> {
    try { return this.publicSetup(await this.deps.readConfiguration(extensionId), extensionId); }
    catch (error) {
      // This is a UI disclosure only, never proof of missing scanner setup.
      // Download/setup guards continue to call readConfiguration directly and
      // fail closed until an intentional new sign-in replaces it in memory.
      if (!this.deps.savedCredentialsLocked?.(extensionId)) throw error;
      return { ...this.publicSetup(undefined, extensionId), configured: true, enabled: false,
        savedCredentialsLocked: true,
        error: 'Saved scanner sign-in is locked. Sign in again for this session, or unlock the system keychain.' };
    }
  }
  async getAttachmentSetupRequirement(extensionId: string, accountId: string): Promise<AttachmentSetupRequirement | undefined> {
    const assertAvailable = () => {
      if (this.disposed || !this.deps.accounts().some(account => account.id === accountId)) {
        throw new UserFacingError('The attachment account or antivirus service is unavailable.');
      }
    };
    // A saved setup that cannot be opened (a locked keychain) or is damaged is
    // never "setup missing": the view, open or save stops with its own reason,
    // which is kept as the last failure and logged once.
    const unreadable = (error: unknown): never => {
      throw new AttachmentScanBlockedError(this.recordFailure(extensionId, 'setup-unreadable', error));
    };
    const read = async (): Promise<ScannerConfiguration | undefined> => {
      try { return await this.deps.readConfiguration(extensionId); }
      catch (error) { return unreadable(error); }
    };
    const identity = (config?: ScannerConfiguration) => {
      if (config !== undefined) {
        try {
          object(config);
          if (!Array.isArray(config.allowedAccountIds) || config.allowedAccountIds.some(id => typeof id !== 'string' || !id) ||
            typeof config.allowBody !== 'boolean' || typeof config.fingerprint !== 'string' ||
            typeof config.endpoint !== 'string' || typeof config.credential !== 'string') throw new Error('Invalid configuration');
          scannerOrigin(config.endpoint, this.deps.allowDevelopmentLoopback);
          this.transport(config); // Validate the saved credential without making a request.
          // Stored engine metadata may be old; freshness is checked against the live scanner when scanning.
          const capabilities = validateCapabilities(config.capabilities, timestamp(config.capabilities?.engine?.signaturesUpdatedAt));
          if (consentFingerprint(capabilities) !== config.fingerprint) throw new Error('Invalid configuration');
        } catch (error) { unreadable(error); }
      }
      return createHash('sha256').update(JSON.stringify(config ?? null)).digest('hex');
    };
    assertAvailable();
    const generation = this.generation(extensionId);
    const accountGeneration = this.accountGenerations.get(accountId) ?? 0;
    // An unreadable configuration must throw; it is never proof of missing setup.
    const config = await read();
    assertAvailable();
    if (generation !== this.generation(extensionId) || accountGeneration !== (this.accountGenerations.get(accountId) ?? 0)) {
      throw new UserFacingError('Antivirus setup changed. Try again.');
    }
    const fingerprint = identity(config);
    if (config?.allowedAccountIds.includes(accountId)) return undefined;
    return { assertCurrent: async () => {
      assertAvailable();
      const current = await read();
      assertAvailable();
      if (generation !== this.generation(extensionId) || accountGeneration !== (this.accountGenerations.get(accountId) ?? 0) || identity(current) !== fingerprint) {
        throw new UserFacingError('Antivirus setup changed. Try again.');
      }
    } };
  }
  async openSetup(extensionId: string): Promise<void> { this.deps.openSetup(extensionId); }

  /** The most recent failed scan for this scanner since the app started, if any. */
  lastScanFailure(extensionId: string): ScanFailureRecord | null {
    const record = this.lastFailures.get(extensionId);
    return record ? { ...record } : null;
  }

  private signInRejected(extensionId: string, config: Pick<ScannerConfiguration, 'endpoint' | 'credential'>): boolean {
    return this.rejectedSignIns.get(extensionId) === credentialIdentity(config);
  }

  /** A credential the scanner accepted again is no longer reported as refused. */
  private signInAccepted(extensionId: string, config: Pick<ScannerConfiguration, 'endpoint' | 'credential'>): void {
    if (this.signInRejected(extensionId, config)) this.rejectedSignIns.delete(extensionId);
  }

  /**
   * Note one failed scan: kept as this scanner's last failure, and written as
   * ONE log line of codes (the reason, whether it can clear on its own, and
   * the underlying cause's class, code or HTTP status). Never the file name,
   * the message id, the scanner's path or any error's message text.
   */
  private recordFailure(extensionId: string, reason: ScanFailureReason, error?: unknown,
    config?: Pick<ScannerConfiguration, 'endpoint' | 'credential'>): ScanFailureReason {
    const transient = isTransientScanFailure(reason);
    this.lastFailures.set(extensionId, { reason, transient, at: this.now() });
    if (reason === 'sign-in-rejected' && config) this.rejectedSignIns.set(extensionId, credentialIdentity(config));
    logger.warn('Attachment scan failed', { extension: extensionId, reason, transient,
      ...(error === undefined ? {} : { cause: underlyingCause(error), error: errorDiagnostic(error) }) });
    return reason;
  }
  /** Each scan ends at most once (a thrown error, or the scanner's own failed ticket), so this runs at most once per scan. */
  private failWork(work: Work, reason: ScanFailureReason, error?: unknown): void {
    work.failure = this.recordFailure(work.extensionId, reason, error, work.config);
  }

  /**
   * Check the SAVED setup without changing it: ask the saved scanner origin,
   * with the saved credential, for its capabilities and compare its policy
   * with the one the user approved. Writes nothing, opens no setup, starts no
   * consent, and answers codes and engine facts only, never the credential.
   */
  async testConnection(extensionId: string): Promise<ScannerConnectionTest> {
    const checkedAt = this.now();
    const fail = (reason: ScanFailureReason, error?: unknown): ScannerConnectionTest => {
      logger.info('Scanner connection test failed', { extension: extensionId, reason,
        ...(error === undefined ? {} : { cause: underlyingCause(error), error: errorDiagnostic(error) }) });
      return { ok: false, checkedAt, reason, transient: isTransientScanFailure(reason) };
    };
    let config: ScannerConfiguration | undefined;
    try { config = await this.deps.readConfiguration(extensionId); }
    catch (error) { return fail('setup-unreadable', error); }
    if (!config) return fail('not-set-up');
    let transport: ScannerTransport;
    try {
      // Only the saved origin, re-validated, ever receives the saved credential.
      transport = this.transport({ endpoint: scannerOrigin(config.endpoint, this.deps.allowDevelopmentLoopback), credential: config.credential });
    } catch (error) { return fail('setup-unreadable', error); }
    let capabilities: ScannerCapabilities;
    try { capabilities = await transport.capabilities(); }
    catch (error) {
      const reason = scanFailureReason(error);
      if (reason === 'sign-in-rejected') this.rejectedSignIns.set(extensionId, credentialIdentity(config));
      return fail(reason, error);
    }
    this.signInAccepted(extensionId, config);
    if (consentFingerprint(capabilities) !== config.fingerprint) return fail('policy-changed');
    const { name, version, signatureVersion, signaturesUpdatedAt } = capabilities.engine;
    logger.info('Scanner connection test passed', { extension: extensionId });
    return { ok: true, checkedAt, engine: { name, version, signatureVersion, signaturesUpdatedAt } };
  }

  async probe(extensionId: string, endpoint: string, credential?: string): Promise<{ challenge: string; setup: AntivirusSetupStatus }> {
    const origin = scannerOrigin(endpoint, this.deps.allowDevelopmentLoopback);
    let previous: ScannerConfiguration | undefined;
    try { previous = await this.deps.readConfiguration(extensionId); }
    catch (error) {
      // Only an explicitly supplied NEW credential may probe while an old
      // encrypted sign-in is locked. A blank "keep existing" must still fail.
      if (!credential?.trim() || !this.deps.savedCredentialsLocked?.(extensionId)) throw error;
    }
    const secret = credential?.trim() || (previous?.endpoint === origin ? previous.credential : '');
    const capabilities = await this.transport({ endpoint: origin, credential: secret }).capabilities();
    const config: ScannerConfiguration = { endpoint: origin, credential: secret, capabilities,
      allowedAccountIds: [], allowBody: false, fingerprint: consentFingerprint(capabilities) };
    for (const [id, p] of this.probes) if (p.expires <= this.now() || p.extensionId === extensionId) this.probes.delete(id);
    if (this.probes.size >= 20) throw new UserFacingError('Too many pending scanner setups. Try again later.');
    const challenge = randomUUID();
    const credentialStorage = this.deps.newConfigurationStorage?.() ?? this.deps.credentialStorage?.(extensionId);
    this.probes.set(challenge, { extensionId, config, expires: this.now() + 300_000, credentialStorage });
    return { challenge, setup: { ...this.publicSetup(config, extensionId), ...(credentialStorage ? { credentialStorage } : {}), configured: false, enabled: false } };
  }

  async configure(extensionId: string, input: { challenge: string; allowedAccountIds: string[]; allowBody: boolean;
    attachmentConsent: boolean; bodyConsent: boolean }): Promise<AntivirusSetupStatus> {
    const probe = this.probes.get(input?.challenge);
    if (!probe || probe.extensionId !== extensionId || probe.expires <= this.now()) throw new UserFacingError('Check the scanner again before enabling it.');
    if (input.attachmentConsent !== true || (input.allowBody === true && input.bodyConsent !== true)) {
      throw new UserFacingError('Explicit consent is required for attachments and, separately, message text.');
    }
    if (!Array.isArray(input.allowedAccountIds) || !input.allowedAccountIds.length || input.allowedAccountIds.length > 100 ||
      new Set(input.allowedAccountIds).size !== input.allowedAccountIds.length ||
      input.allowedAccountIds.some(id => typeof id !== 'string' || !this.deps.accounts().some(a => a.id === id))) {
      throw new UserFacingError('Select existing accounts that may share selected content with this scanner.');
    }
    const fresh = await this.transport(probe.config).capabilities();
    if (consentFingerprint(fresh) !== probe.config.fingerprint) throw new UserFacingError('The scanner policy changed. Check it and review the disclosure again.');
    await this.cancelExtensionWork(extensionId);
    this.generations.set(extensionId, this.generation(extensionId) + 1);
    this.contexts.delete(extensionId);
    const config = { ...probe.config, capabilities: fresh, allowedAccountIds: [...input.allowedAccountIds], allowBody: input.allowBody === true };
    // The displayed lifetime belongs to this host-owned challenge. Keychain
    // recovery while consent is open must not turn "memory only" into a disk
    // write; verifying again can explicitly select OS-backed persistence.
    await this.deps.writeConfiguration(extensionId, config, probe.credentialStorage);
    this.probes.delete(input.challenge);
    // A failure under the replaced setup says nothing about this one.
    this.lastFailures.delete(extensionId);
    this.rejectedSignIns.delete(extensionId);
    return this.publicSetup(config, extensionId);
  }

  setMessageContext(extensionId: string, messageId?: string, accountId?: string): void {
    const previous = this.contexts.get(extensionId);
    if (previous?.messageId === messageId && previous?.accountId === accountId) return;
    this.contexts.set(extensionId, { messageId, accountId, targets: [], generation: this.generation(extensionId) });
  }

  async getTargets(extensionId: string): Promise<AntivirusScanTarget[]> {
    const context = this.contexts.get(extensionId);
    const config = await this.deps.readConfiguration(extensionId);
    if (!context?.messageId || !context.accountId || !config) return [];
    this.checkAccounts(config, [context.accountId]);
    {
      const sources = await this.deps.sources(context.messageId, context.accountId);
      if (this.contexts.get(extensionId) !== context) throw new UserFacingError('The selected message changed.');
      const descriptor = (s: ScanSource) => JSON.stringify([s.kind, s.partId, s.uid, s.folderPath, s.partFilename, s.displayName]);
      const previous = new Map(context.targets.map(t => [descriptor(t), t]));
      context.targets = sources.filter(s => s.kind === 'attachment' || config.allowBody).map(source => {
        if (source.accountId !== context.accountId || source.messageId !== context.messageId) throw new UserFacingError('The scan target belongs to another message.');
        return { ...source, extensionId, targetId: previous.get(descriptor(source))?.targetId ?? randomUUID(), generation: this.generation(extensionId) };
      });
    }
    return context.targets.map(({ targetId, kind, displayName, byteLength, unavailableReason }) =>
      ({ targetId, kind, displayName, byteLength, unavailableReason }));
  }

  private checkAccounts(config: ScannerConfiguration, accountIds: string[]): void {
    const existing = new Set(this.deps.accounts().map(a => a.id));
    if (accountIds.some(id => !existing.has(id) || !config.allowedAccountIds.includes(id))) {
      throw new ScannerError('This account is removed or has not consented to scanner uploads.', 'setup-changed');
    }
  }
  private async assertCurrent(work: Work, ignoreAbort = false): Promise<void> {
    if (this.disposed) throw new ScannerError('The antivirus service is unavailable.', 'setup-changed');
    let current: ScannerConfiguration | undefined;
    try { current = await this.deps.readConfiguration(work.extensionId); }
    catch (error) {
      // An unreadable store is never "setup removed": it keeps its own reason,
      // and its own sentence only when our code wrote that for the user.
      throw new ScannerError(isUserFacingError(error) ? error.message : 'Scanner configuration cannot be securely read.', 'setup-unreadable', { cause: error });
    }
    if (this.disposed || (!ignoreAbort && work.abort.signal.aborted) || !current || work.generation !== this.generation(work.extensionId) ||
      current.endpoint !== work.config.endpoint || current.fingerprint !== work.config.fingerprint ||
      current.credential !== work.config.credential) throw new ScannerError('Scanner consent was revoked or changed.', 'setup-changed');
    this.checkAccounts(current, work.targets.map(t => t.accountId));
    if (work.targets.some(t => t.kind === 'email-body') && !current.allowBody) throw new ScannerError('Message text sharing is not enabled.', 'setup-changed');
  }
  private prune(): void {
    for (const [id, probe] of this.probes) if (probe.expires <= this.now()) this.probes.delete(id);
    for (const [id, work] of this.jobs) if (work.finishedAt !== undefined &&
      this.now() >= Math.min(work.finishedAt + 900_000, work.job.expiresAt ? timestamp(work.job.expiresAt) : Infinity)) this.jobs.delete(id);
  }

  async submit(extensionId: string, targetIds: string[], options?: { includeBodyConsent?: boolean }): Promise<AntivirusScanJob> {
    this.prune();
    const context = this.contexts.get(extensionId);
    const config = await this.deps.readConfiguration(extensionId);
    if (!config || !context || !Array.isArray(targetIds) || !targetIds.length || targetIds.length > config.capabilities.maxItems ||
      new Set(targetIds).size !== targetIds.length) throw new UserFacingError('Select a valid set of attachments to scan.');
    const targets = targetIds.map(id => context.targets.find(t => t.targetId === id && t.extensionId === extensionId));
    if (targets.some(t => !t || t.unavailableReason || t.generation !== this.generation(extensionId))) throw new UserFacingError('A scan target is unavailable or changed. Select it again.');
    const selected = targets as Target[];
    this.checkAccounts(config, selected.map(t => t.accountId));
    if (selected.some(t => t.kind === 'email-body') && (!config.allowBody || options?.includeBodyConsent !== true)) {
      throw new UserFacingError('Confirm message text sharing for this scan.');
    }
    const running = [...this.jobs.values()].filter(w => !terminal.has(w.job.state));
    if (running.length >= 4 || running.filter(w => w.extensionId === extensionId).length >= 2 || this.jobs.size >= 100) {
      throw new UserFacingError('The scan queue is full. Wait for a scan to finish.');
    }
    const job: AntivirusScanJob = { id: randomUUID(), state: 'preparing', createdAt: this.iso(), updatedAt: this.iso(),
      items: selected.map(t => ({ targetId: t.targetId, kind: t.kind, displayName: t.displayName, status: 'pending' })) };
    const work: Work = { job, extensionId, config, generation: this.generation(extensionId), targets: selected,
      abort: new AbortController(), transport: this.transport(config) };
    this.jobs.set(job.id, work);
    void this.run(work);
    return structuredClone(job);
  }

  /**
   * Trusted download entry: scan once, then save the exact bytes that earned the verdict.
   * With `content` those bytes are the caller's (a file inside a message that is saved
   * whole), so the server is not asked for them by name.
   */
  async scanAttachmentForDownload(extensionId: string, messageId: string, accountId: string, filename: string,
    options: { signal?: AbortSignal; onProgress?: (phase: 'downloading' | 'uploading' | 'scanning', bytes?: AttachmentTransferBytes) => void; content?: Buffer } = {}): Promise<VerifiedAttachmentDownload> {
    const generation = this.generation(extensionId);
    const accountGeneration = this.accountGenerations.get(accountId) ?? 0;
    const assertLookupCurrent = () => {
      if (this.disposed || generation !== this.generation(extensionId) || accountGeneration !== (this.accountGenerations.get(accountId) ?? 0)) {
        throw new UserFacingError('Download blocked: scanner settings changed. Review scanner setup and try again.');
      }
    };
    // The host's own deadline (a TimeoutError as the abort reason) is a scan
    // that took too long, kept and logged; the user's own cancel is neither.
    const cancelled = (): Error => {
      if (isTimeoutError(options.signal?.reason)) this.recordFailure(extensionId, 'timed-out', options.signal?.reason);
      return downloadCancelled();
    };
    assertLookupCurrent();
    let config: ScannerConfiguration | undefined;
    try { config = await this.deps.readConfiguration(extensionId); }
    catch (error) {
      assertLookupCurrent();
      throw new AttachmentScanBlockedError(this.recordFailure(extensionId, 'setup-unreadable', error));
    }
    assertLookupCurrent();
    if (!config) {
      this.deps.openSetup(extensionId);
      throw new UserFacingError(SCAN_FAILURE_DOWNLOAD_MESSAGES['not-set-up']);
    }
    try { this.checkAccounts(config, [accountId]); }
    catch {
      this.deps.openSetup(extensionId);
      throw new UserFacingError('This account is not approved for attachment scanning. Review scanner setup.');
    }
    if (options.signal?.aborted) throw cancelled();
    options.onProgress?.('downloading');
    const metadataAbort = new AbortController();
    const metadataSignal = options.signal ? AbortSignal.any([options.signal, metadataAbort.signal]) : metadataAbort.signal;
    const metadataTimeout = setTimeout(() => metadataAbort.abort(), 30_000);
    let sources: ScanSource[];
    try {
      sources = options.content
        ? [{ accountId, messageId, kind: 'attachment', displayName: filename.slice(0, 512), partFilename: filename, byteLength: options.content.length }]
        : await waitForAbortableOperation(this.deps.sources(messageId, accountId, metadataSignal), metadataSignal);
    } catch {
      if (options.signal?.aborted) throw cancelled();
      throw new UserFacingError(metadataAbort.signal.aborted
        ? 'Download blocked: attachment details timed out. Reconnect this account and try again.'
        : 'Download blocked: attachment details are unavailable. Reopen this email and try again.');
    } finally { clearTimeout(metadataTimeout); }
    assertLookupCurrent();
    const matches = sources.filter(source => source.kind === 'attachment' && (source.partFilename ?? source.displayName) === filename);
    const source = matches[0];
    if (matches.length > 1) {
      throw new UserFacingError('Download blocked: multiple attachments have this name and cannot be safely distinguished.');
    }
    if (!source || source.accountId !== accountId || source.messageId !== messageId) {
      throw new UserFacingError('Download blocked: this attachment is unavailable. Reopen this email and try again.');
    }
    if (source.unavailableReason) {
      if (source.unavailableCode === 'account-offline') throw new UserFacingError('Download blocked: this account is offline. Reconnect it and try again.');
      if (source.unavailableCode === 'encrypted-content') throw new UserFacingError('Download blocked: encrypted OpenPGP attachments cannot be scanned.');
      throw new UserFacingError('Download blocked: this attachment is unavailable. Reopen this email and try again.');
    }
    this.prune();
    const running = [...this.jobs.values()].filter(work => !terminal.has(work.job.state));
    if (running.length >= 4 || running.filter(work => work.extensionId === extensionId).length >= 2 || this.jobs.size >= 100) {
      throw new AttachmentScanBlockedError(this.recordFailure(extensionId, 'busy'));
    }
    const target: Target = { ...source, targetId: randomUUID(), extensionId, generation };
    const job: AntivirusScanJob = { id: randomUUID(), state: 'preparing', createdAt: this.iso(), updatedAt: this.iso(),
      items: [{ targetId: target.targetId, kind: 'attachment', displayName: target.displayName, status: 'pending' }] };
    const work: Work = { job, extensionId, config, generation, targets: [target], abort: new AbortController(),
      transport: this.transport(config), download: { given: options.content, onProgress: options.onProgress } };
    const abort = () => work.abort.abort();
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    this.jobs.set(job.id, work);
    let disposed = false;
    const dispose = () => { disposed = true; work.download?.content?.fill(0); this.jobs.delete(job.id); };
    try {
      await this.run(work);
      if (work.abort.signal.aborted || options.signal?.aborted || job.state === 'cancelled') throw cancelled();
      // `run` recorded why; a finished scan without a receipt is the scanner's failure.
      if (job.state !== 'completed' || !work.download?.content) throw new AttachmentScanBlockedError(work.failure ?? 'scanner-error');
      if (job.items[0]?.status === 'threat-detected') throw new UserFacingError('Download blocked: ClamAV detected a threat.');
      // An error or incomplete verdict: `run` recorded the scanner's reason for it.
      if (job.items[0]?.status !== 'no-threat-detected') throw new AttachmentScanBlockedError(work.failure ?? 'incomplete-scan');
      const content = work.download.content;
      const assertCurrent = async () => {
        if (options.signal?.aborted || work.abort.signal.aborted) throw downloadCancelled();
        try { await this.assertCurrent(work); }
        catch { throw new UserFacingError('Download blocked: scanner settings changed. Review scanner setup and try again.'); }
        if (disposed || this.now() >= timestamp(job.expiresAt) || content.length !== job.items[0]?.bytes ||
          createHash('sha256').update(content).digest('hex') !== job.items[0]?.sha256) {
          throw new UserFacingError('Download blocked: the attachment could not be fully scanned.');
        }
      };
      await assertCurrent();
      return { content, assertCurrent, dispose };
    } catch (error) { dispose(); throw error; }
    finally { options.signal?.removeEventListener('abort', abort); }
  }

  private touch(work: Work, state: AntivirusScanJob['state']): void { work.job.state = state; work.job.updatedAt = this.iso(); }
  private async run(work: Work): Promise<void> {
    const held: Buffer[] = [];
    try {
      await this.assertCurrent(work);
      const cap = await work.transport.capabilities(work.abort.signal);
      this.signInAccepted(work.extensionId, work.config);
      if (consentFingerprint(cap) !== work.config.fingerprint) throw new ScannerError('The scanner policy changed. Review setup before uploading.', 'policy-changed');
      const items: Array<{ clientItemId: string; kind: string; byteLength: number; sha256: string; content: Buffer }> = [];
      let total = 0;
      for (const target of work.targets) {
        await this.assertCurrent(work);
        // A size known up front (message text) over the limit is not worth fetching.
        if (target.byteLength !== null && target.byteLength > cap.maxItemBytes) throw new ScannerError('Selected content exceeds the scanner limits.', 'too-large');
        let lastProgress = 0;
        let content: Buffer;
        try {
          // A copy: this buffer is wiped once it is sent.
          if (work.download?.given) content = Buffer.from(work.download.given);
          else content = await (work.download
            ? this.deps.read(target, cap.maxItemBytes, work.abort.signal, transferredBytes => {
              if (!work.abort.signal.aborted && Date.now() - lastProgress >= 100) {
                lastProgress = Date.now();
                work.download?.onProgress?.('downloading', { transferredBytes });
              }
            })
            : this.deps.read(target, cap.maxItemBytes, work.abort.signal));
        } catch (error) {
          // The reader stops at the scanner's limit: a file over it is too large, which no retry changes.
          if (isAttachmentSizeLimitError(error)) throw new ScannerError('Selected content exceeds the scanner limits.', 'too-large', { cause: error });
          // The mail server, not the scanner: nothing was sent yet.
          throw new ScannerError('The attachment could not be read from the mail server.', 'read-failed', { cause: error });
        }
        held.push(content);
        if (!content.length) throw new ScannerError('The attachment could not be read from the mail server.', 'read-failed');
        if (content.length > cap.maxItemBytes || (total += content.length) > cap.maxTotalBytes) throw new ScannerError('Selected content exceeds the scanner limits.', 'too-large');
        if (work.download) {
          work.download.content = Buffer.from(content);
          work.download.onProgress?.('downloading', { transferredBytes: content.length, totalBytes: content.length });
        }
        items.push({ clientItemId: randomUUID(), kind: target.kind, byteLength: content.length,
          sha256: createHash('sha256').update(content).digest('hex'), content });
      }
      await this.assertCurrent(work);
      // Each protocol check below fails with our own fixed sentence (a ScannerError,
      // CASA 6.2.1), never anything the scanner sent: the job's `error` shows it.
      const created = object(await work.transport.request('/v1/scan-tickets', 'POST', JSON.stringify({
        items: items.map(({ clientItemId, kind, byteLength }) => ({ clientItemId, kind, byteLength })) }), work.abort.signal, [201], 15_000, randomUUID()));
      const ticketId = opaqueId(created.ticketId); work.ticketId = ticketId;
      const deadline = timestamp(created.contentDeadlineAt);
      if (created.status !== 'awaiting_upload' || deadline <= this.now() || deadline > this.now() + cap.contentLifetimeSeconds * 1000 + 5000 ||
        !Array.isArray(created.items) || created.items.length !== items.length || created.resultExpiresAt !== null) throw new ScannerError('The scanner returned an invalid ticket.', 'scanner-error');
      const bindings = items.map(item => {
        const matches = created.items.filter((entry: any) => entry.clientItemId === item.clientItemId);
        if (matches.length !== 1) throw new ScannerError('The scanner returned mismatched upload items.', 'scanner-error');
        const uploaded = object(matches[0]); const itemId = opaqueId(uploaded.itemId);
        const path = `/v1/scan-tickets/${ticketId}/items/${itemId}`;
        if (uploaded.uploadPath !== path) throw new ScannerError('The scanner returned an unsafe upload destination.', 'scanner-error');
        return { ...item, itemId, path };
      });
      if (new Set(bindings.map(b => b.itemId)).size !== bindings.length) throw new ScannerError('The scanner returned duplicate item identifiers.', 'scanner-error');
      work.download?.onProgress?.('uploading', { transferredBytes: 0, totalBytes: total });
      this.touch(work, 'uploading');
      let uploadedBytes = 0;
      for (const item of bindings) {
        await this.assertCurrent(work);
        if (this.now() >= deadline) throw new ScannerError('The scan ticket expired before upload.', 'scanner-error');
        await work.transport.request(item.path, 'PUT', item.content, work.abort.signal, [200, 204], deadline - this.now());
        uploadedBytes += item.content.length;
        work.download?.onProgress?.('uploading', { transferredBytes: uploadedBytes, totalBytes: total });
        item.content.fill(0);
      }
      await this.assertCurrent(work);
      const submitted = object(await work.transport.request(`/v1/scan-tickets/${ticketId}/submit`, 'POST', undefined, work.abort.signal, [202]));
      if (submitted.ticketId !== ticketId || submitted.status !== 'queued' || submitted.resultExpiresAt !== null || timestamp(submitted.contentDeadlineAt) !== deadline) throw new ScannerError('The scanner returned an invalid submission.', 'scanner-error');
      this.touch(work, 'queued');
      work.download?.onProgress?.('scanning');
      for (;;) {
        await this.assertCurrent(work);
        if (this.now() >= deadline) throw new ScannerError('The scan ticket deadline expired.', 'scanner-error');
        const ticket = object(await work.transport.request(`/v1/scan-tickets/${ticketId}`, 'GET', undefined, work.abort.signal));
        if (ticket.ticketId !== ticketId || timestamp(ticket.contentDeadlineAt) !== deadline || !Array.isArray(ticket.items) ||
          ticket.items.length !== bindings.length || !['awaiting_upload', 'queued', 'scanning', 'completed', 'failed', 'cancelled', 'expired'].includes(ticket.status)) {
          throw new ScannerError('The scanner returned a mismatched ticket.', 'scanner-error');
        }
        // Each item's verdict and the scanner's reason code for it, for the failure record.
        const verdicts: Array<{ verdict: string; code: string } | undefined> = [];
        const mapped = bindings.map((binding, index) => {
          const matches = ticket.items.filter((entry: any) => entry.itemId === binding.itemId && entry.clientItemId === binding.clientItemId);
          if (matches.length !== 1) throw new ScannerError('The scanner returned missing or duplicate results.', 'scanner-error');
          const item = object(matches[0]);
          if (item.byteLength !== binding.byteLength || item.kind !== binding.kind) throw new ScannerError('The scanner returned a result for different content.', 'scanner-error');
          if (!['pending', 'awaiting_upload', 'uploaded', 'queued', 'scanning', 'completed', 'failed', 'cancelled', 'expired'].includes(item.status)) throw new ScannerError('The scanner returned an invalid item state.', 'scanner-error');
          const local = { ...work.job.items[index] };
          if (item.result == null) {
            local.status = ['failed', 'cancelled', 'expired'].includes(item.status) ? 'error' : 'pending';
            local.reason = local.status === 'error' ? 'This item was not scanned completely.' : undefined;
            if (['completed', 'failed'].includes(ticket.status) && local.status === 'pending') throw new ScannerError('The scanner omitted a terminal item result.', 'scanner-error');
            return local;
          }
          const result = object(item.result);
          if (!['completed', 'failed'].includes(item.status)) throw new ScannerError('The scanner returned a result before completing the item.', 'scanner-error');
          if (result.sha256 !== binding.sha256 || !/^[a-f0-9]{64}$/.test(result.sha256) ||
            !['no_threat_detected', 'threat_detected', 'incomplete', 'error'].includes(result.verdict)) throw new ScannerError('The scanner verdict does not match the selected bytes.', 'scanner-error');
          validateEngine(result.engine, cap.engine.scanPolicyVersion, this.now());
          if (timestamp(result.completedAt) > this.now() + 300_000 || !Array.isArray(result.signatures) || result.signatures.length > 32 ||
            result.signatures.some((s: unknown) => typeof s !== 'string' || s.length > 512 || hasControlCharacters(s)) ||
            !Array.isArray(result.limitations) || result.limitations.length > 32 ||
            result.limitations.some((limit: unknown) => typeof limit !== 'string' || !/^[a-z0-9_]{1,128}$/.test(limit))) throw new ScannerError('The scanner returned invalid verdict metadata.', 'scanner-error');
          const reason = object(result.reason);
          if (typeof reason.code !== 'string' || !/^[a-z0-9_]{1,128}$/.test(reason.code) || typeof reason.retryable !== 'boolean') {
            throw new ScannerError('The scanner returned invalid reason metadata.', 'scanner-error');
          }
          if (result.verdict === 'no_threat_detected' && (item.status !== 'completed' || result.fullCoverage !== true || result.signatures.length || result.limitations.length || reason.code !== 'scan_completed')) {
            throw new ScannerError('The scanner did not establish complete scan coverage.', 'scanner-error');
          }
          if (result.verdict === 'threat_detected' && (!result.signatures.length || reason.code !== 'signature_match')) throw new ScannerError('The scanner omitted its detection signature.', 'scanner-error');
          if (['incomplete', 'error'].includes(result.verdict) && result.fullCoverage !== false) throw new ScannerError('The scanner returned inconsistent coverage.', 'scanner-error');
          local.status = ({ no_threat_detected: 'no-threat-detected', threat_detected: 'threat-detected', incomplete: 'incomplete', error: 'error' } as const)[result.verdict as 'no_threat_detected'];
          verdicts[index] = { verdict: result.verdict, code: reason.code };
          const reasons: Record<string, string> = { scan_completed: 'ClamAV found no threat within the evaluated scan limits.',
            signature_match: 'ClamAV detected a threat. Avoid opening this item.', encrypted_archive: 'An encrypted archive could not be fully inspected.',
            scan_limit: 'A scanner processing limit prevented a complete scan.', coverage_unknown: 'Full scanner coverage could not be established.',
            stale_definitions: 'Scanner definitions were not current.', scan_timeout: 'The scanner timed out before finishing this item.',
            invalid_content: 'The scanner could not inspect this content.', engine_unavailable: 'The antivirus engine was unavailable.',
            scan_failed: 'The scanner could not finish this item.', ticket_deadline_expired: 'The scan ticket expired.', cancelled: 'The scan was cancelled.' };
          local.reason = Object.prototype.hasOwnProperty.call(reasons, reason.code) ? reasons[reason.code] :
            (result.verdict === 'incomplete' ? 'ClamAV could not inspect the complete content.' : 'Scan finished; see the verdict above.');
          local.signatures = result.signatures; local.sha256 = binding.sha256; local.bytes = binding.byteLength;
          local.engine = validateEngine(result.engine, cap.engine.scanPolicyVersion, this.now()); local.completedAt = result.completedAt;
          return local;
        });
        work.job.items = mapped;
        if (['completed', 'failed', 'cancelled', 'expired'].includes(ticket.status)) {
          const expires = timestamp(ticket.resultExpiresAt);
          if (expires <= this.now() || expires > this.now() + cap.resultLifetimeSeconds * 1000 + 5000) throw new ScannerError('The scanner returned an invalid result expiry.', 'scanner-error');
          work.job.expiresAt = ticket.resultExpiresAt;
          // A ticket the scanner cancelled is its failure, not the user's cancel: the
          // user's cancel stops polling, so it is never observed here.
          this.touch(work, ({ completed: 'completed', failed: 'error', cancelled: 'error', expired: 'expired' } as const)[ticket.status as 'completed']);
          if (ticket.status === 'cancelled') work.job.error = 'The scanner cancelled this scan.';
          if (work.job.state === 'error' || work.job.state === 'expired') {
            // The scanner itself gave up on the ticket (failed, cancelled or expired on its side).
            this.failWork(work, 'scanner-error');
          } else {
            // Completed, but an item could not be cleared: say why, by the scanner's own reason code.
            const failed = work.job.items.findIndex(item => item.status === 'error' || item.status === 'incomplete');
            if (failed >= 0) this.failWork(work, verdictFailure(verdicts[failed]));
          }
          break;
        }
        this.touch(work, ticket.status === 'scanning' ? 'scanning' : 'queued');
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(done, this.deps.pollMs ?? 750);
          const abort = () => { clearTimeout(timer); work.abort.signal.removeEventListener('abort', abort); reject(new UserFacingError('Scan cancelled.', { code: FAILURE_CODES.CANCELLED })); };
          function done() { work.abort.signal.removeEventListener('abort', abort); resolve(); }
          work.abort.signal.addEventListener('abort', abort, { once: true });
          if (work.abort.signal.aborted) abort();
        });
      }
    } catch (error) {
      if (work.job.state !== 'cancelled') {
        this.touch(work, work.abort.signal.aborted ? 'cancelled' : 'error');
        work.job.error = safeError(error);
        work.job.items = work.job.items.map(item => ({ ...item, status: 'error', reason: 'No usable verdict is available.' }));
        // A cancellation is the user's choice (or a setup change that cancels work), not a failure.
        if (work.job.state === 'error') this.failWork(work, scanFailureReason(error), error);
      }
    } finally {
      for (const buffer of held) buffer.fill(0);
      work.finishedAt = this.now();
      if (work.ticketId) await work.transport.request(`/v1/scan-tickets/${work.ticketId}`, 'DELETE', undefined, undefined, [202, 204], 10_000).catch(() => {});
    }
  }

  async get(extensionId: string, jobId: string): Promise<AntivirusScanJob> {
    this.prune(); const work = this.jobs.get(jobId);
    if (!work || work.extensionId !== extensionId) throw new UserFacingError('Scan is unavailable or expired.');
    await this.assertCurrent(work, terminal.has(work.job.state));
    return structuredClone(work.job);
  }
  async cancel(extensionId: string, jobId: string): Promise<AntivirusScanJob> {
    const work = this.jobs.get(jobId);
    if (!work || work.extensionId !== extensionId) throw new UserFacingError('Scan is unavailable or expired.');
    if (!terminal.has(work.job.state)) {
      work.abort.abort(); this.touch(work, 'cancelled');
      work.job.items = work.job.items.map(item => ({ ...item, status: 'error', reason: 'Scan cancelled; no verdict.' }));
    }
    return structuredClone(work.job);
  }
  private async cancelExtensionWork(extensionId: string): Promise<void> {
    for (const work of this.jobs.values()) if (work.extensionId === extensionId) {
      work.download?.content?.fill(0);
      if (!terminal.has(work.job.state)) await this.cancel(extensionId, work.job.id);
    }
  }
  async onExtensionDisabled(extensionId: string): Promise<void> {
    this.generations.set(extensionId, this.generation(extensionId) + 1);
    await this.cancelExtensionWork(extensionId);
    this.contexts.delete(extensionId);
    this.lastFailures.delete(extensionId);
    this.rejectedSignIns.delete(extensionId);
    for (const [id, p] of this.probes) if (p.extensionId === extensionId) this.probes.delete(id);
    for (const [id, work] of this.jobs) if (work.extensionId === extensionId) this.jobs.delete(id);
    await this.deps.writeConfiguration(extensionId, undefined);
  }
  async onExtensionDeactivated(extensionId: string): Promise<void> {
    this.generations.set(extensionId, this.generation(extensionId) + 1);
    await this.cancelExtensionWork(extensionId);
    this.contexts.delete(extensionId);
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    clearInterval(this.sweep);
    for (const work of this.jobs.values()) { work.download?.content?.fill(0); work.abort.abort(); }
    this.contexts.clear(); this.probes.clear(); this.jobs.clear();
  }
  async onAccountRemoved(accountId: string): Promise<void> {
    this.accountGenerations.set(accountId, (this.accountGenerations.get(accountId) ?? 0) + 1);
    for (const work of this.jobs.values()) if (work.targets.some(t => t.accountId === accountId)) {
      work.download?.content?.fill(0);
      await this.cancel(work.extensionId, work.job.id);
    }
    for (const [id, ctx] of this.contexts) if (ctx.accountId === accountId) this.contexts.delete(id);
  }
}

let service: AntivirusScanService | undefined;
export function initializeAntivirusScanService(deps: AntivirusDependencies): AntivirusScanService { return (service = new AntivirusScanService(deps)); }
export function getAntivirusScanService(): AntivirusScanService {
  if (!service) throw new Error('The antivirus service is not initialized.');
  return service;
}
export function peekAntivirusScanService(): AntivirusScanService | undefined { return service; }
