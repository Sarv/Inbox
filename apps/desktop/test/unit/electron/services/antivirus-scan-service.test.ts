import { createHash } from 'node:crypto';

import { AttachmentSizeLimitError, errorDiagnostic, getLogLevel, setLogLevel, setLogSink, UserFacingError } from '@sarvinbox/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { AntivirusScanService, AttachmentScanBlockedError, type AntivirusDependencies, type ScannerConfiguration, type ScanSource } from '../../../../electron/services/antivirus-scan-service';
import { consentFingerprint, type ScannerCapabilities } from '../../../../electron/services/antivirus-transport';
import { AttachmentOperationProtection, type AttachmentOperationDependencies } from '../../../../electron/services/attachment-download-protection';
import { scanMessageSource } from '../../../../electron/services/message-source-file';
import { isTransientScanFailure, SCAN_FAILURE_DOWNLOAD_MESSAGES } from '../../../../src/utils/attachment-scan-failures';

// Only the message save asks for an account's storage; the scan never does.
vi.mock('../../../../electron/services/account-target', () => ({}));

const services: AntivirusScanService[] = [];
afterEach(async () => { for (const service of services.splice(0)) await service.dispose(); });

/** A faithful ticket peer with synthetic bytes only. No Electron, profile, socket, or SQLite is used. */
function fixture(options: { allowBody?: boolean; configured?: boolean; changeTicket?: (value: any) => void; changeCreated?: (value: any) => void } = {}) {
  let now = Date.now();
  const cap: ScannerCapabilities = {
    protocolVersion: 1,
    engine: { name: 'ClamAV', version: '1.5.4', signatureVersion: '123', signaturesUpdatedAt: new Date(now).toISOString(), scanPolicyVersion: 'policy-1' },
    operator: { name: 'Synthetic test scanner', region: 'Local test', privacyPolicyUrl: 'https://scanner.test/privacy', privacyTermsVersion: 'privacy-1' },
    maxItemBytes: 128, maxTotalBytes: 256, maxItems: 10, contentLifetimeSeconds: 300, resultLifetimeSeconds: 900,
    contentStorage: { mode: 'ephemeral', noPersistentRetention: true }, authenticationRetentionSeconds: 86400,
  };
  let config: ScannerConfiguration | undefined = options.configured === false ? undefined : {
    endpoint: 'https://scanner.test', credential: 'synthetic-test-key', allowedAccountIds: ['account-b'],
    allowBody: options.allowBody ?? false, capabilities: structuredClone(cap), fingerprint: consentFingerprint(cap),
  };
  let accounts = [{ id: 'account-a', name: 'Account A', email: 'a@example.test' }, { id: 'account-b', name: 'Account B', email: 'b@example.test' }];
  let sources: ScanSource[] = [
    { accountId: 'account-b', messageId: 'message-b', kind: 'attachment', displayName: 'sample.txt', byteLength: null, partId: '2', partFilename: 'sample.txt', uid: 42, folderPath: 'INBOX' },
    { accountId: 'account-b', messageId: 'message-b', kind: 'email-body', displayName: 'Message text', byteLength: 14 },
  ];
  const readBuffers: Buffer[] = [];
  const read = vi.fn(async (_source: ScanSource, _limit: number) => { const buffer = Buffer.from('synthetic scan fixture'); readBuffers.push(buffer); return buffer; });
  const sourceRead = vi.fn(async (_message: string, _account: string, _signal?: AbortSignal) => structuredClone(sources));
  const uploaded = new Map<string, Buffer>();
  const ticketId = 'T'.repeat(43);
  let created: any;
  const request = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(typeof url === 'string' ? url : url instanceof URL ? url : url.url).pathname;
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (path === '/v1/scanner-capabilities') return json(cap);
    if (path === '/v1/scan-tickets' && init?.method === 'POST') {
      const metadata = JSON.parse(init.body as string).items;
      created = { ticketId, status: 'awaiting_upload', createdAt: new Date(now).toISOString(), contentDeadlineAt: new Date(now + 300_000).toISOString(), resultExpiresAt: null,
        items: metadata.map((item: any, index: number) => ({ ...item, itemId: `${index}`.repeat(43), uploadPath: `/v1/scan-tickets/${ticketId}/items/${`${index}`.repeat(43)}` })) };
      const response = structuredClone(created);
      options.changeCreated?.(response);
      return json(response, 201);
    }
    if (init?.method === 'PUT') { uploaded.set(path.split('/').pop()!, Buffer.from(init.body as Uint8Array)); return new Response(null, { status: 204 }); }
    if (path.endsWith('/submit')) return json({ ticketId, status: 'queued', contentDeadlineAt: created.contentDeadlineAt, resultExpiresAt: null }, 202);
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    const ticket = { ticketId, status: 'completed', createdAt: created.createdAt, terminalAt: new Date(now).toISOString(), contentDeadlineAt: created.contentDeadlineAt, resultExpiresAt: new Date(now + 900_000).toISOString(),
      items: created.items.map((item: any) => ({ itemId: item.itemId, clientItemId: item.clientItemId, kind: item.kind, byteLength: item.byteLength, status: 'completed',
        result: { verdict: 'no_threat_detected', sha256: createHash('sha256').update(uploaded.get(item.itemId)!).digest('hex'), fullCoverage: true,
          reason: { code: 'scan_completed', retryable: false }, signatures: [], limitations: [], engine: cap.engine, completedAt: new Date(now).toISOString() } })) };
    options.changeTicket?.(ticket);
    return json(ticket);
  });
  const writeConfiguration = vi.fn(async (_id: string, value: ScannerConfiguration | undefined) => { config = value; });
  const deps: AntivirusDependencies = {
    readConfiguration: async () => config, writeConfiguration, accounts: () => accounts, sources: sourceRead, read,
    allowDevelopmentLoopback: false, requestFetch: request as typeof fetch, now: () => now, pollMs: 1, openSetup: vi.fn(),
  };
  const service = new AntivirusScanService(deps); services.push(service);
  service.setMessageContext('clamav-scan', 'message-b', 'account-b');
  return { service, deps, cap, read, sourceRead, request, uploaded, readBuffers, writeConfiguration,
    config: () => config, sources: (value: ScanSource[]) => { sources = value; }, accountRemove: () => { accounts = accounts.filter(a => a.id !== 'account-b'); },
    advance: (ms: number) => { now += ms; }, ticketId };
}

async function completed(service: AntivirusScanService, id: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const job = await service.get('clamav-scan', id);
    if (['completed', 'cancelled', 'error', 'expired'].includes(job.state)) return job;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  throw new Error('Synthetic scan did not finish');
}

async function flush() { await new Promise(resolve => setTimeout(resolve, 5)); }

describe('antivirus host consent and mailbox boundaries', () => {
  it('reports session credential lifetime throughout setup without exposing the credential', async () => {
    const f = fixture({ configured: false });
    f.deps.credentialStorage = () => 'session';
    expect(await f.service.getTrustedSetup('clamav-scan')).toMatchObject({ configured: false, credentialStorage: 'session' });
    const probe = await f.service.probe('clamav-scan', 'https://scanner.test', 'synthetic-test-key');
    expect(probe.setup.credentialStorage).toBe('session');
    const setup = await f.service.configure('clamav-scan', { challenge: probe.challenge, allowedAccountIds: ['account-b'], allowBody: false, attachmentConsent: true, bodyConsent: false });
    expect(setup).toMatchObject({ configured: true, credentialStorage: 'session', allowedAccountIds: ['account-b'] });
    const publicSetup = await f.service.getSetup('clamav-scan');
    expect(publicSetup.credentialStorage).toBe('session');
    expect(publicSetup).not.toHaveProperty('accounts'); expect(publicSetup).not.toHaveProperty('credential');
    expect(JSON.stringify(publicSetup)).not.toContain('synthetic-test-key');
  });

  it('discloses a locked saved sign-in while failing attachment guards until fresh credentials are explicitly approved', async () => {
    const f = fixture(); let locked = true;
    const read = f.deps.readConfiguration;
    const write = f.writeConfiguration.getMockImplementation()!;
    f.deps.readConfiguration = async id => { if (locked) throw new Error('Saved scanner keychain is locked'); return read(id); };
    f.deps.savedCredentialsLocked = () => locked;
    f.deps.credentialStorage = () => 'session';
    f.writeConfiguration.mockImplementation(async (id, config) => { await write(id, config); locked = false; });
    expect(await f.service.getTrustedSetup('clamav-scan')).toMatchObject({ configured: true, enabled: false,
      credentialStorage: 'session', savedCredentialsLocked: true, error: expect.stringContaining('locked') });
    // The guard says the saved sign-in could not be opened (it passed the raw keychain error, which the viewer never showed).
    await expect(f.service.getAttachmentSetupRequirement('clamav-scan', 'account-b')).rejects.toThrow(SCAN_FAILURE_DOWNLOAD_MESSAGES['setup-unreadable']);
    await expect(f.service.probe('clamav-scan', 'https://scanner.test')).rejects.toThrow('keychain is locked');
    expect(f.request).not.toHaveBeenCalled();
    const probe = await f.service.probe('clamav-scan', 'https://scanner.test', 'synthetic-fresh-credential');
    await expect(f.service.configure('clamav-scan', { challenge: probe.challenge, allowedAccountIds: ['account-b'], allowBody: false, attachmentConsent: false, bodyConsent: false })).rejects.toThrow('Explicit consent');
    expect(locked).toBe(true);
    await f.service.configure('clamav-scan', { challenge: probe.challenge, allowedAccountIds: ['account-b'], allowBody: false, attachmentConsent: true, bodyConsent: false });
    expect(await f.service.getTrustedSetup('clamav-scan')).toMatchObject({ enabled: true, credentialStorage: 'session' });
    expect(await f.service.getAttachmentSetupRequirement('clamav-scan', 'account-b')).toBeUndefined();
  });

  it('pins the displayed storage lifetime to the probe and requires verifying again to persist after recovery', async () => {
    const f = fixture({ configured: false });
    let available: 'session' | 'os-keychain' = 'session';
    f.deps.credentialStorage = () => 'session';
    f.deps.newConfigurationStorage = () => available;
    const probe = await f.service.probe('clamav-scan', 'https://scanner.test', 'synthetic-test-key');
    expect(probe.setup.credentialStorage).toBe('session'); available = 'os-keychain';
    await f.service.configure('clamav-scan', { challenge: probe.challenge, allowedAccountIds: ['account-b'], allowBody: false, attachmentConsent: true, bodyConsent: false });
    expect(f.writeConfiguration).toHaveBeenLastCalledWith('clamav-scan', expect.any(Object), 'session');
    const verified = await f.service.probe('clamav-scan', 'https://scanner.test');
    expect(verified.setup.credentialStorage).toBe('os-keychain');
    await f.service.configure('clamav-scan', { challenge: verified.challenge, allowedAccountIds: ['account-b'], allowBody: false, attachmentConsent: true, bodyConsent: false });
    expect(f.writeConfiguration).toHaveBeenLastCalledWith('clamav-scan', expect.any(Object), 'os-keychain');
  });

  it('does not discover or read any mailbox content before setup consent', async () => {
    const f = fixture({ configured: false });
    expect(await f.service.getTargets('clamav-scan')).toEqual([]);
    await expect(f.service.submit('clamav-scan', ['invented-target'])).rejects.toThrow(/valid set/);
    expect(f.sourceRead).not.toHaveBeenCalled(); expect(f.read).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
    const probe = await f.service.probe('clamav-scan', 'https://scanner.test', 'synthetic-test-key');
    await expect(f.service.configure('clamav-scan', { challenge: probe.challenge, allowedAccountIds: ['account-b'], allowBody: false, attachmentConsent: false, bodyConsent: false })).rejects.toThrow(/Explicit consent/);
    expect(f.writeConfiguration).not.toHaveBeenCalled(); expect(f.read).not.toHaveBeenCalled();
    expect(f.request.mock.calls.every(([url]) => String(url).endsWith('/v1/scanner-capabilities'))).toBe(true);
  });

  it('only returns opaque targets from the specified, consented account in All Inboxes', async () => {
    const f = fixture(); const targets = await f.service.getTargets('clamav-scan');
    expect(f.sourceRead).toHaveBeenCalledWith('message-b', 'account-b');
    expect(targets).toHaveLength(1); expect(targets[0]?.kind).toBe('attachment');
    expect(JSON.stringify(targets)).not.toMatch(/account-b|message-b|INBOX|synthetic-test-key/);
    expect(f.read).not.toHaveBeenCalled();
    f.service.setMessageContext('clamav-scan', 'message-a', 'account-a');
    await expect(f.service.getTargets('clamav-scan')).rejects.toThrow(/consented/);
    expect(f.sourceRead).toHaveBeenCalledTimes(1);
  });

  it('rejects cross-account source metadata and stale message handles before reading', async () => {
    const f = fixture(); const [target] = await f.service.getTargets('clamav-scan');
    f.service.setMessageContext('clamav-scan', 'next-message', 'account-b');
    await expect(f.service.submit('clamav-scan', [target!.targetId])).rejects.toThrow(/unavailable or changed/);
    f.sources([{ accountId: 'account-a', messageId: 'next-message', kind: 'attachment', displayName: 'sample.txt', byteLength: null }]);
    await expect(f.service.getTargets('clamav-scan')).rejects.toThrow(/another message/);
    expect(f.read).not.toHaveBeenCalled();
  });

  it('refreshes attachment availability without changing the same MIME part handle', async () => {
    const f = fixture();
    const base: ScanSource = { accountId: 'account-b', messageId: 'message-b', kind: 'attachment', displayName: 'sample.txt', byteLength: null, partId: '2', partFilename: 'sample.txt', uid: 42, folderPath: 'INBOX' };
    f.sources([{ ...base, unavailableReason: 'Downloading' }]);
    const [pending] = await f.service.getTargets('clamav-scan');
    f.sources([base]); const [ready] = await f.service.getTargets('clamav-scan');
    expect(ready?.targetId).toBe(pending?.targetId); expect(ready?.unavailableReason).toBeUndefined();
  });

  it('requires separate global and per-scan body consent', async () => {
    const f = fixture({ allowBody: true });
    const body = (await f.service.getTargets('clamav-scan')).find(target => target.kind === 'email-body')!;
    await expect(f.service.submit('clamav-scan', [body.targetId])).rejects.toThrow(/Confirm message text/);
    expect(f.read).not.toHaveBeenCalled();
    const job = await f.service.submit('clamav-scan', [body.targetId], { includeBodyConsent: true });
    expect((await completed(f.service, job.id)).state).toBe('completed');
    expect(f.read).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'account-b', kind: 'email-body' }), 128, expect.any(AbortSignal));
  });

  it('keeps credentials and other mailbox identities out of extension setup status', async () => {
    const f = fixture();
    const setup = await f.service.getSetup('clamav-scan');
    expect(setup.accounts).toBeUndefined(); expect(JSON.stringify(setup)).not.toContain('synthetic-test-key');
    expect((await f.service.getTrustedSetup('clamav-scan')).accounts).toHaveLength(2);
  });

  it('does not read content if the operator changes privacy terms after setup', async () => {
    const f = fixture(); const [target] = await f.service.getTargets('clamav-scan');
    f.cap.operator.privacyTermsVersion = 'changed';
    const job = await f.service.submit('clamav-scan', [target!.targetId]);
    expect((await completed(f.service, job.id)).error).toMatch(/policy changed/);
    expect(f.read).not.toHaveBeenCalled(); expect(f.uploaded.size).toBe(0);
  });
});

// Breaks: a one-file warning bypass is offered for an unreadable, removed or already configured scanner account.
describe('trusted missing attachment setup snapshots', () => {
  it('returns no missing-setup proof for a configured, approved account without contacting the scanner', async () => {
    const f = fixture();
    expect(await f.service.getAttachmentSetupRequirement('clamav-scan', 'account-b')).toBeUndefined();
    expect(f.request).not.toHaveBeenCalled(); expect(f.sourceRead).not.toHaveBeenCalled();
  });

  it.each([true, false])('proves missing setup when configured=%s without uploading, changing consent or opening setup', async configured => {
    const f = fixture({ configured });
    const accountId = configured ? 'account-a' : 'account-b';
    const first = await f.service.getAttachmentSetupRequirement('clamav-scan', accountId);
    const next = await f.service.getAttachmentSetupRequirement('clamav-scan', accountId);
    expect(first).toBeDefined(); expect(next).toBeDefined(); expect(first).not.toBe(next);
    await first!.assertCurrent(); await next!.assertCurrent();
    expect(f.request).not.toHaveBeenCalled(); expect(f.sourceRead).not.toHaveBeenCalled(); expect(f.read).not.toHaveBeenCalled();
    expect(f.writeConfiguration).not.toHaveBeenCalled(); expect(f.deps.openSetup).not.toHaveBeenCalled();
  });

  it('propagates unreadable configuration on initial and repeated checks', async () => {
    const f = fixture({ configured: false });
    const proof = await f.service.getAttachmentSetupRequirement('clamav-scan', 'account-b');
    f.deps.readConfiguration = vi.fn().mockRejectedValue(new Error('Secure storage is unavailable'));
    // Still a refusal, now worded for the user as setup-unreadable (it passed the raw store error through).
    await expect(f.service.getAttachmentSetupRequirement('clamav-scan', 'account-b')).rejects.toThrow(SCAN_FAILURE_DOWNLOAD_MESSAGES['setup-unreadable']);
    await expect(proof!.assertCurrent()).rejects.toThrow(SCAN_FAILURE_DOWNLOAD_MESSAGES['setup-unreadable']);
  });

  it.each(['credential', 'endpoint', 'allowedAccountIds', 'allowBody', 'fingerprint', 'capabilities'] as const)(
    'invalidates an unapproved-account proof when %s changes', async field => {
      const f = fixture(); const proof = await f.service.getAttachmentSetupRequirement('clamav-scan', 'account-a');
      const config = f.config()!;
      if (field === 'allowedAccountIds') config.allowedAccountIds.push('account-a');
      else if (field === 'allowBody') config.allowBody = true;
      else if (field === 'capabilities') config.capabilities.operator.privacyTermsVersion = 'changed';
      else config[field] += '-changed';
      // A damaged saved setup (fingerprint or capabilities no longer agree) is now worded as setup-unreadable.
      await expect(proof!.assertCurrent()).rejects.toThrow(/Antivirus setup changed|saved scanner sign-in could not be opened/);
      expect(f.sourceRead).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
    });

  it('invalidates absent setup once configuration appears, and an unapproved config once removed', async () => {
    const missing = fixture({ configured: false }); const proof = await missing.service.getAttachmentSetupRequirement('clamav-scan', 'account-b');
    const configured = fixture().config();
    missing.deps.readConfiguration = async () => configured;
    await expect(proof!.assertCurrent()).rejects.toThrow('Antivirus setup changed');
    const f = fixture(); const unapproved = await f.service.getAttachmentSetupRequirement('clamav-scan', 'account-a');
    f.deps.readConfiguration = async () => undefined;
    await expect(unapproved!.assertCurrent()).rejects.toThrow('Antivirus setup changed');
  });

  it.each(['disable', 'remove', 'remove-not-yet-persisted', 'dispose'] as const)('invalidates a missing setup proof on %s', async action => {
    const f = fixture({ configured: false }); const proof = await f.service.getAttachmentSetupRequirement('clamav-scan', 'account-b');
    if (action === 'disable') await f.service.onExtensionDisabled('clamav-scan');
    if (action === 'remove') f.accountRemove();
    if (action === 'remove-not-yet-persisted') await f.service.onAccountRemoved('account-b');
    if (action === 'dispose') await f.service.dispose();
    await expect(proof!.assertCurrent()).rejects.toThrow(/unavailable|changed/);
  });

  it('refuses an unavailable account or service before reading configuration', async () => {
    const f = fixture({ configured: false }); const read = vi.spyOn(f.deps, 'readConfiguration');
    await expect(f.service.getAttachmentSetupRequirement('clamav-scan', 'removed')).rejects.toThrow('unavailable');
    await f.service.dispose();
    await expect(f.service.getAttachmentSetupRequirement('clamav-scan', 'account-b')).rejects.toThrow('unavailable');
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['disable', 'remove', 'removed-in-registry'] as const)('rechecks %s during an asynchronous setup read', async action => {
    const f = fixture({ configured: false });
    f.deps.readConfiguration = async () => {
      if (action === 'disable') await f.service.onExtensionDisabled('clamav-scan');
      if (action === 'remove') await f.service.onAccountRemoved('account-b');
      if (action === 'removed-in-registry') f.accountRemove();
      return undefined;
    };
    await expect(f.service.getAttachmentSetupRequirement('clamav-scan', 'account-b')).rejects.toThrow(/unavailable|changed/);
  });

  it.each(['disable', 'remove', 'removed-in-registry'] as const)('rechecks %s during an asynchronous missing-setup snapshot assertion', async action => {
    const f = fixture({ configured: false }); const proof = await f.service.getAttachmentSetupRequirement('clamav-scan', 'account-b');
    f.deps.readConfiguration = async () => {
      if (action === 'disable') await f.service.onExtensionDisabled('clamav-scan');
      if (action === 'remove') await f.service.onAccountRemoved('account-b');
      if (action === 'removed-in-registry') f.accountRemove();
      return undefined;
    };
    await expect(proof!.assertCurrent()).rejects.toThrow(/unavailable|changed/);
  });

  it.each([
    ['null', () => null], ['array', () => []], ['boolean', () => false],
    ['account ids missing', () => ({ allowedAccountIds: undefined })], ['account ids invalid', () => ({ allowedAccountIds: [1] })],
    ['empty account id', () => ({ allowedAccountIds: [''] })], ['body flag invalid', () => ({ allowBody: 'false' })],
    ['fingerprint invalid type', () => ({ fingerprint: null })], ['endpoint invalid type', () => ({ endpoint: null })],
    ['endpoint insecure', () => ({ endpoint: 'http://scanner.test' })], ['credential invalid type', () => ({ credential: 1 })],
    ['credential invalid', () => ({ credential: 'invalid credential' })], ['capabilities absent', () => ({ capabilities: null })],
    ['capabilities corrupt', () => ({ capabilities: { engine: { signaturesUpdatedAt: new Date().toISOString() } } })],
    ['fingerprint mismatched', () => ({ fingerprint: 'corrupt' })],
  ])('rejects present unreadable %s config initially and while a missing setup proof is retained', async (_name, malformed) => {
    const f = fixture(); const proof = await f.service.getAttachmentSetupRequirement('clamav-scan', 'account-a');
    const changed = malformed();
    f.deps.readConfiguration = async () => (changed !== null && typeof changed === 'object' && !Array.isArray(changed)
      ? { ...f.config(), ...changed } : changed) as ScannerConfiguration;
    // Worded for the user as setup-unreadable (it was the internal "cannot be securely read", which the viewer never showed).
    await expect(f.service.getAttachmentSetupRequirement('clamav-scan', 'account-a')).rejects.toThrow(SCAN_FAILURE_DOWNLOAD_MESSAGES['setup-unreadable']);
    await expect(proof!.assertCurrent()).rejects.toThrow(SCAN_FAILURE_DOWNLOAD_MESSAGES['setup-unreadable']);
    expect(f.request).not.toHaveBeenCalled(); expect(f.read).not.toHaveBeenCalled(); expect(f.deps.openSetup).not.toHaveBeenCalled();
  });

  it('validates stored capability shape without treating old saved engine metadata as missing setup', async () => {
    const f = fixture(); f.advance(49 * 60 * 60 * 1000);
    expect(await f.service.getAttachmentSetupRequirement('clamav-scan', 'account-b')).toBeUndefined();
    expect(f.request).not.toHaveBeenCalled();
  });
});

describe('antivirus ticket results and cleanup', () => {
  it('uploads only exact selected bytes, verifies the digest, and erases local read buffers', async () => {
    const f = fixture(); const [target] = await f.service.getTargets('clamav-scan');
    const job = await f.service.submit('clamav-scan', [target!.targetId]); const result = await completed(f.service, job.id); await flush();
    expect(result.state).toBe('completed'); expect(result.items[0]?.status).toBe('no-threat-detected');
    expect([...f.uploaded.values()][0]?.toString()).toBe('synthetic scan fixture');
    expect(result.items[0]?.sha256).toBe(createHash('sha256').update('synthetic scan fixture').digest('hex'));
    expect(result.items[0]?.engine).toEqual(f.cap.engine); expect(result.items[0]?.completedAt).toEqual(expect.any(String));
    expect(f.readBuffers.every(buffer => buffer.every(byte => byte === 0))).toBe(true);
    const createCall = f.request.mock.calls.find(([url]) => String(url).endsWith('/v1/scan-tickets'))!;
    expect(new Headers(createCall[1]?.headers).get('Idempotency-Key')).toMatch(/^[0-9a-f-]{36}$/);
    expect(createCall[1]?.body).not.toMatch(/sample.txt|account-b|message-b|synthetic scan fixture/);
    expect(f.request.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(true);
    await expect(f.service.get('another-extension', job.id)).rejects.toThrow(/unavailable/);
    f.advance(900_001); await expect(f.service.get('clamav-scan', job.id)).rejects.toThrow(/expired/);
  });

  it.each([
    ['digest mismatch', (ticket: any) => { ticket.items[0].result.sha256 = '0'.repeat(64); }],
    ['incomplete coverage falsely clean', (ticket: any) => { ticket.items[0].result.fullCoverage = false; }],
    ['unreported archive limitation', (ticket: any) => { ticket.items[0].result.limitations = ['encrypted_archive']; }],
    ['pending item falsely clean', (ticket: any) => { ticket.items[0].status = 'scanning'; }],
    ['expired result', (ticket: any) => { ticket.resultExpiresAt = new Date(Date.now() - 1000).toISOString(); }],
    ['missing detection signature', (ticket: any) => { ticket.items[0].result.verdict = 'threat_detected'; ticket.items[0].result.reason.code = 'signature_match'; }],
    ['invalid reason type', (ticket: any) => { ticket.items[0].result.reason.code = { toString: 'broken' }; }],
    ['invalid limitations metadata', (ticket: any) => { ticket.items[0].result.limitations = [{}]; }],
  ])('never reports clean for %s', async (_label, changeTicket) => {
    const f = fixture({ changeTicket }); const [target] = await f.service.getTargets('clamav-scan');
    const job = await f.service.submit('clamav-scan', [target!.targetId]); const result = await completed(f.service, job.id);
    expect(result.state).toBe('error'); expect(result.items[0]?.status).toBe('error');
  });

  it('preserves an incomplete encrypted-archive verdict as incomplete', async () => {
    const f = fixture({ changeTicket: ticket => {
      const result = ticket.items[0].result; result.verdict = 'incomplete'; result.fullCoverage = false;
      result.reason.code = 'encrypted_archive'; result.limitations = ['encrypted_archive'];
    } });
    const [target] = await f.service.getTargets('clamav-scan'); const job = await f.service.submit('clamav-scan', [target!.targetId]);
    const result = await completed(f.service, job.id);
    expect(result.state).toBe('completed'); expect(result.items[0]?.status).toBe('incomplete');
  });

  it('rejects a returned foreign upload URL before sending any content', async () => {
    const f = fixture({ changeCreated: ticket => { ticket.items[0].uploadPath = 'https://elsewhere.test/upload'; } });
    const [target] = await f.service.getTargets('clamav-scan'); const job = await f.service.submit('clamav-scan', [target!.targetId]);
    expect((await completed(f.service, job.id)).state).toBe('error'); expect(f.uploaded.size).toBe(0);
    expect(f.request.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });

  it.each(['cancel', 'disable', 'remove-account'] as const)('stops upload and clears held content when %s happens during a download', async action => {
    const f = fixture(); const [target] = await f.service.getTargets('clamav-scan');
    let release!: (value: Buffer<ArrayBuffer>) => void; f.read.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const job = await f.service.submit('clamav-scan', [target!.targetId]);
    await vi.waitFor(() => expect(f.read).toHaveBeenCalled(), { timeout: 500 });
    if (action === 'cancel') { await f.service.cancel('clamav-scan', job.id); expect((await f.service.get('clamav-scan', job.id)).state).toBe('cancelled'); }
    if (action === 'disable') await f.service.onExtensionDisabled('clamav-scan');
    if (action === 'remove-account') { await f.service.onAccountRemoved('account-b'); f.accountRemove(); }
    const held = Buffer.from('synthetic delayed fixture'); release(held); await flush();
    expect(f.uploaded.size).toBe(0); expect(held.every(byte => byte === 0)).toBe(true);
    expect(f.request.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
    if (action === 'disable') { expect(f.config()).toBeUndefined(); await expect(f.service.get('clamav-scan', job.id)).rejects.toThrow(/unavailable/); }
  });
});

describe('trusted scan before attachment download', () => {
  // Breaks: saving fetches a second attachment after scanning, or returns the upload buffer after it was erased.
  it('retains the exact clean bytes, independent of the panel context, until the save is disposed', async () => {
    const f = fixture(); const onProgress = vi.fn();
    f.service.setMessageContext('clamav-scan', 'another-message', 'account-a');
    const receipt = await f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'sample.txt', { onProgress });
    expect(f.sourceRead).toHaveBeenCalledWith('message-b', 'account-b', expect.any(AbortSignal));
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(receipt.content.toString()).toBe('synthetic scan fixture');
    expect(receipt.content).not.toBe(f.readBuffers[0]);
    expect(f.readBuffers[0]?.every(byte => byte === 0)).toBe(true);
    expect([...f.uploaded.values()][0]).toEqual(receipt.content);
    expect(onProgress.mock.calls).toEqual([
      ['downloading'],
      ['downloading', { transferredBytes: 22, totalBytes: 22 }],
      ['uploading', { transferredBytes: 0, totalBytes: 22 }],
      ['uploading', { transferredBytes: 22, totalBytes: 22 }],
      ['scanning'],
    ]);
    await receipt.assertCurrent();
    receipt.dispose(); receipt.dispose();
    expect(receipt.content.every(byte => byte === 0)).toBe(true);
    await expect(receipt.assertCurrent()).rejects.toThrow(/could not be fully scanned/);
  });

  // Breaks: a message with a logo in its page cannot be saved once a scanner is
  // set up, a script shown as text goes unscanned, or the text of the mail is
  // sent to the scanner without its own consent.
  it('scans the files of a whole message from its own bytes, and none of its words', async () => {
    const f = fixture();
    const eml = Buffer.from(['Subject: x', 'Content-Type: multipart/mixed; boundary=B', '',
      '--B', 'Content-Type: text/html', '', '<p>PRIVATE WORDS</p><img src="cid:logo">',
      '--B', 'Content-Type: image/png; name="logo.png"', 'Content-Disposition: inline', 'Content-ID: <logo>', '', 'PNG bytes',
      '--B', 'Content-Type: text/plain; name="update.vbs"', '', 'MsgBox 1', '--B--', ''].join('\r\n'));
    const sent: string[] = [];
    const answer = f.request.getMockImplementation()!;
    f.request.mockImplementation(async (url, init) => {
      if (init?.method === 'PUT') sent.push(Buffer.from(init.body as Uint8Array).toString());
      return answer(url, init);
    });
    const scan = scanMessageSource(eml, (id, message, account, name, options) => f.service.scanAttachmentForDownload(id, message, account, name, options));

    const receipt = await scan('clamav-scan', 'message-b', 'account-b', 'x.eml', { signal: new AbortController().signal, onProgress: () => {} });

    expect(sent).toEqual(['PNG bytes', 'MsgBox 1']);
    expect(f.sourceRead).not.toHaveBeenCalled(); expect(f.read).not.toHaveBeenCalled();
    expect(receipt.content).toBe(eml);
    await receipt.assertCurrent();
    await f.service.onExtensionDisabled('clamav-scan');
    await expect(receipt.assertCurrent()).rejects.toThrow(/settings changed/);
    receipt.dispose();
    expect(eml.toString()).toContain('PNG bytes'); // the message is not wiped with the copies
  });

  // Breaks: bytes handed over by the app skip the scanner's size limit or the account's consent.
  it('holds given bytes to the same limits and consent', async () => {
    const f = fixture();
    await expect(f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'big.bin', { content: Buffer.alloc(f.cap.maxItemBytes + 1) }))
      .rejects.toThrow(SCAN_FAILURE_DOWNLOAD_MESSAGES['too-large']);
    await expect(f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-a', 'a.bin', { content: Buffer.from('x') })).rejects.toThrow(/not approved/);
    expect(f.uploaded.size).toBe(0);
  });

  it('reports uploading until the server acknowledges the bytes and never invents scan percentages', async () => {
    const f = fixture(); const onProgress = vi.fn();
    const original = f.request.getMockImplementation()!;
    let release!: () => void;
    f.request.mockImplementation(async (url, init) => {
      if (init?.method === 'PUT') await new Promise<void>(resolve => { release = resolve; });
      return original(url, init);
    });
    const pending = f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'sample.txt', { onProgress });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(onProgress).toHaveBeenLastCalledWith('uploading', { transferredBytes: 0, totalBytes: 22 });
    expect(onProgress.mock.calls.some(([phase]) => phase === 'scanning')).toBe(false);
    release(); const receipt = await pending;
    expect(onProgress).toHaveBeenLastCalledWith('scanning');
    receipt.dispose();
  });

  // Breaks: installing the extension shares content before a scanner/account has been explicitly approved.
  it('opens setup and blocks unconfigured or unapproved accounts before mailbox reads', async () => {
    const absent = fixture({ configured: false });
    await expect(absent.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'sample.txt')).rejects.toThrow(/Configure/);
    expect(absent.deps.openSetup).toHaveBeenCalledWith('clamav-scan');
    expect(absent.sourceRead).not.toHaveBeenCalled(); expect(absent.read).not.toHaveBeenCalled();
    const denied = fixture();
    await expect(denied.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-a', 'sample.txt')).rejects.toThrow(/not approved/);
    expect(denied.deps.openSetup).toHaveBeenCalled(); expect(denied.sourceRead).not.toHaveBeenCalled();
  });

  // Breaks: filename ambiguity or a foreign MIME descriptor saves different bytes from the user's selected attachment.
  it.each(['missing', 'duplicate', 'foreign', 'unavailable'] as const)('refuses %s attachment metadata before content retrieval', async kind => {
    const f = fixture();
    const source: ScanSource = { accountId: kind === 'foreign' ? 'account-a' : 'account-b', messageId: 'message-b', kind: 'attachment',
      displayName: 'sample.txt', partFilename: 'sample.txt', partId: '2', byteLength: null,
      ...(kind === 'unavailable' ? { unavailableReason: 'Encrypted message' } : {}) };
    f.sources(kind === 'missing' ? [] : kind === 'duplicate' ? [source, { ...source, partId: '3' }] : [source]);
    await expect(f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'sample.txt')).rejects.toThrow(kind === 'duplicate' ? /cannot be safely distinguished/ : /unavailable/);
    expect(f.read).not.toHaveBeenCalled(); expect(f.uploaded.size).toBe(0); expect(f.request).not.toHaveBeenCalled();
  });

  it('reports an offline mailbox without claiming a scanner size limit or sending a scan', async () => {
    const f = fixture();
    f.sources([{ accountId: 'account-b', messageId: 'message-b', kind: 'attachment', displayName: 'sample.txt', byteLength: null,
      unavailableCode: 'account-offline', unavailableReason: 'Connect this account to select exact attachment parts.' }]);
    await expect(f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'sample.txt')).rejects.toThrow('Download blocked: this account is offline. Reconnect it and try again.');
    expect(f.read).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
  });

  it('keeps private metadata failures out of the error shown to the user', async () => {
    const f = fixture(); f.sourceRead.mockRejectedValue(new Error('private IMAP response and secret'));
    await expect(f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'sample.txt')).rejects.toThrow('Download blocked: attachment details are unavailable. Reopen this email and try again.');
    expect(f.request).not.toHaveBeenCalled();
  });

  it('aborts stalled MIME discovery at its deadline without submitting a scan', async () => {
    vi.useFakeTimers();
    const f = fixture(); let signal: AbortSignal | undefined;
    f.sourceRead.mockImplementation((_message, _account, pendingSignal) => { signal = pendingSignal; return new Promise(() => {}); });
    try {
      const pending = f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'sample.txt');
      const rejected = expect(pending).rejects.toThrow('Download blocked: attachment details timed out. Reconnect this account and try again.');
      await vi.advanceTimersByTimeAsync(30_000); await rejected;
      expect(signal?.aborted).toBe(true); expect(f.read).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
    } finally { await f.service.dispose(); vi.useRealTimers(); }
  });

  // Breaks: a threat, incomplete scan or malformed verdict is mistaken for permission to save.
  it.each([
    ['virus', (ticket: any) => { const r = ticket.items[0].result; r.verdict = 'threat_detected'; r.reason.code = 'signature_match'; r.signatures = ['Eicar-Test']; }, /detected a threat/],
    ['encrypted archive', (ticket: any) => { const r = ticket.items[0].result; r.verdict = 'incomplete'; r.fullCoverage = false; r.reason.code = 'encrypted_archive'; r.limitations = ['encrypted_archive']; }, /fully scanned/],
    // The scanner's own "scan_failed" now says it could not finish the file (it was "could not be fully scanned").
    ['scan error', (ticket: any) => { const r = ticket.items[0].result; r.verdict = 'error'; r.fullCoverage = false; r.reason.code = 'scan_failed'; }, /scanner could not finish this file/],
    // An unusable verdict is the scanner's failure, said as such (it was a generic "scanning failed").
    ['wrong digest', (ticket: any) => { ticket.items[0].result.sha256 = '0'.repeat(64); }, /scanner could not finish this file/],
    ['false coverage', (ticket: any) => { ticket.items[0].result.fullCoverage = false; }, /scanner could not finish this file/],
  ])('blocks saving after %s', async (_reason, changeTicket, error) => {
    const f = fixture({ changeTicket });
    await expect(f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'sample.txt')).rejects.toThrow(error);
    expect(f.readBuffers.every(buffer => buffer.every(byte => byte === 0))).toBe(true);
    expect(f.request.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(true);
  });

  // Breaks: a once-clean receipt remains usable after consent revocation, account removal, expiration or content mutation.
  it.each(['disable', 'remove-account', 'expire', 'mutate'] as const)('rechecks %s immediately before save', async action => {
    const f = fixture();
    const receipt = await f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'sample.txt');
    if (action === 'disable') await f.service.onExtensionDisabled('clamav-scan');
    if (action === 'remove-account') { await f.service.onAccountRemoved('account-b'); f.accountRemove(); }
    if (action === 'expire') f.advance(900_001);
    if (action === 'mutate') receipt.content[0] = 0;
    await expect(receipt.assertCurrent()).rejects.toThrow(/Download blocked/);
    receipt.dispose(); expect(receipt.content.every(byte => byte === 0)).toBe(true);
  });

  // Breaks: cancelling a pending IMAP read still uploads its late result and permits a save.
  it('stops a delayed read after cancellation and erases its bytes without upload', async () => {
    const f = fixture(); const abort = new AbortController();
    let release!: (content: Buffer<ArrayBuffer>) => void;
    f.read.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const pending = f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'sample.txt', { signal: abort.signal });
    const rejected = expect(pending).rejects.toThrow(/Download cancelled/);
    await vi.waitFor(() => expect(f.read).toHaveBeenCalled());
    abort.abort(); const content = Buffer.from('late content'); release(content); await rejected;
    expect(f.uploaded.size).toBe(0); expect(content.every(byte => byte === 0)).toBe(true);
  });

  // Breaks: a pre-cancelled click fetches mail, or a changed scanner policy uploads before fresh consent.
  it('rejects pre-cancelled downloads and scanner policy changes before retrieval', async () => {
    const f = fixture(); const abort = new AbortController(); abort.abort();
    await expect(f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'sample.txt', { signal: abort.signal })).rejects.toThrow(/cancelled/);
    expect(f.sourceRead).not.toHaveBeenCalled();
    f.cap.engine.scanPolicyVersion = 'new-policy';
    // Names the policy change and where to review it (it was a generic "scanning failed").
    await expect(f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'sample.txt')).rejects.toThrow(/changed its privacy terms or scan policy/);
    expect(f.read).not.toHaveBeenCalled(); expect(f.uploaded.size).toBe(0);
  });

  // Breaks: cancelling stalled MIME metadata keeps the button busy and lets late lookup results start an upload.
  it('cancels a stalled metadata lookup immediately and ignores its late result', async () => {
    const f = fixture(); const abort = new AbortController();
    let release!: (value: ScanSource[]) => void;
    f.sourceRead.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const pending = f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'sample.txt', { signal: abort.signal });
    const rejected = expect(pending).rejects.toThrow(/Download cancelled/);
    await vi.waitFor(() => expect(f.sourceRead).toHaveBeenCalled());
    abort.abort(new Error('Download cancelled.')); await rejected;
    release([{ accountId: 'account-b', messageId: 'message-b', kind: 'attachment', displayName: 'sample.txt', byteLength: 1 }]);
    await flush(); expect(f.read).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
  });

  it.each(['disable', 'deactivate', 'remove-account', 'dispose'] as const)('does not upload late metadata after %s', async action => {
    const f = fixture(); const readSources = f.sourceRead.getMockImplementation()!;
    let release!: (value: ScanSource[]) => void;
    f.sourceRead.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const pending = f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'sample.txt');
    const rejected = expect(pending).rejects.toThrow('Download blocked: scanner settings changed. Review scanner setup and try again.');
    await vi.waitFor(() => expect(f.sourceRead).toHaveBeenCalled());
    if (action === 'disable') await f.service.onExtensionDisabled('clamav-scan');
    if (action === 'deactivate') await f.service.onExtensionDeactivated('clamav-scan');
    // Deliberately leave the registry unchanged: removal can notify the host
    // before the account row is removed from persistent storage.
    if (action === 'remove-account') await f.service.onAccountRemoved('account-b');
    if (action === 'dispose') await f.service.dispose();
    release(await readSources('message-b', 'account-b')); await rejected;
    expect(f.read).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
  });

  // Breaks: Download bypasses the queue limit shared with manual scans and starts unbounded mail reads.
  it('shares running scan limits and frees capacity after cancellation', async () => {
    const f = fixture();
    f.read.mockImplementation((_source, _limit, signal?: AbortSignal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('Download cancelled.')), { once: true });
    }));
    const [target] = await f.service.getTargets('clamav-scan');
    const first = await f.service.submit('clamav-scan', [target!.targetId]);
    const second = await f.service.submit('clamav-scan', [target!.targetId]);
    await vi.waitFor(() => expect(f.read).toHaveBeenCalledTimes(2));
    // Says the scanner is busy (it was a generic "scanning failed").
    await expect(f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'sample.txt')).rejects.toThrow(/busy with other files/);
    expect(f.read).toHaveBeenCalledTimes(2);
    await f.service.cancel('clamav-scan', first.id);
    await f.service.cancel('clamav-scan', second.id);
    f.read.mockImplementation(async () => Buffer.from('synthetic retry fixture'));
    const receipt = await f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'sample.txt');
    expect(receipt.content.toString()).toBe('synthetic retry fixture'); receipt.dispose();
  });

  // Breaks: cancelling after a clean verdict still permits a destination write with its retained bytes.
  it('rejects a clean receipt after cancellation and after disposal', async () => {
    const f = fixture(); const abort = new AbortController();
    const receipt = await f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'sample.txt', { signal: abort.signal });
    abort.abort();
    await expect(receipt.assertCurrent()).rejects.toThrow(/Download cancelled/);
    receipt.dispose();
    expect(receipt.content.every(byte => byte === 0)).toBe(true);
    const fresh = await f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'sample.txt');
    fresh.dispose();
    await expect(fresh.assertCurrent()).rejects.toThrow(/fully scanned/);
  });

  // Breaks: a closed, revoked or removed account leaves clean attachment bytes retained while its save dialog is open.
  it.each(['disable', 'deactivate', 'remove-account', 'dispose'] as const)('erases retained clean bytes immediately on %s', async action => {
    const f = fixture();
    const receipt = await f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'sample.txt');
    if (action === 'disable') await f.service.onExtensionDisabled('clamav-scan');
    if (action === 'deactivate') await f.service.onExtensionDeactivated('clamav-scan');
    if (action === 'remove-account') { await f.service.onAccountRemoved('account-b'); f.accountRemove(); }
    if (action === 'dispose') await f.service.dispose();
    expect(receipt.content.every(byte => byte === 0)).toBe(true);
    await expect(receipt.assertCurrent()).rejects.toThrow(/Download (blocked|cancelled)/);
    receipt.dispose();
  });

  // Breaks: an attachment with a display alias cannot be downloaded using its actual MIME filename.
  it('matches the MIME filename rather than a display alias', async () => {
    const f = fixture();
    f.sources([{ accountId: 'account-b', messageId: 'message-b', kind: 'attachment', displayName: 'Friendly display name', partFilename: 'actual.txt', byteLength: 22, partId: '2' }]);
    const receipt = await f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'actual.txt');
    expect(receipt.content.toString()).toBe('synthetic scan fixture'); receipt.dispose();
    await expect(f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'Friendly display name')).rejects.toThrow(/unavailable/);
  });
});

/** Answer one scanner request (matched by path and method) with `answer` instead of the faithful peer. */
function failRequest(f: ReturnType<typeof fixture>, matches: (path: string, method: string) => boolean, answer: () => Response | Promise<Response>) {
  const original = f.request.getMockImplementation()!;
  f.request.mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname;
    return matches(path, init?.method ?? 'GET') ? answer() : original(url, init);
  });
}
const capabilitiesCall = (path: string) => path === '/v1/scanner-capabilities';
/** A reader that, like the IMAP download, stops at its limit with the typed size error instead of returning more. */
const limitedRead = (size: number, limit: number): Buffer<ArrayBuffer> => {
  if (size > limit) throw new AttachmentSizeLimitError('Attachment exceeds the scan byte limit');
  return Buffer.alloc(size, 1);
};
const networkError = () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }); };
const status = (code: number) => () => new Response('private scanner body', { status: code });
const download = (f: ReturnType<typeof fixture>, accountId = 'account-b', filename = 'sample.txt') =>
  f.service.scanAttachmentForDownload('clamav-scan', 'message-b', accountId, filename);

// Breaks: every scan failure reads "scanning failed. Try again when the scanner is available" again, so a
// refused sign-in, a dead connection and an unreadable mailbox all look alike and nobody can act on it.
describe('why a scan before viewing failed', () => {
  it.each([
    ['the scanner refuses the credential (401)', 'sign-in-rejected', false, /scanner sign-in is no longer valid\. Sign in again in Security → Antivirus/,
      (f: ReturnType<typeof fixture>) => failRequest(f, capabilitiesCall, status(401))],
    ['the scanner refuses the request under its policy (403)', 'forbidden-by-policy', false, /operator’s policy refused this request/,
      (f: ReturnType<typeof fixture>) => failRequest(f, capabilitiesCall, status(403))],
    ['the scanner certificate fails verification', 'untrusted-connection', false, /certificate or redirect could not be trusted/,
      (f: ReturnType<typeof fixture>) => failRequest(f, capabilitiesCall, () => {
        throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }) });
      })],
    ['the scanner answers with a redirect', 'untrusted-connection', false, /certificate or redirect could not be trusted/,
      (f: ReturnType<typeof fixture>) => failRequest(f, capabilitiesCall, () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.test/' } }))],
    ['the connection fails', 'unreachable', true, /could not be reached\. Check your connection/,
      (f: ReturnType<typeof fixture>) => failRequest(f, capabilitiesCall, networkError)],
    ['the request times out', 'unreachable', true, /could not be reached/,
      (f: ReturnType<typeof fixture>) => failRequest(f, capabilitiesCall, () => { throw new DOMException('The operation timed out.', 'TimeoutError'); })],
    ['the scanner is over its quota (429)', 'scanner-unavailable', true, /not accepting files right now/,
      (f: ReturnType<typeof fixture>) => failRequest(f, capabilitiesCall, status(429))],
    ['the scanner is down (503)', 'scanner-unavailable', true, /not accepting files right now/,
      (f: ReturnType<typeof fixture>) => failRequest(f, capabilitiesCall, status(503))],
    ['the scanner returns an invalid ticket', 'scanner-error', true, /could not finish this file\. Try again/,
      (f: ReturnType<typeof fixture>) => failRequest(f, (path, method) => path === '/v1/scan-tickets' && method === 'POST',
        () => new Response(JSON.stringify({ ticketId: 'short', status: 'awaiting_upload' }), { status: 201 }))],
    ['the scan ticket expired on the scanner (410)', 'scanner-error', true, /could not finish this file/,
      (f: ReturnType<typeof fixture>) => failRequest(f, (path) => path.endsWith('/submit'), status(410))],
    ['the scanner reports a failed ticket', 'scanner-error', true, /could not finish this file/,
      (f: ReturnType<typeof fixture>) => {
        const original = f.request.getMockImplementation()!;
        f.request.mockImplementation(async (url, init) => {
          const answer = await original(url, init);
          const path = new URL(String(url)).pathname;
          if ((init?.method ?? 'GET') !== 'GET' || !path.startsWith('/v1/scan-tickets/')) return answer;
          const ticket = await answer.json();
          ticket.status = 'failed'; ticket.items[0].status = 'failed'; ticket.items[0].result = null;
          return new Response(JSON.stringify(ticket));
        });
      }],
    ['the attachment cannot be read from the mail server', 'read-failed', true, /could not be fetched from the mail server for scanning/,
      (f: ReturnType<typeof fixture>) => { f.read.mockRejectedValue(new Error('IMAP connection lost')); }],
    ['the scanner policy changed', 'policy-changed', false, /changed its privacy terms or scan policy\. Review scanner setup/,
      (f: ReturnType<typeof fixture>) => { f.cap.operator.privacyTermsVersion = 'privacy-2'; }],
    ['the scanner definitions are stale', 'outdated-definitions', true, /virus definitions are out of date/,
      (f: ReturnType<typeof fixture>) => { f.cap.engine.signaturesUpdatedAt = new Date(Date.now() - 49 * 3600_000).toISOString(); }],
    // The reader honours its limit the way the IMAP download does: it stops and says so, it never returns more.
    ['the attachment is over the scanner limit', 'too-large', false, /too large to scan/,
      (f: ReturnType<typeof fixture>) => { f.read.mockImplementation(async (_source, limit) => limitedRead(129, limit)); }],
    ['the scanner refuses the upload size (413)', 'too-large', false, /too large to scan/,
      (f: ReturnType<typeof fixture>) => failRequest(f, (_path, method) => method === 'PUT', status(413))],
    ['the saved setup becomes unreadable mid-scan', 'setup-unreadable', false, /saved scanner sign-in could not be opened/,
      (f: ReturnType<typeof fixture>) => {
        f.read.mockImplementation(async () => {
          f.deps.readConfiguration = async () => { throw new Error('Saved scanner keychain is locked'); };
          return Buffer.from('synthetic');
        });
      }],
    ['setup changes while the file is being read', 'setup-changed', false, /scanner settings changed\. Review scanner setup/,
      (f: ReturnType<typeof fixture>) => {
        f.read.mockImplementation(async () => {
          const replaced = { ...f.config()!, credential: 'synthetic-replaced-key' };
          f.deps.readConfiguration = async () => replaced;
          return Buffer.from('synthetic');
        });
      }],
  ] as const)('%s: says so, as %s', async (_cause, reason, transient, message, arrange) => {
    const f = fixture(); arrange(f);
    const error = await download(f).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AttachmentScanBlockedError);
    expect((error as Error).message).toMatch(message);
    expect((error as Error).message).toBe(SCAN_FAILURE_DOWNLOAD_MESSAGES[reason]);
    // The IPC handler's errorDiagnostic line names the reason too.
    expect(errorDiagnostic(error)).toEqual({ name: 'AttachmentScanBlockedError', code: reason });
    expect(f.service.lastScanFailure('clamav-scan')).toEqual({ reason, transient, at: expect.any(Number) });
    expect(isTransientScanFailure(reason)).toBe(transient);
    expect(f.uploaded.size === 0 || reason === 'scanner-error' || reason === 'setup-changed').toBe(true);
  });

  // Breaks: the scanner's own failure is shown as a transient blip to retry forever, or a blip as needing setup.
  it('tells transient failures from ones that need the user', () => {
    expect(['busy', 'unreachable', 'scanner-unavailable', 'scanner-error', 'read-failed', 'outdated-definitions'].every(r => isTransientScanFailure(r as never))).toBe(true);
    expect(['sign-in-rejected', 'policy-changed', 'too-large', 'setup-changed', 'not-set-up', 'setup-unreadable'].some(r => isTransientScanFailure(r as never))).toBe(false);
  });

  // Breaks: the concurrency cap reads as a broken scanner, or is not kept as the last failure.
  it('records the app’s own concurrency cap as busy, without reading the attachment', async () => {
    const f = fixture();
    f.read.mockImplementation((_source, _limit, signal?: AbortSignal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('Download cancelled.')), { once: true });
    }));
    const [target] = await f.service.getTargets('clamav-scan');
    const first = await f.service.submit('clamav-scan', [target!.targetId]);
    const second = await f.service.submit('clamav-scan', [target!.targetId]);
    await vi.waitFor(() => expect(f.read).toHaveBeenCalledTimes(2));
    await expect(download(f)).rejects.toThrow(SCAN_FAILURE_DOWNLOAD_MESSAGES.busy);
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(f.service.lastScanFailure('clamav-scan')).toMatchObject({ reason: 'busy', transient: true });
    await f.service.cancel('clamav-scan', first.id); await f.service.cancel('clamav-scan', second.id);
  });

  // Breaks: a locked keychain at download time is shown as a generic failure the user cannot act on.
  it('says the saved sign-in cannot be opened when the setup store is unreadable', async () => {
    const f = fixture();
    f.deps.readConfiguration = async () => { throw new Error('Scanner configuration cannot be securely read.'); };
    await expect(download(f)).rejects.toThrow(SCAN_FAILURE_DOWNLOAD_MESSAGES['setup-unreadable']);
    expect(f.service.lastScanFailure('clamav-scan')).toMatchObject({ reason: 'setup-unreadable', transient: false });
    expect(f.sourceRead).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled(); expect(f.deps.openSetup).not.toHaveBeenCalled();
  });

  // Breaks: a cancelled or interrupted scan is reported (and logged) as a scanner failure.
  it('does not record or log a cancelled scan as a failure', async () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const f = fixture(); const abort = new AbortController();
      let release!: (content: Buffer<ArrayBuffer>) => void;
      f.read.mockImplementation(() => new Promise(resolve => { release = resolve; }));
      const pending = f.service.scanAttachmentForDownload('clamav-scan', 'message-b', 'account-b', 'sample.txt', { signal: abort.signal });
      const rejected = expect(pending).rejects.toThrow(/cancelled/);
      await vi.waitFor(() => expect(f.read).toHaveBeenCalled());
      abort.abort(); release(Buffer.from('late')); await rejected;
      expect(f.service.lastScanFailure('clamav-scan')).toBeNull();
      expect(logs.containing('Attachment scan failed')).toEqual([]);
    } finally { logs.stop(); }
  });

  // Breaks: one failed scan writes two log lines (run and download both report it), a retry that
  // succeeds hides the last failure, or a sign-in the scanner accepts again still reads as refused.
  it('logs one line per failed scan and keeps the last failure across a successful retry', async () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const f = fixture(); const faithful = f.request.getMockImplementation()!;
      failRequest(f, capabilitiesCall, status(401));
      await expect(download(f)).rejects.toThrow(/no longer valid/);
      await expect(download(f)).rejects.toThrow(/no longer valid/);
      expect(logs.containing('Attachment scan failed')).toHaveLength(2);
      expect((await f.service.getTrustedSetup('clamav-scan')).signInRejected).toBe(true);
      f.request.mockImplementation(faithful);
      const receipt = await download(f); receipt.dispose();
      expect(logs.containing('Attachment scan failed')).toHaveLength(2);
      expect(f.service.lastScanFailure('clamav-scan')).toMatchObject({ reason: 'sign-in-rejected' });
      expect((await f.service.getTrustedSetup('clamav-scan')).signInRejected).toBeUndefined();
    } finally { logs.stop(); }
  });

  // Breaks: a panel scan's failure (the extension's own Scan button) is neither kept nor said.
  it('records a failed manual scan from the extension panel too', async () => {
    const f = fixture(); failRequest(f, capabilitiesCall, networkError);
    const [target] = await f.service.getTargets('clamav-scan');
    const job = await f.service.submit('clamav-scan', [target!.targetId]);
    expect((await completed(f.service, job.id)).state).toBe('error');
    expect(f.service.lastScanFailure('clamav-scan')).toMatchObject({ reason: 'unreachable', transient: true });
  });

  // Breaks: the reason of the last failure outlives the setup it was about.
  it('forgets the last failure and a refused sign-in when setup is replaced or turned off', async () => {
    const f = fixture(); const faithful = f.request.getMockImplementation()!;
    failRequest(f, capabilitiesCall, status(401));
    await expect(download(f)).rejects.toThrow(/no longer valid/);
    f.request.mockImplementation(faithful);
    const probe = await f.service.probe('clamav-scan', 'https://scanner.test', 'synthetic-new-key');
    await f.service.configure('clamav-scan', { challenge: probe.challenge, allowedAccountIds: ['account-b'], allowBody: false, attachmentConsent: true, bodyConsent: false });
    expect(f.service.lastScanFailure('clamav-scan')).toBeNull();
    expect((await f.service.getTrustedSetup('clamav-scan')).signInRejected).toBeUndefined();
    failRequest(f, capabilitiesCall, status(503));
    await expect(download(f)).rejects.toThrow(/not accepting files/);
    await f.service.onExtensionDisabled('clamav-scan');
    expect(f.service.lastScanFailure('clamav-scan')).toBeNull();
  });
});

// Breaks: the failure log line carries the attachment's name, the message id, the scanner credential,
// a ticket path or a server's own words — app.log is attached to bug reports.
describe('scan failure log privacy', () => {
  it.each([
    ['refused sign-in', (f: ReturnType<typeof fixture>) => failRequest(f, (path) => path.endsWith('/submit'), status(401)), 'status 401'],
    ['connection failure', (f: ReturnType<typeof fixture>) => failRequest(f, capabilitiesCall, networkError), 'ECONNREFUSED'],
    ['mail server read failure', (f: ReturnType<typeof fixture>) => {
      f.read.mockRejectedValue(Object.assign(new Error('SENTINEL-imap-text quoting SENTINEL-file.pdf'), { cause: Object.assign(new Error('SENTINEL-socket'), { code: 'ETIMEDOUT' }) }));
    }, 'ETIMEDOUT'],
    ['thrown non-error value', (f: ReturnType<typeof fixture>) => { f.read.mockRejectedValue('SENTINEL-thrown-text'); }, 'cause: \'string\''],
  ] as const)('writes one line of codes only for a %s', async (_name, arrange, cause) => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const f = fixture();
      const config = f.config()!; config.credential = 'SENTINEL-credential';
      f.sources([{ accountId: 'account-b', messageId: 'SENTINEL-message-id', kind: 'attachment', displayName: 'SENTINEL-file.pdf',
        partFilename: 'SENTINEL-file.pdf', byteLength: null, partId: '2', uid: 42, folderPath: 'SENTINEL-folder' }]);
      arrange(f);
      await expect(f.service.scanAttachmentForDownload('clamav-scan', 'SENTINEL-message-id', 'account-b', 'SENTINEL-file.pdf')).rejects.toThrow(/Download blocked/);
      const lines = logs.containing('Attachment scan failed');
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(cause);
      expect(logs.containing('SENTINEL')).toEqual([]);
      expect(logs.containing(f.ticketId)).toEqual([]);
      expect(logs.containing('/v1/')).toEqual([]);
      expect(logs.containing('private scanner body')).toEqual([]);
    } finally { logs.stop(); }
  });
});

describe('read-only scanner connection test', () => {
  // Breaks: Test connection rewrites or replaces the saved setup, starts a consent, opens the setup
  // dialog, reads mail, or hands the saved credential back to the renderer.
  it('checks the saved scanner with the saved credential and changes nothing', async () => {
    const f = fixture();
    const before = structuredClone(f.config());
    const result = await f.service.testConnection('clamav-scan');
    expect(result).toEqual({ ok: true, checkedAt: expect.any(Number),
      engine: { name: 'ClamAV', version: '1.5.4', signatureVersion: '123', signaturesUpdatedAt: f.cap.engine.signaturesUpdatedAt } });
    expect(JSON.stringify(result)).not.toContain('synthetic-test-key');
    expect(f.request).toHaveBeenCalledTimes(1);
    const [url, init] = f.request.mock.calls[0]!;
    expect(String(url)).toBe('https://scanner.test/v1/scanner-capabilities');
    expect(init).toMatchObject({ method: 'GET', redirect: 'manual', headers: { Authorization: 'Bearer synthetic-test-key' } });
    expect(f.writeConfiguration).not.toHaveBeenCalled(); expect(f.config()).toEqual(before);
    expect(f.deps.openSetup).not.toHaveBeenCalled(); expect(f.sourceRead).not.toHaveBeenCalled(); expect(f.read).not.toHaveBeenCalled();
    // No consent was opened: there is no challenge a configure could use.
    await expect(f.service.configure('clamav-scan', { challenge: 'any', allowedAccountIds: ['account-b'], allowBody: false, attachmentConsent: true, bodyConsent: false })).rejects.toThrow(/Check the scanner again/);
  });

  it.each([
    ['the scanner refuses the credential', (f: ReturnType<typeof fixture>) => failRequest(f, capabilitiesCall, status(401)), 'sign-in-rejected', false],
    ['the connection fails', (f: ReturnType<typeof fixture>) => failRequest(f, capabilitiesCall, networkError), 'unreachable', true],
    ['the scanner is down', (f: ReturnType<typeof fixture>) => failRequest(f, capabilitiesCall, status(503)), 'scanner-unavailable', true],
    ['the scanner refuses under its policy', (f: ReturnType<typeof fixture>) => failRequest(f, capabilitiesCall, status(403)), 'forbidden-by-policy', false],
    ['the policy changed', (f: ReturnType<typeof fixture>) => { f.cap.operator.privacyTermsVersion = 'privacy-2'; }, 'policy-changed', false],
    ['definitions are stale', (f: ReturnType<typeof fixture>) => { f.cap.engine.signaturesUpdatedAt = new Date(Date.now() - 49 * 3600_000).toISOString(); }, 'outdated-definitions', true],
    ['the answer is not a scanner', (f: ReturnType<typeof fixture>) => failRequest(f, capabilitiesCall, () => new Response('{"protocolVersion":2}')), 'scanner-error', true],
  ] as const)('answers why when %s, without writing or keeping a scan failure', async (_name, arrange, reason, transient) => {
    const f = fixture(); arrange(f);
    expect(await f.service.testConnection('clamav-scan')).toEqual({ ok: false, checkedAt: expect.any(Number), reason, transient });
    expect(f.writeConfiguration).not.toHaveBeenCalled(); expect(f.deps.openSetup).not.toHaveBeenCalled();
    expect(f.service.lastScanFailure('clamav-scan')).toBeNull();
  });

  // Breaks: a missing or locked setup is "tested" by sending something somewhere.
  it('sends nothing when no setup is saved or it cannot be opened', async () => {
    const missing = fixture({ configured: false });
    expect(await missing.service.testConnection('clamav-scan')).toMatchObject({ ok: false, reason: 'not-set-up', transient: false });
    const locked = fixture();
    locked.deps.readConfiguration = async () => { throw new Error('Saved scanner keychain is locked'); };
    expect(await locked.service.testConnection('clamav-scan')).toMatchObject({ ok: false, reason: 'setup-unreadable', transient: false });
    expect(missing.request).not.toHaveBeenCalled(); expect(locked.request).not.toHaveBeenCalled();
  });

  // Breaks: a saved endpoint that is not a bare origin (a path, credentials in the URL) receives the credential.
  it.each(['https://scanner.test/collect', 'https://user:pass@scanner.test', 'http://scanner.test'])('refuses to send the credential to a saved address that is not a scanner origin: %s', async endpoint => {
    const f = fixture(); f.config()!.endpoint = endpoint;
    expect(await f.service.testConnection('clamav-scan')).toMatchObject({ ok: false, reason: 'setup-unreadable' });
    expect(f.request).not.toHaveBeenCalled();
  });

  // Breaks: the setup dialog never offers to sign in again after a refusal, or keeps offering it after
  // the same credential is accepted again.
  it('marks the saved sign-in refused until the scanner accepts it again', async () => {
    const f = fixture(); const faithful = f.request.getMockImplementation()!;
    failRequest(f, capabilitiesCall, status(401));
    await f.service.testConnection('clamav-scan');
    expect((await f.service.getTrustedSetup('clamav-scan')).signInRejected).toBe(true);
    expect((await f.service.getSetup('clamav-scan')).signInRejected).toBe(true);
    f.request.mockImplementation(faithful);
    expect(await f.service.testConnection('clamav-scan')).toMatchObject({ ok: true });
    expect((await f.service.getTrustedSetup('clamav-scan')).signInRejected).toBeUndefined();
  });

  // Breaks: the refusal of one credential is pinned on another one saved later.
  it('does not carry a refusal over to a different saved credential', async () => {
    const f = fixture();
    failRequest(f, capabilitiesCall, status(401));
    await f.service.testConnection('clamav-scan');
    f.config()!.credential = 'synthetic-other-key';
    expect((await f.service.getTrustedSetup('clamav-scan')).signInRejected).toBeUndefined();
  });
});

// Breaks: with two scanners (or one scanner serving several accounts), a failure or a test is put
// on the wrong scanner, or uses another scanner's address and credential.
describe('scanner records per extension and account', () => {
  it('keeps each scanner’s last failure and tests each with its own saved setup', async () => {
    const f = fixture(); const faithful = f.request.getMockImplementation()!;
    const clam = f.config()!; clam.allowedAccountIds = ['account-a', 'account-b'];
    const other: ScannerConfiguration = { ...structuredClone(clam), endpoint: 'https://other-scanner.test', credential: 'synthetic-other-key' };
    f.deps.readConfiguration = async id => (id === 'clamav-scan' ? clam : id === 'other-scan' ? other : undefined);
    f.request.mockImplementation(async (url, init) => new URL(String(url)).host === 'other-scanner.test'
      ? new Response('refused', { status: 401 }) : faithful(url, init));
    expect(await f.service.testConnection('other-scan')).toMatchObject({ ok: false, reason: 'sign-in-rejected' });
    expect(String(f.request.mock.calls.at(-1)![0])).toBe('https://other-scanner.test/v1/scanner-capabilities');
    expect(f.request.mock.calls.at(-1)![1]).toMatchObject({ headers: { Authorization: 'Bearer synthetic-other-key' } });
    expect(await f.service.testConnection('clamav-scan')).toMatchObject({ ok: true });
    expect(String(f.request.mock.calls.at(-1)![0])).toBe('https://scanner.test/v1/scanner-capabilities');
    expect((await f.service.getTrustedSetup('other-scan')).signInRejected).toBe(true);
    expect((await f.service.getTrustedSetup('clamav-scan')).signInRejected).toBeUndefined();

    // A scan for the second approved account fails on the first scanner only, and the record names no account.
    f.sources([{ accountId: 'account-a', messageId: 'message-b', kind: 'attachment', displayName: 'sample.txt', partFilename: 'sample.txt', byteLength: null, partId: '2', uid: 7, folderPath: 'INBOX' }]);
    f.read.mockRejectedValue(new Error('IMAP connection lost'));
    await expect(download(f, 'account-a')).rejects.toThrow(/mail server/);
    expect(f.service.lastScanFailure('clamav-scan')).toEqual({ reason: 'read-failed', transient: true, at: expect.any(Number) });
    expect(f.service.lastScanFailure('other-scan')).toBeNull();
  });
});

// Breaks: a file over the scanner's limit (a 30 MB PDF against 25 MB) tells the user to check their
// connection, and they retry forever; message text known to be too large is fetched anyway.
describe('a file too large to scan', () => {
  it('stops before reading content whose known size is over the limit', async () => {
    const f = fixture({ allowBody: true });
    f.sources([{ accountId: 'account-b', messageId: 'message-b', kind: 'email-body', displayName: 'Message text', byteLength: 129 }]);
    const [body] = await f.service.getTargets('clamav-scan');
    const job = await f.service.submit('clamav-scan', [body!.targetId], { includeBodyConsent: true });
    expect((await completed(f.service, job.id)).state).toBe('error');
    expect(f.read).not.toHaveBeenCalled(); expect(f.uploaded.size).toBe(0);
    expect(f.service.lastScanFailure('clamav-scan')).toMatchObject({ reason: 'too-large', transient: false });
  });

  it('says too large, not unreachable, when the reader stops at the limit, and still says read-failed otherwise', async () => {
    const f = fixture();
    f.read.mockImplementation(async (_source, limit) => limitedRead(10 * 1024 * 1024, limit));
    await expect(download(f)).rejects.toThrow(SCAN_FAILURE_DOWNLOAD_MESSAGES['too-large']);
    expect(f.read).toHaveBeenCalledWith(expect.anything(), 128, expect.any(AbortSignal), expect.any(Function));
    expect(f.service.lastScanFailure('clamav-scan')).toMatchObject({ reason: 'too-large', transient: false });
    f.read.mockImplementation(async (_source, limit) => limitedRead(22, limit));
    const receipt = await download(f); receipt.dispose();
    f.read.mockRejectedValue(new Error('IMAP connection lost'));
    await expect(download(f)).rejects.toThrow(SCAN_FAILURE_DOWNLOAD_MESSAGES['read-failed']);
  });
});

// Breaks: an unreadable saved setup (a locked keychain) stops a view, open or save with an error the
// viewer cannot show, so the user sees "could not be opened", and nothing is kept or logged.
describe('an unreadable saved setup through the attachment gate', () => {
  const gate = (f: ReturnType<typeof fixture>, overrides: Partial<AttachmentOperationDependencies> = {}) => new AttachmentOperationProtection({
    scanners: () => [{ id: 'clamav-scan', enabled: true, active: true, scanner: true, granted: true }],
    checkSetup: (id, account) => f.service.getAttachmentSetupRequirement(id, account),
    confirmUnscanned: vi.fn(async () => 'continue' as const),
    scan: (id, message, account, filename, options) => f.service.scanAttachmentForDownload(id, message, account, filename, options),
    openSetup: vi.fn(), progress: vi.fn(), ...overrides,
  });

  it('says the saved sign-in could not be opened, keeps it as the last failure and logs it once', async () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const f = fixture(); const protection = gate(f); const consume = vi.fn();
      f.deps.readConfiguration = async () => { throw new Error('Saved scanner keychain is locked'); };
      await expect(protection.run('message-b', 'account-b', 'sample.txt', consume)).rejects.toThrow(SCAN_FAILURE_DOWNLOAD_MESSAGES['setup-unreadable']);
      expect(consume).not.toHaveBeenCalled(); expect(f.sourceRead).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
      expect(f.service.lastScanFailure('clamav-scan')).toMatchObject({ reason: 'setup-unreadable', transient: false });
      expect(logs.containing('Attachment scan failed')).toHaveLength(1);
      expect(logs.containing('keychain is locked')).toEqual([]);
    } finally { logs.stop(); }
  });

  // Breaks: the app's own 5-minute deadline is invisible, or the user's own cancel is reported as a failure.
  it('keeps the host deadline as a timed-out scan, and a user cancel as nothing', async () => {
    const f = fixture();
    f.read.mockImplementation((_source, _limit, signal?: AbortSignal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('Attachment scan cancelled.')), { once: true });
    }));
    await expect(gate(f, { timeoutMs: 20 }).run('message-b', 'account-b', 'sample.txt', vi.fn())).rejects.toThrow('Attachment download timed out.');
    expect(f.service.lastScanFailure('clamav-scan')).toMatchObject({ reason: 'timed-out', transient: true });

    const g = fixture(); g.read.mockImplementation(f.read.getMockImplementation()!);
    const protection = gate(g);
    const pending = protection.run('message-b', 'account-b', 'sample.txt', vi.fn(), 'user-request');
    const rejected = expect(pending).rejects.toThrow('Download cancelled.');
    await vi.waitFor(() => expect(g.read).toHaveBeenCalled());
    protection.cancel('user-request'); await rejected;
    expect(g.service.lastScanFailure('clamav-scan')).toBeNull();
  });
});

// Breaks: a 403 (an accepted credential that operator policy refuses) is reported as an expired
// sign-in, so the app offers to replace a credential that works.
describe('a request the scanner refuses under its policy', () => {
  it('records forbidden-by-policy and never marks the saved sign-in refused', async () => {
    const f = fixture();
    failRequest(f, (path, method) => path === '/v1/scan-tickets' && method === 'POST', status(403));
    await expect(download(f)).rejects.toThrow(SCAN_FAILURE_DOWNLOAD_MESSAGES['forbidden-by-policy']);
    expect(f.service.lastScanFailure('clamav-scan')).toMatchObject({ reason: 'forbidden-by-policy', transient: false });
    expect((await f.service.getTrustedSetup('clamav-scan')).signInRejected).toBeUndefined();
    failRequest(f, capabilitiesCall, status(403));
    expect(await f.service.testConnection('clamav-scan')).toMatchObject({ ok: false, reason: 'forbidden-by-policy' });
    expect((await f.service.getTrustedSetup('clamav-scan')).signInRejected).toBeUndefined();
  });
});

// Breaks: an engine that was down, stale definitions or an encrypted archive leave no trace of why
// the file was blocked; a ticket the scanner cancelled reads as "Download cancelled." by the user.
describe('verdicts and tickets that end without a clean result', () => {
  type TicketWithResult = { items: Array<{ result: { verdict: string; fullCoverage: boolean; reason: { code: string } } }> };
  const verdict = (value: 'error' | 'incomplete', code: string) => (ticket: TicketWithResult) => {
    const r = ticket.items[0].result; r.verdict = value; r.fullCoverage = false; r.reason.code = code;
  };
  it.each([
    ['engine unavailable', verdict('error', 'engine_unavailable'), 'scanner-unavailable', true],
    ['stale definitions', verdict('incomplete', 'stale_definitions'), 'outdated-definitions', true],
    ['scanner timeout', verdict('error', 'scan_timeout'), 'scanner-error', true],
    ['encrypted archive', verdict('incomplete', 'encrypted_archive'), 'incomplete-scan', false],
    ['unknown incomplete code', verdict('incomplete', 'brand_new_code'), 'incomplete-scan', false],
    ['unknown error code', verdict('error', 'brand_new_code'), 'scanner-error', true],
  ] as const)('records %s with the scanner’s reason', async (_name, changeTicket, reason, transient) => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const f = fixture({ changeTicket });
      await expect(download(f)).rejects.toThrow(SCAN_FAILURE_DOWNLOAD_MESSAGES[reason]);
      expect(f.service.lastScanFailure('clamav-scan')).toMatchObject({ reason, transient });
      expect(logs.containing('Attachment scan failed')).toHaveLength(1);
    } finally { logs.stop(); }
  });

  it('records nothing for a clean scan or a detected threat', async () => {
    const clean = fixture(); (await download(clean)).dispose();
    const threat = fixture({ changeTicket: ticket => { const r = ticket.items[0].result; r.verdict = 'threat_detected'; r.reason.code = 'signature_match'; r.signatures = ['Eicar-Test']; } });
    await expect(download(threat)).rejects.toThrow(/detected a threat/);
    expect(clean.service.lastScanFailure('clamav-scan')).toBeNull(); expect(threat.service.lastScanFailure('clamav-scan')).toBeNull();
  });

  it('treats a ticket the scanner cancelled as its failure, not the user’s cancel', async () => {
    const f = fixture({ changeTicket: ticket => { ticket.status = 'cancelled'; ticket.items[0].status = 'cancelled'; ticket.items[0].result = null; } });
    await expect(download(f)).rejects.toThrow(SCAN_FAILURE_DOWNLOAD_MESSAGES['scanner-error']);
    expect(f.service.lastScanFailure('clamav-scan')).toMatchObject({ reason: 'scanner-error' });
    const panel = fixture({ changeTicket: ticket => { ticket.status = 'cancelled'; ticket.items[0].status = 'cancelled'; ticket.items[0].result = null; } });
    const [target] = await panel.service.getTargets('clamav-scan');
    const job = await panel.service.submit('clamav-scan', [target!.targetId]);
    expect(await completed(panel.service, job.id)).toMatchObject({ state: 'error', error: 'The scanner cancelled this scan.' });
  });
});

// CASA 6.2.1: a panel scan job's `error`, which the extension panel shows, is a
// sentence our code wrote for the user or a fixed one, never a caught error's
// text. Breaks if a store's or a library's message reaches the panel again.
describe('what a panel is told about a failed scan', () => {
  it('shows a sentence written for the user, and a fixed one for anything else', async () => {
    const worded = fixture(); const [target] = await worded.service.getTargets('clamav-scan');
    worded.cap.operator.privacyTermsVersion = 'changed';
    const job = await worded.service.submit('clamav-scan', [target!.targetId]);
    expect((await completed(worded.service, job.id)).error).toBe('The scanner policy changed. Review setup before uploading.');

    // Changed deliberately (CASA 6.2.1): a scanner protocol violation (here a
    // mismatched ticket) used to read the fixed fallback; it is now our own
    // fixed sentence for it (a ScannerError), so the panel says what went wrong.
    const mismatched = fixture({ changeTicket: ticket => { ticket.ticketId = 'U'.repeat(43); } });
    const [other] = await mismatched.service.getTargets('clamav-scan');
    const failed = await mismatched.service.submit('clamav-scan', [other!.targetId]);
    expect(await completed(mismatched.service, failed.id)).toMatchObject({ state: 'error', error: 'The scanner returned a mismatched ticket.' });
    expect(mismatched.service.lastScanFailure('clamav-scan')).toMatchObject({ reason: 'scanner-error' });

    // A plain Error (here the account list failing inside the run: submit's own
    // check is the first read, the run's the second) is not worded for the panel.
    const plain = fixture(); const [third] = await plain.service.getTargets('clamav-scan');
    const accounts = plain.deps.accounts; let reads = 0;
    plain.deps.accounts = () => { if (++reads === 2) throw new Error('SQLITE_CORRUPT sentinel /Users/sentinel/core.db'); return accounts(); };
    const hidden = await plain.service.submit('clamav-scan', [third!.targetId]);
    const fallback = await completed(plain.service, hidden.id);
    expect(fallback).toMatchObject({ state: 'error', error: 'The scan could not be completed.' });
    expect(JSON.stringify(fallback)).not.toContain('sentinel');
  });

  it('never passes an unreadable store\'s own text through, but keeps its user-facing sentence', async () => {
    const f = fixture(); const [target] = await f.service.getTargets('clamav-scan');
    const job = await f.service.submit('clamav-scan', [target!.targetId]);
    await completed(f.service, job.id);
    f.deps.readConfiguration = async () => { throw new Error('SQLITE_CORRUPT sentinel /Users/sentinel/core.db'); };
    const hidden = await f.service.get('clamav-scan', job.id).catch((error: unknown) => error);
    expect(hidden).toMatchObject({ reason: 'setup-unreadable', message: 'Scanner configuration cannot be securely read.' });
    expect(JSON.stringify(hidden)).not.toContain('sentinel');
    f.deps.readConfiguration = async () => { throw new UserFacingError('The saved scanner sign-in could not be opened.'); };
    await expect(f.service.get('clamav-scan', job.id)).rejects.toThrow('The saved scanner sign-in could not be opened.');
  });
});
