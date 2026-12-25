/**
 * What may come out of an extension archive: the one rule the app installs with
 * (extension-marketplace.ts) and the build seeds default extensions with
 * (scripts/extension-seed.mjs). Plain ESM with no imports, so the build script
 * can load it straight from `node`; extension-archive-rules.d.mts carries its types.
 */

/**
 * The paths an archive may contribute: the manifest, its compiled scripts, its
 * panel pages, icon, readme and licence. The panel folder holds what a panel page
 * is made of and nothing else; the page itself is served under the panel scheme's
 * own policy (extension-panel-protocol.ts), whatever it came from. Author-facing
 * layout: docs/EXTENSIONS.md, "What goes in the archive".
 */
const ALLOWED_FILE =
  /^(?:\.\/)?(?:sarvinbox-extension\.json|dist\/[\w.-]+\.js|panel\/[\w.-]+\.(?:html|css|js|svg|png)|icon\.svg|README\.md|LICENSE)$/;

/**
 * The folder entries a well-formed archive carries. The publisher packs from a
 * staging folder (`tar -czf … -C … .`), so tar records `./`, `./dist/` and `./panel/` as entries
 * of their own beside the files. They can create nothing the file allowlist does not
 * already permit, and counting them as unexpected made every ordinary install warn.
 */
const ALLOWED_FOLDER = /^(?:\.|\.\/|(?:\.\/)?(?:dist|panel)\/)$/;

/**
 * Entry types that are plain files. A path allowlist says nothing about type: a
 * symbolic or hard link named `dist/index.js` would be unpacked as that link,
 * pointing wherever its author chose on the computer doing the unpacking. A device
 * or a FIFO is nothing an extension ships either.
 */
const FILE_TYPES = new Set(['File', 'OldFile', 'ContiguousFile']);

/**
 * The tar `filter`: an allowlisted path of the right kind, a plain file or one of
 * the expected folders. `entry` is tar's ReadEntry; only its `type` is read.
 */
export function isAllowedArchiveEntry(path, entry) {
  const normalized = String(path).replace(/\\/g, '/');
  const type = entry?.type;
  if (ALLOWED_FOLDER.test(normalized)) return type === 'Directory';
  return ALLOWED_FILE.test(normalized) && FILE_TYPES.has(type);
}

/**
 * The panel pages a manifest names that are not there, as the manifest writes them.
 *
 * An archive carries more than it is allowed to unpack, so a panel kept outside the
 * expected layout is dropped, and the extension installs with a panel that opens on
 * "Panel file not found". Asked before anything is installed, that is a refusal; asked
 * about a copy an older build installed, it says the copy has to be installed again.
 *
 * `manifest` is a stranger's JSON, so nothing about its shape is assumed: what is not
 * a panel with a page is the loader's to refuse. `hasFile` answers for a path inside
 * the extension's folder.
 */
export function missingPanelPages(manifest, hasFile) {
  const panels = manifest?.contributes?.panels;
  if (!Array.isArray(panels)) return [];
  return panels
    .map((panel) => panel?.entry)
    .filter((entry) => typeof entry === 'string' && entry !== '' && !hasFile(entry));
}
