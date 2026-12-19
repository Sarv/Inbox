// Entry point: the only module that touches `navigator`, `fetch`, `matchMedia`
// or the live document. Everything it calls is pure and tested on its own.
import './theme.css';
import './styles.css';

// Imported, not referenced from index.html: Vite resolves an import in dev and
// build alike, whereas a `../desktop/...` URL in the HTML became a broken image
// under the dev server. The desktop app's icon, not a second copy of it.
import inboxScreenshotUrl from '../../../docs/images/screenshot-inbox.png';
import appIconSvg from '../../desktop/public/icon.svg?raw';

import { showAppIcon } from './app-icon.js';
import { buildDownloadView, desktopOsesWithoutInstaller } from './download-view.js';
import { fetchLatestRelease, fetchRecentReleases } from './latest-release.js';
import { detectPlatform } from './platform.js';
import { renderDownloadPage } from './render.js';

// Re-exported: the download page's tests (and history) know it from here.
export { showAppIcon };

// Chromium exposes the real CPU architecture only through high-entropy client
// hints; everywhere else there is none to read.
export const readClientHints = async (nav) => {
  try {
    return (await nav.userAgentData?.getHighEntropyValues(['architecture', 'bitness'])) ?? null;
  } catch {
    // The browser refused the hints; the user-agent string is the fallback.
    return null;
  }
};

export const start = async (win) => {
  showAppIcon(win.document, appIconSvg);
  const productImage = win.document.querySelector('[data-product-image]');
  if (productImage) productImage.src = inboxScreenshotUrl;
  const { navigator: nav } = win;
  const fetchImpl = win.fetch.bind(win);
  const [hints, release] = await Promise.all([readClientHints(nav), fetchLatestRelease(fetchImpl)]);
  // A second request only when the latest release lacks an installer for some
  // desktop (one published without Windows); it stays one request otherwise.
  const earlier =
    release && desktopOsesWithoutInstaller(release).length > 0
      ? ((await fetchRecentReleases(fetchImpl)) ?? [])
      : [];
  const platform = detectPlatform({
    userAgent: nav.userAgent,
    maxTouchPoints: nav.maxTouchPoints,
    hints,
  });
  renderDownloadPage(
    win.document.getElementById('app'),
    buildDownloadView({ platform, release, earlier }),
    undefined
  );
};

if (typeof window !== 'undefined' && !import.meta.env?.VITEST) start(window);
