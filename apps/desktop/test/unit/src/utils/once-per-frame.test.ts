import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { oncePerFrame } from '../../../../src/utils/once-per-frame';

/** Frames 16 ms apart on a clock the test moves. */
const FRAME = 16;
let now = 0;
const advance = (ms: number) => { vi.advanceTimersByTime(ms); };

beforeEach(() => {
  now = 0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => setTimeout(run, FRAME));
  vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('oncePerFrame', () => {
  // Breaks: a mail with thousands of pictures stops the window for minutes.
  it('answers thousands of requests with one run', () => {
    const run = vi.fn();
    const work = oncePerFrame(run);
    for (let i = 0; i < 5000; i += 1) work.request();
    expect(run).not.toHaveBeenCalled();
    advance(FRAME);
    expect(run).toHaveBeenCalledTimes(1);
  });

  // Breaks: the last picture's arrival is ignored and the end of the mail is cut off.
  it('runs again for a request that comes after a run, one made by the run included', () => {
    let again = true;
    const run = vi.fn(() => { if (again) { again = false; work.request(); } });
    const work = oncePerFrame(run);
    work.request();
    advance(FRAME);
    expect(run).toHaveBeenCalledTimes(1);
    advance(FRAME);
    expect(run).toHaveBeenCalledTimes(2);
  });

  // Breaks: a mail so large that measuring it takes longer than a frame leaves
  // no time for a click or a key press while its pictures come in.
  it('leaves three times a slow run\'s duration to the window before the next one', () => {
    const run = vi.fn(() => { now += 200; vi.setSystemTime(Date.now() + 200); });
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const work = oncePerFrame(run);
    work.request();
    advance(FRAME);
    work.request();
    advance(599);
    expect(run).toHaveBeenCalledTimes(1);
    advance(1 + FRAME);
    expect(run).toHaveBeenCalledTimes(2);
  });

  // Breaks: one failed measurement and the mail is never measured again.
  it('goes on after a run that threw', () => {
    const run = vi.fn(() => { throw new Error('layout'); });
    const work = oncePerFrame(run);
    work.request();
    expect(() => advance(FRAME)).toThrow('layout');
    work.request();
    expect(() => advance(FRAME)).toThrow('layout');
    expect(run).toHaveBeenCalledTimes(2);
  });

  // Breaks: a closed message is measured, and the next one gets its height.
  it('never runs after stop, waiting for a frame or for its rest', () => {
    const run = vi.fn(() => { now += 100; });
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const first = oncePerFrame(run);
    first.request();
    first.stop();
    advance(1000);
    expect(run).not.toHaveBeenCalled();

    const second = oncePerFrame(run);
    second.request();
    advance(FRAME);
    second.request(); // resting now
    second.stop();
    second.request();
    advance(5000);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
