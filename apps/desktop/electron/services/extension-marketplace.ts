/**
 * Browsing and installing extensions from the GitHub-hosted registry.
 *
 * Marketplace packages are distributed through Sarv/SarvInbox-extensions;
 * the optional ClamAV extension's source is maintained in Inbox/extensions.
 * Registry packages are published to https://github.com/Sarv/SarvInbox-extensions, which
 * serves a `registry.json` index; each entry points at a `.tgz` attached to a
 * GitHub release and pins its SHA-256.
 *
 * An install is therefore five steps, in this order and no other:
 *
 *   1. fetch the index (HTTPS, GitHub hosts only, cached, fails open)
 *   2. download the archive, refusing anything over the declared size
 *   3. hash it and compare against the pinned digest — a mismatch aborts
 *   4. unpack into a staging folder and check the manifest agrees with the
 *      registry about its id and version
 *   5. hand the folder to the extension manager, which copies it in and
 *      activates it
 *
 * Nothing from the archive is executed before step 3 passes. The permission
 * prompt happens before any of it: the renderer shows the user what the
 * manifest asks for and passes back what they agreed to, and
 * `installFromRegistry` refuses if that no longer matches what the registry
 * says — which also catches a registry that changed between browsing and
 * clicking Install.
 *
 * Every rule about what is acceptable lives in `@sarvinbox/core`'s pure
 * `marketplace` module and is unit-tested there; this file is the I/O around
 * it.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import {
  MAX_DOWNLOAD_BYTES,
  buildCatalog,
  createLogger,
  errorDiagnostic,
  failureCause,
  isNewerCompatibleRelease,
  isTrustedRegistryUrl,
  lacksProgramFiles,
  mergeRegistries,
  mergeRegistryDetail,
  parseExtensionsConfig,
  parseRegistryDocument,
  registryMirrorUrl,
  resolveWithinDir,
  type CatalogItem,
  type ExtensionPermission,
  type ParsedExtensionsConfig,
  type ParsedRegistry,
  type RegistryDownload,
  type RegistryEntry,
} from '@sarvinbox/core';
import { app } from 'electron';
import * as tar from 'tar';

import { getExtensionManager } from '../shared';
import { publicErrorMessage } from '../utils/ipc-failure';
import { logPath } from '../utils/log-path';

import { readMeta, writeMeta } from './core-db';
import { isAllowedArchiveEntry, missingPanelPages } from './extension-archive-rules.mjs';
import { chromiumFetch } from './net-fetch';

const logger = createLogger('extension-marketplace');

/** How long a fetched registry is considered fresh. */
const REGISTRY_TTL_MS = 30 * 60 * 1000;

/** How long live GitHub stats are considered fresh. Unauthenticated API: 60/hour/IP. */
const STATS_TTL_MS = 6 * 60 * 60 * 1000;

const FETCH_TIMEOUT_MS = 20_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;

/** GitHub's maximum page size for the releases API. */
const RELEASES_PER_PAGE = 100;

/**
 * How many pages of releases the stats refresh will walk.
 *
 * Every extension VERSION is its own release tag (`otp-code-v1.0.0`), so a
 * registry of a few hundred extensions passes a hundred releases long before it
 * passes a hundred extensions. Asking for one page used to mean download counts
 * simply stopped refreshing past the newest hundred tags - not visibly, because
 * an extension with no fresh number keeps the one the registry document was
 * generated with, so the tab showed plausible, quietly frozen figures.
 *
 * Five pages is 500 releases against an unauthenticated budget of 60 requests
 * an hour per IP, refreshed at most every six hours. Past that the number is
 * stale rather than wrong, and the real fix is for the registry generator to
 * publish counts rather than for every client to recount them.
 */
const MAX_RELEASE_PAGES = 5;


export interface RegistryStatus {
  url: string;
  /** The repository the registry describes, for a "view on GitHub" link. */
  source: string | null;
  stars: number;
  generatedAt: string | null;
  ok: boolean;
  /** Present when this registry could not be refreshed on this pass. */
  error?: string;
  /** True when the entries came from the on-disk cache rather than the network. */
  fromCache: boolean;
}

export interface MarketplaceCatalog {
  items: CatalogItem[];
  registries: RegistryStatus[];
  fetchedAt: number;
}

/**
 * The install refusals the user must be told about, as stable codes on the
 * thrown error. The messages stay diagnostic (they name ids, versions and
 * digests the registry supplied, so they are for app.log and tests only);
 * `extensions:installFromRegistry` answers each code with a fixed sentence.
 */
export const INSTALL_REFUSAL = Object.freeze({
  /** The registry (or the archive) asks for other permissions than the ones the user approved. */
  PERMISSIONS_CHANGED: 'EXTENSION_PERMISSIONS_CHANGED',
  /** The archive is not the extension or version the registry listed. */
  ARCHIVE_MISMATCH: 'EXTENSION_ARCHIVE_MISMATCH',
  /** The archive's bytes do not match the published checksum. */
  CHECKSUM_MISMATCH: 'EXTENSION_CHECKSUM_MISMATCH',
  /** The archive does not hold a panel page its manifest names, where the app unpacks one from. */
  ARCHIVE_INCOMPLETE: 'EXTENSION_ARCHIVE_INCOMPLETE',
} as const);

/** An install refusal carrying its {@link INSTALL_REFUSAL} code. */
function installRefusal(code: (typeof INSTALL_REFUSAL)[keyof typeof INSTALL_REFUSAL], message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** What the Browse tab says about a registry it could not refresh (CASA 6.2.1: never the error's text). */
export const REGISTRY_REFRESH_FAILED = 'Could not refresh this registry. Showing the last copy Sarv Inbox saved.';

interface CachedRegistry {
  fetchedAt: number;
  document: unknown;
  /**
   * The `ETag` the server sent with this document, if it sent one.
   *
   * Replayed as `If-None-Match` on the next refresh so an unchanged registry
   * costs a 304 with no body instead of the whole index. At a thousand
   * extensions the index is megabytes, and it changes only when someone
   * publishes - so nearly every refresh is downloading bytes we already have.
   */
  etag?: string;
}

interface StatsCacheEntry {
  fetchedAt: number;
  stars: number;
  downloadsByExtension: Record<string, number>;
}

interface CacheFile {
  registries: Record<string, CachedRegistry>;
  stats: Record<string, StatsCacheEntry>;
}

let cache: CacheFile | null = null;
let config: ParsedExtensionsConfig | null = null;

function cachePath(): string {
  return path.join(app.getPath('userData'), 'extension-registry-cache.json');
}

function readCache(): CacheFile {
  if (cache) return cache;
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath(), 'utf-8')) as Partial<CacheFile>;
    cache = { registries: raw.registries ?? {}, stats: raw.stats ?? {} };
  } catch {
    // A missing or corrupt cache is not an error: it just means the next fetch
    // has nothing to fall back to.
    cache = { registries: {}, stats: {} };
  }
  return cache;
}

/**
 * The in-flight cache write, and whether another one is owed.
 *
 * The cache file grows with the registry - a thousand extensions is megabytes -
 * and it used to be written with `fs.writeFileSync` on the main thread, which
 * stalls every window for as long as the disk takes. Writes are now queued:
 * callers mark the cache dirty and return, one write runs at a time, and a
 * dirty flag set while a write is in flight schedules exactly one more (never a
 * queue of them, however many times the catalogue was refreshed meanwhile).
 */
let cacheWrite: Promise<void> = Promise.resolve();
let cacheDirty = false;

/**
 * Persist the cache, atomically.
 *
 * Written to a sibling `.tmp` and renamed over the target: a crash or a quit
 * mid-write then leaves the previous complete file rather than a truncated one
 * that `readCache` would throw away. `rename` is atomic on all three platforms -
 * libuv maps it to `MoveFileExW` with `MOVEFILE_REPLACE_EXISTING` on Windows, so
 * renaming over an existing file works there too.
 */
async function persistCache(): Promise<void> {
  while (cacheDirty) {
    cacheDirty = false;
    if (!cache) return;
    const target = cachePath();
    const temporary = `${target}.tmp`;
    try {
      await fsp.writeFile(temporary, JSON.stringify(cache), 'utf-8');
      await fsp.rename(temporary, target);
    } catch (error) {
      logger.warn('Could not persist the registry cache:', errorDiagnostic(error));
      // Best-effort: a leftover temp file would otherwise sit there forever.
      await fsp.rm(temporary, { force: true }).catch(() => undefined);
    }
  }
}

/** Mark the cache dirty; the write happens off the calling path. */
function writeCache(): void {
  if (!cache) return;
  cacheDirty = true;
  cacheWrite = cacheWrite.then(persistCache);
}

/**
 * Resolve once every queued cache write has landed.
 *
 * Only for tests and for shutdown: nothing in the app needs to wait for a cache
 * write, which is the entire point of queuing them.
 */
export function flushRegistryCache(): Promise<void> {
  return cacheWrite;
}

/**
 * The `apps/desktop` directory, wherever this code is running from.
 *
 * Regression: this used to be counted in `..` from `__dirname`, which is a
 * different depth in the two places it runs - `electron/services/` in source,
 * a flat `dist-electron/` after bundling - so the running app looked one level
 * too high and read neither the build config nor the seeded extensions. It
 * failed as defaults, silently: the Browse tab still worked, nothing was
 * preinstalled, and only the log said why. `app.getAppPath()` is the directory
 * of the package.json Electron was launched with, so it does not depend on how
 * many files deep the caller happens to be.
 */
function desktopAppDir(): string {
  const fromElectron = app?.getAppPath?.();
  return fromElectron || path.join(__dirname, '..');
}

/**
 * Where `extensions.config.json` lives.
 *
 * In dev it is read from the repository so editing it does not need a rebuild;
 * in a packaged build electron-builder copies it into Resources.
 */
function configPath(): string {
  // `process.resourcesPath` only exists in a packaged Electron process, so it is
  // guarded rather than assumed - `path.join(undefined, ...)` throws.
  if (process.resourcesPath) {
    const packaged = path.join(process.resourcesPath, 'extensions.config.json');
    if (fs.existsSync(packaged)) return packaged;
  }
  return path.join(desktopAppDir(), 'extensions.config.json');
}

/** The build's registry list and its default-installed extensions. */
export function getExtensionsConfig(): ParsedExtensionsConfig {
  if (config) return config;
  let raw: unknown = null;
  try {
    raw = JSON.parse(fs.readFileSync(configPath(), 'utf-8'));
  } catch (error) {
    logger.warn(`Could not read ${logPath(configPath())}; using defaults:`, errorDiagnostic(error));
  }
  config = parseExtensionsConfig(raw);
  for (const warning of config.warnings) logger.warn(`extensions.config.json: ${warning}`);
  return config;
}

async function fetchJson(url: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<unknown> {
  const response = await chromiumFetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return response.json();
}

/**
 * Ask the CDN mirror first, and fall back to the canonical URL when it fails.
 *
 * The canonical URL stays what everything else is keyed on - the cache entry,
 * the registry status row, the host allowlist check - so the mirror is only
 * ever where the bytes came from. A mirror that is down, blocked or rate-limited
 * costs one extra round trip; it can never cost the catalogue, which is the
 * whole reason the fallback is here rather than a second entry in `registries`
 * (that list is merged, not raced, so a mirror there would double the catalogue).
 *
 * Both hosts serve the same file, so an ETag minted by one and offered to the
 * other is simply not recognised and answered in full. A 304 from either is
 * still the truth - "what you have is current" - whichever one issued the tag.
 */
async function fetchMirrorFirst<T>(
  url: string,
  fetchFrom: (target: string) => Promise<T>
): Promise<T> {
  const mirror = registryMirrorUrl(url);
  if (!mirror) return fetchFrom(url);
  try {
    return await fetchFrom(mirror);
  } catch (error) {
    logger.warn(`Mirror ${mirror} failed (${failureCause(error)}); trying ${url}`);
    return fetchFrom(url);
  }
}

/**
 * Fetch a registry index, conditionally when we have seen it before.
 *
 * `If-None-Match` is only sent when there is a cached document to fall back on,
 * because a 304 with nothing cached is unusable - and the fetch spec says
 * supplying the header forces the request's cache mode to `no-store`, so the
 * 304 reaches us here rather than being turned back into a 200 from Chromium's
 * own HTTP cache. A registry that sends no `ETag` (or a proxy that strips it)
 * just keeps getting full responses, which is exactly the old behaviour.
 */
async function fetchRegistryDocument(
  url: string,
  etag: string | undefined
): Promise<{ document?: unknown; etag?: string; notModified: boolean }> {
  const response = await chromiumFetch(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: etag
      ? { accept: 'application/json', 'if-none-match': etag }
      : { accept: 'application/json' },
  });

  if (response.status === 304) {
    // Only ever requested with a cached document behind it, but a server that
    // answers 304 unasked must not be allowed to produce an empty catalogue:
    // throwing puts it through the same fail-open path as an offline fetch.
    if (!etag) throw new Error('304 Not Modified without a cached registry');
    return { notModified: true };
  }
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return {
    document: await response.json(),
    etag: response.headers?.get('etag') ?? undefined,
    notModified: false,
  };
}

/**
 * Every release of a repository, up to `MAX_RELEASE_PAGES` pages of them.
 *
 * Paged sequentially rather than in parallel: the unauthenticated API is
 * budgeted per IP, and most repositories end after one page, so firing five
 * requests to find that out would spend the budget to learn nothing. A page
 * shorter than the page size is the last one.
 */
async function fetchReleases(api: string): Promise<Record<string, unknown>[]> {
  const releases: Record<string, unknown>[] = [];

  for (let page = 1; page <= MAX_RELEASE_PAGES; page += 1) {
    const batch = await fetchJson(`${api}/releases?per_page=${RELEASES_PER_PAGE}&page=${page}`);
    if (!Array.isArray(batch) || batch.length === 0) break;
    releases.push(...(batch as Record<string, unknown>[]));
    if (batch.length < RELEASES_PER_PAGE) break;
    if (page === MAX_RELEASE_PAGES) {
      logger.debug(
        `Stopped at ${MAX_RELEASE_PAGES} pages of releases for ${api}; download counts beyond ${releases.length} releases stay as the registry published them.`
      );
    }
  }

  return releases;
}

/**
 * Live stars and download counts from the GitHub API.
 *
 * The registry carries both, written when it was last generated — which may be
 * weeks ago, since it is only regenerated on a release. Refreshing them here
 * keeps the numbers honest without a backend of our own. It fails open: the
 * unauthenticated API allows 60 requests an hour per IP, and a rate limit must
 * cost the user a fresh number, not the catalogue.
 */
async function refreshStats(sourceRepo: string): Promise<StatsCacheEntry | null> {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/?$/.exec(sourceRepo);
  if (!match) return null;
  const [, owner, repo] = match;

  const cached = readCache().stats[sourceRepo];
  if (cached && Date.now() - cached.fetchedAt < STATS_TTL_MS) return cached;

  try {
    const api = `https://api.github.com/repos/${owner}/${repo}`;
    const [repository, releases] = await Promise.all([
      fetchJson(api) as Promise<Record<string, unknown>>,
      fetchReleases(api),
    ]);

    const downloadsByExtension: Record<string, number> = {};
    for (const release of Array.isArray(releases) ? releases : []) {
      const tag = typeof release.tag_name === 'string' ? release.tag_name : '';
      const parsed = /^(.+)-v\d+\.\d+\.\d+/.exec(tag);
      if (!parsed) continue;
      const assets = Array.isArray(release.assets) ? (release.assets as Record<string, unknown>[]) : [];
      const count = assets
        .filter((asset) => typeof asset.name === 'string' && asset.name.endsWith('.tgz'))
        .reduce((total, asset) => total + (typeof asset.download_count === 'number' ? asset.download_count : 0), 0);
      downloadsByExtension[parsed[1]] = (downloadsByExtension[parsed[1]] ?? 0) + count;
    }

    const entry: StatsCacheEntry = {
      fetchedAt: Date.now(),
      stars: typeof repository.stargazers_count === 'number' ? repository.stargazers_count : 0,
      downloadsByExtension,
    };
    readCache().stats[sourceRepo] = entry;
    writeCache();
    return entry;
  } catch (error) {
    logger.debug(`Could not refresh GitHub stats for ${sourceRepo}:`, errorDiagnostic(error));
    return cached ?? null;
  }
}

async function loadRegistry(
  url: string,
  force: boolean
): Promise<{ parsed: ParsedRegistry; status: RegistryStatus }> {
  const store = readCache();
  const cached = store.registries[url];
  const fresh = cached && !force && Date.now() - cached.fetchedAt < REGISTRY_TTL_MS;

  if (fresh) {
    const parsed = parseRegistryDocument(cached.document, url);
    return { parsed, status: registryStatus(url, parsed, true) };
  }

  try {
    const result = await fetchMirrorFirst(url, (target) =>
      fetchRegistryDocument(target, cached ? cached.etag : undefined)
    );

    if (result.notModified) {
      // `fetchRegistryDocument` refuses a 304 it did not ask for, so there is
      // always a cached document here. The guard keeps an impossible path from
      // becoming an empty catalogue presented as a success.
      if (!cached) throw new Error('304 Not Modified without a cached registry');
      // Unchanged upstream: keep the document, restart its freshness window so
      // the next half hour of refreshes costs nothing at all.
      cached.fetchedAt = Date.now();
      writeCache();
      const parsed = parseRegistryDocument(cached.document, url);
      return { parsed, status: registryStatus(url, parsed, true) };
    }

    const document = result.document;
    store.registries[url] = { fetchedAt: Date.now(), document, etag: result.etag };
    writeCache();
    const parsed = parseRegistryDocument(document, url);
    for (const rejected of parsed.rejected) {
      logger.warn(`Registry ${url} entry ${rejected.id ?? '(unnamed)'} ignored: ${rejected.reason}`);
    }
    return { parsed, status: registryStatus(url, parsed, false) };
  } catch (error) {
    // Fail open: a registry we cannot reach falls back to whatever we last saw,
    // however old. An offline user keeps their catalogue. The window gets a
    // fixed sentence (a recognised network failure's, or ours), never the
    // error's text, which can quote a server's reply.
    logger.warn(`Could not fetch registry ${url}:`, errorDiagnostic(error));
    const parsed = parseRegistryDocument(cached?.document ?? null, url);
    return {
      parsed,
      status: { ...registryStatus(url, parsed, true), ok: false, error: publicErrorMessage(error, REGISTRY_REFRESH_FAILED) },
    };
  }
}

function registryStatus(url: string, parsed: ParsedRegistry, fromCache: boolean): RegistryStatus {
  return {
    url,
    source: parsed.source,
    stars: parsed.stats.stars,
    generatedAt: parsed.generatedAt,
    ok: true,
    fromCache,
  };
}

/**
 * Everything the Browse tab shows: the registries merged, compared against what
 * is installed, and checked against this app version.
 */
export async function fetchCatalog(options: { force?: boolean } = {}): Promise<MarketplaceCatalog> {
  const { registries } = getExtensionsConfig();
  const loaded = await Promise.all(registries.map((url) => loadRegistry(url, options.force ?? false)));

  const statuses = loaded.map((item) => item.status);
  const parsedRegistries = loaded.map((item) => item.parsed);

  // Live numbers where we can get them, the registry's own where we cannot.
  await Promise.all(
    parsedRegistries.map(async (parsed, index) => {
      if (!parsed.source) return;
      const stats = await refreshStats(parsed.source);
      if (!stats) return;
      statuses[index].stars = stats.stars;
      for (const entry of parsed.entries) {
        const downloads = stats.downloadsByExtension[entry.id];
        if (typeof downloads === 'number') entry.stats.downloads = downloads;
      }
    })
  );

  const manager = getExtensionManager();
  const installed = await Promise.all((manager?.getInstalledExtensions() ?? []).map(async (extension) => ({
    id: extension.id,
    version: extension.version,
    enabled: extension.enabled,
    // Builds up to 1.5.4 left the panel folder out of every install from the registry. Such a copy is
    // offered again at its own version: nothing else would ever put its files back.
    incomplete: await lacksProgramFiles(manager?.getRegistry().getLoaded(extension.id)?.path ?? extension.path),
  })));

  return {
    items: buildCatalog({
      entries: mergeRegistries(parsedRegistries),
      installed,
      appVersion: app.getVersion(),
    }),
    registries: statuses,
    fetchedAt: Date.now(),
  };
}

/**
 * Whether a panel page is in an extension's folder. Only "it is not there" answers no:
 * a folder that cannot be read right now says nothing about what is in it.
 */
function hasPanelPage(root: string, page: string): boolean {
  let file: string;
  try {
    file = resolveWithinDir(root, page);
  } catch {
    return false;
  }
  try {
    return fs.lstatSync(file).isFile();
  } catch (error) {
    const { code } = errorDiagnostic(error);
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

/** Look one entry up across the configured registries, cache-first. */
/** An entry that carries everything needed to download and verify an archive. */
type InstallableEntry = RegistryEntry & { download: RegistryDownload };

/**
 * Fill in an entry's download block, fetching its detail document if need be.
 *
 * A v2 registry index carries only what the list draws; the download URL and
 * the digest live in a per-extension document fetched here, once, when the user
 * has actually chosen something. A v1 entry already has its download block and
 * costs no request at all.
 *
 * Deliberately NOT cached. The detail document is about a kilobyte and is read
 * at most once per install, so caching it would save nothing measurable - and
 * it would introduce a failure mode worth avoiding: the URL is stable across
 * versions, so a cached copy from before a release would disagree with the
 * index about the version and block the install it was meant to speed up.
 */
async function resolveEntry(entry: RegistryEntry): Promise<InstallableEntry> {
  if (entry.download) return entry as InstallableEntry;
  if (!entry.detailUrl) {
    throw new Error(`${entry.id} has no download information in ${entry.sourceUrl}`);
  }

  const document = await fetchMirrorFirst(entry.detailUrl, (target) => fetchJson(target));
  const merged = mergeRegistryDetail(document, entry);
  if ('reason' in merged) throw new Error(`${entry.id}: ${merged.reason}`);
  return merged.entry as InstallableEntry;
}

async function findEntry(extensionId: string): Promise<RegistryEntry | null> {
  const catalog = await fetchCatalog();
  return catalog.items.find((item) => item.id === extensionId) ?? null;
}

/**
 * Everything the permission prompt needs about one extension, download block
 * included.
 *
 * The prompt shows the digest the archive will be checked against, so it cannot
 * be drawn from the index alone on a v2 registry.
 */
export async function getRegistryEntry(extensionId: string): Promise<RegistryEntry> {
  const entry = await findEntry(extensionId);
  if (!entry) throw new Error(`"${extensionId}" is not in any configured registry`);
  return resolveEntry(entry);
}

/**
 * Download an archive and prove it is the one the registry pinned.
 *
 * The size is checked while the bytes arrive, not after: a server that ignores
 * the declared size could otherwise stream until the process runs out of
 * memory, and no checksum would ever get the chance to fail.
 */
async function downloadVerified(entry: InstallableEntry): Promise<Buffer> {
  if (!isTrustedRegistryUrl(entry.download.url)) {
    throw new Error(`Refusing to download ${entry.id} from ${entry.download.url}`);
  }

  const response = await chromiumFetch(entry.download.url, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    headers: { accept: 'application/octet-stream' },
  });
  if (!response.ok) {
    throw new Error(`Download failed: ${response.status} ${response.statusText}`);
  }

  const cap = Math.min(entry.download.size, MAX_DOWNLOAD_BYTES);
  const chunks: Uint8Array[] = [];
  let received = 0;
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Download returned no body');

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > cap) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`${entry.id}: download exceeded the declared ${cap} bytes`);
    }
    chunks.push(value);
  }

  const bytes = Buffer.concat(chunks);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== entry.download.sha256) {
    throw installRefusal(
      INSTALL_REFUSAL.CHECKSUM_MISMATCH,
      `${entry.id}: checksum mismatch — expected ${entry.download.sha256}, got ${digest}. Nothing was installed.`
    );
  }
  return bytes;
}

/**
 * Unpack a verified archive into a staging folder.
 *
 * The archive is flat by construction, and only the handful of paths the app
 * actually loads are extracted, and only as plain files and folders. `tar`
 * already refuses `..` and strips leading slashes; the allowlist is the second
 * lock, so a publisher who changes what they ship cannot write a file, or a
 * link, the installer never expected.
 */
async function extractToStaging(root: string, extensionId: string, archive: Buffer): Promise<string> {
  const archivePath = path.join(root, 'archive.tgz');
  const unpacked = path.join(root, 'unpacked');
  await fsp.writeFile(archivePath, archive);
  await fsp.mkdir(unpacked, { recursive: true });

  const skipped: string[] = [];
  await tar.x({
    file: archivePath,
    cwd: unpacked,
    filter: (entryPath, entry) => {
      if (isAllowedArchiveEntry(entryPath, entry)) return true;
      const type = 'type' in entry ? entry.type : undefined;
      skipped.push(`${entryPath.replace(/\\/g, '/')}${type && type !== 'File' ? ` (${type})` : ''}`);
      return false;
    },
  });
  await fsp.rm(archivePath, { force: true });

  if (skipped.length > 0) {
    logger.warn(`${extensionId}: ignored ${skipped.length} unexpected archive entries (${skipped.slice(0, 5).join(', ')})`);
  }
  return unpacked;
}

export interface InstallResult {
  id: string;
  version: string;
}

/**
 * Carry the reader's own choices across the uninstall/install pair that an
 * update is made of.
 *
 * A fresh registration defaults to enabled with empty settings, because that is
 * right for an extension being added for the first time. It is wrong for one
 * being replaced: without this an update silently switches a deliberately
 * disabled extension back on and resets every preference behind it, which for
 * something like "do not mark my mail read" is the update undoing the decision
 * the reader made.
 *
 * Order matters. Settings are written first, while the new copy is running, so
 * the extension that reads them next has them; disabling comes last so an
 * extension the reader had turned off does not spend the gap activated.
 *
 * Learned data is not handled here and does not need to be: it lives in the
 * extension's own storage directory, which an uninstall leaves alone.
 */
async function restoreReaderChoices(
  manager: NonNullable<ReturnType<typeof getExtensionManager>>,
  previous: { id: string; enabled: boolean; settings?: Record<string, unknown> }
): Promise<void> {
  try {
    const settings = previous.settings ?? {};
    if (Object.keys(settings).length > 0) {
      await manager.getRegistry().updateSettings(previous.id, settings);
    }
    if (!previous.enabled) await manager.disableExtension(previous.id);
  } catch (error) {
    // The new version is installed and working; losing a preference is worth
    // recording but not worth failing the update the reader asked for.
    logger.warn(`${previous.id}: could not carry settings across the update:`, errorDiagnostic(error));
  }
}

/**
 * Install an extension the user has just approved.
 *
 * `confirmedPermissions` is what the renderer put in front of them. It is
 * compared against what the registry says right now, and a difference aborts:
 * that is what makes the prompt a gate rather than a decoration, and it also
 * catches a registry that changed between the user reading the list and
 * clicking Install.
 */
export async function installFromRegistry(
  extensionId: string,
  confirmedPermissions: string[]
): Promise<InstallResult> {
  const manager = getExtensionManager();
  if (!manager) throw new Error('Extension manager not initialized');

  const listed = await findEntry(extensionId);
  if (!listed) throw new Error(`"${extensionId}" is not in any configured registry`);

  const offered = [...listed.permissions].sort();
  const approved = [...new Set(confirmedPermissions)].sort();
  if (offered.length !== approved.length || offered.some((permission, index) => permission !== approved[index])) {
    throw installRefusal(
      INSTALL_REFUSAL.PERMISSIONS_CHANGED,
      `${extensionId} now asks for different permissions than the ones shown (${offered.join(', ')}). Review them again.`
    );
  }

  // Only now is the detail document worth fetching: the permissions the user
  // agreed to have already been checked against what the list offered.
  const entry = await resolveEntry(listed);

  const bytes = await downloadVerified(entry);
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), `sarvinbox-ext-${extensionId}-`));

  try {
    const staging = await extractToStaging(root, extensionId, bytes);
    const manifestPath = path.join(staging, 'sarvinbox-extension.json');
    const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf-8')) as {
      id?: string;
      version?: string;
      permissions?: ExtensionPermission[];
    };

    // The registry is an index, not the source of truth — the manifest inside
    // the archive is what the host will actually load. If they disagree, the
    // user approved something other than what is about to run.
    if (manifest.id !== entry.id) {
      throw installRefusal(INSTALL_REFUSAL.ARCHIVE_MISMATCH, `Archive contains "${manifest.id}", not "${entry.id}"`);
    }
    if (manifest.version !== entry.version) {
      throw installRefusal(INSTALL_REFUSAL.ARCHIVE_MISMATCH, `Archive is version ${manifest.version}, the registry offered ${entry.version}`);
    }
    const inArchive = [...(manifest.permissions ?? [])].sort();
    if (inArchive.length !== offered.length || inArchive.some((permission, index) => permission !== offered[index])) {
      throw installRefusal(
        INSTALL_REFUSAL.PERMISSIONS_CHANGED,
        `Archive asks for different permissions (${inArchive.join(', ')}) than the registry listed. Nothing was installed.`
      );
    }
    // Checked while the copy the user has is still in place: an extension whose panel
    // did not come out of the archive would install, and open on "Panel file not found".
    const missingPages = missingPanelPages(manifest, (page) => hasPanelPage(staging, page));
    if (missingPages.length > 0) {
      throw installRefusal(
        INSTALL_REFUSAL.ARCHIVE_INCOMPLETE,
        `Archive holds no ${missingPages.join(', ')} for its panel (panel pages belong in panel/). Nothing was installed.`
      );
    }

    // Reinstalling over an existing copy is how an update lands: the registry
    // refuses a duplicate id, so the old one goes first.
    const previous = manager.getInstalledExtensions().find((installed) => installed.id === entry.id);
    if (previous) {
      await manager.uninstallExtension(entry.id);
    }

    try {
      // An extension that was not here before and whose own code cannot start is taken away
      // again. A new version of one that was stays: the old copy is already gone.
      const installed = await manager.installExtension(staging, { undoIfItCannotStart: !previous });
      logger.info(`Installed ${installed.id} v${installed.version} from ${entry.sourceUrl}`);
      return { id: installed.id, version: installed.version };
    } finally {
      // In a `finally`: a new version that fails to start is still installed, and failing
      // to start must not also cost the reader their settings, or switch back on something
      // they had turned off. Harmless if the install itself failed: nothing is registered.
      if (previous) await restoreReaderChoices(manager, previous);
    }
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

/**
 * Where the build seeded its system extensions, or null if it did not.
 *
 * `scripts/prefetch-default-extensions.mjs` downloads and checksum-verifies
 * them at build time, so a first run with no network still starts with the
 * extensions the build promised.
 */
function seedDirFor(extensionId: string): string | null {
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, 'default-extensions', extensionId) : null,
    path.join(desktopAppDir(), 'build', 'default-extensions', extensionId),
  ].filter((dir): dir is string => dir !== null);
  return candidates.find((dir) => fs.existsSync(path.join(dir, 'sarvinbox-extension.json'))) ?? null;
}

/** Set once a profile has (or had) this system extension, so removing it lasts. */
const systemInstallMarker = (id: string): string => `system-extension:installed:${id}`;

/** Remember that this profile has had the extension. Not written: the next launch asks again. */
function markSystemExtensionInstalled(id: string): void {
  try {
    writeMeta(systemInstallMarker(id), '1');
  } catch (error) {
    logger.warn(`Could not remember that "${id}" was installed: ${failureCause(error)}`);
  }
}

/**
 * The system extensions this profile has never had. One that is installed
 * already is marked and left alone, so removing it later lasts too. Whether a
 * marker is missing or could not be read are different facts, and only the first
 * is a reason to install something.
 */
function systemExtensionsToInstall(ids: readonly string[], installed: ReadonlySet<string>): string[] {
  return ids.filter((id) => {
    try {
      if (readMeta(systemInstallMarker(id)) !== null) return false;
    } catch (error) {
      logger.warn(`Not installing "${id}": could not read whether this profile had it before: ${failureCause(error)}`);
      return false;
    }
    if (installed.has(id)) markSystemExtensionInstalled(id);
    return !installed.has(id);
  });
}

/**
 * Install and enable everything `extensions.config.json` names as a system
 * extension.
 *
 * These are the ones the build decided a new profile should start with, so
 * there is no permission prompt - the choice was made when the app was built,
 * and the permissions are listed in the Extensions panel like any other. It
 * runs once per extension and profile, which a marker in the core DB records:
 * anything already installed is left alone, one the user has since disabled
 * stays disabled, and one they removed does not come back. The marker is
 * written after a successful install only, so a first run that failed is tried
 * again at the next launch.
 *
 * The build's own verified copy goes in first, so first run is instant and
 * works offline. The registry is then asked once, for two things: every
 * extension the build could not seed, and a newer release of every one it did.
 * A bundled copy is only as new as the app build that carried it, and a fresh
 * install that opened on an "Update" button for an extension it had just
 * installed would be asking the reader to finish the install for us. A failed
 * upgrade leaves the bundled copy in place and running.
 */
export async function installSystemExtensions(): Promise<void> {
  const { systemExtensions } = getExtensionsConfig();
  if (systemExtensions.length === 0) return;

  const manager = getExtensionManager();
  if (!manager) return;

  const alreadyInstalled = new Set(manager.getInstalledExtensions().map((installed) => installed.id));
  const wanted = systemExtensionsToInstall(systemExtensions, alreadyInstalled);
  if (wanted.length === 0) return;

  const fromNetwork: string[] = [];
  const seeded: { id: string; version: string }[] = [];
  for (const id of wanted) {
    const seed = seedDirFor(id);
    if (!seed) {
      fromNetwork.push(id);
      continue;
    }
    try {
      const installed = await manager.installExtension(seed, { undoIfItCannotStart: true });
      await manager.enableExtension(id);
      markSystemExtensionInstalled(id);
      seeded.push({ id, version: installed.version });
      logger.info(`System extension "${id}" v${installed.version} installed from the bundled copy`);
    } catch (error) {
      logger.warn(`Could not install the bundled copy of "${id}":`, errorDiagnostic(error));
      fromNetwork.push(id);
    }
  }

  // Only ask the network once, for what was not seeded and what was seeded old.
  const catalog = await fetchCatalog().catch((error: unknown) => {
    logger.warn('Could not reach a registry to install system extensions:', errorDiagnostic(error));
    return null;
  });
  if (!catalog) return;

  for (const id of fromNetwork) {
    const entry = catalog.items.find((item) => item.id === id);
    if (!entry) {
      logger.warn(`System extension "${id}" is not in any configured registry yet; skipping`);
      continue;
    }
    try {
      await installFromRegistry(id, entry.permissions);
      await manager.enableExtension(id);
      markSystemExtensionInstalled(id);
      logger.info(`System extension "${id}" installed and enabled`);
    } catch (error) {
      // One failure must not stop the rest: a first run that cannot reach
      // GitHub should still start, and try again next launch.
      logger.warn(`Could not install system extension "${id}":`, errorDiagnostic(error));
    }
  }

  const appVersion = app.getVersion();
  for (const { id, version } of seeded) {
    const entry = catalog.items.find((item) => item.id === id);
    if (!entry || !isNewerCompatibleRelease(entry, version, appVersion)) continue;
    try {
      await installFromRegistry(id, entry.permissions);
      await manager.enableExtension(id);
      logger.info(`System extension "${id}" upgraded from bundled v${version} to v${entry.version}`);
    } catch (error) {
      // The bundled copy is still installed and running; the Update button
      // offers the newer release once the registry can be reached.
      logger.warn(`Could not upgrade the bundled copy of "${id}" to v${entry.version}:`, errorDiagnostic(error));
    }
  }
}
