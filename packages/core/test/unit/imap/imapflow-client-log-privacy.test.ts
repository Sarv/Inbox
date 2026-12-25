import { EventEmitter } from 'events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs, type CapturedLogs } from '../../../src/test-support/log-capture';
import { getLogLevel, setLogLevel, setLogSink } from '../../../src/utils/logger';

// A mail server's refusal is the server's text: it can quote the command we
// sent, a folder the user named, or an address. app.log ships with bug reports,
// so every failure line of the IMAP client may say only WHAT failed and its
// code or class. What breaks if a test here fails: that text is in the log.

const SENTINEL = 'Clients/Acme-Sentinel for owner@example.com';
const refusal = (extra: object = {}) => Object.assign(new Error(`Command failed: NO ${SENTINEL}`), extra);

let inner: FakeFlow;

class FakeFlow extends EventEmitter {
  usable = true;
  capabilities = new Map<string, boolean>();
  mailbox = { path: 'INBOX', exists: 3, uidNext: 10, uidValidity: 1 };
  failWith: unknown = refusal();
  constructor() {
    super();
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    inner = this;
  }
  stats() { return { sent: 0, received: 0 }; }
  async connect() {}
  close() {}
  async noop() { throw this.failWith; }
  async messageFlagsAdd(): Promise<unknown> { throw this.failWith; }
  async search(): Promise<unknown> { throw this.failWith; }
  async fetchAll(): Promise<unknown> { throw this.failWith; }
  async list(): Promise<unknown> { throw this.failWith; }
}

vi.mock('imapflow', () => ({ ImapFlow: FakeFlow }));

const { ImapFlowClient } = await import('../../../src/imap/imapflow-client');

let logs: CapturedLogs;
let client: InstanceType<typeof ImapFlowClient>;

beforeEach(async () => {
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
  client = new ImapFlowClient();
  client.on('error', () => {});
  await client.connect({ host: 'imap.example.com', port: 993, secure: true, username: 'u', password: 'p', authMethod: 'password' } as never);
  (client as unknown as { currentFolder: string }).currentFolder = 'INBOX';
});
afterEach(() => {
  logs.stop();
  vi.unstubAllEnvs();
});

/** Something was logged about it (a silent client would pass every check), and nothing the server said. */
function expectOneQuietLine(needle: string, cause: string): void {
  const lines = logs.containing(needle);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain(cause);
  expect(logs.lines.filter((line) => line.includes('Sentinel') || line.includes('owner@'))).toEqual([]);
}

describe('ImapFlowClient failure lines', () => {
  it('names a failed keep-alive by its cause', async () => {
    inner.failWith = refusal({ code: 'ECONNRESET' });
    await expect(client.noop()).resolves.toBe(false);
    expectOneQuietLine('NOOP failed', 'ECONNRESET');
  });

  it('names a dropped connection, and any other client error, without its text', () => {
    inner.emit('error', refusal({ message: `socket closed: ${SENTINEL}`, code: 'ECONNRESET' }));
    expectOneQuietLine('IMAP connection error', 'ECONNRESET');
    inner.emit('error', new TypeError(SENTINEL));
    expectOneQuietLine('IMAP error (ImapFlow)', 'TypeError');
  });

  it('names a refused "mark as read" on fetch', async () => {
    inner.fetchAll = async () => [{ uid: 1, seq: 1, flags: new Set(), size: 1 }];
    await client.fetchMessages('1', { markSeen: true });
    expectOneQuietLine('markSeen failed', 'Error');
  });

  it('names a failed batch of flags', async () => {
    await client.fetchFlagsOnly([1, 2], undefined, 'INBOX');
    expectOneQuietLine('Batched FLAGS fetch failed', 'Error');
  });

  it('names a rejected SEARCH ALL, and a refused one, and lists the mailbox another way', async () => {
    inner.fetchAll = async () => [{ uid: 4 }];
    await expect(client.fetchAllUIDs('INBOX')).resolves.toEqual([4]);
    expectOneQuietLine('UID SEARCH ALL failed (rejected)', 'Error');
    inner.search = async () => false;
    await expect(client.fetchAllUIDs('INBOX')).resolves.toEqual([4]);
    expectOneQuietLine('UID SEARCH ALL was refused', 'falling back');
  });

  it('names a failed keyword check', async () => {
    vi.stubEnv('SARV_DEBUG_KEYWORDS', '1');
    inner.messageFlagsAdd = async () => true;
    await client.addFlags([1], ['Invoices']);
    expectOneQuietLine('keyword verify FETCH failed', 'Error');
  });
});

// "No answer" to LIST is not "no folders": the folder sync removes what is
// missing from the list, so the user's folders would vanish from the sidebar.
describe('ImapFlowClient LIST answers', () => {
  it('throws when LIST gives no list', async () => {
    inner.list = async () => undefined;
    await expect(client.listFolders()).rejects.toMatchObject({ code: 'LIST_FAILED' });
    await expect(client.listMailboxPaths()).rejects.toMatchObject({ code: 'LIST_FAILED' });
    // Only the separator can be guessed: every server that nests has one.
    await expect(client.getHierarchyDelimiter()).resolves.toBe('/');
  });

  it('reads the folders, their paths and the separator from a list', async () => {
    inner.list = async () => [
      { path: 'Work', name: 'Work', delimiter: '.' },
      { path: 'INBOX', name: 'INBOX', delimiter: '.' },
      { path: 'Work.A', name: 'A', delimiter: '.', parentPath: 'Work' },
    ];
    expect((await client.listFolders()).map((f) => [f.path, f.children.map((c) => c.path)])).toEqual([['Work', ['Work.A']], ['INBOX', []]]);
    await expect(client.listMailboxPaths()).resolves.toEqual(['Work', 'INBOX', 'Work.A']);
    await expect(client.getHierarchyDelimiter()).resolves.toBe('.');
  });
});
