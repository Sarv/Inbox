import { basename, resolve, sep, win32 } from 'path';

import sanitize from 'sanitize-filename';

/**
 * Path-safety helpers for turning UNTRUSTED, attacker-controlled names (e.g.
 * attachment filenames straight from MIME headers) into safe on-disk paths.
 *
 * A malicious email can set an attachment filename like
 * "../../../../Library/Application Support/Sarv Inbox/db-key.bin" (or the
 * Windows "..\\..\\x" form). Writing that under a cache dir with a naive
 * `path.join` lets the write escape the directory and clobber arbitrary files.
 * Always run untrusted names through `safeFilename` and build the final path
 * with `resolveWithinDir`.
 */

/**
 * Reduce an untrusted filename to a safe, single-segment basename. We lean on the
 * mature `sanitize-filename` package (per CLAUDE.md: prefer a battle-tested lib
 * over hand-rolled regex) — it strips illegal/control/reserved chars, path
 * separators, and trailing dots/spaces, and truncates to 255 bytes. `basename`
 * first drops any directory component so legit names keep their last segment.
 * Falls back to `fallback` when nothing usable remains.
 */
export function safeFilename(name: string | undefined | null, fallback = 'unnamed'): string {
  const cleaned = sanitize(basename(name ?? '')).trim();
  return cleaned || fallback;
}

/** The longest file name, in UTF-8 bytes, that `sanitize-filename` lets through and every file system the app runs on takes. */
const MAX_NAME_BYTES = 255;

/** How many bytes a code point takes in UTF-8 (a lone surrogate as U+FFFD, as `Buffer` writes it). */
function utf8Size(codePoint: number): number {
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  return codePoint < 0x10000 ? 3 : 4;
}

/**
 * The longest start of `text` that fits in `maxBytes` of UTF-8, never cutting
 * a character in two. Written here because the one library for it,
 * `truncate-utf8-bytes`, is only `sanitize-filename`'s own dependency.
 */
function truncateUtf8(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    bytes += utf8Size(char.codePointAt(0) as number);
    if (bytes > maxBytes) break;
    end += char.length;
  }
  return text.slice(0, end);
}

/**
 * `base` with `suffix` before its extension (everything from the last dot
 * that is not the first character, as `attachmentExtension` reads it), and
 * its stem cut to fit {@link MAX_NAME_BYTES}. When the extension alone does
 * not leave room for a character of stem, the name is returned whole, for the
 * sanitizer to cut at its end as it always has.
 */
function fitName(base: string, suffix: string): string {
  const dot = base.lastIndexOf('.');
  const extension = dot > 0 ? base.slice(dot) : '';
  const stem = base.slice(0, base.length - extension.length);
  if (Buffer.byteLength(base, 'utf8') + Buffer.byteLength(suffix, 'utf8') <= MAX_NAME_BYTES) {
    return `${stem}${suffix}${extension}`;
  }
  const cut = truncateUtf8(stem, MAX_NAME_BYTES - Buffer.byteLength(suffix, 'utf8') - Buffer.byteLength(extension, 'utf8'));
  return cut ? `${cut}${suffix}${extension}` : `${base}${suffix}`;
}

/**
 * An untrusted attachment name as the name of a file that is handed to the
 * OS — opened in the default app, saved to Downloads, offered in a save
 * dialog. The OS picks the app by the extension, so the extension is what
 * this must never change.
 *
 * {@link safeFilename}'s cleaning, with one difference: a name too long for
 * the file system is cut in its STEM. `sanitize-filename` cuts the end of the
 * name to 255 bytes, so `<83 CJK characters>ab.bat.txt` (263 bytes) came out
 * as `…ab.bat`: checked as text, written as a batch file. Here it is
 * `<81 of them>ab.bat.txt`. Names that fit come out exactly as
 * `safeFilename(path.win32.basename(name))` does: both separators are a
 * directory, whatever OS this runs on.
 *
 * `stemSuffix` goes between the stem and the extension (` (2)` for a second
 * copy in a folder), within the same limit.
 *
 * A caller that opens the file still compares `attachmentExtension` of the
 * result with the name's: a name that is one long "extension" cannot keep it,
 * and sanitizing drops characters an extension may end in (a trailing dot or
 * space, a control character), which no allow-listed extension contains.
 */
export function safeAttachmentFilename(name: string | undefined | null, fallback = 'attachment', stemSuffix = ''): string {
  const base = win32.basename(typeof name === 'string' ? name : '');
  const cleaned = safeFilename(fitName(base, ''), '') || fallback;
  return stemSuffix ? safeFilename(fitName(cleaned, stemSuffix), fallback) : cleaned;
}

/**
 * Join `name` onto `dir` and guarantee the resolved path stays inside `dir`.
 * Throws on any attempt to escape (path traversal). `name` should already have
 * been through `safeFilename`; this is the belt-and-suspenders containment check.
 * (No library cleanly covers path containment; this is stdlib-based, not regex.)
 */
export function resolveWithinDir(dir: string, name: string): string {
  const base = resolve(dir);
  const full = resolve(base, name);
  if (full !== base && !full.startsWith(base + sep)) {
    throw new Error(`Refusing unsafe path outside base directory: "${name}"`);
  }
  return full;
}
