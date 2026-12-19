/*
 * Find source maps in a packed app.
 *
 * A source map hands anyone who unpacks app.asar the app's original, readable
 * source -- comments, internal names, the whole tree -- which is debug
 * material a release must not ship (CASA 6.2.1). The renderer's maps exist
 * only to be uploaded to Sentry and are deleted after the upload (and not
 * written at all without one: apps/desktop/vite.config.ts), but a failed
 * upload, a changed plugin or a `sourcemap: 'inline'` would ship them without
 * any build error. This is what notices.
 *
 * Pure: takes listings and a reader, returns what it found, so the rules are
 * testable without packing an app. scripts/verify-no-source-maps.mjs does the
 * reading.
 */

/**
 * Whether a file is a source map, by name.
 *
 * @param {string} file
 * @returns {boolean}
 */
export function isSourceMapFile(file) {
  return /\.map$/i.test(file);
}

/** The scripts and stylesheets a bundler may end with an inline map. */
const MAPPABLE = /\.(?:c|m)?js$|\.css$/i;

const URL_KEY = 'sourceMappingURL=';

/**
 * Whether a script or stylesheet ends with an inline (data: URL) source map,
 * the whole map, sources included, in its last comment. Only a trailing
 * `//# sourceMappingURL=data:` (or `/*# … *\/`) line counts: bundled code that
 * merely mentions the text (a stack-trace library's parser) does not.
 * Linear in the text: lastIndexOf, never a backtracking pattern over it.
 *
 * @param {string} text
 * @returns {boolean}
 */
export function hasInlineSourceMap(text) {
  const at = text.lastIndexOf(URL_KEY);
  if (at === -1) return false;
  if (!text.startsWith('data:', at + URL_KEY.length)) return false;
  const lineStart = text.lastIndexOf('\n', at) + 1;
  if (!/^(?:\/\/|\/\*)\s*[#@]\s*$/.test(text.slice(lineStart, at))) return false;
  const lineEnd = text.indexOf('\n', at);
  return lineEnd === -1 || text.slice(lineEnd).trim() === '';
}

/**
 * Every source map one packed app would ship.
 *
 * @param {{
 *   archiveFiles: string[],
 *   readArchive: (file: string) => string,
 *   resourceFiles: string[],
 *   readResource: (file: string) => string,
 * }} app `archiveFiles`: paths inside app.asar; `readArchive`: one of them as
 *   text; `resourceFiles`: paths of the files beside app.asar on disk
 *   (app.asar.unpacked, extra resources), relative to the resources folder;
 *   `readResource`: one of those as text, read from disk.
 * @returns {string[]} What was found, `app.asar/…` for files in the archive.
 */
export function shippedSourceMaps({ archiveFiles, readArchive, resourceFiles, readResource }) {
  /** @type {string[]} */
  const found = [];
  for (const file of archiveFiles) {
    if (isSourceMapFile(file)) found.push(`app.asar/${file}`);
    else if (MAPPABLE.test(file) && hasInlineSourceMap(readArchive(file))) found.push(`app.asar/${file} (inline source map)`);
  }
  // Beside the archive too: the default extensions' bundles
  // (default-extensions/*/dist/index.js), the optional ClamAV scanner
  // (optional-extensions/clamav-scan/index.js) and app.asar.unpacked are
  // scripts a bundler can end with an inline map just the same.
  for (const file of resourceFiles) {
    if (isSourceMapFile(file)) found.push(file);
    else if (MAPPABLE.test(file) && hasInlineSourceMap(readResource(file))) found.push(`${file} (inline source map)`);
  }
  return found;
}
