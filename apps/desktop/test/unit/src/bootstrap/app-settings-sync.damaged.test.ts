import { afterEach, describe, expect, it, vi } from 'vitest';

import { bootSettings } from '../../../helpers/boot-settings';

/**
 * Settings that cannot be read when the app starts.
 *
 * What breaks if this file goes red: the window's damaged copy is written over the
 * good one in the core DB, and the user's signatures, name and choices are gone
 * although the app still had them. Or nothing is put back, and no choice under
 * Settings can be kept however often the app is restarted.
 */
const KEY = 'sarvinbox-settings';
const GOOD = JSON.stringify({ signature: 'Regards', categoryLabels: { enabled: false, folderMode: 'copy' } });
const BROKEN = '{"signature":"Reg';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a damaged copy in the window', () => {
  // Breaks: the good copy is lost at the first start after the damage.
  it.each([BROKEN, '[1]', 'null', '7', ''])('is replaced by the one in the database, which stays as it is: %j', async (damaged) => {
    const { raw, db, sent } = await bootSettings({ [KEY]: damaged }, { [KEY]: GOOD });
    expect(raw).toBe(GOOD);
    expect(db[KEY]).toBe(GOOD);
    expect(sent).toEqual([]);
  });

  // Breaks: the next start undoes the repair, or repairs again and again.
  it('is repaired once', async () => {
    const first = await bootSettings({ [KEY]: BROKEN }, { [KEY]: GOOD });
    const second = await bootSettings({ [KEY]: first.raw! }, first.db);
    expect(second.raw).toBe(GOOD);
    expect(second.sent).toEqual([]);
  });

  // Breaks: a database that could not be read at this start (it answers nothing
  // then) gets the damaged text as its copy, so the next start has nothing to restore.
  it('is never sent to a database that has none, or could not be read', async () => {
    for (const readDb of [() => ({}), () => { throw new Error('locked'); }]) {
      const { raw, sent } = await bootSettings({ [KEY]: BROKEN }, { [KEY]: GOOD }, readDb);
      expect(raw).toBe(BROKEN); // it may be all the user has left
      expect(sent).toEqual([]);
    }
  });

  // Breaks: one damaged copy is written over the other, and what a person could still
  // read out of the first is gone.
  it('stays as it is beside a damaged one in the database', async () => {
    const { raw, db, sent } = await bootSettings({ [KEY]: BROKEN }, { [KEY]: '[1]' });
    expect(raw).toBe(BROKEN);
    expect(db[KEY]).toBe('[1]');
    expect(sent).toEqual([]);
  });

  // Breaks: the AI's own settings, the prompts or the shortcuts are lost the same way.
  it('of any other setting that holds more than a word is replaced too', async () => {
    const good = { 'sarvinbox-agent-config': '{"enabled":true}', 'sarvinbox-collapsed-sections': '["a"]' };
    const { storage, sent } = await bootSettings({ [KEY]: GOOD, 'sarvinbox-agent-config': '{"enab', 'sarvinbox-collapsed-sections': '["a' }, { [KEY]: GOOD, ...good });
    expect(Object.fromEntries(storage)).toMatchObject(good);
    expect(sent).toEqual([]);
  });

  // Breaks: a line of the log carries the user's signature.
  it('is told in the log without what it holds', async () => {
    const lines: string[] = [];
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { lines.push(args.join(' ')); });
    await bootSettings({ [KEY]: '{"signature":"SENTINEL' }, { [KEY]: GOOD });
    expect(lines.join('\n')).toContain('The stored sarvinbox-settings cannot be read, so the copy in the database was put back');
    expect(lines.join('\n')).not.toMatch(/SENTINEL|Regards/);
  });
});

describe('a copy that can be read', () => {
  // Breaks: a choice the database missed is taken back at the next start.
  it('still wins over the one in the database, a damaged one included', async () => {
    for (const inDb of [JSON.stringify({ signature: 'Old' }), BROKEN, '[1]']) {
      const { raw, db } = await bootSettings({ [KEY]: GOOD }, { [KEY]: inDb });
      expect(raw).toBe(GOOD);
      expect(db[KEY]).toBe(GOOD);
    }
  });

  // Breaks: a plain word (the view, "true") is taken for damage and set back.
  it('may be a plain word', async () => {
    const { storage, db } = await bootSettings({ [KEY]: GOOD, 'sarvinbox-view-mode': 'horizontal' }, { [KEY]: GOOD, 'sarvinbox-view-mode': 'vertical' });
    expect(storage.get('sarvinbox-view-mode')).toBe('horizontal');
    expect(db['sarvinbox-view-mode']).toBe('horizontal');
  });
});
