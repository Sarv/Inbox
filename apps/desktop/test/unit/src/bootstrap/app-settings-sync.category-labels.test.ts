import { afterEach, describe, expect, it, vi } from 'vitest';

import { bootSettings as boot } from '../../../helpers/boot-settings';

/**
 * The one-time change of the category mirroring default (Settings → General →
 * "Mirror AI categories to my mailbox"), as the settings bootstrap does it.
 *
 * What breaks if this file goes red: "nothing stored" used to mean ON and now
 * means OFF. Without the choice written down, an update switches mirroring off
 * for everybody who uses it; written down wrongly, it switches it on for people
 * who never asked, and folders appear on their mail server.
 */

const SETTINGS_KEY = 'sarvinbox-settings';
const ON = { enabled: true, folderMode: 'copy' };
const OFF = { enabled: false, folderMode: 'copy' };

afterEach(() => vi.unstubAllGlobals());

describe('the mirroring choice of an existing profile', () => {
  // Breaks if an update silently stops the labels of a user who relies on them.
  it('is written down as it was, in both stores, and nothing else changes', async () => {
    const before = { signature: 'Regards', maxEmailsPerFolder: 250 };
    const { local, stored } = await boot({ [SETTINGS_KEY]: JSON.stringify(before) });
    expect(local()).toEqual({ ...before, categoryLabels: ON });
    expect(stored()).toEqual({ ...before, categoryLabels: ON });
  });

  // Breaks if "move out of the Inbox" turns into "copy": every mail would then
  // be on the server twice.
  it('keeps the folder mode of a half-written choice', async () => {
    const { local } = await boot({ [SETTINGS_KEY]: JSON.stringify({ categoryLabels: { folderMode: 'move' } }) });
    expect(local().categoryLabels).toEqual({ enabled: true, folderMode: 'move' });
  });

  // Breaks if a choice the user did make is replaced.
  it.each([OFF, ON, { enabled: false, folderMode: 'move' }])('leaves an explicit choice alone: %j', async (choice) => {
    const raw = JSON.stringify({ categoryLabels: choice });
    const { raw: after, sent } = await boot({ [SETTINGS_KEY]: raw }, { [SETTINGS_KEY]: raw });
    expect(after).toBe(raw);
    expect(sent).toEqual([]);
  });

  // Breaks if the second launch does it again (or undoes a choice made since).
  it('happens once', async () => {
    const first = await boot({ [SETTINGS_KEY]: '{}' });
    const second = await boot({ [SETTINGS_KEY]: first.raw! }, { [SETTINGS_KEY]: first.raw! });
    expect(second.raw).toBe(first.raw);
    expect(second.sent).toEqual([]);
  });

  // Breaks if settings that came back from the core DB (localStorage was lost)
  // miss the step and are read as "off".
  it('also covers settings restored from the core DB', async () => {
    const { local } = await boot({}, { [SETTINGS_KEY]: JSON.stringify({ signature: 'Regards' }) });
    expect(local()).toEqual({ signature: 'Regards', categoryLabels: ON });
  });

  // Breaks if a profile that never saved its settings is taken for a new one.
  it.each([
    ['accounts', { 'sarvinbox-accounts': '[]' }, {}],
    ['a view mode', { 'sarvinbox-view-mode': 'vertical' }, {}],
    ['a setting in the core DB', {}, { 'sarvinbox-onboarding-complete': 'true' }],
  ])('covers a used profile with no settings blob (it has %s)', async (_what, local, db) => {
    expect((await boot(local as Record<string, string>, db as Record<string, string>)).local().categoryLabels).toEqual(ON);
  });

  // Breaks if settings that cannot be read are overwritten: they may be all the
  // user has left of them.
  it.each(['{"signature":"Reg', '[1]', 'null', '7'])('never overwrites settings it cannot read: %s', async (raw) => {
    const { raw: after, sent } = await boot({ [SETTINGS_KEY]: raw }, { [SETTINGS_KEY]: raw });
    expect(after).toBe(raw);
    expect(sent).toEqual([]);
  });
});

describe('the mirroring choice of a new profile', () => {
  // Breaks if a new user gets "Sarv Inbox" folders on their server unasked.
  it('is off', async () => {
    const { local, stored } = await boot({});
    expect(local().categoryLabels).toEqual(OFF);
    expect(stored().categoryLabels).toEqual(OFF);
  });
});
