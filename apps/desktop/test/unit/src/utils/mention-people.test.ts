// @vitest-environment happy-dom
// Whom an "@" in a message offers, and in which order. If these fail, a mail goes
// to the wrong person, or somebody who is on the message cannot be mentioned.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { searchContactSuggestions, type ContactSuggestion } from '../../../../src/utils/contact-suggestions';
import { mentionCandidates, mentionedEntries, mentionText, peopleInFields, type MentionPerson } from '../../../../src/utils/mention-people';

const contact = (email: string, name: string | null = null, displayName: string | null = null): ContactSuggestion =>
  ({ id: email, email, name, displayName, emailCount: 1 });
const emails = (people: { email: string }[]) => people.map(({ email }) => email);

const list = vi.fn();
beforeEach(() => {
  list.mockReset();
  vi.stubGlobal('window', { electronAPI: { contacts: { list } } });
});

describe('the order of the contacts', () => {
  // Breaks: the "@" list and the To field rank people differently.
  it('asks the contact directory for its own ranking', async () => {
    list.mockResolvedValue({ success: true, data: { contacts: [contact('a@x.example'), contact('b@x.example')] } });
    expect(emails(await searchContactSuggestions('x.ex'))).toEqual(['a@x.example', 'b@x.example']);
    expect(list).toHaveBeenCalledWith({ limit: 15, offset: 0, search: 'x.ex', sortBy: 'relevance', sortOrder: 'desc' });
  });

  // Breaks: somebody whose surname merely contains the text stands before the person typed.
  it('puts the exact address, then a name, then an address that starts with the text first', async () => {
    list.mockResolvedValue({ success: true, data: { contacts: [
      contact('team@x.example', 'Team Abhi'), contact('abhi.k@x.example', 'Kumar'), contact('s@x.example', 'Abhilash Kurian'),
      contact('abhinav@x.example', 'Abhinav Rao'), contact('abhi', 'Zed'),
    ] } });
    expect(emails(await searchContactSuggestions('Abhi'))).toEqual(['abhi', 'abhinav@x.example', 's@x.example', 'abhi.k@x.example', 'team@x.example']);
  });

  // Breaks: one failed look-up counts as "nobody has this name", and the contacts are not asked again.
  it('fails when main could not read the contacts, without main’s words, and is empty when nobody fits', async () => {
    list.mockResolvedValue({ success: false, error: 'SENTINEL' });
    await expect(searchContactSuggestions('abhi')).rejects.toThrow('The contacts could not be read');
    list.mockResolvedValue({ success: true, data: undefined });
    expect(await searchContactSuggestions('abhi')).toEqual([]);
  });
});

describe('peopleInFields', () => {
  // Breaks: somebody in Cc twice, or in To and Cc, is offered twice.
  it('has everybody once, with the first field they are in', () => {
    expect(peopleInFields([
      ['To', ['"Rao, Priya" <Priya@x.example>']],
      ['Cc', ['Abhilash Kurian <abhi@x.example>', 'priya@x.example', '']],
      ['Bcc', ['quiet@x.example']],
    ])).toEqual([
      { email: 'priya@x.example', name: null, displayName: 'Rao, Priya', field: 'To' },
      { email: 'abhi@x.example', name: null, displayName: 'Abhilash Kurian', field: 'Cc' },
      { email: 'quiet@x.example', name: null, displayName: null, field: 'Bcc' },
    ]);
  });

  // Breaks: in a reply the AI drafted, which has bare addresses, "@meera" finds nobody and the text says "@P.rao".
  it('takes the name from the message when the field has only the address', () => {
    expect(peopleInFields([
      ['To', ['p.rao@x.example']], ['Cc', ['Boss <boss@x.example>']], [undefined, ['Meera Rao <p.rao@x.example>', 'Somebody Else <boss@x.example>']],
    ])).toEqual([
      { email: 'p.rao@x.example', name: null, displayName: 'Meera Rao', field: 'To' },
      { email: 'boss@x.example', name: null, displayName: 'Boss', field: 'Cc' },
    ]);
  });
});

describe('mentionCandidates', () => {
  const people: MentionPerson[] = [
    { email: 'priya@x.example', name: null, displayName: 'Priya Rao', field: 'To' },
    { email: 'abhi@x.example', name: null, displayName: 'Abhilash Kurian', field: 'Cc' },
    { email: 'abhay@x.example', name: null, displayName: 'Abhay', field: 'Bcc' },
  ];

  // THE report: somebody in Cc who is no contact yet was not offered at all.
  it('offers a person of the message who is no contact, after the contacts', () => {
    const found = mentionCandidates('abhi', [contact('abhinav@x.example', 'Abhinav')], people);
    expect(found.map(({ email, field }) => [email, field])).toEqual([['abhinav@x.example', undefined], ['abhi@x.example', 'Cc']]);
  });

  // Breaks: being on the message changes the order of the contacts, or shows a person twice.
  it('keeps the order of the contacts and marks who gets the message', () => {
    const found = mentionCandidates('ab', [contact('abhinav@x.example'), contact('Abhi@x.example', 'abhilash')], people.slice(0, 2));
    expect(found.map(({ email, field }) => [email, field])).toEqual([['abhinav@x.example', undefined], ['Abhi@x.example', 'Cc']]);
  });

  // Breaks: ten contacts push the person on the message out of the list.
  it('keeps room for them in a full list', () => {
    const many = Array.from({ length: 15 }, (_, i) => contact(`abhi${i}@x.example`));
    const found = mentionCandidates('abhi', many, people);
    expect(found).toHaveLength(10);
    expect(found.at(-1)!.email).toBe('abhi@x.example');
  });

  // THE report again, with many contacts of one name: the person in Cc is the 12th of 15 found, and ten are shown.
  it('offers a person of the message whom the contacts rank far down', () => {
    const many = Array.from({ length: 15 }, (_, i) => contact(i === 11 ? 'abhi@x.example' : `abhi${i}@x.example`));
    const found = mentionCandidates('abhi', many, people);
    expect(found).toHaveLength(10);
    expect(found.at(-1)).toMatchObject({ email: 'abhi@x.example', field: 'Cc' });
    expect(emails(found.slice(0, 9))).toEqual(emails(many.slice(0, 9)));
  });

  // THE report in a plain Reply: somebody who was only in Cc of the message is no contact, and nobody was offered.
  it('offers who is on the answered message without a field, and leaves the contacts their half of the list', () => {
    const onMessage = peopleInFields([['To', ['priya@y.example']], [undefined, ['Abhilash Kurian <abhi@x.example>', 'priya@y.example']]]);
    expect(onMessage).toEqual([
      { email: 'priya@y.example', name: null, displayName: null, field: 'To' },
      { email: 'abhi@x.example', name: null, displayName: 'Abhilash Kurian', field: undefined },
    ]);
    expect(emails(mentionCandidates('', [], onMessage))).toEqual(['priya@y.example', 'abhi@x.example']);
    expect(emails(mentionCandidates('abhi', [contact('abhi@other.example')], onMessage))).toEqual(['abhi@other.example', 'abhi@x.example']);
    const crowd = peopleInFields([[undefined, Array.from({ length: 30 }, (_, i) => `abhi${i}@x.example`)]]);
    const many = Array.from({ length: 15 }, (_, i) => contact(`abhi${i}@y.example`));
    expect(emails(mentionCandidates('abhi', many, crowd)).map((email) => email.split('@')[1])).toEqual([...Array(5).fill('y.example'), ...Array(5).fill('x.example')]);
    expect(mentionCandidates('abhi', many.slice(0, 2), crowd)).toHaveLength(10);
  });

  // Breaks: "@sa" in a mail to a team at sarv.example lists the whole team, and nobody whose name starts with it.
  it('does not take the domain of an address for a name', () => {
    const team = Array.from({ length: 12 }, (_, i): MentionPerson => ({ email: `p${i}@sarv.example`, name: null, displayName: null, field: 'To' }));
    const sandeep: MentionPerson = { email: 'sandeep@sarv.example', name: null, displayName: null, field: 'Cc' };
    expect(emails(mentionCandidates('sa', [contact('sara@y.example')], [...team, sandeep]))).toEqual(['sara@y.example', 'sandeep@sarv.example']);
    expect(mentionCandidates('p1@sarv', [], [...team, sandeep])).toHaveLength(1);
  });

  // Breaks: somebody in Bcc is missing for a typed name too, though only the bare "@" hides them.
  it('finds who is in Bcc once a name is typed', () => {
    expect(mentionCandidates('abhay', [], people)).toMatchObject([{ email: 'abhay@x.example', field: 'Bcc' }]);
  });

  // Breaks: a mail to forty people covers the window with a bare "@".
  it('shows ten people at most', () => {
    const crowd = Array.from({ length: 12 }, (_, i): MentionPerson => ({ email: `abhi${i}@x.example`, name: null, displayName: null, field: 'To' }));
    expect(mentionCandidates('', [], crowd)).toHaveLength(10);
    expect(mentionCandidates('abhi', [], crowd)).toHaveLength(10);
  });

  // Breaks: a bare "@" names somebody in Bcc to everybody who reads over the shoulder, or shows nobody.
  it('shows the people of the message, without Bcc, before there is a name to search', () => {
    expect(emails(mentionCandidates('', [], people))).toEqual(['priya@x.example', 'abhi@x.example']);
    expect(emails(mentionCandidates('a', [], people))).toEqual(['abhi@x.example']);
    expect(emails(mentionCandidates('k', [], people))).toEqual(['abhi@x.example']); // the surname
  });

  // Breaks: "@kurian abhi" or a name typed without its accents finds nobody.
  it('needs every word, in any order, whatever case and accents', () => {
    expect(emails(mentionCandidates('KURIAN abhi', [], people))).toEqual(['abhi@x.example']);
    expect(mentionCandidates('abhi verma', [], people)).toEqual([]);
    expect(mentionCandidates('jose', [], [{ email: 'j@x.example', name: null, displayName: 'José' }])).toHaveLength(1);
  });
});

describe('mentionText', () => {
  // Breaks: a click on the mention in the received mail writes to another address.
  it.each([
    [{ email: 'abhi@x.example', name: 'abhilash KURIAN', displayName: null }, '@Abhilash Kurian', 'mailto:abhi@x.example'],
    [{ email: 'abhi@x.example', name: 'x', displayName: 'abhi (sales)' }, '@abhi (sales)', 'mailto:abhi@x.example'],
    // Without a name: what the list shows for them.
    [{ email: 'abhi+a@x.example', name: null, displayName: null }, '@Abhi+a', 'mailto:abhi+a@x.example'],
    [{ email: 'a?b&c@x.example', name: 'A', displayName: null }, '@A', 'mailto:a%3Fb%26c@x.example'],
    // THE trap: a stranger's address that reads like a web address became a link to their site.
    [{ email: 'evil.example/login@x.example', name: 'A', displayName: null }, '@A', 'mailto:evil.example%2Flogin@x.example'],
    [{ email: 'evil.example:443@x.example', name: 'A', displayName: null }, '@A', 'mailto:evil.example%3A443@x.example'],
    [{ email: 'evil.example/?x#y@x.example', name: 'A', displayName: null }, '@A', 'mailto:evil.example%2F%3Fx%23y@x.example'],
  ])('writes %j', (person, text, href) => {
    expect(mentionText(person)).toEqual({ text, href });
  });
});

describe('mentionedEntries', () => {
  const link = (email: string, text?: string) => {
    const mention = mentionText({ email, name: 'X', displayName: null });
    return `<a class="y" href="${mention.href.replace(/&/g, '&amp;')}">${text ?? mention.text}</a>`;
  };
  // Breaks: changing from Reply to Reply All drops somebody the text speaks to, or keeps somebody nobody mentions.
  it('finds the recipients the text mentions, whatever their case and characters', () => {
    const html = `<p>${['Abhi@x.example', 'a&b@x.example', 'info@münchen.example'].map((email) => link(email)).join(' ')}</p>`;
    const entries = ['"Kurian, Abhi" <abhi@x.example>', 'a&b@x.example', 'info@münchen.example', 'bhi@x.example', 'Priya <priya@x.example>'];
    expect(mentionedEntries(entries, html)).toEqual(entries.slice(0, 3));
    expect(mentionedEntries(entries, '')).toEqual([]);
  });

  // THE extra recipient: an address that is only written in the text kept its owner in To.
  it('leaves out an address that is only written there', () => {
    expect(mentionedEntries(['abhi@x.example'], `<p>${link('abhi@x.example', 'abhi@x.example')} must not know</p>`)).toEqual([]);
  });
});
