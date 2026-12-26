import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ ask: vi.fn(), save: vi.fn() }));
vi.mock('../../../../src/store/confirm-service', () => ({ requestConfirm: h.ask }));

import { saveMessage } from '../../../../src/utils/save-message';

/** "Download message" from the menu and the Show original window. */
describe('saveMessage', () => {
  beforeEach(() => {
    h.ask.mockReset().mockResolvedValue(false);
    h.save.mockReset();
    vi.stubGlobal('window', { electronAPI: { emails: { saveMessage: h.save } } });
  });

  // Breaks: a saved message, or one the user decided not to save, ends in an error box.
  it.each([{ success: true, filePath: 'x' }, { success: false, error: 'Save cancelled', code: 'CANCELLED' }])('says nothing after %j', async (answer) => {
    h.save.mockResolvedValue(answer);
    await saveMessage('m1', null);
    expect(h.save).toHaveBeenCalledWith('m1', undefined);
    expect(h.ask).not.toHaveBeenCalled();
  });

  // Breaks: offline, nothing is saved and nothing is said.
  it('shows the reason and tries again only when asked', async () => {
    h.save.mockResolvedValueOnce({ success: false, error: 'You are offline.' }).mockResolvedValue({ success: true });
    h.ask.mockResolvedValueOnce(true);
    await saveMessage('m1', 'second');
    expect(h.ask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'You are offline.', confirmLabel: 'Try again' }));
    expect(h.save.mock.calls).toEqual([['m1', 'second'], ['m1', 'second']]);
  });

  // Breaks: a failure without words, or a call that never reached main, is silent.
  it.each([
    ['no reason given', () => h.save.mockResolvedValue({ success: false })],
    ['no answer', () => h.save.mockRejectedValue(new Error('SENTINEL'))],
  ])('has fixed words for %s', async (_case, arrange) => {
    arrange();
    await saveMessage('m1');
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.ask).toHaveBeenCalledWith(expect.objectContaining({ message: 'The message could not be saved. Try again.' }));
  });
});
