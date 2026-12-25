import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../../electron/services/core-db', () => ({
  getCoreDb: () => { throw new Error('the core DB is not opened in tests'); },
}));

import {
  BIMI_ERROR_TTL_S,
  BIMI_TTL_S,
  DomainIdentityStore,
  FAVICON_ERROR_TTL_S,
  FAVICON_TTL_S,
  bimiIsStale,
  faviconIsStale,
} from '../../../../electron/services/domain-identity-store';

/**
 * The per-domain identity cache.
 *
 * What this protects: the avatar and the verified tick are drawn from these
 * rows, and the resolver decides from them whether to touch the network. A
 * BIMI write that wiped the favicon (or the reverse) would flicker avatars
 * every refresh; a staleness rule that never expired an error would hide a
 * brand's real logo behind one bad DNS moment for a week.
 */
const T0 = 1_760_000_000;
const verified = {
  status: 'verified' as const, logo: 'data:image/svg+xml;base64,AAAA', organization: 'Example Inc', issuer: 'Test Root',
  certificateExpires: T0 + 86_400, dmarcPolicy: 'reject' as const, recordDomain: 'brand.example', detail: 'ok',
};
const favicon = { status: 'found' as const, dataUri: 'data:image/png;base64,BBBB', source: 'root' as const, detail: 'brand.example/favicon.ico' };
const store = () => new DomainIdentityStore(new Database(':memory:'));

describe('DomainIdentityStore', () => {
  it('round-trips a BIMI answer and leaves the favicon half alone', () => {
    const s = store();
    s.upsertFavicon('brand.example', favicon, T0 - 10);
    s.upsertBimi('brand.example', verified, T0);
    expect(s.get('brand.example')).toMatchObject({
      domain: 'brand.example', bimiStatus: 'verified', bimiLogo: verified.logo, bimiOrganization: 'Example Inc',
      bimiIssuer: 'Test Root', bimiExpires: T0 + 86_400, dmarcPolicy: 'reject', bimiRecordDomain: 'brand.example',
      bimiCheckedAt: T0, favicon: favicon.dataUri, faviconStatus: 'found', faviconCheckedAt: T0 - 10, updatedAt: T0,
    });
  });

  it('round-trips a favicon answer and leaves the BIMI half alone', () => {
    const s = store();
    s.upsertBimi('brand.example', verified, T0);
    s.upsertFavicon('brand.example', { status: 'none', dataUri: null, source: null, detail: 'nothing' }, T0 + 5);
    expect(s.get('brand.example')).toMatchObject({ bimiStatus: 'verified', favicon: null, faviconStatus: 'none', faviconDetail: 'nothing', updatedAt: T0 + 5 });
  });

  // The key the renderer asks with comes from an address; case must not split it.
  it('normalises the domain key', () => {
    const s = store();
    s.upsertBimi(' Brand.Example ', verified, T0);
    expect(s.get('BRAND.EXAMPLE')?.domain).toBe('brand.example');
    expect(s.get('other.example')).toBeNull();
  });

  it('getMany returns only known domains, keyed lower-case', () => {
    const s = store();
    s.upsertBimi('a.example', verified, T0);
    const m = s.getMany(['A.example', 'b.example']);
    expect([...m.keys()]).toEqual(['a.example']);
    expect(s.getMany([]).size).toBe(0);
  });

  it('lists newest first and honours the limit', () => {
    const s = store();
    s.upsertBimi('old.example', verified, T0);
    s.upsertBimi('new.example', verified, T0 + 100);
    s.upsertBimi('mid.example', verified, T0 + 50);
    expect(s.list(2).map((r) => r.domain)).toEqual(['new.example', 'mid.example']);
  });

  it('forget drops the row so the next ask starts from nothing', () => {
    const s = store();
    s.upsertBimi('brand.example', verified, T0);
    s.forget('Brand.Example');
    expect(s.get('brand.example')).toBeNull();
  });
});

describe('staleness', () => {
  const row = (over: Record<string, unknown>) => ({
    domain: 'x', bimiStatus: null, bimiLogo: null, bimiOrganization: null, bimiIssuer: null, bimiExpires: null, bimiDetail: null,
    bimiRecordDomain: null, dmarcPolicy: null, bimiCheckedAt: null, favicon: null, faviconStatus: null, faviconDetail: null,
    faviconCheckedAt: null, updatedAt: T0, ...over,
  }) as Parameters<typeof bimiIsStale>[0];

  // Never checked is stale; so is a row with a timestamp but no status (a half write).
  it('treats a missing row, or an unstamped half, as stale', () => {
    expect(bimiIsStale(null, T0)).toBe(true);
    expect(bimiIsStale(row({ bimiCheckedAt: T0 }), T0)).toBe(true);
    expect(faviconIsStale(row({ faviconCheckedAt: T0 }), T0)).toBe(true);
  });

  it('holds a real answer for its TTL', () => {
    expect(bimiIsStale(row({ bimiStatus: 'none', bimiCheckedAt: T0 }), T0 + BIMI_TTL_S - 1)).toBe(false);
    expect(bimiIsStale(row({ bimiStatus: 'none', bimiCheckedAt: T0 }), T0 + BIMI_TTL_S + 1)).toBe(true);
    expect(faviconIsStale(row({ faviconStatus: 'found', faviconCheckedAt: T0 }), T0 + FAVICON_TTL_S - 1)).toBe(false);
    expect(faviconIsStale(row({ faviconStatus: 'found', faviconCheckedAt: T0 }), T0 + FAVICON_TTL_S + 1)).toBe(true);
  });

  // THE rule that keeps one bad DNS moment from hiding a logo for a week.
  it('retries an error after its short TTL', () => {
    expect(bimiIsStale(row({ bimiStatus: 'error', bimiCheckedAt: T0 }), T0 + BIMI_ERROR_TTL_S - 1)).toBe(false);
    expect(bimiIsStale(row({ bimiStatus: 'error', bimiCheckedAt: T0 }), T0 + BIMI_ERROR_TTL_S + 1)).toBe(true);
    expect(faviconIsStale(row({ faviconStatus: 'error', faviconCheckedAt: T0 }), T0 + FAVICON_ERROR_TTL_S + 1)).toBe(true);
  });

  /**
   * REGRESSION: builds from 2026-09-21 could not load the certificate library
   * and cached every brand with a certificate as an ordinary week-long "logo".
   * After the fix those rows must be re-checked within the hour, or the tick
   * stays off for up to a week. Both shapes the old builds wrote: the packaged
   * app (vite's stand-in module) and a dev run (Node's resolver).
   */
  it('keeps an answer recorded without the certificate library only as long as an error', () => {
    const missing = [
      "Certificate not verified: Verifying a BIMI certificate needs the optional peer dependency '@peculiar/x509', which is not installed. Add it (npm install @peculiar/x509) to enable Verified Mark Certificate checks; the logo lookup, the SVG check and the favicon lookup all work without it. (Could not resolve \"reflect-metadata\" imported by \"@sarv-in/mailguard\". Is it installed?)",
      "Certificate not verified: Verifying a BIMI certificate needs the optional peer dependency '@peculiar/x509', which is not installed. Add it (npm install @peculiar/x509) to enable Verified Mark Certificate checks; the logo lookup, the SVG check and the favicon lookup all work without it. (Cannot find package 'reflect-metadata' imported from /app/node_modules/@sarv-in/mailguard/dist/chunk-K5CZSXLG.js)",
    ];
    for (const bimiDetail of missing) {
      const unverifiable = row({ bimiStatus: 'logo', bimiDetail, bimiCheckedAt: T0 });
      expect(bimiIsStale(unverifiable, T0 + BIMI_ERROR_TTL_S - 1)).toBe(false);
      expect(bimiIsStale(unverifiable, T0 + BIMI_ERROR_TTL_S + 1)).toBe(true);
    }
  });

  // A certificate that was checked and failed is a real answer about the
  // brand: re-checking it hourly would hammer its server for nothing.
  it('keeps a certificate that was checked and refused for the full TTL', () => {
    const refused = row({
      bimiStatus: 'logo',
      bimiDetail: 'Certificate not verified: The logo the domain serves is not the one the certificate was issued for',
      bimiCheckedAt: T0,
    });
    expect(bimiIsStale(refused, T0 + BIMI_ERROR_TTL_S + 1)).toBe(false);
    expect(bimiIsStale(refused, T0 + BIMI_TTL_S + 1)).toBe(true);
  });
});

/**
 * CASA 6.2.1: the brand-lookup details are shown on Security -> Sender identity.
 * The library puts a caught error's text and names from the certificate in them.
 */
describe('what a stored lookup detail may say', () => {
  const SENTINEL = 'SENTINEL-mail.private.example';
  const NOT_VERIFIED = 'Certificate not verified: ';
  const CASES: ReadonlyArray<readonly [status: 'error' | 'logo', library: string, shown: string]> = [
    ['error', `Lookup failed: queryTxt ETIMEOUT _dmarc.${SENTINEL}`, 'The lookup failed. It is tried again later, or use the refresh button to try now.'],
    ['logo', `${NOT_VERIFIED}The certificate file could not be parsed: ${SENTINEL}`, `${NOT_VERIFIED}The certificate could not be read or checked`],
    ['logo', `${NOT_VERIFIED}The certificate chain could not be built: ${SENTINEL}`, `${NOT_VERIFIED}The certificate could not be read or checked`],
    ['logo', `${NOT_VERIFIED}${SENTINEL}`, `${NOT_VERIFIED}The certificate could not be read or checked`],
    ['logo', `${NOT_VERIFIED}The certificate covers ${SENTINEL}, not x.example`, `${NOT_VERIFIED}The certificate was issued for other domains`],
    ['logo', `${NOT_VERIFIED}The chain stops at "${SENTINEL}" without reaching a root`, `${NOT_VERIFIED}The certificate does not lead to a recognised authority`],
    ['logo', `${NOT_VERIFIED}The chain ends at "${SENTINEL}", which is not a recognised Mark Verifying Authority`, `${NOT_VERIFIED}The certificate does not lead to a recognised authority`],
    ['logo', `${NOT_VERIFIED}An issuing certificate ("${SENTINEL}") is outside its validity period`, `${NOT_VERIFIED}An issuing certificate is outside its validity period`],
  ];
  /** A store whose row was written by an older build: the library's text, untouched. */
  const oldRow = (status: string, bimiDetail: string | null, faviconStatus = 'none', faviconDetail: string | null = null) => {
    const db = new Database(':memory:');
    const s = new DomainIdentityStore(db);
    db.prepare(`INSERT INTO domain_identity (domain, bimi_status, bimi_detail, bimi_checked_at, favicon_status, favicon_detail, favicon_checked_at, updated_at)
      VALUES ('brand.example', ?, ?, ?, ?, ?, ?, ?)`).run(status, bimiDetail, T0, faviconStatus, faviconDetail, T0, T0);
    return s;
  };
  const bimi = (status: 'error' | 'logo', detail: string) => ({ ...verified, status, detail });

  // Breaks: a resolver's text (it names the sender's domain) or a name from the
  // sender's certificate is stored and shown again, or a stored sentence of ours
  // turns into another one on the next read.
  it.each(CASES)('stores and shows a fixed sentence for a new %s answer: %s', (status, library, shown) => {
    const db = new Database(':memory:');
    const s = new DomainIdentityStore(db);
    s.upsertBimi('brand.example', bimi(status, library), T0);
    expect((db.prepare('SELECT bimi_detail FROM domain_identity').get() as { bimi_detail: string }).bimi_detail).toBe(shown);
    expect(s.get('brand.example')?.bimiDetail).toBe(shown);
  });

  // Breaks: a row an older build stored still shows the error text after the
  // update, on any of the three ways a row is read.
  it.each(CASES)('cleans an older build\'s %s row when it is read: %s', (status, library, shown) => {
    const s = oldRow(status, library);
    expect(s.get('brand.example')?.bimiDetail).toBe(shown);
    expect(s.getMany(['brand.example']).get('brand.example')?.bimiDetail).toBe(shown);
    expect(s.list()[0]?.bimiDetail).toBe(shown);
  });

  // Breaks: the tooltip no longer says why a brand has no tick, though the
  // library's reason was a fixed sentence that tells no secret.
  it.each([
    'The domain publishes no BIMI record',
    "BIMI requires an enforcing DMARC policy; the domain's is p=none",
    `${NOT_VERIFIED}The certificate file contains no certificate`,
    `${NOT_VERIFIED}The certificate is not a Verified Mark Certificate (no BIMI key usage)`,
    `${NOT_VERIFIED}The certificate is not valid until 2027-01-31`,
    `${NOT_VERIFIED}The certificate expired on 2026-01-31`,
    `${NOT_VERIFIED}The certificate names no domain`,
    `${NOT_VERIFIED}The certificate carries no logotype extension`,
    `${NOT_VERIFIED}The logo the domain serves is not the one the certificate was issued for`,
  ])('keeps the library\'s own sentence: %s', (detail) => {
    const s = store();
    s.upsertBimi('brand.example', bimi('logo', detail), T0);
    expect(s.get('brand.example')?.bimiDetail).toBe(detail);
    expect(oldRow('logo', detail).get('brand.example')?.bimiDetail).toBe(detail);
  });

  // Breaks: the sentence for a build without the certificate library loses the
  // words the staleness rule looks for (this build's, 1.5.4's and later ones'),
  // so every brand's tick stays off for a week after an update.
  it('says the certificate library is missing without its error text, and still re-checks within the hour', () => {
    const s = store();
    s.upsertBimi('brand.example', bimi('logo', `${NOT_VERIFIED}Verifying a BIMI certificate needs the optional peer dependency 'asn1js', which is not installed. (Cannot find package 'asn1js' imported from /Users/${SENTINEL}/x.js)`), T0);
    const row = s.get('brand.example')!;
    expect(row.bimiDetail).toBe(`${NOT_VERIFIED}The check needs the optional peer dependency, which this build lacks`);
    expect(bimiIsStale(row, T0 + BIMI_ERROR_TTL_S + 1)).toBe(true);
  });

  // Breaks: a failed favicon fetch shows the network error's text, new or stored.
  it('gives a failed favicon fetch one sentence, and leaves an empty detail empty', () => {
    const s = store();
    s.upsertFavicon('brand.example', { status: 'error', dataUri: null, source: null, detail: `Fetch failed: connect ECONNREFUSED ${SENTINEL}` }, T0);
    expect(s.get('brand.example')?.faviconDetail).toBe('The domain could not be reached');
    const old = oldRow('logo', null, 'error', `Fetch failed: ${SENTINEL}`).get('brand.example')!;
    expect(old.faviconDetail).toBe('The domain could not be reached');
    expect(old.bimiDetail).toBeNull();
  });
});
