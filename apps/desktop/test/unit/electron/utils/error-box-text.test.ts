import { describe, expect, it } from 'vitest';

import { errorBoxText } from '../../../../electron/utils/error-box-text';

/**
 * The text of an error box main shows a person (CASA 6.2.1). What breaks if
 * this file fails: a release shows an error's own message — a file path with
 * the user's name in it, a server's reply, the system's reason — or a
 * developer loses the real reason in a dev build.
 */

const FIXED = 'Sarv Inbox could not do the thing.';
const withPath = Object.assign(new Error("EACCES: permission denied, open '/Users/alice-sentinel/x'"), { code: 'EACCES' });

describe('errorBoxText', () => {
  // THE rule: a release never shows an error's text, whatever was thrown.
  it('is the fixed text in a release, whatever was thrown', () => {
    for (const error of [withPath, new Error(''), 'a thrown string', null, undefined, { message: 'not an Error' }]) {
      expect(errorBoxText(error, { releaseBundle: true, fixed: FIXED })).toBe(FIXED);
    }
  });

  // Breaks: a developer is told only that it failed, not why.
  it("is the error's message in a dev build", () => {
    expect(errorBoxText(withPath, { releaseBundle: false, fixed: FIXED })).toBe(withPath.message);
  });

  // Breaks: a dev box is empty, or shows "[object Object]", for a throw that
  // carries no message.
  it('falls back to the fixed text in a dev build when there is no message to show', () => {
    for (const error of [new Error(''), 'a thrown string', null, undefined, { message: 'not an Error' }]) {
      expect(errorBoxText(error, { releaseBundle: false, fixed: FIXED })).toBe(FIXED);
    }
  });
});
