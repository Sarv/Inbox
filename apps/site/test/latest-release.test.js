import { describe, expect, it, vi } from 'vitest';

import { LATEST_RELEASE_API, RECENT_RELEASES_API } from '../src/download-view.js';
import { fetchLatestRelease, fetchRecentReleases } from '../src/latest-release.js';

import { releaseV122, releaseWithWindows, releaseWithoutWindows } from './fixtures.js';

const respond = (body, { ok = true } = {}) => vi.fn(async () => ({ ok, json: async () => body }));

describe('fetchLatestRelease', () => {
  // Breaks if the page stops asking for the LATEST release, or serves a stale cached one.
  it('asks the /releases/latest endpoint, revalidating the cache', async () => {
    const fetchImpl = respond(releaseV122());
    await fetchLatestRelease(fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(LATEST_RELEASE_API);
    expect(url.endsWith('/releases/latest')).toBe(true);
    expect(init.cache).toBe('no-cache');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  // Breaks if a good response is not passed through.
  it('returns the release', async () => {
    expect(await fetchLatestRelease(respond(releaseV122()))).toEqual(releaseV122());
  });

  // Breaks if a rate-limited (403) or no-release (404) answer is treated as a release.
  it.each([403, 404, 500])('null on HTTP %i', async () => {
    expect(
      await fetchLatestRelease(respond({ message: 'API rate limit exceeded' }, { ok: false }))
    ).toBeNull();
  });

  // Breaks if an unexpected body (no assets array) reaches the view and crashes it.
  it.each([{}, null, { assets: 'nope' }])('null on unexpected body %j', async (body) => {
    expect(await fetchLatestRelease(respond(body))).toBeNull();
  });

  // Breaks if going offline throws out of the page instead of showing the fallback.
  it('null when the network fails', async () => {
    expect(
      await fetchLatestRelease(vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
    ).toBeNull();
  });

  // Breaks if a non-JSON body (captive portal page) throws.
  it('null when the body is not JSON', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => {
        throw new SyntaxError('bad json');
      },
    }));
    expect(await fetchLatestRelease(fetchImpl)).toBeNull();
  });

  // Breaks if a hung request leaves the page on "Finding the right download…" forever.
  it('gives up after the timeout', async () => {
    const hang = vi.fn(
      (_url, { signal }) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason))
        )
    );
    expect(await fetchLatestRelease(hang, { timeoutMs: 10 })).toBeNull();
  });
});

describe('fetchRecentReleases', () => {
  // Breaks: the fallback asks the wrong endpoint, or serves a stale list.
  it('asks the releases list, revalidating the cache', async () => {
    const fetchImpl = respond([]);
    await fetchRecentReleases(fetchImpl);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(RECENT_RELEASES_API);
    expect(url).toBe('https://api.github.com/repos/Sarv/Inbox/releases?per_page=10');
    expect(init.cache).toBe('no-cache');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  // Breaks: a draft or pre-release (or an entry without assets) is offered
  // as a download.
  it('keeps published releases only, in order', async () => {
    const list = [
      { ...releaseWithWindows({ tag: 'v1.6.0' }), prerelease: true },
      releaseWithoutWindows(),
      { ...releaseWithWindows({ tag: 'v1.5.3-draft' }), draft: true },
      null,
      { tag_name: 'v1.5.0' },
      releaseWithWindows(),
    ];
    const tags = (await fetchRecentReleases(respond(list))).map((release) => release.tag_name);
    expect(tags).toEqual(['v1.5.3', 'v1.5.2']);
  });

  // Breaks: a failed or unexpected answer throws out of the page instead of
  // leaving the latest release's view as it was.
  it('null on an HTTP error, a non-list body or a network failure', async () => {
    expect(await fetchRecentReleases(respond([], { ok: false }))).toBeNull();
    expect(await fetchRecentReleases(respond({ message: 'nope' }))).toBeNull();
    expect(
      await fetchRecentReleases(vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
    ).toBeNull();
  });
});
