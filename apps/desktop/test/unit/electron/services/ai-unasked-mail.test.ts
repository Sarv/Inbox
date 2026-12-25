import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ verdicts: vi.fn() }));
vi.mock('../../../../electron/services/filter-ai-skip', () => ({ storedAiVerdicts: h.verdicts }));

import { queueUnaskedMail } from '../../../../electron/services/ai-unasked-mail';

/** A mailbox with this mail closed while the AI was off. */
function mailbox(closed: string[]) {
  const agent = { listClosedUnasked: vi.fn(() => closed), queueClosedUnasked: vi.fn((ids: string[]) => ids.length) };
  return { agent, storage: { getRepositories: () => ({ agent }) } as never };
}

describe('mail that arrived while the AI was off', () => {
  // Breaks: switching AI Assist on freezes the window while hundreds of emails meet the filters;
  // or mail a filter keeps from the AI, or whose text is not here yet, is sent to it.
  it('is opened again in small pieces, only where every filter allows the AI', async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `m${i}`);
    const { agent, storage } = mailbox(ids);
    let asked = 0;
    h.verdicts.mockResolvedValue((id: string) => { asked += 1; return id === 'm3' ? 'skip' : id === 'm110' ? 'unknown' : 'run'; });
    const askedAtBreaks: number[] = [];
    const watch = (): void => { askedAtBreaks.push(asked); if (asked < ids.length) setImmediate(watch); };
    setImmediate(watch);
    expect(await queueUnaskedMail(storage, 500)).toBe(118);
    expect(agent.listClosedUnasked).toHaveBeenCalledExactlyOnceWith(500);
    expect(agent.queueClosedUnasked).toHaveBeenCalledExactlyOnceWith(ids.filter((id) => id !== 'm3' && id !== 'm110'));
    // The rest of the app had its turn between the pieces.
    expect(askedAtBreaks).toEqual(expect.arrayContaining([50, 100]));
  });

  // Breaks: the filters are read for nothing, or unreadable filters open mail they may keep away.
  it('reads no filter when there is none, and opens nothing when the filters cannot be read', async () => {
    h.verdicts.mockReset();
    expect(await queueUnaskedMail(mailbox([]).storage, 500)).toBe(0);
    expect(h.verdicts).not.toHaveBeenCalled();
    h.verdicts.mockRejectedValue(new Error('locked'));
    const { agent, storage } = mailbox(['a']);
    await expect(queueUnaskedMail(storage, 500)).rejects.toThrow('locked');
    expect(agent.queueClosedUnasked).not.toHaveBeenCalled();
  });
});
