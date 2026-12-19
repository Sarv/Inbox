import { describe, expect, it } from 'vitest';

import {
  LATEST_RELEASE_URL,
  VIEW,
  buildDownloadView,
  desktopOsesWithoutInstaller,
  toLink,
} from '../src/download-view.js';
import { ARCH, OS } from '../src/platform.js';
import { classifyAsset } from '../src/release-assets.js';

import {
  releaseV122,
  releaseV134Mac,
  releaseWithWindows,
  releaseWithoutWindows,
} from './fixtures.js';

const view = (os, arch = ARCH.UNKNOWN, release = releaseV122()) =>
  buildDownloadView({ platform: { os, arch }, release });
const sectionNames = (built) => built.others.map((section) => section.osName);

describe('buildDownloadView', () => {
  // Breaks if a Mac visitor stops getting a one-click .dmg download.
  it('macOS: primary dmg, zip alternative, other platforms are Windows and Linux', () => {
    const built = view(OS.MAC, ARCH.ARM64);
    expect(built.kind).toBe(VIEW.DOWNLOAD);
    expect(built.osName).toBe('macOS');
    expect(built.primary).toEqual({
      url: 'https://github.com/Sarv/Inbox/releases/download/v1.2.2/sarv-inbox-1.2.2-mac-arm64-amd64.dmg',
      name: 'sarv-inbox-1.2.2-mac-arm64-amd64.dmg',
      label: 'Disk image (.dmg)',
      detail: 'Apple Silicon and Intel',
      size: 261830599,
    });
    expect(built.alternatives.map((link) => link.label)).toEqual(['Zip archive (.zip)']);
    expect(sectionNames(built)).toEqual(['Windows', 'Linux']);
  });

  // Breaks if Mac visitors can no longer tell the Apple Silicon and Intel builds
  // apart in the list under the main button.
  it('macOS with per-arch zips: dmg primary, chips named Apple Silicon / Intel below', () => {
    const built = view(OS.MAC, ARCH.ARM64, releaseV134Mac());
    expect(built.primary).toMatchObject({
      name: 'sarv-inbox-1.3.4-mac-arm64-amd64.dmg',
      detail: 'Apple Silicon and Intel',
    });
    expect(built.alternatives.map(({ label, detail }) => `${label} · ${detail}`)).toEqual([
      'Zip archive (.zip) · Apple Silicon',
      'Zip archive (.zip) · Intel',
    ]);
  });

  // Breaks if the Mac chip wording leaks into Windows/Linux, where x64/ARM64 is the norm.
  it('keeps x64 / ARM64 wording off the Mac', () => {
    expect(toLink(classifyAsset({ name: 'sarv-inbox-1.2.2-arm64.deb' })).detail).toBe('ARM64');
    expect(toLink(classifyAsset({ name: 'sarv-inbox-1.2.2-amd64.deb' })).detail).toBe('x64');
  });

  // Breaks if the version/date/notes line stops tracking the release it was given.
  it('carries the release version, date and notes link', () => {
    expect(view(OS.WINDOWS)).toMatchObject({
      version: '1.2.2',
      publishedAt: '2026-09-25T10:16:40Z',
      notesUrl: 'https://github.com/Sarv/Inbox/releases/tag/v1.2.2',
      releasesUrl: LATEST_RELEASE_URL,
      reachedGitHub: true,
    });
  });

  // Breaks if a release missing optional fields renders "vundefined" or a dead link.
  it('tolerates a release without tag, date or page URL', () => {
    const built = view(OS.WINDOWS, ARCH.X64, { assets: releaseV122().assets });
    expect(built).toMatchObject({ version: null, publishedAt: null, notesUrl: LATEST_RELEASE_URL });
  });

  // Breaks if x64 Linux loses the deb/rpm choice or gets ARM first.
  it('Linux x64: AppImage primary, x64 packages before ARM ones', () => {
    const built = view(OS.LINUX, ARCH.X64);
    expect(built.primary).toMatchObject({ label: 'AppImage', detail: 'x64' });
    expect(built.alternatives.map((link) => `${link.label} ${link.detail}`)).toEqual([
      'Debian / Ubuntu (.deb) x64',
      'Fedora / openSUSE (.rpm) x64',
      'AppImage ARM64',
      'Debian / Ubuntu (.deb) ARM64',
      'Fedora / openSUSE (.rpm) ARM64',
    ]);
  });

  // Breaks if a phone visitor is offered a desktop installer as if it would work.
  it.each([OS.IOS, OS.ANDROID])('%s: mobile view with every desktop listed', (os) => {
    const built = view(os);
    expect(built.kind).toBe(VIEW.MOBILE);
    expect(built.primary).toBeNull();
    expect(built.alternatives).toEqual([]);
    expect(sectionNames(built)).toEqual(['macOS', 'Windows', 'Linux']);
  });

  // Breaks if ChromeOS or an unrecognised browser gets a guessed installer instead of the full list.
  it.each([OS.CHROMEOS, OS.UNKNOWN])('%s: unsupported view with every desktop listed', (os) => {
    const built = view(os);
    expect(built.kind).toBe(VIEW.UNSUPPORTED);
    expect(sectionNames(built)).toEqual(['macOS', 'Windows', 'Linux']);
  });

  // Breaks if GitHub being down leaves a blank page instead of a link to the latest release.
  it('no release fetched: unavailable, pointing at the latest release page', () => {
    expect(
      buildDownloadView({ platform: { os: OS.MAC, arch: ARCH.X64 }, release: null })
    ).toMatchObject({
      kind: VIEW.UNAVAILABLE,
      os: OS.MAC,
      osName: 'macOS',
      releasesUrl: LATEST_RELEASE_URL,
      reachedGitHub: false,
    });
    expect(view(OS.MAC, ARCH.X64, null).platforms.map((item) => item.osName)).toEqual([
      'macOS',
      'Windows',
      'Linux',
    ]);
  });

  // Breaks if a release that skipped one OS (a failed runner) shows an empty button for it.
  it('release without files for this OS: unavailable, others still listed', () => {
    const release = releaseV122();
    release.assets = release.assets.filter((asset) => !asset.name.endsWith('.exe'));
    const built = view(OS.WINDOWS, ARCH.X64, release);
    expect(built.kind).toBe(VIEW.UNAVAILABLE);
    expect(built.reachedGitHub).toBe(true);
    expect(built.primary).toBeNull();
    expect(sectionNames(built)).toEqual(['macOS', 'Linux']);
  });

  // Breaks if a release with no installers at all produces empty "Other platforms" sections.
  it('drops platforms that have no files', () => {
    expect(view(OS.MAC, ARCH.X64, { ...releaseV122(), assets: [] }).others).toEqual([]);
  });
});

describe('a latest release without one desktop', () => {
  const latest = releaseWithoutWindows();
  const earlier = [
    releaseWithoutWindows(),
    releaseWithWindows({ tag: 'v1.5.2' }),
    releaseWithWindows({ tag: 'v1.5.1', publishedAt: '2026-11-30T00:00:00Z' }),
  ];
  const withEarlier = (os, arch, list = earlier) =>
    buildDownloadView({ platform: { os, arch }, release: latest, earlier: list });

  // Breaks: the page stops noticing which desktops the latest release lacks,
  // so it never asks for the older release that still has their installer.
  it('names the desktops the release has no installer for', () => {
    expect(desktopOsesWithoutInstaller(latest)).toEqual([OS.WINDOWS]);
    expect(desktopOsesWithoutInstaller(releaseV122())).toEqual([]);
    expect(desktopOsesWithoutInstaller(null)).toEqual([OS.MAC, OS.WINDOWS, OS.LINUX]);
  });

  // Breaks: a Windows visitor gets a dead end ("no Windows installer") while
  // the previous release's installer is still there to download.
  it('offers Windows the newest older release that has an installer, and says which', () => {
    const built = withEarlier(OS.WINDOWS, ARCH.X64);
    expect(built.kind).toBe(VIEW.DOWNLOAD);
    expect(built.version).toBe('1.5.3');
    expect(built.primary.url).toBe(
      'https://github.com/Sarv/Inbox/releases/download/v1.5.2/Sarv.Inbox.Setup.1.5.2.exe'
    );
    expect(built.fromRelease).toEqual({
      version: '1.5.2',
      publishedAt: '2026-12-03T09:15:00Z',
      notesUrl: 'https://github.com/Sarv/Inbox/releases/tag/v1.5.2',
    });
    const windows = built.platforms.find((entry) => entry.os === OS.WINDOWS);
    expect(windows.primary.url).toContain('/v1.5.2/');
    expect(windows.fromRelease.version).toBe('1.5.2');
  });

  // Breaks: macOS and Linux stop coming from the latest release, or get
  // labelled as coming from an older one, once a fallback is in play.
  it('keeps every desktop the latest release covers on the latest release', () => {
    const built = withEarlier(OS.MAC, ARCH.ARM64);
    expect(built.primary.url).toContain('/v1.5.3/');
    expect(built.fromRelease).toBeUndefined();
    for (const entry of built.platforms.filter((candidate) => candidate.os !== OS.WINDOWS)) {
      expect(entry.primary.url, entry.osName).toContain('/v1.5.3/');
      expect(entry.fromRelease).toBeUndefined();
    }
    expect(built.platforms.find((entry) => entry.os === OS.WINDOWS).fromRelease.version).toBe(
      '1.5.2'
    );
  });

  // Breaks: the fallback picks a release published AFTER the latest (one not
  // marked Latest yet), or the latest itself, as the "older" one.
  it('only ever falls back to an older release', () => {
    const newer = releaseWithWindows({ tag: 'v1.6.0-rc', publishedAt: '2026-12-20T00:00:00Z' });
    const built = withEarlier(OS.WINDOWS, ARCH.X64, [newer, ...earlier]);
    expect(built.fromRelease.version).toBe('1.5.2');
    expect(withEarlier(OS.WINDOWS, ARCH.X64, [newer]).kind).toBe(VIEW.UNAVAILABLE);
  });

  // Breaks: no older release with the installer (or the list could not be
  // had) produces a broken button instead of the existing unavailable view.
  it('stays unavailable when no older release has an installer', () => {
    for (const list of [
      [],
      [releaseWithoutWindows({ tag: 'v1.5.2', publishedAt: '2026-12-03T00:00:00Z' })],
    ]) {
      const built = withEarlier(OS.WINDOWS, ARCH.X64, list);
      expect(built.kind).toBe(VIEW.UNAVAILABLE);
      expect(built.primary).toBeNull();
      expect(built.fromRelease).toBeUndefined();
      expect(built.platforms.find((entry) => entry.os === OS.WINDOWS).primary).toBeNull();
    }
  });
});

describe('toLink', () => {
  // Breaks if the combined Windows installer stops saying it covers ARM too.
  it('names what a universal file covers per OS', () => {
    const exe = classifyAsset({
      name: 'Sarv.Inbox.Setup.1.2.2.exe',
      size: 5,
      browser_download_url: 'u',
    });
    expect(toLink(exe).detail).toBe('64-bit Intel/AMD and ARM');
  });
});
