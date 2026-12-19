// Fetches published releases from the GitHub API. `fetchImpl` is injected so
// tests drive it without a network.
import { LATEST_RELEASE_API, RECENT_RELEASES_API } from './download-view.js';

const RELEASE_TIMEOUT_MS = 8000;

// GET a GitHub API URL: the parsed body, or null when there is none to have
// (offline, timeout, rate-limited, a non-JSON body).
const getJson = async (fetchImpl, url, timeoutMs) => {
  try {
    const response = await fetchImpl(url, {
      headers: { Accept: 'application/vnd.github+json' },
      cache: 'no-cache',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    // Network failure, timeout or a non-JSON body — all mean "nothing to show".
    return null;
  }
};

/**
 * GitHub's /releases/latest payload, or null when it cannot be had (offline,
 * rate-limited, no published release yet, an unexpected body). Null is not an
 * error to hide: the page shows it as "couldn't reach GitHub" and links to the
 * latest release page instead.
 *
 * `cache: 'no-cache'` revalidates every visit, so a release published a minute
 * ago shows up at once instead of after the browser's cached copy expires.
 */
export const fetchLatestRelease = async (fetchImpl, { timeoutMs = RELEASE_TIMEOUT_MS } = {}) => {
  const release = await getJson(fetchImpl, LATEST_RELEASE_API, timeoutMs);
  return Array.isArray(release?.assets) ? release : null;
};

/**
 * The newest published releases, newest first (drafts, pre-releases and
 * anything without an asset list left out), or null when they cannot be had.
 * Asked for only when the latest release lacks an installer for some desktop,
 * as one built without Windows does: the page then offers that desktop the
 * newest release that has one, instead of a dead end.
 */
export const fetchRecentReleases = async (fetchImpl, { timeoutMs = RELEASE_TIMEOUT_MS } = {}) => {
  const releases = await getJson(fetchImpl, RECENT_RELEASES_API, timeoutMs);
  if (!Array.isArray(releases)) return null;
  return releases.filter(
    (release) => release && !release.draft && !release.prerelease && Array.isArray(release.assets)
  );
};
