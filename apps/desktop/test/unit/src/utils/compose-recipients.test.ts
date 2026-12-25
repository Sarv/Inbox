import { describe, expect, it } from 'vitest';

import { mergeRecipientEmails } from '../../../../src/utils/compose-recipients';

describe('mergeRecipientEmails', () => {
  // Breaks: an address typed but not yet committed as a chip is dropped from the send.
  it('adds a typed address that has not become a chip yet', () => {
    expect(mergeRecipientEmails('a@x.org, b@x.org', 'c@x.org')).toEqual(['a@x.org', 'b@x.org', 'c@x.org']);
  });

  // Breaks: half-typed text ("jo") is sent to as if it were an address.
  it('ignores typed text that is not an address, and blank entries', () => {
    expect(mergeRecipientEmails('a@x.org, ,', 'jo')).toEqual(['a@x.org']);
    expect(mergeRecipientEmails('', '')).toEqual([]);
  });

  // Breaks: a recipient in both the chips and the box gets the mail twice.
  it('lists each address once', () => {
    expect(mergeRecipientEmails('a@x.org', 'a@x.org')).toEqual(['a@x.org']);
    expect(mergeRecipientEmails('Ann <a@x.org>', 'A@x.org')).toEqual(['Ann <a@x.org>']);
  });

  // Breaks: two people typed with a semicolon, or a name with a comma, go out as one wrong address.
  it('reads typed text as the field does', () => {
    expect(mergeRecipientEmails('"Doe, Jane" <jane@x.org>', 'raj@x.org; Kim Lee <kim@x.org>')).toEqual(['"Doe, Jane" <jane@x.org>', 'raj@x.org', 'Kim Lee <kim@x.org>']);
  });

  // Breaks: an address typed almost right is gone from the draft instead of there to be corrected.
  it('keeps a half-typed address for the draft', () => {
    expect(mergeRecipientEmails('', 'raj@x.org, broken@')).toEqual(['raj@x.org', 'broken@']);
  });
});
