import { addTag, parseTags, removeTag } from '@sarvinbox/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setCategoryLabelConfig } from '../../../../electron/services/category-label-config';
import { changeEmailCategory, runClassificationMutation } from '../../../../electron/services/classification-actions';

const nativeRest = [
  { slug: 'social', name: 'Social' }, { slug: 'updates', name: 'Updates' },
  { slug: 'forums', name: 'Forums' }, { slug: 'personal', name: 'Primary' },
];
const definitions = [
  { slug: 'important', name: 'Important' },
  { slug: 'promotions', name: 'Promotions' },
  { slug: 'finance', name: 'Finance' },
  ...nativeRest,
];
let email: { id: string; uid: number | null; folderId: string; tags: string; gmailImportant?: boolean | null };
const storage = {
  getEmail: vi.fn(async () => email),
  getFolder: vi.fn(async () => ({ path: 'INBOX' })),
  getCategoryDefinitions: vi.fn(() => definitions),
  updateEmail: vi.fn(async (_id: string, updates: { tags: string }) => { email.tags = updates.tags; }),
  setEmailManualCategories: vi.fn(),
  setEmailManualImportance: vi.fn((_id: string, on: boolean) => {
    email.tags = on ? addTag(email.tags, 'important') : removeTag(email.tags, 'important');
  }),
};
const engine = {
  assertManualCategorySync: vi.fn(),
  markImportant: vi.fn(async (_path: string, _uid: number, _on: boolean): Promise<'queued' | 'success' | 'failed'> => 'queued'),
  setCategorySelection: vi.fn(async (): Promise<'queued' | 'success' | 'failed'> => 'queued'),
};

beforeEach(() => {
  vi.clearAllMocks();
  setCategoryLabelConfig({ enabled: true, folderMode: 'copy' });
  email = { id: 'message', uid: 1413, folderId: 'inbox', tags: '|INBOX|read|promotions|Personal|' };
  storage.getEmail.mockImplementation(async () => email);
  storage.getFolder.mockImplementation(async () => ({ path: 'INBOX' }));
  storage.getCategoryDefinitions.mockImplementation(() => definitions);
  engine.markImportant.mockImplementation(async () => 'queued');
  engine.setCategorySelection.mockImplementation(async () => 'queued');
  engine.assertManualCategorySync.mockImplementation(() => undefined);
  storage.setEmailManualCategories.mockImplementation((_id, categories: string[]) => {
    for (const definition of definitions) email.tags = removeTag(email.tags, definition.slug);
    for (const slug of categories) email.tags = addTag(email.tags, slug);
  });
});

describe('a server that cannot keep categories', () => {
  // The refusal is the real engine's; nothing may be queued for this server.
  const ordinary = {
    ...engine,
    serverKeepsCategories: () => false,
    assertManualCategorySync: vi.fn(() => { throw new Error('This server cannot sync category changes in place'); }),
  };

  // THE regression: the menu offered eight categories on an ordinary IMAP account
  // and answered "Could not change the category" to every one of them. Mirroring on
  // or off makes no difference: a copy in a folder is not a category of this mail.
  it.each([true, false])('saves the choice on this computer (mirroring %s)', async (enabled) => {
    setCategoryLabelConfig({ enabled, folderMode: 'copy' });
    const result = await changeEmailCategory(storage, ordinary, 'message', 'finance', true);
    expect(result).toEqual({ categories: ['promotions', 'finance'], syncStatus: 'local-only' });
    expect(storage.setEmailManualCategories).toHaveBeenCalledWith('message', ['promotions', 'finance']);
    expect(engine.setCategorySelection).not.toHaveBeenCalled();
    // ...and taking one off again.
    expect((await changeEmailCategory(storage, ordinary, 'message', 'promotions', false)).categories).toEqual(['finance']);
  });

  // Breaks: Important, which such a server does have, stays on this computer.
  it('still sends Important to the server', async () => {
    ordinary.assertManualCategorySync.mockImplementationOnce((() => undefined) as never);
    expect((await changeEmailCategory(storage, ordinary, 'message', 'important', true)).syncStatus).toBe('queued');
    expect(engine.markImportant).toHaveBeenCalledWith('INBOX', 1413, true);
  });

  // Breaks: a choice the database did not take is shown as made.
  it('says so when the choice could not be saved here', async () => {
    storage.setEmailManualCategories.mockImplementationOnce(() => { throw new Error('database is locked'); });
    await expect(changeEmailCategory(storage, ordinary, 'message', 'finance', true)).rejects.toThrow('locked');
  });
});

describe('manual classification sync', () => {
  // Regression: Gmail importance toggles preserve its marker without stopping AI categorization.
  it.each([true, false])('stores Gmail importance %s independently from category authority', async (on) => {
    email.gmailImportant = false;
    const result = await changeEmailCategory(storage, engine, 'message', 'important', on);
    expect(engine.markImportant).toHaveBeenCalledWith('INBOX', 1413, on);
    expect(storage.setEmailManualImportance).toHaveBeenCalledWith('message', on);
    expect(storage.setEmailManualCategories).not.toHaveBeenCalled();
    expect(result.categories.includes('important')).toBe(on);
  });

  // Regression: a manual Gmail category must not turn a native Important marker into category authority.
  it('keeps Gmail importance out of a manual category snapshot', async () => {
    email.gmailImportant = true;
    email.tags = addTag(email.tags, 'important');
    const result = await changeEmailCategory(storage, engine, 'message', 'finance', true);
    expect(storage.setEmailManualCategories).toHaveBeenCalledWith('message', ['promotions', 'finance']);
    expect(result.categories).toContain('important');
    expect(storage.setEmailManualImportance).not.toHaveBeenCalled();
  });

  // Regression: an incomplete storage adapter cannot claim a Gmail flag override was persisted.
  it('reports missing Gmail importance storage', async () => {
    email.gmailImportant = false;
    await expect(changeEmailCategory({ ...storage, setEmailManualImportance: undefined }, engine, 'message', 'important', true)).rejects.toThrow('Importance storage');
  });

  // Regression: a Sarv importance click must reach its own UID and keep Promotions, stars and custom labels.
  it('queues native importance before saving its independent local projection', async () => {
    const result = await changeEmailCategory(storage, engine, 'message', 'important', true);
    expect(engine.markImportant).toHaveBeenCalledWith('INBOX', 1413, true);
    expect(engine.markImportant.mock.invocationCallOrder[0]).toBeLessThan(storage.setEmailManualCategories.mock.invocationCallOrder[0]);
    expect(result).toEqual({ categories: ['promotions', 'important'], syncStatus: 'queued' });
    expect(email.tags).toContain('|promotions|');
    expect(email.tags).toContain('|Personal|');
    expect(email.tags).toContain('|read|');
    expect(engine.setCategorySelection).not.toHaveBeenCalled();
  });

  // Regression: a read/star/custom-label update arriving during server sync must not be overwritten.
  it('preserves concurrent ordinary tags and serializes the last importance choice', async () => {
    engine.markImportant.mockImplementation(async () => { email.tags = addTag(email.tags, 'starred'); return 'queued'; });
    await Promise.all([
      changeEmailCategory(storage, engine, 'message', 'important', true),
      changeEmailCategory(storage, engine, 'message', 'important', false),
    ]);
    expect(parseTags(email.tags)).toEqual(expect.arrayContaining(['starred', 'promotions', 'Personal', 'read']));
    expect(parseTags(email.tags)).not.toContain('important');
    expect(engine.markImportant.mock.calls.map((call) => call[2])).toEqual([true, false]);
  });

  // Regression: offline selections would overwrite earlier category payloads in the type+folder+UID queue.
  it('queues complete category snapshots for successive offline changes', async () => {
    await changeEmailCategory(storage, engine, 'message', 'finance', true);
    expect(engine.setCategorySelection).toHaveBeenLastCalledWith('INBOX', 1413, {
      apply: [definitions[1], definitions[2]], remove: nativeRest, host: '', mode: 'copy',
    });
    await changeEmailCategory(storage, engine, 'message', 'promotions', false);
    expect(engine.setCategorySelection).toHaveBeenLastCalledWith('INBOX', 1413, {
      apply: [definitions[2]], remove: [definitions[1], ...nativeRest], host: '', mode: 'copy',
    });
    expect(email.tags).toContain('|Personal|');
  });

  // Breaks: a category picked by hand makes a `Sarv Inbox` folder and a second copy of the message on a server the user keeps free of them.
  it.each([[false, 'none'], [true, 'copy']])('with categories shown on the mail server: %s, files the message with mode %s', async (enabled, mode) => {
    setCategoryLabelConfig({ enabled, folderMode: 'move' });
    await changeEmailCategory(storage, engine, 'message', 'finance', true);
    expect(engine.setCategorySelection).toHaveBeenCalledWith('INBOX', 1413, expect.objectContaining({ mode }));
    expect(email.tags).toContain('|finance|');
  });

  // Regression: a provider update during enqueue must not make the local selection disagree with the queued snapshot.
  it('keeps queued categories while preserving a concurrent native importance flag', async () => {
    engine.setCategorySelection.mockImplementationOnce(async () => {
      email.tags = '|INBOX|read|important|starred|';
      return 'queued';
    });
    const result = await changeEmailCategory(storage, engine, 'message', 'finance', true);
    expect(result.categories).toEqual(['promotions', 'finance', 'important']);
    expect(parseTags(email.tags)).toEqual(expect.arrayContaining(['read', 'starred', 'important', 'promotions', 'finance']));
    expect(engine.setCategorySelection).toHaveBeenCalledWith('INBOX', 1413, {
      apply: [definitions[1], definitions[2]], remove: nativeRest, host: '', mode: 'copy',
    });
  });

  // Regression: server removal and an intentional empty selection must not get re-added by AI.
  it('saves an explicit empty override when the final category is removed', async () => {
    await changeEmailCategory(storage, engine, 'message', 'promotions', false);
    expect(storage.setEmailManualCategories).toHaveBeenCalledWith('message', []);
    expect(engine.setCategorySelection).toHaveBeenCalledWith('INBOX', 1413, { apply: [], remove: [definitions[1], definitions[2], ...nativeRest], host: '', mode: 'copy' });
  });

  // Regression: a failed durable enqueue must never appear as a successfully saved server change.
  it('does not change local tags when queue persistence fails', async () => {
    engine.markImportant.mockRejectedValueOnce(new Error('database locked'));
    await expect(changeEmailCategory(storage, engine, 'message', 'important', true)).rejects.toThrow('database locked');
    expect(storage.updateEmail).not.toHaveBeenCalled();
    expect(storage.setEmailManualCategories).not.toHaveBeenCalled();
  });

  // Regression: a permanent rejected server operation must report failure, not look saved.
  it('reports failed queue results and successful immediate results distinctly', async () => {
    engine.markImportant.mockResolvedValueOnce('failed');
    await expect(changeEmailCategory(storage, engine, 'message', 'important', true)).rejects.toThrow('importance change');
    engine.setCategorySelection.mockResolvedValueOnce('failed');
    await expect(changeEmailCategory(storage, engine, 'message', 'finance', true)).rejects.toThrow('category change');
    expect(storage.updateEmail).not.toHaveBeenCalled();
    engine.markImportant.mockResolvedValueOnce('success');
    expect((await changeEmailCategory(storage, engine, 'message', 'important', true)).syncStatus).toBe('success');
    engine.setCategorySelection.mockResolvedValueOnce('success');
    expect((await changeEmailCategory(storage, engine, 'message', 'finance', true)).syncStatus).toBe('success');
  });

  // Regression: unavailable account/folder must not silently switch to another mailbox or skip sync.
  it('refuses a remote mutation without its engine or original folder', async () => {
    await expect(changeEmailCategory(storage, null, 'message', 'important', true)).rejects.toThrow('not ready');
    storage.getFolder.mockResolvedValueOnce(null as never);
    await expect(changeEmailCategory(storage, engine, 'message', 'important', true)).rejects.toThrow('folder is unavailable');
    expect(storage.updateEmail).not.toHaveBeenCalled();
  });

  // Regression: unsupported native-tab or folder writes must not be reported as saved.
  it('rejects an unsupported server before creating operations or changing local categories', async () => {
    engine.assertManualCategorySync.mockImplementationOnce(() => { throw new Error('Sign in with Gmail OAuth to change built-in categories'); });
    await expect(changeEmailCategory(storage, engine, 'message', 'promotions', false)).rejects.toThrow('Gmail OAuth');
    expect(engine.setCategorySelection).not.toHaveBeenCalled();
    expect(storage.setEmailManualCategories).not.toHaveBeenCalled();
  });

  // Regression: unsent/local messages have no server UID and still need durable manual choices.
  it('allows a local-only message and rejects malformed or unknown selections', async () => {
    email.uid = null;
    expect((await changeEmailCategory(storage, null, 'message', 'important', true)).syncStatus).toBe('local-only');
    await expect(changeEmailCategory(storage, null, 'message', 'unknown', true)).rejects.toThrow('Category not found');
    await expect(changeEmailCategory(storage, null, 'message', 'important', 'yes' as never)).rejects.toThrow('true or false');
    storage.getEmail.mockResolvedValueOnce(null as never);
    await expect(changeEmailCategory(storage, null, 'message', 'important', true)).rejects.toThrow('Email not found');
  });

  // Regression: missing legacy tags/display names still need a valid queued snapshot and independent importance.
  it('normalizes empty legacy metadata and reports deletion during a save', async () => {
    email.tags = '';
    storage.getCategoryDefinitions.mockReturnValueOnce([{ slug: 'finance', name: '' }]);
    await changeEmailCategory(storage, engine, 'message', 'finance', true);
    expect(engine.setCategorySelection).toHaveBeenCalledWith('INBOX', 1413, {
      apply: [{ slug: 'finance', name: 'finance' }], remove: [definitions[1]], host: '', mode: 'copy',
    });
    email.tags = '';
    await changeEmailCategory(storage, engine, 'message', 'important', false);
    email.tags = '';
    await changeEmailCategory(storage, engine, 'message', 'important', true);
    storage.getEmail.mockResolvedValueOnce(email).mockResolvedValueOnce(null as never);
    await expect(changeEmailCategory(storage, engine, 'message', 'important', true)).rejects.toThrow('no longer exists');
  });

  // Regression: deleting an AI definition must not make the provider's existing native category impossible to remove.
  it('keeps native provider assignments editable without AI definitions', async () => {
    storage.getCategoryDefinitions.mockReturnValueOnce([]);
    email.tags = '|INBOX|read|promotions|';
    const result = await changeEmailCategory(storage, engine, 'message', 'promotions', false);
    expect(result.categories).toEqual([]);
    expect(engine.setCategorySelection).toHaveBeenCalledWith('INBOX', 1413, {
      apply: [], remove: [definitions[1]], host: '', mode: 'copy',
    });
  });
});


it('releases a failed mirror so a later explicit choice can run on the same account/message', async () => {
  const order: string[] = [];
  const first = runClassificationMutation(storage, 'message', async () => {
    order.push('mirror');
    throw new Error('Mirror unavailable');
  });
  const second = runClassificationMutation(storage, 'message', async () => { order.push('manual'); return 'saved'; });
  await expect(first).rejects.toThrow('Mirror unavailable');
  await expect(second).resolves.toBe('saved');
  expect(order).toEqual(['mirror', 'manual']);
});
