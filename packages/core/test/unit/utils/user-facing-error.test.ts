import { readFileSync } from 'fs';
import { resolve } from 'path';

import { describe, expect, it, vi } from 'vitest';

import { AttachmentSizeLimitError } from '../../../src/imap/attachment-size-limit';
import { STARTTLS_UNAVAILABLE } from '../../../src/imap/imap-errors';
import { PLAINTEXT_NOT_ALLOWED } from '../../../src/utils/connection-security';
import { CERTIFICATE_UNTRUSTED } from '../../../src/utils/tls';
import { FAILURE_CODES, isUserFacingError, UserFacingError } from '../../../src/utils/user-facing-error';

// CASA 6.2.1: an IPC answer shows the user either a sentence our code wrote
// for them (a UserFacingError) or a fixed sentence — never a library's error
// text. What breaks if this file fails: a validation sentence the user needs
// ("Type the exact confirmation…") is replaced by a generic one, or worse, a
// plain Error (whose message can quote a server or a path) is taken for one
// written for the user and shown as it is.

describe('UserFacingError', () => {
  // Breaks: the sentence or the code the renderer branches on is lost.
  it('keeps its sentence and code, and names itself', () => {
    const error = new UserFacingError('Type the exact confirmation.', { code: FAILURE_CODES.ALREADY_IN_PROGRESS });
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('Type the exact confirmation.');
    expect(error.code).toBe('ALREADY_IN_PROGRESS');
    expect(error.name).toBe('UserFacingError');
    expect(new UserFacingError('No code.').code).toBeUndefined();
  });

  // Breaks: prose (or an id) put in `code` reaches the window as a "code".
  it.each(['contains spaces', '', 'x'.repeat(49), 'acct-me@example.test'])('drops a code that is not an identifier (%j)', (code) => {
    expect(new UserFacingError('Sentence.', { code }).code).toBeUndefined();
  });

  // Breaks: the brand shows up in a log line, a JSON dump or a structured
  // clone, or the error carries the library error it replaced.
  it('keeps its brand out of enumeration and carries no cause', () => {
    const error = new UserFacingError('Sentence.', { code: 'X' });
    const symbols = Object.getOwnPropertySymbols(error);
    expect(symbols).toHaveLength(1);
    expect(symbols.every((symbol) => !Object.prototype.propertyIsEnumerable.call(error, symbol))).toBe(true);
    expect(Object.getOwnPropertySymbols({ ...error })).toEqual([]);
    expect(JSON.parse(JSON.stringify(error))).toEqual({ name: 'UserFacingError', code: 'X' });
    expect('cause' in error).toBe(false);
  });
});

describe('isUserFacingError', () => {
  // Breaks: a subclass written for the user (AccountUnavailableError) is not
  // recognised and shows the generic fallback instead of its sentence.
  it('recognises the class and its subclasses', () => {
    class AccountGone extends UserFacingError {}
    expect(isUserFacingError(new UserFacingError('Sentence.'))).toBe(true);
    expect(isUserFacingError(new AccountGone('Gone.'))).toBe(true);
  });

  // Breaks: a library error, or anything merely shaped like ours, is shown as written.
  it.each([
    ['a plain Error', new Error('NO [AUTHENTICATIONFAILED] imap.example.test said no')],
    ['an error with a code', Object.assign(new Error('ENOENT: /Users/me/file'), { code: 'ENOENT' })],
    ['an object named like ours', { name: 'UserFacingError', message: 'looks ours' }],
    ['a string', 'Sentence.'],
    ['null', null],
    ['undefined', undefined],
  ])('rejects %s', (_label, value) => {
    expect(isUserFacingError(value)).toBe(false);
  });

  // Breaks: an empty or blank "sentence" replaces the handler's fallback with nothing.
  it('rejects one with no words to show', () => {
    expect(isUserFacingError(new UserFacingError(''))).toBe(false);
    expect(isUserFacingError(new UserFacingError('   '))).toBe(false);
  });

  // Breaks: an error built by another copy of this module (a second bundle,
  // the desktop app's dist vs a test's source import) is not recognised —
  // `instanceof` alone would say no, and its sentence would be lost.
  it('recognises an error from another copy of the module', async () => {
    vi.resetModules();
    const other = await import('../../../src/utils/user-facing-error');
    expect(other.UserFacingError).not.toBe(UserFacingError);
    const foreign = new other.UserFacingError('From the other copy.', { code: 'X' });
    expect(foreign).not.toBeInstanceOf(UserFacingError);
    expect(isUserFacingError(foreign)).toBe(true);
    expect(other.isUserFacingError(new UserFacingError('From this copy.'))).toBe(true);
  });
});

describe('FAILURE_CODES', () => {
  // Breaks: the renderer compares against a code main no longer sends.
  it('spells every code as its own key, and cannot be changed at run time', () => {
    for (const [key, value] of Object.entries(FAILURE_CODES)) expect(value).toBe(key);
    expect(Object.isFrozen(FAILURE_CODES)).toBe(true);
  });

  // Breaks: an answer's code and the code the error carried (and the
  // window's security banners read) drift apart.
  it('reuses the codes the security refusals and the size limit already carry', () => {
    expect(FAILURE_CODES.CERTIFICATE_UNTRUSTED).toBe(CERTIFICATE_UNTRUSTED);
    expect(FAILURE_CODES.STARTTLS_UNAVAILABLE).toBe(STARTTLS_UNAVAILABLE);
    expect(FAILURE_CODES.PLAINTEXT_NOT_ALLOWED).toBe(PLAINTEXT_NOT_ALLOWED);
    expect(FAILURE_CODES.ATTACHMENT_SIZE_LIMIT).toBe(new AttachmentSizeLimitError().code);
  });
});

describe('the @sarvinbox/core/user-facing-error entry point', () => {
  // Breaks: apps/desktop/src/utils/local-calendar.ts, shared by the renderer and
  // the main process, cannot import the class by its package path in main (the
  // main bundle resolves it through these exports; it has no renderer alias).
  it('is published, and exports the same class and checks', async () => {
    const pkg = JSON.parse(readFileSync(resolve(__dirname, '../../../package.json'), 'utf8')) as {
      exports: Record<string, unknown>;
    };
    const tsup = readFileSync(resolve(__dirname, '../../../tsup.config.ts'), 'utf8');
    expect(pkg.exports['./user-facing-error']).toBeDefined();
    expect(tsup).toContain('src/user-facing-error.ts');

    const entry = await import('../../../src/user-facing-error');
    expect(entry.FAILURE_CODES).toEqual(FAILURE_CODES);
    // Recognised both ways: main has this copy and the barrel's.
    expect(isUserFacingError(new entry.UserFacingError('Choose a valid timezone.'))).toBe(true);
    expect(entry.isUserFacingError(new UserFacingError('Choose a valid timezone.'))).toBe(true);
  });
});
