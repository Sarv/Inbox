/**
 * An extension that is running and keeps failing.
 *
 * A workflow that threw on every message was neither logged nor shown: its result became
 * `{ success: false }`, nobody read it, and the Extensions page showed a green tick for an
 * extension that did nothing for any mail.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PROBLEMS_SHOWN_AFTER } from '../../../src/extensions/extension-host';
import { ExtensionManager } from '../../../src/extensions/extension-manager';
import { createInProcessChannelPair } from '../../../src/extensions/runtime/in-process-channel';
import { startExtensionSandbox, type ExtensionSandbox } from '../../../src/extensions/runtime/sandbox';
import type { ExtensionContext } from '../../../src/extensions/types';
import { captureLogs } from '../../../src/test-support/log-capture';
import type { EmailRecord } from '../../../src/types/models';
import { getLogLevel, setLogLevel, setLogSink } from '../../../src/utils/logger';

let workDir: string;
let made: ExtensionManager;
let sandboxes: ExtensionSandbox[];
let contexts: ExtensionContext[];
let processing: (email: EmailRecord) => unknown;
let deciding: () => boolean;

const mail = (id: string) => ({ id, subject: 'sentinel subject', tags: '||' }) as unknown as EmailRecord;
const problems = () => made.getExtensionInfo('late')?.problems;
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'sarvinbox-problems-'));
  const source = join(workDir, 'source');
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'index.js'), '');
  writeFileSync(
    join(source, 'sarvinbox-extension.json'),
    JSON.stringify({ id: 'late', name: 'Late', version: '1.0.0', description: 'd', author: 'a', main: 'index.js', engines: { sarvinbox: '>=0.1.0' }, permissions: ['email:read', 'ui:notify'] })
  );
  sandboxes = [];
  contexts = [];
  processing = () => { throw new Error('sentinel error'); };
  deciding = () => true;
  made = new ExtensionManager({
    extensionsBaseDir: join(workDir, 'data'),
    createChannel: () => {
      const pair = createInProcessChannelPair();
      sandboxes.push(
        startExtensionSandbox(pair.sandbox, () => ({
          activate(context: ExtensionContext) {
            contexts.push(context);
            context.registerWorkflow({
              id: 'w',
              name: 'w',
              shouldProcess: () => deciding(),
              process: async (email: EmailRecord) => processing(email) as never,
            } as never);
          },
        }))
      );
      return pair.host;
    },
  });
  await made.initialize();
  await made.installExtension(source);
});
afterEach(async () => {
  await made.shutdown();
  if (existsSync(workDir)) rmSync(workDir, { recursive: true, force: true });
});

describe('an extension that keeps failing', () => {
  // Breaks: the tick stays green while a workflow throws on every message.
  it('is marked after a few failures over messages, with how many and when last', async () => {
    const before = Date.now();
    for (let n = 1; n < PROBLEMS_SHOWN_AFTER; n += 1) await made.processEmail(mail(`m${n}`));
    // One odd message can trip any extension; that alone is not worth a mark.
    expect(problems()).toBeUndefined();

    await made.processEmail(mail('last'));
    expect(problems()).toMatchObject({ count: PROBLEMS_SHOWN_AFTER });
    expect(problems()!.lastAt).toBeGreaterThanOrEqual(before);

    await made.processEmail(mail('more'));
    expect(problems()!.count).toBe(PROBLEMS_SHOWN_AFTER + 1);
    // It goes on running: the next message may be fine.
    expect(made.getExtensionInfo('late')?.state).toBe('active');
  });

  // Breaks: an extension that fails while deciding whether a message is its own (the first
  // thing it does with every one) counts as an extension that found nothing to do.
  it('counts a failure to decide', async () => {
    deciding = () => { throw new Error('x'); };
    for (let n = 0; n < PROBLEMS_SHOWN_AFTER; n += 1) await made.processEmail(mail(`m${n}`));
    expect(problems()?.count).toBe(PROBLEMS_SHOWN_AFTER);
  });

  // Breaks: a timer that throws every minute, or a promise nobody awaited, stays in app.log.
  it('counts what nothing in the extension caught', async () => {
    for (let n = 0; n < PROBLEMS_SHOWN_AFTER; n += 1) sandboxes[0].reportUncaught('Uncaught error', new Error('late timer error'));
    await settle();
    expect(problems()?.count).toBe(PROBLEMS_SHOWN_AFTER);
  });

  // Breaks: a card whose button does nothing (the handler throws) leaves no trace.
  it('counts a card handler that throws', async () => {
    contexts[0].ui.onAction(() => { throw new Error('x'); });
    for (let n = 0; n < PROBLEMS_SHOWN_AFTER; n += 1) {
      await made.dispatchNotificationAction('late:c', { action: 'copy' });
    }
    await settle();
    expect(problems()?.count).toBe(PROBLEMS_SHOWN_AFTER);
  });

  // Breaks: an extension that logs an error of its own, and copes, is marked as failing.
  it('does not count what the extension logs or answers itself', async () => {
    processing = () => ({ success: false });
    for (let n = 0; n < PROBLEMS_SHOWN_AFTER; n += 1) {
      contexts[0].log.error('handled');
      await made.processEmail(mail(`m${n}`));
    }
    await settle();
    expect(problems()).toBeUndefined();
  });

  // Breaks: work the app itself called off is held against the extension.
  it('does not count a run that was stopped', async () => {
    const stopped = new AbortController();
    processing = () => { stopped.abort(); throw new Error('aborted'); };
    for (let n = 0; n < PROBLEMS_SHOWN_AFTER; n += 1) {
      await made.processEmail(mail(`m${n}`), undefined, stopped.signal);
    }
    expect(problems()).toBeUndefined();
  });

  // Breaks: an extension that was fixed, or turned off and on, carries its old mark for ever.
  it('starts over when it is turned off and on', async () => {
    for (let n = 0; n < PROBLEMS_SHOWN_AFTER; n += 1) await made.processEmail(mail(`m${n}`));
    await made.disableExtension('late');
    expect(problems()).toBeUndefined();

    await made.enableExtension('late');
    await made.processEmail(mail('one more'));
    expect(problems()).toBeUndefined();
  });

  // Breaks: a workflow that fails on every message writes a line for each (a synchronous
  // write, thousands on a first sync), or the line quotes the mail or the extension.
  it('is logged once, without its own text', async () => {
    const captured = captureLogs({ setLogSink, getLogLevel, setLogLevel });
    try {
      for (let n = 0; n < PROBLEMS_SHOWN_AFTER * 4; n += 1) await made.processEmail(mail(`m${n}`));
    } finally {
      captured.stop();
    }
    expect(captured.containing('keeps failing')).toHaveLength(1);
    expect(captured.containing('sentinel')).toEqual([]);
  });
});
