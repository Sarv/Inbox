import { labelFolderPaths } from '@sarvinbox/core/label-folders';
import { describe, expect, it } from 'vitest';

// What breaks if this file fails (LT-128): a label with "Show in webmail" is in
// the sidebar twice, as label "Members" and as folder "INBOX.Members"; or a
// folder of the user's own is hidden with it, and the mail in it with that.

const folders = (...paths: string[]) => ['INBOX', ...paths].map((path) => ({ path }));
const hidden = (list: Array<{ path: string }>, ...labels: string[]) => [...labelFolderPaths(list, labels)].sort();

describe('the folders that are the user\'s labels', () => {
  it('are found below INBOX on a server that parts names with a dot', () => {
    const list = folders('INBOX.Members', 'INBOX.Members.2026', 'INBOX.Trash', 'INBOX.v1-2');
    expect(hidden(list, 'Members', 'Members/2026', 'v1.2')).toEqual(['INBOX.Members', 'INBOX.Members.2026', 'INBOX.v1-2']);
  });

  it('are found without an INBOX root, with a dot or a slash', () => {
    expect(hidden(folders('Members', 'Members.2026', 'Trash'), 'members', 'Members/2026')).toEqual(['Members', 'Members.2026']);
    expect(hidden(folders('Members', 'Members/2026', 'Trash'), 'Members', 'members/2026')).toEqual(['Members', 'Members/2026']);
  });

  // An earlier version sent the label's name as it is.
  it('include one that was created with a slash on a server that uses a dot', () => {
    expect(hidden(folders('INBOX.Members/2026', 'INBOX.Trash'), 'Members/2026')).toEqual(['INBOX.Members/2026']);
  });

  // The user's own "INBOX/Clients" beside the label's "Clients", and "v1.2"
  // beside the label "v1/2", stay in the list.
  it('are no folder of the user\'s own with a similar name', () => {
    expect(hidden(folders('INBOX/Clients', 'Clients', 'v1.2', 'v1/2', 'Clients old'), 'Clients', 'v1/2')).toEqual(['Clients', 'v1/2']);
    expect(hidden(folders('Clients'), 'Suppliers')).toEqual([]);
    expect(hidden([], 'Clients')).toEqual([]);
  });
});
