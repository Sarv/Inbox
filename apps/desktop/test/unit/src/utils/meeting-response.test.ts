/** What the invitation card says about answers and refusals (audit CAL-D9, CAL-D20). */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { refusedInvitationText } from '../../../../src/utils/meeting-response';

describe('why an invitation is not on the calendar', () => {
  // Breaks: a new refusal reaches the reader in words written for organizers and developers.
  it('has a sentence for every refusal that is about the invitation', () => {
    const source = readFileSync(join(__dirname, '../../../../electron/services/local-calendar-refusals.ts'), 'utf8');
    const type = source.slice(source.indexOf('export type CalendarRefusalCode'), source.indexOf(';', source.indexOf('export type CalendarRefusalCode')));
    const codes = [...type.matchAll(/'([A-Z_]+)'/g)].map(match => match[1]!);
    expect(codes.length).toBeGreaterThan(25);
    // These are about the mailbox or the email, and main words them for the reader itself.
    const mains = ['NOT_READY', 'FOLDER_NOT_READ', 'AUTH_RECORD_UNREADABLE', 'AUTHENTICATION_FAILED', 'NO_INVITATION'];
    expect(codes.filter(code => refusedInvitationText(code, 'REQUEST') === null)).toEqual(mains);
    for (const code of codes.filter(value => !mains.includes(value))) {
      expect(refusedInvitationText(code, 'REQUEST')).not.toMatch(/UID|DTSTAMP|UTC|recurrence|attendee|delegated|import/i);
      expect(refusedInvitationText(code, 'CANCEL')).toMatch(/Your calendar was not changed/);
    }
  });

  it('tells what the email is when it is no invitation', () => {
    expect(refusedInvitationText('METHOD_UNSUPPORTED', 'reply')).toContain('an answer to a meeting invitation');
    // A ticket or a published event: nothing is wrong with it.
    for (const method of ['PUBLISH', null, undefined]) expect(refusedInvitationText('METHOD_UNSUPPORTED', method)).toContain('not a meeting invitation');
    expect(refusedInvitationText('METHOD_UNSUPPORTED', 'REQUEST')).toContain('could not be read');
  });

  it('leaves what it does not know to main', () => {
    for (const code of [undefined, 'constructor', 'NETWORK_UNREACHABLE']) for (const method of ['REQUEST', 'CANCEL']) expect(refusedInvitationText(code, method)).toBeNull();
  });
});
