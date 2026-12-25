import { getLogLevel, lookupBimi as realLookupBimi, setLogLevel, setLogSink, type BimiLookup, type FaviconResult, type LogLevel } from '@sarvinbox/core';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  probe: vi.fn(async (): Promise<string | null> => null),
  blobs: new Map<string, Buffer>(),
  runtimes: [] as Array<[string, { storage: unknown; syncEngine: null; smtpClient: null }]>,
  sent: [] as Array<{ channel: string; payload: unknown }>,
  setBlobError: null as Error | null,
}));

vi.mock('../../../../electron/shared', () => ({
  getAllAccountRuntimes: () => h.runtimes,
  getMainWindow: () => ({ isDestroyed: () => false, webContents: { send: (channel: string, payload: unknown) => h.sent.push({ channel, payload }) } }),
  getStorage: () => null,
}));
vi.mock('../../../../electron/services/core-db', () => ({
  getCoreDb: () => { throw new Error('the core DB is not opened in tests'); },
  getBlob: (k: string) => h.blobs.get(k) ?? null,
  setBlob: (k: string, v: Buffer) => {
    if (h.setBlobError) throw h.setBlobError;
    h.blobs.set(k, v);
  },
}));
vi.mock('../../../../electron/services/net-fetch', () => ({ chromiumFetch: vi.fn() }));
// Only the startup probe is faked, so the scheduler's report can be watched;
// the lookup, the logger and the rest of core are real.
vi.mock('@sarvinbox/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@sarvinbox/core')>()),
  vmcVerifierUnavailable: () => h.probe(),
}));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { VMC_DOMAIN, VMC_VERIFIED, vmcBrandFetch, vmcLookupOptions } from '../../../../../../packages/core/test/unit/utils/fixtures/bimi/vmc-fixture';
import { DomainIdentityStore } from '../../../../electron/services/domain-identity-store';
import {
  SenderIdentityService,
  getSenderIdentityPolicy,
  identityFromRow,
  lookupDomain,
  normalizeSenderIdentityPolicy,
  reportVmcVerifier,
  resetSenderIdentityPolicyCache,
  senderDomain,
  senderIdentityTick,
  setSenderIdentityPolicy,
  startSenderIdentityScheduler,
  stopSenderIdentityScheduler,
  type SenderIdentityPolicy,
} from '../../../../electron/services/sender-identity-service';

/**
 * The sender-identity resolver: what the renderer is told about a sender, and
 * when the network is touched.
 *
 * What this protects: an avatar that reaches for the network per message is a
 * tracking pixel we built ourselves; a lookup that never records its failure
 * loops hot on every render; a policy switch that keeps showing cached logos
 * is a privacy setting that lies. Each is pinned here with a fake store,
 * fake lookups and a fake clock.
 */
const T0 = 1_760_000_000;
const none = (detail = 'no record'): BimiLookup => ({
  status: 'none', logo: null, organization: null, issuer: null, certificateExpires: null, dmarcPolicy: null, recordDomain: null, detail,
});
const verified = (): BimiLookup => ({
  status: 'verified', logo: 'data:image/svg+xml;base64,AAAA', organization: 'Example Inc', issuer: 'Test Root',
  certificateExpires: T0 + 86_400, dmarcPolicy: 'reject', recordDomain: 'brand.example', detail: 'ok',
});
const found = (): FaviconResult => ({ status: 'found', dataUri: 'data:image/png;base64,BBBB', source: 'root', detail: 'x' });

function harness(over: Partial<{ policy: SenderIdentityPolicy; maxConcurrent: number }> = {}) {
  let clock = T0;
  const store = new DomainIdentityStore(new Database(':memory:'));
  const lookupBimi = vi.fn(async (_d: string) => none());
  const discoverFavicon = vi.fn(async (_d: string) => found());
  const onUpdated = vi.fn();
  const policy = over.policy ?? { logos: true, favicons: true, gravatar: false };
  const svc = new SenderIdentityService({
    store, lookupBimi, discoverFavicon, policy: () => policy, now: () => clock, onUpdated, maxConcurrent: over.maxConcurrent,
  });
  return { svc, store, lookupBimi, discoverFavicon, onUpdated, advance: (s: number) => { clock += s; } };
}

beforeEach(() => { h.blobs.clear(); h.runtimes = []; h.sent = []; resetSenderIdentityPolicyCache(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('senderDomain', () => {
  it('takes the lower-cased domain of an address, and nothing from an address without one', () => {
    expect(senderDomain('A@Mail.Example')).toBe('mail.example');
    expect(senderDomain('nope')).toBeNull();
    expect(senderDomain('x@localhost')).toBeNull(); // no dot: nothing to look up
    expect(senderDomain(null)).toBeNull();
  });
});

describe('lookupDomain (CASA L-6)', () => {
  // Breaks if an address whose "domain" is an IP literal or a host with a
  // port starts a favicon or BIMI lookup. `x@10.0.0.5` would otherwise fetch
  // https://10.0.0.5/ and its favicon from inside the reader's network.
  it('turns away IP literals, ports, paths and other non-domains', () => {
    for (const address of [
      'x@10.0.0.5', 'x@[10.0.0.5]', 'x@[IPv6:::1]', 'x@[::1]', 'x@127.0.0.1',
      'x@brand.example:8080', 'x@brand.example/path', 'x@bad host.example', 'x@co.uk', 'x@',
    ]) {
      expect(senderDomain(address), address).toBeNull();
    }
  });

  // Breaks if a real sender domain is turned away. That sender would get no
  // logo or favicon at all.
  it('keeps real domains, normalised the way the cache keys them', () => {
    expect(senderDomain('a@News.Brand.Co.UK')).toBe('news.brand.co.uk');
    expect(senderDomain('a@brand.example.')).toBe('brand.example');
    expect(senderDomain('a@bücher.de')).toBe('bücher.de');
  });

  // Breaks if a value the renderer sends over IPC that is not a string
  // reaches the lookup.
  it('is null for anything that is not a string', () => {
    for (const raw of [null, undefined, 42, {}, ['brand.example']]) expect(lookupDomain(raw)).toBeNull();
    expect(lookupDomain(' Brand.Example ')).toBe('brand.example');
  });
});

describe('policy', () => {
  // Breaks if a pushed policy is not what the next launch reads back, or a
  // garbage push switches a lookup off instead of falling back to the default.
  it('normalises, persists and reloads; garbage means the defaults', () => {
    expect(normalizeSenderIdentityPolicy({ logos: false })).toEqual({ logos: false, favicons: true, gravatar: false });
    expect(normalizeSenderIdentityPolicy('junk')).toEqual({ logos: true, favicons: true, gravatar: false });
    setSenderIdentityPolicy({ logos: false, favicons: false, gravatar: true });
    resetSenderIdentityPolicyCache();
    expect(getSenderIdentityPolicy()).toEqual({ logos: false, favicons: false, gravatar: true });
  });

  // Breaks if main sends contact-address hashes without an explicit opt-in.
  // Missing and malformed values must match the renderer's unticked box.
  it('keeps Gravatar off unless it is explicitly true', () => {
    expect(normalizeSenderIdentityPolicy(null).gravatar).toBe(false);
    expect(normalizeSenderIdentityPolicy({ logos: true, favicons: true }).gravatar).toBe(false);
    expect(normalizeSenderIdentityPolicy({ gravatar: 'yes' }).gravatar).toBe(false);
    expect(normalizeSenderIdentityPolicy({ gravatar: true }).gravatar).toBe(true);
  });

  // Breaks if main probes Gravatar before the first renderer push.
  it('reads the default, Gravatar off, when nothing was ever persisted', () => {
    expect(getSenderIdentityPolicy()).toEqual({ logos: true, favicons: true, gravatar: false });
  });

  // Breaks if a reader's saved "off" is lost across a restart and main asks
  // Gravatar before the renderer's first push lands.
  it('keeps a persisted Gravatar "off" across a restart', () => {
    setSenderIdentityPolicy({ logos: true, favicons: true, gravatar: false });
    resetSenderIdentityPolicyCache();
    expect(getSenderIdentityPolicy().gravatar).toBe(false);
  });

  // Breaks if an UNREADABLE persisted policy is treated like a missing one and
  // contact hashes go to Gravatar on a guess: unreadable is not "never set".
  // Logos and favicons keep their defaults, as before; the renderer's push
  // (at every boot) then restores the reader's real choice.
  it('keeps Gravatar off until the renderer pushes, when the persisted policy cannot be read', () => {
    h.blobs.set('sender-identity-policy', Buffer.from('{not json', 'utf8'));
    expect(getSenderIdentityPolicy()).toEqual({ logos: true, favicons: true, gravatar: false });

    setSenderIdentityPolicy({ logos: true, favicons: true, gravatar: true });
    expect(getSenderIdentityPolicy().gravatar).toBe(true);
  });
});

describe('SenderIdentityService.getForAddress', () => {
  it('answers a first ask from an empty cache as pending, and queues both lookups once', async () => {
    const { svc, lookupBimi, discoverFavicon, onUpdated } = harness();
    const first = svc.getForAddress('a@brand.example', 'data:photo');
    expect(first).toMatchObject({ domain: 'brand.example', bimi: null, favicon: null, contactPhoto: 'data:photo', pending: true });

    await svc.refresh('brand.example'); // joins the queued lookup
    expect(lookupBimi).toHaveBeenCalledTimes(1);
    expect(discoverFavicon).toHaveBeenCalledTimes(1);
    expect(onUpdated).toHaveBeenCalledWith('brand.example');

    const second = svc.getForAddress('a@brand.example');
    expect(second).toMatchObject({ pending: false, bimi: { status: 'none' }, favicon: found().dataUri, faviconStatus: 'found' });
    expect(lookupBimi).toHaveBeenCalledTimes(1); // served from cache
  });

  it('returns nothing to look up for an address without a domain', () => {
    const { svc, lookupBimi } = harness();
    expect(svc.getForAddress('not-an-address')).toMatchObject({ domain: null, bimi: null, favicon: null, pending: false });
    expect(lookupBimi).not.toHaveBeenCalled();
  });

  // THE hot-loop guard: a failed lookup is a recorded answer with a short
  // life, not a hole the next render falls into again.
  it('records a thrown lookup as an error and retries it only after the short TTL', async () => {
    const { svc, store, lookupBimi, advance } = harness();
    lookupBimi.mockRejectedValueOnce(new Error('queryTxt SERVFAIL SENTINEL.example'));
    svc.getForAddress('a@brand.example');
    await svc.refresh('brand.example');
    // Changed deliberately (1.5.5, CASA 6.2.1): a fixed sentence, never the error's text.
    expect(store.get('brand.example')).toMatchObject({ bimiStatus: 'error', bimiDetail: 'The lookup failed. It is tried again later, or use the refresh button to try now.' });

    advance(30 * 60);
    expect(svc.getForAddress('a@brand.example').pending).toBe(false);
    expect(lookupBimi).toHaveBeenCalledTimes(1);

    advance(31 * 60);
    lookupBimi.mockResolvedValueOnce(verified());
    expect(svc.getForAddress('a@brand.example').pending).toBe(true);
    await svc.refresh('brand.example');
    expect(store.get('brand.example')?.bimiStatus).toBe('verified');
  });

  // Off means off: no fetch, and nothing already cached is shown either.
  it('under a policy that turns a feature off, neither fetches nor shows it', async () => {
    const { svc, store, lookupBimi, discoverFavicon } = harness({ policy: { logos: false, favicons: false, gravatar: false } });
    store.upsertBimi('brand.example', verified(), T0);
    store.upsertFavicon('brand.example', found(), T0);
    const id = svc.getForAddress('a@brand.example');
    expect(id).toMatchObject({ bimi: null, favicon: null, faviconStatus: null, pending: false });
    expect(lookupBimi).not.toHaveBeenCalled();
    expect(discoverFavicon).not.toHaveBeenCalled();
  });

  it('refreshes only the half that is stale', async () => {
    const { svc, store, lookupBimi, discoverFavicon } = harness();
    store.upsertBimi('brand.example', verified(), T0);
    svc.getForAddress('a@brand.example');
    await svc.refresh('brand.example');
    expect(lookupBimi).not.toHaveBeenCalled();
    expect(discoverFavicon).toHaveBeenCalledTimes(1);
  });
});

describe('SenderIdentityService.refresh', () => {
  it('is single-flight per domain: concurrent asks share one lookup', async () => {
    const { svc, lookupBimi, onUpdated } = harness();
    svc.getForAddress('a@brand.example');
    svc.getForAddress('b@brand.example');
    const p = svc.refresh('brand.example');
    await Promise.all([p, svc.refresh('brand.example')]);
    expect(lookupBimi).toHaveBeenCalledTimes(1);
    expect(onUpdated).toHaveBeenCalledTimes(1);
  });

  it('bounds how many domains resolve at once', async () => {
    const { svc, lookupBimi } = harness({ maxConcurrent: 1 });
    const gates = new Map<string, () => void>();
    lookupBimi.mockImplementation((d: string) => new Promise<BimiLookup>((resolve) => { gates.set(d, () => resolve(none())); }));
    const p1 = svc.refresh('a.example', { bimi: true });
    const p2 = svc.refresh('b.example', { bimi: true });
    await new Promise((r) => setTimeout(r, 0));
    expect([...gates.keys()]).toEqual(['a.example']); // b waits for a slot
    gates.get('a.example')!();
    await p1;
    await new Promise((r) => setTimeout(r, 0));
    expect(gates.has('b.example')).toBe(true);
    gates.get('b.example')!();
    await p2;
    expect(svc.inFlightCount).toBe(0);
  });

  // Breaks: the REAL library's failure text (a resolver quoting the sender's
  // domain, a certificate parser quoting the file) reaches the window: the
  // answer about an address, the Security page's list, or the log.
  it('shows none of the library\'s own caught text for a failed resolver or a broken certificate', async () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const { svc, store, lookupBimi } = harness();
      lookupBimi.mockImplementationOnce((domain) => realLookupBimi(domain, { ...vmcLookupOptions(), query: async () => { throw new Error(`queryTxt ESERVFAIL _dmarc.SENTINEL.${domain}`); } }));
      await svc.refresh('down.example', { bimi: true });
      lookupBimi.mockImplementationOnce((domain) => realLookupBimi(domain, {
        ...vmcLookupOptions(),
        fetch: (async (url: string) => {
          const answer = await vmcBrandFetch(url);
          return url.endsWith('.pem') ? new Response('-----BEGIN CERTIFICATE-----\nU0VOVElORUw=\n-----END CERTIFICATE-----\n') : answer;
        }) as never,
      }));
      await svc.refresh(VMC_DOMAIN, { bimi: true });

      expect(svc.getForAddress('a@down.example').bimi).toMatchObject({ status: 'error', detail: 'The lookup failed. It is tried again later, or use the refresh button to try now.' });
      expect(svc.getForAddress(`a@${VMC_DOMAIN}`).bimi).toMatchObject({ status: 'logo', detail: 'Certificate not verified: The certificate could not be read or checked' });
      expect(JSON.stringify([store.list(), logs.lines])).not.toContain('SENTINEL');
    } finally { logs.stop(); }
  });

  // Breaks: the service puts a caught error's text into what it saves again.
  // The store cleans it too, so only what it is HANDED shows this.
  it('hands the store no caught text, for a logo or a favicon', async () => {
    const { svc, store, lookupBimi, discoverFavicon } = harness();
    const saved = [vi.spyOn(store, 'upsertBimi'), vi.spyOn(store, 'upsertFavicon')];
    lookupBimi.mockRejectedValueOnce(new Error('queryTxt SERVFAIL SENTINEL.example'));
    discoverFavicon.mockRejectedValueOnce(new Error('connect ECONNREFUSED SENTINEL.example'));
    await svc.refresh('brand.example', { bimi: true, favicon: true });
    const handed = saved.map((spy) => spy.mock.calls.map((call) => call[1]));
    expect(handed).toMatchObject([[{ status: 'error' }], [{ status: 'error' }]]);
    expect(JSON.stringify(handed)).not.toContain('SENTINEL');
  });

  it('records a thrown favicon discovery as an error too', async () => {
    const { svc, store, discoverFavicon } = harness();
    discoverFavicon.mockRejectedValueOnce(new Error('ECONNRESET'));
    await svc.refresh('brand.example', { favicon: true });
    expect(store.get('brand.example')).toMatchObject({ faviconStatus: 'error', faviconDetail: 'The domain could not be reached' }); // changed deliberately (1.5.5, CASA 6.2.1)
  });

  // Breaks if a caller other than getForAddress (the scheduler, the
  // Security page) can start a lookup for an IP literal. refresh is the one
  // door every lookup passes through.
  it('turns away a domain that is not one, whoever asks', async () => {
    const { svc, lookupBimi, discoverFavicon, onUpdated } = harness();
    await svc.refresh('10.0.0.5');
    await svc.refresh('[::1]');
    await svc.refresh('brand.example:8443');
    expect(lookupBimi).not.toHaveBeenCalled();
    expect(discoverFavicon).not.toHaveBeenCalled();
    expect(onUpdated).not.toHaveBeenCalled();
  });

  it('survives an onUpdated listener that throws (a renderer that is gone)', async () => {
    const { svc, onUpdated } = harness();
    onUpdated.mockImplementation(() => { throw new Error('window destroyed'); });
    await expect(svc.refresh('brand.example')).resolves.toBeUndefined();
  });
});

describe('SenderIdentityService.refreshStale', () => {
  it('refreshes only stale domains, up to the limit, and nothing with both features off', async () => {
    const { svc, store, lookupBimi } = harness();
    store.upsertBimi('fresh.example', verified(), T0);
    store.upsertFavicon('fresh.example', found(), T0);
    const n = await svc.refreshStale(['fresh.example', 'a.example', 'b.example', 'c.example'], 2);
    expect(n).toBe(2);
    expect(lookupBimi.mock.calls.map((c) => c[0])).toEqual(['a.example', 'b.example']);

    const off = harness({ policy: { logos: false, favicons: false, gravatar: false } });
    expect(await off.svc.refreshStale(['a.example'], 5)).toBe(0);
  });
});

describe('SenderIdentityService.refreshAllowed (the Security page’s Refresh)', () => {
  // Breaks if "Refresh" stops re-running a lookup that is still fresh. The
  // button would then do nothing.
  it('re-runs every lookup the policy allows, fresh or not', async () => {
    const { svc, store, lookupBimi, discoverFavicon } = harness();
    store.upsertBimi('brand.example', verified(), T0);
    store.upsertFavicon('brand.example', found(), T0);
    await svc.refreshAllowed('brand.example');
    expect(lookupBimi).toHaveBeenCalledWith('brand.example');
    expect(discoverFavicon).toHaveBeenCalledWith('brand.example');
  });

  // Breaks if a forced refresh fetches a favicon the reader switched off.
  // The old IPC forced both lookups whatever the settings said (CASA L-6).
  it('fetches no favicon when favicons are off, and nothing when both are off', async () => {
    const logosOnly = harness({ policy: { logos: true, favicons: false, gravatar: false } });
    await logosOnly.svc.refreshAllowed('brand.example');
    expect(logosOnly.lookupBimi).toHaveBeenCalledTimes(1);
    expect(logosOnly.discoverFavicon).not.toHaveBeenCalled();

    const faviconsOnly = harness({ policy: { logos: false, favicons: true, gravatar: false } });
    await faviconsOnly.svc.refreshAllowed('brand.example');
    expect(faviconsOnly.lookupBimi).not.toHaveBeenCalled();
    expect(faviconsOnly.discoverFavicon).toHaveBeenCalledTimes(1);

    const off = harness({ policy: { logos: false, favicons: false, gravatar: false } });
    await off.svc.refreshAllowed('brand.example');
    expect(off.lookupBimi).not.toHaveBeenCalled();
    expect(off.discoverFavicon).not.toHaveBeenCalled();
    expect(off.onUpdated).not.toHaveBeenCalled();
  });
});

describe('SenderIdentityService.refreshStale skips non-domains', () => {
  // Breaks if a sender_stats row whose domain is an IP literal is refreshed
  // by the background tick, or if it uses up one of the tick's slots.
  it('neither looks up nor counts a domain that is not one', async () => {
    const { svc, lookupBimi } = harness();
    const n = await svc.refreshStale(['10.0.0.5', '[::1]', 'a.example', 'b.example'], 2);
    expect(n).toBe(2);
    expect(lookupBimi.mock.calls.map((c) => c[0])).toEqual(['a.example', 'b.example']);
  });
});

describe('identityFromRow', () => {
  it('shapes a row for the renderer and hides the halves the policy turned off', () => {
    const store = new DomainIdentityStore(new Database(':memory:'));
    store.upsertBimi('brand.example', verified(), T0);
    store.upsertFavicon('brand.example', found(), T0);
    const row = store.get('brand.example');
    const all = identityFromRow('a@brand.example', 'brand.example', row, { logos: true, favicons: true, gravatar: false }, null, false);
    expect(all.bimi).toMatchObject({ status: 'verified', organization: 'Example Inc', issuer: 'Test Root', logo: verified().logo, dmarcPolicy: 'reject', expires: T0 + 86_400 });
    expect(all.favicon).toBe(found().dataUri);
    const logosOnly = identityFromRow('a@brand.example', 'brand.example', row, { logos: true, favicons: false, gravatar: false }, 'data:photo', true);
    expect(logosOnly).toMatchObject({ favicon: null, faviconStatus: null, contactPhoto: 'data:photo', pending: true });
    expect(logosOnly.bimi?.status).toBe('verified');
  });
});

describe('senderIdentityTick', () => {
  it('gathers the most recent sender domains from every account and refreshes the stale ones', async () => {
    const { svc, lookupBimi } = harness();
    h.runtimes = [
      ['acct-1', { storage: { getRecentSenderDomains: async () => ['a.example', 'b.example'] }, syncEngine: null, smtpClient: null }],
      ['acct-2', { storage: { getRecentSenderDomains: async () => ['b.example', 'c.example'] }, syncEngine: null, smtpClient: null }],
      ['acct-3', { storage: { getRecentSenderDomains: async () => { throw new Error('db locked'); } }, syncEngine: null, smtpClient: null }],
    ];
    expect(await senderIdentityTick(svc)).toBe(3);
    expect(lookupBimi.mock.calls.map((c) => c[0]).sort()).toEqual(['a.example', 'b.example', 'c.example']);
  });

  it('does nothing when both features are off', async () => {
    setSenderIdentityPolicy({ logos: false, favicons: false });
    const { svc, lookupBimi } = harness();
    h.runtimes = [['acct-1', { storage: { getRecentSenderDomains: async () => ['a.example'] }, syncEngine: null, smtpClient: null }]];
    expect(await senderIdentityTick(svc)).toBe(0);
    expect(lookupBimi).not.toHaveBeenCalled();
  });
});

/**
 * The domains are the user's correspondents: a line per verified domain (with
 * the certificate's organization) told app.log which bank, shop or service
 * writes to the user. The tick's count line stays; nothing names a domain.
 */
describe('sender identity — what reaches the log', () => {
  let logs: CapturedLogs;
  beforeEach(() => { logs = captureLogs({ setLogSink, setLogLevel, getLogLevel }); });
  afterEach(() => { logs.stop(); });

  // Breaks: '[SenderIdentity] <domain>: BIMI verified (<organization>)' is
  // written for each sender domain, across every account's senders.
  it('logs a tick across accounts as a count, naming no domain or organization', async () => {
    const { svc, lookupBimi } = harness();
    lookupBimi.mockImplementation(async (domain: string) => ({
      ...verified(), organization: `SENTINEL Org of ${domain}`, recordDomain: domain,
    }));
    h.runtimes = [
      ['acct-1', { storage: { getRecentSenderDomains: async () => ['sentinel-bank.example'] }, syncEngine: null, smtpClient: null }],
      ['acct-2', { storage: { getRecentSenderDomains: async () => ['sentinel-shop.example'] }, syncEngine: null, smtpClient: null }],
    ];

    expect(await senderIdentityTick(svc)).toBe(2);
    // The lookups ran and were cached as verified, as before.
    expect(svc.getForAddress('a@sentinel-bank.example')).toMatchObject({ pending: false, bimi: { status: 'verified' } });

    expect(logs.containing('sentinel-')).toEqual([]);
    expect(logs.containing('SENTINEL')).toEqual([]);
    expect(logs.containing('[SenderIdentity] refreshed 2 domain(s)')).toHaveLength(1);
  });

  // Breaks: a logo-only answer (status 'logo') still gets a per-domain line.
  it('logs nothing per domain for a logo-only answer either', async () => {
    const { svc, lookupBimi } = harness();
    lookupBimi.mockResolvedValue({ ...verified(), status: 'logo', organization: 'SENTINEL Org' });

    await svc.refresh('sentinel-brand.example', { bimi: true });

    expect(logs.containing('sentinel-')).toEqual([]);
    expect(logs.containing('SENTINEL')).toEqual([]);
  });

  // Breaks: '[SenderIdentity] could not list sender domains: <message>' and
  // 'tick failed: <message>' wrote the error text, which names a sender's host
  // (a refused destination's message does) — now the failure's kind only.
  it('logs a failed account and a failed tick by their kind, naming no host', async () => {
    const { svc } = harness();
    const refused = Object.assign(new Error('refused https://sentinel-host.example:8443/logo.svg (not a public address)'), { code: 'EREFUSED' });
    h.runtimes = [
      ['acct-1', { storage: { getRecentSenderDomains: async () => { throw refused; } }, syncEngine: null, smtpClient: null }],
    ];
    vi.spyOn(svc, 'refreshStale').mockRejectedValueOnce(new Error('lookup of sentinel-shop.example failed'));

    expect(await senderIdentityTick(svc)).toBe(0);

    expect(logs.containing('sentinel-')).toEqual([]);
    expect(logs.containing('[SenderIdentity] could not list sender domains: EREFUSED')).toHaveLength(1);
    expect(logs.containing('[SenderIdentity] tick failed: Error')).toHaveLength(1);
  });

  // Breaks: a policy that could not be saved logged the store's error text.
  it('logs an unsaved policy by the failure kind only', () => {
    h.setBlobError = new Error('SQLITE_FULL: database or disk is full writing sentinel-key');
    try {
      setSenderIdentityPolicy({ logos: true, favicons: false, gravatar: false });
    } finally {
      h.setBlobError = null;
    }
    expect(logs.containing('sentinel-')).toEqual([]);
    expect(logs.containing('[SenderIdentity] policy not persisted: Error')).toHaveLength(1);
  });
});

/**
 * The verified tick end to end in the main process: the REAL lookup (core,
 * then mailguard, then @peculiar/x509) over core's throwaway certificate
 * fixture, cached by the real store and shaped for the renderer, which draws
 * the tick from `bimi.status === 'verified'` on mail that passed DMARC.
 *
 * REGRESSION (shipped 2026-09-21, found 2026-11-03): with the certificate
 * library not installed, this same lookup answers "logo" with "Certificate not
 * verified: … needs the optional peer dependency", and no sender gets the tick.
 */
describe('the verified tick on a real certificate', () => {
  it('caches a certificate that chains to a pinned root as verified', async () => {
    const { svc, lookupBimi } = harness();
    lookupBimi.mockImplementation((domain) => realLookupBimi(domain, vmcLookupOptions()));

    svc.getForAddress(`news@${VMC_DOMAIN}`);
    await svc.refresh(VMC_DOMAIN);

    expect(svc.getForAddress(`news@${VMC_DOMAIN}`)).toMatchObject({
      pending: false,
      bimi: { status: 'verified', organization: VMC_VERIFIED.organization, issuer: VMC_VERIFIED.issuer, dmarcPolicy: 'reject' },
    });
  });
});

/**
 * A build that cannot verify certificates must say so where someone looks:
 * the lookup itself turns the failure into an ordinary "logo" answer.
 */
describe('reportVmcVerifier', () => {
  let records: Array<{ level: LogLevel; name: string; message: string }>;
  beforeEach(() => {
    records = [];
    h.probe.mockClear();
    setLogSink((level, name, message) => { records.push({ level, name, message }); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { setLogSink(null); });
  const errors = () => records.filter((r) => r.level === 'error');

  // A healthy build must not cry wolf at every launch.
  it('stays quiet when the verifier is available', async () => {
    expect(await reportVmcVerifier(async () => null)).toBe(true);
    expect(errors()).toEqual([]);
  });

  // THE regression's symptom, reported: six weeks of no ticks and no log line.
  it('logs one error naming why when the verifier is missing', async () => {
    const reason = "Verifying a BIMI certificate needs the optional peer dependency '@peculiar/x509', which is not installed.";
    expect(await reportVmcVerifier(async () => reason)).toBe(false);
    expect(errors()).toEqual([{ level: 'error', name: 'sender-identity', message: expect.stringContaining(reason) }]);
    expect(errors()[0].message).toContain('no sender gets the verified tick');
  });

  // Called with `void` at startup: a probe that throws must become the report,
  // never an unhandled rejection.
  it('reports a probe that throws instead of rejecting', async () => {
    expect(await reportVmcVerifier(async () => { throw new Error('probe broke'); })).toBe(false);
    expect(errors()[0]?.message).toContain('probe broke');
  });

  // The wiring: without it the report exists and nothing ever calls it.
  it('runs once when the scheduler starts', async () => {
    h.probe.mockResolvedValueOnce('asn1js is not installed');
    try {
      startSenderIdentityScheduler();
      startSenderIdentityScheduler(); // already running: no second check
      await vi.waitFor(() => expect(errors()).toHaveLength(1));
      expect(errors()[0].message).toContain('asn1js is not installed');
      expect(h.probe).toHaveBeenCalledTimes(1);
    } finally {
      stopSenderIdentityScheduler();
    }
  });
});
