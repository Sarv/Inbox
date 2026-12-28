import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ options: [] as Array<Record<string, unknown>> }));
vi.mock('imapflow', async (original) => {
  const real = await original<typeof import('imapflow')>();
  return {
    ...real,
    ImapFlow: class {
      capabilities = new Map<string, boolean>();
      constructor(options: Record<string, unknown>) { h.options.push(options); }
      on() { /* not needed */ }
      async connect() { /* connected at once */ }
      close() { /* nothing open */ }
    },
  };
});

const { ImapFlowClient, WATCH_IDLE_DELAY_MS } = await import('../../../src/imap/imapflow-client');
const { __resetConnectionBudgets } = await import('../../../src/imap/connection-budget');

const config = { host: 'imap.example.test', port: 993, secure: true, username: 'u@example.test', password: 'pw', authMethod: 'password' as const };

beforeEach(() => { h.options.length = 0; __resetConnectionBudgets(); });

describe('how soon a connection listens for new mail again', () => {
  // THE regression: mail that came within 15 s of another mail, or of anything the
  // user did, was shown 13 to 17 s late.
  it('is short on the connection that watches the Inbox', async () => {
    await new ImapFlowClient().connect(config as never);
    expect(h.options[0].autoIdleDelay).toBe(WATCH_IDLE_DELAY_MS);
    expect(WATCH_IDLE_DELAY_MS).toBeLessThanOrEqual(2_000);
  });

  // Breaks: a pooled connection, which watches nothing, enters and leaves IDLE around every body it fetches.
  it('stays the library\'s own on a pooled connection', async () => {
    await new ImapFlowClient({ role: 'background' }).connect(config as never);
    expect(h.options[0]).not.toHaveProperty('autoIdleDelay');
  });

  // Breaks: a new version of the library renames the option, and the old wait is back without a word.
  it('is an option the installed library knows', async () => {
    const { ImapFlow } = await vi.importActual<typeof import('imapflow')>('imapflow');
    const flow = new ImapFlow({ host: 'imap.example.test', port: 993, auth: { user: 'u', pass: 'p' }, logger: false, autoIdleDelay: WATCH_IDLE_DELAY_MS });
    expect((flow as unknown as { autoIdleDelay: number }).autoIdleDelay).toBe(WATCH_IDLE_DELAY_MS);
  });
});
