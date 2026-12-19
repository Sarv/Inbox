// Real inputs, so the tests break if the real world drifts from them.

// The asset list of v1.2.2 exactly as GitHub returned it (sizes in bytes).
const V122_ASSETS = [
  ['latest-linux-arm64.yml', 699],
  ['latest-linux.yml', 701],
  ['latest-mac.yml', 536],
  ['latest.yml', 349],
  ['sarv-inbox-1.2.2-aarch64.rpm', 97915217],
  ['sarv-inbox-1.2.2-amd64.deb', 120016444],
  ['sarv-inbox-1.2.2-arm64.AppImage', 168167922],
  ['sarv-inbox-1.2.2-arm64.deb', 114054552],
  ['sarv-inbox-1.2.2-mac-arm64-amd64.dmg', 261830599],
  ['sarv-inbox-1.2.2-mac-arm64-amd64.dmg.blockmap', 272900],
  ['sarv-inbox-1.2.2-mac-arm64-amd64.zip', 251683502],
  ['sarv-inbox-1.2.2-mac-arm64-amd64.zip.blockmap', 263792],
  ['sarv-inbox-1.2.2-x86_64.AppImage', 168486926],
  ['sarv-inbox-1.2.2-x86_64.rpm', 103544145],
  ['Sarv.Inbox.Setup.1.2.2.exe', 267437098],
  ['Sarv.Inbox.Setup.1.2.2.exe.blockmap', 280797],
].map(([name, size]) => ({
  name,
  size,
  browser_download_url: `https://github.com/Sarv/Inbox/releases/download/v1.2.2/${name}`,
}));

export const releaseV122 = () => ({
  tag_name: 'v1.2.2',
  html_url: 'https://github.com/Sarv/Inbox/releases/tag/v1.2.2',
  published_at: '2026-09-25T10:16:40Z',
  assets: V122_ASSETS.map((asset) => ({ ...asset })),
});

// The macOS assets v1.3.4 publishes: the universal dmg for first installs plus
// per-arch zips (auto-update). Sizes are representative.
const V134_MAC_ASSETS = [
  ['latest-mac.yml', 812],
  ['sarv-inbox-1.3.4-mac-arm64-amd64.dmg', 263000000],
  ['sarv-inbox-1.3.4-mac-arm64-amd64.dmg.blockmap', 274000],
  ['sarv-inbox-1.3.4-mac-arm64.zip', 128000000],
  ['sarv-inbox-1.3.4-mac-arm64.zip.blockmap', 134000],
  ['sarv-inbox-1.3.4-mac-x64.zip', 131000000],
  ['sarv-inbox-1.3.4-mac-x64.zip.blockmap', 137000],
  ['Sarv-Inbox-Setup-1.3.4.exe', 268000000],
].map(([name, size]) => ({
  name,
  size,
  browser_download_url: `https://github.com/Sarv/Inbox/releases/download/v1.3.4/${name}`,
}));

export const releaseV134Mac = () => ({
  tag_name: 'v1.3.4',
  html_url: 'https://github.com/Sarv/Inbox/releases/tag/v1.3.4',
  published_at: '2026-10-13T07:00:00Z',
  assets: V134_MAC_ASSETS.map((asset) => ({ ...asset })),
});

export const UA = {
  macChrome:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  macSafari:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
  windowsChrome:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  windowsFirefox:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:131.0) Gecko/20100101 Firefox/131.0',
  linuxX64Firefox: 'Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0',
  linuxArmFirefox: 'Mozilla/5.0 (X11; Linux aarch64; rv:131.0) Gecko/20100101 Firefox/131.0',
  linuxNoArch:
    'Mozilla/5.0 (X11; Linux) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  ubuntuFirefox: 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0',
  iphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  android:
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
  chromeOs:
    'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  bot: 'curl/8.4.0',
};

// A release built without Windows (.github/release-platforms.json), as 1.5.3
// published: macOS and Linux files and feeds, no .exe and no latest.yml.
// Built from the v1.2.2 asset list so the names stay real.
export const releaseWithoutWindows = ({
  tag = 'v1.5.3',
  publishedAt = '2026-12-19T12:00:00Z',
} = {}) => {
  const version = tag.replace(/^v/, '');
  return {
    tag_name: tag,
    html_url: `https://github.com/Sarv/Inbox/releases/tag/${tag}`,
    published_at: publishedAt,
    assets: V122_ASSETS.filter(({ name }) => name !== 'latest.yml' && !name.includes('.exe')).map(
      ({ name, size }) => {
        const renamed = name.replace('1.2.2', version);
        return {
          name: renamed,
          size,
          browser_download_url: `https://github.com/Sarv/Inbox/releases/download/${tag}/${renamed}`,
        };
      }
    ),
  };
};

// A complete release under another tag: every platform, Windows included.
export const releaseWithWindows = ({
  tag = 'v1.5.2',
  publishedAt = '2026-12-03T09:15:00Z',
} = {}) => {
  const version = tag.replace(/^v/, '');
  return {
    tag_name: tag,
    html_url: `https://github.com/Sarv/Inbox/releases/tag/${tag}`,
    published_at: publishedAt,
    assets: V122_ASSETS.map(({ name, size }) => {
      const renamed = name.replace('1.2.2', version);
      return {
        name: renamed,
        size,
        browser_download_url: `https://github.com/Sarv/Inbox/releases/download/${tag}/${renamed}`,
      };
    }),
  };
};
